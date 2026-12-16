"""Unit tests for Mysterium sidecar wrapper, conflict/DNS hooks, and Provider worker."""
from __future__ import annotations

import unittest
from typing import Any

from vpn3004.myst_client import MystConfig, MystSidecarClient, TequilapiError
from vpn3004.network_hooks import is_warp_status_active
from vpn3004.provider_worker import ProviderWorker, ProviderWorkerConfig


class TestMystSidecarAndProviderWorker(unittest.TestCase):
    def test_private_daemon_command_flags_and_zero_price(self) -> None:
        cfg = MystConfig(
            myst_bin="/usr/local/bin/myst",
            broker_address="nats://10.77.0.1:4222",
            discovery_address="http://10.77.0.1:8050/api/v3",
            data_dir="/var/lib/3004-myst",
        )
        client = MystSidecarClient(config=cfg)
        cmd = client.build_daemon_command()
        self.assertIn("--broker-address=nats://10.77.0.1:4222", cmd)
        self.assertIn("--discovery.address=http://10.77.0.1:8050/api/v3", cmd)
        self.assertIn("--discovery.type=api", cmd)
        self.assertNotIn("--payment.price-gib=0", cmd)
        self.assertEqual(cmd[-1], "daemon")

    def test_conflict_and_dns_restore_hook_execution_order(self) -> None:
        events: list[str] = []

        def fake_http(method: str, path: str, payload: dict[str, Any] | None, timeout: float) -> tuple[int, Any]:
            events.append(f"tequilapi:{method}:{path}")
            if method == "PUT" and path == "/connection":
                return 200, {"status": "Connected"}
            if method == "DELETE" and path == "/connection":
                raise TequilapiError("simulated disconnect failure", 500)
            return 200, {}

        def pre_hook() -> dict[str, Any]:
            events.append("hook:pre_connect_conflict_check")
            return {"conflicts": ["Cloudflare WARP"], "paused": ["Cloudflare WARP"]}

        def post_hook() -> bool:
            events.append("hook:post_disconnect_dns_restore")
            return True

        client = MystSidecarClient(
            http_requester=fake_http,
            pre_connect_hook=pre_hook,
            post_disconnect_hook=post_hook,
        )

        # 1. Connect must run conflict check BEFORE Tequilapi PUT /connection
        res = client.connect("0xconsumer", "0xprovider")
        self.assertEqual(res["status"], "Connected")
        self.assertEqual(events, ["hook:pre_connect_conflict_check", "tequilapi:PUT:/connection"])

        # 2. Disconnect must ALWAYS run DNS restore hook even if Tequilapi raises
        events.clear()
        with self.assertRaises(TequilapiError):
            client.disconnect()
        self.assertEqual(events, ["tequilapi:DELETE:/connection", "hook:post_disconnect_dns_restore"])

        # 3. Failed connect must roll back via DNS restore hook
        def failing_connect(method: str, path: str, payload: dict[str, Any] | None, timeout: float) -> tuple[int, Any]:
            events.append(f"tequilapi:{method}:{path}")
            raise TequilapiError("handshake failed", 500)

        events.clear()
        client_fail = MystSidecarClient(
            http_requester=failing_connect,
            pre_connect_hook=pre_hook,
            post_disconnect_hook=post_hook,
        )
        with self.assertRaises(TequilapiError):
            client_fail.connect("0xconsumer", "0xprovider")
        self.assertEqual(
            events,
            [
                "hook:pre_connect_conflict_check",
                "tequilapi:PUT:/connection",
                "hook:post_disconnect_dns_restore",
            ],
        )

    def test_provider_worker_delta_settlement_heartbeat_and_stop_kill(self) -> None:
        # Simulated Tequilapi sessions progressing across 2 x 10s ticks
        tick = {"n": 0}
        killed_sessions: list[str] = []
        api_calls: list[tuple[str, str, dict[str, Any]]] = []

        def fake_tequilapi(method: str, path: str, payload: dict[str, Any] | None, timeout: float) -> tuple[int, Any]:
            if method == "GET" and path == "/sessions":
                if tick["n"] == 1:
                    return 200, {
                        "sessions": [
                            {
                                "id": "sess-alpha",
                                "consumer_user_id": 42,
                                "bytes_sent": 10_000_000,
                                "bytes_received": 20_000_000,
                            }
                        ]
                    }
                return 200, {
                    "sessions": [
                        {
                            "id": "sess-alpha",
                            "consumer_user_id": 42,
                            "bytes_sent": 15_000_000,      # +5,000,000 delta
                            "bytes_received": 35_000_000,  # +15,000,000 delta
                        }
                    ]
                }
            if method == "DELETE" and path.startswith("/sessions/"):
                killed_sessions.append(path.split("/sessions/", 1)[1])
                return 202, {}
            return 200, {}

        def fake_api(method: str, path: str, payload: dict[str, Any]) -> dict[str, Any]:
            api_calls.append((method, path, payload))
            if path == "/api/v1/billing/settle":
                if tick["n"] == 1:
                    return {"action": "CONTINUE", "consumer_points": 997.0, "provider_points": 1003.0}
                return {"action": "STOP", "reason": "insufficient_points", "consumer_points": 0.0}
            if path == "/api/v1/nodes/heartbeat":
                return {"node_id": payload["node_id"], "healthy": True}
            return {}

        myst = MystSidecarClient(http_requester=fake_tequilapi)
        worker = ProviderWorker(
            config=ProviderWorkerConfig(
                api_url="http://10.77.0.1:8000",
                token="mock-jwt",
                node_id="p2p-kr-pi",
                node_name="KR · Pi Provider",
                myst_identity="0xabc123",
            ),
            myst_client=myst,
            api_requester=fake_api,
            quality_probe=lambda _t: {
                "rtt_ms": 18.4,
                "packet_loss_pct": 0.0,
                "bandwidth_up_mbps": 85.0,
                "bandwidth_down_mbps": 110.0,
            },
        )

        # Tick 1: initial 10MB sent + 20MB received -> CONTINUE, heartbeat sent, no session killed
        tick["n"] = 1
        r1 = worker.run_once()
        self.assertEqual(r1["settlements"][0]["delta_sent"], 10_000_000)
        self.assertEqual(r1["settlements"][0]["delta_received"], 20_000_000)
        self.assertEqual(killed_sessions, [])
        hb_calls = [c for c in api_calls if c[1] == "/api/v1/nodes/heartbeat"]
        self.assertEqual(len(hb_calls), 1)
        self.assertEqual(hb_calls[0][2]["rtt_ms"], 18.4)
        self.assertEqual(hb_calls[0][2]["myst_identity"], "0xabc123")

        # Tick 2: delta +5MB sent, +15MB received -> API returns STOP -> immediate kill_session("sess-alpha")
        tick["n"] = 2
        r2 = worker.run_once()
        self.assertEqual(r2["settlements"][0]["delta_sent"], 5_000_000)
        self.assertEqual(r2["settlements"][0]["delta_received"], 15_000_000)
        self.assertEqual(killed_sessions, ["sess-alpha"])

    def test_warp_status_regex_guard(self) -> None:
        self.assertFalse(is_warp_status_active("Status update: Disconnected"))
        self.assertTrue(is_warp_status_active("Status update: Connected"))
        self.assertTrue(is_warp_status_active("Status update: Connecting"))


if __name__ == "__main__":
    unittest.main()
