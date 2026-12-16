"""Mysterium (`myst`) sidecar daemon lifecycle manager & Tequilapi REST wrapper.

Isolates `myst` to a private NATS broker + Discovery server with zero crypto pricing
(`price=0`), delegating NAT hole-punching and WireGuard P2P tunnels to `myst` while
preserving 3004-VPN's conflict detection and Wi-Fi DNS/route restoration hooks.
"""
from __future__ import annotations

import atexit
from dataclasses import dataclass
import json
import os
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

from .firewall_guard import ProviderFirewallGuard
from .network_hooks import pause_conflicting_vpns, restore_wifi_dns_and_routes

ZERO_HERMES_ID = "0x0000000000000000000000000000000000000000"


@dataclass
class MystConfig:
    myst_bin: str = ""
    tequilapi_host: str = "127.0.0.1"
    tequilapi_port: int = 4050
    broker_address: str = ""
    discovery_address: str = ""
    data_dir: str = ""
    price_per_gib: float = 0.0
    price_per_hour: float = 0.0

    def __post_init__(self) -> None:
        if not self.myst_bin:
            self.myst_bin = os.environ.get("VPN3004_MYST_BIN", "myst")
        if not self.broker_address:
            self.broker_address = os.environ.get("VPN3004_NATS_BROKER_URL", "nats://10.77.0.1:4222")
        if not self.discovery_address:
            self.discovery_address = os.environ.get("VPN3004_DISCOVERY_URL", "http://10.77.0.1:8050/api/v3")
        if not self.data_dir:
            self.data_dir = os.environ.get("VPN3004_MYST_DATA_DIR", "")

    @property
    def tequilapi_url(self) -> str:
        return f"http://{self.tequilapi_host}:{self.tequilapi_port}"


class TequilapiError(RuntimeError):
    def __init__(self, message: str, status_code: int = 0) -> None:
        super().__init__(message)
        self.status_code = status_code


