"""Help-desk calls: a WebSocket that rings the help desk and relays WebRTC signalling,
plus admin routes for missed calls.

The voice itself goes browser-to-browser (WebRTC). The server only passes small
JSON messages: who is available, who is calling whom, and the connection details
("offer", "answer", "ICE candidates") the two browsers need to find each other.

Live call state is kept in memory, so this works with one backend process (as in
docker-compose). Several processes would need a shared store such as Redis.
"""
import asyncio
import itertools
from dataclasses import dataclass, field
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.auth import SESSION_COOKIE, current_user, require_role, user_for_token
from app.config import settings
from app.db import SessionLocal, get_session
from app.models import CallLog, Ticket, User
from app.schemas import MissedCallOut, TicketOut

router = APIRouter(tags=["calls"])

session_factory = SessionLocal  # replaced in tests
RING_SECONDS = 30  # unanswered calls stop ringing and become missed calls


@dataclass
class Call:
    id: int
    caller_id: int
    started_at: datetime
    ringing: set[int] = field(default_factory=set)  # admins whose phone is ringing
    answerer_id: int | None = None
    timeout: asyncio.Task | None = None


@dataclass
class Person:
    name: str
    role: str
    available: bool  # admins only: "taking calls" switch
    sockets: set[WebSocket] = field(default_factory=set)  # one per open browser tab


def log_call(caller_id: int, answerer_id: int | None, started_at: datetime) -> None:
    """Every call is recorded; unanswered ones show up as missed calls for the help desk."""
    with session_factory() as session:
        session.add(CallLog(caller_id=caller_id, answerer_id=answerer_id, started_at=started_at,
                            status="answered" if answerer_id else "missed"))
        session.commit()


class CallHub:
    def __init__(self):
        self.people: dict[int, Person] = {}
        self.calls: dict[int, Call] = {}
        self._ids = itertools.count(1)

    # ---------- connections and availability ----------

    async def connect(self, user: User, socket: WebSocket) -> None:
        person = self.people.setdefault(user.id, Person(user.display_name, user.role, user.available_for_calls))
        person.sockets.add(socket)
        if person.role == "admin":
            await socket.send_json({"type": "availability", "available": person.available})
        await self.broadcast_presence()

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

    async def set_available(self, admin_id: int, available: bool) -> None:
        person = self.people[admin_id]
        if person.role != "admin":
            return
        person.available = available
        with session_factory() as session:  # remembered across reloads and restarts
            session.get(User, admin_id).available_for_calls = available
            session.commit()
        await self.send(admin_id, {"type": "availability", "available": available})
        await self.broadcast_presence()

    def helpdesk_online(self) -> list[int]:
        return [user_id for user_id, p in self.people.items() if p.role == "admin" and p.available]

    async def send(self, user_id: int, message: dict) -> None:
        person = self.people.get(user_id)
        for socket in list(person.sockets if person else ()):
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
        if kind == "availability":
            await self.set_available(user_id, bool(message.get("available")))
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
        now = datetime.now(timezone.utc)
        admins = self.helpdesk_online()
        if not admins:
            log_call(caller_id, None, now)  # nobody available: the help desk sees it as missed
            await self.send(caller_id, {"type": "unavailable"})
            return
        call = Call(id=next(self._ids), caller_id=caller_id, started_at=now, ringing=set(admins))
        call.timeout = asyncio.create_task(self._stop_ringing_later(call))
        self.calls[call.id] = call
        await self.send(caller_id, {"type": "ringing", "call_id": call.id})
        caller = self.people[caller_id]
        for admin_id in admins:
            await self.send(admin_id, {"type": "incoming", "call_id": call.id,
                                       "from": {"id": caller_id, "name": caller.name, "role": caller.role}})

    async def _stop_ringing_later(self, call: Call) -> None:
        await asyncio.sleep(RING_SECONDS)
        if call.id in self.calls and call.answerer_id is None:
            await self.send(call.caller_id, {"type": "no_answer", "call_id": call.id})
            await self.end(call, by=call.caller_id)  # tells the ringing admins and logs it as missed

    async def accept(self, call: Call, admin_id: int) -> None:
        if admin_id not in call.ringing or call.answerer_id is not None:
            return
        call.answerer_id = admin_id
        if call.timeout:
            call.timeout.cancel()
        for other in call.ringing - {admin_id}:
            await self.send(other, {"type": "taken", "call_id": call.id})  # a colleague answered
        call.ringing.clear()
        await self.send(call.caller_id, {"type": "accepted", "call_id": call.id,
                                         "by": {"id": admin_id, "name": self.people[admin_id].name}})

    async def decline(self, call: Call, admin_id: int) -> None:
        call.ringing.discard(admin_id)
        if not call.ringing and call.answerer_id is None:  # everyone said no
            await self.send(call.caller_id, {"type": "declined", "call_id": call.id})
            await self.end(call, by=call.caller_id)

    async def relay(self, call: Call, sender_id: int, data: dict | None) -> None:
        """Pass WebRTC connection details to the other person in the call, and nobody else."""
        if call.answerer_id is None or data is None:
            return
        parties = {call.caller_id: call.answerer_id, call.answerer_id: call.caller_id}
        if sender_id in parties:
            await self.send(parties[sender_id], {"type": "signal", "call_id": call.id, "data": data})

    async def end(self, call: Call, by: int) -> None:
        if self.calls.pop(call.id, None) is None:
            return  # already ended
        if call.timeout and call.timeout is not asyncio.current_task():
            call.timeout.cancel()
        log_call(call.caller_id, call.answerer_id, call.started_at)
        for user_id in {call.caller_id, call.answerer_id, *call.ringing} - {by, None}:
            await self.send(user_id, {"type": "ended", "call_id": call.id})


