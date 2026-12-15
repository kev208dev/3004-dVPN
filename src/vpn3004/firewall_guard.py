"""Provider-side outbound firewall guard to block SMTP spam and BitTorrent/DHT abuse.

Applies egress protection when Provider (Exit Node) mode starts and cleanly rolls back
all rules when Provider mode stops across Linux (iptables), macOS (vpn3004-helper/pfctl),
and Windows (netsh advfirewall).
"""
from __future__ import annotations

import platform
import subprocess
from pathlib import Path
from typing import Callable

SMTP_BLOCK_PORTS: tuple[int, ...] = (25, 465, 587)
BITTORRENT_PORT_RANGE: tuple[int, int] = (6881, 6999)
BITTORRENT_SIGNATURES: tuple[str, ...] = ("BitTorrent protocol", "d1:ad2:id20:")

LINUX_CHAIN = "VPN3004_PROVIDER_GUARD"
MAC_PF_ANCHOR = "vpn3004_provider"
MAC_HELPER_PATH = Path("/usr/local/libexec/vpn3004-helper")
WIN_RULE_PREFIX = "VPN3004-Provider-Guard"


def build_linux_enable_commands(interface: str = "wg0") -> list[list[str]]:
    """Return idempotent iptables commands to isolate and block abuse traffic from `interface`."""
    p_lo, p_hi = BITTORRENT_PORT_RANGE
    smtp_csv = ",".join(str(p) for p in SMTP_BLOCK_PORTS)
    cmds: list[list[str]] = [
        ["iptables", "-N", LINUX_CHAIN],
        ["iptables", "-F", LINUX_CHAIN],
        # Block outbound SMTP spam ports (TCP 25, 465, 587)
        ["iptables", "-A", LINUX_CHAIN, "-p", "tcp", "-m", "multiport", "--dports", smtp_csv, "-j", "DROP"],
        # Block BitTorrent default port range (TCP & UDP 6881-6999)
        ["iptables", "-A", LINUX_CHAIN, "-p", "tcp", "--dport", f"{p_lo}:{p_hi}", "-j", "DROP"],
        ["iptables", "-A", LINUX_CHAIN, "-p", "udp", "--dport", f"{p_lo}:{p_hi}", "-j", "DROP"],
    ]
    # Block BitTorrent handshake & DHT payload signatures via iptables string match
    for sig in BITTORRENT_SIGNATURES:
        cmds.append(["iptables", "-A", LINUX_CHAIN, "-p", "tcp", "-m", "string", "--algo", "bm", "--string", sig, "-j", "DROP"])
        cmds.append(["iptables", "-A", LINUX_CHAIN, "-p", "udp", "-m", "string", "--algo", "bm", "--string", sig, "-j", "DROP"])

    cmds.append(["iptables", "-A", LINUX_CHAIN, "-j", "RETURN"])
    cmds.append(["iptables", "-I", "FORWARD", "1", "-i", interface, "-j", LINUX_CHAIN])
    return cmds


def build_linux_disable_commands(interface: str = "wg0") -> list[list[str]]:
    """Return iptables commands to cleanly unhook, flush, and delete VPN3004_PROVIDER_GUARD."""
    return [
        ["iptables", "-D", "FORWARD", "-i", interface, "-j", LINUX_CHAIN],
        ["iptables", "-F", LINUX_CHAIN],
        ["iptables", "-X", LINUX_CHAIN],
    ]


def render_macos_pf_rules() -> str:
    """Render macOS pf anchor rules blocking SMTP spam and BitTorrent port ranges."""
    p_lo, p_hi = BITTORRENT_PORT_RANGE
    smtp_set = ", ".join(str(p) for p in SMTP_BLOCK_PORTS)
    return (
        f"# 3004 VPN Provider Egress Protection ({MAC_PF_ANCHOR})\n"
        f"block drop out quick proto tcp from any to any port {{ {smtp_set} }}\n"
        f"block drop out quick proto tcp from any to any port {p_lo}:{p_hi}\n"
        f"block drop out quick proto udp from any to any port {p_lo}:{p_hi}\n"
    )