class MystSidecarClient:
    """Controls the local `myst` sidecar daemon and Tequilapi (127.0.0.1:4050)."""

    def __init__(
        self,
        config: MystConfig | None = None,
        http_requester: Callable[[str, str, dict[str, Any] | None, float], tuple[int, Any]] | None = None,
        pre_connect_hook: Callable[[], dict[str, Any]] | None = None,
        post_disconnect_hook: Callable[[], bool] | None = None,
        firewall_guard: ProviderFirewallGuard | None = None,
        provider_interface: str = "wg0",
    ) -> None:
        self.config = config or MystConfig()
        self._http_requester = http_requester or self._default_http_request
        self._pre_connect_hook = pre_connect_hook or pause_conflicting_vpns
        self._post_disconnect_hook = post_disconnect_hook or restore_wifi_dns_and_routes
        self._firewall_guard = firewall_guard or ProviderFirewallGuard()
        self._provider_interface = provider_interface
        self._proc: subprocess.Popen[str] | None = None
        self._registered_atexit = False

    def _default_http_request(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        timeout: float = 8.0,
    ) -> tuple[int, Any]:
        url = f"{self.config.tequilapi_url}{path}"
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"Accept": "application/json"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=body, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8").strip()
                data = json.loads(raw) if raw else {}
                return int(resp.status), data
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="ignore").strip()
            raise TequilapiError(f"Tequilapi {method} {path} failed ({exc.code}): {err_body}", exc.code) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            raise TequilapiError(f"Tequilapi unreachable ({url}): {reason}", 0) from exc

    def _request(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        timeout: float = 8.0,
    ) -> Any:
        status_code, data = self._http_requester(method, path, payload, timeout)
        if status_code >= 400:
            raise TequilapiError(f"Tequilapi {method} {path} returned HTTP {status_code}: {data}", status_code)
        return data

    # ---------------- Daemon Lifecycle ---------------- #

    def build_daemon_command(self) -> list[str]:
        """Build isolated private-network `myst` (>=1.43) daemon command.

        Note: In myst 1.43+, `--payment.price-gib`, `--payment.price-hour`, and
        `--agreed-terms-and-conditions` are `service` subcommand flags rather than
        global `daemon` flags. Zero-pricing is enforced via the private Discovery
        server and `POST /services` options.
        """
        cmd = [
            self.config.myst_bin,
            f"--tequilapi.address={self.config.tequilapi_host}",
            f"--tequilapi.port={self.config.tequilapi_port}",
            f"--broker-address={self.config.broker_address}",
            f"--discovery.address={self.config.discovery_address}",
            "--discovery.type=api",
        ]
        if self.config.data_dir:
            cmd.append(f"--data-dir={self.config.data_dir}")
        cmd.append("daemon")
        return cmd

    def start_daemon(self, wait_ready_sec: float = 45.0) -> bool:
        """Start `myst` sidecar process and wait until Tequilapi /healthcheck responds."""
        if self._proc is not None and self._proc.poll() is None:
            return True

        env = os.environ.copy()
        if not env.get("HOME"):
            env["HOME"] = os.path.expanduser("~") if os.path.expanduser("~") != "~" else "/root"
        env["MYST_BROKER_ADDRESS"] = self.config.broker_address
        env["MYST_DISCOVERY_ADDRESS"] = self.config.discovery_address
        env["MYST_PRICE_GIB"] = "0"
        env["MYST_PRICE_HOUR"] = "0"

        self._proc = subprocess.Popen(
            self.build_daemon_command(),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        if not self._registered_atexit:
            atexit.register(self.stop_daemon)
            self._registered_atexit = True

        deadline = time.monotonic() + wait_ready_sec
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                err = (self._proc.stderr.read() if self._proc.stderr else "").strip()
                raise RuntimeError(f"myst daemon exited prematurely (code {self._proc.returncode}): {err}")
            try:
                self.health_check()
                return True
            except TequilapiError:
                time.sleep(0.25)
        raise TimeoutError(f"myst Tequilapi ({self.config.tequilapi_url}) did not become ready in {wait_ready_sec}s")

    def stop_daemon(self) -> None:
        """Stop `myst` sidecar cleanly and always run Wi-Fi DNS/route restoration hook."""
        try:
            if self._proc is not None and self._proc.poll() is None:
                self._proc.terminate()
                try:
                    self._proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    self._proc.kill()
            self._proc = None
        finally:
            self._post_disconnect_hook()

    def health_check(self) -> dict[str, Any]:
        return dict(self._request("GET", "/healthcheck", None, 3.0) or {})

    def ensure_identity(self, passphrase: str = "") -> str:
        """Return an existing unlocked identity or create and unlock a new one."""
        data = self._request("GET", "/identities", None, 8.0) or {}
        identities = data.get("identities", []) if isinstance(data, dict) else []
        identity = ""
        for item in identities:
            if isinstance(item, dict) and item.get("id"):
                identity = str(item["id"])
                break
        if not identity:
            created = self._request("POST", "/identities", {"passphrase": passphrase}, 15.0) or {}
            identity = str(created.get("id", ""))
        if identity:
            try:
                self._request("PUT", f"/identities/{identity}/unlock", {"passphrase": passphrase}, 10.0)
            except TequilapiError:
                pass
        return identity

    # ---------------- Consumer API ---------------- #

    def get_proposals(self, service_type: str = "wireguard") -> list[dict[str, Any]]:
        query = urllib.parse.urlencode({"service_type": service_type})
        data = self._request("GET", f"/proposals?{query}")
        if isinstance(data, dict) and "proposals" in data:
            return list(data["proposals"])
        return list(data) if isinstance(data, list) else []

    def connect(
        self,
        consumer_id: str,
        provider_id: str,
        service_type: str = "wireguard",
    ) -> dict[str, Any]:
        """Connect P2P WireGuard tunnel via Tequilapi with pre-connect conflict guard & rollback hook."""
        self._pre_connect_hook()
        payload = {
            "consumer_id": consumer_id,
            "provider_id": provider_id,
            "service_type": service_type,
            "hermes_id": ZERO_HERMES_ID,
        }
        try:
            return dict(self._request("PUT", "/connection", payload, 15.0) or {})
        except Exception:
            self._post_disconnect_hook()
            raise

    def disconnect(self) -> dict[str, Any]:
        """Disconnect active P2P tunnel and ALWAYS restore Wi-Fi DNS/routing tables."""
        try:
            return dict(self._request("DELETE", "/connection", None, 8.0) or {})
        finally:
            self._post_disconnect_hook()

    def get_connection_status(self) -> dict[str, Any]:
        return dict(self._request("GET", "/connection", None, 4.0) or {})

    # ---------------- Provider API ---------------- #

    def start_wireguard_service(
        self,
        provider_id: str,
        access_policies: list[str] | None = None,
    ) -> dict[str, Any]:
        """Enable Provider egress firewall guard BEFORE starting WireGuard exit service."""
        self._firewall_guard.enable(self._provider_interface)
        payload: dict[str, Any] = {
            "provider_id": provider_id,
            "type": "wireguard",
            "options": {
                "price_gib": 0,
                "price_hour": 0,
            },
        }
        if access_policies:
            payload["access_policies"] = {"ids": access_policies}
        try:
            return dict(self._request("POST", "/services", payload, 10.0) or {})
        except Exception:
            self._firewall_guard.disable(self._provider_interface)
            raise

    def stop_wireguard_service(self, service_id: str) -> None:
        """Stop WireGuard exit service and ALWAYS roll back Provider firewall guard."""
        safe_id = urllib.parse.quote(service_id, safe="")
        try:
            self._request("DELETE", f"/services/{safe_id}", None, 8.0)
        finally:
            self._firewall_guard.disable(self._provider_interface)

    def get_active_sessions(self) -> list[dict[str, Any]]:
        data = self._request("GET", "/sessions", None, 5.0)
        if isinstance(data, dict):
            if isinstance(data.get("items"), list):
                return list(data["items"])
            if isinstance(data.get("sessions"), list):
                return list(data["sessions"])
        return list(data) if isinstance(data, list) else []

    def kill_session(self, session_id: str) -> None:
        safe_id = urllib.parse.quote(session_id, safe="")
        self._request("DELETE", f"/sessions/{safe_id}", None, 5.0)
