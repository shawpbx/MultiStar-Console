"""Zero-dependency Python UDP Multicast LAN Discovery Beacon & Conflict Engine
for MultiStar-Console (runs natively inside FastAPI multistarconsole-web.service).

Wire-compatible with beacon/beaconDaemon.ts:
  - UDP4 Multicast group 239.255.42.99, port 49888 (SO_REUSEADDR)
  - Optional subnet broadcast 255.255.255.255 via BEACON_USE_BROADCAST=true
  - Scrapes /etc/asterisk/rpt.conf, /etc/asterisk/iax.conf, /etc/mmdvmhost/MMDVM.ini,
    /etc/MMDVM.ini, /opt/Analog_Bridge/Analog_Bridge.ini, and node-beacon.json overrides
  - Broadcasts heartbeat every 10s; marks peers delayed >20s, stale >30s, expired >60s
  - Detects host port collisions, LAN NAT gateway port overlaps, RF ±25 kHz proximity /
    co-channel Tone/CC clashes, and duplicate ASL/DMR IDs without distinct SSIDs
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import socket
import struct
import threading
import time
import urllib.parse
import uuid
from pathlib import Path
from typing import Any, Optional

MULTICAST_GROUP = os.getenv("BEACON_MULTICAST_GROUP", "239.255.42.99").strip() or "239.255.42.99"
MULTICAST_PORT = int(os.getenv("BEACON_PORT", "49888") or "49888")
HEARTBEAT_INTERVAL_SEC = 10.0
DELAYED_AFTER_MS = 20_000
STALE_AFTER_MS = 30_000
EXPIRE_AFTER_MS = 60_000
MAX_UDP_PACKET_BYTES = 16_384
MAX_PEERS = 128
MAX_SIMULATED_PEERS = 20

RF_PROXIMITY_MHZ = 0.025
RF_EXACT_EPSILON_MHZ = 0.0005

LAN_GATEWAY_PORTS: dict[int, str] = {
    4569: "IAX2 (AllStarLink)",
    4570: "IAX2 Alt",
    62030: "DMR Master / BrandMeister",
    62031: "DMR Network / TGIF",
    62032: "DMR Gateway Local",
    42000: "YSF Reflector UDP",
    42001: "FCS Reflector UDP",
    41000: "P25 Reflector UDP",
    41400: "NXDN Reflector UDP",
    20001: "D-Star / ircDDB Gateway",
    30001: "DExtra / XRF Reflector",
    30051: "DCS Reflector",
}

IPV4_RE = re.compile(r"^(\d{1,3}\.){3}\d{1,3}$")


def sanitize_web_ui_url(raw: Optional[str], fallback: str) -> str:
    if not raw or not isinstance(raw, str):
        return fallback
    trimmed = raw.strip()[:240]
    if not trimmed:
        return fallback
    try:
        parsed = urllib.parse.urlparse(trimmed)
        if parsed.scheme in {"http", "https"} and parsed.netloc:
            return trimmed.rstrip("/")
    except ValueError:
        pass
    return fallback


def detect_primary_lan_ip() -> str:
    env_ip = os.getenv("BEACON_ADVERTISE_IP", "").strip()
    if env_ip and IPV4_RE.match(env_ip):
        return env_ip
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except OSError:
        pass
    try:
        ip = socket.gethostbyname(socket.gethostname())
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    return "127.0.0.1"


def _read_text_if_exists(path: Path) -> Optional[str]:
    try:
        if path.is_file():
            return path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None
    return None


def parse_ini_sections(raw: str) -> dict[str, dict[str, str]]:
    sections: dict[str, dict[str, str]] = {}
    current = "General"
    for raw_line in raw.splitlines():
        trimmed = raw_line.strip()
        if not trimmed or trimmed.startswith("#") or trimmed.startswith(";"):
            continue
        if trimmed.startswith("[") and "]" in trimmed:
            current = trimmed[1 : trimmed.index("]")].strip()
            sections.setdefault(current, {})
            continue
        if "=" not in trimmed:
            continue
        key, val = trimmed.split("=", 1)
        val = re.sub(r"\s+[;#].*$", "", val).strip()
        sections.setdefault(current, {})[key.strip()] = val
    return sections


def _parse_port(val: Optional[str]) -> Optional[int]:
    if not val:
        return None
    try:
        n = int(val.strip())
        return n if 1 <= n <= 65535 else None
    except ValueError:
        return None


def _parse_freq_mhz(val: Optional[str]) -> Optional[float]:
    if not val:
        return None
    try:
        num = float(val.strip())
    except ValueError:
        return None
    if num <= 0:
        return None
    mhz = num / 1_000_000.0 if num > 10_000 else num
    if mhz < 1.0 or mhz > 10_000.0:
        return None
    return round(mhz, 6)


def parse_asterisk_configs(rpt_raw: Optional[str], iax_raw: Optional[str]) -> dict[str, Any]:
    asl_nodes: list[str] = []
    ports: dict[str, int] = {}
    active_modes: list[str] = []
    callsign: Optional[str] = None

    if rpt_raw:
        sections = parse_ini_sections(rpt_raw)
        for sec_name, kv in sections.items():
            m = re.match(r"^(\d{4,7})", sec_name)
            if not m:
                continue
            node_num = m.group(1)
            if node_num not in asl_nodes:
                asl_nodes.append(node_num)
            rx_chan = kv.get("rxchannel", "")
            usrp_m = re.search(r"USRP/[^:\s]+:(\d{2,5}):(\d{2,5})", rx_chan, re.IGNORECASE)
            if usrp_m:
                tx_p = _parse_port(usrp_m.group(1))
                rx_p = _parse_port(usrp_m.group(2))
                if tx_p:
                    ports["USRP TX"] = tx_p
                if rx_p:
                    ports["USRP RX"] = rx_p
                if "USRP" not in active_modes:
                    active_modes.append("USRP")
            elif re.search(r"SimpleUSB|Radio/usb", rx_chan, re.IGNORECASE):
                if "FM" not in active_modes:
                    active_modes.append("FM")
            id_rec = kv.get("idrecording", "")
            cm = re.search(r"\|i([A-Z0-9]{3,8})", id_rec, re.IGNORECASE)
            if cm and not callsign:
                callsign = cm.group(1).upper()
        if asl_nodes and "ASL3" not in active_modes:
            active_modes.insert(0, "ASL3")

    if iax_raw:
        sections = parse_ini_sections(iax_raw)
        general = sections.get("general") or sections.get("General") or {}
        bind_port = _parse_port(general.get("bindport")) or (4569 if asl_nodes else None)
        if bind_port:
            ports["IAX2"] = bind_port
    elif asl_nodes:
        ports["IAX2"] = 4569

    return {"aslNodes": asl_nodes, "ports": ports, "callsign": callsign, "activeModes": active_modes}


def parse_mmdvm_ini(raw: str) -> dict[str, Any]:
    sections = parse_ini_sections(raw)
    general = sections.get("General", {})
    info = sections.get("Info", {})
    dmr = sections.get("DMR", {})
    dmr_net = sections.get("DMR Network", {})
    ysf = sections.get("System Fusion", {})
    ysf_net = sections.get("System Fusion Network", {})
    p25 = sections.get("P25", {})
    p25_net = sections.get("P25 Network", {})
    nxdn = sections.get("NXDN", {})
    nxdn_net = sections.get("NXDN Network", {})
    dstar = sections.get("D-Star", {})
    dstar_net = sections.get("D-Star Network", {})

    callsign = (general.get("Callsign") or "").strip().upper() or None
    dmr_id = (general.get("Id") or dmr.get("Id") or "").strip() or None
    rx_mhz = _parse_freq_mhz(info.get("RXFrequency"))
    tx_mhz = _parse_freq_mhz(info.get("TXFrequency"))
    cc = (dmr.get("ColorCode") or "").strip()

    active_modes: list[str] = []
    ports: dict[str, int] = {}

    if dmr.get("Enable") == "1":
        active_modes.append("DMR")
        if dmr_net.get("Enable") == "1":
            rp = _parse_port(dmr_net.get("RemotePort"))
            lp = _parse_port(dmr_net.get("LocalPort"))
            if rp:
                ports["DMR Remote"] = rp
            if lp:
                ports["DMR Local"] = lp
    if ysf.get("Enable") == "1":
        active_modes.append("YSF")
        if ysf_net.get("Enable") == "1":
            gp = _parse_port(ysf_net.get("GatewayPort"))
            lp = _parse_port(ysf_net.get("LocalPort"))
            if gp:
                ports["YSF Gateway"] = gp
            if lp:
                ports["YSF Local"] = lp
    if p25.get("Enable") == "1":
        active_modes.append("P25")
        if p25_net.get("Enable") == "1":
            gp = _parse_port(p25_net.get("GatewayPort"))
            lp = _parse_port(p25_net.get("LocalPort"))
            if gp:
                ports["P25 Gateway"] = gp
            if lp:
                ports["P25 Local"] = lp
    if nxdn.get("Enable") == "1":
        active_modes.append("NXDN")
        if nxdn_net.get("Enable") == "1":
            gp = _parse_port(nxdn_net.get("GatewayPort"))
            lp = _parse_port(nxdn_net.get("LocalPort"))
            if gp:
                ports["NXDN Gateway"] = gp
            if lp:
                ports["NXDN Local"] = lp
    if dstar.get("Enable") == "1":
        active_modes.append("D-Star")
        if dstar_net.get("Enable") == "1":
            gp = _parse_port(dstar_net.get("GatewayPort"))
            lp = _parse_port(dstar_net.get("LocalPort"))
            if gp:
                ports["D-Star Gateway"] = gp
            if lp:
                ports["D-Star Local"] = lp

    return {
        "callsign": callsign,
        "dmrId": dmr_id,
        "rf": {"rxFreqMhz": rx_mhz, "txFreqMhz": tx_mhz, "toneOrCc": f"CC{cc}" if cc else None},
        "activeModes": active_modes,
        "ports": ports,
    }


def parse_analog_bridge_ini(raw: str) -> dict[str, Any]:
    sections = parse_ini_sections(raw)
    ports: dict[str, int] = {}
    general = sections.get("GENERAL") or sections.get("General") or {}
    usrp = sections.get("USRP", {})
    ambe = sections.get("AMBE_AUDIO", {})
    dmr = sections.get("DMR", {})

    tx_p = _parse_port(usrp.get("txPort") or general.get("txPort"))
    rx_p = _parse_port(usrp.get("rxPort") or general.get("rxPort"))
    usrp_p = _parse_port(usrp.get("usrpPort") or general.get("usrpPort"))
    tlv_p = _parse_port(ambe.get("txPort") or general.get("tlvPort") or dmr.get("tlvPort"))
    tlv_rx = _parse_port(ambe.get("rxPort"))

    if tx_p:
        ports["AB USRP TX"] = tx_p
    if rx_p:
        ports["AB USRP RX"] = rx_p
    if usrp_p:
        ports["AB USRP"] = usrp_p
    if tlv_p:
        ports["AB TLV TX"] = tlv_p
    if tlv_rx and tlv_rx != tlv_p:
        ports["AB TLV RX"] = tlv_rx

    dmr_id = (ambe.get("repeaterID") or ambe.get("subscriberID") or "").strip() or None
    callsign = (ambe.get("callsign") or general.get("callsign") or "").strip().upper() or None
    return {"ports": ports, "dmrId": dmr_id, "callsign": callsign}


def scrape_local_host_config(mmdvm_ini_path: Path) -> dict[str, Any]:
    scraped_sources: list[str] = []
    software: list[str] = ["MultiStar-Console"]
    active_modes: list[str] = []
    ports: dict[str, int] = {}

    rpt_path = Path("/etc/asterisk/rpt.conf")
    iax_path = Path("/etc/asterisk/iax.conf")
    ab_path = Path("/opt/Analog_Bridge/Analog_Bridge.ini")

    rpt_raw = _read_text_if_exists(rpt_path)
    iax_raw = _read_text_if_exists(iax_path)
    ab_raw = _read_text_if_exists(ab_path)

    mmdvm_raw: Optional[str] = None
    mmdvm_source: Optional[str] = None
    for candidate in (mmdvm_ini_path, Path("/etc/mmdvmhost/MMDVM.ini"), Path("/etc/MMDVM.ini")):
        text = _read_text_if_exists(candidate)
        if text:
            mmdvm_raw = text
            mmdvm_source = str(candidate)
            break

    callsign = ""
    dmr_id: Optional[str] = None
    asl_nodes: list[str] = []
    rf: dict[str, Any] = {"rxFreqMhz": None, "txFreqMhz": None, "toneOrCc": None}

    if rpt_raw or iax_raw:
        if rpt_raw:
            scraped_sources.append(str(rpt_path))
        if iax_raw:
            scraped_sources.append(str(iax_path))
        asl = parse_asterisk_configs(rpt_raw, iax_raw)
        asl_nodes = asl["aslNodes"]
        if asl_nodes or asl["ports"]:
            software.append("ASL3")
        if asl["callsign"] and not callsign:
            callsign = asl["callsign"]
        for m in asl["activeModes"]:
            if m not in active_modes:
                active_modes.append(m)
        ports.update(asl["ports"])

    if mmdvm_raw and mmdvm_source:
        scraped_sources.append(mmdvm_source)
        software.append("MMDVMHost")
        mmdvm = parse_mmdvm_ini(mmdvm_raw)
        if mmdvm["callsign"]:
            callsign = mmdvm["callsign"]
        if mmdvm["dmrId"]:
            dmr_id = mmdvm["dmrId"]
        rf = mmdvm["rf"]
        for m in mmdvm["activeModes"]:
            if m not in active_modes:
                active_modes.append(m)
        ports.update(mmdvm["ports"])

    if ab_raw:
        scraped_sources.append(str(ab_path))
        software.append("DVSwitch")
        ab = parse_analog_bridge_ini(ab_raw)
        if not callsign and ab["callsign"]:
            callsign = ab["callsign"]
        if not dmr_id and ab["dmrId"]:
            dmr_id = ab["dmrId"]
        ports.update(ab["ports"])

    node_id = asl_nodes[0] if asl_nodes else (dmr_id or socket.gethostname())
    return {
        "callsign": callsign or "N0CALL",
        "nodeId": node_id,
        "dmrId": dmr_id,
        "aslNodes": asl_nodes,
        "software": software,
        "rf": rf,
        "activeModes": active_modes or ["DMR"],
        "ports": ports,
        "scrapedSources": scraped_sources,
    }


def _sanitize_overrides(raw: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if isinstance(raw.get("callsign"), str) and raw["callsign"].strip():
        out["callsign"] = raw["callsign"].strip().upper()[:16]
    if isinstance(raw.get("nodeId"), str) and raw["nodeId"].strip():
        out["nodeId"] = raw["nodeId"].strip()[:24]
    if "rxFreqMhz" in raw:
        v = raw["rxFreqMhz"]
        if v is None:
            out["rxFreqMhz"] = None
        elif isinstance(v, (int, float)) and v > 0:
            out["rxFreqMhz"] = round(float(v), 6)
    if "txFreqMhz" in raw:
        v = raw["txFreqMhz"]
        if v is None:
            out["txFreqMhz"] = None
        elif isinstance(v, (int, float)) and v > 0:
            out["txFreqMhz"] = round(float(v), 6)
    if "toneOrCc" in raw:
        v = raw["toneOrCc"]
        out["toneOrCc"] = v.strip()[:24] or None if isinstance(v, str) else None
    if isinstance(raw.get("activeModes"), list):
        out["activeModes"] = [str(m).strip()[:16] for m in raw["activeModes"] if str(m).strip()][:12]
    if isinstance(raw.get("webUiUrl"), str) and raw["webUiUrl"].strip():
        cleaned = sanitize_web_ui_url(raw["webUiUrl"], "")
        if cleaned:
            out["webUiUrl"] = cleaned
    if isinstance(raw.get("siteNote"), str):
        out["siteNote"] = raw["siteNote"].strip()[:160]
    if isinstance(raw.get("extraPorts"), dict):
        clean_ports: dict[str, int] = {}
        for k, v in raw["extraPorts"].items():
            label = str(k).strip()[:32]
            try:
                pnum = int(v)
            except (TypeError, ValueError):
                continue
            if label and 1 <= pnum <= 65535:
                clean_ports[label] = pnum
        out["extraPorts"] = clean_ports
    return out


def load_beacon_overrides(config_path: Path) -> dict[str, Any]:
    raw_text = _read_text_if_exists(config_path)
    if not raw_text:
        return {}
    try:
        parsed = json.loads(raw_text)
        return _sanitize_overrides(parsed) if isinstance(parsed, dict) else {}
    except json.JSONDecodeError:
        return {}


def save_beacon_overrides(config_path: Path, incoming: dict[str, Any]) -> dict[str, Any]:
    sanitized = _sanitize_overrides(incoming)
    config_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = config_path.with_name(f".{config_path.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(sanitized, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(tmp, 0o664)
    except OSError:
        pass
    os.replace(tmp, config_path)
    return sanitized


def _node_label(n: dict[str, Any]) -> str:
    node_id = n.get("nodeId") or ""
    hostname = n.get("hostname") or ""
    callsign = n.get("callsign") or "N0CALL"
    return f"{callsign} ({node_id})" if node_id and node_id != hostname else f"{callsign} ({hostname})"


def _node_ref(n: dict[str, Any]) -> dict[str, Any]:
    return {
        "instanceId": n["instanceId"],
        "callsign": n["callsign"],
        "nodeId": n["nodeId"],
        "hostname": n["hostname"],
        "ipAddress": n["ipAddress"],
    }


def detect_conflicts(nodes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    alerts: list[dict[str, Any]] = []
    seen: set[str] = set()

    def push_unique(alert: dict[str, Any]) -> None:
        if alert["id"] in seen:
            return
        seen.add(alert["id"])
        alerts.append(alert)

    for i in range(len(nodes)):
        for j in range(i + 1, len(nodes)):
            a = nodes[i]
            b = nodes[j]
            pair_key = "::".join(sorted([a["instanceId"], b["instanceId"]]))

            # 1 & 2. Host port collision & LAN gateway NAT overlap
            for label_a, port_a in (a.get("ports") or {}).items():
                for label_b, port_b in (b.get("ports") or {}).items():
                    if port_a != port_b:
                        continue
                    if a.get("ipAddress") and a["ipAddress"] == b.get("ipAddress"):
                        port_desc = label_a if label_a == label_b else f"{label_a} / {label_b}"
                        push_unique(
                            {
                                "id": f"host-port:{pair_key}:{port_a}",
                                "severity": "critical",
                                "category": "host_port_collision",
                                "title": f"Host Port {port_a} Collision on {a['ipAddress']}",
                                "message": f"{_node_label(a)} and {_node_label(b)} both bind port {port_a} ({port_desc}) on {a['ipAddress']}.",
                                "fixHint": f"Reassign {label_b} on {_node_label(b)} to an unused port (for example {port_a + 1}) so the two services do not collide.",
                                "nodes": [_node_ref(a), _node_ref(b)],
                                "metadata": {"port": port_a, "portLabel": port_desc},
                            }
                        )
                    elif port_a in LAN_GATEWAY_PORTS:
                        gw_name = LAN_GATEWAY_PORTS[port_a]
                        push_unique(
                            {
                                "id": f"lan-gw:{pair_key}:{port_a}",
                                "severity": "warning",
                                "category": "lan_gateway_port_overlap",
                                "title": f"LAN NAT Port {port_a} Overlap ({gw_name})",
                                "message": f"{_node_label(a)} ({a['ipAddress']}) and {_node_label(b)} ({b['ipAddress']}) both advertise external gateway port {port_a} ({gw_name}).",
                                "fixHint": f"If both nodes accept inbound connections behind one router, change one node's bindport to {port_a + 1} and update router UDP port forwarding.",
                                "nodes": [_node_ref(a), _node_ref(b)],
                                "metadata": {"port": port_a, "portLabel": gw_name},
                            }
                        )

            # 3. RF Frequency Proximity (±25 kHz) & Co-Channel Tone/CC
            rf_a = a.get("rf") or {}
            rf_b = b.get("rf") or {}
            freqs_a = [f for f in (rf_a.get("rxFreqMhz"), rf_a.get("txFreqMhz")) if isinstance(f, (int, float)) and f > 0]
            freqs_b = [f for f in (rf_b.get("rxFreqMhz"), rf_b.get("txFreqMhz")) if isinstance(f, (int, float)) and f > 0]
            if freqs_a and freqs_b:
                best: Optional[tuple[float, float, float]] = None
                for fa in freqs_a:
                    for fb in freqs_b:
                        delta = abs(fa - fb)
                        if best is None or delta < best[0]:
                            best = (delta, fa, fb)
                if best and best[0] <= RF_PROXIMITY_MHZ + 1e-9:
                    delta_mhz, freq_a, freq_b = best
                    delta_khz = round(delta_mhz * 1000.0, 2)
                    a_rx = rf_a.get("rxFreqMhz")
                    a_tx = rf_a.get("txFreqMhz") or a_rx
                    b_rx = rf_b.get("rxFreqMhz")
                    b_tx = rf_b.get("txFreqMhz") or b_rx
                    exact_pair = bool(
                        a_rx and b_rx and a_tx and b_tx and (
                            (abs(a_rx - b_rx) <= RF_EXACT_EPSILON_MHZ and abs(a_tx - b_tx) <= RF_EXACT_EPSILON_MHZ)
                            or (abs(a_rx - b_tx) <= RF_EXACT_EPSILON_MHZ and abs(a_tx - b_rx) <= RF_EXACT_EPSILON_MHZ)
                        )
                    )
                    cc_a = (rf_a.get("toneOrCc") or "").strip().upper().replace(" ", "")
                    cc_b = (rf_b.get("toneOrCc") or "").strip().upper().replace(" ", "")
                    same_cc = not cc_a or not cc_b or cc_a == cc_b

                    if exact_pair and same_cc:
                        tone_label = cc_a or cc_b or "no distinct Tone/CC"
                        push_unique(
                            {
                                "id": f"rf-exact:{pair_key}",
                                "severity": "critical",
                                "category": "rf_frequency_proximity",
                                "title": f"Co-Channel RF Collision at {freq_a:.4f} MHz",
                                "message": f"{_node_label(a)} and {_node_label(b)} operate on the exact same RF pair ({freq_a:.4f} MHz) with {tone_label}.",
                                "fixHint": f"Move one hotspot at least 25 kHz away (e.g. {freq_a + 0.025:.4f} MHz) or assign a different DMR Color Code / CTCSS PL tone.",
                                "nodes": [_node_ref(a), _node_ref(b)],
                                "metadata": {"freqDeltaKhz": delta_khz, "freqMhz": freq_a},
                            }
                        )
                    else:
                        push_unique(
                            {
                                "id": f"rf-prox:{pair_key}",
                                "severity": "warning",
                                "category": "rf_frequency_proximity",
                                "title": f"RF Proximity Warning ({delta_khz:.1f} kHz Separation)",
                                "message": f"{_node_label(a)} ({freq_a:.4f} MHz) and {_node_label(b)} ({freq_b:.4f} MHz) are only {delta_khz:.1f} kHz apart (threshold ±25 kHz).",
                                "fixHint": "Separate hotspot frequencies by at least 50–100 kHz to avoid receiver desense and elevated BER.",
                                "nodes": [_node_ref(a), _node_ref(b)],
                                "metadata": {"freqDeltaKhz": delta_khz, "freqMhz": freq_a},
                            }
                        )

            # 4. Duplicate ASL node number or DMR ID without distinct SSIDs
            id_a = str(a.get("nodeId") or "").strip()
            id_b = str(b.get("nodeId") or "").strip()
            if id_a.isdigit() and id_b.isdigit() and 4 <= len(id_a) <= 10 and id_a == id_b:
                if 4 <= len(id_a) <= 6:
                    push_unique(
                        {
                            "id": f"dup-asl:{pair_key}:{id_a}",
                            "severity": "warning",
                            "category": "duplicate_node_id",
                            "title": f"Duplicate AllStarLink Node ID {id_a}",
                            "message": f"{_node_label(a)} ({a['ipAddress']}) and {_node_label(b)} ({b['ipAddress']}) both advertise AllStarLink Node {id_a}.",
                            "fixHint": "Assign a distinct ASL node number in /etc/asterisk/rpt.conf to avoid registration flapping and bridge audio loops.",
                            "nodes": [_node_ref(a), _node_ref(b)],
                        }
                    )
                elif len(id_a) in {7, 9}:
                    base7 = id_a[:7]
                    push_unique(
                        {
                            "id": f"dup-dmr:{pair_key}:{id_a}",
                            "severity": "warning",
                            "category": "duplicate_node_id",
                            "title": f"Duplicate DMR ID {id_a} (Missing Distinct SSID)",
                            "message": f"{_node_label(a)} ({a['ipAddress']}) and {_node_label(b)} ({b['ipAddress']}) both use DMR ID {id_a} without unique 2-digit SSIDs.",
                            "fixHint": f"Configure distinct 9-digit DMR SSIDs in MMDVM.ini (e.g. {base7}01 and {base7}02) so BrandMeister/TGIF does not drop or loop sessions.",
                            "nodes": [_node_ref(a), _node_ref(b)],
                        }
                    )

    alerts.sort(key=lambda x: (0 if x["severity"] == "critical" else 1, x["title"]))
    return alerts


def _validate_incoming_beacon(raw: Any, src_ip: str) -> Optional[dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    instance_id = str(raw.get("instanceId") or "").strip()[:64]
    callsign = str(raw.get("callsign") or "").strip().upper()[:16]
    hostname = str(raw.get("hostname") or "").strip()[:64]
    if not instance_id or not callsign or not hostname:
        return None

    raw_ip = str(raw.get("ipAddress") or "").strip()
    ip_address = raw_ip if IPV4_RE.match(raw_ip) else (src_ip or "0.0.0.0")
    node_id = str(raw.get("nodeId") or hostname).strip()[:24]

    software = [str(s).strip()[:24] for s in (raw.get("software") or []) if str(s).strip()][:8] if isinstance(raw.get("software"), list) else []
    active_modes = [str(m).strip()[:16] for m in (raw.get("activeModes") or []) if str(m).strip()][:12] if isinstance(raw.get("activeModes"), list) else []

    rf_raw = raw.get("rf") if isinstance(raw.get("rf"), dict) else {}
    rx_val = rf_raw.get("rxFreqMhz")
    tx_val = rf_raw.get("txFreqMhz")
    rx_mhz = round(float(rx_val), 6) if isinstance(rx_val, (int, float)) and rx_val > 0 else None
    tx_mhz = round(float(tx_val), 6) if isinstance(tx_val, (int, float)) and tx_val > 0 else None
    tone = str(rf_raw.get("toneOrCc") or "").strip()[:24] or None

    ports: dict[str, int] = {}
    if isinstance(raw.get("ports"), dict):
        for k, v in list(raw["ports"].items())[:24]:
            label = str(k).strip()[:32]
            try:
                pnum = int(v)
            except (TypeError, ValueError):
                continue
            if label and 1 <= pnum <= 65535:
                ports[label] = pnum

    web_ui_url = sanitize_web_ui_url(raw.get("webUiUrl"), f"https://{ip_address}")
    uptime_raw = raw.get("uptimeSec")
    uptime_sec = max(0, int(uptime_raw)) if isinstance(uptime_raw, (int, float)) else 0

    return {
        "instanceId": instance_id,
        "nodeId": node_id,
        "callsign": callsign,
        "hostname": hostname,
        "ipAddress": ip_address,
        "software": software,
        "rf": {"rxFreqMhz": rx_mhz, "txFreqMhz": tx_mhz, "toneOrCc": tone},
        "activeModes": active_modes,
        "ports": ports,
        "webUiUrl": web_ui_url,
        "uptimeSec": uptime_sec,
        "lastSeen": int(time.time() * 1000),
        "siteNote": str(raw.get("siteNote") or "").strip()[:160] or None,
        "isLocal": False,
        "simulated": False,
        "status": "active",
    }


class PythonLanBeaconService:
    """In-process UDP multicast beacon daemon for FastAPI (MultiStar-Console)."""

    def __init__(
        self,
        mmdvm_ini_path: Path,
        config_path: Optional[Path] = None,
        http_port: int = 443,
        mock_mode: bool = False,
    ) -> None:
        self.instance_id = str(uuid.uuid4())
        self.mmdvm_ini_path = mmdvm_ini_path
        self.config_path = config_path or (mmdvm_ini_path.parent / "node-beacon.json")
        self.http_port = http_port
        self.mock_mode = mock_mode
        self.use_broadcast = os.getenv("BEACON_USE_BROADCAST", "false").lower() in {"1", "true", "yes", "on"}

        self.boot_time_ms = int(time.time() * 1000)
        self.transport_mode = "local-only"
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._sock: Optional[socket.socket] = None
        self._rx_thread: Optional[threading.Thread] = None
        self._tx_thread: Optional[threading.Thread] = None

        self.overrides: dict[str, Any] = load_beacon_overrides(self.config_path)
        self.last_scraped: dict[str, Any] = scrape_local_host_config(self.mmdvm_ini_path)
        self.peers: dict[str, dict[str, Any]] = {}
        self._subscribers: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[str]]] = set()

        self._refresh_local_locked()
        if self.mock_mode:
            self._seed_mock_peers_locked()

    def start(self) -> None:
        self._stop_event.clear()
        self._init_udp_socket()
        self._rx_thread = threading.Thread(target=self._rx_loop, name="lan-beacon-rx", daemon=True)
        self._tx_thread = threading.Thread(target=self._tx_loop, name="lan-beacon-tx", daemon=True)
        self._rx_thread.start()
        self._tx_thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._sock:
            try:
                self._sock.close()
            except OSError:
                pass
            self._sock = None

    def _init_udp_socket(self) -> None:
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, "SO_REUSEPORT"):
                try:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                except OSError:
                    pass
            sock.bind(("", MULTICAST_PORT))
            sock.settimeout(1.0)
            if self.use_broadcast:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
                self.transport_mode = "broadcast"
            else:
                try:
                    mreq = struct.pack("4s4s", socket.inet_aton(MULTICAST_GROUP), socket.inet_aton("0.0.0.0"))
                    sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
                    sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
                    sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 0)
                    self.transport_mode = "multicast"
                except OSError:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
                    self.transport_mode = "broadcast"
            self._sock = sock
        except OSError:
            self._sock = None
            self.transport_mode = "local-only"

    def _refresh_local_locked(self) -> dict[str, Any]:
        now_ms = int(time.time() * 1000)
        ip_addr = detect_primary_lan_ip()
        self.last_scraped = scrape_local_host_config(self.mmdvm_ini_path)
        ov = self.overrides
        merged_ports = dict(self.last_scraped["ports"])
        merged_ports.update(ov.get("extraPorts") or {})

        rf_scraped = self.last_scraped["rf"]
        local_node = {
            "instanceId": self.instance_id,
            "nodeId": ov.get("nodeId") or self.last_scraped["nodeId"],
            "callsign": ov.get("callsign") or self.last_scraped["callsign"],
            "hostname": socket.gethostname(),
            "ipAddress": ip_addr,
            "software": list(self.last_scraped["software"]),
            "rf": {
                "rxFreqMhz": ov["rxFreqMhz"] if "rxFreqMhz" in ov else rf_scraped.get("rxFreqMhz"),
                "txFreqMhz": ov["txFreqMhz"] if "txFreqMhz" in ov else rf_scraped.get("txFreqMhz"),
                "toneOrCc": ov["toneOrCc"] if "toneOrCc" in ov else rf_scraped.get("toneOrCc"),
            },
            "activeModes": ov["activeModes"] if ov.get("activeModes") else list(self.last_scraped["activeModes"]),
            "ports": merged_ports,
            "webUiUrl": sanitize_web_ui_url(
                ov.get("webUiUrl"),
                f"https://{ip_addr}" if self.http_port == 443 else f"http://{ip_addr}:{self.http_port}",
            ),
            "uptimeSec": max(0, (now_ms - self.boot_time_ms) // 1000),
            "lastSeen": now_ms,
            "siteNote": ov.get("siteNote") or "",
            "isLocal": True,
            "simulated": False,
            "status": "active",
        }
        self.peers[self.instance_id] = local_node
        return local_node

    def _seed_mock_peers_locked(self) -> None:
        now_ms = int(time.time() * 1000)
        subnet = ".".join(detect_primary_lan_ip().split(".")[:3]) or "192.168.1"
        for p in (
            {
                "instanceId": "sim-asl3-shack-20801",
                "nodeId": "20801",
                "callsign": "KE6UPI",
                "hostname": "asl3-shack-pi4",
                "ipAddress": f"{subnet}.50",
                "software": ["ASL3", "DVSwitch"],
                "rf": {"rxFreqMhz": 446.1, "txFreqMhz": 446.1, "toneOrCc": "PL 100.0"},
                "activeModes": ["ASL3", "FM", "USRP"],
                "ports": {"IAX2": 4569, "USRP TX": 34001, "USRP RX": 32001},
                "webUiUrl": f"https://{subnet}.50",
                "uptimeSec": 184220,
                "lastSeen": now_ms - 4_000,
                "siteNote": "Shack AllStarLink 3 simplex node",
                "isLocal": False,
                "simulated": True,
                "status": "active",
            },
            {
                "instanceId": "sim-multistar-20802",
                "nodeId": "20802",
                "callsign": "KE6UPI-B",
                "hostname": "multistar-pi5",
                "ipAddress": f"{subnet}.51",
                "software": ["MultiStar-Console", "ASL3", "DVSwitch"],
                "rf": {"rxFreqMhz": 438.8125, "txFreqMhz": 438.8125, "toneOrCc": "CC1"},
                "activeModes": ["ASL3", "DMR", "USRP"],
                "ports": {"IAX2": 4569, "AB USRP TX": 34002, "AB TLV TX": 31100},
                "webUiUrl": f"https://{subnet}.51",
                "uptimeSec": 92410,
                "lastSeen": now_ms - 8_000,
                "siteNote": "MultiStar-Console bridge node · Garage rack",
                "isLocal": False,
                "simulated": True,
                "status": "active",
            },
        ):
            self.peers[p["instanceId"]] = p

    def _send_packet(self, beacon: dict[str, Any]) -> None:
        if not self._sock or self.transport_mode == "local-only":
            return
        wire = {
            "instanceId": beacon["instanceId"],
            "nodeId": beacon["nodeId"],
            "callsign": beacon["callsign"],
            "hostname": beacon["hostname"],
            "ipAddress": beacon["ipAddress"],
            "software": beacon["software"],
            "rf": beacon["rf"],
            "activeModes": beacon["activeModes"],
            "ports": beacon["ports"],
            "webUiUrl": beacon["webUiUrl"],
            "uptimeSec": beacon["uptimeSec"],
            "lastSeen": beacon["lastSeen"],
            "siteNote": beacon.get("siteNote") or "",
        }
        data = json.dumps(wire).encode("utf-8")
        target = ("255.255.255.255" if self.transport_mode == "broadcast" else MULTICAST_GROUP, MULTICAST_PORT)
        try:
            self._sock.sendto(data, target)
        except OSError:
            pass

    def _rx_loop(self) -> None:
        while not self._stop_event.is_set():
            sock = self._sock
            if not sock:
                time.sleep(1.0)
                continue
            try:
                raw, addr = sock.recvfrom(MAX_UDP_PACKET_BYTES)
            except socket.timeout:
                continue
            except OSError:
                time.sleep(0.5)
                continue
            try:
                parsed = json.loads(raw.decode("utf-8", errors="replace"))
            except json.JSONDecodeError:
                continue
            peer = _validate_incoming_beacon(parsed, addr[0] if addr else "")
            if not peer or peer["instanceId"] == self.instance_id:
                continue
            with self._lock:
                if peer["instanceId"] not in self.peers and len(self.peers) >= MAX_PEERS:
                    continue
                self.peers[peer["instanceId"]] = peer
            self._notify_subscribers()

    def _sweep_locked(self) -> None:
        now_ms = int(time.time() * 1000)
        for pid in list(self.peers.keys()):
            peer = self.peers[pid]
            if pid == self.instance_id:
                peer["lastSeen"] = now_ms
                peer["uptimeSec"] = max(0, (now_ms - self.boot_time_ms) // 1000)
                peer["status"] = "active"
                continue
            if peer.get("simulated"):
                peer["uptimeSec"] = int(peer.get("uptimeSec", 0)) + 5
                peer["lastSeen"] = now_ms - 3_000
                peer["status"] = "active"
                continue
            age = now_ms - int(peer.get("lastSeen", now_ms))
            if age >= EXPIRE_AFTER_MS:
                del self.peers[pid]
            elif age >= STALE_AFTER_MS:
                peer["status"] = "stale"
            elif age >= DELAYED_AFTER_MS:
                peer["status"] = "delayed"
            else:
                peer["status"] = "active"

    def _tx_loop(self) -> None:
        last_tx = 0.0
        while not self._stop_event.is_set():
            now = time.monotonic()
            if now - last_tx >= HEARTBEAT_INTERVAL_SEC:
                with self._lock:
                    local_node = self._refresh_local_locked()
                    self._sweep_locked()
                self._send_packet(local_node)
                self._notify_subscribers()
                last_tx = now
            else:
                with self._lock:
                    self._sweep_locked()
            self._stop_event.wait(2.5)

    def get_snapshot(self) -> dict[str, Any]:
        with self._lock:
            self._sweep_locked()
            local_node = dict(self.peers[self.instance_id])
            peers = [dict(v) for k, v in self.peers.items() if k != self.instance_id]
            peers.sort(key=lambda p: (p.get("hostname", ""), p.get("callsign", "")))
            all_nodes = [local_node, *peers]
            conflicts = detect_conflicts(all_nodes)
            return {
                "multicastGroup": MULTICAST_GROUP,
                "multicastPort": MULTICAST_PORT,
                "transportMode": self.transport_mode,
                "localInstanceId": self.instance_id,
                "localNode": local_node,
                "peers": peers,
                "allNodes": all_nodes,
                "conflicts": conflicts,
                "overrideConfig": dict(self.overrides),
                "configPath": str(self.config_path),
                "scrapedSources": list(self.last_scraped.get("scrapedSources", [])),
                "mockMode": self.mock_mode,
                "timestamp": int(time.time() * 1000),
            }

    def subscribe(self, loop: asyncio.AbstractEventLoop) -> asyncio.Queue[str]:
        q: asyncio.Queue[str] = asyncio.Queue(maxsize=16)
        with self._lock:
            self._subscribers.add((loop, q))
        return q

    def unsubscribe(self, loop: asyncio.AbstractEventLoop, q: asyncio.Queue[str]) -> None:
        with self._lock:
            self._subscribers.discard((loop, q))

    def _notify_subscribers(self) -> None:
        payload = json.dumps(self.get_snapshot())
        with self._lock:
            subs = list(self._subscribers)
        for loop, q in subs:
            def _put(queue: asyncio.Queue[str] = q, data: str = payload) -> None:
                if queue.full():
                    try:
                        queue.get_nowait()
                    except asyncio.QueueEmpty:
                        pass
                try:
                    queue.put_nowait(data)
                except asyncio.QueueFull:
                    pass
            try:
                loop.call_soon_threadsafe(_put)
            except RuntimeError:
                pass

    def broadcast_now(self) -> dict[str, Any]:
        with self._lock:
            local_node = self._refresh_local_locked()
        self._send_packet(local_node)
        self._notify_subscribers()
        return self.get_snapshot()

    def update_overrides(self, incoming: dict[str, Any]) -> dict[str, Any]:
        saved = save_beacon_overrides(self.config_path, incoming)
        with self._lock:
            self.overrides = saved
            local_node = self._refresh_local_locked()
        self._send_packet(local_node)
        self._notify_subscribers()
        return self.get_snapshot()

    def add_simulated_peer(self, payload: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        with self._lock:
            sim_count = sum(1 for p in self.peers.values() if p.get("simulated"))
            if sim_count >= MAX_SIMULATED_PEERS:
                raise ValueError(f"Maximum of {MAX_SIMULATED_PEERS} simulated peers reached.")

        callsign = str(payload.get("callsign") or "").strip().upper()[:16]
        node_id = str(payload.get("nodeId") or "").strip()[:24]
        ip_addr = str(payload.get("ipAddress") or "").strip()
        if not callsign:
            raise ValueError("Callsign is required for simulated peer.")
        if not node_id:
            raise ValueError("Node ID is required for simulated peer.")
        if not IPV4_RE.match(ip_addr):
            raise ValueError("IPv4 address must be valid (e.g. 192.168.1.50).")

        ports: dict[str, int] = {}
        if isinstance(payload.get("ports"), dict):
            for k, v in payload["ports"].items():
                label = str(k).strip()[:32]
                try:
                    pnum = int(v)
                except (TypeError, ValueError):
                    continue
                if label and 1 <= pnum <= 65535:
                    ports[label] = pnum

        rx_raw = payload.get("rxFreqMhz")
        tx_raw = payload.get("txFreqMhz")
        rx_mhz = round(float(rx_raw), 6) if isinstance(rx_raw, (int, float)) and rx_raw > 0 else None
        tx_mhz = round(float(tx_raw), 6) if isinstance(tx_raw, (int, float)) and tx_raw > 0 else None

        instance_id = f"sim-{secrets.token_hex(4)}"
        hostname = str(payload.get("hostname") or "").strip()[:64] or f"{re.sub(r'[^a-z0-9-]', '', callsign.lower())}-{node_id[:8]}"
        software = [str(s).strip()[:24] for s in (payload.get("software") or []) if str(s).strip()][:6] or ["ASL3"]
        modes = [str(m).strip()[:16] for m in (payload.get("activeModes") or []) if str(m).strip()][:8] or ["ASL3"]

        peer = {
            "instanceId": instance_id,
            "nodeId": node_id,
            "callsign": callsign,
            "hostname": hostname,
            "ipAddress": ip_addr,
            "software": software,
            "rf": {
                "rxFreqMhz": rx_mhz,
                "txFreqMhz": tx_mhz,
                "toneOrCc": str(payload.get("toneOrCc") or "").strip()[:24] or None,
            },
            "activeModes": modes,
            "ports": ports,
            "webUiUrl": sanitize_web_ui_url(payload.get("webUiUrl"), f"https://{ip_addr}"),
            "uptimeSec": 120,
            "lastSeen": int(time.time() * 1000),
            "siteNote": str(payload.get("siteNote") or "Simulated LAN peer").strip()[:160],
            "isLocal": False,
            "simulated": True,
            "status": "active",
        }
        with self._lock:
            self.peers[instance_id] = peer
        self._notify_subscribers()
        return peer, self.get_snapshot()

    def remove_simulated_peer(self, instance_id: Optional[str] = None) -> dict[str, Any]:
        with self._lock:
            if instance_id:
                existing = self.peers.get(instance_id)
                if existing and existing.get("simulated"):
                    del self.peers[instance_id]
            else:
                for pid in [k for k, v in self.peers.items() if v.get("simulated")]:
                    del self.peers[pid]
        self._notify_subscribers()
        return self.get_snapshot()
