"""
YSFParrot & DGIdGateway Configuration and Routing Helpers for MultiStarConsole.

Manages:
  - /etc/mmdvmhost/ysfparrot.env (YSFPARROT_PORT=42012)
  - /etc/mmdvmhost/DGIdGateway.ini (g4klx/YSFClients/DGIdGateway)
  - Coordinating UDP 3200/4200 vs 42025/42026 chaining between MMDVMHost,
    DGIdGateway, YSFGateway, and local YSFParrot without port collisions.
"""

from __future__ import annotations

import configparser
import os
import re
from pathlib import Path
from typing import Any, Literal

ALLOWED_DGID_TYPES = ("Gateway", "Parrot", "YSF", "FCS", "IMRS", "YSF2DMR", "YSF2P25", "YSF2NXDN")
DGID_BRIDGE_TYPES = ("YSF2DMR", "YSF2P25", "YSF2NXDN")
HOST_RE = re.compile(r"^[a-zA-Z0-9.-]{1,128}$")
DGID_SECTION_RE = re.compile(r"^DGId=(\d{1,2})$", re.IGNORECASE)
PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DGID_TEMPLATE = PROJECT_ROOT / "config" / "DGIdGateway.ini"


def _sanitize_single_line(value: Any, max_len: int = 80) -> str:
    cleaned = re.sub(r"[\r\n\x00-\x1f\x7f]+", " ", str(value or "")).strip()
    return cleaned[:max_len]


