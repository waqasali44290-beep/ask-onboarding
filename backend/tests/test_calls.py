"""Help-desk calls: ringing, answering, relaying WebRTC details and hanging up."""
import pytest
from fastapi.testclient import TestClient

from app.api import calls
from app.main import app
from tests.conftest import login


@pytest.fixture
def phones(client, session_factory, monkeypatch):
    """Returns a function that opens the calls WebSocket as a given user."""
    monkeypatch.setattr(calls, "session_factory", session_factory)
    monkeypatch.setattr(calls, "hub", calls.CallHub())  # fresh state per test
    clients = []

    def phone(username: str):
        user_client = TestClient(app)
        login(user_client, username)
        clients.append(user_client)
        return user_client.websocket_connect("/api/calls/ws")

    return phone


def receive_until(socket, kind: str) -> dict:
    while True:
        message = socket.receive_json()
        if message["type"] == kind:
            return message


def test_call_is_answered_relayed_and_ended(phones):
    with phones("admin") as desk, phones("employee") as sara:
        assert receive_until(sara, "presence")["helpdesk_online"] is True

        sara.send_json({"type": "call"})
        call_id = receive_until(sara, "ringing")["call_id"]
        incoming = receive_until(desk, "incoming")
        assert incoming["from"]["name"] == "Test employee"

        desk.send_json({"type": "accept", "call_id": call_id})
        assert receive_until(sara, "accepted")["by"]["name"] == "Test admin"

        sara.send_json({"type": "signal", "call_id": call_id, "data": {"sdp": {"type": "offer", "sdp": "v=0"}}})
        assert receive_until(desk, "signal")["data"]["sdp"]["type"] == "offer"
        desk.send_json({"type": "signal", "call_id": call_id, "data": {"candidate": "c1"}})
        assert receive_until(sara, "signal")["data"] == {"candidate": "c1"}

        sara.send_json({"type": "hangup", "call_id": call_id})
        assert receive_until(desk, "ended")["call_id"] == call_id


def test_nobody_online_or_everyone_declines(phones):
    with phones("employee") as sara:
        sara.send_json({"type": "call"})
        assert receive_until(sara, "unavailable")["type"] == "unavailable"

    with phones("admin") as desk, phones("employee") as sara:
        sara.send_json({"type": "call"})
        call_id = receive_until(sara, "ringing")["call_id"]
        receive_until(desk, "incoming")
        desk.send_json({"type": "decline", "call_id": call_id})
        assert receive_until(sara, "declined")["call_id"] == call_id


def test_only_the_two_people_in_the_call_get_its_details(phones):
    with phones("admin") as desk, phones("employee") as sara, phones("manager") as omar:
        sara.send_json({"type": "call"})
        call_id = receive_until(sara, "ringing")["call_id"]
        desk.send_json({"type": "accept", "call_id": call_id})
        receive_until(sara, "accepted")

        omar.send_json({"type": "signal", "call_id": call_id, "data": {"candidate": "sneaky"}})  # not in the call
        omar.send_json({"type": "accept", "call_id": call_id})
        sara.send_json({"type": "signal", "call_id": call_id, "data": {"candidate": "real"}})
        assert receive_until(desk, "signal")["data"] == {"candidate": "real"}


def test_hanging_up_by_closing_the_tab_ends_the_call(phones):
    with phones("admin") as desk:
        with phones("employee") as sara:
            sara.send_json({"type": "call"})
            call_id = receive_until(sara, "ringing")["call_id"]
            desk.send_json({"type": "accept", "call_id": call_id})
            receive_until(sara, "accepted")
        assert receive_until(desk, "ended")["call_id"] == call_id  # Sara closed her tab


def test_calls_need_a_login(client):
    with pytest.raises(Exception):
        with TestClient(app).websocket_connect("/api/calls/ws") as socket:
            socket.receive_json()
