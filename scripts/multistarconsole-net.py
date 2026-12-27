#!/usr/bin/env python3
"""
MultiStarConsole Privileged NetworkManager Helper (/usr/local/sbin/multistarconsole-net)

Invoked by the unprivileged `multistarconsole` web backend via:
  sudo -n /usr/local/sbin/multistarconsole-net

Reads a single JSON command object from stdin (so Wi-Fi and Hotspot passphrases
are never exposed on process command lines), validates all fields strictly, and
executes NetworkManager (`nmcli`) with shell=False.
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

HOTSPOT_PROFILE_NAME = "MultiStar-Hotspot"
HOTSPOT_CONFIG_PATH = Path("/etc/mmdvmhost/hotspot.json")

IFACE_RE = re.compile(r"^[a-zA-Z0-9._-]{1,20}$")
PROFILE_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:@ -]{0,63}$")
CTRL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")

ALLOWED_BG_CHANNELS = set(range(1, 12))
ALLOWED_A_CHANNELS = {36, 40, 44, 48, 149, 153, 157, 161}


def _nmcli_bin() -> str:
    return shutil.which("nmcli") or "/usr/bin/nmcli"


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


def _detect_wifi_iface() -> str:
    proc = _run_nmcli(["-t", "-f", "DEVICE,TYPE", "device", "status"], timeout=8)
    for line in (proc.stdout or "").splitlines():
        parts = line.split(":", 1)
        if len(parts) == 2 and parts[1].strip() == "wifi" and IFACE_RE.match(parts[0].strip()):
            return parts[0].strip()
    return "wlan0"


def _load_hotspot_meta() -> dict[str, Any]:
    defaults: dict[str, Any] = {
        "ssid": "MultiStar-Hotspot",
        "band": "bg",
        "channel": 6,
        "cidr": "10.42.0.1/24",
        "autoFallbackOnBoot": False,
        "hasPassword": False,
        "iface": "wlan0",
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
        "autoFallbackOnBoot": bool(meta.get("autoFallbackOnBoot", False)),
        "hasPassword": bool(meta.get("hasPassword", False)),
        "iface": str(meta.get("iface") or "wlan0"),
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
    if name == HOTSPOT_PROFILE_NAME:
        raise ValueError("Cannot delete the managed Hotspot profile here; stop the hotspot instead.")
    # Verify this profile is actually a wifi connection (never delete ethernet)
    type_proc = _run_nmcli(["-g", "connection.type", "connection", "show", name], timeout=8)
    conn_type = (type_proc.stdout or "").strip().lower()
    if conn_type != "802-11-wireless":
        raise ValueError("Only saved Wi-Fi profiles can be forgotten.")
    proc = _run_nmcli(["connection", "delete", name], timeout=15)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or f"Unable to forget '{name}'.").strip())
    return {"ok": True, "message": f"Removed saved Wi-Fi profile '{name}'."}


def _action_interface_ipv4(payload: dict[str, Any]) -> dict[str, Any]:
    iface = _validate_iface(payload.get("iface"))
    method = str(payload.get("method") or "dhcp").strip().lower()
    if method not in {"dhcp", "static"}:
        raise ValueError("IPv4 method must be 'dhcp' or 'static'.")

    # Find active or associated NetworkManager connection for this interface
    dev_proc = _run_nmcli(["-g", "GENERAL.CONNECTION", "device", "show", iface], timeout=8)
    con_name = (dev_proc.stdout or "").strip()
    if not con_name or con_name == "--":
        # Look for any existing profile bound to this interface
        list_proc = _run_nmcli(["-t", "-f", "NAME,DEVICE", "connection", "show"], timeout=8)
        for line in (list_proc.stdout or "").splitlines():
            parts = line.rsplit(":", 1)
            if len(parts) == 2 and parts[1].strip() == iface and parts[0].strip() != HOTSPOT_PROFILE_NAME:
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
        raise ValueError("5 GHz channel must be one of 36, 40, 44, 48, 149, 153, 157, 161.")

    cidr = _validate_cidr(payload.get("cidr") or existing_meta.get("cidr") or "10.42.0.1/24")
    auto_fallback = bool(
        payload.get("autoFallbackOnBoot")
        if payload.get("autoFallbackOnBoot") is not None
        else existing_meta.get("autoFallbackOnBoot", False)
    )

    profile_present = _profile_exists(HOTSPOT_PROFILE_NAME)
    raw_psk = str(payload.get("password") or "")
    psk = _validate_psk(raw_psk, required=(require_password_if_new and not profile_present))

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
            "wifi-sec.key-mgmt",
            "wpa-psk",
            "wifi-sec.proto",
            "rsn",
            "wifi-sec.pairwise",
            "ccmp",
            "wifi-sec.group",
            "ccmp",
        ]
        if psk:
            mod_cmd.extend(["wifi-sec.psk", psk])
        proc = _run_nmcli(mod_cmd, timeout=20)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "Failed to update Hotspot profile.").strip())

    meta = {
        "ssid": ssid,
        "band": band,
        "channel": channel,
        "cidr": cidr,
        "autoFallbackOnBoot": auto_fallback,
        "hasPassword": bool(psk or existing_meta.get("hasPassword") or profile_present),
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
        return {"ok": True, "message": f"Updated and reloaded Wi-Fi Hotspot '{meta['ssid']}' ({meta['cidr']})."}
    return {"ok": True, "message": f"Saved Wi-Fi Hotspot settings for '{meta['ssid']}'."}


def _action_hotspot_start(payload: dict[str, Any]) -> dict[str, Any]:
    meta = _configure_hotspot_profile(payload, require_password_if_new=True)
    proc = _run_nmcli(["connection", "up", HOTSPOT_PROFILE_NAME], timeout=25)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or "Failed to start Wi-Fi Hotspot AP.").strip())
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
    # Optionally let NetworkManager reconnect to a saved Wi-Fi network
    iface = _validate_iface(payload.get("iface") or _load_hotspot_meta().get("iface") or _detect_wifi_iface())
    _run_nmcli(["device", "connect", iface], timeout=20)
    return {"ok": True, "message": f"Wi-Fi Hotspot stopped on {iface}."}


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
            "interface_ipv4": _action_interface_ipv4,
            "hotspot_config": _action_hotspot_config,
            "hotspot_start": _action_hotspot_start,
            "hotspot_stop": _action_hotspot_stop,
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
