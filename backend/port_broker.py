"""
Central UDP Port Broker & Per-DG-ID Cross-Mode Bridge INI Generator for MultiStarConsole.

Coordinates every UDP socket across:
  - MMDVMHost (3200 / 4200, DMR, P25, NXDN, D-Star)
  - DGIdGateway (4200 front-end + up to 100 DG-ID loopback pairs)
  - YSFGateway (4200 direct or 42025/42026 chained behind DG-ID 0, plus network port 42000)
  - YSFParrot (42012)
  - P25Gateway (32010 / 42020 / 42010) & NXDNGateway (14020 / 14021 / 14050)
  - Global CrossMode.ini bridges (Step 1 conflict guard)
  - Multi-instance per-DG-ID bridges: YSF2DMR, YSF2P25, YSF2NXDN

Enforces BrandMeister multi-instance conflict avoidance:
  - Unique 9-digit DMR ID + 2-digit SSID (7-digit base ID + 2-digit suffix)
  - Divergent RXFrequency/TXFrequency per instance (435000000 + targetTg % 999999)
  - Unique loopback handshake pairs (DGIdGateway Port == Bridge LocalPort, Local == DstPort)
  - Unique outbound local UDP ports from mode-specific pools
"""

from __future__ import annotations

import configparser
import json
import os
import re
from pathlib import Path
from typing import Any

from backend.ysf_services import DGID_BRIDGE_TYPES, HOST_RE, _patch_ini_keys, _sanitize_single_line

LOOPBACK_POOL: tuple[int, int] = (42030, 42299)
OUTBOUND_POOLS: dict[str, tuple[int, int]] = {
    "YSF2DMR": (62040, 62199),
    "YSF2P25": (42300, 42399),
    "YSF2NXDN": (14030, 14199),
}

INSTANCES_FILENAME = "dgid-instances.json"
DGID_INI_SUBDIR = "dgid"

DEFAULT_BRIDGE_DEFAULTS: dict[str, dict[str, Any]] = {
    "YSF2DMR": {
        "targetTg": 314483,
        "startupPc": 0,
        "slot": 2,
        "remoteAddress": "3102.master.brandmeister.network",
        "remotePort": 62031,
        "tgUnlink": 4000,
        "enableWiresX": True,
    },
    "YSF2P25": {
        "targetTg": 10200,
        "startupPc": 0,
        "slot": 2,
        "remoteAddress": "127.0.0.1",
        "remotePort": 42020,
        "tgUnlink": 9999,
        "enableWiresX": True,
    },
    "YSF2NXDN": {
        "targetTg": 65000,
        "startupPc": 0,
        "slot": 2,
        "remoteAddress": "127.0.0.1",
        "remotePort": 14021,
        "tgUnlink": 9999,
        "enableWiresX": True,
    },
}

SERVICE_PREFIX_BY_TYPE: dict[str, str] = {
    "YSF2DMR": "multistar-ysf2dmr",
    "YSF2P25": "multistar-ysf2p25",
    "YSF2NXDN": "multistar-ysf2nxdn",
}

INI_PREFIX_BY_TYPE: dict[str, str] = {
    "YSF2DMR": "ysf2dmr",
    "YSF2P25": "ysf2p25",
    "YSF2NXDN": "ysf2nxdn",
}


def bridge_service_unit(route_type: str, dg_id: int) -> str | None:
    prefix = SERVICE_PREFIX_BY_TYPE.get(route_type)
    if not prefix or dg_id < 0 or dg_id > 99:
        return None
    return f"{prefix}@{dg_id:02d}.service"


def bridge_ini_filename(route_type: str, dg_id: int) -> str | None:
    prefix = INI_PREFIX_BY_TYPE.get(route_type)
    if not prefix or dg_id < 0 or dg_id > 99:
        return None
    return f"{prefix}-dgid{dg_id:02d}.ini"


def _atomic_write_secure(target: Path, content: str, mode: int = 0o640) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.tmp.{os.getpid()}")
    tmp.write_text(content, encoding="utf-8")
    try:
        os.chmod(tmp, mode)
    except OSError:
        pass
    os.replace(tmp, target)


def _read_ini(path: Path) -> configparser.ConfigParser:
    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str
    if path.is_file():
        try:
            parser.read(path, encoding="utf-8")
        except Exception:
            pass
    return parser


def _get_int(parser: configparser.ConfigParser, section: str, key: str, default: int = 0) -> int:
    try:
        raw = parser.get(section, key, fallback="").strip()
        if not raw:
            return default
        return int(raw)
    except ValueError:
        return default


def _get_bool(parser: configparser.ConfigParser, section: str, key: str, default: bool = False) -> bool:
    raw = parser.get(section, key, fallback="1" if default else "0").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _read_station_meta(config_dir: Path) -> dict[str, Any]:
    mmdvm = _read_ini(config_dir / "MMDVM.ini")
    dgid = _read_ini(config_dir / "DGIdGateway.ini")

    callsign = (
        mmdvm.get("General", "Callsign", fallback="").strip()
        or dgid.get("General", "Callsign", fallback="N0CALL").strip()
        or "N0CALL"
    )
    raw_id = (
        mmdvm.get("General", "Id", fallback="").strip()
        or dgid.get("General", "Id", fallback="1234567").strip()
        or "1234567"
    )
    digits = re.sub(r"\D", "", raw_id)
    base_dmr_id = digits[:7] if len(digits) >= 7 else (digits.ljust(7, "0") if digits else "1234567")

    return {
        "callsign": callsign,
        "baseDmrId": base_dmr_id,
        "rxFrequency": _get_int(mmdvm, "Info", "RXFrequency", 435000000),
        "txFrequency": _get_int(mmdvm, "Info", "TXFrequency", 435000000),
        "power": _get_int(mmdvm, "Info", "Power", 1),
        "latitude": mmdvm.get("Info", "Latitude", fallback="0.0").strip() or "0.0",
        "longitude": mmdvm.get("Info", "Longitude", fallback="0.0").strip() or "0.0",
        "height": _get_int(mmdvm, "Info", "Height", 0),
        "location": _sanitize_single_line(mmdvm.get("Info", "Location", fallback="MultiStarConsole"), 60),
        "description": _sanitize_single_line(
            mmdvm.get("Info", "Description", fallback=f"{callsign}_MultiStar"), 60
        ),
        "url": _sanitize_single_line(mmdvm.get("Info", "URL", fallback="https://multistar.local"), 80),
    }


