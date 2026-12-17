from __future__ import annotations

import json
import sys
import threading
import unittest
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from app.discovery_server import create_server


class TestPrivateDiscoveryServer(unittest.TestCase):
    def setUp(self) -> None:
        self.server, self.registry = create_server(host="127.0.0.1", port=0, ttl_seconds=120.0)
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def _req(self, method: str, path: str, body: dict | None = None) -> tuple[int, object]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(
            f"{self.base}{path}",
            data=data,
            method=method,
            headers={"Content-Type": "application/json", "Accept": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=3) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_proposal_lifecycle_and_zero_prices(self) -> None:
        # 1. Prices endpoint must always enforce zero crypto pricing
        code, prices = self._req("GET", "/api/v3/prices")
        self.assertEqual(code, 200)
        self.assertEqual(prices["defaults"]["current"]["price_per_gib"], 0)
        self.assertEqual(prices["defaults"]["current"]["price_per_hour"], 0)

        # 2. Register a proposal (even if caller sent non-zero price, server enforces 0)
        code, reg = self._req(
            "POST",
            "/api/v3/proposals",
            {
                "proposal": {
                    "provider_id": "0xpi3provider",
                    "service_type": "wireguard",
                    "location": {"country": "KR", "ip_type": "residential"},
                    "price": {"per_gib": 999, "per_hour": 99},
                }
            },
        )
        self.assertEqual(code, 202)
        self.assertEqual(reg["registered"], "0xpi3provider")

        # 3. Query proposals via v3 and v4
        code, items = self._req("GET", "/api/v3/proposals?service_type=wireguard&location_country=KR")
        self.assertEqual(code, 200)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["provider_id"], "0xpi3provider")
        self.assertEqual(items[0]["price"]["per_gib"], 0)
        self.assertEqual(items[0]["price"]["per_hour"], 0)

        # 4. Ping & health check
        code, _ = self._req("PUT", "/api/v3/proposals", {"provider_id": "0xpi3provider", "service_type": "wireguard"})
        self.assertEqual(code, 200)
        code, health = self._req("GET", "/api/v3/health")
        self.assertEqual(code, 200)
        self.assertEqual(health["active_proposals"], 1)

        # 5. Unregister removes proposal cleanly
        code, unreg = self._req("DELETE", "/api/v3/proposals", {"provider_id": "0xpi3provider"})
        self.assertEqual(code, 200)
        self.assertTrue(unreg["removed"])
        _, after = self._req("GET", "/api/v4/proposals")
        self.assertEqual(after, [])


if __name__ == "__main__":
    unittest.main()
