"""Unit tests for OS-specific Provider firewall guard and MystSidecarClient integration."""
from __future__ import annotations

import unittest
from typing import Any

from vpn3004.firewall_guard import (
    LINUX_CHAIN,
    MAC_PF_ANCHOR,
    WIN_RULE_PREFIX,
    ProviderFirewallGuard,
    build_linux_disable_commands,
    build_linux_enable_commands,
    build_macos_disable_commands,
    build_macos_enable_commands,
    build_windows_disable_commands,
    build_windows_enable_commands,
    render_macos_pf_rules,
)
from vpn3004.myst_client import MystSidecarClient, TequilapiError


class TestProviderFirewallGuard(unittest.TestCase):
    def test_linux_iptables_commands_block_smtp_bittorrent_dht_and_cleanup(self) -> None:
        en = build_linux_enable_commands("wg0")
        joined = [" ".join(c) for c in en]
        self.assertTrue(any(f"-N {LINUX_CHAIN}" in line for line in joined))
        self.assertTrue(any("--dports 25,465,587 -j DROP" in line for line in joined))
        self.assertTrue(any("-p tcp --dport 6881:6999 -j DROP" in line for line in joined))
        self.assertTrue(any("-p udp --dport 6881:6999 -j DROP" in line for line in joined))
        self.assertTrue(any("--string BitTorrent protocol -j DROP" in line for line in joined))
        self.assertTrue(any("--string d1:ad2:id20: -j DROP" in line for line in joined))
        self.assertEqual(en[-1], ["iptables", "-I", "FORWARD", "1", "-i", "wg0", "-j", LINUX_CHAIN])

        dis = build_linux_disable_commands("wg0")
        self.assertEqual(
            dis,
            [
                ["iptables", "-D", "FORWARD", "-i", "wg0", "-j", LINUX_CHAIN],
                ["iptables", "-F", LINUX_CHAIN],
                ["iptables", "-X", LINUX_CHAIN],
            ],
        )

    def test_macos_pfctl_rules_and_helper_commands(self) -> None:
        pf = render_macos_pf_rules()
        self.assertIn(MAC_PF_ANCHOR, pf)
        self.assertIn("port { 25, 465, 587 }", pf)
        self.assertIn("port 6881:6999", pf)

        self.assertEqual(
            build_macos_enable_commands(use_helper=True),
            [["/usr/bin/sudo", "-n", "/usr/local/libexec/vpn3004-helper", "provider-guard-on"]],
        )
        self.assertEqual(
            build_macos_disable_commands(use_helper=True),
            [["/usr/bin/sudo", "-n", "/usr/local/libexec/vpn3004-helper", "provider-guard-off"]],
        )
        self.assertEqual(
            build_macos_disable_commands(use_helper=False),
            [["/sbin/pfctl", "-a", MAC_PF_ANCHOR, "-F", "all"]],
        )

    def test_windows_netsh_add_and_delete_commands(self) -> None:
        en = build_windows_enable_commands()
        self.assertEqual(len(en), 3)
        self.assertTrue(any(f"name={WIN_RULE_PREFIX}-SMTP" in c and "remoteport=25,465,587" in c for c in en))
        self.assertTrue(any(f"name={WIN_RULE_PREFIX}-BT-TCP" in c and "remoteport=6881-6999" in c for c in en))
        self.assertTrue(any(f"name={WIN_RULE_PREFIX}-BT-UDP" in c and "remoteport=6881-6999" in c for c in en))

        dis = build_windows_disable_commands()
        self.assertEqual(len(dis), 3)
        self.assertTrue(all("delete" in c and "rule" in c for c in dis))

    def test_myst_wireguard_service_enables_and_rolls_back_firewall_guard(self) -> None:
        events: list[str] = []

        def fake_runner(cmd: list[str]) -> int:
            if "-I" in cmd and LINUX_CHAIN in cmd:
                events.append("fw:enable")
            elif "-X" in cmd and LINUX_CHAIN in cmd:
                events.append("fw:disable")
            return 0

        def fake_http(method: str, path: str, payload: dict[str, Any] | None, timeout: float) -> tuple[int, Any]:
            events.append(f"tequilapi:{method}:{path}")
            if method == "POST" and path == "/services":
                return 200, {"id": "svc-99"}
            if method == "DELETE" and path == "/services/svc-99":
                raise TequilapiError("simulated stop error", 500)
            return 200, {}

        guard = ProviderFirewallGuard(os_name="linux", runner=fake_runner)
        client = MystSidecarClient(http_requester=fake_http, firewall_guard=guard)

        # 1. Starting Provider service enables firewall guard BEFORE POST /services
        svc = client.start_wireguard_service("0xprovider")
        self.assertEqual(svc["id"], "svc-99")
        self.assertTrue(guard.active)
        self.assertEqual(events, ["fw:enable", "tequilapi:POST:/services"])

        # 2. Stopping Provider service ALWAYS disables firewall guard even if Tequilapi raises
        events.clear()
        with self.assertRaises(TequilapiError):
            client.stop_wireguard_service("svc-99")
        self.assertFalse(guard.active)
        self.assertEqual(events, ["tequilapi:DELETE:/services/svc-99", "fw:disable"])

        # 3. Failed start rolls back firewall guard immediately
        def fail_start(method: str, path: str, payload: dict[str, Any] | None, timeout: float) -> tuple[int, Any]:
            events.append(f"tequilapi:{method}:{path}")
            raise TequilapiError("service failed", 500)

        events.clear()
        client_fail = MystSidecarClient(http_requester=fail_start, firewall_guard=guard)
        with self.assertRaises(TequilapiError):
            client_fail.start_wireguard_service("0xprovider")
        self.assertFalse(guard.active)
        self.assertEqual(events, ["fw:enable", "tequilapi:POST:/services", "fw:disable"])


if __name__ == "__main__":
    unittest.main()