def compute_divergent_freq(target_tg: int, used_freqs: set[int]) -> int:
    """Encode target talkgroup into the 435.xxxxxx MHz suffix per BrandMeister conflict avoidance."""
    base = 435_000_000 + (abs(int(target_tg)) % 999_999)
    candidate = base
    while candidate in used_freqs:
        candidate += 10
        if candidate > 439_999_990:
            candidate = 435_000_000 + ((candidate - 435_000_000) % 999_990)
    return candidate


def compute_unique_dmr_ssid(base_dmr_id: str, dg_id: int, used_ids: set[int]) -> int:
    """Append a 2-digit SSID (starting with DG-ID) to the 7-digit base DMR ID."""
    base7 = re.sub(r"\D", "", str(base_dmr_id))[:7].ljust(7, "0")
    start_suffix = max(1, min(99, dg_id if dg_id > 0 else 1))
    for offset in range(100):
        suffix = ((start_suffix - 1 + offset) % 99) + 1
        candidate = int(f"{base7}{suffix:02d}")
        if candidate not in used_ids:
            return candidate
    return int(f"{base7}{start_suffix:02d}")


def load_dgid_instances(config_dir: Path) -> dict[int, dict[str, Any]]:
    path = config_dir / INSTANCES_FILENAME
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return {}
        result: dict[int, dict[str, Any]] = {}
        for key, val in raw.items():
            if not str(key).isdigit() or not isinstance(val, dict):
                continue
            dg_id = int(key)
            if 0 <= dg_id <= 99:
                result[dg_id] = val
        return result
    except Exception:
        return {}


def save_dgid_instances(config_dir: Path, instances: dict[int, dict[str, Any]]) -> None:
    serializable = {str(k): v for k, v in sorted(instances.items(), key=lambda item: item[0])}
    _atomic_write_secure(
        config_dir / INSTANCES_FILENAME,
        json.dumps(serializable, indent=2, sort_keys=True) + "\n",
        mode=0o640,
    )


def sanitize_bridge_instance(
    dg_id: int,
    route_type: str,
    raw_cfg: dict[str, Any] | None,
    existing_cfg: dict[str, Any] | None,
    station_meta: dict[str, Any],
    fallback_outbound_port: int,
) -> dict[str, Any]:
    defaults = DEFAULT_BRIDGE_DEFAULTS[route_type]
    src = raw_cfg if isinstance(raw_cfg, dict) else {}
    prev = existing_cfg if isinstance(existing_cfg, dict) else {}

    def _int_field(key: str, default: int, lo: int, hi: int) -> int:
        val = src.get(key, prev.get(key, default))
        if isinstance(val, bool) or not isinstance(val, int):
            if isinstance(val, str) and val.strip().isdigit():
                val = int(val.strip())
            else:
                raise ValueError(f"DG-ID {dg_id} {key} must be an integer between {lo} and {hi}.")
        if val < lo or val > hi:
            raise ValueError(f"DG-ID {dg_id} {key} must be between {lo} and {hi}.")
        return val

    target_tg = _int_field("targetTg", defaults["targetTg"], 1, 16_777_215)
    startup_pc = _int_field("startupPc", defaults["startupPc"], 0, 1)
    slot = _int_field("slot", defaults["slot"], 1, 2)
    remote_port = _int_field("remotePort", defaults["remotePort"], 1, 65535)
    outbound_local = _int_field("outboundLocalPort", fallback_outbound_port, 1024, 65535)
    tg_unlink = _int_field("tgUnlink", defaults["tgUnlink"], 0, 16_777_215)

    default_dmr_id = int(f"{station_meta['baseDmrId']}{max(1, min(99, dg_id or 1)):02d}")
    dmr_id_with_ssid = _int_field("dmrIdWithSsid", default_dmr_id, 100000, 999_999_999)

    default_freq = 435_000_000 + (target_tg % 999_999)
    divergent_freq = _int_field("divergentFreqHz", default_freq, 144_000_000, 1_300_000_000)

    remote_address = str(src.get("remoteAddress") or prev.get("remoteAddress") or defaults["remoteAddress"]).strip()
    if not HOST_RE.match(remote_address):
        raise ValueError(f"DG-ID {dg_id} invalid remoteAddress '{remote_address}'.")

    # Preserve existing password unless explicitly updated or cleared
    if src.get("clearPassword") is True:
        password = ""
    elif isinstance(src.get("password"), str) and src.get("password") != "":
        password = _sanitize_single_line(src.get("password"), 128).replace('"', "")
    else:
        password = str(prev.get("password") or "")

    enable_wiresx = bool(src.get("enableWiresX", prev.get("enableWiresX", defaults["enableWiresX"])))

    return {
        "dgId": dg_id,
        "type": route_type,
        "targetTg": target_tg,
        "startupPc": startup_pc,
        "slot": slot,
        "dmrIdWithSsid": dmr_id_with_ssid,
        "divergentFreqHz": divergent_freq,
        "remoteAddress": remote_address,
        "remotePort": remote_port,
        "outboundLocalPort": outbound_local,
        "password": password,
        "enableWiresX": enable_wiresx,
        "tgUnlink": tg_unlink,
    }


