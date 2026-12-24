"""End-to-end tests for 3004-VPN FastAPI Control Plane."""
from __future__ import annotations

import base64
import os
import tempfile
import unittest
from pathlib import Path

os.environ["VPN3004_MOCK_WG"] = "1"

from fastapi.testclient import TestClient
from app.main import create_app


class TestControlPlaneAPI(unittest.TestCase):
    def test_full_lifecycle(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            wg_conf = root / "wg0.conf"
            wg_conf.write_text(
                "[Interface]\nAddress = 10.77.0.1/24\nListenPort = 51820\nPrivateKey = K\n\n"
                "[Peer]\nPublicKey = EXISTING1\nAllowedIPs = 10.77.0.2/32\n\n"
                "[Peer]\nPublicKey = EXISTING2\nAllowedIPs = 10.77.0.3/32\n",
                encoding="utf-8",
            )
            app = create_app(data_dir=root / "data", wg_conf_path=wg_conf)
            client = TestClient(app)

            # 1. Health check shows bootstrap required
            h = client.get("/api/v1/health").json()
            self.assertTrue(h["bootstrap_required"])

            # 2. Bootstrap initial admin
            boot = client.post("/api/v1/auth/bootstrap", json={"username": "admin", "password": "password123"})
            self.assertEqual(boot.status_code, 200)
            admin_token = boot.json()["access_token"]
            admin_hdr = {"Authorization": f"Bearer {admin_token}"}

            # 3. Admin creates an invite code for family/friend
            inv = client.post("/api/v1/admin/invites", headers=admin_hdr, json={"memo": "brother", "max_uses": 1})
            self.assertEqual(inv.status_code, 200)
            code = inv.json()["code"]
            self.assertTrue(code.startswith("3004-"))

            # 4. Friend registers with invite code
            reg = client.post(
                "/api/v1/auth/register",
                json={"username": "brother", "password": "secret4567", "invite_code": code},
            )
            self.assertEqual(reg.status_code, 200)
            user_token = reg.json()["access_token"]
            user_hdr = {"Authorization": f"Bearer {user_token}"}

            # 5. List nodes
            nodes = client.get("/api/v1/nodes", headers=user_hdr).json()
            self.assertEqual(len(nodes), 1)
            node_id = nodes[0]["id"]

            # 6. Connect device -> skips 10.77.0.2 & .3 and allocates 10.77.0.4!
            conn1 = client.post(
                "/api/v1/connect",
                headers=user_hdr,
                json={
                    "node_id": node_id,
                    "device_uid": "win-brother-01",
                    "device_name": "Brother Laptop",
                    "platform": "windows",
                    "mode": "full",
                },
            )
            self.assertEqual(conn1.status_code, 200)
            c1_data = conn1.json()
            self.assertEqual(c1_data["assigned_ip"], "10.77.0.2")
            self.assertIn("AllowedIPs = 0.0.0.0/0, ::/0", c1_data["config"])
            self.assertTrue(c1_data.get("preshared_key"))
            self.assertIn(f"PresharedKey = {c1_data['preshared_key']}", c1_data["config"])

            # Reconnecting same device_uid keeps same IP 10.77.0.2 and same PSK
            conn2 = client.post(
                "/api/v1/connect",
                headers=user_hdr,
                json={
                    "node_id": node_id,
                    "device_uid": "win-brother-01",
                    "device_name": "Brother Laptop",
                    "platform": "windows",
                    "mode": "full",
                },
            )
            self.assertEqual(conn2.json()["assigned_ip"], "10.77.0.2")
            self.assertEqual(conn2.json()["preshared_key"], c1_data["preshared_key"])

            # Raw unmanaged peers in wg0.conf were purged; only 3004-managed peer with PSK remains!
            rendered_conf = wg_conf.read_text(encoding="utf-8")
            self.assertNotIn("AllowedIPs = 10.77.0.3/32", rendered_conf)
            self.assertIn("AllowedIPs = 10.77.0.2/32", rendered_conf)
            self.assertIn(f"PresharedKey = {c1_data['preshared_key']}", rendered_conf)

            # 7. Admin disables device -> reconnect fails with 403
            dev_id = c1_data["device_id"]
            tog = client.post(f"/api/v1/admin/devices/{dev_id}/toggle", headers=admin_hdr)
            self.assertFalse(tog.json()["enabled"])

            blocked = client.post(
                "/api/v1/connect",
                headers=user_hdr,
                json={
                    "node_id": node_id,
                    "device_uid": "win-brother-01",
                    "device_name": "Brother Laptop",
                    "platform": "windows",
                },
            )
            self.assertEqual(blocked.status_code, 403)

            # 8. Member can view & delete ONLY their own devices via /api/v1/my-devices
            my_devs = client.get("/api/v1/my-devices", headers=user_hdr)
            self.assertEqual(my_devs.status_code, 200)
            self.assertEqual(len(my_devs.json()), 1)
            self.assertEqual(my_devs.json()[0]["platform"], "windows")

            # Member cannot access admin overview before promotion
            self.assertEqual(client.get("/api/v1/admin/overview", headers=user_hdr).status_code, 403)

            # Admin promotes member to admin -> now can access admin overview
            member_id = reg.json()["user"]["id"]
            prom = client.post(
                f"/api/v1/admin/users/{member_id}/role",
                headers=admin_hdr,
                json={"role": "admin"},
            )
            self.assertEqual(prom.status_code, 200)
            self.assertEqual(prom.json()["role"], "admin")
            ov_res = client.get("/api/v1/admin/overview", headers=user_hdr)
            self.assertEqual(ov_res.status_code, 200)
            self.assertIn("onboarding_tunnel", ov_res.json())

            tun_res = client.post("/api/v1/admin/tunnel/restart", headers=admin_hdr)
            self.assertEqual(tun_res.status_code, 200)
            self.assertTrue(tun_res.json()["active"])

            # Member deletes own device cleanly
            del_my = client.delete(f"/api/v1/my-devices/{dev_id}", headers=user_hdr)
            self.assertEqual(del_my.status_code, 200)
            self.assertEqual(len(client.get("/api/v1/my-devices", headers=user_hdr).json()), 0)

            # 9. In-app account deletion removes devices/peers & revokes token
            conn3 = client.post(
                "/api/v1/connect",
                headers=user_hdr,
                json={
                    "node_id": node_id,
                    "device_uid": "mob-brother-02",
                    "device_name": "Brother Phone",
                    "platform": "ios",
                    "mode": "full",
                },
            )
            self.assertEqual(conn3.status_code, 200)
            pub3 = conn3.json()["client_public_key"]
            self.assertIn(pub3, wg_conf.read_text(encoding="utf-8"))

            # Wrong password fails
            bad_del = client.request("DELETE", "/api/v1/me", headers=user_hdr, json={"password": "wrong"})
            self.assertEqual(bad_del.status_code, 400)

            # Correct password permanently deletes account and removes WireGuard peer
            ok_del = client.request("DELETE", "/api/v1/me", headers=user_hdr, json={"password": "secret4567"})
            self.assertEqual(ok_del.status_code, 200)
            self.assertTrue(ok_del.json()["deleted"])
            self.assertNotIn(pub3, wg_conf.read_text(encoding="utf-8"))
            self.assertEqual(client.get("/api/v1/me", headers=user_hdr).status_code, 403)

    def test_security_hardening(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            wg_conf = root / "wg0.conf"
            wg_conf.write_text(
                "[Interface]\nAddress = 10.77.0.1/24\nListenPort = 51820\nPrivateKey = K\n",
                encoding="utf-8",
            )
            app = create_app(data_dir=root / "data", wg_conf_path=wg_conf)
            client = TestClient(app)

            # 1. Docs disabled by default & security headers present
            docs_res = client.get("/docs")
            self.assertEqual(docs_res.status_code, 404)
            health_res = client.get("/api/v1/health")
            self.assertEqual(health_res.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(health_res.headers.get("x-frame-options"), "DENY")

            # 2. Weak password rejected with Korean guidance
            weak = client.post("/api/v1/auth/bootstrap", json={"username": "admin", "password": "weak"})
            self.assertEqual(weak.status_code, 422)
            self.assertIn("10자 이상", weak.text)

            # Valid strong password succeeds
            boot = client.post("/api/v1/auth/bootstrap", json={"username": "admin", "password": "StrongPass123"})
            self.assertEqual(boot.status_code, 200)
            old_token = boot.json()["access_token"]
            old_hdr = {"Authorization": f"Bearer {old_token}"}

            # 3. Config injection via device_name newline & bad WireGuard key rejected
            nodes = client.get("/api/v1/nodes", headers=old_hdr).json()
            node_id = nodes[0]["id"]
            inj = client.post(
                "/api/v1/connect",
                headers=old_hdr,
                json={
                    "node_id": node_id,
                    "device_uid": "dev-inject-1",
                    "device_name": "Evil\n[Peer]\nPublicKey = HACK",
                    "platform": "windows",
                },
            )
            self.assertEqual(inj.status_code, 422)

            bad_key = client.post(
                "/api/v1/connect",
                headers=old_hdr,
                json={
                    "node_id": node_id,
                    "device_uid": "dev-badkey-1",
                    "device_name": "Normal PC",
                    "platform": "windows",
                    "client_public_key": "not-a-valid-wg-key",
                },
            )
            self.assertEqual(bad_key.status_code, 422)

            # 4. Password change bumps token_version -> invalidates old token, returns fresh token
            chg = client.post(
                "/api/v1/auth/change-password",
                headers=old_hdr,
                json={"current_password": "StrongPass123", "new_password": "NewStrongPass99"},
            )
            self.assertEqual(chg.status_code, 200)
            new_token = chg.json()["access_token"]
            self.assertNotEqual(old_token, new_token)

            self.assertEqual(client.get("/api/v1/me", headers=old_hdr).status_code, 401)
            self.assertEqual(
                client.get("/api/v1/me", headers={"Authorization": f"Bearer {new_token}"}).status_code,
                200,
            )

            # 5. Brute-force login rate limiting (5 failures -> 6th blocked with 429)
            for _ in range(5):
                r = client.post("/api/v1/auth/login", json={"username": "admin", "password": "WrongPassword1"})
                self.assertEqual(r.status_code, 401)
            blocked = client.post("/api/v1/auth/login", json={"username": "admin", "password": "NewStrongPass99"})
            self.assertEqual(blocked.status_code, 429)
            self.assertIn("retry-after", blocked.headers)

    def test_dvpn_billing_self_dealing_stop_and_heartbeat_filtering(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            wg_conf = root / "wg0.conf"
            wg_conf.write_text("[Interface]\nAddress = 10.77.0.1/24\nListenPort = 51820\nPrivateKey = K\n", encoding="utf-8")
            app = create_app(data_dir=root / "data", wg_conf_path=wg_conf)
            client = TestClient(app)

            # 1. Bootstrap provider (admin) & invite consumer -> both receive 1,000 seed points
            boot = client.post("/api/v1/auth/bootstrap", json={"username": "provider1", "password": "StrongPass123"})
            self.assertEqual(boot.status_code, 200)
            self.assertEqual(boot.json()["user"]["points"], 1000.0)
            prov_id = boot.json()["user"]["id"]
            prov_hdr = {"Authorization": f"Bearer {boot.json()['access_token']}"}

            inv = client.post("/api/v1/admin/invites", headers=prov_hdr, json={"memo": "consumer", "max_uses": 1})
            reg = client.post(
                "/api/v1/auth/register",
                json={"username": "consumer1", "password": "StrongPass123", "invite_code": inv.json()["code"]},
            )
            self.assertEqual(reg.status_code, 200)
            self.assertEqual(reg.json()["user"]["points"], 1000.0)
            cons_id = reg.json()["user"]["id"]
            cons_hdr = {"Authorization": f"Bearer {reg.json()['access_token']}"}

            # 2. Healthy P2P heartbeat appears in /api/v1/nodes; high-RTT (>200ms) node is filtered out
            hb_ok = client.post(
                "/nodes/heartbeat",
                headers=prov_hdr,
                json={
                    "node_id": "p2p-kr-home",
                    "name": "KR · P2P Home",
                    "region": "KR",
                    "myst_identity": "0x1111111111111111111111111111111111111111",
                    "public_key": base64.b64encode(b"\x11" * 32).decode("ascii"),
                    "endpoint": "203.0.113.10:51821",
                    "rtt_ms": 24.5,
                    "bandwidth_up_mbps": 95.0,
                    "bandwidth_down_mbps": 120.0,
                    "packet_loss_pct": 0.1,
                },
            )
            self.assertEqual(hb_ok.status_code, 200)
            self.assertTrue(hb_ok.json()["healthy"])

            hb_bad = client.post(
                "/nodes/heartbeat",
                headers=prov_hdr,
                json={
                    "node_id": "p2p-bad-wifi",
                    "name": "KR · Unstable WiFi",
                    "region": "KR",
                    "myst_identity": "0x2222222222222222222222222222222222222222",
                    "rtt_ms": 265.0,
                    "packet_loss_pct": 0.5,
                },
            )
            self.assertEqual(hb_bad.status_code, 200)
            self.assertFalse(hb_bad.json()["healthy"])
            self.assertEqual(hb_bad.json()["filtered_reason"], "high_rtt")

            visible_ids = [n["id"] for n in client.get("/api/v1/nodes", headers=cons_hdr).json()]
            self.assertIn("p2p-kr-home", visible_ids)
            self.assertNotIn("p2p-bad-wifi", visible_ids)

            # Stale heartbeat (>30s ago) is also filtered out automatically
            with app.state.db.conn() as c:
                c.execute("UPDATE nodes SET last_heartbeat_at = last_heartbeat_at - 45 WHERE id = 'p2p-kr-home'")
            stale_ids = [n["id"] for n in client.get("/api/v1/nodes", headers=cons_hdr).json()]
            self.assertNotIn("p2p-kr-home", stale_ids)

            # Billing requires the consumer to have connected to the provider's node
            conn = client.post(
                "/api/v1/connect",
                headers=cons_hdr,
                json={"node_id": "p2p-kr-home", "device_uid": "consumer-pc", "device_name": "Consumer PC"},
            )
            self.assertEqual(conn.status_code, 200)

            # 3. Atomic billing settlement: 100 MB (10 points at 10MB/pt) transferred consumer -> provider
            settle1 = client.post(
                "/billing/settle",
                headers=prov_hdr,
                json={
                    "session_id": "sess-001",
                    "consumer_user_id": cons_id,
                    "node_id": "p2p-kr-home",
                    "bytes_sent_delta": 40 * 1024 * 1024,
                    "bytes_received_delta": 60 * 1024 * 1024,
                },
            )
            self.assertEqual(settle1.status_code, 200)
            s1 = settle1.json()
            self.assertEqual(s1["action"], "CONTINUE")
            self.assertEqual(s1["points_transferred"], 10.0)
            self.assertEqual(s1["consumer_points"], 990.0)
            self.assertEqual(s1["provider_points"], 1010.0)
            self.assertFalse(s1["self_dealing_blocked"])

            # 4. Anti-abuse self-dealing: same user_id on both ends -> 0 points delta
            self_deal = client.post(
                "/billing/settle",
                headers=prov_hdr,
                json={
                    "session_id": "sess-self",
                    "consumer_user_id": prov_id,
                    "node_id": "p2p-kr-home",
                    "bytes_sent_delta": 500 * 1024 * 1024,
                    "bytes_received_delta": 500 * 1024 * 1024,
                },
            )
            self.assertEqual(self_deal.status_code, 200)
            sd = self_deal.json()
            self.assertEqual(sd["action"], "CONTINUE")
            self.assertEqual(sd["points_transferred"], 0.0)
            self.assertTrue(sd["self_dealing_blocked"])
            self.assertEqual(sd["provider_points"], 1010.0)

            # 5. Insufficient points -> STOP action returned so Provider terminates session
            exhaust = client.post(
                "/billing/settle",
                headers=prov_hdr,
                json={
                    "session_id": "sess-001",
                    "consumer_user_id": cons_id,
                    "node_id": "p2p-kr-home",
                    "bytes_sent_delta": 0,
                    "bytes_received_delta": 20000 * 1024 * 1024,
                },
            )
            self.assertEqual(exhaust.status_code, 200)
            ex = exhaust.json()
            self.assertEqual(ex["action"], "STOP")
            self.assertEqual(ex["reason"], "insufficient_points")
            self.assertEqual(ex["consumer_points"], 0.0)

            # 6. /api/v1/points/me returns updated balance and full ledger audit trail
            summary = client.get("/api/v1/points/me", headers=cons_hdr).json()
            self.assertEqual(summary["points"], 0.0)
            self.assertGreaterEqual(len(summary["ledger"]), 2)

    def test_pure_wireguard_p2p_provider_and_consumer_flow(self) -> None:
        import base64

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            wg_conf = root / "wg0.conf"
            wg_conf.write_text("[Interface]\nAddress = 10.77.0.1/24\nListenPort = 51820\nPrivateKey = K\n", encoding="utf-8")
            app = create_app(data_dir=root / "data", wg_conf_path=wg_conf)
            client = TestClient(app)

            prov_pub = base64.b64encode(b"\x11" * 32).decode("ascii")
            cons_pub = base64.b64encode(b"\x22" * 32).decode("ascii")

            boot = client.post("/api/v1/auth/bootstrap", json={"username": "homeA", "password": "StrongPass123"})
            prov_hdr = {"Authorization": f"Bearer {boot.json()['access_token']}"}
            inv = client.post("/api/v1/admin/invites", headers=prov_hdr, json={"memo": "friendB", "max_uses": 1})
            reg = client.post(
                "/api/v1/auth/register",
                json={"username": "friendB", "password": "StrongPass123", "invite_code": inv.json()["code"]},
            )
            cons_id = reg.json()["user"]["id"]
            cons_hdr = {"Authorization": f"Bearer {reg.json()['access_token']}"}

            # 1. Provider A registers its WireGuard public key & UDP endpoint via heartbeat
            hb1 = client.post(
                "/api/v1/nodes/heartbeat",
                headers=prov_hdr,
                json={
                    "node_id": "p2p-home-a",
                    "name": "Home A (P2P)",
                    "region": "KR",
                    "public_key": prov_pub,
                    "endpoint": "203.0.113.10:51821",
                    "subnet": "10.182.0.0/24",
                    "server_ip": "10.182.0.1",
                    "rtt_ms": 14.0,
                    "packet_loss_pct": 0.0,
                },
            )
            self.assertEqual(hb1.status_code, 200)
            self.assertTrue(hb1.json()["healthy"])
            self.assertEqual(hb1.json()["desired_peers"], [])

            # 2. Friend B sees Home A as p2p_provider with WireGuard public_key
            nodes = client.get("/api/v1/nodes", headers=cons_hdr).json()
            p2p_node = next(n for n in nodes if n["id"] == "p2p-home-a")
            self.assertEqual(p2p_node["node_type"], "p2p_provider")
            self.assertEqual(p2p_node["public_key"], prov_pub)
            self.assertEqual(p2p_node["endpoint"], "203.0.113.10:51821")

            # 3. Friend B connects to Home A via standard /api/v1/connect (no RemoteNodeAgentClient!)
            conn = client.post(
                "/api/v1/connect",
                headers=cons_hdr,
                json={
                    "node_id": "p2p-home-a",
                    "device_uid": "win-friend-b",
                    "device_name": "Friend PC",
                    "platform": "windows",
                    "mode": "full",
                    "client_public_key": cons_pub,
                },
            )
            self.assertEqual(conn.status_code, 200)
            cdata = conn.json()
            self.assertEqual(cdata["server_public_key"], prov_pub)
            self.assertEqual(cdata["endpoint"], "203.0.113.10:51821")
            self.assertEqual(cdata["assigned_ip"], "10.182.0.2")
            self.assertIn(f"PublicKey = {prov_pub}", cdata["config"])
            self.assertIn("Endpoint = 203.0.113.10:51821", cdata["config"])

            # 4. Home A's next heartbeat receives Friend B in desired_peers
            hb2 = client.post(
                "/api/v1/nodes/heartbeat",
                headers=prov_hdr,
                json={
                    "node_id": "p2p-home-a",
                    "name": "Home A (P2P)",
                    "region": "KR",
                    "public_key": prov_pub,
                    "endpoint": "203.0.113.10:51821",
                    "rtt_ms": 12.0,
                    "packet_loss_pct": 0.0,
                },
            )
            self.assertEqual(hb2.status_code, 200)
            peers = hb2.json()["desired_peers"]
            self.assertEqual(len(peers), 1)
            self.assertEqual(peers[0]["public_key"], cons_pub)
            self.assertEqual(peers[0]["assigned_ip"], "10.182.0.2")
            self.assertEqual(peers[0]["user_id"], cons_id)

            # 5. Zero points removes peer from desired_peers and blocks reconnect
            with app.state.db.conn() as c:
                c.execute("UPDATE users SET points = 0.0 WHERE id = ?", (cons_id,))
            hb3 = client.post(
                "/api/v1/nodes/heartbeat",
                headers=prov_hdr,
                json={
                    "node_id": "p2p-home-a",
                    "public_key": prov_pub,
                    "endpoint": "203.0.113.10:51821",
                    "rtt_ms": 12.0,
                },
            )
            self.assertEqual(hb3.json()["desired_peers"], [])
            blocked = client.post(
                "/api/v1/connect",
                headers=cons_hdr,
                json={
                    "node_id": "p2p-home-a",
                    "device_uid": "win-friend-b",
                    "device_name": "Friend PC",
                    "platform": "windows",
                },
            )
            self.assertEqual(blocked.status_code, 402)

            # 6. Provider goes offline -> immediately removed from /api/v1/nodes
            off = client.post("/api/v1/nodes/p2p-home-a/offline", headers=prov_hdr)
            self.assertEqual(off.status_code, 200)
            after_ids = [n["id"] for n in client.get("/api/v1/nodes", headers=prov_hdr).json()]
            self.assertNotIn("p2p-home-a", after_ids)

    def test_admin_update_user_points_set_adjust_and_audit(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            wg_conf = root / "wg0.conf"
            wg_conf.write_text("[Interface]\nAddress = 10.77.0.1/24\nListenPort = 51820\nPrivateKey = K\n", encoding="utf-8")
            app = create_app(data_dir=root / "data", wg_conf_path=wg_conf)
            client = TestClient(app)

            boot = client.post("/api/v1/auth/bootstrap", json={"username": "admin1", "password": "StrongPass123"})
            admin_hdr = {"Authorization": f"Bearer {boot.json()['access_token']}"}
            inv = client.post("/api/v1/admin/invites", headers=admin_hdr, json={"memo": "member", "max_uses": 1})
            reg = client.post(
                "/api/v1/auth/register",
                json={"username": "member1", "password": "StrongPass123", "invite_code": inv.json()["code"]},
            )
            member_id = reg.json()["user"]["id"]
            member_hdr = {"Authorization": f"Bearer {reg.json()['access_token']}"}

            # Non-admin must be rejected
            denied = client.post(
                f"/api/v1/admin/users/{member_id}/points",
                headers=member_hdr,
                json={"mode": "set", "amount": 5000},
            )
            self.assertEqual(denied.status_code, 403)

            # Set mode: 1000 -> 250
            res_set = client.post(
                f"/api/v1/admin/users/{member_id}/points",
                headers=admin_hdr,
                json={"mode": "set", "amount": 250, "reason": "시연 테스트"},
            )
            self.assertEqual(res_set.status_code, 200)
            body_set = res_set.json()
            self.assertEqual(body_set["old_points"], 1000.0)
            self.assertEqual(body_set["points"], 250.0)
            self.assertEqual(body_set["delta"], -750.0)
            self.assertEqual(body_set["reason"], "admin:admin1:시연 테스트")

            # Adjust mode (+): 250 -> 400.5
            res_add = client.post(
                f"/api/v1/admin/users/{member_id}/points",
                headers=admin_hdr,
                json={"mode": "adjust", "amount": 150.5, "reason": "보너스"},
            )
            self.assertEqual(res_add.status_code, 200)
            self.assertEqual(res_add.json()["points"], 400.5)
            self.assertEqual(res_add.json()["delta"], 150.5)

            # Negative final balance must be blocked
            res_neg = client.post(
                f"/api/v1/admin/users/{member_id}/points",
                headers=admin_hdr,
                json={"mode": "adjust", "amount": -500},
            )
            self.assertEqual(res_neg.status_code, 400)

            # Ledger records both admin operations for the member
            summary = client.get("/api/v1/points/me", headers=member_hdr).json()
            self.assertEqual(summary["points"], 400.5)
            reasons = [entry["reason"] for entry in summary["ledger"]]
            self.assertIn("admin:admin1:시연 테스트", reasons)
            self.assertIn("admin:admin1:보너스", reasons)


if __name__ == "__main__":
    unittest.main()
