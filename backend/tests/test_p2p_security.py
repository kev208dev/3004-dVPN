"""Regression tests: a member must not be able to abuse the P2P provider API."""
from __future__ import annotations

import base64
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any

os.environ["VPN3004_MOCK_WG"] = "1"

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from app.main import create_app

PASSWORD = "StrongPass123"
LOCAL_NODE = "kr-home-1"


def wg_key(n: int) -> str:
    return base64.b64encode(bytes([n]) * 32).decode("ascii")


class TestP2PSecurity(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.app = create_app(data_dir=root / "data", wg_conf_path=root / "wg0.conf")
        self.client = TestClient(self.app)

        boot = self.client.post("/api/v1/auth/bootstrap", json={"username": "admin", "password": PASSWORD})
        self.admin = self._auth(boot)
        inv = self.client.post("/api/v1/admin/invites", headers=self.admin, json={"max_uses": 5})
        self.code = inv.json()["code"]
        self.victim_id, self.victim = self._register("victim")
        self.mallory_id, self.mallory = self._register("mallory")

    @staticmethod
    def _auth(res: Any) -> dict[str, str]:
        return {"Authorization": f"Bearer {res.json()['access_token']}"}

    def _register(self, username: str) -> tuple[int, dict[str, str]]:
        res = self.client.post(
            "/api/v1/auth/register",
            json={"username": username, "password": PASSWORD, "invite_code": self.code},
        )
        self.assertEqual(res.status_code, 200)
        return res.json()["user"]["id"], self._auth(res)

    def _heartbeat(self, hdr: dict[str, str], node_id: str, **fields: Any) -> Any:
        body = {"node_id": node_id, "rtt_ms": 1, "public_key": wg_key(9), "endpoint": "203.0.113.9:51821"}
        return self.client.post("/api/v1/nodes/heartbeat", headers=hdr, json={**body, **fields})

    def _connect(self, hdr: dict[str, str], node_id: str) -> Any:
        return self.client.post(
            "/api/v1/connect",
            headers=hdr,
            json={"node_id": node_id, "device_uid": "test-pc", "device_name": "PC", "client_public_key": wg_key(3)},
        )

    def _settle(self, hdr: dict[str, str], node_id: str, **fields: Any) -> dict[str, Any]:
        body = {"session_id": "s", "consumer_user_id": self.victim_id, "node_id": node_id, "bytes_sent_delta": 10**9}
        res = self.client.post("/api/v1/billing/settle", headers=hdr, json={**body, **fields})
        self.assertEqual(res.status_code, 200)
        return res.json()

    def _points(self, hdr: dict[str, str]) -> float:
        return self.client.get("/api/v1/points/me", headers=hdr).json()["points"]

    def _node_row(self, node_id: str) -> dict[str, Any] | None:
        with self.app.state.db.conn() as c:
            row = c.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
        return dict(row) if row else None

    # 1. Billing

    def test_cannot_bill_user_who_never_connected(self) -> None:
        self.assertEqual(self._heartbeat(self.mallory, "evil").status_code, 200)
        for node_id in ("evil", "", "missing", LOCAL_NODE):
            with self.subTest(node_id=node_id):
                res = self._settle(self.mallory, node_id)
                self.assertEqual((res["action"], res["reason"]), ("STOP", "consumer_not_connected"))
                self.assertEqual(res["points_transferred"], 0.0)
        by_name = self._settle(self.mallory, "evil", consumer_user_id=None, consumer_username="victim")
        self.assertEqual(by_name["reason"], "consumer_not_connected")
        self.assertEqual(self._points(self.victim), 1000.0)
        self.assertEqual(self._points(self.mallory), 1000.0)

    def test_cannot_bill_through_another_providers_node(self) -> None:
        _, provider = self._register("provider")
        self._heartbeat(provider, "honest")
        self.assertEqual(self._connect(self.victim, "honest").status_code, 200)

        self.assertEqual(self._settle(self.mallory, "honest")["reason"], "consumer_not_connected")
        self.assertEqual(self._points(self.victim), 1000.0)

        self.assertEqual(self._settle(provider, "honest")["reason"], "settled")
        self.assertLess(self._points(self.victim), 1000.0)

    def test_cannot_bill_disabled_device(self) -> None:
        self._heartbeat(self.mallory, "evil")
        device_id = self._connect(self.victim, "evil").json()["device_id"]
        self.client.post(f"/api/v1/admin/devices/{device_id}/toggle", headers=self.admin)
        self.assertEqual(self._settle(self.mallory, "evil")["reason"], "consumer_not_connected")
        self.assertEqual(self._points(self.victim), 1000.0)

    # 2. Config injection

    def test_heartbeat_rejects_unsafe_fields(self) -> None:
        inject = "x\n[Interface]\nPostUp = touch /tmp/pwned\n#"
        cases = [
            {"name": inject},
            {"name": "x\rPostUp = id"},
            {"region": "K\nR"},
            {"country_flag": "K\nR"},
            {"myst_identity": inject},
            {"endpoint": "203.0.113.9:51821\nPostUp = id"},
            {"endpoint": "203.0.113.9"},
            {"endpoint": "203.0.113.9:70000"},
            {"subnet": "10.182.0.0/24\nPostUp = id"},
            {"subnet": "garbage"},
            {"server_ip": "10.182.0.1\nDNS = 6.6.6.6"},
        ]
        for fields in cases:
            with self.subTest(fields=fields):
                self.assertEqual(self._heartbeat(self.mallory, "evil", **fields).status_code, 422)
        self.assertIsNone(self._node_row("evil"))

    def test_heartbeat_accepts_legitimate_endpoints(self) -> None:
        for endpoint in ("203.0.113.9:51821", "my-home.example.com:51821", "[2001:db8::1]:51821", "p2p:0"):
            with self.subTest(endpoint=endpoint):
                res = self._heartbeat(self.mallory, "home", name="지원이의 MacBook (P2P)", endpoint=endpoint)
                self.assertEqual(res.status_code, 200)

    def test_admin_node_rejects_unsafe_fields(self) -> None:
        base = {
            "id": "remote-1",
            "name": "Remote",
            "region": "JP",
            "endpoint": "203.0.113.20:51820",
            "agent_url": "http://203.0.113.20:8000",
            "agent_secret": "secret-secret",
        }
        for field in ("name", "region", "endpoint", "subnet", "server_ip", "dns"):
            with self.subTest(field=field):
                body = {**base, field: "J\nP" if field == "region" else "1.1.1.1\nPostUp = id"}
                res = self.client.post("/api/v1/admin/nodes", headers=self.admin, json=body)
                self.assertEqual(res.status_code, 422)
        self.assertEqual(self.client.post("/api/v1/admin/nodes", headers=self.admin, json=base).status_code, 200)

    def test_connect_is_safe_with_previously_stored_bad_rows(self) -> None:
        self._heartbeat(self.mallory, "evil")
        with self.app.state.db.conn() as c:
            c.execute("UPDATE nodes SET name = ? WHERE id = 'evil'", ("x\n[Interface]\nPostUp = id\n#",))
        res = self._connect(self.victim, "evil")
        self.assertEqual(res.status_code, 200)
        lines = res.json()["config"].splitlines()
        self.assertEqual(lines.count("[Interface]"), 1)
        self.assertFalse([ln for ln in lines if ln.startswith("PostUp")])

        for column in ("endpoint", "subnet", "server_ip", "dns"):
            with self.subTest(column=column):
                self._heartbeat(self.mallory, "evil")
                with self.app.state.db.conn() as c:
                    c.execute(f"UPDATE nodes SET {column} = ? WHERE id = 'evil'", ("1.1.1.1:1\nPostUp = id",))
                self.assertEqual(self._connect(self.victim, "evil").status_code, 400)
                with self.app.state.db.conn() as c:
                    c.execute("UPDATE nodes SET dns = '1.1.1.1' WHERE id = 'evil'")

    # 3. Node ownership

    def test_member_cannot_take_over_local_node(self) -> None:
        before = self._node_row(LOCAL_NODE)
        self.assertEqual(self._heartbeat(self.mallory, LOCAL_NODE).status_code, 403)
        off = self.client.post(f"/api/v1/nodes/{LOCAL_NODE}/offline", headers=self.mallory)
        self.assertEqual(off.status_code, 403)
        with self.assertRaises(WebSocketDisconnect) as ctx:
            with self.client.websocket_connect(f"/api/v1/relay/provider/{LOCAL_NODE}", headers=self.mallory):
                pass
        self.assertEqual(ctx.exception.code, 4403)
        # Not even an admin may turn a server node into a P2P node by accident.
        self.assertEqual(self._heartbeat(self.admin, LOCAL_NODE).status_code, 409)
        self.assertEqual(self._node_row(LOCAL_NODE), before)

    def test_member_cannot_take_over_ownerless_p2p_node(self) -> None:
        self._heartbeat(self.victim, "orphan")
        with self.app.state.db.conn() as c:
            c.execute("UPDATE nodes SET provider_user_id = NULL WHERE id = 'orphan'")
        self.assertEqual(self._heartbeat(self.mallory, "orphan").status_code, 403)

    def test_owner_keeps_control_of_own_node(self) -> None:
        self._heartbeat(self.victim, "mine")
        self.assertEqual(self._heartbeat(self.mallory, "mine").status_code, 403)
        self.assertEqual(self._heartbeat(self.victim, "mine").status_code, 200)
        with self.client.websocket_connect("/api/v1/relay/provider/mine", headers=self.victim) as ws:
            ws.send_text("ping")
            self.assertEqual(ws.receive_text(), "pong")
        self.assertEqual(self.client.post("/api/v1/nodes/mine/offline", headers=self.victim).status_code, 200)

    def test_account_deletion_removes_owned_nodes(self) -> None:
        self._heartbeat(self.victim, "mine")
        res = self.client.request("DELETE", "/api/v1/me", headers=self.victim, json={"password": PASSWORD})
        self.assertEqual(res.status_code, 200)
        self.assertIsNone(self._node_row("mine"))
        self.assertIsNotNone(self._node_row(LOCAL_NODE))


if __name__ == "__main__":
    unittest.main()