def render_bridge_ini(
    route: dict[str, Any],
    instance: dict[str, Any],
    station_meta: dict[str, Any],
    *,
    mask_password: bool = False,
) -> str:
    dg_id = int(route["dgId"])
    route_type = str(route["type"])
    target_tg = int(instance["targetTg"])
    freq = int(instance["divergentFreqHz"])
    callsign = station_meta["callsign"]
    # Handshake per guide Step 2:
    # DGIdGateway Port (TX out) === Bridge LocalPort
    # DGIdGateway Local (RX in) === Bridge DstPort
    bridge_local_port = int(route["port"])
    bridge_dst_port = int(route["local"])
    enable_wiresx = 1 if instance.get("enableWiresX", True) else 0
    raw_password = str(instance.get("password") or "")
    display_password = "********" if (mask_password and raw_password) else raw_password

    common_info = [
        "[Info]",
        f"; Divergent frequency encodes TG {target_tg} to prevent BrandMeister duplicate-repeater collisions",
        f"RXFrequency={freq}",
        f"TXFrequency={freq}",
        f"Power={station_meta['power']}",
        f"Latitude={station_meta['latitude']}",
        f"Longitude={station_meta['longitude']}",
        f"Height={station_meta['height']}",
        f'Location="{station_meta["location"]}"',
        f"Description={station_meta['description']}_DG{dg_id:02d}",
        f"URL={station_meta['url']}",
        "",
        "[YSF Network]",
        f"Callsign={callsign}",
        "Suffix=Y",
        "DstAddress=127.0.0.1",
        f"DstPort={bridge_dst_port}",
        "LocalAddress=127.0.0.1",
        f"LocalPort={bridge_local_port}",
        f"EnableWiresX={enable_wiresx}",
        "RemoteGateway=0",
        "HangTime=1000",
        "WiresXMakeUpper=1",
        "Daemon=0",
        "",
    ]

    if route_type == "YSF2DMR":
        lines = common_info + [
            "[DMR Network]",
            f"Id={int(instance['dmrIdWithSsid'])}",
            f"StartupDstId={target_tg}",
            f"StartupPC={int(instance.get('startupPc', 0))}",
            f"Slot={int(instance.get('slot', 2))}",
            f"Address={instance['remoteAddress']}",
            f"Port={int(instance['remotePort'])}",
            "Jitter=500",
            "EnableUnlink=1",
            f"TGUnlink={int(instance.get('tgUnlink', 4000))}",
            "PCUnlink=0",
            f"Local={int(instance['outboundLocalPort'])}",
            f'Password="{display_password}"',
            "TGListFile=/etc/mmdvmhost/TGList_BM.txt",
            "Debug=0",
            "",
            "[DMR Id Lookup]",
            "File=/etc/mmdvmhost/DMRIds.dat",
            "Time=24",
            "DropUnknown=0",
            "",
            "[Log]",
            "DisplayLevel=1",
            "FileLevel=1",
            "FilePath=/var/log/mmdvm",
            f"FileRoot=YSF2DMR-DG{dg_id:02d}",
        ]
        return "\n".join(lines) + "\n"

    if route_type == "YSF2P25":
        lines = common_info + [
            "[P25 Network]",
            f"Id={int(instance['dmrIdWithSsid'])}",
            f"StartupDstId={target_tg}",
            f"DstAddress={instance['remoteAddress']}",
            f"DstPort={int(instance['remotePort'])}",
            "LocalAddress=127.0.0.1",
            f"LocalPort={int(instance['outboundLocalPort'])}",
            "Debug=0",
            "",
            "[DMR Id Lookup]",
            "File=/etc/mmdvmhost/DMRIds.dat",
            "Time=24",
            "DropUnknown=0",
            "",
            "[Log]",
            "DisplayLevel=1",
            "FileLevel=1",
            "FilePath=/var/log/mmdvm",
            f"FileRoot=YSF2P25-DG{dg_id:02d}",
        ]
        return "\n".join(lines) + "\n"

    # YSF2NXDN
    lines = common_info + [
        "[NXDN Network]",
        f"Id={int(instance['dmrIdWithSsid']) % 65535 or 1}",
        f"StartupDstId={target_tg}",
        f"DstAddress={instance['remoteAddress']}",
        f"DstPort={int(instance['remotePort'])}",
        "LocalAddress=127.0.0.1",
        f"LocalPort={int(instance['outboundLocalPort'])}",
        "Debug=0",
        "",
        "[NXDN Id Lookup]",
        "File=/etc/mmdvmhost/NXDN.csv",
        "Time=24",
        "DropUnknown=0",
        "",
        "[Log]",
        "DisplayLevel=1",
        "FileLevel=1",
        "FilePath=/var/log/mmdvm",
        f"FileRoot=YSF2NXDN-DG{dg_id:02d}",
    ]
    return "\n".join(lines) + "\n"


def generate_bridge_ini_files(
    config_dir: Path,
    routes: list[dict[str, Any]],
    instances: dict[int, dict[str, Any]],
) -> list[str]:
    """Write all per-DG-ID bridge INI files and prune obsolete files from config_dir/dgid."""
    dgid_dir = config_dir / DGID_INI_SUBDIR
    dgid_dir.mkdir(parents=True, exist_ok=True)
    station_meta = _read_station_meta(config_dir)

    active_filenames: set[str] = set()
    written_paths: list[str] = []

    for route in routes:
        route_type = str(route.get("type") or "")
        dg_id = int(route["dgId"])
        if route_type not in DGID_BRIDGE_TYPES:
            continue
        inst = instances.get(dg_id)
        if not inst:
            continue
        fname = bridge_ini_filename(route_type, dg_id)
        if not fname:
            continue
        content = render_bridge_ini(route, inst, station_meta, mask_password=False)
        target = dgid_dir / fname
        _atomic_write_secure(target, content, mode=0o640)
        active_filenames.add(fname)
        written_paths.append(str(target))

    # Clean up deleted/changed bridge INI files safely inside dgid_dir
    for existing in dgid_dir.glob("ysf2*-dgid*.ini"):
        if existing.name not in active_filenames:
            try:
                existing.unlink()
            except OSError:
                pass

    return written_paths


def read_global_crossmode_conflicts(config_dir: Path) -> list[dict[str, Any]]:
    """Step 1 conflict guard: detect enabled global YSF2DMR/YSF2P25/YSF2NXDN bridges in CrossMode.ini."""
    cm = _read_ini(config_dir / "CrossMode.ini")
    conflicts: list[dict[str, Any]] = []
    for section, port_key in (
        ("YSF2DMR", "DMRNetworkLocal"),
        ("YSF2P25", "P25LocalPort"),
        ("YSF2NXDN", "NXDNLocalPort"),
    ):
        if cm.has_section(section) and _get_bool(cm, section, "Enable", False):
            conflicts.append(
                {
                    "section": section,
                    "localPort": _get_int(cm, section, port_key, 0),
                    "reason": (
                        f"Global CrossMode.ini [{section}] is enabled. Disable it so it does not "
                        f"conflict with DGIdGateway per-channel bridge routing."
                    ),
                }
            )
    return conflicts


