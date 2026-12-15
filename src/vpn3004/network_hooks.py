"""OS-level third-party VPN conflict detection and Wi-Fi DNS/route restoration hooks.

Preserves the existing 3004-VPN safety guarantees (Cloudflare WARP / Tailscale /
OpenVPN conflict pause + macOS/Windows/Linux DNS & route cleanup) around Mysterium
`myst` P2P tunnel lifecycle transitions.
"""
from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Callable

MAC_HELPER_PATH = Path("/usr/local/libexec/vpn3004-helper")
MAC_WARP_CLI = Path("/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli")
WIN_WARP_CLI = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Cloudflare" / "Cloudflare WARP" / "warp-cli.exe"


def is_warp_status_active(stdout: str) -> bool:
    """Return True only when warp-cli reports Connected/Connecting (not Disconnected)."""
    if re.search(r"\bDisconnected\b", stdout, re.IGNORECASE):
        return False
    return bool(re.search(r"\b(Connected|Connecting)\b", stdout, re.IGNORECASE))


def _default_exec(cmd: list[str], timeout: float = 4.0) -> tuple[int, str, str]:
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def detect_conflicting_vpns(
    runner: Callable[[list[str], float], tuple[int, str, str]] = _default_exec,
) -> dict[str, Any]:
    """Detect active Cloudflare WARP, Tailscale, OpenVPN, or external utun VPNs."""
    sys_name = platform.system().lower()
    conflicts: set[str] = set()
    has_warp = False

    if sys_name == "darwin":
        if MAC_WARP_CLI.exists():
            try:
                _, out, _ = runner([str(MAC_WARP_CLI), "status"], 2.5)
                if is_warp_status_active(out):
                    conflicts.add("Cloudflare WARP")
                    has_warp = True
            except Exception:
                pass
        try:
            _, out, _ = runner(["/usr/sbin/scutil", "--nc", "list"], 2.5)
            for line in out.splitlines():
                if re.search(r"\(Connected\)", line, re.IGNORECASE):
                    m = re.search(r'"([^"]+)"', line)
                    label = m.group(1).strip() if m else "시스템 VPN"
                    if not re.search(r"3004|wg3004|myst", label, re.IGNORECASE):
                        if re.search(r"warp|cloudflare", label, re.IGNORECASE):
                            conflicts.add("Cloudflare WARP")
                            has_warp = True
                        else:
                            conflicts.add(label)
        except Exception:
            pass
        try:
            _, out, _ = runner(["/sbin/ifconfig"], 2.5)
            for block in re.split(r"\n(?=[a-zA-Z0-9]+: flags=)", out):
                if not re.match(r"^utun\d+:", block):
                    continue
                ip_m = re.search(r"\binet (\d+\.\d+\.\d+\.\d+)\b", block)
                if not ip_m:
                    continue
                ip = ip_m.group(1)
                if ip == "172.16.0.2":
                    conflicts.add("Cloudflare WARP")
                    has_warp = True
                elif re.match(r"^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.", ip):
                    conflicts.add("Tailscale")
        except Exception:
            pass

    elif sys_name == "windows":
        if WIN_WARP_CLI.exists():
            try:
                _, out, _ = runner([str(WIN_WARP_CLI), "status"], 2.5)
                if is_warp_status_active(out):
                    conflicts.add("Cloudflare WARP")
                    has_warp = True
            except Exception:
                pass
        try:
            _, out, _ = runner(["ipconfig.exe"], 3.0)
            lower = out.lower()
            if "cloudflarewarp" in lower and "172.16.0.2" in lower:
                conflicts.add("Cloudflare WARP")
                has_warp = True
            if "tailscale" in lower:
                conflicts.add("Tailscale")
            if "tap-windows" in lower or "openvpn" in lower:
                conflicts.add("OpenVPN")
        except Exception:
            pass

    else:  # Linux
        if shutil.which("warp-cli"):
            try:
                _, out, _ = runner(["warp-cli", "status"], 2.5)
                if is_warp_status_active(out):
                    conflicts.add("Cloudflare WARP")
                    has_warp = True
            except Exception:
                pass
        if shutil.which("ip"):
            try:
                _, out, _ = runner(["ip", "-o", "link", "show", "up"], 2.5)
                if "tailscale0" in out:
                    conflicts.add("Tailscale")
                if re.search(r"\btun\d+:", out):
                    conflicts.add("OpenVPN")
            except Exception:
                pass

    return {"conflicts": sorted(conflicts), "has_warp": has_warp}


def pause_conflicting_vpns(
    runner: Callable[[list[str], float], tuple[int, str, str]] = _default_exec,
) -> dict[str, Any]:
    """Run before establishing a `myst` P2P tunnel: detect conflicts and auto-pause WARP."""
    info = detect_conflicting_vpns(runner=runner)
    paused: list[str] = []
    if info["has_warp"]:
        sys_name = platform.system().lower()
        cli = str(MAC_WARP_CLI) if sys_name == "darwin" else (str(WIN_WARP_CLI) if sys_name == "windows" else "warp-cli")
        try:
            runner([cli, "disconnect"], 5.0)
            paused.append("Cloudflare WARP")
            time.sleep(0.5)
        except Exception:
            pass
    return {"conflicts": info["conflicts"], "paused": paused}


def restore_wifi_dns_and_routes(
    runner: Callable[[list[str], float], tuple[int, str, str]] = _default_exec,
) -> bool:
    """Run after `myst` disconnect or abnormal termination to restore Wi-Fi DNS & routes."""
    sys_name = platform.system().lower()
    try:
        if sys_name == "darwin":
            if MAC_HELPER_PATH.exists():
                rc, _, _ = runner(["/usr/bin/sudo", "-n", str(MAC_HELPER_PATH), "repair"], 8.0)
                if rc == 0:
                    return True
            runner(["/usr/sbin/networksetup", "-setdnsservers", "Wi-Fi", "Empty"], 4.0)
            runner(["/usr/sbin/networksetup", "-setsearchdomains", "Wi-Fi", "Empty"], 4.0)
            runner(["/usr/bin/dscacheutil", "-flushcache"], 3.0)
            runner(["/usr/bin/killall", "-HUP", "mDNSResponder"], 3.0)
            return True
        if sys_name == "windows":
            runner(["ipconfig.exe", "/flushdns"], 4.0)
            return True
        if shutil.which("resolvectl"):
            runner(["resolvectl", "flush-caches"], 4.0)
        return True
    except Exception:
        return False
