"""3004 dVPN — Lightweight Mysterium-compatible Private Discovery Server (v3/v4).

Runs with pure Python stdlib (~20 MB RAM, ideal for Raspberry Pi 3/4) so `myst` 1.43+
nodes stay isolated from Mysterium mainnet and enforce zero crypto pricing (`price=0`).
"""

from __future__ import annotations

import http.server
import json
import os
import threading
import time
import urllib.parse
from typing import Any


ZERO_PRICE_RESPONSE: dict[str, Any] = {
    "defaults": {
        "current": {
            "price_per_hour": 0,
            "price_per_gib": 0,
        },
        "previous": {
            "price_per_hour": 0,
            "price_per_gib": 0,
        },
    },
    "per_country": {},
    "current_valid_until": "2099-12-31T23:59:59Z",
    "previous_valid_until": "2099-12-31T23:59:59Z",
}


class ProposalRegistry:
    """Thread-safe in-memory proposal store with TTL expiration and zero-price enforcement."""

    def __init__(self, ttl_seconds: float = 180.0, clock: Any = time.monotonic) -> None:
        self._ttl = max(10.0, float(ttl_seconds))
        self._clock = clock
        self._lock = threading.Lock()
        self._entries: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}

    @staticmethod
    def _extract_proposal(payload: dict[str, Any]) -> dict[str, Any]:
        proposal = payload.get("proposal")
        if isinstance(proposal, dict):
            return dict(proposal)
        return dict(payload)

    @staticmethod
    def _normalize_proposal(raw: dict[str, Any]) -> dict[str, Any]:
        proposal = dict(raw)
        provider_id = str(
            proposal.get("provider_id")
            or proposal.get("id")
            or ""
        ).strip()
        service_type = str(proposal.get("service_type") or "wireguard").strip() or "wireguard"

        proposal["format"] = proposal.get("format") or "service-proposal/v2"
        proposal["compatibility"] = int(proposal.get("compatibility") or 2)
        proposal["provider_id"] = provider_id
        proposal["service_type"] = service_type

        if not isinstance(proposal.get("location"), dict):
            proposal["location"] = {
                "country": "KR",
                "ip_type": "residential",
                "asn": 0,
                "isp": "3004-dVPN",
            }
        if not isinstance(proposal.get("quality"), dict):
            proposal["quality"] = {
                "quality": 2.0,
                "latency": 20.0,
                "bandwidth": 100.0,
                "uptime": 24.0,
            }
        if not isinstance(proposal.get("contacts"), list):
            proposal["contacts"] = []

        # Enforce zero crypto pricing so Mysterium blockchain settlement is bypassed
        proposal["price"] = {
            "currency": "MYST",
            "per_hour": 0,
            "per_gib": 0,
        }
        return proposal

    def register(self, payload: dict[str, Any]) -> dict[str, Any]:
        raw = self._extract_proposal(payload)
        normalized = self._normalize_proposal(raw)
        provider_id = normalized["provider_id"]
        if not provider_id:
            raise ValueError("provider_id is required")
        key = (provider_id, normalized["service_type"])
        with self._lock:
            self._entries[key] = (self._clock(), normalized)
        return normalized

    def ping(self, payload: dict[str, Any]) -> bool:
        raw = self._extract_proposal(payload)
        provider_id = str(raw.get("provider_id") or raw.get("id") or "").strip()
        service_type = str(raw.get("service_type") or "wireguard").strip() or "wireguard"
        if not provider_id:
            return False
        key = (provider_id, service_type)
        with self._lock:
            existing = self._entries.get(key)
            if existing is None:
                # Auto-register on ping if node reconnected after discovery restart
                normalized = self._normalize_proposal(raw)
                self._entries[key] = (self._clock(), normalized)
                return True
            self._entries[key] = (self._clock(), existing[1])
            return True

    def unregister(self, payload: dict[str, Any]) -> bool:
        raw = self._extract_proposal(payload)
        provider_id = str(raw.get("provider_id") or raw.get("id") or "").strip()
        service_type = str(raw.get("service_type") or "").strip()
        if not provider_id:
            return False
        removed = False
        with self._lock:
            keys = [
                k
                for k in list(self._entries.keys())
                if k[0] == provider_id and (not service_type or k[1] == service_type)
            ]
            for k in keys:
                self._entries.pop(k, None)
                removed = True
        return removed

    def list_active(
        self,
        *,
        provider_id: str | None = None,
        service_type: str | None = None,
        country: str | None = None,
    ) -> list[dict[str, Any]]:
        now = self._clock()
        out: list[dict[str, Any]] = []
        with self._lock:
            expired: list[tuple[str, str]] = []
            for key, (ts, prop) in self._entries.items():
                if now - ts > self._ttl:
                    expired.append(key)
                    continue
                if provider_id and prop.get("provider_id") != provider_id:
                    continue
                if service_type and prop.get("service_type") != service_type:
                    continue
                if country:
                    loc = prop.get("location") or {}
                    if str(loc.get("country", "")).upper() != country.upper():
                        continue
                out.append(dict(prop))
            for key in expired:
                self._entries.pop(key, None)
        return out