def disable_conflicting_global_crossmodes(config_dir: Path) -> list[str]:
    """Set Enable=0 on global [YSF2DMR], [YSF2P25], and [YSF2NXDN] in CrossMode.ini."""
    cm_path = config_dir / "CrossMode.ini"
    if not cm_path.is_file():
        return []
    cm = _read_ini(cm_path)
    updates: dict[str, dict[str, str]] = {}
    disabled: list[str] = []
    for section in DGID_BRIDGE_TYPES:
        if cm.has_section(section) and _get_bool(cm, section, "Enable", False):
            updates[section] = {"Enable": "0"}
            disabled.append(section)
    if updates:
        _patch_ini_keys(cm_path, updates)
    return disabled


def _collect_all_bound_ports(
    config_dir: Path,
    routes: list[dict[str, Any]],
    instances: dict[int, dict[str, Any]],
    parrot_port: int,
    routing_mode: str,
    ysf_gateway_running: bool | None = None,
) -> tuple[list[dict[str, Any]], set[int]]:
    """
    Build the complete UDP port ledger across all MMDVM & YSF cross-mode services.
    Every entry has:
      port, protocol, service, category, key, direction ('bind'|'peer'),
      dgId (optional), pairWith (optional), detail, active (bool)
    """
    ledger: list[dict[str, Any]] = []

    def add(
        port: int,
        service: str,
        category: str,
        key: str,
        direction: str,
        detail: str,
        *,
        dg_id: int | None = None,
        pair_with: int | None = None,
        active: bool = True,
    ) -> None:
        if port <= 0:
            return
        ledger.append(
            {
                "port": port,
                "protocol": "UDP",
                "service": service,
                "category": category,
                "key": key,
                "direction": direction,
                "dgId": dg_id,
                "pairWith": pair_with,
                "detail": detail,
                "active": active,
            }
        )

    mmdvm = _read_ini(config_dir / "MMDVM.ini")
    ysf = _read_ini(config_dir / "YSFGateway.ini")
    p25 = _read_ini(config_dir / "P25Gateway.ini")
    nxdn = _read_ini(config_dir / "NXDNGateway.ini")
    dgid = _read_ini(config_dir / "DGIdGateway.ini")
    cm = _read_ini(config_dir / "CrossMode.ini")

    # 1. MMDVMHost local sockets
    ysf_net_enabled = _get_bool(mmdvm, "System Fusion Network", "Enable", True)
    mmdvm_ysf_local = _get_int(mmdvm, "System Fusion Network", "LocalPort", 3200)
    mmdvm_ysf_gw = _get_int(mmdvm, "System Fusion Network", "GatewayPort", 4200)
    add(
        mmdvm_ysf_local,
        "MMDVMHost",
        "core",
        "System Fusion Network.LocalPort",
        "bind",
        f"YSF radio RX from front-end (pairs with {mmdvm_ysf_gw})",
        pair_with=mmdvm_ysf_gw,
        active=ysf_net_enabled,
    )
    if _get_bool(mmdvm, "DMR Network", "Enable", False):
        add(
            _get_int(mmdvm, "DMR Network", "Local", 62032),
            "MMDVMHost",
            "core",
            "DMR Network.Local",
            "bind",
            "Native MMDVMHost DMR outbound local port",
            active=True,
        )
    if _get_bool(mmdvm, "P25 Network", "Enable", False):
        add(
            _get_int(mmdvm, "P25 Network", "LocalPort", 32010),
            "MMDVMHost",
            "core",
            "P25 Network.LocalPort",
            "bind",
            "Native MMDVMHost P25 loopback RX",
            active=True,
        )
    if _get_bool(mmdvm, "NXDN Network", "Enable", False):
        add(
            _get_int(mmdvm, "NXDN Network", "LocalPort", 14020),
            "MMDVMHost",
            "core",
            "NXDN Network.LocalPort",
            "bind",
            "Native MMDVMHost NXDN loopback RX",
            active=True,
        )

    # 2. YSFGateway
    ysf_active = (routing_mode == "ysfgateway") if ysf_gateway_running is None else bool(ysf_gateway_running)
    ysf_local = _get_int(ysf, "General", "LocalPort", 4200)
    ysf_rpt = _get_int(ysf, "General", "RptPort", 3200)
    ysf_net = _get_int(ysf, "Network", "Port", 42000)
    add(
        ysf_local,
        "YSFGateway",
        "ysf",
        "General.LocalPort",
        "bind",
        "Chained behind DG-ID 0" if routing_mode == "dgidgateway" else "Direct MMDVMHost YSF front-end",
        pair_with=ysf_rpt,
        active=ysf_active,
    )
    add(
        ysf_net,
        "YSFGateway",
        "ysf",
        "Network.Port",
        "bind",
        "YSF reflector outbound/inbound UDP socket",
        active=ysf_active,
    )
    if _get_bool(ysf, "Remote Commands", "Enable", False):
        add(
            _get_int(ysf, "Remote Commands", "Port", 6073),
            "YSFGateway",
            "ysf",
            "Remote Commands.Port",
            "bind",
            "YSFGateway remote control socket",
            active=ysf_active,
        )

    # 3. YSFParrot
    add(
        parrot_port,
        "YSFParrot",
        "parrot",
        "YSFPARROT_PORT",
        "bind",
        "Local C4FM voice echo server",
        active=True,
    )

    # 4. P25Gateway & NXDNGateway
    add(
        _get_int(p25, "General", "LocalPort", 42020),
        "P25Gateway",
        "p25",
        "General.LocalPort",
        "bind",
        "P25Gateway local repeater/bridge intake",
        pair_with=_get_int(p25, "General", "RptPort", 32010),
        active=True,
    )
    add(
        _get_int(p25, "Network", "Port", 42010),
        "P25Gateway",
        "p25",
        "Network.Port",
        "bind",
        "P25 reflector WAN UDP socket",
        active=True,
    )
    add(
        _get_int(nxdn, "General", "LocalPort", 14021),
        "NXDNGateway",
        "nxdn",
        "General.LocalPort",
        "bind",
        "NXDNGateway local repeater/bridge intake",
        pair_with=_get_int(nxdn, "General", "RptPort", 14020),
        active=True,
    )
    add(
        _get_int(nxdn, "Network", "Port", 14050),
        "NXDNGateway",
        "nxdn",
        "Network.Port",
        "bind",
        "NXDN reflector WAN UDP socket",
        active=True,
    )

    # 5. Global CrossMode.ini (only if enabled)
    for sec, key, cat in (
        ("YSF2DMR", "DMRNetworkLocal", "crossmode"),
        ("DMR2YSF", "YSFLocalPort", "crossmode"),
        ("YSF2P25", "P25LocalPort", "crossmode"),
        ("YSF2NXDN", "NXDNLocalPort", "crossmode"),
        ("DMR2NXDN", "NXDNLocalPort", "crossmode"),
    ):
        if cm.has_section(sec) and _get_bool(cm, sec, "Enable", False):
            add(
                _get_int(cm, sec, key, 0),
                f"CrossMode:{sec}",
                cat,
                f"{sec}.{key}",
                "bind",
                f"Global CrossMode.ini [{sec}] bridge socket",
                active=True,
            )

    # 6. DGIdGateway front-end + every route + per-DG-ID bridge daemon
    dgid_active = routing_mode == "dgidgateway"
    dgid_local = _get_int(dgid, "General", "LocalPort", 4200)
    dgid_rpt = _get_int(dgid, "General", "RptPort", 3200)
    add(
        dgid_local,
        "DGIdGateway",
        "dgid",
        "General.LocalPort",
        "bind",
        "DG-ID multiplexer front-end from MMDVMHost",
        pair_with=dgid_rpt,
        active=dgid_active,
    )

    for route in routes:
        dg_id = int(route["dgId"])
        r_type = str(route["type"])
        r_port = int(route["port"])
        r_local = int(route["local"])

        # DGIdGateway always binds Local= to receive replies for this DG-ID
        add(
            r_local,
            f"DGIdGateway [DGId={dg_id}]",
            "dgid",
            f"DGId={dg_id}.Local",
            "bind",
            f"RX loopback from {r_type} (pairs with TX {r_port})",
            dg_id=dg_id,
            pair_with=r_port,
            active=dgid_active,
        )

        # If this route is a managed per-DG-ID bridge daemon, it binds BOTH:
        #   1. [YSF Network] LocalPort === DGIdGateway Port (r_port)
        #   2. Outbound mode local UDP port (DMR/P25/NXDN)
        if r_type in DGID_BRIDGE_TYPES:
            inst = instances.get(dg_id)
            tg_label = f"TG {inst['targetTg']}" if inst else "unconfigured"
            unit_label = f"{r_type}@{dg_id:02d}"
            cat = "dmr" if r_type == "YSF2DMR" else ("p25" if r_type == "YSF2P25" else "nxdn")
            add(
                r_port,
                unit_label,
                cat,
                "YSF Network.LocalPort",
                "bind",
                f"YSF loopback intake from DGId={dg_id} ({tg_label})",
                dg_id=dg_id,
                pair_with=r_local,
                active=dgid_active,
            )
            if inst:
                out_port = int(inst.get("outboundLocalPort", 0))
                out_key = (
                    "DMR Network.Local"
                    if r_type == "YSF2DMR"
                    else ("P25 Network.LocalPort" if r_type == "YSF2P25" else "NXDN Network.LocalPort")
                )
                add(
                    out_port,
                    unit_label,
                    cat,
                    out_key,
                    "bind",
                    f"Outbound {r_type[4:]} socket -> {inst.get('remoteAddress')}:{inst.get('remotePort')} ({tg_label})",
                    dg_id=dg_id,
                    pair_with=int(inst.get("remotePort", 0)),
                    active=dgid_active,
                )

    bound_ports = {e["port"] for e in ledger if e["direction"] == "bind"}
    ledger.sort(key=lambda e: (e["port"], e["service"]))
    return ledger, bound_ports


