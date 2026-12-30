"""
MultiStarConsole Network & Wi-Fi Hotspot Manager (Python FastAPI backend)

Reads live Ethernet, Wi-Fi, saved profiles, and Wi-Fi Hotspot AP status via
NetworkManager (`nmcli`), and delegates privileged mutations through the
root-owned `/usr/local/sbin/multistarconsole-net` helper via JSON stdin.
Includes realistic interactive state when `MOCK_MODE=true`.
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
from pathlib import Path
from typing import Any

NET_HELPER_BIN = Path("/usr/local/sbin/multistarconsole-net")
HOTSPOT_PROFILE_NAME = "MultiStar-Hotspot"
ETH_NAT_PROFILE_NAME = "MultiStar-Eth-NAT"
ETH_SETUP_PROFILE_NAME = "MultiStar-Eth-Setup"
IFACE_RE = re.compile(r"^[a-zA-Z0-9._-]{1,20}$")


def _nmcli_bin() -> str | None:
    return shutil.which("nmcli")


def _split_nmcli_escaped(line: str) -> list[str]:
    """Split a `nmcli -t` colon-delimited line respecting `\\:` escapes."""
    out: list[str] = []
    cur: list[str] = []
    esc = False
    for ch in line:
        if esc:
            cur.append(ch)
            esc = False
        elif ch == "\\":
            esc = True
        elif ch == ":":
            out.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
    out.append("".join(cur))
    return out


class NetworkManagerService:
    def __init__(self, config_dir: Path, mock_mode: bool = False) -> None:
        self.config_dir = config_dir
        self.mock_mode = mock_mode
        self.hotspot_meta_path = config_dir / "hotspot.json"

        # Interactive mock state for AI Studio preview & local development
        self._mock_interfaces: dict[str, dict[str, Any]] = {
            "eth0": {
                "name": "eth0",
                "type": "ethernet",
                "state": "connected",
                "connected": True,
                "connectionName": "Wired connection 1",
                "method": "dhcp",
                "ipv4": "192.168.1.48",
                "cidr": "192.168.1.48/24",
                "gateway": "192.168.1.1",
                "dns": ["1.1.1.1", "8.8.8.8"],
                "mac": "DC:A6:32:94:1E:0B",
                "ssid": None,
                "signal": None,
                "mode": "client",
            },
            "wlan0": {
                "name": "wlan0",
                "type": "wifi",
                "state": "connected",
                "connected": True,
                "connectionName": "Shack-5G",
                "method": "dhcp",
                "ipv4": "192.168.1.84",
                "cidr": "192.168.1.84/24",
                "gateway": "192.168.1.1",
                "dns": ["1.1.1.1"],
                "mac": "DC:A6:32:94:1E:0C",
                "ssid": "Shack-5G",
                "signal": 82,
                "mode": "client",
            },
        }
        self._mock_profiles: list[dict[str, Any]] = [
            {"name": "Shack-5G", "ssid": "Shack-5G", "autoconnect": True, "priority": 30, "active": True, "iface": "wlan0"},
            {"name": "FieldPhone-Hotspot", "ssid": "FieldPhone-Hotspot", "autoconnect": True, "priority": 20, "active": False, "iface": "wlan0"},
            {"name": "Club-Repeater-Site", "ssid": "Club-Repeater-Site", "autoconnect": True, "priority": 10, "active": False, "iface": "wlan0"},
        ]
        self._mock_scan: list[dict[str, Any]] = [
            {"ssid": "Shack-5G", "signal": 82, "security": "WPA2", "inUse": True, "band": "5 GHz", "freqMhz": 5180},
            {"ssid": "Shack-2.4G", "signal": 91, "security": "WPA2", "inUse": False, "band": "2.4 GHz", "freqMhz": 2437},
            {"ssid": "FieldPhone-Hotspot", "signal": 68, "security": "WPA2 WPA3", "inUse": False, "band": "5 GHz", "freqMhz": 5745},
            {"ssid": "ARRL-FieldDay-Mesh", "signal": 54, "security": "Open", "inUse": False, "band": "2.4 GHz", "freqMhz": 2412},
            {"ssid": "NeighborNet-Guest", "signal": 36, "security": "WPA2", "inUse": False, "band": "2.4 GHz", "freqMhz": 2462},
        ]
        self._mock_hotspot: dict[str, Any] = {
            "active": False,
            "profileName": HOTSPOT_PROFILE_NAME,
            "iface": "wlan0",
            "ssid": "MultiStar-Hotspot",
            "band": "bg",
            "channel": 6,
            "cidr": "10.42.0.1/24",
            "ipAddress": "10.42.0.1",
            "autoFallbackOnBoot": True,
            "hasPassword": True,
            "clientCount": 0,
        }
        self._mock_nat: dict[str, Any] = {
            "wifiToEthEnabled": False,
            "ethToWifiEnabled": False,
            "ethShareCidr": "10.42.1.1/24",
            "activeDirection": "none",
            "ipForwarding": False,
        }
        self._mock_eth_setup: dict[str, Any] = {
            "enabledOnOffline": True,
            "active": False,
            "iface": "eth0",
            "cidr": "10.42.1.1/24",
            "ipAddress": "10.42.1.1",
        }

    def _load_hotspot_meta(self) -> dict[str, Any]:
        meta: dict[str, Any] = {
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
        if self.hotspot_meta_path.is_file():
            try:
                loaded = json.loads(self.hotspot_meta_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    meta.update(loaded)
            except (OSError, json.JSONDecodeError):
                pass
        return meta

    def _probe_source_ip_internet(self, local_ipv4: str | None, gateway: str | None) -> bool:
        if not local_ipv4 or not gateway:
            return False
        for target_ip in ("1.1.1.1", "8.8.8.8"):
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.settimeout(1.0)
            try:
                sock.bind((local_ipv4, 0))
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

    def _read_ip_forwarding(self) -> bool:
        try:
            return Path("/proc/sys/net/ipv4/ip_forward").read_text(encoding="utf-8").strip() == "1"
        except OSError:
            return False

    def _invoke_helper(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not NET_HELPER_BIN.is_file():
            raise RuntimeError(
                "Network helper /usr/local/sbin/multistarconsole-net is not installed yet. "
                "Click GitHub Update or re-run install.sh."
            )
        cmd = [str(NET_HELPER_BIN)] if os.geteuid() == 0 else ["sudo", "-n", str(NET_HELPER_BIN)]
        proc = subprocess.run(
            cmd,
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            timeout=35,
            shell=False,
        )
        raw_out = (proc.stdout or "").strip()
        raw_err = (proc.stderr or "").strip()
        if proc.returncode != 0:
            detail = raw_err or raw_out or "Network helper command failed."
            try:
                parsed = json.loads(raw_err)
                if isinstance(parsed, dict) and parsed.get("detail"):
                    detail = str(parsed["detail"])
            except Exception:
                pass
            if "a password is required" in detail.lower() or "not allowed" in detail.lower():
                detail = (
                    "Passwordless sudo for /usr/local/sbin/multistarconsole-net is not configured yet. "
                    "Click GitHub Update or re-run install.sh."
                )
            raise RuntimeError(detail)
        try:
            return json.loads(raw_out) if raw_out else {"ok": True}
        except json.JSONDecodeError:
            return {"ok": True, "message": raw_out or "Network updated."}

    def _query_hotspot_client_count(self, iface: str) -> int:
        if not IFACE_RE.match(iface):
            return 0
        iw_bin = shutil.which("iw")
        if iw_bin:
            try:
                proc = subprocess.run(
                    [iw_bin, "dev", iface, "station", "dump"],
                    capture_output=True,
                    text=True,
                    timeout=4,
                    shell=False,
                )
                if proc.returncode == 0:
                    return sum(1 for line in proc.stdout.splitlines() if line.startswith("Station "))
            except Exception:
                pass
        return 0

    def get_status(self) -> dict[str, Any]:
        if self.mock_mode:
            interfaces = list(self._mock_interfaces.values())
            eth = self._mock_interfaces.get("eth0", {})
            wlan = self._mock_interfaces.get("wlan0", {})
            eth_internet = bool(
                eth.get("connected")
                and eth.get("method") != "shared"
                and eth.get("gateway")
            )
            wifi_internet = bool(
                wlan.get("connected")
                and wlan.get("mode") == "client"
                and not self._mock_hotspot.get("active")
                and wlan.get("gateway")
            )
            return {
                "hostname": socket.gethostname(),
                "nmcliAvailable": True,
                "mockMode": True,
                "wifiInterface": "wlan0",
                "interfaces": interfaces,
                "savedWifiProfiles": sorted(
                    [dict(p) for p in self._mock_profiles],
                    key=lambda p: (-int(p.get("priority", 0)), not bool(p.get("active")), str(p.get("name", "")).lower()),
                ),
                "hotspot": dict(self._mock_hotspot),
                "nat": {
                    **self._mock_nat,
                    "ethInternet": eth_internet,
                    "wifiInternet": wifi_internet,
                },
                "ethSetup": {
                    **self._mock_eth_setup,
                    "cidr": self._mock_nat["ethShareCidr"],
                    "ipAddress": self._mock_nat["ethShareCidr"].split("/")[0],
                },
            }

        nmcli = _nmcli_bin()
        if not nmcli:
            meta = self._load_hotspot_meta()
            eth_cidr = str(meta.get("ethShareCidr") or "10.42.1.1/24")
            return {
                "hostname": socket.gethostname(),
                "nmcliAvailable": False,
                "mockMode": False,
                "wifiInterface": None,
                "interfaces": [],
                "savedWifiProfiles": [],
                "hotspot": {
                    **meta,
                    "active": False,
                    "profileName": HOTSPOT_PROFILE_NAME,
                    "ipAddress": str(meta.get("cidr", "10.42.0.1/24")).split("/")[0],
                    "clientCount": 0,
                },
                "nat": {
                    "wifiToEthEnabled": bool(meta.get("natWifiToEth", False)),
                    "ethToWifiEnabled": bool(meta.get("natEthToWifi", False)),
                    "ethShareCidr": eth_cidr,
                    "activeDirection": "none",
                    "ipForwarding": self._read_ip_forwarding(),
                    "ethInternet": False,
                    "wifiInternet": False,
                },
                "ethSetup": {
                    "enabledOnOffline": bool(meta.get("ethDirectSetupOnOffline", True)),
                    "active": False,
                    "iface": "eth0",
                    "cidr": eth_cidr,
                    "ipAddress": eth_cidr.split("/")[0],
                },
            }

        # 1. Enumerate ethernet and wifi devices
        dev_proc = subprocess.run(
            [nmcli, "-t", "-f", "DEVICE,TYPE,STATE,CONNECTION", "device", "status"],
            capture_output=True,
            text=True,
            timeout=8,
            shell=False,
        )
        interfaces: list[dict[str, Any]] = []
        wifi_iface: str | None = None
        active_conns: set[str] = set()

        for line in (dev_proc.stdout or "").splitlines():
            parts = _split_nmcli_escaped(line)
            if len(parts) < 4:
                continue
            dev, dtype, dstate, conn_name = parts[0], parts[1], parts[2], parts[3]
            if dtype not in {"ethernet", "wifi"}:
                continue
            if dtype == "wifi" and wifi_iface is None:
                wifi_iface = dev
            if conn_name and conn_name != "--":
                active_conns.add(conn_name)

            # Query per-device details
            detail_proc = subprocess.run(
                [nmcli, "-t", "-f", "GENERAL.HWADDR,IP4.ADDRESS,IP4.GATEWAY,IP4.DNS", "device", "show", dev],
                capture_output=True,
                text=True,
                timeout=6,
                shell=False,
            )
            mac = ""
            cidr = ""
            gateway = ""
            dns: list[str] = []
            for dline in (detail_proc.stdout or "").splitlines():
                if ":" not in dline:
                    continue
                k, v = dline.split(":", 1)
                v = v.strip()
                if not v or v == "--":
                    continue
                if k == "GENERAL.HWADDR":
                    mac = v
                elif k.startswith("IP4.ADDRESS") and not cidr:
                    cidr = v
                elif k.startswith("IP4.GATEWAY") and not gateway:
                    gateway = v
                elif k.startswith("IP4.DNS"):
                    dns.append(v)

            method = "dhcp"
            ssid: str | None = None
            signal: int | None = None
            mode = "client"
            if conn_name and conn_name != "--":
                cproc = subprocess.run(
                    [nmcli, "-g", "ipv4.method,802-11-wireless.ssid,802-11-wireless.mode", "connection", "show", conn_name],
                    capture_output=True,
                    text=True,
                    timeout=6,
                    shell=False,
                )
                clines = (cproc.stdout or "").splitlines()
                if len(clines) >= 1:
                    m_raw = clines[0].strip().lower()
                    if m_raw == "manual":
                        method = "static"
                    elif m_raw == "shared":
                        method = "shared"
                if len(clines) >= 2 and clines[1].strip():
                    ssid = clines[1].strip()
                if len(clines) >= 3 and clines[2].strip().lower() == "ap":
                    mode = "ap"

            if dtype == "wifi" and mode == "client" and dstate == "connected":
                sproc = subprocess.run(
                    [nmcli, "-t", "-f", "IN-USE,SSID,SIGNAL", "device", "wifi", "list", "ifname", dev, "--rescan", "no"],
                    capture_output=True,
                    text=True,
                    timeout=6,
                    shell=False,
                )
                for sline in (sproc.stdout or "").splitlines():
                    sp = _split_nmcli_escaped(sline)
                    if len(sp) >= 3 and sp[0].strip() == "*":
                        if not ssid and sp[1].strip():
                            ssid = sp[1].strip()
                        try:
                            signal = int(sp[2].strip())
                        except ValueError:
                            signal = None
                        break

            interfaces.append(
                {
                    "name": dev,
                    "type": dtype,
                    "state": dstate,
                    "connected": dstate == "connected",
                    "connectionName": conn_name if conn_name and conn_name != "--" else None,
                    "method": method,
                    "ipv4": cidr.split("/")[0] if cidr else None,
                    "cidr": cidr or None,
                    "gateway": gateway or None,
                    "dns": dns,
                    "mac": mac or None,
                    "ssid": ssid,
                    "signal": signal,
                    "mode": mode,
                }
            )

        # 2. Saved Wi-Fi profiles (excluding managed Hotspot AP profile)
        saved_profiles: list[dict[str, Any]] = []
        hotspot_profile_exists = False
        c_proc = subprocess.run(
            [nmcli, "-t", "-f", "NAME,TYPE,AUTOCONNECT,AUTOCONNECT-PRIORITY,DEVICE", "connection", "show"],
            capture_output=True,
            text=True,
            timeout=8,
            shell=False,
        )
        has_prio_col = c_proc.returncode == 0
        if not has_prio_col:
            c_proc = subprocess.run(
                [nmcli, "-t", "-f", "NAME,TYPE,AUTOCONNECT,DEVICE", "connection", "show"],
                capture_output=True,
                text=True,
                timeout=8,
                shell=False,
            )
        for line in (c_proc.stdout or "").splitlines():
            parts = _split_nmcli_escaped(line)
            if has_prio_col and len(parts) >= 5:
                name, ctype, autoconn, prio_raw, cdev = parts[0], parts[1], parts[2], parts[3], parts[4]
                try:
                    priority_val = int(prio_raw)
                except ValueError:
                    priority_val = 0
            elif len(parts) >= 4:
                name, ctype, autoconn, cdev = parts[0], parts[1], parts[2], parts[3]
                priority_val = 0
            else:
                continue
            if name == HOTSPOT_PROFILE_NAME:
                hotspot_profile_exists = True
                continue
            if ctype != "802-11-wireless":
                continue
            saved_profiles.append(
                {
                    "name": name,
                    "ssid": name,
                    "autoconnect": autoconn.lower() == "yes",
                    "priority": priority_val,
                    "active": name in active_conns,
                    "iface": cdev if cdev and cdev != "--" else (wifi_iface or "wlan0"),
                }
            )
        saved_profiles.sort(key=lambda p: (-int(p["priority"]), not bool(p["active"]), str(p["name"]).lower()))

        # 3. Hotspot AP status
        meta = self._load_hotspot_meta()
        hotspot_active = HOTSPOT_PROFILE_NAME in active_conns
        hs_iface = str(meta.get("iface") or wifi_iface or "wlan0")
        hs_cidr = str(meta.get("cidr") or "10.42.0.1/24")
        if hotspot_profile_exists:
            hs_proc = subprocess.run(
                [
                    nmcli,
                    "-g",
                    "802-11-wireless.ssid,802-11-wireless.band,802-11-wireless.channel,ipv4.addresses",
                    "connection",
                    "show",
                    HOTSPOT_PROFILE_NAME,
                ],
                capture_output=True,
                text=True,
                timeout=6,
                shell=False,
            )
            hlines = (hs_proc.stdout or "").splitlines()
            if len(hlines) >= 1 and hlines[0].strip():
                meta["ssid"] = hlines[0].strip()
            if len(hlines) >= 2 and hlines[1].strip() in {"bg", "a"}:
                meta["band"] = hlines[1].strip()
            if len(hlines) >= 3 and hlines[2].strip().isdigit():
                meta["channel"] = int(hlines[2].strip())
            if len(hlines) >= 4 and "/" in hlines[3].strip():
                hs_cidr = hlines[3].strip()
                meta["cidr"] = hs_cidr
            meta["hasPassword"] = True

        hotspot = {
            "active": hotspot_active,
            "profileName": HOTSPOT_PROFILE_NAME,
            "iface": hs_iface,
            "ssid": str(meta.get("ssid") or "MultiStar-Hotspot"),
            "band": str(meta.get("band") or "bg"),
            "channel": int(meta.get("channel") or 6),
            "cidr": hs_cidr,
            "ipAddress": hs_cidr.split("/")[0],
            "autoFallbackOnBoot": bool(meta.get("autoFallbackOnBoot", True)),
            "hasPassword": bool(meta.get("hasPassword", False)),
            "clientCount": self._query_hotspot_client_count(hs_iface) if hotspot_active else 0,
        }

        ip_forward = self._read_ip_forwarding()
        eth_item = next((i for i in interfaces if i["type"] == "ethernet"), None)
        wifi_item = next((i for i in interfaces if i["type"] == "wifi"), None)
        eth_setup_active = ETH_SETUP_PROFILE_NAME in active_conns
        eth_shared = ETH_NAT_PROFILE_NAME in active_conns or (
            bool(eth_item and eth_item["method"] == "shared") and not eth_setup_active
        )

        eth_internet = bool(
            eth_item
            and eth_item["connected"]
            and not eth_shared
            and not eth_setup_active
            and self._probe_source_ip_internet(eth_item["ipv4"], eth_item["gateway"])
        )
        wifi_internet = bool(
            wifi_item
            and wifi_item["connected"]
            and wifi_item["mode"] == "client"
            and not hotspot_active
            and self._probe_source_ip_internet(wifi_item["ipv4"], wifi_item["gateway"])
        )

        active_nat = "none"
        if ip_forward and eth_shared and wifi_internet:
            active_nat = "wifi_to_eth"
        elif ip_forward and hotspot_active and eth_internet:
            active_nat = "eth_to_wifi"

        eth_cidr = str(meta.get("ethShareCidr") or "10.42.1.1/24")
        nat = {
            "wifiToEthEnabled": bool(meta.get("natWifiToEth", False)),
            "ethToWifiEnabled": bool(meta.get("natEthToWifi", False)),
            "ethShareCidr": eth_cidr,
            "activeDirection": active_nat,
            "ipForwarding": ip_forward,
            "ethInternet": eth_internet,
            "wifiInternet": wifi_internet,
        }
        eth_setup = {
            "enabledOnOffline": bool(meta.get("ethDirectSetupOnOffline", True)),
            "active": eth_setup_active,
            "iface": eth_item["name"] if eth_item else "eth0",
            "cidr": eth_cidr,
            "ipAddress": eth_cidr.split("/")[0],
        }

        return {
            "hostname": socket.gethostname(),
            "nmcliAvailable": True,
            "mockMode": False,
            "wifiInterface": wifi_iface,
            "interfaces": interfaces,
            "savedWifiProfiles": saved_profiles,
            "hotspot": hotspot,
            "nat": nat,
            "ethSetup": eth_setup,
        }

    def scan_wifi(self) -> list[dict[str, Any]]:
        if self.mock_mode:
            active_ssid = self._mock_interfaces["wlan0"].get("ssid") if not self._mock_hotspot["active"] else None
            return [
                {**item, "inUse": bool(active_ssid and item["ssid"] == active_ssid)}
                for item in self._mock_scan
            ]

        nmcli = _nmcli_bin()
        if not nmcli:
            return []
        proc = subprocess.run(
            [nmcli, "-t", "-f", "IN-USE,SSID,SIGNAL,SECURITY,FREQ", "device", "wifi", "list", "--rescan", "yes"],
            capture_output=True,
            text=True,
            timeout=20,
            shell=False,
        )
        by_ssid: dict[str, dict[str, Any]] = {}
        for line in (proc.stdout or "").splitlines():
            parts = _split_nmcli_escaped(line)
            if len(parts) < 5:
                continue
            in_use = parts[0].strip() == "*"
            ssid = parts[1].strip()
            if not ssid:
                continue
            try:
                signal = int(parts[2].strip())
            except ValueError:
                signal = 0
            sec = parts[3].strip() or "Open"
            freq_match = re.search(r"(\d+)", parts[4])
            freq_mhz = int(freq_match.group(1)) if freq_match else 2412
            band = "5 GHz" if freq_mhz >= 4900 else "2.4 GHz"

            prev = by_ssid.get(ssid)
            if prev is None or in_use or signal > prev["signal"]:
                by_ssid[ssid] = {
                    "ssid": ssid,
                    "signal": signal,
                    "security": sec,
                    "inUse": in_use or (prev["inUse"] if prev else False),
                    "band": band,
                    "freqMhz": freq_mhz,
                }
        return sorted(by_ssid.values(), key=lambda x: (not x["inUse"], -x["signal"], x["ssid"].lower()))

    def wifi_connect(self, ssid: str, password: str = "", iface: str | None = None) -> dict[str, Any]:
        clean_ssid = str(ssid or "").strip()
        if not clean_ssid or len(clean_ssid) > 32:
            raise ValueError("SSID must be 1–32 characters.")
        if password and (len(password) < 8 or len(password) > 63):
            raise ValueError("Wi-Fi passphrase must be 8–63 characters (or leave blank for an open network).")

        if self.mock_mode:
            self._mock_hotspot["active"] = False
            self._mock_hotspot["clientCount"] = 0
            wlan = self._mock_interfaces["wlan0"]
            wlan.update(
                {
                    "state": "connected",
                    "connected": True,
                    "connectionName": clean_ssid,
                    "method": "dhcp",
                    "ipv4": "192.168.1.84",
                    "cidr": "192.168.1.84/24",
                    "gateway": "192.168.1.1",
                    "ssid": clean_ssid,
                    "signal": 84,
                    "mode": "client",
                }
            )
            found = False
            for p in self._mock_profiles:
                p["active"] = p["name"] == clean_ssid
                if p["name"] == clean_ssid:
                    found = True
            if not found:
                self._mock_profiles.append(
                    {
                        "name": clean_ssid,
                        "ssid": clean_ssid,
                        "autoconnect": True,
                        "priority": 0,
                        "active": True,
                        "iface": "wlan0",
                    }
                )
            return {"ok": True, "message": f"Connected wlan0 to '{clean_ssid}' (Mock Mode)."}

        return self._invoke_helper({"action": "wifi_connect", "ssid": clean_ssid, "password": password, "iface": iface or ""})

    def wifi_activate(self, name: str) -> dict[str, Any]:
        clean = str(name or "").strip()
        if not clean:
            raise ValueError("Profile name is required.")
        if self.mock_mode:
            if not any(p["name"] == clean for p in self._mock_profiles):
                raise ValueError(f"Profile '{clean}' not found.")
            return self.wifi_connect(clean)
        return self._invoke_helper({"action": "wifi_activate", "name": clean})

    def wifi_forget(self, name: str) -> dict[str, Any]:
        clean = str(name or "").strip()
        if not clean:
            raise ValueError("Profile name is required.")
        if self.mock_mode:
            self._mock_profiles = [p for p in self._mock_profiles if p["name"] != clean]
            wlan = self._mock_interfaces["wlan0"]
            if wlan.get("connectionName") == clean:
                wlan.update({"state": "disconnected", "connected": False, "connectionName": None, "ipv4": None, "cidr": None, "ssid": None, "signal": None})
            return {"ok": True, "message": f"Removed saved Wi-Fi profile '{clean}' (Mock Mode)."}
        return self._invoke_helper({"action": "wifi_forget", "name": clean})

    def wifi_set_priority(
        self,
        *,
        order: list[str] | None = None,
        name: str | None = None,
        priority: Any = None,
    ) -> dict[str, Any]:
        if order is not None:
            if not isinstance(order, list) or not order or len(order) > 64:
                raise ValueError("Provide a non-empty list of saved Wi-Fi profiles (max 64).")
            clean_order: list[str] = []
            seen: set[str] = set()
            for item in order:
                clean_name = str(item or "").strip()
                if not clean_name:
                    raise ValueError("Wi-Fi profile name cannot be empty.")
                if clean_name in seen:
                    raise ValueError(f"Duplicate Wi-Fi profile '{clean_name}' in priority list.")
                seen.add(clean_name)
                clean_order.append(clean_name)

            if self.mock_mode:
                by_name = {p["name"]: p for p in self._mock_profiles}
                missing = [n for n in clean_order if n not in by_name]
                if missing:
                    raise ValueError(f"Saved Wi-Fi profile '{missing[0]}' not found.")
                total = len(clean_order)
                for idx, prof_name in enumerate(clean_order):
                    by_name[prof_name]["priority"] = min(999, (total - idx) * 10)
                return {
                    "ok": True,
                    "message": f"Updated Wi-Fi connection priority order ({clean_order[0]} is #1) (Mock Mode).",
                }
            return self._invoke_helper({"action": "wifi_priority", "order": clean_order})

        clean = str(name or "").strip()
        if not clean:
            raise ValueError("Profile name is required.")
        if isinstance(priority, bool):
            raise ValueError("Wi-Fi priority must be an integer between -999 and 999.")
        try:
            prio_int = int(priority)
        except (TypeError, ValueError) as exc:
            raise ValueError("Wi-Fi priority must be an integer between -999 and 999.") from exc
        if prio_int < -999 or prio_int > 999:
            raise ValueError("Wi-Fi priority must be between -999 and 999.")

        if self.mock_mode:
            target = next((p for p in self._mock_profiles if p["name"] == clean), None)
            if target is None:
                raise ValueError(f"Saved Wi-Fi profile '{clean}' not found.")
            target["priority"] = prio_int
            return {"ok": True, "message": f"Set Wi-Fi priority for '{clean}' to {prio_int} (Mock Mode)."}
        return self._invoke_helper({"action": "wifi_priority", "name": clean, "priority": prio_int})

    def configure_interface_ipv4(
        self,
        iface: str,
        method: str,
        cidr: str = "",
        gateway: str = "",
        dns: list[str] | str | None = None,
    ) -> dict[str, Any]:
        clean_iface = str(iface or "").strip()
        clean_method = str(method or "dhcp").strip().lower()
        if not IFACE_RE.match(clean_iface):
            raise ValueError("Invalid interface name.")
        if clean_method not in {"dhcp", "static"}:
            raise ValueError("Method must be 'dhcp' or 'static'.")

        dns_list: list[str] = []
        if isinstance(dns, str):
            dns_list = [x.strip() for x in re.split(r"[\s,]+", dns) if x.strip()]
        elif isinstance(dns, list):
            dns_list = [str(x).strip() for x in dns if str(x).strip()]

        if clean_method == "static":
            try:
                parsed = ipaddress.IPv4Interface(cidr.strip())
                cidr = str(parsed)
            except ValueError as exc:
                raise ValueError("Invalid static IPv4/CIDR (example: 192.168.1.50/24).") from exc
            if gateway.strip():
                try:
                    gateway = str(ipaddress.IPv4Address(gateway.strip()))
                except ValueError as exc:
                    raise ValueError("Invalid gateway IPv4 address.") from exc
            for d in dns_list:
                try:
                    ipaddress.IPv4Address(d)
                except ValueError as exc:
                    raise ValueError(f"Invalid DNS IPv4 address '{d}'.") from exc

        if self.mock_mode:
            target = self._mock_interfaces.get(clean_iface)
            if not target:
                raise ValueError(f"Interface '{clean_iface}' not found.")
            if clean_method == "dhcp":
                default_ip = "192.168.1.48" if clean_iface == "eth0" else "192.168.1.84"
                target.update(
                    {
                        "method": "dhcp",
                        "ipv4": default_ip,
                        "cidr": f"{default_ip}/24",
                        "gateway": "192.168.1.1",
                        "dns": ["1.1.1.1", "8.8.8.8"],
                    }
                )
                return {"ok": True, "message": f"Switched {clean_iface} to DHCP (Mock Mode)."}
            target.update(
                {
                    "method": "static",
                    "ipv4": cidr.split("/")[0],
                    "cidr": cidr,
                    "gateway": gateway or None,
                    "dns": dns_list,
                }
            )
            return {"ok": True, "message": f"Applied static IPv4 {cidr} to {clean_iface} (Mock Mode)."}

        return self._invoke_helper(
            {
                "action": "interface_ipv4",
                "iface": clean_iface,
                "method": clean_method,
                "cidr": cidr,
                "gateway": gateway,
                "dns": dns_list,
            }
        )

    def hotspot_action(self, action: str, payload: dict[str, Any]) -> dict[str, Any]:
        act = action.strip().lower()
        if act not in {"start", "stop", "config"}:
            raise ValueError("Hotspot action must be 'start', 'stop', or 'config'.")

        if self.mock_mode:
            if act == "stop":
                self._mock_hotspot["active"] = False
                self._mock_hotspot["clientCount"] = 0
                self._mock_interfaces["wlan0"].update(
                    {
                        "state": "connected",
                        "connected": True,
                        "connectionName": "Shack-5G",
                        "method": "dhcp",
                        "ipv4": "192.168.1.84",
                        "cidr": "192.168.1.84/24",
                        "gateway": "192.168.1.1",
                        "ssid": "Shack-5G",
                        "signal": 82,
                        "mode": "client",
                    }
                )
                return {"ok": True, "message": "Wi-Fi Hotspot stopped; wlan0 returned to client mode (Mock Mode)."}

            ssid = str(payload.get("ssid") or self._mock_hotspot["ssid"]).strip()
            if not ssid or len(ssid) > 32:
                raise ValueError("Hotspot SSID must be 1–32 characters.")
            psk = str(payload.get("password") or "")
            if psk and (len(psk) < 8 or len(psk) > 63):
                raise ValueError("Hotspot WPA2 passphrase must be 8–63 characters.")
            band = str(payload.get("band") or self._mock_hotspot["band"]).strip().lower()
            if band not in {"bg", "a"}:
                raise ValueError("Band must be 'bg' or 'a'.")
            channel = int(payload.get("channel") if payload.get("channel") is not None else self._mock_hotspot["channel"])
            cidr = str(payload.get("cidr") or self._mock_hotspot["cidr"]).strip()
            try:
                parsed = ipaddress.IPv4Interface(cidr)
                cidr = str(parsed)
            except ValueError as exc:
                raise ValueError("Invalid Hotspot IPv4/CIDR (example: 10.42.0.1/24).") from exc

            self._mock_hotspot.update(
                {
                    "ssid": ssid,
                    "band": band,
                    "channel": channel,
                    "cidr": cidr,
                    "ipAddress": cidr.split("/")[0],
                    "autoFallbackOnBoot": bool(
                        payload.get("autoFallbackOnBoot")
                        if payload.get("autoFallbackOnBoot") is not None
                        else self._mock_hotspot["autoFallbackOnBoot"]
                    ),
                    "hasPassword": bool(psk or self._mock_hotspot["hasPassword"]),
                }
            )
            if act == "start":
                self._mock_hotspot["active"] = True
                self._mock_hotspot["clientCount"] = 1
                self._mock_interfaces["wlan0"].update(
                    {
                        "state": "connected",
                        "connected": True,
                        "connectionName": HOTSPOT_PROFILE_NAME,
                        "method": "shared",
                        "ipv4": cidr.split("/")[0],
                        "cidr": cidr,
                        "gateway": None,
                        "ssid": ssid,
                        "signal": None,
                        "mode": "ap",
                    }
                )
                for p in self._mock_profiles:
                    p["active"] = False
                return {
                    "ok": True,
                    "message": f"Wi-Fi Hotspot '{ssid}' started on wlan0 (http://{cidr.split('/')[0]}:8000) [Mock Mode].",
                }
            return {"ok": True, "message": f"Saved Wi-Fi Hotspot settings for '{ssid}' (Mock Mode)."}

        helper_action = f"hotspot_{act}"
        return self._invoke_helper({"action": helper_action, **payload})

    def configure_nat(self, payload: dict[str, Any]) -> dict[str, Any]:
        eth_cidr_raw = str(payload.get("ethShareCidr") or "").strip()
        if eth_cidr_raw:
            try:
                parsed = ipaddress.IPv4Interface(eth_cidr_raw)
                if parsed.network.prefixlen < 8 or parsed.network.prefixlen > 30:
                    raise ValueError("Ethernet NAT prefix length must be between /8 and /30.")
                if parsed.ip == parsed.network.network_address or parsed.ip == parsed.network.broadcast_address:
                    raise ValueError("Ethernet NAT host address cannot be the network or broadcast address.")
                eth_cidr = str(parsed)
            except ValueError as exc:
                raise ValueError(f"Invalid Ethernet NAT CIDR '{eth_cidr_raw}' (expected e.g. 10.42.1.1/24).") from exc
        else:
            eth_cidr = str(
                self._mock_nat["ethShareCidr"]
                if self.mock_mode
                else self._load_hotspot_meta().get("ethShareCidr", "10.42.1.1/24")
            )

        hs_cidr = str(
            self._mock_hotspot["cidr"]
            if self.mock_mode
            else self._load_hotspot_meta().get("cidr", "10.42.0.1/24")
        )
        if ipaddress.IPv4Interface(hs_cidr).network.overlaps(ipaddress.IPv4Interface(eth_cidr).network):
            raise ValueError(
                f"Ethernet NAT subnet ({eth_cidr}) overlaps with Wi-Fi Hotspot subnet ({hs_cidr})."
            )

        if self.mock_mode:
            prev_w2e = bool(self._mock_nat["wifiToEthEnabled"])
            prev_e2w = bool(self._mock_nat["ethToWifiEnabled"])
            w2e = (
                bool(payload["wifiToEthEnabled"])
                if "wifiToEthEnabled" in payload and payload["wifiToEthEnabled"] is not None
                else prev_w2e
            )
            e2w = (
                bool(payload["ethToWifiEnabled"])
                if "ethToWifiEnabled" in payload and payload["ethToWifiEnabled"] is not None
                else prev_e2w
            )
            if "autoFallbackOnBoot" in payload and payload["autoFallbackOnBoot"] is not None:
                self._mock_hotspot["autoFallbackOnBoot"] = bool(payload["autoFallbackOnBoot"])

            self._mock_nat["wifiToEthEnabled"] = w2e
            self._mock_nat["ethToWifiEnabled"] = e2w
            self._mock_nat["ethShareCidr"] = eth_cidr

            eth = self._mock_interfaces["eth0"]
            wlan = self._mock_interfaces["wlan0"]
            eth_inet = bool(eth["connected"] and eth["method"] != "shared" and eth["gateway"])
            wifi_inet = bool(wlan["connected"] and wlan["mode"] == "client" and not self._mock_hotspot["active"] and wlan["gateway"])

            preferred = None
            if w2e and not prev_w2e:
                preferred = "wifi_to_eth"
            elif e2w and not prev_e2w:
                preferred = "eth_to_wifi"

            target_dir = "none"
            if preferred == "wifi_to_eth" and w2e and (wifi_inet or self._mock_hotspot["active"]):
                target_dir = "wifi_to_eth"
            elif preferred == "eth_to_wifi" and e2w and (eth_inet or eth["method"] == "shared"):
                target_dir = "eth_to_wifi"
            elif e2w and eth_inet:
                target_dir = "eth_to_wifi"
            elif w2e and wifi_inet:
                target_dir = "wifi_to_eth"

            if target_dir == "wifi_to_eth":
                # Ensure wlan0 is in client mode and eth0 shares NAT subnet
                self._mock_hotspot["active"] = False
                self._mock_hotspot["clientCount"] = 0
                wlan.update(
                    {
                        "state": "connected",
                        "connected": True,
                        "connectionName": "Shack-5G",
                        "method": "dhcp",
                        "ipv4": "192.168.1.84",
                        "cidr": "192.168.1.84/24",
                        "gateway": "192.168.1.1",
                        "ssid": "Shack-5G",
                        "signal": 82,
                        "mode": "client",
                    }
                )
                eth.update(
                    {
                        "state": "connected",
                        "connected": True,
                        "connectionName": ETH_NAT_PROFILE_NAME,
                        "method": "shared",
                        "ipv4": eth_cidr.split("/")[0],
                        "cidr": eth_cidr,
                        "gateway": None,
                    }
                )
                self._mock_nat["activeDirection"] = "wifi_to_eth"
                self._mock_nat["ipForwarding"] = True
                return {
                    "ok": True,
                    "message": f"NAT active: sharing Wi-Fi (wlan0) internet to Ethernet (eth0, {eth_cidr}) [Mock Mode].",
                }

            if target_dir == "eth_to_wifi":
                # Ensure eth0 is WAN client and wlan0 runs Hotspot AP
                eth.update(
                    {
                        "state": "connected",
                        "connected": True,
                        "connectionName": "Wired connection 1",
                        "method": "dhcp",
                        "ipv4": "192.168.1.48",
                        "cidr": "192.168.1.48/24",
                        "gateway": "192.168.1.1",
                    }
                )
                self._mock_hotspot["active"] = True
                self._mock_hotspot["clientCount"] = 1
                wlan.update(
                    {
                        "state": "connected",
                        "connected": True,
                        "connectionName": HOTSPOT_PROFILE_NAME,
                        "method": "shared",
                        "ipv4": self._mock_hotspot["ipAddress"],
                        "cidr": self._mock_hotspot["cidr"],
                        "gateway": None,
                        "ssid": self._mock_hotspot["ssid"],
                        "signal": None,
                        "mode": "ap",
                    }
                )
                self._mock_nat["activeDirection"] = "eth_to_wifi"
                self._mock_nat["ipForwarding"] = True
                return {
                    "ok": True,
                    "message": f"NAT active: sharing Ethernet (eth0) internet over Wi-Fi Hotspot '{self._mock_hotspot['ssid']}' [Mock Mode].",
                }

            # Tear down NAT sharing cleanly
            if eth["connectionName"] == ETH_NAT_PROFILE_NAME:
                eth.update(
                    {
                        "connectionName": "Wired connection 1",
                        "method": "dhcp",
                        "ipv4": "192.168.1.48",
                        "cidr": "192.168.1.48/24",
                        "gateway": "192.168.1.1",
                    }
                )
            self._mock_nat["activeDirection"] = "none"
            self._mock_nat["ipForwarding"] = False
            return {"ok": True, "message": "NAT internet sharing updated (Mock Mode)."}

        return self._invoke_helper(
            {
                "action": "nat_config",
                "wifiToEthEnabled": payload.get("wifiToEthEnabled"),
                "ethToWifiEnabled": payload.get("ethToWifiEnabled"),
                "ethShareCidr": eth_cidr,
                "autoFallbackOnBoot": payload.get("autoFallbackOnBoot"),
                "ethDirectSetupOnOffline": payload.get("ethDirectSetupOnOffline"),
            }
        )

    def eth_setup_action(self, mode: str, payload: dict[str, Any]) -> dict[str, Any]:
        sub = str(mode or "start").strip().lower()
        if sub not in {"start", "stop", "config"}:
            raise ValueError("eth-setup mode must be 'start', 'stop', or 'config'.")

        cidr_raw = str(payload.get("cidr") or "").strip()
        if cidr_raw:
            try:
                parsed = ipaddress.IPv4Interface(cidr_raw)
                if parsed.network.prefixlen < 8 or parsed.network.prefixlen > 30:
                    raise ValueError("Direct eth0 setup prefix length must be between /8 and /30.")
                if parsed.ip == parsed.network.network_address or parsed.ip == parsed.network.broadcast_address:
                    raise ValueError("Direct eth0 setup host address cannot be network or broadcast.")
                cidr = str(parsed)
            except ValueError as exc:
                raise ValueError(f"Invalid direct eth0 CIDR '{cidr_raw}' (expected e.g. 10.42.1.1/24).") from exc
        else:
            cidr = str(
                self._mock_nat["ethShareCidr"]
                if self.mock_mode
                else self._load_hotspot_meta().get("ethShareCidr", "10.42.1.1/24")
            )

        hs_cidr = str(
            self._mock_hotspot["cidr"]
            if self.mock_mode
            else self._load_hotspot_meta().get("cidr", "10.42.0.1/24")
        )
        if ipaddress.IPv4Interface(hs_cidr).network.overlaps(ipaddress.IPv4Interface(cidr).network):
            raise ValueError(f"Direct eth0 setup subnet ({cidr}) overlaps with Wi-Fi Hotspot subnet ({hs_cidr}).")

        if self.mock_mode:
            if "enabled" in payload and payload["enabled"] is not None:
                self._mock_eth_setup["enabledOnOffline"] = bool(payload["enabled"])
            self._mock_nat["ethShareCidr"] = cidr
            self._mock_eth_setup["cidr"] = cidr
            self._mock_eth_setup["ipAddress"] = cidr.split("/")[0]
            eth = self._mock_interfaces["eth0"]

            if sub == "stop":
                self._mock_eth_setup["active"] = False
                if eth.get("connectionName") == ETH_SETUP_PROFILE_NAME:
                    eth.update(
                        {
                            "connectionName": "Wired connection 1",
                            "method": "dhcp",
                            "ipv4": "192.168.1.48",
                            "cidr": "192.168.1.48/24",
                            "gateway": "192.168.1.1",
                        }
                    )
                return {"ok": True, "message": "Stopped direct eth0 setup mode; restored eth0 to DHCP (Mock Mode)."}

            if sub == "start":
                self._mock_eth_setup["active"] = True
                self._mock_eth_setup["enabledOnOffline"] = True
                self._mock_nat["activeDirection"] = "none"
                self._mock_nat["ipForwarding"] = False
                eth.update(
                    {
                        "state": "connected",
                        "connected": True,
                        "connectionName": ETH_SETUP_PROFILE_NAME,
                        "method": "shared",
                        "ipv4": cidr.split("/")[0],
                        "cidr": cidr,
                        "gateway": None,
                    }
                )
                return {
                    "ok": True,
                    "message": f"Direct eth0 setup mode active (http://{cidr.split('/')[0]}:8000). Plug in via eth0 to configure Wi-Fi client (Mock Mode).",
                }

            return {
                "ok": True,
                "message": (
                    f"Direct eth0 offline setup enabled ({cidr}) [Mock Mode]."
                    if self._mock_eth_setup["enabledOnOffline"]
                    else "Direct eth0 offline setup fallback disabled (Mock Mode)."
                ),
            }

        return self._invoke_helper(
            {
                "action": "eth_setup",
                "mode": sub,
                "enabled": payload.get("enabled"),
                "cidr": cidr,
            }
        )

    def enter_wifi_client_mode(self, iface: str | None = None) -> dict[str, Any]:
        if self.mock_mode:
            self._mock_hotspot["active"] = False
            self._mock_hotspot["clientCount"] = 0
            if self._mock_nat["activeDirection"] == "eth_to_wifi":
                self._mock_nat["activeDirection"] = "none"
                self._mock_nat["ipForwarding"] = False
            wlan = self._mock_interfaces["wlan0"]
            if wlan.get("mode") == "ap":
                wlan.update(
                    {
                        "state": "disconnected",
                        "connected": False,
                        "connectionName": None,
                        "method": "dhcp",
                        "ipv4": None,
                        "cidr": None,
                        "gateway": None,
                        "ssid": None,
                        "signal": None,
                        "mode": "client",
                    }
                )
            return {
                "ok": True,
                "message": "Switched wlan0 to Wi-Fi Client mode and scanned nearby networks (Mock Mode).",
                "networks": self.scan_wifi(),
            }

        res = self._invoke_helper({"action": "wifi_client_mode", "iface": iface or ""})
        networks = self.scan_wifi()
        return {
            "ok": True,
            "message": res.get("message", "Switched Wi-Fi to client mode."),
            "networks": networks,
        }