def _atomic_write_text(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.tmp.{os.getpid()}")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, target)


def _patch_ini_keys(ini_path: Path, updates: dict[str, dict[str, str]]) -> None:
    if not ini_path.is_file():
        return
    lines = ini_path.read_text(encoding="utf-8", errors="replace").splitlines()
    applied: dict[str, set[str]] = {sec: set() for sec in updates}
    output: list[str] = []
    current_section: str | None = None

    def flush_missing(section: str | None) -> None:
        if section and section in updates:
            for k, v in updates[section].items():
                if k not in applied[section]:
                    output.append(f"{k}={v}")
                    applied[section].add(k)

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            flush_missing(current_section)
            current_section = stripped[1:-1].strip()
            output.append(line)
            continue

        if current_section in updates and "=" in line and not stripped.startswith(("#", ";")):
            key_raw = line.split("=", 1)[0].strip()
            if key_raw in updates[current_section]:
                output.append(f"{key_raw}={updates[current_section][key_raw]}")
                applied[current_section].add(key_raw)
                continue
        output.append(line)

    flush_missing(current_section)
    for sec, kv in updates.items():
        if not applied[sec]:
            output.append("")
            output.append(f"[{sec}]")
            for k, v in kv.items():
                output.append(f"{k}={v}")

    _atomic_write_text(ini_path, "\n".join(output).rstrip("\n") + "\n")


def ensure_dgid_ini(config_dir: Path) -> Path:
    dgid_path = config_dir / "DGIdGateway.ini"
    if not dgid_path.is_file():
        if DEFAULT_DGID_TEMPLATE.is_file():
            content = DEFAULT_DGID_TEMPLATE.read_text(encoding="utf-8")
        else:
            content = (
                "[General]\nCallsign=N0CALL\nSuffix=RPT\nId=1234567\n"
                "RptAddress=127.0.0.1\nRptPort=3200\nLocalAddress=127.0.0.1\nLocalPort=4200\n"
                "RFHangTime=120\nNetHangTime=120\nBleep=1\nDebug=0\nDaemon=0\n\n"
                "[Log]\nDisplayLevel=1\nMQTTLevel=1\n\n"
                "[MQTT]\nAddress=127.0.0.1\nPort=1883\nKeepalive=60\nAuth=0\nName=dgid-gateway\n\n"
                "[DGId=0]\nType=Gateway\nStatic=1\nAddress=127.0.0.1\nPort=42025\nLocal=42026\nRFHangTime=120\nNetHangTime=60\nDebug=0\n\n"
                "[DGId=1]\nType=Parrot\nStatic=0\nAddress=127.0.0.1\nPort=42012\nLocal=42013\nRFHangTime=30\nNetHangTime=30\nDebug=0\n"
            )
        _atomic_write_text(dgid_path, content)
    return dgid_path


def read_ysf_parrot_port(config_dir: Path) -> int:
    env_path = config_dir / "ysfparrot.env"
    if env_path.is_file():
        for line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
            s = line.strip()
            if s.startswith("YSFPARROT_PORT="):
                raw = s.split("=", 1)[1].strip().strip('"').strip("'")
                if raw.isdigit():
                    val = int(raw)
                    if 1024 <= val <= 65535:
                        return val

    ysf_ini = config_dir / "YSFGateway.ini"
    if ysf_ini.is_file():
        parser = configparser.ConfigParser(interpolation=None)
        parser.optionxform = str
        parser.read(ysf_ini, encoding="utf-8")
        raw = parser.get("YSF Network", "ParrotPort", fallback="42012").strip()
        if raw.isdigit():
            val = int(raw)
            if 1024 <= val <= 65535:
                return val

    return 42012


def write_ysf_parrot_port(config_dir: Path, port: int) -> None:
    if not isinstance(port, int) or port < 1024 or port > 65535:
        raise ValueError("YSFParrot UDP port must be between 1024 and 65535.")
    _atomic_write_text(config_dir / "ysfparrot.env", f"YSFPARROT_PORT={port}\n")
    ysf_ini = config_dir / "YSFGateway.ini"
    if ysf_ini.is_file():
        _patch_ini_keys(
            ysf_ini,
            {
                "YSF Network": {
                    "ParrotAddress": "127.0.0.1",
                    "ParrotPort": str(port),
                }
            },
        )


def read_ysfgateway_ports(config_dir: Path) -> dict[str, int]:
    ysf_ini = config_dir / "YSFGateway.ini"
    rpt_port = 3200
    local_port = 4200
    parrot_port = 42012
    if ysf_ini.is_file():
        parser = configparser.ConfigParser(interpolation=None)
        parser.optionxform = str
        parser.read(ysf_ini, encoding="utf-8")
        try:
            rpt_port = parser.getint("General", "RptPort", fallback=3200)
        except ValueError:
            rpt_port = 3200
        try:
            local_port = parser.getint("General", "LocalPort", fallback=4200)
        except ValueError:
            local_port = 4200
        try:
            parrot_port = parser.getint("YSF Network", "ParrotPort", fallback=42012)
        except ValueError:
            parrot_port = 42012
    return {
        "rptPort": rpt_port,
        "localPort": local_port,
        "parrotPort": parrot_port,
    }


def _extract_route_comments(raw_text: str) -> dict[int, str]:
    comments: dict[int, str] = {}
    current_dgid: int | None = None
    for line in raw_text.splitlines():
        s = line.strip()
        if s.startswith("[") and s.endswith("]"):
            m = DGID_SECTION_RE.match(s[1:-1].strip())
            current_dgid = int(m.group(1)) if m else None
            continue
        if current_dgid is not None and current_dgid not in comments and s.startswith("#"):
            note = s.lstrip("#").strip()
            if note:
                comments[current_dgid] = note[:80]
    return comments


def read_dgid_gateway_config(config_dir: Path) -> dict[str, Any]:
    dgid_path = ensure_dgid_ini(config_dir)
    raw_text = dgid_path.read_text(encoding="utf-8", errors="replace")
    comments = _extract_route_comments(raw_text)

    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str
    parser.read_string(raw_text)

    def get_int(sec: str, key: str, default: int) -> int:
        try:
            return parser.getint(sec, key, fallback=default)
        except ValueError:
            return default

    def get_bool(sec: str, key: str, default: bool) -> bool:
        val = parser.get(sec, key, fallback="1" if default else "0").strip().lower()
        return val in {"1", "true", "yes", "on"}

    routes: list[dict[str, Any]] = []
    for sec in parser.sections():
        m = DGID_SECTION_RE.match(sec.strip())
        if not m:
            continue
        dg_id = int(m.group(1))
        raw_type = parser.get(sec, "Type", fallback="YSF").strip()
        route_type = raw_type if raw_type in ALLOWED_DGID_TYPES else "YSF"
        routes.append(
            {
                "dgId": dg_id,
                "type": route_type,
                "static": get_bool(sec, "Static", dg_id == 0),
                "address": parser.get(sec, "Address", fallback="127.0.0.1").strip() or "127.0.0.1",
                "port": get_int(sec, "Port", 42000),
                "local": get_int(sec, "Local", 42010 + dg_id),
                "rfHangTime": get_int(sec, "RFHangTime", 120),
                "netHangTime": get_int(sec, "NetHangTime", 60),
                "debug": get_bool(sec, "Debug", False),
                "comment": comments.get(dg_id, ""),
            }
        )

    routes.sort(key=lambda r: r["dgId"])

    return {
        "iniPath": str(dgid_path),
        "callsign": parser.get("General", "Callsign", fallback="N0CALL").strip(),
        "suffix": parser.get("General", "Suffix", fallback="RPT").strip(),
        "id": get_int("General", "Id", 1234567),
        "rptAddress": parser.get("General", "RptAddress", fallback="127.0.0.1").strip(),
        "rptPort": get_int("General", "RptPort", 3200),
        "localAddress": parser.get("General", "LocalAddress", fallback="127.0.0.1").strip(),
        "localPort": get_int("General", "LocalPort", 4200),
        "rfHangTime": get_int("General", "RFHangTime", 120),
        "netHangTime": get_int("General", "NetHangTime", 120),
        "bleep": get_bool("General", "Bleep", True),
        "debug": get_bool("General", "Debug", False),
        "routes": routes,
        "rawIni": raw_text,
    }


def write_dgid_gateway_config(config_dir: Path, payload: dict[str, Any]) -> dict[str, Any]:
    dgid_path = ensure_dgid_ini(config_dir)
    existing_raw = dgid_path.read_text(encoding="utf-8", errors="replace")
    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str
    parser.read_string(existing_raw)

    def _parse_int(val: Any, name: str, lo: int, hi: int) -> int:
        if isinstance(val, bool) or not isinstance(val, int):
            raise ValueError(f"{name} must be an integer between {lo} and {hi}.")
        if val < lo or val > hi:
            raise ValueError(f"{name} must be between {lo} and {hi}.")
        return val

    rf_hang = _parse_int(payload.get("rfHangTime", 120), "RFHangTime", 0, 3600)
    net_hang = _parse_int(payload.get("netHangTime", 120), "NetHangTime", 0, 3600)
    bleep = bool(payload.get("bleep", True))
    debug = bool(payload.get("debug", False))

    raw_routes = payload.get("routes")
    if not isinstance(raw_routes, list) or len(raw_routes) > 50:
        raise ValueError("routes must be a list of at most 50 DG-ID entries.")

    validated_routes: list[dict[str, Any]] = []
    seen_dgids: set[int] = set()
    seen_local_ports: set[int] = set()
    for item in raw_routes:
        if not isinstance(item, dict):
            raise ValueError("Each DG-ID route must be an object.")
        dg_id = _parse_int(item.get("dgId"), "DG-ID", 0, 99)
        if dg_id in seen_dgids:
            raise ValueError(f"Duplicate DG-ID {dg_id} in routing table.")
        seen_dgids.add(dg_id)

        route_type = str(item.get("type") or "").strip()
        if route_type not in ALLOWED_DGID_TYPES:
            raise ValueError(f"Unsupported DG-ID type '{route_type}'.")

        address = str(item.get("address") or "").strip()
        if not HOST_RE.match(address):
            raise ValueError(f"Invalid host/IP address '{address}' for DG-ID {dg_id}.")

        port = _parse_int(item.get("port"), f"DG-ID {dg_id} Port", 1, 65535)
        local_port = _parse_int(item.get("local"), f"DG-ID {dg_id} Local Port", 1024, 65535)
        if local_port in seen_local_ports:
            raise ValueError(f"Duplicate Local UDP port {local_port} across DG-ID routes.")
        seen_local_ports.add(local_port)

        r_rf_hang = _parse_int(item.get("rfHangTime", rf_hang), f"DG-ID {dg_id} RFHangTime", 0, 3600)
        r_net_hang = _parse_int(item.get("netHangTime", net_hang), f"DG-ID {dg_id} NetHangTime", 0, 3600)
        validated_routes.append(
            {
                "dgId": dg_id,
                "type": route_type,
                "static": bool(item.get("static", False)),
                "address": address,
                "port": port,
                "local": local_port,
                "rfHangTime": r_rf_hang,
                "netHangTime": r_net_hang,
                "debug": bool(item.get("debug", False)),
                "comment": _sanitize_single_line(item.get("comment", ""), 80),
            }
        )

    validated_routes.sort(key=lambda r: r["dgId"])

    callsign = parser.get("General", "Callsign", fallback="N0CALL").strip()
    suffix = parser.get("General", "Suffix", fallback="RPT").strip()
    dmr_id = parser.get("General", "Id", fallback="1234567").strip()
    rpt_addr = parser.get("General", "RptAddress", fallback="127.0.0.1").strip()
    rpt_port = parser.get("General", "RptPort", fallback="3200").strip()
    local_addr = parser.get("General", "LocalAddress", fallback="127.0.0.1").strip()
    local_port = parser.get("General", "LocalPort", fallback="4200").strip()

    rx_freq = parser.get("Info", "RXFrequency", fallback="430000000").strip()
    tx_freq = parser.get("Info", "TXFrequency", fallback="430000000").strip()
    power = parser.get("Info", "Power", fallback="1").strip()
    lat = parser.get("Info", "Latitude", fallback="0.0").strip()
    lon = parser.get("Info", "Longitude", fallback="0.0").strip()
    height = parser.get("Info", "Height", fallback="0").strip()
    name = _sanitize_single_line(parser.get("Info", "Name", fallback=""), 80)
    desc = _sanitize_single_line(parser.get("Info", "Description", fallback=""), 120)

    lines: list[str] = [
        "[General]",
        f"Callsign={callsign}",
        f"Suffix={suffix}",
        f"Id={dmr_id}",
        f"RptAddress={rpt_addr}",
        f"RptPort={rpt_port}",
        f"LocalAddress={local_addr}",
        f"LocalPort={local_port}",
        f"RFHangTime={rf_hang}",
        f"NetHangTime={net_hang}",
        f"Bleep={1 if bleep else 0}",
        f"Debug={1 if debug else 0}",
        "Daemon=0",
        "",
        "[Info]",
        f"RXFrequency={rx_freq}",
        f"TXFrequency={tx_freq}",
        f"Power={power}",
        f"Latitude={lat}",
        f"Longitude={lon}",
        f"Height={height}",
        f"Name={name}",
        f"Description={desc}",
        "",
        "[Log]",
        "# Logging levels, 0=No logging",
        "DisplayLevel=1",
        "MQTTLevel=1",
        "",
        "[MQTT]",
        "Address=127.0.0.1",
        "Port=1883",
        "Keepalive=60",
        "Auth=0",
        "Name=dgid-gateway",
    ]

    for r in validated_routes:
        lines.append("")
        lines.append(f"[DGId={r['dgId']}]")
        if r["comment"]:
            lines.append(f"# {r['comment']}")
        lines.append(f"Type={r['type']}")
        lines.append(f"Static={1 if r['static'] else 0}")
        lines.append(f"Address={r['address']}")
        lines.append(f"Port={r['port']}")
        lines.append(f"Local={r['local']}")
        lines.append(f"RFHangTime={r['rfHangTime']}")
        lines.append(f"NetHangTime={r['netHangTime']}")
        lines.append(f"Debug={1 if r['debug'] else 0}")

    _atomic_write_text(dgid_path, "\n".join(lines) + "\n")
    return read_dgid_gateway_config(config_dir)


def detect_ysf_routing_mode(config_dir: Path, dgid_running: bool) -> Literal["ysfgateway", "dgidgateway"]:
    if dgid_running:
        return "dgidgateway"
    ysf_ports = read_ysfgateway_ports(config_dir)
    if ysf_ports["localPort"] != 4200:
        return "dgidgateway"
    return "ysfgateway"


def apply_ysf_routing_mode(
    config_dir: Path,
    mode: Literal["ysfgateway", "dgidgateway"],
) -> dict[str, int]:
    """Rewire YSFGateway.ini & DGIdGateway.ini UDP ports so both modes avoid UDP 4200 collisions."""
    ysf_ini = config_dir / "YSFGateway.ini"
    dgid_cfg = read_dgid_gateway_config(config_dir)
    dgid_ini = Path(dgid_cfg["iniPath"])

    if mode == "dgidgateway":
        gw_route = next((r for r in dgid_cfg["routes"] if r["dgId"] == 0 and r["type"] == "Gateway"), None)
        chain_ysf_local = gw_route["port"] if gw_route else 42025
        chain_ysf_rpt = gw_route["local"] if gw_route else 42026
        _patch_ini_keys(
            dgid_ini,
            {
                "General": {
                    "RptAddress": "127.0.0.1",
                    "RptPort": "3200",
                    "LocalAddress": "127.0.0.1",
                    "LocalPort": "4200",
                }
            },
        )
        if ysf_ini.is_file():
            _patch_ini_keys(
                ysf_ini,
                {
                    "General": {
                        "RptAddress": "127.0.0.1",
                        "RptPort": str(chain_ysf_rpt),
                        "LocalAddress": "127.0.0.1",
                        "LocalPort": str(chain_ysf_local),
                    }
                },
            )
        return {"ysfRptPort": chain_ysf_rpt, "ysfLocalPort": chain_ysf_local}

    # Direct YSFGateway mode: restore standard MMDVMHost <-> YSFGateway ports 3200/4200
    if ysf_ini.is_file():
        _patch_ini_keys(
            ysf_ini,
            {
                "General": {
                    "RptAddress": "127.0.0.1",
                    "RptPort": "3200",
                    "LocalAddress": "127.0.0.1",
                    "LocalPort": "4200",
                }
            },
        )
    return {"ysfRptPort": 3200, "ysfLocalPort": 4200}