def build_port_broker_summary(
    config_dir: Path,
    routes: list[dict[str, Any]],
    instances: dict[int, dict[str, Any]],
    parrot_port: int,
    routing_mode: str,
    ysf_gateway_running: bool | None = None,
) -> dict[str, Any]:
    ledger, _ = _collect_all_bound_ports(
        config_dir, routes, instances, parrot_port, routing_mode, ysf_gateway_running=ysf_gateway_running
    )
    collisions: list[dict[str, Any]] = []

    # 1. Detect duplicate local UDP port bindings across active services
    by_port: dict[int, list[dict[str, Any]]] = {}
    for entry in ledger:
        if entry["direction"] == "bind" and entry["active"]:
            by_port.setdefault(entry["port"], []).append(entry)

    for port, entries in sorted(by_port.items()):
        if len(entries) > 1:
            services = [e["service"] for e in entries]
            dg_ids = sorted({e["dgId"] for e in entries if e["dgId"] is not None})
            collisions.append(
                {
                    "id": f"port-{port}",
                    "severity": "critical",
                    "kind": "port_collision",
                    "port": port,
                    "dgIds": dg_ids,
                    "services": services,
                    "message": f"UDP port {port} is bound by multiple active services: {', '.join(services)}.",
                    "fixHint": "Click 'Auto-Fix Collisions' to assign a clean loopback or outbound UDP port.",
                }
            )

    # 2. Detect self-loopback routes (Port == Local)
    for route in routes:
        if int(route["port"]) == int(route["local"]):
            collisions.append(
                {
                    "id": f"selfloop-{route['dgId']}",
                    "severity": "critical",
                    "kind": "loopback_mismatch",
                    "port": int(route["port"]),
                    "dgIds": [int(route["dgId"])],
                    "services": [f"DGIdGateway [DGId={route['dgId']}]"],
                    "message": f"DG-ID {route['dgId']} uses the same UDP port ({route['port']}) for both Port (TX) and Local (RX).",
                    "fixHint": "Port and Local must be distinct UDP ports so DGIdGateway and the target bridge do not deadlock.",
                }
            )

    # 3. Detect BrandMeister multi-instance collisions (duplicate DMR ID+SSID or divergent frequency)
    dmr_routes = [r for r in routes if r.get("type") == "YSF2DMR" and int(r["dgId"]) in instances]
    dmr_id_map: dict[int, list[int]] = {}
    freq_map: dict[int, list[int]] = {}

    for r in dmr_routes:
        dg_id = int(r["dgId"])
        inst = instances[dg_id]
        dmr_id = int(inst.get("dmrIdWithSsid", 0))
        freq = int(inst.get("divergentFreqHz", 0))
        dmr_id_map.setdefault(dmr_id, []).append(dg_id)
        freq_map.setdefault(freq, []).append(dg_id)

        if len(dmr_routes) > 1 and dmr_id < 100_000_000:
            collisions.append(
                {
                    "id": f"bm-ssid-len-{dg_id}",
                    "severity": "warning",
                    "kind": "brandmeister_ssid",
                    "dgIds": [dg_id],
                    "services": [f"YSF2DMR@{dg_id:02d}"],
                    "message": (
                        f"DG-ID {dg_id} uses a 7-digit DMR ID ({dmr_id}) without a 2-digit SSID while multiple "
                        "YSF2DMR instances are active."
                    ),
                    "fixHint": "Append a unique 2-digit SSID (9 digits total) so BrandMeister treats each bridge as a distinct hotspot.",
                }
            )

    for dmr_id, dg_ids in sorted(dmr_id_map.items()):
        if len(dg_ids) > 1:
            collisions.append(
                {
                    "id": f"bm-id-{dmr_id}",
                    "severity": "critical",
                    "kind": "brandmeister_id",
                    "dgIds": dg_ids,
                    "services": [f"YSF2DMR@{d:02d}" for d in dg_ids],
                    "message": (
                        f"Duplicate BrandMeister DMR ID {dmr_id} shared by DG-IDs {', '.join(map(str, dg_ids))}. "
                        "BrandMeister will reject connections with 'Repeater ID has wrong configuration'."
                    ),
                    "fixHint": "Click 'Auto-Fix Collisions' to assign each YSF2DMR channel a unique 9-digit DMR ID + SSID.",
                }
            )

    for freq, dg_ids in sorted(freq_map.items()):
        if len(dg_ids) > 1:
            collisions.append(
                {
                    "id": f"bm-freq-{freq}",
                    "severity": "critical",
                    "kind": "brandmeister_freq",
                    "dgIds": dg_ids,
                    "services": [f"YSF2DMR@{d:02d}" for d in dg_ids],
                    "message": (
                        f"Duplicate BrandMeister RX/TX frequency ({freq} Hz) across DG-IDs {', '.join(map(str, dg_ids))}."
                    ),
                    "fixHint": "Encode each instance's Target TG into the frequency suffix (435000000 + TG) via 'Auto-Fix Collisions'.",
                }
            )

    # 4. Step 1 Conflict Guard: global CrossMode.ini enabled while DG-ID bridges exist
    global_cm_conflicts = read_global_crossmode_conflicts(config_dir)
    if global_cm_conflicts and (routing_mode == "dgidgateway" or any(r["type"] in DGID_BRIDGE_TYPES for r in routes)):
        for item in global_cm_conflicts:
            collisions.append(
                {
                    "id": f"crossmode-{item['section']}",
                    "severity": "warning",
                    "kind": "global_crossmode",
                    "port": item["localPort"] or None,
                    "dgIds": [],
                    "services": [f"CrossMode:{item['section']}"],
                    "message": item["reason"],
                    "fixHint": "Click 'Disable Global Cross-Modes' so DGIdGateway exclusively owns YSF bridge routing.",
                }
            )

    # 5. Compute YCS Network Options string (e.g. "0;10;11;99;")
    sorted_dgids = sorted({int(r["dgId"]) for r in routes})
    ycs_options = ";".join(str(d) for d in sorted_dgids) + (";" if sorted_dgids else "")

    # 6. Pool utilization stats
    used_bind_ports = {e["port"] for e in ledger if e["direction"] == "bind"}

    def _pool_stats(name: str, lo: int, hi: int) -> dict[str, Any]:
        total = hi - lo + 1
        used = sum(1 for p in used_bind_ports if lo <= p <= hi)
        return {"name": name, "start": lo, "end": hi, "used": used, "total": total}

    pools = [
        _pool_stats("DG-ID Loopback Pairs", LOOPBACK_POOL[0], LOOPBACK_POOL[1]),
        _pool_stats("YSF2DMR Outbound", OUTBOUND_POOLS["YSF2DMR"][0], OUTBOUND_POOLS["YSF2DMR"][1]),
        _pool_stats("YSF2P25 Outbound", OUTBOUND_POOLS["YSF2P25"][0], OUTBOUND_POOLS["YSF2P25"][1]),
        _pool_stats("YSF2NXDN Outbound", OUTBOUND_POOLS["YSF2NXDN"][0], OUTBOUND_POOLS["YSF2NXDN"][1]),
    ]

    return {
        "ledger": ledger,
        "collisions": collisions,
        "collisionCount": len(collisions),
        "criticalCount": sum(1 for c in collisions if c["severity"] == "critical"),
        "ycsOptions": ycs_options,
        "globalCrossModeConflicts": global_cm_conflicts,
        "pools": pools,
    }


