"""Help-desk calls: a WebSocket that rings the help desk and relays WebRTC signalling.

The voice itself goes browser-to-browser (WebRTC). The server only passes small
JSON messages: who is online, who is calling whom, and the connection details
("offer", "answer", "ICE candidates") the two browsers need to find each other.

State is kept in memory, so this works with one backend process (as in
docker-compose). Several processes would need a shared store such as Redis.
"""
import itertools
from dataclasses import dataclass, field

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.auth import SESSION_COOKIE, user_for_token
from app.db import SessionLocal

router = APIRouter(tags=["calls"])

session_factory = SessionLocal  # replaced in tests


@dataclass
class Call:
    id: int
    caller_id: int
    ringing: set[int] = field(default_factory=set)  # admins whose phone is ringing
    answerer_id: int | None = None


@dataclass
class Person:
    name: str
    role: str
    sockets: set[WebSocket] = field(default_factory=set)  # one per open browser tab


class CallHub:
    def __init__(self):
        self.people: dict[int, Person] = {}
        self.calls: dict[int, Call] = {}
        self._ids = itertools.count(1)

    # ---------- connections ----------

    def connect(self, user_id: int, name: str, role: str, socket: WebSocket) -> None:
        self.people.setdefault(user_id, Person(name, role)).sockets.add(socket)

    async def disconnect(self, user_id: int, socket: WebSocket) -> None:
        person = self.people.get(user_id)
        if person is None:
            return
        person.sockets.discard(socket)
        if not person.sockets:  # last tab closed: they can't be in a call any more
            del self.people[user_id]
            for call in list(self.calls.values()):
                if user_id in (call.caller_id, call.answerer_id):
                    await self.end(call, by=user_id)
                elif user_id in call.ringing:
                    await self.decline(call, user_id)
        await self.broadcast_presence()

    def helpdesk_online(self) -> list[int]:
        return [user_id for user_id, person in self.people.items() if person.role == "admin"]

    async def send(self, user_id: int, message: dict) -> None:
        for socket in list(self.people.get(user_id, Person("", "")).sockets):
            try:
                await socket.send_json(message)
            except RuntimeError:
                pass  # tab closing at the same moment; its disconnect cleans up

    async def broadcast_presence(self) -> None:
        online = bool(self.helpdesk_online())
        for user_id in list(self.people):
            await self.send(user_id, {"type": "presence", "helpdesk_online": online})

    # ---------- call flow ----------

    async def handle(self, user_id: int, message: dict) -> None:
        kind = message.get("type")
        if kind == "call":
            await self.start(user_id)
            return
        call = self.calls.get(message.get("call_id"))
        if call is None:
            return
        if kind == "accept":
            await self.accept(call, user_id)
        elif kind == "decline":
            await self.decline(call, user_id)
        elif kind == "signal":
            await self.relay(call, user_id, message.get("data"))
        elif kind == "hangup" and user_id in (call.caller_id, call.answerer_id):
            await self.end(call, by=user_id)

    async def start(self, caller_id: int) -> None:
        if self.people[caller_id].role == "admin":
            return  # the help desk answers calls; it doesn't call itself
        admins = self.helpdesk_online()
        if not admins:
            await self.send(caller_id, {"type": "unavailable"})
            return
        call = Call(id=next(self._ids), caller_id=caller_id, ringing=set(admins))
        self.calls[call.id] = call
        await self.send(caller_id, {"type": "ringing", "call_id": call.id})
        caller = self.people[caller_id]
        for admin_id in admins:
            await self.send(admin_id, {"type": "incoming", "call_id": call.id,
                                       "from": {"id": caller_id, "name": caller.name, "role": caller.role}})

    async def accept(self, call: Call, admin_id: int) -> None:
        if admin_id not in call.ringing or call.answerer_id is not None:
            return
        call.answerer_id = admin_id
        for other in call.ringing - {admin_id}:
            await self.send(other, {"type": "taken", "call_id": call.id})  # a colleague answered
        call.ringing.clear()
        await self.send(call.caller_id, {"type": "accepted", "call_id": call.id,
                                         "by": {"id": admin_id, "name": self.people[admin_id].name}})

    async def decline(self, call: Call, admin_id: int) -> None:
        call.ringing.discard(admin_id)
        if not call.ringing and call.answerer_id is None:  # everyone said no
            del self.calls[call.id]
            await self.send(call.caller_id, {"type": "declined", "call_id": call.id})

    async def relay(self, call: Call, sender_id: int, data: dict | None) -> None:
        """Pass WebRTC connection details to the other person in the call, and nobody else."""
        if call.answerer_id is None or data is None:
            return
        parties = {call.caller_id: call.answerer_id, call.answerer_id: call.caller_id}
        if sender_id in parties:
            await self.send(parties[sender_id], {"type": "signal", "call_id": call.id, "data": data})

    async def end(self, call: Call, by: int) -> None:
        self.calls.pop(call.id, None)
        for user_id in {call.caller_id, call.answerer_id, *call.ringing} - {by, None}:
            await self.send(user_id, {"type": "ended", "call_id": call.id})


hub = CallHub()


@router.websocket("/api/calls/ws")
async def calls_socket(websocket: WebSocket):
    with session_factory() as session:
        user = user_for_token(session, websocket.cookies.get(SESSION_COOKIE))
        identity = (user.id, user.display_name, user.role) if user else None
    if identity is None:
        await websocket.close(code=4401)  # not logged in
        return

    user_id, name, role = identity
    await websocket.accept()
    hub.connect(user_id, name, role, websocket)
    await hub.broadcast_presence()
    try:
        while True:
            await hub.handle(user_id, await websocket.receive_json())
    except WebSocketDisconnect:
        pass
    finally:
        await hub.disconnect(user_id, websocket)
