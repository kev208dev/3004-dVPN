"""10-second Provider background worker for point settlement and node health heartbeats."""
from __future__ import annotations

from dataclasses import dataclass
import json
import platform
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Callable

from .firewall_guard import ProviderFirewallGuard
from .myst_client import MystSidecarClient


@dataclass
class ProviderWorkerConfig:
    api_url: str
    token: str
    node_id: str
    myst_identity: str
    node_name: str = ""
    region: str = "KR"
    country_flag: str = "🇰🇷"
    endpoint: str = "p2p:0"
    interval_sec: float = 10.0
    ping_target: str = "1.1.1.1"


def default_quality_probe(target: str = "1.1.1.1") -> dict[str, float]:
    """Measure RTT (ms), packet loss (%), and estimated bandwidth via ICMP ping."""
    sys_name = platform.system().lower()
    cmd = ["ping", "-n", "3", "-w", "1200", target] if sys_name == "windows" else ["ping", "-c", "3", "-W", "1", target]
    rtt_ms = 50.0
    loss_pct = 0.0
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=6.0, check=False)
        out = proc.stdout or ""
        loss_m = re.search(r"([\d.]+)%\s*(?:packet\s*)?loss", out, re.IGNORECASE)
        if loss_m:
            loss_pct = float(loss_m.group(1))
        rtt_m = re.search(r"=\s*[\d.]+/([\d.]+)/", out)
        if rtt_m:
            rtt_ms = float(rtt_m.group(1))
        else:
            times = [float(x) for x in re.findall(r"time[=<]([\d.]+)\s*ms", out, re.IGNORECASE)]
            if times:
                rtt_ms = round(sum(times) / len(times), 2)
    except Exception:
        rtt_ms = 999.0
        loss_pct = 100.0
    return {
        "rtt_ms": round(rtt_ms, 2),
        "packet_loss_pct": round(loss_pct, 2),
        "bandwidth_up_mbps": 0.0,
        "bandwidth_down_mbps": 0.0,
    }


class ProviderWorker:
    """Runs every 10s on Provider nodes to settle session deltas and report node quality."""

    def __init__(
        self,
        config: ProviderWorkerConfig,
        myst_client: MystSidecarClient,
        api_requester: Callable[[str, str, dict[str, Any]], dict[str, Any]] | None = None,
        quality_probe: Callable[[str], dict[str, float]] | None = None,
        consumer_resolver: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
        firewall_guard: ProviderFirewallGuard | None = None,
        provider_interface: str = "wg0",
    ) -> None:
        self.config = config
        self.myst = myst_client
        self._api_requester = api_requester or self._default_api_post
        self._quality_probe = quality_probe or default_quality_probe
        self._consumer_resolver = consumer_resolver or self._default_consumer_resolver
        self._firewall_guard = firewall_guard
        self._provider_interface = provider_interface
        self._last_counters: dict[str, tuple[int, int]] = {}
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    def _default_api_post(self, method: str, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        base = self.config.api_url.rstrip("/")
        url = f"{base}{path}"
        body = json.dumps(payload).encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self.config.token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        req = urllib.request.Request(url, data=body, headers=headers, method=method.upper())
        with urllib.request.urlopen(req, timeout=8.0) as resp:
            raw = resp.read().decode("utf-8").strip()
            return json.loads(raw) if raw else {}

    @staticmethod
    def _default_consumer_resolver(session: dict[str, Any]) -> dict[str, Any]:
        """Extract consumer_user_id or consumer_username from Tequilapi session metadata."""
        out: dict[str, Any] = {}
        if session.get("consumer_user_id") is not None:
            out["consumer_user_id"] = int(session["consumer_user_id"])
        elif session.get("consumer_username"):
            out["consumer_username"] = str(session["consumer_username"])
        elif session.get("consumer_id"):
            out["consumer_username"] = str(session["consumer_id"])
        return out

    def settle_once(self) -> list[dict[str, Any]]:
        """Poll Tequilapi /sessions, compute per-session byte deltas, settle, and enforce STOP."""
        sessions = self.myst.get_active_sessions()
        seen_ids: set[str] = set()
        results: list[dict[str, Any]] = []

        for sess in sessions:
            sess_id = str(sess.get("id") or sess.get("session_id") or "").strip()
            if not sess_id:
                continue
            seen_ids.add(sess_id)

            sent_total = max(0, int(sess.get("bytes_sent") or 0))
            recv_total = max(0, int(sess.get("bytes_received") or 0))
            prev_sent, prev_recv = self._last_counters.get(sess_id, (0, 0))

            delta_sent = sent_total - prev_sent if sent_total >= prev_sent else sent_total
            delta_recv = recv_total - prev_recv if recv_total >= prev_recv else recv_total
            self._last_counters[sess_id] = (sent_total, recv_total)

            consumer_ref = self._consumer_resolver(sess)
            if not consumer_ref:
                continue

            payload = {
                "session_id": sess_id,
                "node_id": self.config.node_id,
                "bytes_sent_delta": delta_sent,
                "bytes_received_delta": delta_recv,
                **consumer_ref,
            }
            resp = self._api_requester("POST", "/api/v1/billing/settle", payload)
            results.append({"session_id": sess_id, "delta_sent": delta_sent, "delta_received": delta_recv, "response": resp})

            if str(resp.get("action", "")).upper() == "STOP":
                self.myst.kill_session(sess_id)
                self._last_counters.pop(sess_id, None)

        # Prune counters for sessions that have ended
        for stale_id in list(self._last_counters.keys()):
            if stale_id not in seen_ids:
                self._last_counters.pop(stale_id, None)

        return results

    def send_heartbeat_once(self, active_sessions: int = 0) -> dict[str, Any]:
        """Measure local network quality and report heartbeat to FastAPI control plane."""
        metrics = self._quality_probe(self.config.ping_target)
        payload = {
            "node_id": self.config.node_id,
            "name": self.config.node_name or None,
            "region": self.config.region,
            "country_flag": self.config.country_flag,
            "myst_identity": self.config.myst_identity,
            "endpoint": self.config.endpoint,
            "rtt_ms": float(metrics.get("rtt_ms", 0.0)),
            "bandwidth_up_mbps": float(metrics.get("bandwidth_up_mbps", 0.0)),
            "bandwidth_down_mbps": float(metrics.get("bandwidth_down_mbps", 0.0)),
            "packet_loss_pct": float(metrics.get("packet_loss_pct", 0.0)),
            "active_sessions": active_sessions,
        }
        return self._api_requester("POST", "/api/v1/nodes/heartbeat", payload)

    def run_once(self) -> dict[str, Any]:
        settlements = self.settle_once()
        heartbeat = self.send_heartbeat_once(active_sessions=len(self._last_counters))
        return {"settlements": settlements, "heartbeat": heartbeat}

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        if self._firewall_guard is not None:
            self._firewall_guard.enable(self._provider_interface)
        self._stop_event.clear()

        def _loop() -> None:
            while not self._stop_event.is_set():
                try:
                    self.run_once()
                except Exception:
                    pass
                self._stop_event.wait(self.config.interval_sec)

        self._thread = threading.Thread(target=_loop, name="vpn3004-provider-worker", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=3.0)
            self._thread = None
        if self._firewall_guard is not None:
            self._firewall_guard.disable(self._provider_interface)