def _find_free_loopback_pair(reserved: set[int]) -> tuple[int, int]:
    lo, hi = LOOPBACK_POOL
    p = lo
    while p + 1 <= hi:
        if p not in reserved and (p + 1) not in reserved:
            reserved.add(p)
            reserved.add(p + 1)
            return p, p + 1
        p += 2
    # Fallback scan odd alignments
    for a in range(lo, hi):
        if a not in reserved and (a + 1) not in reserved:
            reserved.add(a)
            reserved.add(a + 1)
            return a, a + 1
    raise ValueError("No free UDP loopback port pairs remain in 42030-42299.")


def _find_free_single_port(pool: tuple[int, int], reserved: set[int]) -> int:
    lo, hi = pool
    for port in range(lo, hi + 1):
        if port not in reserved:
            reserved.add(port)
            return port
    raise ValueError(f"No free UDP ports remain in pool {lo}-{hi}.")


def allocate_route_resources(
    config_dir: Path,
    routes: list[dict[str, Any]],
    instances: dict[int, dict[str, Any]],
    parrot_port: int,
    routing_mode: str,
    route_type: str,
    preferred_dgid: int | None = None,
    target_tg: int | None = None,
) -> dict[str, Any]:
    """Allocate a completely collision-free DG-ID route + optional bridge instance config."""
    used_dgids = {int(r["dgId"]) for r in routes}
    if preferred_dgid is not None and 0 <= preferred_dgid <= 99 and preferred_dgid not in used_dgids:
        dg_id = preferred_dgid
    elif route_type == "Gateway" and 0 not in used_dgids:
        dg_id = 0
    elif route_type == "Parrot" and 99 not in used_dgids:
        dg_id = 99
    else:
        start = 10 if route_type in DGID_BRIDGE_TYPES else 1
        dg_id = next((d for d in range(start, 100) if d not in used_dgids), None)
        if dg_id is None:
            dg_id = next((d for d in range(0, 100) if d not in used_dgids), None)
        if dg_id is None:
            raise ValueError("All 100 DG-ID channels (0-99) are already allocated.")

    _, reserved = _collect_all_bound_ports(config_dir, routes, instances, parrot_port, routing_mode)
    # Also reserve any TX ports already referenced by existing routes
    for r in routes:
        reserved.add(int(r["port"]))
        reserved.add(int(r["local"]))
    reserved.update({3200, 4200, 42000, 42010, 42011, 42012, 42020, 42025, 42026, 14020, 14021, 14050})

    station_meta = _read_station_meta(config_dir)

    if route_type == "Gateway":
        port, local = (42025, 42026)
        if 42025 in {int(r["local"]) for r in routes} or 42026 in {int(r["local"]) for r in routes}:
            port, local = _find_free_loopback_pair(reserved)
        return {
            "route": {
                "dgId": dg_id,
                "type": "Gateway",
                "static": True,
                "address": "127.0.0.1",
                "port": port,
                "local": local,
                "rfHangTime": 120,
                "netHangTime": 60,
                "debug": False,
                "comment": "Default chained YSFGateway (WIRES-X & YSF reflectors)",
            },
            "bridgeConfig": None,
        }

    if route_type == "Parrot":
        local = 42013 if 42013 not in reserved else _find_free_single_port(LOOPBACK_POOL, reserved)
        return {
            "route": {
                "dgId": dg_id,
                "type": "Parrot",
                "static": False,
                "address": "127.0.0.1",
                "port": parrot_port,
                "local": local,
                "rfHangTime": 30,
                "netHangTime": 30,
                "debug": False,
                "comment": "Local YSFParrot audio echo test",
            },
            "bridgeConfig": None,
        }

    if route_type in DGID_BRIDGE_TYPES:
        port, local = _find_free_loopback_pair(reserved)
        outbound = _find_free_single_port(OUTBOUND_POOLS[route_type], reserved)
        defaults = DEFAULT_BRIDGE_DEFAULTS[route_type]
        tg = int(target_tg) if (isinstance(target_tg, int) and target_tg > 0) else int(defaults["targetTg"])

        used_dmr_ids = {int(i.get("dmrIdWithSsid", 0)) for i in instances.values()}
        used_freqs = {int(i.get("divergentFreqHz", 0)) for i in instances.values()}
        dmr_id = compute_unique_dmr_ssid(station_meta["baseDmrId"], dg_id, used_dmr_ids)
        freq_hz = compute_divergent_freq(tg, used_freqs)

        # Reuse existing BrandMeister password from another YSF2DMR route if available (convenience, still masked in API)
        inherited_pw = ""
        if route_type == "YSF2DMR":
            for existing in instances.values():
                if existing.get("type") == "YSF2DMR" and existing.get("password"):
                    inherited_pw = str(existing["password"])
                    break

        bridge_cfg = {
            "dgId": dg_id,
            "type": route_type,
            "targetTg": tg,
            "startupPc": defaults["startupPc"],
            "slot": defaults["slot"],
            "dmrIdWithSsid": dmr_id,
            "divergentFreqHz": freq_hz,
            "remoteAddress": defaults["remoteAddress"],
            "remotePort": defaults["remotePort"],
            "outboundLocalPort": outbound,
            "password": inherited_pw,
            "enableWiresX": True,
            "tgUnlink": defaults["tgUnlink"],
        }
        mode_label = route_type[4:]
        return {
            "route": {
                "dgId": dg_id,
                "type": route_type,
                "static": False,
                "address": "127.0.0.1",
                "port": port,
                "local": local,
                "rfHangTime": 120,
                "netHangTime": 60,
                "debug": False,
                "comment": f"{route_type} -> {mode_label} TG {tg}",
            },
            "bridgeConfig": bridge_cfg,
        }

    # Direct YSF / FCS / IMRS reflector
    local = _find_free_single_port(LOOPBACK_POOL, reserved)
    return {
        "route": {
            "dgId": dg_id,
            "type": route_type,
            "static": False,
            "address": "127.0.0.1",
            "port": 42000,
            "local": local,
            "rfHangTime": 120,
            "netHangTime": 60,
            "debug": False,
            "comment": f"Direct {route_type} Reflector",
        },
        "bridgeConfig": None,
    }