hub = CallHub()


@router.websocket("/api/calls/ws")
async def calls_socket(websocket: WebSocket):
    with session_factory() as session:
        user = user_for_token(session, websocket.cookies.get(SESSION_COOKIE))
        if user is not None:
            session.expunge(user)  # keep the loaded fields after the session closes
    if user is None:
        await websocket.close(code=4401)  # not logged in
        return

    await websocket.accept()
    await hub.connect(user, websocket)
    try:
        while True:
            await hub.handle(user.id, await websocket.receive_json())
    except WebSocketDisconnect:
        pass
    finally:
        await hub.disconnect(user.id, websocket)


@router.get("/api/calls/ice-servers")
def ice_servers(_: User = Depends(current_user)) -> list[dict]:
    """Servers the browsers use to find a network path. Served from the backend so TURN
    credentials stay in .env instead of being built into the frontend code."""
    servers: list[dict] = [{"urls": "stun:stun.l.google.com:19302"}]
    if settings.turn_url:
        servers.append({"urls": settings.turn_url.split(","), "username": settings.turn_username,
                        "credential": settings.turn_credential})
    return servers


# ---------- missed calls (admin) ----------

@router.get("/api/calls/missed", response_model=list[MissedCallOut])
def missed_calls(_: User = Depends(require_role("admin")), session: Session = Depends(get_session)):
    """Missed calls nobody has followed up yet, newest first."""
    rows = session.execute(
        select(CallLog, User.display_name)
        .join(User, User.id == CallLog.caller_id)
        .where(CallLog.status == "missed", CallLog.ticket_id.is_(None), CallLog.dismissed.is_(False))
        .order_by(CallLog.id.desc())
        .limit(50)
    )
    return [MissedCallOut(id=call.id, caller_name=name, started_at=call.started_at) for call, name in rows]


@router.post("/api/calls/{call_id}/ticket", response_model=TicketOut, status_code=201)
def missed_call_to_ticket(call_id: int, _: User = Depends(require_role("admin")), session: Session = Depends(get_session)):
    call = _missed_or_404(session, call_id)
    caller = session.get(User, call.caller_id)
    when = call.started_at.strftime("%d %b %Y, %H:%M UTC")
    ticket = Ticket(
        title=f"Call back {caller.display_name}",
        question=f"{caller.display_name} called the help desk on {when} and nobody answered. Please call them back.",
        user_id=caller.id,  # the caller sees it under My tickets
        user_name=caller.display_name,
    )
    session.add(ticket)
    session.flush()
    call.ticket_id = ticket.id
    session.commit()
    return ticket


@router.post("/api/calls/{call_id}/dismiss", status_code=204)
def dismiss_missed_call(call_id: int, _: User = Depends(require_role("admin")), session: Session = Depends(get_session)):
    _missed_or_404(session, call_id).dismissed = True
    session.commit()


def _missed_or_404(session: Session, call_id: int) -> CallLog:
    call = session.get(CallLog, call_id)
    if call is None or call.status != "missed":
        raise HTTPException(404, "Missed call not found.")
    return call
