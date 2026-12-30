#!/usr/bin/env python3
"""
MultiStarConsole Privileged NetworkManager Helper (/usr/local/sbin/multistarconsole-net)

Invoked by the unprivileged `multistarconsole` web backend via:
  sudo -n /usr/local/sbin/multistarconsole-net

Reads a single JSON command object from stdin (so Wi-Fi and Hotspot passphrases
are never exposed on process command lines), validates all fields strictly, and
executes NetworkManager (`nmcli`) and NAT forwarding (`iptables` / sysctl) with
shell=False.
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import sys
from pathlib import Path
from typing import Any

HOTSPOT_PROFILE_NAME = "MultiStar-Hotspot"
ETH_NAT_PROFILE_NAME = "MultiStar-Eth-NAT"
ETH_SETUP_PROFILE_NAME = "MultiStar-Eth-Setup"
HOTSPOT_CONFIG_PATH = Path("/etc/mmdvmhost/hotspot.json")
SYSCTL_NAT_PATH = Path("/etc/sysctl.d/99-multistarconsole-nat.conf")
NAT_COMMENT = "multistar-nat"

IFACE_RE = re.compile(r"^[a-zA-Z0-9._-]{1,20}$")
PROFILE_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:@ -]{0,63}$")
CTRL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")

ALLOWED_BG_CHANNELS = set(range(1, 12))
ALLOWED_A_CHANNELS = {36, 40, 44, 48, 149, 153, 157, 161, 165}


def _nmcli_bin() -> str:
    return shutil.which("nmcli") or "/usr/bin/nmcli"


def _iptables_bin() -> str | None:
    return shutil.which("iptables") or (
        "/usr/sbin/iptables" if Path("/usr/sbin/iptables").is_file() else None
    )


def _run_nmcli(args: list[str], timeout: int = 25) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [_nmcli_bin(), *args],
        capture_output=True,
        text=True,
        timeout=timeout,
        shell=False,
    )


def _validate_iface(iface: Any) -> str:
    val = str(iface or "").strip()
    if not IFACE_RE.match(val) or val.startswith("-"):
        raise ValueError("Invalid network interface name.")
    return val


def _validate_ssid(ssid: Any) -> str:
    val = str(ssid or "").strip()
    if not val or len(val) > 32 or CTRL_CHARS_RE.search(val):
        raise ValueError("SSID must be 1–32 printable characters.")
    if val.startswith("-"):
        raise ValueError("SSID cannot start with '-'.")
    return val


def _validate_psk(psk: Any, required: bool = False) -> str:
    val = str(psk or "")
    if not val:
        if required:
            raise ValueError("WPA2 passphrase is required (8–63 characters).")
        return ""
    if len(val) < 8 or len(val) > 63 or CTRL_CHARS_RE.search(val):
        raise ValueError("Wi-Fi passphrase must be 8–63 printable characters.")
    return val


def _validate_profile(name: Any) -> str:
    val = str(name or "").strip()
    if not PROFILE_RE.match(val):
        raise ValueError("Invalid connection profile name.")
    return val


def _validate_priority(raw: Any) -> int:
    if isinstance(raw, bool):
        raise ValueError("Wi-Fi priority must be an integer between -999 and 999.")
    try:
        val = int(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError("Wi-Fi priority must be an integer between -999 and 999.") from exc
    if val < -999 or val > 999:
        raise ValueError("Wi-Fi priority must be between -999 and 999.")
    return val


def _validate_cidr(cidr: Any) -> str:
    val = str(cidr or "").strip()
    try:
        iface = ipaddress.IPv4Interface(val)
    except ValueError as exc:
        raise ValueError(f"Invalid IPv4/CIDR address '{val}' (expected e.g. 192.168.1.50/24).") from exc
    if iface.network.prefixlen < 8 or iface.network.prefixlen > 30:
        raise ValueError("IPv4 prefix length must be between /8 and /30.")
    if iface.ip == iface.network.network_address or iface.ip == iface.network.broadcast_address:
        raise ValueError("IPv4 host address cannot be the network or broadcast address.")
    return str(iface)


def _validate_ipv4(addr: Any, label: str = "IPv4 address") -> str:
    val = str(addr or "").strip()
    try:
        return str(ipaddress.IPv4Address(val))
    except ValueError as exc:
        raise ValueError(f"Invalid {label} '{val}'.") from exc


def _detect_iface_by_type(target_type: str, fallback: str) -> str:
    proc = _run_nmcli(["-t", "-f", "DEVICE,TYPE", "device", "status"], timeout=8)
    for line in (proc.stdout or "").splitlines():
        parts = line.split(":", 1)
        if len(parts) == 2 and parts[1].strip() == target_type and IFACE_RE.match(parts[0].strip()):
            return parts[0].strip()
    return fallback


def _detect_wifi_iface() -> str:
    return _detect_iface_by_type("wifi", "wlan0")


def _detect_eth_iface() -> str:
    return _detect_iface_by_type("ethernet", "eth0")


def _load_hotspot_meta() -> dict[str, Any]:
    defaults: dict[str, Any] = {
        "ssid": "MultiStar-Hotspot",
        "band": "bg",
        "channel": 6,
        "cidr": "10.42.0.1/24",
        "autoFallbackOnBoot": True,
        "ethDirectSetupOnOffline": True,
        "hasPassword": False,
        "iface": "wlan0",
        "natWifiToEth": False,
        "natEthToWifi": False,
        "ethShareCidr": "10.42.1.1/24",
    }
    if HOTSPOT_CONFIG_PATH.is_file():
        try:
            loaded = json.loads(HOTSPOT_CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                defaults.update(loaded)
        except (OSError, json.JSONDecodeError):
            pass
    return defaults


def _save_hotspot_meta(meta: dict[str, Any]) -> None:
    HOTSPOT_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    # Never write raw password to hotspot.json (NetworkManager stores PSK securely in /etc/NetworkManager/system-connections/)
    safe = {
        "ssid": str(meta.get("ssid") or "MultiStar-Hotspot"),
        "band": str(meta.get("band") or "bg"),
        "channel": int(meta.get("channel") or 6),
        "cidr": str(meta.get("cidr") or "10.42.0.1/24"),
        "autoFallbackOnBoot": bool(meta.get("autoFallbackOnBoot", True)),
        "ethDirectSetupOnOffline": bool(meta.get("ethDirectSetupOnOffline", True)),
        "hasPassword": bool(meta.get("hasPassword", False)),
        "iface": str(meta.get("iface") or "wlan0"),
        "natWifiToEth": bool(meta.get("natWifiToEth", False)),
        "natEthToWifi": bool(meta.get("natEthToWifi", False)),
        "ethShareCidr": str(meta.get("ethShareCidr") or "10.42.1.1/24"),
    }
    tmp = HOTSPOT_CONFIG_PATH.with_name(f".hotspot.json.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(safe, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o660)
    try:
        import grp
        import pwd

        uid = pwd.getpwnam("mmdvm").pw_uid
        gid = grp.getgrnam("mmdvm").gr_gid
        os.chown(tmp, uid, gid)
    except Exception:
        pass
    tmp.replace(HOTSPOT_CONFIG_PATH)


def _profile_exists(name: str) -> bool:
    proc = _run_nmcli(["-t", "-f", "NAME", "connection", "show"], timeout=8)
    return any(line.strip() == name for line in (proc.stdout or "").splitlines())


def _is_profile_active(name: str) -> bool:
    proc = _run_nmcli(["-t", "-f", "NAME", "connection", "show", "--active"], timeout=8)
    return any(line.strip() == name for line in (proc.stdout or "").splitlines())


def _device_state(iface: str) -> tuple[str, str]:
    """Return (state, active_connection_name) for an interface."""
    proc = _run_nmcli(["-t", "-f", "DEVICE,STATE,CONNECTION", "device", "status"], timeout=8)
    for line in (proc.stdout or "").splitlines():
        parts = line.split(":", 2)
        if len(parts) == 3 and parts[0].strip() == iface:
            conn = parts[2].strip()
            return parts[1].strip().lower(), ("" if conn == "--" else conn)
    return "unavailable", ""


def _iface_has_internet(iface: str) -> bool:
    """Check whether a client/WAN interface has outbound internet reachability."""
    state, conn = _device_state(iface)
    if state != "connected":
        return False
    if conn in {HOTSPOT_PROFILE_NAME, ETH_NAT_PROFILE_NAME, ETH_SETUP_PROFILE_NAME}:
        return False

    # Verify the interface has an IPv4 address + gateway
    gw_proc = _run_nmcli(["-g", "IP4.GATEWAY", "device", "show", iface], timeout=5)
    gw = (gw_proc.stdout or "").strip()
    if not gw or gw == "--":
        return False

    # Probe hardcoded public DNS port 53 bound to this interface (no user-supplied hosts)
    so_bindtodevice = getattr(socket, "SO_BINDTODEVICE", 25)
    for target_ip in ("1.1.1.1", "8.8.8.8"):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(1.5)
        try:
            sock.setsockopt(socket.SOL_SOCKET, so_bindtodevice, iface.encode("ascii") + b"\x00")
            sock.connect((target_ip, 53))
            return True
        except OSError:
            continue
        finally:
            try:
                sock.close()
            except OSError:
                pass
    return False


def _set_ip_forwarding(enabled: bool) -> None:
    val = "1" if enabled else "0"
    try:
        Path("/proc/sys/net/ipv4/ip_forward").write_text(f"{val}\n", encoding="utf-8")
    except OSError:
        pass
    try:
        SYSCTL_NAT_PATH.parent.mkdir(parents=True, exist_ok=True)
        SYSCTL_NAT_PATH.write_text(
            f"# Managed by MultiStarConsole NAT Internet Sharing\nnet.ipv4.ip_forward = {val}\n",
            encoding="utf-8",
        )
        os.chmod(SYSCTL_NAT_PATH, 0o644)
    except OSError:
        pass


def _clear_nat_iptables() -> None:
    ipt = _iptables_bin()
    if not ipt:
        return
    for table, chain in (("nat", "POSTROUTING"), ("filter", "FORWARD")):
        proc = subprocess.run(
            [ipt, "-t", table, "-S", chain],
            capture_output=True,
            text=True,
            timeout=6,
            shell=False,
        )
        if proc.returncode != 0:
            continue
        for line in (proc.stdout or "").splitlines():
            if NAT_COMMENT not in line or not line.startswith(f"-A {chain} "):
                continue
            # Convert `-A <chain> ...` into `-D <chain> ...` safely via shlex
            import shlex

            tokens = shlex.split(line)
            if len(tokens) >= 2 and tokens[0] == "-A":
                tokens[0] = "-D"
                subprocess.run(
                    [ipt, "-t", table, *tokens],
                    capture_output=True,
                    text=True,
                    timeout=6,
                    shell=False,
                )


def _apply_nat_iptables(in_iface: str, out_iface: str) -> None:
    in_iface = _validate_iface(in_iface)
    out_iface = _validate_iface(out_iface)
    _clear_nat_iptables()
    _set_ip_forwarding(True)
    ipt = _iptables_bin()
    if not ipt:
        return
    rules = [
        [ipt, "-t", "nat", "-A", "POSTROUTING", "-o", out_iface, "-m", "comment", "--comment", NAT_COMMENT, "-j", "MASQUERADE"],
        [ipt, "-t", "filter", "-A", "FORWARD", "-i", in_iface, "-o", out_iface, "-m", "comment", "--comment", NAT_COMMENT, "-j", "ACCEPT"],
        [
            ipt,
            "-t",
            "filter",
            "-A",
            "FORWARD",
            "-i",
            out_iface,
            "-o",
            in_iface,
            "-m",
            "conntrack",
            "--ctstate",
            "RELATED,ESTABLISHED",
            "-m",
            "comment",
            "--comment",
            NAT_COMMENT,
            "-j",
            "ACCEPT",
        ],
    ]
    for cmd in rules:
        subprocess.run(cmd, capture_output=True, text=True, timeout=6, shell=False)


def _ensure_eth_nat_profile_up(eth_iface: str, cidr: str) -> None:
    eth_iface = _validate_iface(eth_iface)
    cidr = _validate_cidr(cidr)
    if not _profile_exists(ETH_NAT_PROFILE_NAME):
        add_cmd = [
            "connection",
            "add",
            "type",
            "ethernet",
            "ifname",
            eth_iface,
            "con-name",
            ETH_NAT_PROFILE_NAME,
            "connection.autoconnect",
            "no",
            "ipv4.method",
            "shared",
            "ipv4.addresses",
            cidr,
            "ipv6.method",
            "disabled",
        ]
        proc = _run_nmcli(add_cmd, timeout=20)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "Failed to create Ethernet NAT profile.").strip())
    else:
        mod_cmd = [
            "connection",
            "modify",
            ETH_NAT_PROFILE_NAME,
            "connection.interface-name",
            eth_iface,
            "connection.autoconnect",
            "no",
            "ipv4.method",
            "shared",
            "ipv4.addresses",
            cidr,
            "ipv6.method",
            "disabled",
        ]
        proc = _run_nmcli(mod_cmd, timeout=20)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "Failed to update Ethernet NAT profile.").strip())

    up_proc = _run_nmcli(["connection", "up", ETH_NAT_PROFILE_NAME], timeout=25)
    if up_proc.returncode != 0:
        raise RuntimeError((up_proc.stderr or up_proc.stdout or "Failed to activate Ethernet NAT sharing.").strip())


def _teardown_eth_nat(eth_iface: str) -> None:
    if _is_profile_active(ETH_NAT_PROFILE_NAME):
        _run_nmcli(["connection", "down", ETH_NAT_PROFILE_NAME], timeout=15)
        _run_nmcli(["device", "connect", eth_iface], timeout=15)


def _ensure_eth_setup_profile(eth_iface: str, cidr: str, autoconnect: bool = True, bring_up: bool = False) -> None:
    """
    Maintain a low-priority (-10) local DHCP/setup profile on eth0 so plugging a laptop
    directly into eth0 works automatically whenever no router/DHCP/internet is present.
    """
    eth_iface = _validate_iface(eth_iface)
    cidr = _validate_cidr(cidr)
    ac_flag = "yes" if autoconnect else "no"
    if not _profile_exists(ETH_SETUP_PROFILE_NAME):
        add_cmd = [
            "connection",
            "add",
            "type",
            "ethernet",
            "ifname",
            eth_iface,
            "con-name",
            ETH_SETUP_PROFILE_NAME,
            "connection.autoconnect",
            ac_flag,
            "connection.autoconnect-priority",
            "-10",
            "ipv4.method",
            "shared",
            "ipv4.addresses",
            cidr,
            "ipv6.method",
            "disabled",
        ]
        proc = _run_nmcli(add_cmd, timeout=20)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "Failed to create direct eth0 setup profile.").strip())
    else:
        mod_cmd = [
            "connection",
            "modify",
            ETH_SETUP_PROFILE_NAME,
            "connection.interface-name",
            eth_iface,
            "connection.autoconnect",
            ac_flag,
            "connection.autoconnect-priority",
            "-10",
            "ipv4.method",
            "shared",
            "ipv4.addresses",
            cidr,
            "ipv6.method",
            "disabled",
        ]
        proc = _run_nmcli(mod_cmd, timeout=20)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "Failed to update direct eth0 setup profile.").strip())

    if bring_up:
        if _is_profile_active(ETH_NAT_PROFILE_NAME):
            _run_nmcli(["connection", "down", ETH_NAT_PROFILE_NAME], timeout=12)
        up_proc = _run_nmcli(["connection", "up", ETH_SETUP_PROFILE_NAME], timeout=25)
        if up_proc.returncode != 0:
            raise RuntimeError((up_proc.stderr or up_proc.stdout or "Failed to activate direct eth0 setup mode.").strip())
        # Direct eth0 setup mode is local-only (no WAN NAT forwarding)
        _clear_nat_iptables()
        _set_ip_forwarding(False)


def _teardown_eth_setup(eth_iface: str) -> None:
    if _is_profile_active(ETH_SETUP_PROFILE_NAME):
        _run_nmcli(["connection", "down", ETH_SETUP_PROFILE_NAME], timeout=15)
        _run_nmcli(["device", "connect", eth_iface], timeout=15)


def _ensure_hotspot_ap_up(meta: dict[str, Any], allow_open_fallback: bool = False) -> None:
    if _profile_exists(HOTSPOT_PROFILE_NAME):
        if not _is_profile_active(HOTSPOT_PROFILE_NAME):
            up_proc = _run_nmcli(["connection", "up", HOTSPOT_PROFILE_NAME], timeout=25)
            if up_proc.returncode != 0:
                raise RuntimeError((up_proc.stderr or up_proc.stdout or "Failed to start Wi-Fi Hotspot AP.").strip())
        return

    if not allow_open_fallback:
        raise ValueError("Configure a Wi-Fi Hotspot WPA2 passphrase first before enabling eth0 -> Wi-Fi NAT.")

    # Fresh headless node with zero connections and no passphrase configured yet:
    # start a local-only setup AP (no WAN forwarding) so the user can reach the console and set WPA2.
    iface = _validate_iface(meta.get("iface") or _detect_wifi_iface())
    ssid = _validate_ssid(meta.get("ssid") or "MultiStar-Hotspot")
    band = str(meta.get("band") or "bg")
    if band not in {"bg", "a"}:
        band = "bg"
    channel = int(meta.get("channel") or (6 if band == "bg" else 36))
    cidr = _validate_cidr(meta.get("cidr") or "10.42.0.1/24")
    add_cmd = [
        "connection",
        "add",
        "type",
        "wifi",
        "ifname",
        iface,
        "con-name",
        HOTSPOT_PROFILE_NAME,
        "autoconnect",
        "no",
        "ssid",
        ssid,
        "802-11-wireless.mode",
        "ap",
        "802-11-wireless.band",
        band,
        "802-11-wireless.channel",
        str(channel),
        "ipv4.method",
        "shared",
        "ipv4.addresses",
        cidr,
        "ipv6.method",
        "disabled",
    ]
    proc = _run_nmcli(add_cmd, timeout=20)
    if proc.returncode == 0:
        _run_nmcli(["connection", "up", HOTSPOT_PROFILE_NAME], timeout=25)


def _action_wifi_connect(payload: dict[str, Any]) -> dict[str, Any]:
    iface = _validate_iface(payload.get("iface") or _detect_wifi_iface())
    ssid = _validate_ssid(payload.get("ssid"))
    psk = _validate_psk(payload.get("password"), required=False)

    # Bring down hotspot AP first if active on this Wi-Fi radio
    if _is_profile_active(HOTSPOT_PROFILE_NAME):
        _run_nmcli(["connection", "down", HOTSPOT_PROFILE_NAME], timeout=12)

    # Rescan before connecting so hidden/freshly visible SSIDs resolve cleanly
    _run_nmcli(["device", "wifi", "rescan", "ifname", iface], timeout=10)

    cmd = ["device", "wifi", "connect", ssid, "ifname", iface]
    if psk:
        cmd.extend(["password", psk])

    proc = _run_nmcli(cmd, timeout=30)
    if proc.returncode != 0:
        # Fallback for hidden SSIDs: create an explicit profile and bring it up
        if _profile_exists(ssid):
            _run_nmcli(["connection", "delete", ssid], timeout=10)
        add_cmd = [
            "connection",
            "add",
            "type",
            "wifi",
            "ifname",
            iface,
            "con-name",
            ssid,
            "ssid",
            ssid,
            "wifi.hidden",
            "yes",
            "connection.autoconnect",
            "yes",
        ]
        if psk:
            add_cmd.extend(["wifi-sec.key-mgmt", "wpa-psk", "wifi-sec.psk", psk])
        add_proc = _run_nmcli(add_cmd, timeout=15)
        if add_proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or add_proc.stderr or "Failed to connect to Wi-Fi network.").strip()
            raise RuntimeError(detail)
        up_proc = _run_nmcli(["connection", "up", ssid], timeout=30)
        if up_proc.returncode != 0:
            detail = (up_proc.stderr or up_proc.stdout or "Unable to activate Wi-Fi connection.").strip()
            raise RuntimeError(detail)

    return {"ok": True, "message": f"Connected {iface} to Wi-Fi network '{ssid}'."}


def _action_wifi_activate(payload: dict[str, Any]) -> dict[str, Any]:
    name = _validate_profile(payload.get("name"))
    if not _profile_exists(name):
        raise ValueError(f"Saved connection '{name}' was not found.")
    if _is_profile_active(HOTSPOT_PROFILE_NAME) and name != HOTSPOT_PROFILE_NAME:
        _run_nmcli(["connection", "down", HOTSPOT_PROFILE_NAME], timeout=12)
    proc = _run_nmcli(["connection", "up", name], timeout=30)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or f"Unable to connect to '{name}'.").strip())
    return {"ok": True, "message": f"Activated Wi-Fi profile '{name}'."}


def _action_wifi_forget(payload: dict[str, Any]) -> dict[str, Any]:
    name = _validate_profile(payload.get("name"))
    if name in {HOTSPOT_PROFILE_NAME, ETH_NAT_PROFILE_NAME, ETH_SETUP_PROFILE_NAME}:
        raise ValueError("Cannot delete a managed Hotspot or Ethernet setup/NAT profile here.")
    # Verify this profile is actually a wifi connection (never delete ethernet)
    type_proc = _run_nmcli(["-g", "connection.type", "connection", "show", name], timeout=8)
    conn_type = (type_proc.stdout or "").strip().lower()
    if conn_type != "802-11-wireless":
        raise ValueError("Only saved Wi-Fi profiles can be forgotten.")
    proc = _run_nmcli(["connection", "delete", name], timeout=15)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or f"Unable to forget '{name}'.").strip())
    return {"ok": True, "message": f"Removed saved Wi-Fi profile '{name}'."}


def _verify_wifi_client_profile(name: str) -> None:
    if name in {HOTSPOT_PROFILE_NAME, ETH_NAT_PROFILE_NAME, ETH_SETUP_PROFILE_NAME}:
        raise ValueError("Cannot modify priority of a managed Hotspot or Ethernet profile here.")
    if not _profile_exists(name):
        raise ValueError(f"Saved Wi-Fi profile '{name}' was not found.")
    type_proc = _run_nmcli(["-g", "connection.type", "connection", "show", name], timeout=8)
    conn_type = (type_proc.stdout or "").strip().lower()
    if conn_type != "802-11-wireless":
        raise ValueError(f"Profile '{name}' is not a saved Wi-Fi network.")


def _action_wifi_priority(payload: dict[str, Any]) -> dict[str, Any]:
    order = payload.get("order")
    if order is not None:
        if not isinstance(order, list) or not order or len(order) > 64:
            raise ValueError("Provide a non-empty list of saved Wi-Fi profiles (max 64).")
        clean_order: list[str] = []
        seen: set[str] = set()
        for item in order:
            name = _validate_profile(item)
            if name in seen:
                raise ValueError(f"Duplicate Wi-Fi profile '{name}' in priority list.")
            seen.add(name)
            _verify_wifi_client_profile(name)
            clean_order.append(name)

        total = len(clean_order)
        for idx, name in enumerate(clean_order):
            prio = min(999, (total - idx) * 10)
            proc = _run_nmcli(
                ["connection", "modify", name, "connection.autoconnect-priority", str(prio)],
                timeout=12,
            )
            if proc.returncode != 0:
                raise RuntimeError(
                    (proc.stderr or proc.stdout or f"Unable to update priority for '{name}'.").strip()
                )
        return {
            "ok": True,
            "message": f"Updated Wi-Fi connection priority order ({clean_order[0]} is #1).",
        }

    name = _validate_profile(payload.get("name"))
    prio = _validate_priority(payload.get("priority"))
    _verify_wifi_client_profile(name)
    proc = _run_nmcli(
        ["connection", "modify", name, "connection.autoconnect-priority", str(prio)],
        timeout=12,
    )
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or f"Unable to set priority for '{name}'.").strip())
    return {"ok": True, "message": f"Set Wi-Fi priority for '{name}' to {prio}."}


def _action_interface_ipv4(payload: dict[str, Any]) -> dict[str, Any]:
    iface = _validate_iface(payload.get("iface"))
    method = str(payload.get("method") or "dhcp").strip().lower()
    if method not in {"dhcp", "static"}:
        raise ValueError("IPv4 method must be 'dhcp' or 'static'.")

    # Find active or associated NetworkManager connection for this interface
    dev_proc = _run_nmcli(["-g", "GENERAL.CONNECTION", "device", "show", iface], timeout=8)
    con_name = (dev_proc.stdout or "").strip()
    if not con_name or con_name in {"--", HOTSPOT_PROFILE_NAME, ETH_NAT_PROFILE_NAME, ETH_SETUP_PROFILE_NAME}:
        # Look for any existing client profile bound to this interface
        con_name = ""
        list_proc = _run_nmcli(["-t", "-f", "NAME,DEVICE", "connection", "show"], timeout=8)
        for line in (list_proc.stdout or "").splitlines():
            parts = line.rsplit(":", 1)
            if (
                len(parts) == 2
                and parts[1].strip() == iface
                and parts[0].strip() not in {HOTSPOT_PROFILE_NAME, ETH_NAT_PROFILE_NAME, ETH_SETUP_PROFILE_NAME}
            ):
                con_name = parts[0].strip()
                break
    if not con_name or con_name == "--":
        raise ValueError(f"No NetworkManager connection profile found for {iface}. Connect the interface first.")

    if method == "dhcp":
        mod_cmd = [
            "connection",
            "modify",
            con_name,
            "ipv4.method",
            "auto",
            "ipv4.addresses",
            "",
            "ipv4.gateway",
            "",
            "ipv4.dns",
            "",
            "ipv4.ignore-auto-dns",
            "no",
        ]
    else:
        cidr = _validate_cidr(payload.get("cidr"))
        gateway_raw = str(payload.get("gateway") or "").strip()
        gateway = _validate_ipv4(gateway_raw, "gateway") if gateway_raw else ""
        raw_dns = payload.get("dns") or []
        if isinstance(raw_dns, str):
            dns_items = [x.strip() for x in re.split(r"[\s,]+", raw_dns) if x.strip()]
        elif isinstance(raw_dns, list):
            dns_items = [str(x).strip() for x in raw_dns if str(x).strip()]
        else:
            dns_items = []
        valid_dns = [_validate_ipv4(d, "DNS server") for d in dns_items[:4]]
        mod_cmd = [
            "connection",
            "modify",
            con_name,
            "ipv4.method",
            "manual",
            "ipv4.addresses",
            cidr,
            "ipv4.gateway",
            gateway,
            "ipv4.dns",
            " ".join(valid_dns),
            "ipv4.ignore-auto-dns",
            "yes" if valid_dns else "no",
        ]

    mod_proc = _run_nmcli(mod_cmd, timeout=15)
    if mod_proc.returncode != 0:
        raise RuntimeError((mod_proc.stderr or mod_proc.stdout or "Failed to update IPv4 settings.").strip())

    up_proc = _run_nmcli(["connection", "up", con_name], timeout=25)
    if up_proc.returncode != 0:
        raise RuntimeError((up_proc.stderr or up_proc.stdout or "Saved IPv4 settings but failed to reactivate interface.").strip())

    return {
        "ok": True,
        "message": (
            f"Switched {iface} ({con_name}) to automatic DHCP."
            if method == "dhcp"
            else f"Applied static IPv4 {payload.get('cidr')} to {iface} ({con_name})."
        ),
    }


def _configure_hotspot_profile(payload: dict[str, Any], require_password_if_new: bool = True) -> dict[str, Any]:
    existing_meta = _load_hotspot_meta()
    iface = _validate_iface(payload.get("iface") or existing_meta.get("iface") or _detect_wifi_iface())
    ssid = _validate_ssid(payload.get("ssid") or existing_meta.get("ssid") or "MultiStar-Hotspot")
    band = str(payload.get("band") or existing_meta.get("band") or "bg").strip().lower()
    if band not in {"bg", "a"}:
        raise ValueError("Hotspot band must be 'bg' (2.4 GHz) or 'a' (5 GHz).")

    channel = int(payload.get("channel") if payload.get("channel") is not None else existing_meta.get("channel", 6))
    if band == "bg" and channel not in ALLOWED_BG_CHANNELS:
        raise ValueError("2.4 GHz channel must be between 1 and 11.")
    if band == "a" and channel not in ALLOWED_A_CHANNELS:
        raise ValueError("5 GHz channel must be one of 36, 40, 44, 48, 149, 153, 157, 161, 165.")

    cidr = _validate_cidr(payload.get("cidr") or existing_meta.get("cidr") or "10.42.0.1/24")
    auto_fallback = bool(
        payload.get("autoFallbackOnBoot")
        if payload.get("autoFallbackOnBoot") is not None
        else existing_meta.get("autoFallbackOnBoot", True)
    )

    profile_present = _profile_exists(HOTSPOT_PROFILE_NAME)
    raw_psk = str(payload.get("password") or "")
    has_existing_psk = bool(existing_meta.get("hasPassword")) and profile_present
    psk = _validate_psk(raw_psk, required=(require_password_if_new and not has_existing_psk))

    if not profile_present:
        if not psk:
            raise ValueError("Set an 8–63 character WPA2 passphrase before creating the Wi-Fi Hotspot.")
        add_cmd = [
            "connection",
            "add",
            "type",
            "wifi",
            "ifname",
            iface,
            "con-name",
            HOTSPOT_PROFILE_NAME,
            "autoconnect",
            "no",
            "ssid",
            ssid,
            "802-11-wireless.mode",
            "ap",
            "802-11-wireless.band",
            band,
            "802-11-wireless.channel",
            str(channel),
            "ipv4.method",
            "shared",
            "ipv4.addresses",
            cidr,
            "ipv6.method",
            "disabled",
            "wifi-sec.key-mgmt",
            "wpa-psk",
            "wifi-sec.proto",
            "rsn",
            "wifi-sec.pairwise",
            "ccmp",
            "wifi-sec.group",
            "ccmp",
            "wifi-sec.psk",
            psk,
        ]
        proc = _run_nmcli(add_cmd, timeout=20)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "Failed to create Hotspot profile.").strip())
    else:
        mod_cmd = [
            "connection",
            "modify",
            HOTSPOT_PROFILE_NAME,
            "connection.interface-name",
            iface,
            "connection.autoconnect",
            "no",
            "802-11-wireless.ssid",
            ssid,
            "802-11-wireless.mode",
            "ap",
            "802-11-wireless.band",
            band,
            "802-11-wireless.channel",
            str(channel),
            "ipv4.method",
            "shared",
            "ipv4.addresses",
            cidr,
            "ipv6.method",
            "disabled",
        ]
        if psk:
            mod_cmd.extend(
                [
                    "wifi-sec.key-mgmt",
                    "wpa-psk",
                    "wifi-sec.proto",
                    "rsn",
                    "wifi-sec.pairwise",
                    "ccmp",
                    "wifi-sec.group",
                    "ccmp",
                    "wifi-sec.psk",
                    psk,
                ]
            )
        proc = _run_nmcli(mod_cmd, timeout=20)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "Failed to update Hotspot profile.").strip())

    meta = {
        **existing_meta,
        "ssid": ssid,
        "band": band,
        "channel": channel,
        "cidr": cidr,
        "autoFallbackOnBoot": auto_fallback,
        "hasPassword": bool(psk or has_existing_psk),
        "iface": iface,
    }
    _save_hotspot_meta(meta)
    return meta


def _action_hotspot_config(payload: dict[str, Any]) -> dict[str, Any]:
    was_active = _is_profile_active(HOTSPOT_PROFILE_NAME)
    meta = _configure_hotspot_profile(payload, require_password_if_new=True)
    if was_active:
        up_proc = _run_nmcli(["connection", "up", HOTSPOT_PROFILE_NAME], timeout=25)
        if up_proc.returncode != 0:
            raise RuntimeError((up_proc.stderr or up_proc.stdout or "Updated Hotspot config but failed to reload AP.").strip())
        if not meta.get("natEthToWifi"):
            _set_ip_forwarding(False)
        return {"ok": True, "message": f"Updated and reloaded Wi-Fi Hotspot '{meta['ssid']}' ({meta['cidr']})."}
    return {"ok": True, "message": f"Saved Wi-Fi Hotspot settings for '{meta['ssid']}'."}


def _action_hotspot_start(payload: dict[str, Any]) -> dict[str, Any]:
    meta = _configure_hotspot_profile(payload, require_password_if_new=True)
    proc = _run_nmcli(["connection", "up", HOTSPOT_PROFILE_NAME], timeout=25)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or "Failed to start Wi-Fi Hotspot AP.").strip())
    eth_iface = _detect_eth_iface()
    if meta.get("natEthToWifi") and _iface_has_internet(eth_iface):
        _apply_nat_iptables(meta["iface"], eth_iface)
    else:
        _clear_nat_iptables()
        _set_ip_forwarding(False)
    ap_ip = meta["cidr"].split("/")[0]
    return {
        "ok": True,
        "message": f"Wi-Fi Hotspot '{meta['ssid']}' is active on {meta['iface']} (http://{ap_ip}:8000).",
    }


def _action_hotspot_stop(payload: dict[str, Any]) -> dict[str, Any]:
    if _is_profile_active(HOTSPOT_PROFILE_NAME):
        proc = _run_nmcli(["connection", "down", HOTSPOT_PROFILE_NAME], timeout=20)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "Failed to stop Wi-Fi Hotspot AP.").strip())
    meta = _load_hotspot_meta()
    iface = _validate_iface(payload.get("iface") or meta.get("iface") or _detect_wifi_iface())
    _run_nmcli(["device", "connect", iface], timeout=20)
    if not _is_profile_active(ETH_NAT_PROFILE_NAME):
        _clear_nat_iptables()
        _set_ip_forwarding(False)
    return {"ok": True, "message": f"Wi-Fi Hotspot stopped on {iface}."}


def _reconcile_nat_and_fallback(
    meta: dict[str, Any],
    preferred_direction: str | None = None,
    allow_open_fallback: bool = False,
) -> dict[str, Any]:
    eth_iface = _detect_eth_iface()
    wifi_iface = _validate_iface(meta.get("iface") or _detect_wifi_iface())
    eth_share_cidr = _validate_cidr(meta.get("ethShareCidr") or "10.42.1.1/24")

    wifi_to_eth = bool(meta.get("natWifiToEth", False))
    eth_to_wifi = bool(meta.get("natEthToWifi", False))
    auto_fallback = bool(meta.get("autoFallbackOnBoot", True))
    eth_direct_setup = bool(meta.get("ethDirectSetupOnOffline", True))

    # Always keep the low-priority (-10) MultiStar-Eth-Setup profile synced so plugging a laptop
    # directly into eth0 works automatically whenever no router/DHCP/internet is present.
    try:
        _ensure_eth_setup_profile(eth_iface, eth_share_cidr, autoconnect=eth_direct_setup, bring_up=False)
    except Exception:
        pass

    eth_internet = _iface_has_internet(eth_iface)
    wifi_internet = _iface_has_internet(wifi_iface)

    # Determine target NAT direction based on live internet availability and user switches
    target_dir = "none"
    if preferred_direction == "wifi_to_eth" and wifi_to_eth and wifi_internet:
        target_dir = "wifi_to_eth"
    elif preferred_direction == "eth_to_wifi" and eth_to_wifi and eth_internet:
        target_dir = "eth_to_wifi"
    elif eth_to_wifi and eth_internet:
        target_dir = "eth_to_wifi"
    elif wifi_to_eth and wifi_internet and not eth_internet:
        target_dir = "wifi_to_eth"

    if target_dir == "wifi_to_eth":
        if _is_profile_active(HOTSPOT_PROFILE_NAME):
            _run_nmcli(["connection", "down", HOTSPOT_PROFILE_NAME], timeout=12)
        if _is_profile_active(ETH_SETUP_PROFILE_NAME):
            _run_nmcli(["connection", "down", ETH_SETUP_PROFILE_NAME], timeout=12)
        _ensure_eth_nat_profile_up(eth_iface, eth_share_cidr)
        _apply_nat_iptables(eth_iface, wifi_iface)
        return {
            "ok": True,
            "activeDirection": "wifi_to_eth",
            "message": f"NAT active: sharing Wi-Fi ({wifi_iface}) internet to Ethernet ({eth_iface}, {eth_share_cidr}).",
        }

    if target_dir == "eth_to_wifi":
        _teardown_eth_nat(eth_iface)
        _ensure_hotspot_ap_up(meta, allow_open_fallback=allow_open_fallback)
        _apply_nat_iptables(wifi_iface, eth_iface)
        return {
            "ok": True,
            "activeDirection": "eth_to_wifi",
            "message": f"NAT active: sharing Ethernet ({eth_iface}) internet over Wi-Fi Hotspot ({meta['ssid']}).",
        }

    # Neither NAT direction can/should be active right now
    _teardown_eth_nat(eth_iface)
    _clear_nat_iptables()
    _set_ip_forwarding(False)

    # Check if there is NO internet at all
    eth_state, eth_conn = _device_state(eth_iface)
    wifi_state, wifi_conn = _device_state(wifi_iface)
    has_eth_client = eth_state == "connected" and eth_conn not in {"", ETH_NAT_PROFILE_NAME, ETH_SETUP_PROFILE_NAME}
    has_wifi_client = wifi_state == "connected" and wifi_conn not in {"", HOTSPOT_PROFILE_NAME}

    eth_setup_started = False
    if not eth_internet and not wifi_internet and eth_direct_setup and not has_eth_client:
        # No router/internet on eth0 -> bring up direct eth0 setup DHCP server if cable/carrier is present
        if eth_state in {"disconnected", "connecting", "connected"} and not _is_profile_active(ETH_SETUP_PROFILE_NAME):
            try:
                _ensure_eth_setup_profile(eth_iface, eth_share_cidr, autoconnect=True, bring_up=True)
                eth_setup_started = True
            except Exception:
                pass

    if not has_eth_client and not has_wifi_client and auto_fallback:
        _ensure_hotspot_ap_up(meta, allow_open_fallback=True)
        _set_ip_forwarding(False)
        setup_ip = eth_share_cidr.split("/")[0]
        extra = f" and direct eth0 setup ({setup_ip})" if eth_setup_started else ""
        return {
            "ok": True,
            "activeDirection": "none",
            "fallbackApStarted": True,
            "ethSetupStarted": eth_setup_started,
            "message": f"No internet connection detected; started fallback Wi-Fi AP '{meta['ssid']}'{extra}.",
        }

    if eth_setup_started:
        setup_ip = eth_share_cidr.split("/")[0]
        return {
            "ok": True,
            "activeDirection": "none",
            "ethSetupStarted": True,
            "message": f"No internet detected; enabled direct eth0 setup mode (http://{setup_ip}:8000) for Wi-Fi client configuration.",
        }

    if wifi_to_eth and not wifi_internet and not eth_to_wifi:
        return {
            "ok": True,
            "activeDirection": "none",
            "message": "Saved Wi-Fi -> eth0 NAT policy. It will activate automatically once Wi-Fi connects to the internet.",
        }
    if eth_to_wifi and not eth_internet and not wifi_to_eth:
        return {
            "ok": True,
            "activeDirection": "none",
            "message": "Saved eth0 -> Wi-Fi AP NAT policy. It will activate automatically once eth0 connects to the internet.",
        }
    if wifi_to_eth or eth_to_wifi:
        return {
            "ok": True,
            "activeDirection": "none",
            "message": "Saved NAT sharing preferences. Waiting for an eligible internet uplink.",
        }
    return {
        "ok": True,
        "activeDirection": "none",
        "message": "NAT internet sharing disabled.",
    }


def _action_nat_config(payload: dict[str, Any]) -> dict[str, Any]:
    meta = _load_hotspot_meta()
    prev_w2e = bool(meta.get("natWifiToEth", False))
    prev_e2w = bool(meta.get("natEthToWifi", False))

    wifi_to_eth = (
        bool(payload["wifiToEthEnabled"])
        if "wifiToEthEnabled" in payload and payload["wifiToEthEnabled"] is not None
        else prev_w2e
    )
    eth_to_wifi = (
        bool(payload["ethToWifiEnabled"])
        if "ethToWifiEnabled" in payload and payload["ethToWifiEnabled"] is not None
        else prev_e2w
    )
    eth_share_cidr = _validate_cidr(payload.get("ethShareCidr") or meta.get("ethShareCidr") or "10.42.1.1/24")

    # Ensure ethShareCidr does not overlap with Hotspot AP subnet
    hs_net = ipaddress.IPv4Interface(meta.get("cidr") or "10.42.0.1/24").network
    eth_net = ipaddress.IPv4Interface(eth_share_cidr).network
    if hs_net.overlaps(eth_net):
        raise ValueError(
            f"Ethernet NAT subnet ({eth_share_cidr}) overlaps with Wi-Fi Hotspot subnet ({meta.get('cidr')})."
        )

    auto_fallback = (
        bool(payload["autoFallbackOnBoot"])
        if "autoFallbackOnBoot" in payload and payload["autoFallbackOnBoot"] is not None
        else bool(meta.get("autoFallbackOnBoot", True))
    )
    eth_direct_setup = (
        bool(payload["ethDirectSetupOnOffline"])
        if "ethDirectSetupOnOffline" in payload and payload["ethDirectSetupOnOffline"] is not None
        else bool(meta.get("ethDirectSetupOnOffline", True))
    )

    meta.update(
        {
            "natWifiToEth": wifi_to_eth,
            "natEthToWifi": eth_to_wifi,
            "ethShareCidr": eth_share_cidr,
            "autoFallbackOnBoot": auto_fallback,
            "ethDirectSetupOnOffline": eth_direct_setup,
        }
    )
    _save_hotspot_meta(meta)

    preferred: str | None = None
    if wifi_to_eth and not prev_w2e:
        preferred = "wifi_to_eth"
    elif eth_to_wifi and not prev_e2w:
        preferred = "eth_to_wifi"

    return _reconcile_nat_and_fallback(meta, preferred_direction=preferred, allow_open_fallback=True)


def _action_eth_setup(payload: dict[str, Any]) -> dict[str, Any]:
    meta = _load_hotspot_meta()
    sub = str(payload.get("mode") or "start").strip().lower()
    if sub not in {"start", "stop", "config"}:
        raise ValueError("eth_setup mode must be 'start', 'stop', or 'config'.")

    eth_iface = _validate_iface(payload.get("iface") or _detect_eth_iface())
    cidr = _validate_cidr(payload.get("cidr") or meta.get("ethShareCidr") or "10.42.1.1/24")
    hs_net = ipaddress.IPv4Interface(meta.get("cidr") or "10.42.0.1/24").network
    if hs_net.overlaps(ipaddress.IPv4Interface(cidr).network):
        raise ValueError(f"Direct eth0 setup subnet ({cidr}) overlaps with Wi-Fi Hotspot subnet ({meta.get('cidr')}).")

    enabled = (
        bool(payload["enabled"])
        if "enabled" in payload and payload["enabled"] is not None
        else bool(meta.get("ethDirectSetupOnOffline", True))
    )
    meta.update({"ethShareCidr": cidr, "ethDirectSetupOnOffline": enabled})
    _save_hotspot_meta(meta)

    if sub == "stop":
        _teardown_eth_setup(eth_iface)
        _ensure_eth_setup_profile(eth_iface, cidr, autoconnect=enabled, bring_up=False)
        return {"ok": True, "message": f"Stopped direct eth0 setup mode; restored {eth_iface} to standard client profile."}

    if sub == "config":
        _ensure_eth_setup_profile(eth_iface, cidr, autoconnect=enabled, bring_up=_is_profile_active(ETH_SETUP_PROFILE_NAME))
        return {
            "ok": True,
            "message": (
                f"Direct eth0 offline setup enabled ({cidr}). Plug a laptop into {eth_iface} when offline to configure Wi-Fi."
                if enabled
                else "Direct eth0 offline setup fallback disabled."
            ),
        }

    # sub == "start"
    _ensure_eth_setup_profile(eth_iface, cidr, autoconnect=True, bring_up=True)
    ip_addr = cidr.split("/")[0]
    return {
        "ok": True,
        "message": f"Direct eth0 setup mode active on {eth_iface} (http://{ip_addr}:8000). Connect via eth0 to configure Wi-Fi client.",
    }


def _action_wifi_client_mode(payload: dict[str, Any]) -> dict[str, Any]:
    """Switch wlan0 out of Hotspot AP mode into Wi-Fi Client mode so it can scan and join a Wi-Fi network."""
    meta = _load_hotspot_meta()
    iface = _validate_iface(payload.get("iface") or meta.get("iface") or _detect_wifi_iface())
    if _is_profile_active(HOTSPOT_PROFILE_NAME):
        proc = _run_nmcli(["connection", "down", HOTSPOT_PROFILE_NAME], timeout=20)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "Failed to exit Wi-Fi AP mode.").strip())
    _run_nmcli(["radio", "wifi", "on"], timeout=10)
    _run_nmcli(["device", "wifi", "rescan", "ifname", iface], timeout=15)
    return {
        "ok": True,
        "message": f"Switched {iface} to Wi-Fi Client mode and refreshed nearby networks.",
    }


def _action_boot_reconcile(_payload: dict[str, Any]) -> dict[str, Any]:
    meta = _load_hotspot_meta()
    return _reconcile_nat_and_fallback(meta, preferred_direction=None, allow_open_fallback=True)


def main() -> int:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            raise ValueError("Empty JSON request.")
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            raise ValueError("Request must be a JSON object.")

        action = str(payload.get("action") or "").strip().lower()
        dispatch = {
            "wifi_connect": _action_wifi_connect,
            "wifi_activate": _action_wifi_activate,
            "wifi_forget": _action_wifi_forget,
            "wifi_priority": _action_wifi_priority,
            "wifi_client_mode": _action_wifi_client_mode,
            "interface_ipv4": _action_interface_ipv4,
            "hotspot_config": _action_hotspot_config,
            "hotspot_start": _action_hotspot_start,
            "hotspot_stop": _action_hotspot_stop,
            "nat_config": _action_nat_config,
            "eth_setup": _action_eth_setup,
            "boot_reconcile": _action_boot_reconcile,
        }
        handler = dispatch.get(action)
        if handler is None:
            raise ValueError(f"Unsupported network action '{action}'.")

        result = handler(payload)
        sys.stdout.write(json.dumps(result) + "\n")
        return 0
    except Exception as exc:
        sys.stderr.write(json.dumps({"ok": False, "detail": str(exc)}) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