def rebalance_all_routes(
    config_dir: Path,
    routes: list[dict[str, Any]],
    instances: dict[int, dict[str, Any]],
    parrot_port: int,
) -> tuple[list[dict[str, Any]], dict[int, dict[str, Any]], list[str]]:
    """
    Resolve all UDP port, BrandMeister DMR SSID, and divergent frequency collisions in place.
    Preserves non-colliding assignments so healthy routes stay untouched.
    """
    station_meta = _read_station_meta(config_dir)
    changes: list[str] = []

    # Reserve fixed non-DGId host ports so routes never collide with them
    mmdvm = _read_ini(config_dir / "MMDVM.ini")
    ysf = _read_ini(config_dir / "YSFGateway.ini")
    p25 = _read_ini(config_dir / "P25Gateway.ini")
    nxdn = _read_ini(config_dir / "NXDNGateway.ini")

    reserved: set[int] = {
        _get_int(mmdvm, "System Fusion Network", "LocalPort", 3200),
        4200,
        _get_int(ysf, "Network", "Port", 42000),
        parrot_port,
        _get_int(p25, "General", "LocalPort", 42020),
        _get_int(p25, "Network", "Port", 42010),
        _get_int(nxdn, "General", "LocalPort", 14021),
        _get_int(nxdn, "Network", "Port", 14050),
    }
    if _get_bool(mmdvm, "DMR Network", "Enable", False):
        reserved.add(_get_int(mmdvm, "DMR Network", "Local", 62032))

    used_dmr_ids: set[int] = set()
    used_freqs: set[int] = set()

    new_routes: list[dict[str, Any]] = []
    new_instances: dict[int, dict[str, Any]] = {}

    for r in sorted(routes, key=lambda x: int(x["dgId"])):
        route = dict(r)
        dg_id = int(route["dgId"])
        r_type = str(route["type"])
        r_port = int(route["port"])
        r_local = int(route["local"])

        if r_type == "Gateway":
            if r_port == r_local or r_local in reserved or r_port in reserved:
                old = (r_port, r_local)
                if 42025 not in reserved and 42026 not in reserved:
                    r_port, r_local = 42025, 42026
                    reserved.update({42025, 42026})
                else:
                    r_port, r_local = _find_free_loopback_pair(reserved)
                changes.append(f"DG-ID {dg_id} (Gateway): moved loopback {old[0]}/{old[1]} -> {r_port}/{r_local}")
            else:
                reserved.update({r_port, r_local})
            route["port"] = r_port
            route["local"] = r_local
            new_routes.append(route)
            continue

        if r_type == "Parrot":
            if r_port != parrot_port:
                changes.append(f"DG-ID {dg_id} (Parrot): synced TX port {r_port} -> {parrot_port}")
                r_port = parrot_port
            if r_local in reserved or r_local == r_port:
                old_local = r_local
                r_local = 42013 if (42013 not in reserved and 42013 != r_port) else _find_free_single_port(LOOPBACK_POOL, reserved)
                reserved.add(r_local)
                changes.append(f"DG-ID {dg_id} (Parrot): moved RX Local {old_local} -> {r_local}")
            else:
                reserved.add(r_local)
            route["port"] = r_port
            route["local"] = r_local
            new_routes.append(route)
            continue

        if r_type in DGID_BRIDGE_TYPES:
            if r_port == r_local or r_port in reserved or r_local in reserved:
                old = (r_port, r_local)
                r_port, r_local = _find_free_loopback_pair(reserved)
                changes.append(f"DG-ID {dg_id} ({r_type}): moved loopback {old[0]}/{old[1]} -> {r_port}/{r_local}")
            else:
                reserved.update({r_port, r_local})
            route["port"] = r_port
            route["local"] = r_local

            existing = instances.get(dg_id)
            fallback_out = _find_free_single_port(OUTBOUND_POOLS[r_type], set(reserved))
            inst = sanitize_bridge_instance(dg_id, r_type, existing, existing, station_meta, fallback_out)

            # Ensure outbound local port is unique
            out_port = int(inst["outboundLocalPort"])
            if out_port in reserved:
                old_out = out_port
                out_port = _find_free_single_port(OUTBOUND_POOLS[r_type], reserved)
                inst["outboundLocalPort"] = out_port
                changes.append(f"DG-ID {dg_id} ({r_type}): moved outbound local UDP {old_out} -> {out_port}")
            else:
                reserved.add(out_port)

            # BrandMeister uniqueness for YSF2DMR
            if r_type == "YSF2DMR":
                dmr_id = int(inst["dmrIdWithSsid"])
                if dmr_id in used_dmr_ids or dmr_id < 100_000_000:
                    old_id = dmr_id
                    dmr_id = compute_unique_dmr_ssid(station_meta["baseDmrId"], dg_id, used_dmr_ids)
                    inst["dmrIdWithSsid"] = dmr_id
                    changes.append(f"DG-ID {dg_id} (YSF2DMR): assigned unique 9-digit DMR SSID {old_id} -> {dmr_id}")
                used_dmr_ids.add(dmr_id)

                freq = int(inst["divergentFreqHz"])
                if freq in used_freqs:
                    old_freq = freq
                    freq = compute_divergent_freq(int(inst["targetTg"]), used_freqs)
                    inst["divergentFreqHz"] = freq
                    changes.append(f"DG-ID {dg_id} (YSF2DMR): assigned divergent BM frequency {old_freq} -> {freq} Hz")
                used_freqs.add(freq)

            new_instances[dg_id] = inst
            new_routes.append(route)
            continue

        # Direct YSF / FCS / IMRS
        if r_local in reserved or r_local == r_port:
            old_local = r_local
            r_local = _find_free_single_port(LOOPBACK_POOL, reserved)
            changes.append(f"DG-ID {dg_id} ({r_type}): moved RX Local {old_local} -> {r_local}")
        else:
            reserved.add(r_local)
        route["local"] = r_local
        new_routes.append(route)

    return new_routes, new_instances, changes