def build_macos_enable_commands(use_helper: bool = True) -> list[list[str]]:
    if use_helper:
        return [["/usr/bin/sudo", "-n", str(MAC_HELPER_PATH), "provider-guard-on"]]
    return [
        ["/sbin/pfctl", "-a", MAC_PF_ANCHOR, "-f", "/usr/local/etc/wireguard/pf-provider.conf"],
        ["/sbin/pfctl", "-e"],
    ]


def build_macos_disable_commands(use_helper: bool = True) -> list[list[str]]:
    if use_helper:
        return [["/usr/bin/sudo", "-n", str(MAC_HELPER_PATH), "provider-guard-off"]]
    return [["/sbin/pfctl", "-a", MAC_PF_ANCHOR, "-F", "all"]]


def build_windows_enable_commands() -> list[list[str]]:
    p_lo, p_hi = BITTORRENT_PORT_RANGE
    smtp_csv = ",".join(str(p) for p in SMTP_BLOCK_PORTS)
    return [
        [
            "netsh", "advfirewall", "firewall", "add", "rule",
            f"name={WIN_RULE_PREFIX}-SMTP", "dir=out", "action=block",
            "protocol=TCP", f"remoteport={smtp_csv}",
        ],
        [
            "netsh", "advfirewall", "firewall", "add", "rule",
            f"name={WIN_RULE_PREFIX}-BT-TCP", "dir=out", "action=block",
            "protocol=TCP", f"remoteport={p_lo}-{p_hi}",
        ],
        [
            "netsh", "advfirewall", "firewall", "add", "rule",
            f"name={WIN_RULE_PREFIX}-BT-UDP", "dir=out", "action=block",
            "protocol=UDP", f"remoteport={p_lo}-{p_hi}",
        ],
    ]


def build_windows_disable_commands() -> list[list[str]]:
    return [
        ["netsh", "advfirewall", "firewall", "delete", "rule", f"name={WIN_RULE_PREFIX}-SMTP"],
        ["netsh", "advfirewall", "firewall", "delete", "rule", f"name={WIN_RULE_PREFIX}-BT-TCP"],
        ["netsh", "advfirewall", "firewall", "delete", "rule", f"name={WIN_RULE_PREFIX}-BT-UDP"],
    ]


def _default_run(cmd: list[str]) -> int:
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=6.0, check=False)
    return int(proc.returncode)


class ProviderFirewallGuard:
    """Applies and tears down OS-appropriate outbound abuse protection for Provider mode."""

    def __init__(
        self,
        os_name: str | None = None,
        runner: Callable[[list[str]], int] | None = None,
        use_mac_helper: bool | None = None,
    ) -> None:
        self.os_name = (os_name or platform.system()).lower()
        self._runner = runner or _default_run
        self._use_mac_helper = MAC_HELPER_PATH.exists() if use_mac_helper is None else use_mac_helper
        self.active = False

    def enable(self, interface: str = "wg0") -> list[list[str]]:
        if self.os_name == "linux":
            cmds = build_linux_enable_commands(interface)
        elif self.os_name == "darwin":
            cmds = build_macos_enable_commands(use_helper=self._use_mac_helper)
        elif self.os_name == "windows":
            cmds = build_windows_enable_commands()
        else:
            cmds = []
        for cmd in cmds:
            self._runner(cmd)
        self.active = True
        return cmds

    def disable(self, interface: str = "wg0") -> list[list[str]]:
        if self.os_name == "linux":
            cmds = build_linux_disable_commands(interface)
        elif self.os_name == "darwin":
            cmds = build_macos_disable_commands(use_helper=self._use_mac_helper)
        elif self.os_name == "windows":
            cmds = build_windows_disable_commands()
        else:
            cmds = []
        for cmd in cmds:
            self._runner(cmd)
        self.active = False
        return cmds