def make_handler(registry: ProposalRegistry) -> type[http.server.BaseHTTPRequestHandler]:
    class DiscoveryHandler(http.server.BaseHTTPRequestHandler):
        def _send_json(self, status: int, body: Any) -> None:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return {}
            raw = self.rfile.read(length).decode("utf-8", errors="ignore")
            parsed = json.loads(raw) if raw.strip() else {}
            return parsed if isinstance(parsed, dict) else {}

        def _clean_path(self) -> tuple[str, dict[str, list[str]]]:
            parsed = urllib.parse.urlparse(self.path)
            return parsed.path.rstrip("/") or "/", urllib.parse.parse_qs(parsed.query)

        def do_GET(self) -> None:
            path, qs = self._clean_path()
            if path in ("/health", "/api/v3/health", "/api/v4/health"):
                active = registry.list_active()
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "service": "3004-dvpn-discovery",
                        "active_proposals": len(active),
                        "price_gib": 0,
                        "price_hour": 0,
                    },
                )
                return

            if path in ("/api/v3/prices", "/api/v4/prices"):
                self._send_json(200, ZERO_PRICE_RESPONSE)
                return

            if path in ("/api/v3/proposals", "/api/v4/proposals"):
                provider_id = (qs.get("provider_id") or [None])[0]
                service_type = (qs.get("service_type") or [None])[0]
                country = (qs.get("location_country") or qs.get("country") or [None])[0]
                items = registry.list_active(
                    provider_id=provider_id,
                    service_type=service_type,
                    country=country,
                )
                self._send_json(200, items)
                return

            self._send_json(200, {"status": "ok", "service": "3004-dvpn-discovery"})

        def do_POST(self) -> None:
            path, _ = self._clean_path()
            try:
                data = self._read_json()
            except json.JSONDecodeError:
                self._send_json(400, {"error": "invalid json"})
                return

            if path in ("/api/v3/proposals", "/api/v4/proposals", "/api/v3/register-proposal"):
                try:
                    prop = registry.register(data)
                except ValueError as exc:
                    self._send_json(400, {"error": str(exc)})
                    return
                self._send_json(202, {"registered": prop["provider_id"], "price_gib": 0, "price_hour": 0})
                return

            self._send_json(200, {"ok": True})

        def do_PUT(self) -> None:
            path, _ = self._clean_path()
            try:
                data = self._read_json()
            except json.JSONDecodeError:
                self._send_json(400, {"error": "invalid json"})
                return

            if path in ("/api/v3/proposals", "/api/v4/proposals", "/api/v3/ping-proposal"):
                registry.ping(data)
                self._send_json(200, {"ok": True})
                return

            self._send_json(200, {"ok": True})

        def do_DELETE(self) -> None:
            path, _ = self._clean_path()
            try:
                data = self._read_json()
            except json.JSONDecodeError:
                data = {}

            if path in ("/api/v3/proposals", "/api/v4/proposals", "/api/v3/unregister-proposal"):
                removed = registry.unregister(data)
                self._send_json(200, {"removed": removed})
                return

            self._send_json(200, {"ok": True})

        def log_message(self, fmt: str, *args: Any) -> None:  # pragma: no cover
            pass

    return DiscoveryHandler


def create_server(
    host: str = "0.0.0.0",
    port: int = 8050,
    ttl_seconds: float = 180.0,
) -> tuple[http.server.ThreadingHTTPServer, ProposalRegistry]:
    registry = ProposalRegistry(ttl_seconds=ttl_seconds)
    server = http.server.ThreadingHTTPServer((host, port), make_handler(registry))
    return server, registry


def main() -> None:
    host = os.environ.get("DVPN_DISCOVERY_HOST", "0.0.0.0")
    port = int(os.environ.get("DVPN_DISCOVERY_PORT", "8050"))
    ttl = float(os.environ.get("DVPN_DISCOVERY_TTL", "180"))
    server, _ = create_server(host=host, port=port, ttl_seconds=ttl)
    print(f"3004-dVPN Private Discovery listening on http://{host}:{port} (TTL={ttl}s, price=0)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