def public_bridge_payload(
    route: dict[str, Any],
    instance: dict[str, Any],
    config_dir: Path,
    station_meta: dict[str, Any],
    *,
    service_running: bool = False,
    service_state: str = "inactive",
) -> dict[str, Any]:
    """Build browser-safe bridge metadata (never returning plaintext BrandMeister passwords)."""
    dg_id = int(route["dgId"])
    route_type = str(route["type"])
    fname = bridge_ini_filename(route_type, dg_id) or ""
    ini_path = str((config_dir / DGID_INI_SUBDIR / fname)) if fname else ""
    unit = bridge_service_unit(route_type, dg_id) or ""

    return {
        "dgId": dg_id,
        "type": route_type,
        "targetTg": int(instance["targetTg"]),
        "startupPc": int(instance.get("startupPc", 0)),
        "slot": int(instance.get("slot", 2)),
        "dmrIdWithSsid": int(instance["dmrIdWithSsid"]),
        "divergentFreqHz": int(instance["divergentFreqHz"]),
        "remoteAddress": str(instance["remoteAddress"]),
        "remotePort": int(instance["remotePort"]),
        "outboundLocalPort": int(instance["outboundLocalPort"]),
        "hasPassword": bool(instance.get("password")),
        "enableWiresX": bool(instance.get("enableWiresX", True)),
        "tgUnlink": int(instance.get("tgUnlink", 4000)),
        "iniPath": ini_path,
        "serviceUnit": unit,
        "serviceRunning": service_running,
        "serviceState": service_state,
        "generatedIni": render_bridge_ini(route, instance, station_meta, mask_password=True),
    }
