"""
MultiStarConsole FastAPI Backend

Native Linux MMDVM digital voice hotspot dashboard backend for
Raspberry Pi 4/5 (Raspberry Pi OS 12/13) and Debian 12/13 (managed via systemd).

Environment variables:
  MOCK_MODE=true|false            Enable simulated MMDVMHost process & log control
  MMDVM_INI_PATH                  Path to MMDVM.ini (default: ./config/MMDVM.ini)
  MMDVM_LOG_DIR                   Directory for MMDVM-YYYY-MM-DD.log (default: ./logs)
  MMDVM_STDOUT_LOG                Fallback stdout log from mmdvmhost.service
  MMDVM_SERVICE                   systemd unit name (default: mmdvmhost.service)
  MULTISTARCONSOLE_STATIC_DIR     Optional built frontend directory (default: ./dist)
"""

from __future__ import annotations

import asyncio
import configparser
import hashlib
import hmac
import json
import os
import platform
import re
import secrets
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncGenerator, Literal, Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator

from backend.auth import AuthError, AuthManager
from backend.lan_beacon import PythonLanBeaconService
from backend.mmdvm_parser import HeardEntry, parse_mmdvm_line
from backend.network_manager import NetworkManagerService
from backend.port_broker import (
    OUTBOUND_POOLS,
    _read_station_meta,
    allocate_route_resources,
    bridge_service_unit,
    build_port_broker_summary,
    disable_conflicting_global_crossmodes,
    generate_bridge_ini_files,
    load_dgid_instances,
    public_bridge_payload,
    rebalance_all_routes,
    sanitize_bridge_instance,
    save_dgid_instances,
)
from backend.ysf_services import (
    ALLOWED_DGID_TYPES,
    DGID_BRIDGE_TYPES,
    apply_ysf_routing_mode,
    detect_ysf_routing_mode,
    read_dgid_gateway_config,
    read_ysf_parrot_port,
    read_ysfgateway_ports,
    write_dgid_gateway_config,
    write_ysf_parrot_port,
)

PROJECT_ROOT = Path(__file__).resolve().parent.parent
MOCK_MODE = os.getenv("MOCK_MODE", "true").lower() in {"1", "true", "yes", "on"}
MMDVM_INI_PATH = Path(os.getenv("MMDVM_INI_PATH", "./config/MMDVM.ini")).resolve()
CROSSMODE_INI_PATH = Path(os.getenv("CROSSMODE_INI_PATH", "./config/CrossMode.ini")).resolve()
FLEET_CONFIG_PATH = MMDVM_INI_PATH.parent / "Fleet.json"
MMDVM_LOG_DIR = Path(os.getenv("MMDVM_LOG_DIR", "./logs")).resolve()
MMDVM_STDOUT_LOG = Path(os.getenv("MMDVM_STDOUT_LOG", "/var/log/mmdvm/mmdvmhost-stdout.log"))
_raw_service = os.getenv("MMDVM_SERVICE", "mmdvmhost.service").strip()
MMDVM_SERVICE = _raw_service if _raw_service.endswith(".service") else f"{_raw_service}.service"
STATIC_DIR = Path(os.getenv("MULTISTARCONSOLE_STATIC_DIR", "./dist")).resolve()

# Strict validation regexes & allowlists
CALLSIGN_RE = re.compile(r"^[A-Z0-9/-]{3,12}$")
UART_PORT_RE = re.compile(r"^/dev/[a-zA-Z0-9._:/+-]{1,180}$")
SERIAL_DEV_NAME_RE = re.compile(r"^(ttyACM|ttyUSB|ttyAMA)\d+$")
HOST_RE = re.compile(r"^[a-zA-Z0-9.-]{1,128}$")
ALLOWED_BAUD_RATES = {9600, 19200, 38400, 57600, 115200, 230400, 460800}
ALLOWED_ACTIONS = {"start", "stop", "restart"}
ALLOWED_BRIDGES = ("ysf2dmr", "dmr2ysf", "ysf2p25", "ysf2nxdn", "dmr2nxdn")
ALLOWED_DIGITAL_MODES = ("dmr", "ysf", "dstar", "p25", "nxdn")
YSF_ROOM_RE = re.compile(r"^[A-Za-z0-9._ -]{1,32}$")
DSTAR_REFLECTOR_RE = re.compile(r"^(REF|XRF|DCS|XLX)[0-9]{3}[A-Z]$")
ALLOWED_SYSTEMD_UNITS = {
    "mmdvmhost.service",
    "multistarconsole-oled.service",
    "dmrgateway.service",
    "ysfgateway.service",
    "ysfparrot.service",
    "dgidgateway.service",
    "p25gateway.service",
    "nxdngateway.service",
    "ysf2dmr.service",
    "dmr2ysf.service",
    "ysf2p25.service",
    "ysf2nxdn.service",
    "dmr2nxdn.service",
    "asterisk.service",
}
DGID_TEMPLATE_UNIT_RE = re.compile(r"^multistar-ysf2(dmr|p25|nxdn)@[0-9]{2}\.service$")


def _is_allowed_systemd_unit(unit: str) -> bool:
    return unit in ALLOWED_SYSTEMD_UNITS or bool(DGID_TEMPLATE_UNIT_RE.match(unit))


if MMDVM_SERVICE not in ALLOWED_SYSTEMD_UNITS:
    raise ValueError(f"Unsupported MMDVM_SERVICE unit: {MMDVM_SERVICE}")

INSPECTABLE_FILES: list[tuple[str, str, str]] = [
    ("install.sh", "bash", "install.sh"),
    ("scripts/setup-https.sh", "bash", "scripts/setup-https.sh"),
    ("scripts/setup-touchscreen.sh", "bash", "scripts/setup-touchscreen.sh"),
    ("scripts/update-from-github.sh", "bash", "scripts/update-from-github.sh"),
    ("scripts/multistarconsole-net.py", "python", "scripts/multistarconsole-net.py"),
    ("scripts/hotspot-fallback.sh", "bash", "scripts/hotspot-fallback.sh"),
    ("systemd/multistarconsole-nginx.conf", "text", "systemd/multistarconsole-nginx.conf"),
    ("systemd/multistarconsole-web.service", "ini", "systemd/multistarconsole-web.service"),
    ("systemd/multistarconsole-hotspot-fallback.service", "ini", "systemd/multistarconsole-hotspot-fallback.service"),
    ("systemd/multistarconsole-kiosk.service", "ini", "systemd/multistarconsole-kiosk.service"),
    ("systemd/multistarconsole-oled.service", "ini", "systemd/multistarconsole-oled.service"),
    ("systemd/mmdvmhost.service", "ini", "systemd/mmdvmhost.service"),
    ("systemd/dmrgateway.service", "ini", "systemd/dmrgateway.service"),
    ("systemd/ysfgateway.service", "ini", "systemd/ysfgateway.service"),
    ("systemd/ysfparrot.service", "ini", "systemd/ysfparrot.service"),
    ("systemd/dgidgateway.service", "ini", "systemd/dgidgateway.service"),
    ("systemd/multistar-ysf2dmr@.service", "ini", "systemd/multistar-ysf2dmr@.service"),
    ("systemd/multistar-ysf2p25@.service", "ini", "systemd/multistar-ysf2p25@.service"),
    ("systemd/multistar-ysf2nxdn@.service", "ini", "systemd/multistar-ysf2nxdn@.service"),
    ("systemd/p25gateway.service", "ini", "systemd/p25gateway.service"),
    ("systemd/nxdngateway.service", "ini", "systemd/nxdngateway.service"),
    ("systemd/radio-beacon.service", "ini", "systemd/radio-beacon.service"),
    ("backend/lan_beacon.py", "python", "backend/lan_beacon.py"),
    ("backend/ysf_services.py", "python", "backend/ysf_services.py"),
    ("backend/port_broker.py", "python", "backend/port_broker.py"),
    ("beacon/beaconDaemon.ts", "typescript", "beacon/beaconDaemon.ts"),
    ("beacon/configParser.ts", "typescript", "beacon/configParser.ts"),
    ("beacon/conflictEngine.ts", "typescript", "beacon/conflictEngine.ts"),
    ("systemd/multistarconsole-mosquitto.conf", "text", "systemd/multistarconsole-mosquitto.conf"),
    ("config/MMDVM.ini", "ini", "config/MMDVM.ini"),
    ("config/DMRGateway.ini", "ini", "config/DMRGateway.ini"),
    ("config/YSFGateway.ini", "ini", "config/YSFGateway.ini"),
    ("config/DGIdGateway.ini", "ini", "config/DGIdGateway.ini"),
    ("config/P25Gateway.ini", "ini", "config/P25Gateway.ini"),
    ("config/NXDNGateway.ini", "ini", "config/NXDNGateway.ini"),
    ("config/CrossMode.ini", "ini", "config/CrossMode.ini"),
    ("backend/main.py", "python", "backend/main.py"),
    ("backend/oled_daemon.py", "python", "backend/oled_daemon.py"),
    ("backend/modem_probe.py", "python", "backend/modem_probe.py"),
    ("backend/hostfiles.py", "python", "backend/hostfiles.py"),
    ("backend/mmdvm_parser.py", "python", "backend/mmdvm_parser.py"),
    ("CREDITS.md", "markdown", "CREDITS.md"),
]

_raw_http_port = os.getenv("PORT", "443").strip()
_http_port = int(_raw_http_port) if _raw_http_port.isdigit() else 443
lan_beacon = PythonLanBeaconService(
    mmdvm_ini_path=MMDVM_INI_PATH,
    http_port=_http_port,
    mock_mode=MOCK_MODE,
)

AUTH_FILE_PATH = Path(
    os.getenv("MULTISTAR_AUTH_FILE", str(MMDVM_INI_PATH.parent / ".multistar-auth.json"))
).resolve()
auth_manager = AuthManager(AUTH_FILE_PATH)

PUBLIC_API_PATHS = {
    "/api/auth/status",
    "/api/auth/setup",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/fleet/push-pull",
}


def _request_is_https(request: Request) -> bool:
    forwarded_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    if forwarded_proto == "https":
        return True
    return request.url.scheme.lower() == "https"


def _request_client_ip(request: Request) -> str:
    forwarded = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    if forwarded:
        return forwarded
    return request.client.host if request.client else "unknown"


@asynccontextmanager
async def _app_lifespan(_app: FastAPI):
    lan_beacon.start()
    task = asyncio.create_task(_agent_sync_background_loop())
    try:
        yield
    finally:
        lan_beacon.stop()
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="MultiStarConsole MMDVM API", version="1.0.0", lifespan=_app_lifespan)


@app.middleware("http")
async def _require_api_auth(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and request.method != "OPTIONS" and path not in PUBLIC_API_PATHS:
        session = auth_manager.verify_bearer(request.headers.get("authorization"))
        if session is None:
            return JSONResponse({"detail": "Authentication required."}, status_code=401)
    try:
        return await call_next(request)
    except Exception as exc:
        if path.startswith("/api/"):
            return JSONResponse(
                {"detail": f"Internal server error: {exc}"},
                status_code=500,
            )
        raise


@app.get("/api/auth/status")
async def api_auth_status(request: Request):
    return auth_manager.get_status(
        request.headers.get("authorization"),
        _request_is_https(request),
    )


@app.post("/api/auth/setup")
async def api_auth_setup(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        return await asyncio.to_thread(
            auth_manager.setup_admin,
            body.get("username", "admin"),
            body.get("password", ""),
        )
    except AuthError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@app.post("/api/auth/login")
async def api_auth_login(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        return await asyncio.to_thread(
            auth_manager.login,
            body.get("username", ""),
            body.get("password", ""),
            _request_client_ip(request),
        )
    except AuthError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@app.post("/api/auth/logout")
async def api_auth_logout(request: Request):
    return auth_manager.logout(request.headers.get("authorization"))


@app.post("/api/auth/change-password")
async def api_auth_change_password(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        return await asyncio.to_thread(
            auth_manager.change_password,
            request.headers.get("authorization"),
            body.get("currentPassword", ""),
            body.get("newPassword", ""),
            body.get("username"),
        )
    except AuthError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


# ---------------------------------------------------------------------------
# In-memory runtime state (for Mock Mode & active carrier tracking)
# ---------------------------------------------------------------------------
class RuntimeState:
    def __init__(self) -> None:
        self.mock_running: bool = True
        self.mock_started_at: datetime = datetime.now(timezone.utc)
        self.active_transmission: Optional[dict] = None
        self.mock_bridges: dict[str, bool] = {b: False for b in ALLOWED_BRIDGES}
        self.mock_ysf_services: dict[str, bool] = {
            "ysfgateway": True,
            "ysfparrot": True,
            "dgidgateway": False,
        }
        self.mock_dgid_instances: dict[str, bool] = {}
        self.mock_extra_services: dict[str, bool] = {
            "dmrgateway.service": True,
            "p25gateway.service": False,
            "nxdngateway.service": False,
            "multistarconsole-oled.service": True,
            "asterisk.service": True,
        }
        self.connection_updated_at: dict[str, Optional[str]] = {m: None for m in ALLOWED_DIGITAL_MODES}


state = RuntimeState()
network_service = NetworkManagerService(config_dir=MMDVM_INI_PATH.parent, mock_mode=MOCK_MODE)


# ---------------------------------------------------------------------------
# Pydantic Models for MMDVM.ini Configuration
# ---------------------------------------------------------------------------
class ModeToggles(BaseModel):
    dmr: bool = True
    ysf: bool = True
    dstar: bool = False
    nxdn: bool = False
    p25: bool = False
    dmrNetwork: bool = True
    ysfNetwork: bool = True
    dstarNetwork: bool = False
    nxdnNetwork: bool = False
    p25Network: bool = False


class ModemConfig(BaseModel):
    """MMDVM [Modem] section (defaults to ZUM Radio ZUMspot-USB)."""

    protocol: Literal["uart", "i2c"] = "uart"
    uartPort: str = Field("/dev/ttyACM0", min_length=6, max_length=185)
    uartSpeed: int = Field(115200)
    rxInvert: bool = False
    txInvert: bool = False
    pttInvert: bool = False
    txDelay: int = Field(100, ge=0, le=1000)
    rxOffset: int = Field(0, ge=-2000, le=2000)
    txOffset: int = Field(0, ge=-2000, le=2000)
    dmrDelay: int = Field(0, ge=0, le=200)
    rxLevel: int = Field(50, ge=0, le=100)
    txLevel: int = Field(50, ge=0, le=100)
    rfLevel: int = Field(100, ge=0, le=100)

    @field_validator("uartPort")
    @classmethod
    def validate_uart_port(cls, v: str) -> str:
        cleaned = v.replace("\r", "").replace("\n", "").strip()
        if not UART_PORT_RE.match(cleaned) or ".." in cleaned:
            raise ValueError("UART port must be a valid Linux device path under /dev/ (e.g. /dev/ttyACM0).")
        return cleaned

    @field_validator("uartSpeed")
    @classmethod
    def validate_uart_speed(cls, v: int) -> int:
        if v not in ALLOWED_BAUD_RATES:
            raise ValueError(f"UART speed must be one of {sorted(ALLOWED_BAUD_RATES)}.")
        return v


class DmrNetworkConfig(BaseModel):
    """MMDVM [DMR Network] BrandMeister Master & Hotspot Security configuration."""

    type: Literal["Direct", "Gateway"] = "Direct"
    remoteAddress: str = Field("3102.master.brandmeister.network", min_length=1, max_length=128)
    remotePort: int = Field(62031, ge=1, le=65535)
    localPort: int = Field(62032, ge=1, le=65535)
    jitter: int = Field(360, ge=0, le=2000)
    slot1: bool = True
    slot2: bool = True
    password: Optional[str] = Field(default=None, max_length=128)
    clearPassword: bool = False

    @field_validator("remoteAddress")
    @classmethod
    def validate_remote_address(cls, v: str) -> str:
        cleaned = v.replace("\r", "").replace("\n", "").strip()
        if not HOST_RE.match(cleaned):
            raise ValueError("DMR Network address must be a valid hostname or IPv4 address.")
        return cleaned

    @field_validator("password")
    @classmethod
    def sanitize_password(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        return v.replace("\r", "").replace("\n", "")


class OledConfig(BaseModel):
    """MMDVM [OLED] section (Type=3 for 0.96" SSD1306 I2C, Type=6 for 1.3" SH1106 I2C)."""

    type: int = Field(3, ge=0, le=6)
    brightness: int = Field(0, ge=0, le=255)
    invert: bool = False
    scroll: bool = True
    rotate: bool = False
    logoScreensaver: bool = True


class MmdvmConfigPayload(BaseModel):
    callsign: str = Field(..., min_length=3, max_length=12)
    ysfSuffix: str = Field("", max_length=4)
    dmrId: int = Field(..., ge=1, le=16777215)
    dmrIdSuffix: str = Field("", max_length=2)
    duplex: bool = False
    display: Literal["None", "OLED"] = "None"
    timeout: int = Field(180, ge=0, le=3600)
    rfModeHang: int = Field(10, ge=0, le=120)
    rxFrequency: int = Field(..., ge=50_000_000, le=1_300_000_000)
    txFrequency: int = Field(..., ge=50_000_000, le=1_300_000_000)
    power: int = Field(1, ge=0, le=100)
    latitude: float = Field(..., ge=-90.0, le=90.0)
    longitude: float = Field(..., ge=-180.0, le=180.0)
    height: int = Field(0, ge=-500, le=10000)
    location: str = Field("", max_length=64)
    description: str = Field("", max_length=80)
    dmrColorCode: int = Field(1, ge=0, le=15)
    modes: ModeToggles
    modem: ModemConfig = Field(default_factory=ModemConfig)
    oled: OledConfig = Field(default_factory=OledConfig)
    dmrNetwork: DmrNetworkConfig = Field(default_factory=DmrNetworkConfig)
    lastHeardLimit: int = Field(20, ge=1, le=150)

    @field_validator("callsign")
    @classmethod
    def validate_callsign(cls, v: str) -> str:
        cleaned = v.strip().upper()
        if not CALLSIGN_RE.match(cleaned):
            raise ValueError("Callsign must be 3-12 alphanumeric characters (A-Z, 0-9, /, -).")
        return cleaned

    @field_validator("ysfSuffix")
    @classmethod
    def validate_ysf_suffix(cls, v: str) -> str:
        cleaned = v.strip().upper()
        if cleaned and not re.match(r"^[A-Z0-9]{1,4}$", cleaned):
            raise ValueError("YSF Suffix must be blank or 1-4 alphanumeric characters (A-Z, 0-9).")
        return cleaned

    @field_validator("dmrIdSuffix")
    @classmethod
    def validate_dmr_id_suffix(cls, v: str) -> str:
        cleaned = v.strip()
        if cleaned and not re.match(r"^[0-9]{2}$", cleaned):
            raise ValueError("DMR ID Suffix (ESSID) must be blank or two digits (00-99).")
        return cleaned

    @field_validator("location", "description")
    @classmethod
    def strip_newlines(cls, v: str) -> str:
        # Prevent INI line-injection attacks
        return v.replace("\r", "").replace("\n", "").strip()


# ---------------------------------------------------------------------------
# INI Helpers (Preserves unrelated sections & comments)
# ---------------------------------------------------------------------------
def _read_ini_parser() -> configparser.ConfigParser:
    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str  # preserve exact key case for MMDVMHost
    if not MMDVM_INI_PATH.exists():
        raise HTTPException(status_code=404, detail=f"MMDVM.ini not found at {MMDVM_INI_PATH}")
    parser.read(MMDVM_INI_PATH, encoding="utf-8")
    return parser


def _get_bool(parser: configparser.ConfigParser, section: str, key: str, default: bool = False) -> bool:
    if not parser.has_option(section, key):
        return default
    return parser.get(section, key).strip() in {"1", "true", "True", "yes"}


def _get_int(parser: configparser.ConfigParser, section: str, key: str, default: int = 0) -> int:
    try:
        return int(float(parser.get(section, key).strip()))
    except (configparser.Error, ValueError):
        return default


def _get_float(parser: configparser.ConfigParser, section: str, key: str, default: float = 0.0) -> float:
    try:
        return float(parser.get(section, key).strip())
    except (configparser.Error, ValueError):
        return default


def _mask_ini_secrets(raw_text: str) -> str:
    """Redact Password and DMRPassword values before returning raw INI previews to the browser."""
    masked_lines: list[str] = []
    for line in raw_text.splitlines():
        if re.match(r"^\s*(?:DMR)?Password\s*=\s*\S+", line, re.IGNORECASE):
            key = line.split("=", 1)[0]
            masked_lines.append(f"{key}=••••••••")
        else:
            masked_lines.append(line)
    return "\n".join(masked_lines) + ("\n" if raw_text.endswith("\n") else "")


DEFAULT_LAST_HEARD_LIMIT = 20


def _ui_prefs_paths() -> list[Path]:
    primary = MMDVM_INI_PATH.parent / "multistar-ui.json"
    fallback = PROJECT_ROOT / "config" / "multistar-ui.json"
    paths: list[Path] = [primary]
    if fallback.resolve() != primary.resolve():
        paths.append(fallback)
    return paths


def _read_ui_prefs() -> dict:
    best_limit: Optional[int] = None
    best_mtime: float = -1.0
    for prefs_path in _ui_prefs_paths():
        try:
            if not prefs_path.is_file():
                continue
            data = json.loads(prefs_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                raw_limit = data.get("lastHeardLimit", DEFAULT_LAST_HEARD_LIMIT)
                if isinstance(raw_limit, int) and not isinstance(raw_limit, bool) and 1 <= raw_limit <= 150:
                    mtime = prefs_path.stat().st_mtime
                    if mtime >= best_mtime:
                        best_mtime = mtime
                        best_limit = raw_limit
        except Exception:
            continue
    return {"lastHeardLimit": best_limit if best_limit is not None else DEFAULT_LAST_HEARD_LIMIT}


def _write_ui_prefs(last_heard_limit: int) -> None:
    clamped = max(1, min(150, int(last_heard_limit)))
    last_error: Optional[OSError] = None
    for prefs_path in _ui_prefs_paths():
        existing: dict = {}
        try:
            if prefs_path.is_file():
                loaded = json.loads(prefs_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    existing = loaded
        except Exception:
            existing = {}
        existing["lastHeardLimit"] = clamped
        try:
            prefs_path.parent.mkdir(parents=True, exist_ok=True)
            prefs_path.write_text(json.dumps(existing, indent=2) + "\n", encoding="utf-8")
            try:
                os.chmod(prefs_path, 0o660)
            except OSError:
                pass
            return
        except OSError as exc:
            last_error = exc
            continue
    if last_error is not None:
        raise last_error


def read_config_dict() -> dict:
    parser = _read_ini_parser()
    raw_text = MMDVM_INI_PATH.read_text(encoding="utf-8")
    existing_pw = parser.get("DMR Network", "Password", fallback="").strip()
    raw_type = parser.get("DMR Network", "Type", fallback="Direct").strip()
    dmr_net_type = "Gateway" if raw_type.lower() == "gateway" else "Direct"

    raw_display = parser.get("General", "Display", fallback="None").strip()
    display_mode = "OLED" if raw_display.lower() == "oled" else "None"

    ysf_suffix = ""
    ysf_ini_path = MMDVM_INI_PATH.parent / "YSFGateway.ini"
    if ysf_ini_path.is_file():
        ysf_parser = configparser.ConfigParser(interpolation=None)
        ysf_parser.optionxform = str
        try:
            ysf_parser.read(ysf_ini_path, encoding="utf-8")
            ysf_suffix = ysf_parser.get("General", "Suffix", fallback="").strip().upper()[:4]
        except configparser.Error:
            ysf_suffix = ""

    raw_id_str = parser.get("General", "Id", fallback="1234567").strip()
    dmr_id_suffix = ""
    if raw_id_str.isdigit() and len(raw_id_str) >= 8 and int(raw_id_str) > 16777215:
        dmr_id_val = int(raw_id_str[:-2])
        dmr_id_suffix = raw_id_str[-2:]
    else:
        dmr_id_val = _get_int(parser, "General", "Id", 1234567)

    return {
        "iniPath": str(MMDVM_INI_PATH),
        "callsign": parser.get("General", "Callsign", fallback="N0CALL").strip(),
        "ysfSuffix": ysf_suffix,
        "dmrId": dmr_id_val,
        "dmrIdSuffix": dmr_id_suffix,
        "duplex": _get_bool(parser, "General", "Duplex", False),
        "display": display_mode,
        "timeout": _get_int(parser, "General", "Timeout", 180),
        "rfModeHang": _get_int(parser, "General", "RFModeHang", 10),
        "rxFrequency": _get_int(parser, "Modem", "RXFrequency", 0) or _get_int(parser, "Info", "RXFrequency", 430000000),
        "txFrequency": _get_int(parser, "Modem", "TXFrequency", 0) or _get_int(parser, "Info", "TXFrequency", 430000000),
        "power": _get_int(parser, "Info", "Power", 1),
        "latitude": _get_float(parser, "Info", "Latitude", 0.0),
        "longitude": _get_float(parser, "Info", "Longitude", 0.0),
        "height": _get_int(parser, "Info", "Height", 0),
        "location": parser.get("Info", "Location", fallback="").strip(),
        "description": parser.get("Info", "Description", fallback="").strip(),
        "dmrColorCode": _get_int(parser, "DMR", "ColorCode", 1),
        "modes": {
            "dmr": _get_bool(parser, "DMR", "Enable", True),
            "ysf": _get_bool(parser, "System Fusion", "Enable", True),
            "dstar": _get_bool(parser, "D-Star", "Enable", False),
            "nxdn": _get_bool(parser, "NXDN", "Enable", False),
            "p25": _get_bool(parser, "P25", "Enable", False),
            "dmrNetwork": _get_bool(parser, "DMR Network", "Enable", True),
            "ysfNetwork": _get_bool(parser, "System Fusion Network", "Enable", True),
            "dstarNetwork": _get_bool(parser, "D-Star Network", "Enable", False),
            "nxdnNetwork": _get_bool(parser, "NXDN Network", "Enable", False),
            "p25Network": _get_bool(parser, "P25 Network", "Enable", False),
        },
        "modem": {
            "protocol": parser.get("Modem", "Protocol", fallback="uart").strip().lower(),
            "uartPort": parser.get("Modem", "UARTPort", fallback="/dev/ttyACM0").strip(),
            "uartSpeed": _get_int(parser, "Modem", "UARTSpeed", 115200),
            "rxInvert": _get_bool(parser, "Modem", "RXInvert", False),
            "txInvert": _get_bool(parser, "Modem", "TXInvert", False),
            "pttInvert": _get_bool(parser, "Modem", "PTTInvert", False),
            "txDelay": _get_int(parser, "Modem", "TXDelay", 100),
            "rxOffset": _get_int(parser, "Modem", "RXOffset", 0),
            "txOffset": _get_int(parser, "Modem", "TXOffset", 0),
            "dmrDelay": _get_int(parser, "Modem", "DMRDelay", 0),
            "rxLevel": _get_int(parser, "Modem", "RXLevel", 50),
            "txLevel": _get_int(parser, "Modem", "TXLevel", 50),
            "rfLevel": _get_int(parser, "Modem", "RFLevel", 100),
        },
        "oled": {
            "type": max(0, min(6, _get_int(parser, "OLED", "Type", 3))),
            "brightness": max(0, min(255, _get_int(parser, "OLED", "Brightness", 0))),
            "invert": _get_bool(parser, "OLED", "Invert", False),
            "scroll": _get_bool(parser, "OLED", "Scroll", True),
            "rotate": _get_bool(parser, "OLED", "Rotate", False),
            "logoScreensaver": _get_bool(parser, "OLED", "LogoScreensaver", True),
        },
        "dmrNetwork": {
            "type": dmr_net_type,
            "remoteAddress": parser.get("DMR Network", "RemoteAddress", fallback="3102.master.brandmeister.network").strip(),
            "remotePort": _get_int(parser, "DMR Network", "RemotePort", 62031),
            "localPort": _get_int(parser, "DMR Network", "LocalPort", 62032),
            "jitter": _get_int(parser, "DMR Network", "Jitter", 360),
            "slot1": _get_bool(parser, "DMR Network", "Slot1", False),
            "slot2": _get_bool(parser, "DMR Network", "Slot2", True),
            "hasPassword": bool(existing_pw),
        },
        "lastHeardLimit": _read_ui_prefs()["lastHeardLimit"],
        "rawIni": _mask_ini_secrets(raw_text),
    }


def write_config_preserving_comments(payload: MmdvmConfigPayload) -> None:
    """Update target INI keys in-place while preserving existing comments and untouched sections."""
    dmr_net_updates: dict[str, str] = {
        "Enable": "1" if payload.modes.dmrNetwork else "0",
        "Type": payload.dmrNetwork.type,
        "LocalAddress": "127.0.0.1",
        "LocalPort": str(payload.dmrNetwork.localPort),
        "GatewayAddress": "127.0.0.1",
        "GatewayPort": "62031",
        "RemoteAddress": payload.dmrNetwork.remoteAddress,
        "RemotePort": str(payload.dmrNetwork.remotePort),
        "Jitter": str(payload.dmrNetwork.jitter),
        "Slot1": "1" if payload.dmrNetwork.slot1 else "0",
        "Slot2": "1" if payload.dmrNetwork.slot2 else "0",
    }
    if payload.dmrNetwork.clearPassword:
        dmr_net_updates["Password"] = ""
    elif payload.dmrNetwork.password:
        dmr_net_updates["Password"] = payload.dmrNetwork.password

    effective_dmr_id = f"{payload.dmrId}{payload.dmrIdSuffix}" if payload.dmrIdSuffix else str(payload.dmrId)

    updates: dict[str, dict[str, str]] = {
        "General": {
            "Callsign": payload.callsign,
            "Id": effective_dmr_id,
            "Duplex": "1" if payload.duplex else "0",
            "Display": payload.display,
            "Timeout": str(payload.timeout),
            "RFModeHang": str(payload.rfModeHang),
        },
        "Info": {
            "RXFrequency": str(payload.rxFrequency),
            "TXFrequency": str(payload.txFrequency),
            "Power": str(payload.power),
            "Latitude": f"{payload.latitude:.4f}",
            "Longitude": f"{payload.longitude:.4f}",
            "Height": str(payload.height),
            "Location": payload.location,
            "Description": payload.description,
        },
        "Modem": {
            "Protocol": payload.modem.protocol,
            "UARTPort": payload.modem.uartPort,
            "UARTSpeed": str(payload.modem.uartSpeed),
            "RXFrequency": str(payload.rxFrequency),
            "TXFrequency": str(payload.txFrequency),
            "RXInvert": "1" if payload.modem.rxInvert else "0",
            "TXInvert": "1" if payload.modem.txInvert else "0",
            "PTTInvert": "1" if payload.modem.pttInvert else "0",
            "TXDelay": str(payload.modem.txDelay),
            "RXOffset": str(payload.modem.rxOffset),
            "TXOffset": str(payload.modem.txOffset),
            "DMRDelay": str(payload.modem.dmrDelay),
            "RXLevel": str(payload.modem.rxLevel),
            "TXLevel": str(payload.modem.txLevel),
            "RFLevel": str(payload.modem.rfLevel),
        },
        "OLED": {
            "Type": str(payload.oled.type),
            "Brightness": str(payload.oled.brightness),
            "Invert": "1" if payload.oled.invert else "0",
            "Scroll": "1" if payload.oled.scroll else "0",
            "Rotate": "1" if payload.oled.rotate else "0",
            "LogoScreensaver": "1" if payload.oled.logoScreensaver else "0",
        },
        "DMR": {
            "Enable": "1" if payload.modes.dmr else "0",
            "ColorCode": str(payload.dmrColorCode),
        },
        "System Fusion": {"Enable": "1" if payload.modes.ysf else "0"},
        "D-Star": {"Enable": "1" if payload.modes.dstar else "0"},
        "NXDN": {"Enable": "1" if payload.modes.nxdn else "0"},
        "P25": {"Enable": "1" if payload.modes.p25 else "0"},
        "DMR Network": dmr_net_updates,
        "System Fusion Network": {"Enable": "1" if payload.modes.ysfNetwork else "0"},
        "D-Star Network": {"Enable": "1" if payload.modes.dstarNetwork else "0"},
        "NXDN Network": {"Enable": "1" if payload.modes.nxdnNetwork else "0"},
        "P25 Network": {"Enable": "1" if payload.modes.p25Network else "0"},
    }

    lines = MMDVM_INI_PATH.read_text(encoding="utf-8").splitlines()
    current_section: Optional[str] = None
    applied: dict[str, set[str]] = {sec: set() for sec in updates}
    output: list[str] = []

    def flush_missing(section_name: Optional[str]) -> None:
        if section_name and section_name in updates:
            for k, v in updates[section_name].items():
                if k not in applied[section_name]:
                    output.append(f"{k}={v}")
                    applied[section_name].add(k)

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            flush_missing(current_section)
            current_section = stripped[1:-1].strip()
            output.append(line)
            continue

        if current_section in updates and "=" in line and not stripped.startswith(("#", ";")):
            key = line.split("=", 1)[0].strip()
            if key in updates[current_section]:
                output.append(f"{key}={updates[current_section][key]}")
                applied[current_section].add(key)
                continue

        output.append(line)

    flush_missing(current_section)

    for sec, kv in updates.items():
        if not applied[sec]:
            output.append("")
            output.append(f"[{sec}]")
            for k, v in kv.items():
                output.append(f"{k}={v}")

    MMDVM_INI_PATH.write_text("\n".join(output) + "\n", encoding="utf-8")
    _sync_gateway_station_identity(payload)
    _write_ui_prefs(payload.lastHeardLimit)


def _patch_ini_file(
    ini_path: Path,
    updates: dict[str, dict[str, str]],
    create_if_missing: bool = False,
) -> None:
    if not ini_path.is_file():
        if not create_if_missing:
            return
        created: list[str] = []
        for sec, kv in updates.items():
            created.append(f"[{sec}]")
            for k, v in kv.items():
                created.append(f"{k}={v}")
            created.append("")
        ini_path.write_text("\n".join(created), encoding="utf-8")
        return

    lines = ini_path.read_text(encoding="utf-8").splitlines()
    current_section: Optional[str] = None
    applied: dict[str, set[str]] = {sec: set() for sec in updates}
    output: list[str] = []

    def flush_missing(section_name: Optional[str]) -> None:
        if section_name and section_name in updates:
            for k, v in updates[section_name].items():
                if k not in applied[section_name]:
                    output.append(f"{k}={v}")
                    applied[section_name].add(k)

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            flush_missing(current_section)
            current_section = stripped[1:-1].strip()
            output.append(line)
            continue
        if current_section in updates and "=" in line and not stripped.startswith(("#", ";")):
            key = line.split("=", 1)[0].strip()
            if key in updates[current_section]:
                output.append(f"{key}={updates[current_section][key]}")
                applied[current_section].add(key)
                continue
        output.append(line)

    flush_missing(current_section)

    for sec, kv in updates.items():
        if not applied[sec]:
            output.append("")
            output.append(f"[{sec}]")
            for k, v in kv.items():
                output.append(f"{k}={v}")

    ini_path.write_text("\n".join(output) + "\n", encoding="utf-8")


def _sync_gateway_station_identity(payload: MmdvmConfigPayload) -> None:
    """Keep YSFGateway, DGIdGateway, P25Gateway, and NXDNGateway station identity aligned with MMDVM.ini."""
    cfg_dir = MMDVM_INI_PATH.parent
    effective_dmr_id = f"{payload.dmrId}{payload.dmrIdSuffix}" if payload.dmrIdSuffix else str(payload.dmrId)
    ysf_identity = {
        "General": {
            "Callsign": payload.callsign,
            "Suffix": payload.ysfSuffix,
            "Id": effective_dmr_id,
        },
        "Info": {
            "RXFrequency": str(payload.rxFrequency),
            "TXFrequency": str(payload.txFrequency),
            "Power": str(payload.power),
            "Latitude": f"{payload.latitude:.4f}",
            "Longitude": f"{payload.longitude:.4f}",
            "Height": str(payload.height),
            "Name": payload.location,
            "Description": payload.description,
        },
    }
    for ini_target, patch_data in (
        (cfg_dir / "YSFGateway.ini", ysf_identity),
        (cfg_dir / "DGIdGateway.ini", ysf_identity),
        (cfg_dir / "P25Gateway.ini", {"General": {"Callsign": payload.callsign}}),
        (cfg_dir / "NXDNGateway.ini", {"General": {"Callsign": payload.callsign}}),
    ):
        try:
            _patch_ini_file(ini_target, patch_data)
        except OSError:
            pass

    dmrgw_ini = cfg_dir / "DMRGateway.ini"
    if dmrgw_ini.is_file():
        dmrgw_net1: dict[str, str] = {
            "Enabled": "1" if payload.modes.dmrNetwork else "0",
            "Address": payload.dmrNetwork.remoteAddress,
            "Port": str(payload.dmrNetwork.remotePort),
        }
        if payload.dmrNetwork.clearPassword:
            dmrgw_net1["Password"] = ""
        elif payload.dmrNetwork.password:
            dmrgw_net1["Password"] = payload.dmrNetwork.password
        try:
            _patch_ini_file(
                dmrgw_ini,
                {
                    "General": {
                        "Id": effective_dmr_id,
                        "RptAddress": "127.0.0.1",
                        "RptPort": str(payload.dmrNetwork.localPort),
                        "LocalAddress": "127.0.0.1",
                        "LocalPort": "62031",
                    },
                    "Info": {
                        "Callsign": payload.callsign,
                        "RXFrequency": str(payload.rxFrequency),
                        "TXFrequency": str(payload.txFrequency),
                        "Power": str(payload.power),
                        "ColorCode": str(payload.dmrColorCode),
                        "Duplex": "1" if payload.duplex else "0",
                        "Slot1": "1" if payload.dmrNetwork.slot1 else "0",
                        "Slot2": "1" if payload.dmrNetwork.slot2 else "0",
                        "Latitude": f"{payload.latitude:.4f}",
                        "Longitude": f"{payload.longitude:.4f}",
                        "Height": str(payload.height),
                        "Location": payload.location,
                        "Description": payload.description,
                    },
                    "DMR Network 1": dmrgw_net1,
                },
            )
            _restart_unit_if_available("dmrgateway.service")
        except OSError:
            pass


# ---------------------------------------------------------------------------
# Log File Helpers
# ---------------------------------------------------------------------------
def get_today_log_path() -> Path:
    MMDVM_LOG_DIR.mkdir(parents=True, exist_ok=True)
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    daily_log = MMDVM_LOG_DIR / f"MMDVM-{today}.log"
    if daily_log.exists() and daily_log.stat().st_size > 0:
        return daily_log
    if MMDVM_STDOUT_LOG.exists() and MMDVM_STDOUT_LOG.stat().st_size > 0:
        return MMDVM_STDOUT_LOG
    return daily_log


def format_mmdvm_timestamp(dt: Optional[datetime] = None) -> str:
    now = dt or datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%d %H:%M:%S.") + f"{now.microsecond // 1000:03d}"


def append_log_line(line: str) -> None:
    log_path = get_today_log_path()
    with log_path.open("a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def read_recent_entries(limit: int = 100) -> tuple[list[dict], list[str], Optional[dict]]:
    log_path = get_today_log_path()
    if not log_path.exists():
        return [], [], None

    raw_lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
    entries: list[dict] = []
    active: Optional[dict] = None

    for line in raw_lines[-800:]:
        parsed = parse_mmdvm_line(line)
        if not parsed:
            continue
        if parsed.status == "transmitting":
            active = parsed.to_dict()
        else:
            entries.append(parsed.to_dict())
            if active and active["callsign"] == parsed.callsign:
                active = None

    entries.reverse()
    return entries[:limit], raw_lines[-150:], active


# ---------------------------------------------------------------------------
# Process Control (systemd / systemctl with strict unit & action allowlist)
# ---------------------------------------------------------------------------
def _resolve_systemctl_bin() -> str:
    return shutil.which("systemctl") or "/usr/bin/systemctl"


def _query_systemd_unit(unit: str) -> tuple[bool, str, Optional[int], str]:
    if not _is_allowed_systemd_unit(unit):
        raise HTTPException(status_code=400, detail="Unsupported systemd unit")

    systemctl_bin = _resolve_systemctl_bin()
    proc = subprocess.run(
        [
            systemctl_bin,
            "show",
            unit,
            "--property=ActiveState,SubState,ActiveEnterTimestampMonotonic",
            "--no-pager",
        ],
        capture_output=True,
        text=True,
        timeout=5,
        shell=False,
    )
    raw = (proc.stdout or proc.stderr).strip()
    props: dict[str, str] = {}
    for line in raw.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            props[k.strip()] = v.strip()

    active_state = props.get("ActiveState", "").lower()
    sub_state = props.get("SubState", "").lower()
    running = active_state == "active"

    if running:
        status_label = "RUNNING"
    elif active_state in {"inactive", "deactivating", "failed"}:
        status_label = "STOPPED"
    else:
        status_label = "UNKNOWN"

    uptime_secs: Optional[int] = None
    if running:
        try:
            enter_us = int(props.get("ActiveEnterTimestampMonotonic", "0"))
            if enter_us > 0:
                uptime_secs = max(0, int(time.monotonic() - (enter_us / 1_000_000.0)))
        except ValueError:
            uptime_secs = None

    summary = f"{active_state} ({sub_state})" if active_state else raw
    return running, status_label, uptime_secs, summary


def _run_systemctl_control(action: Literal["start", "stop", "restart"], unit: str) -> str:
    if action not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=400, detail="Unsupported service action")
    if not _is_allowed_systemd_unit(unit):
        raise HTTPException(status_code=400, detail="Unsupported systemd unit")

    systemctl_bin = _resolve_systemctl_bin()
    cmd = [systemctl_bin, action, unit] if os.geteuid() == 0 else ["sudo", "-n", systemctl_bin, action, unit]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=15,
        shell=False,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or f"systemctl {action} {unit} failed").strip()
        raise HTTPException(status_code=500, detail=detail)
    return (proc.stdout or "").strip()


BOOT_TOGGLE_UNITS = {
    "dgidgateway.service",
    "ysfgateway.service",
}


def _run_systemctl_boot_toggle(action: Literal["enable", "disable"], unit: str) -> str:
    if action not in {"enable", "disable"}:
        raise HTTPException(status_code=400, detail="Unsupported boot toggle action")
    if unit not in BOOT_TOGGLE_UNITS and not DGID_TEMPLATE_UNIT_RE.match(unit):
        raise HTTPException(status_code=400, detail="Boot toggle is only permitted for managed YSF/DG-ID units")

    systemctl_bin = _resolve_systemctl_bin()
    cmd = [systemctl_bin, action, unit] if os.geteuid() == 0 else ["sudo", "-n", systemctl_bin, action, unit]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=15,
        shell=False,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or f"systemctl {action} {unit} failed").strip()
        raise HTTPException(status_code=500, detail=detail)
    return (proc.stdout or "").strip()


def get_service_status() -> dict:
    if MOCK_MODE:
        uptime_secs = int((datetime.now(timezone.utc) - state.mock_started_at).total_seconds()) if state.mock_running else 0
        return {
            "program": MMDVM_SERVICE,
            "state": "RUNNING" if state.mock_running else "STOPPED",
            "running": state.mock_running,
            "uptimeSeconds": uptime_secs,
            "mockMode": True,
            "logFile": str(get_today_log_path()),
            "iniPath": str(MMDVM_INI_PATH),
            "activeTransmission": state.active_transmission,
        }

    try:
        running, status_label, uptime_secs, summary = _query_systemd_unit(MMDVM_SERVICE)
        result: dict = {
            "program": MMDVM_SERVICE,
            "state": status_label,
            "running": running,
            "rawStatus": summary,
            "mockMode": False,
            "logFile": str(get_today_log_path()),
            "iniPath": str(MMDVM_INI_PATH),
            "activeTransmission": state.active_transmission,
        }
        if uptime_secs is not None:
            result["uptimeSeconds"] = uptime_secs
        return result
    except FileNotFoundError:
        return {
            "program": MMDVM_SERVICE,
            "state": "UNAVAILABLE",
            "running": False,
            "rawStatus": "systemctl binary not found (enable MOCK_MODE=true for local testing)",
            "mockMode": False,
            "logFile": str(get_today_log_path()),
            "iniPath": str(MMDVM_INI_PATH),
            "activeTransmission": None,
        }


def run_service_action(action: Literal["start", "stop", "restart"]) -> dict:
    if action not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=400, detail="Unsupported service action")

    if MOCK_MODE:
        ts = format_mmdvm_timestamp()
        if action == "start":
            state.mock_running = True
            state.mock_started_at = datetime.now(timezone.utc)
            append_log_line(f"I: {ts} MMDVMHost-MultiStarConsole started via systemd (MOCK_MODE)")
        elif action == "stop":
            state.mock_running = False
            state.active_transmission = None
            append_log_line(f"I: {ts} MMDVMHost-MultiStarConsole stopped via systemd (MOCK_MODE)")
        elif action == "restart":
            state.mock_running = True
            state.mock_started_at = datetime.now(timezone.utc)
            state.active_transmission = None
            append_log_line(f"I: {ts} MMDVMHost-MultiStarConsole restarted via systemd (MOCK_MODE)")
        return {"ok": True, "action": action, "status": get_service_status()}

    try:
        output = _run_systemctl_control(action, MMDVM_SERVICE)
        return {
            "ok": True,
            "action": action,
            "output": output,
            "status": get_service_status(),
        }
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="systemctl is not available on this host") from exc


# ---------------------------------------------------------------------------
# REST & SSE API Endpoints
# ---------------------------------------------------------------------------
@app.get("/api/status")
async def api_status():
    return get_service_status()


@app.get("/api/logs/recent")
async def api_logs_recent(limit: int = 100):
    clamped = max(1, min(limit, 250))
    entries, raw_lines, active = read_recent_entries(clamped)
    state.active_transmission = active
    return {
        "entries": entries,
        "rawLines": raw_lines,
        "activeTransmission": active,
        "logFile": str(get_today_log_path()),
    }


@app.get("/api/logs/stream")
async def api_logs_stream(request: Request):
    """Server-Sent Events stream tailing today's MMDVM-YYYY-MM-DD.log file in real time."""

    async def event_generator() -> AsyncGenerator[str, None]:
        log_path = get_today_log_path()
        entries, raw_lines, active = read_recent_entries(100)
        init_payload = {
            "type": "snapshot",
            "entries": entries,
            "rawLines": raw_lines,
            "activeTransmission": active,
            "status": get_service_status(),
        }
        yield f"data: {json.dumps(init_payload)}\n\n"

        position = log_path.stat().st_size if log_path.exists() else 0
        current_path = log_path
        heartbeat_counter = 0

        while not await request.is_disconnected():
            today_path = get_today_log_path()
            if today_path != current_path:
                current_path = today_path
                position = 0

            if current_path.exists():
                size = current_path.stat().st_size
                if size < position:
                    position = 0
                if size > position:
                    with current_path.open("r", encoding="utf-8", errors="replace") as fh:
                        fh.seek(position)
                        chunk = fh.read()
                        position = fh.tell()

                    for line in chunk.splitlines():
                        if not line.strip():
                            continue
                        parsed = parse_mmdvm_line(line)
                        if parsed:
                            if parsed.status == "transmitting":
                                state.active_transmission = parsed.to_dict()
                            elif state.active_transmission and state.active_transmission["callsign"] == parsed.callsign:
                                state.active_transmission = None
                        payload = {
                            "type": "line",
                            "rawLine": line,
                            "entry": parsed.to_dict() if parsed else None,
                            "activeTransmission": state.active_transmission,
                        }
                        yield f"data: {json.dumps(payload)}\n\n"

            heartbeat_counter += 1
            if heartbeat_counter >= 15:
                heartbeat_counter = 0
                yield f"data: {json.dumps({'type': 'heartbeat', 'status': get_service_status()})}\n\n"

            await asyncio.sleep(0.5)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/api/config")
async def api_get_config():
    return read_config_dict()


@app.put("/api/config")
async def api_update_config(payload: MmdvmConfigPayload):
    try:
        write_config_preserving_comments(payload)
    except HTTPException:
        raise
    except OSError as exc:
        raise HTTPException(
            status_code=500,
            detail=f"Unable to write configuration file: {exc}",
        ) from exc
    if not MOCK_MODE:
        try:
            _run_systemctl_control("restart", "multistarconsole-oled.service")
        except Exception:
            pass
        for unit in ("dgidgateway.service", "ysfgateway.service"):
            if _is_unit_running_safe(unit):
                try:
                    _run_systemctl_control("restart", unit)
                except Exception:
                    pass
    return {"ok": True, "config": read_config_dict()}


def _read_sysfs_text(file_path: Path) -> Optional[str]:
    try:
        if file_path.is_file():
            raw = file_path.read_text(encoding="utf-8", errors="ignore").strip()
            cleaned = re.sub(r"[\x00-\x1f\x7f]", "", raw).strip()
            return cleaned[:80] if cleaned else None
    except OSError:
        return None
    return None


def _lookup_usb_sysfs_metadata(dev_name: str) -> tuple[Optional[str], Optional[str]]:
    if not SERIAL_DEV_NAME_RE.match(dev_name):
        return (None, None)
    sys_device = Path("/sys/class/tty") / dev_name / "device"
    if not sys_device.exists():
        return (None, None)
    try:
        resolved_sys = sys_device.resolve(strict=True)
    except OSError:
        return (None, None)

    for candidate in (resolved_sys.parent, resolved_sys.parent.parent):
        manufacturer = _read_sysfs_text(candidate / "manufacturer")
        product = _read_sysfs_text(candidate / "product")
        if manufacturer or product:
            return (manufacturer, product)
    return (None, None)


def scan_usb_serial_devices() -> dict:
    """Enumerate host-attached USB and Raspberry Pi GPIO UART serial modems safely via /dev and /sys."""
    dev_root = Path("/dev")
    by_id_dir = Path("/dev/serial/by-id")
    by_id_map: dict[str, str] = {}
    serial0_target: Optional[str] = None

    serial0_path = dev_root / "serial0"
    if serial0_path.exists():
        try:
            resolved_serial0 = serial0_path.resolve(strict=True)
            if resolved_serial0.parent == dev_root and SERIAL_DEV_NAME_RE.match(resolved_serial0.name):
                serial0_target = str(resolved_serial0)
        except OSError:
            serial0_target = None

    if by_id_dir.is_dir():
        try:
            for entry in sorted(by_id_dir.iterdir(), key=lambda p: p.name):
                try:
                    resolved = entry.resolve(strict=True)
                except OSError:
                    continue
                if resolved.parent == dev_root and SERIAL_DEV_NAME_RE.match(resolved.name):
                    by_id_map[str(resolved)] = str(entry)
        except OSError:
            pass

    discovered_paths: list[Path] = []
    if dev_root.is_dir():
        try:
            for entry in sorted(dev_root.iterdir(), key=lambda p: p.name):
                if SERIAL_DEV_NAME_RE.match(entry.name):
                    discovered_paths.append(entry)
        except OSError:
            pass

    devices: list[dict] = []
    for dev_path in discovered_paths:
        dev_str = str(dev_path)
        manufacturer, product = _lookup_usb_sysfs_metadata(dev_path.name)
        by_id_path = by_id_map.get(dev_str)
        is_pi_gpio_uart = serial0_target == dev_str
        if is_pi_gpio_uart and not by_id_path:
            by_id_path = "/dev/serial0"

        if product and manufacturer:
            label = f"{manufacturer} {product}"
        elif product:
            label = product
        elif is_pi_gpio_uart:
            label = f"Raspberry Pi GPIO UART ({dev_path.name} · GPIO 14/15)"
        elif by_id_path:
            label = Path(by_id_path).name.replace("usb-", "").replace("_", " ")
        elif dev_path.name == "ttyAMA10":
            label = "Raspberry Pi 5 Debug UART (ttyAMA10 · not GPIO header)"
        elif dev_path.name.startswith("ttyACM"):
            label = f"USB CDC-ACM Modem ({dev_path.name})"
        elif dev_path.name.startswith("ttyUSB"):
            label = f"USB Serial Adapter ({dev_path.name})"
        else:
            label = f"GPIO / UART Serial Device ({dev_path.name})"

        accessible = os.access(dev_str, os.R_OK | os.W_OK)
        devices.append(
            {
                "path": dev_str,
                "byIdPath": by_id_path,
                "label": label,
                "manufacturer": manufacturer or ("Raspberry Pi GPIO" if is_pi_gpio_uart else None),
                "product": product or ("PL011 Hardware UART" if is_pi_gpio_uart else None),
                "accessible": accessible,
                "simulated": False,
            }
        )

    if not devices and MOCK_MODE:
        devices.extend(
            [
                {
                    "path": "/dev/ttyACM0",
                    "byIdPath": "/dev/serial/by-id/usb-STMicroelectronics_MMDVM_HS_ZUMspot-if00",
                    "label": "ZUM Radio ZUMspot-USB (Simulated)",
                    "manufacturer": "ZUM Radio / STMicroelectronics",
                    "product": "ZUMspot-USB ADF7021",
                    "accessible": True,
                    "simulated": True,
                },
                {
                    "path": "/dev/ttyAMA0",
                    "byIdPath": "/dev/serial0",
                    "label": "Raspberry Pi GPIO UART (ttyAMA0 · GPIO 14/15 · Simulated)",
                    "manufacturer": "Raspberry Pi GPIO",
                    "product": "Generic MMDVM_HS Hat (Simplex / Duplex)",
                    "accessible": True,
                    "simulated": True,
                },
            ]
        )

    i2c_devices: list[dict] = []
    if dev_root.is_dir():
        try:
            for entry in sorted(dev_root.iterdir(), key=lambda p: p.name):
                if re.match(r"^i2c-\d+$", entry.name):
                    i2c_str = str(entry)
                    i2c_devices.append(
                        {
                            "path": i2c_str,
                            "accessible": os.access(i2c_str, os.R_OK | os.W_OK),
                            "simulated": False,
                        }
                    )
        except OSError:
            pass

    if not i2c_devices and MOCK_MODE:
        i2c_devices.append({"path": "/dev/i2c-1", "accessible": True, "simulated": True})

    return {
        "devices": devices,
        "i2cDevices": i2c_devices,
        "usbBusMounted": Path("/dev/bus/usb").exists(),
        "mockMode": MOCK_MODE,
    }


@app.get("/api/modem/devices")
async def api_list_modem_devices():
    return scan_usb_serial_devices()


class ModemProbeRequest(BaseModel):
    preferredPort: Optional[str] = Field(default=None, max_length=64)
    preferredBaud: Optional[int] = Field(default=None, ge=9600, le=921600)


@app.post("/api/modem/probe")
async def api_probe_modem(payload: Optional[ModemProbeRequest] = None):
    from backend.modem_probe import probe_modems

    cfg = read_config_dict()
    modem_cfg = cfg.get("modem", {})
    preferred_port = (payload.preferredPort if payload and payload.preferredPort else None) or modem_cfg.get("uartPort")
    preferred_baud = (payload.preferredBaud if payload and payload.preferredBaud else None) or modem_cfg.get("uartSpeed")

    def _systemctl_runner(action: str, unit: str) -> tuple[int, str]:
        try:
            out = _run_systemctl_control(action, unit)  # type: ignore[arg-type]
            return (0, out)
        except Exception as exc:
            return (1, str(exc))

    return await asyncio.to_thread(
        probe_modems,
        preferred_port=preferred_port,
        preferred_baud=preferred_baud,
        mmdvm_service=MMDVM_SERVICE,
        pause_mmdvm=not MOCK_MODE,
        systemctl_runner=_systemctl_runner,
        mock_mode=MOCK_MODE,
    )


@app.post("/api/service/{action}")
async def api_service_control(action: Literal["start", "stop", "restart"]):
    return run_service_action(action)


# ---------------------------------------------------------------------------
# GitHub Self-Update (https://github.com/shawpbx/MultiStar-Console)
# ---------------------------------------------------------------------------
GITHUB_REPO_URL = "https://github.com/shawpbx/MultiStar-Console.git"
UPDATER_BIN = Path("/usr/local/sbin/multistarconsole-update")
UPDATE_STATE_FILE = MMDVM_LOG_DIR / "multistarconsole-update.json"
_mock_update_state: dict = {
    "status": "idle",
    "step": "idle",
    "message": "",
    "commit": None,
    "updatedAt": None,
}


def _read_local_git_commit() -> Optional[str]:
    commit_file = PROJECT_ROOT / ".git-commit"
    if commit_file.is_file():
        try:
            val = commit_file.read_text(encoding="utf-8", errors="ignore").strip()
            if val:
                return val[:12]
        except OSError:
            pass
    if (PROJECT_ROOT / ".git").exists():
        try:
            proc = subprocess.run(
                ["git", "-C", str(PROJECT_ROOT), "rev-parse", "--short", "HEAD"],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return proc.stdout.strip()[:12]
        except (OSError, subprocess.SubprocessError):
            pass
    return None


def _fetch_remote_git_commit() -> Optional[str]:
    if MOCK_MODE:
        return "latest"
    try:
        proc = subprocess.run(
            ["git", "ls-remote", GITHUB_REPO_URL, "HEAD"],
            capture_output=True,
            text=True,
            timeout=6,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            sha = proc.stdout.strip().split()[0]
            return sha[:7] if sha else None
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _read_update_state(check_remote: bool = False) -> dict:
    current_commit = _read_local_git_commit() or ("mock-dev" if MOCK_MODE else None)
    remote_commit = _fetch_remote_git_commit() if check_remote else None

    if MOCK_MODE:
        st = _mock_update_state
        return {
            "status": st["status"],
            "step": st["step"],
            "message": st["message"],
            "currentCommit": st["commit"] or current_commit,
            "remoteCommit": remote_commit,
            "updateAvailable": False,
            "repoUrl": GITHUB_REPO_URL,
            "updatedAt": st["updatedAt"],
            "mockMode": True,
        }

    stored: dict = {"status": "idle", "step": "idle", "message": "", "commit": None, "updatedAt": None}
    if UPDATE_STATE_FILE.is_file():
        try:
            loaded = json.loads(UPDATE_STATE_FILE.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                stored.update(loaded)
        except (OSError, json.JSONDecodeError):
            pass

    update_available = bool(
        remote_commit and current_commit and not remote_commit.startswith(current_commit) and not current_commit.startswith(remote_commit)
    )
    return {
        "status": stored.get("status", "idle"),
        "step": stored.get("step", "idle"),
        "message": stored.get("message", ""),
        "currentCommit": current_commit or stored.get("commit"),
        "remoteCommit": remote_commit,
        "updateAvailable": update_available,
        "repoUrl": GITHUB_REPO_URL,
        "updatedAt": stored.get("updatedAt"),
        "mockMode": False,
    }


@app.get("/api/system/update")
async def api_get_system_update(check: bool = False):
    return await asyncio.to_thread(_read_update_state, check)


@app.post("/api/system/update")
async def api_trigger_system_update():
    if MOCK_MODE:
        if _mock_update_state["status"] == "updating":
            raise HTTPException(status_code=409, detail="GitHub update is already in progress.")

        now_iso = datetime.now(timezone.utc).isoformat()
        _mock_update_state.update(
            {
                "status": "updating",
                "step": "cloning",
                "message": "Fetching latest code from github.com/shawpbx/MultiStar-Console (Simulated)...",
                "updatedAt": now_iso,
            }
        )

        async def _finish_mock_update() -> None:
            await asyncio.sleep(1.0)
            _mock_update_state.update(
                {
                    "status": "updating",
                    "step": "building",
                    "message": "Building MultiStarConsole web UI (Simulated)...",
                    "updatedAt": datetime.now(timezone.utc).isoformat(),
                }
            )
            await asyncio.sleep(1.1)
            _mock_update_state.update(
                {
                    "status": "completed",
                    "step": "done",
                    "message": "Simulated GitHub update complete (Mock Mode).",
                    "commit": "main-ok",
                    "updatedAt": datetime.now(timezone.utc).isoformat(),
                }
            )

        asyncio.create_task(_finish_mock_update())
        return {"ok": True, "state": _read_update_state(False)}

    current = _read_update_state(False)
    if current["status"] == "updating":
        raise HTTPException(status_code=409, detail="A GitHub update is already in progress.")

    if not UPDATER_BIN.is_file():
        raise HTTPException(
            status_code=500,
            detail="GitHub updater helper (/usr/local/sbin/multistarconsole-update) is not installed yet. Pull the repo and run sudo ./install.sh once to enable one-click updates.",
        )

    is_root = hasattr(os, "geteuid") and os.geteuid() == 0
    if not is_root:
        sudo_bin = shutil.which("sudo")
        if not sudo_bin:
            raise HTTPException(status_code=500, detail="sudo not found on host.")
        check_proc = subprocess.run(
            [sudo_bin, "-n", "-l", str(UPDATER_BIN)],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if check_proc.returncode != 0:
            raise HTTPException(
                status_code=500,
                detail="sudoers policy for /usr/local/sbin/multistarconsole-update is not installed yet. Re-run sudo ./install.sh once to enable one-click GitHub updates.",
            )
        cmd = [sudo_bin, "-n", str(UPDATER_BIN)]
    else:
        cmd = [str(UPDATER_BIN)]

    # Seed state file before spawning detached updater so polling sees 'updating' immediately
    try:
        MMDVM_LOG_DIR.mkdir(parents=True, exist_ok=True)
        UPDATE_STATE_FILE.write_text(
            json.dumps(
                {
                    "status": "updating",
                    "step": "starting",
                    "message": "Starting GitHub update from github.com/shawpbx/MultiStar-Console...",
                    "commit": current.get("currentCommit"),
                    "updatedAt": datetime.now(timezone.utc).isoformat(),
                }
            ),
            encoding="utf-8",
        )
    except OSError:
        pass

    subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    return {"ok": True, "state": _read_update_state(False)}


# ---------------------------------------------------------------------------
# Reflector Host File Updater (YSF, P25, NXDN, FCS)
# ---------------------------------------------------------------------------
class HostFilesUpdateRequest(BaseModel):
    targets: Optional[list[Literal["ysf", "p25", "nxdn"]]] = None


@app.get("/api/hostfiles")
async def api_get_hostfiles():
    from backend.hostfiles import get_hostfiles_status

    return await asyncio.to_thread(get_hostfiles_status, MMDVM_INI_PATH.parent, MOCK_MODE)


@app.post("/api/hostfiles/update")
async def api_update_hostfiles(payload: Optional[HostFilesUpdateRequest] = None):
    from backend.hostfiles import update_host_files

    targets = payload.targets if payload and payload.targets else ["ysf", "p25", "nxdn"]
    return await asyncio.to_thread(
        update_host_files,
        MMDVM_INI_PATH.parent,
        targets,
        _restart_unit_if_available,
        MOCK_MODE,
    )


# ---------------------------------------------------------------------------
# Cross-Mode Bridges (YSF2DMR, DMR2YSF, YSF2P25, YSF2NXDN, DMR2NXDN)
# ---------------------------------------------------------------------------
class Ysf2DmrPayload(BaseModel):
    enable: bool = False
    startupDstId: int = Field(91, ge=1, le=16777215)
    startupPC: bool = False
    dmrNetworkAddress: str = Field("3102.master.brandmeister.network", min_length=1, max_length=128)
    dmrNetworkPort: int = Field(62031, ge=1, le=65535)
    dmrNetworkLocal: int = Field(62036, ge=1, le=65535)
    enableWiresX: bool = True
    dropDynamicGroups: bool = True
    dmrPassword: Optional[str] = Field(default=None, max_length=128)
    clearPassword: bool = False

    @field_validator("dmrNetworkAddress")
    @classmethod
    def validate_addr(cls, v: str) -> str:
        cleaned = v.replace("\r", "").replace("\n", "").strip()
        if not HOST_RE.match(cleaned):
            raise ValueError("YSF2DMR DMR Network address must be a valid hostname or IPv4 address.")
        return cleaned

    @field_validator("dmrPassword")
    @classmethod
    def sanitize_pw(cls, v: Optional[str]) -> Optional[str]:
        return None if v is None else v.replace("\r", "").replace("\n", "")


class Dmr2YsfPayload(BaseModel):
    enable: bool = False
    defaultTG: int = Field(70001, ge=1, le=16777215)
    ysfStartupHost: str = Field("US-AmericaLink", max_length=64)
    ysfNetworkAddress: str = Field("americalink.ysfreflector.de", min_length=1, max_length=128)
    ysfNetworkPort: int = Field(42000, ge=1, le=65535)
    ysfLocalPort: int = Field(42013, ge=1, le=65535)

    @field_validator("ysfStartupHost")
    @classmethod
    def sanitize_host_name(cls, v: str) -> str:
        return v.replace("\r", "").replace("\n", "").strip()

    @field_validator("ysfNetworkAddress")
    @classmethod
    def validate_addr(cls, v: str) -> str:
        cleaned = v.replace("\r", "").replace("\n", "").strip()
        if not HOST_RE.match(cleaned):
            raise ValueError("DMR2YSF network address must be a valid hostname or IPv4 address.")
        return cleaned


class Ysf2P25Payload(BaseModel):
    enable: bool = False
    startupDstId: int = Field(10200, ge=1, le=65535)
    p25NetworkAddress: str = Field("127.0.0.1", min_length=1, max_length=128)
    p25NetworkPort: int = Field(42020, ge=1, le=65535)
    p25LocalPort: int = Field(42014, ge=1, le=65535)

    @field_validator("p25NetworkAddress")
    @classmethod
    def validate_addr(cls, v: str) -> str:
        cleaned = v.replace("\r", "").replace("\n", "").strip()
        if not HOST_RE.match(cleaned):
            raise ValueError("YSF2P25 network address must be a valid hostname or IPv4 address.")
        return cleaned


class Ysf2NxdnPayload(BaseModel):
    enable: bool = False
    startupDstId: int = Field(65000, ge=1, le=65535)
    nxdnNetworkAddress: str = Field("127.0.0.1", min_length=1, max_length=128)
    nxdnNetworkPort: int = Field(14021, ge=1, le=65535)
    nxdnLocalPort: int = Field(42015, ge=1, le=65535)

    @field_validator("nxdnNetworkAddress")
    @classmethod
    def validate_addr(cls, v: str) -> str:
        cleaned = v.replace("\r", "").replace("\n", "").strip()
        if not HOST_RE.match(cleaned):
            raise ValueError("YSF2NXDN network address must be a valid hostname or IPv4 address.")
        return cleaned


class Dmr2NxdnPayload(BaseModel):
    enable: bool = False
    defaultTG: int = Field(65000, ge=1, le=16777215)
    startupDstId: int = Field(65000, ge=1, le=65535)
    nxdnNetworkAddress: str = Field("127.0.0.1", min_length=1, max_length=128)
    nxdnNetworkPort: int = Field(14021, ge=1, le=65535)
    nxdnLocalPort: int = Field(14022, ge=1, le=65535)

    @field_validator("nxdnNetworkAddress")
    @classmethod
    def validate_addr(cls, v: str) -> str:
        cleaned = v.replace("\r", "").replace("\n", "").strip()
        if not HOST_RE.match(cleaned):
            raise ValueError("DMR2NXDN network address must be a valid hostname or IPv4 address.")
        return cleaned


class CrossModePayload(BaseModel):
    ysf2dmr: Ysf2DmrPayload
    dmr2ysf: Dmr2YsfPayload
    ysf2p25: Ysf2P25Payload
    ysf2nxdn: Ysf2NxdnPayload
    dmr2nxdn: Dmr2NxdnPayload
    syncServices: bool = False


def _get_bridge_status(bridge: str) -> dict:
    if MOCK_MODE:
        running = bool(state.mock_bridges.get(bridge, False))
        return {"program": bridge, "running": running, "state": "RUNNING" if running else "STOPPED"}
    unit = f"{bridge}.service"
    try:
        running, label, _, _ = _query_systemd_unit(unit)
        return {"program": bridge, "running": running, "state": label}
    except FileNotFoundError:
        return {"program": bridge, "running": False, "state": "UNAVAILABLE"}


def _control_bridge_service(bridge: str, action: Literal["start", "stop", "restart"]) -> dict:
    if bridge not in ALLOWED_BRIDGES:
        raise HTTPException(status_code=400, detail="Unsupported Cross-Mode bridge")
    if action not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=400, detail="Unsupported service action")

    if MOCK_MODE:
        ts = format_mmdvm_timestamp()
        if action == "stop":
            state.mock_bridges[bridge] = False
        else:
            state.mock_bridges[bridge] = True
        append_log_line(f"I: {ts} systemctl {action} {bridge}.service: ok (MOCK_MODE)")
        return _get_bridge_status(bridge)

    unit = f"{bridge}.service"
    try:
        _run_systemctl_control(action, unit)
        return _get_bridge_status(bridge)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="systemctl is not available on this host") from exc


def read_crossmode_dict() -> dict:
    if not CROSSMODE_INI_PATH.exists():
        raise HTTPException(status_code=404, detail=f"CrossMode.ini not found at {CROSSMODE_INI_PATH}")
    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str
    parser.read(CROSSMODE_INI_PATH, encoding="utf-8")
    raw_text = CROSSMODE_INI_PATH.read_text(encoding="utf-8")
    existing_pw = parser.get("YSF2DMR", "DMRPassword", fallback="").strip()

    return {
        "iniPath": str(CROSSMODE_INI_PATH),
        "ysf2dmr": {
            "enable": _get_bool(parser, "YSF2DMR", "Enable", False),
            "startupDstId": _get_int(parser, "YSF2DMR", "StartupDstId", 91),
            "startupPC": _get_bool(parser, "YSF2DMR", "StartupPC", False),
            "dmrNetworkAddress": parser.get("YSF2DMR", "DMRNetworkAddress", fallback="3102.master.brandmeister.network").strip(),
            "dmrNetworkPort": _get_int(parser, "YSF2DMR", "DMRNetworkPort", 62031),
            "dmrNetworkLocal": _get_int(parser, "YSF2DMR", "DMRNetworkLocal", 62036),
            "enableWiresX": _get_bool(parser, "YSF2DMR", "EnableWiresX", True),
            "dropDynamicGroups": _get_bool(parser, "YSF2DMR", "DropDynamicGroups", True),
            "hasPassword": bool(existing_pw),
        },
        "dmr2ysf": {
            "enable": _get_bool(parser, "DMR2YSF", "Enable", False),
            "defaultTG": _get_int(parser, "DMR2YSF", "DefaultTG", 70001),
            "ysfStartupHost": parser.get("DMR2YSF", "YSFStartupHost", fallback="").strip(),
            "ysfNetworkAddress": parser.get("DMR2YSF", "YSFNetworkAddress", fallback="127.0.0.1").strip(),
            "ysfNetworkPort": _get_int(parser, "DMR2YSF", "YSFNetworkPort", 42000),
            "ysfLocalPort": _get_int(parser, "DMR2YSF", "YSFLocalPort", 42013),
        },
        "ysf2p25": {
            "enable": _get_bool(parser, "YSF2P25", "Enable", False),
            "startupDstId": _get_int(parser, "YSF2P25", "StartupDstId", 10200),
            "p25NetworkAddress": parser.get("YSF2P25", "P25NetworkAddress", fallback="127.0.0.1").strip(),
            "p25NetworkPort": _get_int(parser, "YSF2P25", "P25NetworkPort", 42020),
            "p25LocalPort": _get_int(parser, "YSF2P25", "P25LocalPort", 42014),
        },
        "ysf2nxdn": {
            "enable": _get_bool(parser, "YSF2NXDN", "Enable", False),
            "startupDstId": _get_int(parser, "YSF2NXDN", "StartupDstId", 65000),
            "nxdnNetworkAddress": parser.get("YSF2NXDN", "NXDNNetworkAddress", fallback="127.0.0.1").strip(),
            "nxdnNetworkPort": _get_int(parser, "YSF2NXDN", "NXDNNetworkPort", 14021),
            "nxdnLocalPort": _get_int(parser, "YSF2NXDN", "NXDNLocalPort", 42015),
        },
        "dmr2nxdn": {
            "enable": _get_bool(parser, "DMR2NXDN", "Enable", False),
            "defaultTG": _get_int(parser, "DMR2NXDN", "DefaultTG", 65000),
            "startupDstId": _get_int(parser, "DMR2NXDN", "StartupDstId", 65000),
            "nxdnNetworkAddress": parser.get("DMR2NXDN", "NXDNNetworkAddress", fallback="127.0.0.1").strip(),
            "nxdnNetworkPort": _get_int(parser, "DMR2NXDN", "NXDNNetworkPort", 14021),
            "nxdnLocalPort": _get_int(parser, "DMR2NXDN", "NXDNLocalPort", 14022),
        },
        "processes": {b: _get_bridge_status(b) for b in ALLOWED_BRIDGES},
        "rawIni": _mask_ini_secrets(raw_text),
    }


def write_crossmode_preserving_comments(payload: CrossModePayload) -> None:
    ysf2dmr_updates: dict[str, str] = {
        "Enable": "1" if payload.ysf2dmr.enable else "0",
        "StartupDstId": str(payload.ysf2dmr.startupDstId),
        "StartupPC": "1" if payload.ysf2dmr.startupPC else "0",
        "DMRNetworkAddress": payload.ysf2dmr.dmrNetworkAddress,
        "DMRNetworkPort": str(payload.ysf2dmr.dmrNetworkPort),
        "DMRNetworkLocal": str(payload.ysf2dmr.dmrNetworkLocal),
        "EnableWiresX": "1" if payload.ysf2dmr.enableWiresX else "0",
        "DropDynamicGroups": "1" if payload.ysf2dmr.dropDynamicGroups else "0",
    }
    if payload.ysf2dmr.clearPassword:
        ysf2dmr_updates["DMRPassword"] = ""
    elif payload.ysf2dmr.dmrPassword:
        ysf2dmr_updates["DMRPassword"] = payload.ysf2dmr.dmrPassword

    updates: dict[str, dict[str, str]] = {
        "YSF2DMR": ysf2dmr_updates,
        "DMR2YSF": {
            "Enable": "1" if payload.dmr2ysf.enable else "0",
            "DefaultTG": str(payload.dmr2ysf.defaultTG),
            "YSFStartupHost": payload.dmr2ysf.ysfStartupHost,
            "YSFNetworkAddress": payload.dmr2ysf.ysfNetworkAddress,
            "YSFNetworkPort": str(payload.dmr2ysf.ysfNetworkPort),
            "YSFLocalPort": str(payload.dmr2ysf.ysfLocalPort),
        },
        "YSF2P25": {
            "Enable": "1" if payload.ysf2p25.enable else "0",
            "StartupDstId": str(payload.ysf2p25.startupDstId),
            "P25NetworkAddress": payload.ysf2p25.p25NetworkAddress,
            "P25NetworkPort": str(payload.ysf2p25.p25NetworkPort),
            "P25LocalPort": str(payload.ysf2p25.p25LocalPort),
        },
        "YSF2NXDN": {
            "Enable": "1" if payload.ysf2nxdn.enable else "0",
            "StartupDstId": str(payload.ysf2nxdn.startupDstId),
            "NXDNNetworkAddress": payload.ysf2nxdn.nxdnNetworkAddress,
            "NXDNNetworkPort": str(payload.ysf2nxdn.nxdnNetworkPort),
            "NXDNLocalPort": str(payload.ysf2nxdn.nxdnLocalPort),
        },
        "DMR2NXDN": {
            "Enable": "1" if payload.dmr2nxdn.enable else "0",
            "DefaultTG": str(payload.dmr2nxdn.defaultTG),
            "StartupDstId": str(payload.dmr2nxdn.startupDstId),
            "NXDNNetworkAddress": payload.dmr2nxdn.nxdnNetworkAddress,
            "NXDNNetworkPort": str(payload.dmr2nxdn.nxdnNetworkPort),
            "NXDNLocalPort": str(payload.dmr2nxdn.nxdnLocalPort),
        },
    }

    lines = CROSSMODE_INI_PATH.read_text(encoding="utf-8").splitlines()
    current_section: Optional[str] = None
    applied: dict[str, set[str]] = {sec: set() for sec in updates}
    output: list[str] = []

    def flush_missing(section_name: Optional[str]) -> None:
        if section_name and section_name in updates:
            for k, v in updates[section_name].items():
                if k not in applied[section_name]:
                    output.append(f"{k}={v}")
                    applied[section_name].add(k)

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            flush_missing(current_section)
            current_section = stripped[1:-1].strip()
            output.append(line)
            continue
        if current_section in updates and "=" in line and not stripped.startswith(("#", ";")):
            key = line.split("=", 1)[0].strip()
            if key in updates[current_section]:
                output.append(f"{key}={updates[current_section][key]}")
                applied[current_section].add(key)
                continue
        output.append(line)

    flush_missing(current_section)
    CROSSMODE_INI_PATH.write_text("\n".join(output) + "\n", encoding="utf-8")


@app.get("/api/crossmode")
async def api_get_crossmode():
    return read_crossmode_dict()


@app.put("/api/crossmode")
async def api_update_crossmode(payload: CrossModePayload):
    write_crossmode_preserving_comments(payload)
    if payload.syncServices:
        desired = {
            "ysf2dmr": payload.ysf2dmr.enable,
            "dmr2ysf": payload.dmr2ysf.enable,
            "ysf2p25": payload.ysf2p25.enable,
            "ysf2nxdn": payload.ysf2nxdn.enable,
            "dmr2nxdn": payload.dmr2nxdn.enable,
        }
        for bridge, should_run in desired.items():
            _control_bridge_service(bridge, "restart" if should_run else "stop")
    return {"ok": True, "crossmode": read_crossmode_dict()}


@app.post("/api/crossmode/{bridge}/{action}")
async def api_crossmode_service(
    bridge: Literal["ysf2dmr", "dmr2ysf", "ysf2p25", "ysf2nxdn", "dmr2nxdn"],
    action: Literal["start", "stop", "restart"],
):
    status = _control_bridge_service(bridge, action)
    return {"ok": True, "bridge": bridge, "action": action, "process": status, "crossmode": read_crossmode_dict()}


# ---------------------------------------------------------------------------
# Digital Mode Talkgroup / Reflector Connections (DMR, YSF, D-Star, P25, NXDN)
# ---------------------------------------------------------------------------
class ModeConnectPayload(BaseModel):
    target: str = Field(..., min_length=1, max_length=64)
    slot: Optional[Literal[1, 2]] = None


class ModeDisconnectPayload(BaseModel):
    slot: Optional[Literal[1, 2]] = None


def _parse_dmr_options_link(options_raw: str) -> Optional[tuple[int, str]]:
    match = re.search(r"(?:^|;)\s*TS([12])_1=(\d{1,8})\s*(?:;|$)", options_raw, re.IGNORECASE)
    if not match:
        return None
    return (1 if match.group(1) == "1" else 2, match.group(2))


def _update_dmr_options_link(existing_options: str, tg: Optional[int], slot: int) -> str:
    tokens = [
        t.strip()
        for t in existing_options.split(";")
        if t.strip() and not re.match(r"^TS[12]_1=", t.strip(), re.IGNORECASE)
    ]
    if tg is not None:
        tokens.append(f"TS{slot}_1={tg}")
    return ";".join(tokens) + ";" if tokens else ""


def _read_ini_key(ini_path: Path, section: str, key: str) -> str:
    if not ini_path.is_file():
        return ""
    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str
    parser.read(ini_path, encoding="utf-8")
    return parser.get(section, key, fallback="").strip()


def _is_unit_running_safe(unit: str) -> bool:
    if MOCK_MODE:
        return _get_mock_unit_running(unit)
    try:
        running, _, _, _ = _query_systemd_unit(unit)
        return running
    except (FileNotFoundError, HTTPException):
        return False


def _restart_unit_if_available(unit: str) -> None:
    if MOCK_MODE:
        return
    try:
        _run_systemctl_control("restart", unit)
    except (FileNotFoundError, HTTPException, OSError, subprocess.SubprocessError):
        pass


def read_mode_connections() -> dict:
    cfg_dir = MMDVM_INI_PATH.parent
    ysf_ini = cfg_dir / "YSFGateway.ini"
    p25_ini = cfg_dir / "P25Gateway.ini"
    nxdn_ini = cfg_dir / "NXDNGateway.ini"
    dstar_ini = cfg_dir / "DStarReflector.ini"

    dmr_options = _read_ini_key(MMDVM_INI_PATH, "DMR Network", "Options")
    dmr_link = _parse_dmr_options_link(dmr_options)
    default_slot = 1 if _read_ini_key(MMDVM_INI_PATH, "General", "Duplex") == "1" else 2

    ysf_target = _read_ini_key(ysf_ini, "Network", "Startup")
    p25_target = _read_ini_key(p25_ini, "Network", "Startup")
    nxdn_target = _read_ini_key(nxdn_ini, "Network", "Startup")
    dstar_target = _read_ini_key(dstar_ini, "Network", "Startup")

    mmdvm_running = _is_unit_running_safe(MMDVM_SERVICE)

    return {
        "modes": {
            "dmr": {
                "mode": "dmr",
                "label": "DMR",
                "target": dmr_link[1] if dmr_link else "",
                "connected": dmr_link is not None,
                "slot": dmr_link[0] if dmr_link else default_slot,
                "service": MMDVM_SERVICE,
                "serviceRunning": mmdvm_running,
                "configFile": MMDVM_INI_PATH.name,
                "updatedAt": state.connection_updated_at["dmr"],
            },
            "ysf": {
                "mode": "ysf",
                "label": "YSF",
                "target": ysf_target,
                "connected": bool(ysf_target),
                "service": "ysfgateway.service",
                "serviceRunning": _is_unit_running_safe("ysfgateway.service"),
                "configFile": "YSFGateway.ini",
                "updatedAt": state.connection_updated_at["ysf"],
            },
            "dstar": {
                "mode": "dstar",
                "label": "D-Star",
                "target": dstar_target,
                "connected": bool(dstar_target),
                "service": MMDVM_SERVICE,
                "serviceRunning": mmdvm_running,
                "configFile": "DStarReflector.ini",
                "updatedAt": state.connection_updated_at["dstar"],
            },
            "p25": {
                "mode": "p25",
                "label": "P25",
                "target": p25_target,
                "connected": bool(p25_target),
                "service": "p25gateway.service",
                "serviceRunning": _is_unit_running_safe("p25gateway.service"),
                "configFile": "P25Gateway.ini",
                "updatedAt": state.connection_updated_at["p25"],
            },
            "nxdn": {
                "mode": "nxdn",
                "label": "NXDN",
                "target": nxdn_target,
                "connected": bool(nxdn_target),
                "service": "nxdngateway.service",
                "serviceRunning": _is_unit_running_safe("nxdngateway.service"),
                "configFile": "NXDNGateway.ini",
                "updatedAt": state.connection_updated_at["nxdn"],
            },
        },
        "mockMode": MOCK_MODE,
    }


def _apply_mode_connection(mode: str, raw_target: Optional[str], slot: Optional[int] = None) -> str:
    cfg_dir = MMDVM_INI_PATH.parent
    ts = format_mmdvm_timestamp()
    now_iso = datetime.now(timezone.utc).isoformat()

    if mode == "dmr":
        resolved_slot = 1 if slot == 1 else 2
        dmrgw_ini = cfg_dir / "DMRGateway.ini"
        existing = _read_ini_key(MMDVM_INI_PATH, "DMR Network", "Options") or _read_ini_key(dmrgw_ini, "DMR Network 1", "Options")
        if raw_target is None:
            next_opts = _update_dmr_options_link(existing, None, resolved_slot)
            _patch_ini_file(MMDVM_INI_PATH, {"DMR Network": {"Options": next_opts}})
            if dmrgw_ini.is_file():
                _patch_ini_file(dmrgw_ini, {"DMR Network 1": {"Options": next_opts}})
                _restart_unit_if_available("dmrgateway.service")
            _restart_unit_if_available(MMDVM_SERVICE)
            state.connection_updated_at["dmr"] = now_iso
            if MOCK_MODE:
                append_log_line(f"M: {ts} DMR Slot {resolved_slot}, unlinked static talkgroup (Options cleared)")
            return "Unlinked DMR static talkgroup."

        cleaned = raw_target.replace("\r", "").replace("\n", "").strip()
        if not cleaned.isdigit():
            raise HTTPException(status_code=400, detail="DMR Talkgroup must be a numeric TG ID (1-16777215).")
        tg_num = int(cleaned)
        if tg_num < 1 or tg_num > 16777215:
            raise HTTPException(status_code=400, detail="DMR Talkgroup must be between 1 and 16777215.")
        next_opts = _update_dmr_options_link(existing, tg_num, resolved_slot)
        _patch_ini_file(MMDVM_INI_PATH, {"DMR Network": {"Options": next_opts}})
        if dmrgw_ini.is_file():
            _patch_ini_file(dmrgw_ini, {"DMR Network 1": {"Options": next_opts}})
            _restart_unit_if_available("dmrgateway.service")
        _restart_unit_if_available(MMDVM_SERVICE)
        state.connection_updated_at["dmr"] = now_iso
        if MOCK_MODE:
            append_log_line(f"M: {ts} DMR Slot {resolved_slot}, linked static talkgroup TG {tg_num} via DMRGateway")
        return f"Linked DMR Slot {resolved_slot} to TG {tg_num}."

    if mode == "ysf":
        ysf_ini = cfg_dir / "YSFGateway.ini"
        if not ysf_ini.is_file():
            raise HTTPException(status_code=404, detail="YSFGateway.ini not found.")
        if raw_target is None:
            _patch_ini_file(ysf_ini, {"Network": {"Startup": "", "Revert": "0"}})
            _restart_unit_if_available("ysfgateway.service")
            state.connection_updated_at["ysf"] = now_iso
            if MOCK_MODE:
                append_log_line(f"M: {ts} YSFGateway, unlinked from YSF reflector")
            return "Unlinked YSF reflector."
        room = raw_target.replace("\r", "").replace("\n", "").strip()
        if not YSF_ROOM_RE.match(room):
            raise HTTPException(
                status_code=400,
                detail="YSF room/reflector must be 1-32 characters (letters, digits, spaces, ., _, -).",
            )
        matched_id: Optional[str] = None
        if not MOCK_MODE:
            from backend.hostfiles import resolve_ysf_target

            resolved_room, matched_id, resolve_err = resolve_ysf_target(cfg_dir, room)
            if resolve_err:
                raise HTTPException(status_code=400, detail=resolve_err)
            room = resolved_room
        ysf_updates: dict[str, dict[str, str]] = {"Network": {"Startup": room, "Revert": "1"}}
        ysf_json_path = cfg_dir / "YSFHosts.json"
        if ysf_json_path.is_file() and ysf_json_path.stat().st_size > 20:
            ysf_updates["YSF Network"] = {"Enable": "1", "Hosts": str(ysf_json_path)}
        _patch_ini_file(ysf_ini, ysf_updates)
        _restart_unit_if_available("ysfgateway.service")
        state.connection_updated_at["ysf"] = now_iso
        if MOCK_MODE:
            append_log_line(f"M: {ts} YSFGateway, linked to {room}")
        if matched_id and raw_target.strip().isdigit():
            return f"Resolved YSF #{matched_id} → {room} and linked YSFGateway."
        return f"Linked YSFGateway to {room}."

    if mode == "dstar":
        dstar_ini = cfg_dir / "DStarReflector.ini"
        if raw_target is None:
            if dstar_ini.is_file():
                _patch_ini_file(dstar_ini, {"Network": {"Startup": ""}}, create_if_missing=True)
            state.connection_updated_at["dstar"] = now_iso
            if MOCK_MODE:
                append_log_line(f"M: {ts} D-Star, unlinked reflector")
            return "Unlinked D-Star reflector."
        reflector = re.sub(r"\s+", "", raw_target.replace("\r", "").replace("\n", "").strip()).upper()
        if not DSTAR_REFLECTOR_RE.match(reflector):
            raise HTTPException(
                status_code=400,
                detail="D-Star reflector must match REF/XRF/DCS/XLX + 3 digits + module letter (e.g. REF030C).",
            )
        _patch_ini_file(dstar_ini, {"Network": {"Startup": reflector}}, create_if_missing=True)
        state.connection_updated_at["dstar"] = now_iso
        if MOCK_MODE:
            append_log_line(f"M: {ts} D-Star, linked to reflector {reflector}")
        return f"Linked D-Star reflector to {reflector}."

    if mode == "p25":
        p25_ini = cfg_dir / "P25Gateway.ini"
        if not p25_ini.is_file():
            raise HTTPException(status_code=404, detail="P25Gateway.ini not found.")
        if raw_target is None:
            _patch_ini_file(p25_ini, {"Network": {"Startup": ""}})
            _restart_unit_if_available("p25gateway.service")
            state.connection_updated_at["p25"] = now_iso
            if MOCK_MODE:
                append_log_line(f"M: {ts} P25Gateway, unlinked from P25 talkgroup")
            return "Unlinked P25 talkgroup."
        cleaned = raw_target.replace("\r", "").replace("\n", "").strip()
        if not cleaned.isdigit() or not (1 <= int(cleaned) <= 65535):
            raise HTTPException(status_code=400, detail="P25 Talkgroup must be between 1 and 65535.")
        tg_num = int(cleaned)
        _patch_ini_file(p25_ini, {"Network": {"Startup": str(tg_num)}})
        _restart_unit_if_available("p25gateway.service")
        state.connection_updated_at["p25"] = now_iso
        if MOCK_MODE:
            append_log_line(f"M: {ts} P25Gateway, linked to TG {tg_num}")
        return f"Linked P25Gateway to TG {tg_num}."

    nxdn_ini = cfg_dir / "NXDNGateway.ini"
    if not nxdn_ini.is_file():
        raise HTTPException(status_code=404, detail="NXDNGateway.ini not found.")
    if raw_target is None:
        _patch_ini_file(nxdn_ini, {"Network": {"Startup": ""}})
        _restart_unit_if_available("nxdngateway.service")
        state.connection_updated_at["nxdn"] = now_iso
        if MOCK_MODE:
            append_log_line(f"M: {ts} NXDNGateway, unlinked from NXDN talkgroup")
        return "Unlinked NXDN talkgroup."
    cleaned = raw_target.replace("\r", "").replace("\n", "").strip()
    if not cleaned.isdigit() or not (1 <= int(cleaned) <= 65535):
        raise HTTPException(status_code=400, detail="NXDN Talkgroup must be between 1 and 65535.")
    tg_num = int(cleaned)
    _patch_ini_file(nxdn_ini, {"Network": {"Startup": str(tg_num)}})
    _restart_unit_if_available("nxdngateway.service")
    state.connection_updated_at["nxdn"] = now_iso
    if MOCK_MODE:
        append_log_line(f"M: {ts} NXDNGateway, linked to TG {tg_num}")
    return f"Linked NXDNGateway to TG {tg_num}."


@app.get("/api/connections")
async def api_get_connections():
    return read_mode_connections()


@app.post("/api/connections/{mode}")
async def api_connect_mode(
    mode: Literal["dmr", "ysf", "dstar", "p25", "nxdn"],
    payload: ModeConnectPayload,
):
    message = _apply_mode_connection(mode, payload.target, payload.slot)
    return {"ok": True, "message": message, "connections": read_mode_connections()}


@app.post("/api/connections/{mode}/disconnect")
async def api_disconnect_mode(
    mode: Literal["dmr", "ysf", "dstar", "p25", "nxdn"],
    payload: Optional[ModeDisconnectPayload] = None,
):
    message = _apply_mode_connection(mode, None, payload.slot if payload else None)
    return {"ok": True, "message": message, "connections": read_mode_connections()}


# ---------------------------------------------------------------------------
# Controller-Agent (Push/Pull) Fleet Architecture
# ---------------------------------------------------------------------------
ALLOWED_FLEET_ROLES = {"standalone", "controller", "agent"}
ALLOWED_FLEET_COMMANDS = {"ping", "service_action", "tg_connect", "tg_disconnect", "config_sync"}


class _AgentRuntimeState:
    def __init__(self) -> None:
        self.sync_state: Literal["idle", "syncing", "connected", "error"] = "idle"
        self.last_sync_at: Optional[str] = None
        self.last_attempt_ts: float = 0.0
        self.last_error: Optional[str] = None
        self.controller_time: Optional[str] = None
        self.commands_executed: int = 0
        self.pending_acks: list[dict[str, Any]] = []
        self.in_flight: bool = False


agent_runtime = _AgentRuntimeState()


class FleetRolePayload(BaseModel):
    role: Literal["standalone", "controller", "agent"]


class FleetRegisterAgentPayload(BaseModel):
    name: str = Field(..., min_length=2, max_length=48)
    notes: str = Field("", max_length=120)


class FleetCommandPayload(BaseModel):
    type: Literal["ping", "service_action", "tg_connect", "tg_disconnect", "config_sync"]
    payload: dict[str, Any] = Field(default_factory=dict)


class AgentPermissionsPayload(BaseModel):
    allowServiceControl: Optional[bool] = None
    allowTgControl: Optional[bool] = None
    allowConfigPush: Optional[bool] = None


class AgentConfigPayload(BaseModel):
    controllerUrl: Optional[str] = Field(default=None, max_length=256)
    agentName: Optional[str] = Field(default=None, max_length=48)
    token: Optional[str] = Field(default=None, max_length=128)
    clearToken: bool = False
    pollIntervalSec: Optional[int] = Field(default=None, ge=5, le=300)
    permissions: Optional[AgentPermissionsPayload] = None


def _default_fleet_store() -> dict[str, Any]:
    return {
        "role": "standalone",
        "controller": {"agents": [], "commands": []},
        "agent": {
            "controllerUrl": "",
            "agentName": socket.gethostname()[:48] or "multistar-agent",
            "token": "",
            "tokenPrefix": "",
            "pollIntervalSec": 15,
            "permissions": {
                "allowServiceControl": True,
                "allowTgControl": True,
                "allowConfigPush": False,
            },
        },
        "auditLog": [],
    }


def _load_fleet_store() -> dict[str, Any]:
    base = _default_fleet_store()
    if not FLEET_CONFIG_PATH.is_file():
        return base
    try:
        parsed = json.loads(FLEET_CONFIG_PATH.read_text(encoding="utf-8"))
        if not isinstance(parsed, dict):
            return base
        role = str(parsed.get("role", "standalone")).lower()
        if role not in ALLOWED_FLEET_ROLES:
            role = "standalone"
        ctrl = parsed.get("controller") if isinstance(parsed.get("controller"), dict) else {}
        agt = parsed.get("agent") if isinstance(parsed.get("agent"), dict) else {}
        perms = agt.get("permissions") if isinstance(agt.get("permissions"), dict) else {}
        poll_raw = agt.get("pollIntervalSec", 15)
        try:
            poll_sec = max(5, min(300, int(poll_raw)))
        except (TypeError, ValueError):
            poll_sec = 15
        return {
            "role": role,
            "controller": {
                "agents": ctrl.get("agents") if isinstance(ctrl.get("agents"), list) else [],
                "commands": ctrl.get("commands") if isinstance(ctrl.get("commands"), list) else [],
            },
            "agent": {
                "controllerUrl": str(agt.get("controllerUrl") or ""),
                "agentName": (str(agt.get("agentName") or "").strip()[:48]) or base["agent"]["agentName"],
                "token": str(agt.get("token") or ""),
                "tokenPrefix": str(agt.get("tokenPrefix") or ""),
                "pollIntervalSec": poll_sec,
                "permissions": {
                    "allowServiceControl": perms.get("allowServiceControl", True) is not False,
                    "allowTgControl": perms.get("allowTgControl", True) is not False,
                    "allowConfigPush": bool(perms.get("allowConfigPush", False)),
                },
            },
            "auditLog": (parsed.get("auditLog") if isinstance(parsed.get("auditLog"), list) else [])[:60],
        }
    except (OSError, ValueError):
        return base


def _save_fleet_store(store: dict[str, Any]) -> None:
    FLEET_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = FLEET_CONFIG_PATH.with_suffix(".json.tmp")
    fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(store, indent=2) + "\n")
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise
    tmp_path.replace(FLEET_CONFIG_PATH)


def _hash_pairing_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _constant_time_token_matches(raw_token: str, expected_hex_hash: str) -> bool:
    if not raw_token or not expected_hex_hash or len(expected_hex_hash) != 64:
        return False
    return hmac.compare_digest(_hash_pairing_token(raw_token), expected_hex_hash)


def _generate_pairing_token() -> tuple[str, str, str]:
    token = f"msc_{secrets.token_urlsafe(28)}"
    return token, _hash_pairing_token(token), token[:12]


def _validate_controller_url(raw: str) -> str:
    cleaned = raw.strip().rstrip("/")
    if not cleaned:
        return ""
    parsed = urllib.parse.urlparse(cleaned)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise HTTPException(status_code=400, detail="Controller URL must be a valid http:// or https:// address.")
    host = (parsed.hostname or "").lower()
    if (
        not host
        or host == "169.254.169.254"
        or host.startswith("169.254.")
        or host in {"metadata.google.internal", "metadata.goog"}
        or host.startswith("fe80:")
    ):
        raise HTTPException(status_code=400, detail="Controller URL points to a blocked link-local or metadata host.")
    path_part = "" if parsed.path in {"", "/"} else parsed.path.rstrip("/")
    return f"{parsed.scheme}://{parsed.netloc}{path_part}"


def _append_fleet_audit(
    store: dict[str, Any],
    actor: Literal["controller", "agent"],
    agent_name: str,
    summary: str,
    outcome: Literal["ok", "warn", "error"] = "ok",
) -> None:
    store["auditLog"].insert(
        0,
        {
            "id": f"aud_{secrets.token_hex(6)}",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "actor": actor,
            "agentName": agent_name[:64],
            "summary": summary[:220],
            "outcome": outcome,
        },
    )
    store["auditLog"] = store["auditLog"][:60]


def _is_agent_online(agent: dict[str, Any]) -> bool:
    last_seen = agent.get("lastSeenAt")
    if not last_seen or not isinstance(last_seen, str):
        return False
    try:
        dt = datetime.fromisoformat(last_seen.replace("Z", "+00:00"))
        age_sec = (datetime.now(timezone.utc) - dt).total_seconds()
        threshold = max(45, int(agent.get("pollIntervalSec") or 15) * 3)
        return age_sec <= threshold
    except ValueError:
        return False


def _build_fleet_status_response(store: dict[str, Any]) -> dict[str, Any]:
    commands = store["controller"]["commands"]
    agents_out = []
    for a in store["controller"]["agents"]:
        queued_count = sum(
            1 for c in commands if c.get("agentId") == a.get("id") and c.get("status") in {"queued", "dispatched"}
        )
        agents_out.append(
            {
                "id": a["id"],
                "name": a["name"],
                "notes": a.get("notes", ""),
                "tokenPrefix": a.get("tokenPrefix", ""),
                "createdAt": a.get("createdAt"),
                "lastSeenAt": a.get("lastSeenAt"),
                "pollIntervalSec": a.get("pollIntervalSec", 15),
                "online": _is_agent_online(a),
                "queuedCommandCount": queued_count,
                "telemetry": a.get("telemetry"),
            }
        )
    return {
        "role": store["role"],
        "hostname": socket.gethostname(),
        "mockMode": MOCK_MODE,
        "controller": {
            "agents": agents_out,
            "commands": commands[:80],
        },
        "agent": {
            "controllerUrl": store["agent"]["controllerUrl"],
            "agentName": store["agent"]["agentName"],
            "hasToken": bool(store["agent"]["token"]),
            "tokenPrefix": store["agent"]["tokenPrefix"],
            "pollIntervalSec": store["agent"]["pollIntervalSec"],
            "permissions": store["agent"]["permissions"],
            "syncState": agent_runtime.sync_state,
            "lastSyncAt": agent_runtime.last_sync_at,
            "lastError": agent_runtime.last_error,
            "controllerTime": agent_runtime.controller_time,
            "commandsExecuted": agent_runtime.commands_executed,
        },
        "auditLog": store["auditLog"],
    }


def _build_local_telemetry_snapshot(permissions: dict[str, bool]) -> dict[str, Any]:
    cfg = read_config_dict()
    svc = get_service_status()
    conns = read_mode_connections()
    recent_entries, _, _ = read_recent_entries(10)
    modes = cfg.get("modes", {})
    active_modes = [
        label
        for key, label in (("dmr", "DMR"), ("ysf", "YSF"), ("dstar", "D-Star"), ("p25", "P25"), ("nxdn", "NXDN"))
        if modes.get(key)
    ]
    conn_modes = conns.get("modes", {})
    return {
        "hostname": socket.gethostname(),
        "platform": f"{platform.system().lower()} {platform.machine()}",
        "callsign": cfg["callsign"],
        "dmrId": cfg["dmrId"],
        "rxFrequency": cfg["rxFrequency"],
        "txFrequency": cfg["txFrequency"],
        "duplex": cfg["duplex"],
        "uartPort": cfg["modem"]["uartPort"],
        "display": cfg["display"],
        "serviceRunning": svc["running"],
        "serviceState": svc["state"],
        "uptimeSeconds": svc.get("uptimeSeconds", 0),
        "activeModes": active_modes,
        "connections": {
            "dmr": {
                "target": conn_modes["dmr"]["target"],
                "connected": conn_modes["dmr"]["connected"],
                "slot": conn_modes["dmr"].get("slot", 2),
            },
            "ysf": {"target": conn_modes["ysf"]["target"], "connected": conn_modes["ysf"]["connected"]},
            "dstar": {"target": conn_modes["dstar"]["target"], "connected": conn_modes["dstar"]["connected"]},
            "p25": {"target": conn_modes["p25"]["target"], "connected": conn_modes["p25"]["connected"]},
            "nxdn": {"target": conn_modes["nxdn"]["target"], "connected": conn_modes["nxdn"]["connected"]},
        },
        "activeTransmission": svc.get("activeTransmission"),
        "recentHeard": recent_entries[:8],
        "permissions": permissions,
        "capturedAt": datetime.now(timezone.utc).isoformat(),
    }


def _execute_pulled_command_locally(cmd: dict[str, Any], permissions: dict[str, bool]) -> dict[str, Any]:
    cmd_id = str(cmd.get("id", ""))
    cmd_type = str(cmd.get("type", "")).lower()
    payload = cmd.get("payload") if isinstance(cmd.get("payload"), dict) else {}
    completed_at = datetime.now(timezone.utc).isoformat()
    try:
        if cmd_type == "ping":
            return {"id": cmd_id, "status": "completed", "result": "Pong · telemetry refreshed", "completedAt": completed_at}
        if cmd_type == "service_action":
            if not permissions.get("allowServiceControl", True):
                return {
                    "id": cmd_id,
                    "status": "rejected",
                    "result": "Blocked by local Agent permission (allowServiceControl=false)",
                    "completedAt": completed_at,
                }
            action = str(payload.get("action", "")).lower()
            if action not in ALLOWED_ACTIONS:
                return {"id": cmd_id, "status": "failed", "result": "Unsupported service action", "completedAt": completed_at}
            run_service_action(action)  # type: ignore[arg-type]
            return {"id": cmd_id, "status": "completed", "result": f"MMDVMHost {action} completed", "completedAt": completed_at}
        if cmd_type == "tg_connect":
            if not permissions.get("allowTgControl", True):
                return {
                    "id": cmd_id,
                    "status": "rejected",
                    "result": "Blocked by local Agent permission (allowTgControl=false)",
                    "completedAt": completed_at,
                }
            mode = str(payload.get("mode", "")).lower()
            if mode not in ALLOWED_DIGITAL_MODES:
                return {"id": cmd_id, "status": "failed", "result": "Unsupported digital mode", "completedAt": completed_at}
            target = str(payload.get("target", "")).strip()
            slot = 1 if payload.get("slot") == 1 else (2 if mode == "dmr" else None)
            msg = _apply_mode_connection(mode, target, slot)
            return {"id": cmd_id, "status": "completed", "result": msg, "completedAt": completed_at}
        if cmd_type == "tg_disconnect":
            if not permissions.get("allowTgControl", True):
                return {
                    "id": cmd_id,
                    "status": "rejected",
                    "result": "Blocked by local Agent permission (allowTgControl=false)",
                    "completedAt": completed_at,
                }
            mode = str(payload.get("mode", "")).lower()
            if mode not in ALLOWED_DIGITAL_MODES:
                return {"id": cmd_id, "status": "failed", "result": "Unsupported digital mode", "completedAt": completed_at}
            slot = 1 if payload.get("slot") == 1 else (2 if mode == "dmr" else None)
            msg = _apply_mode_connection(mode, None, slot)
            return {"id": cmd_id, "status": "completed", "result": msg, "completedAt": completed_at}
        if cmd_type == "config_sync":
            if not permissions.get("allowConfigPush", False):
                return {
                    "id": cmd_id,
                    "status": "rejected",
                    "result": "Blocked by local Agent permission (allowConfigPush=false)",
                    "completedAt": completed_at,
                }
            current = read_config_dict()
            merged_modes = dict(current["modes"])
            if isinstance(payload.get("modes"), dict):
                for k, v in payload["modes"].items():
                    if k in merged_modes:
                        merged_modes[k] = bool(v)
            config_model = MmdvmConfigPayload(
                callsign=str(payload.get("callsign") or current["callsign"]),
                dmrId=int(payload.get("dmrId") or current["dmrId"]),
                duplex=current["duplex"],
                display=current["display"],
                timeout=current["timeout"],
                rfModeHang=current["rfModeHang"],
                rxFrequency=current["rxFrequency"],
                txFrequency=current["txFrequency"],
                power=current["power"],
                latitude=current["latitude"],
                longitude=current["longitude"],
                height=current["height"],
                location=current["location"],
                description=current["description"],
                dmrColorCode=int(payload.get("dmrColorCode") if payload.get("dmrColorCode") is not None else current["dmrColorCode"]),
                modes=ModeToggles(**merged_modes),
                modem=ModemConfig(**current["modem"]),
                oled=OledConfig(**current["oled"]),
                dmrNetwork=DmrNetworkConfig(
                    type=current["dmrNetwork"]["type"],
                    remoteAddress=current["dmrNetwork"]["remoteAddress"],
                    remotePort=current["dmrNetwork"]["remotePort"],
                    localPort=current["dmrNetwork"]["localPort"],
                    jitter=current["dmrNetwork"]["jitter"],
                    slot1=current["dmrNetwork"]["slot1"],
                    slot2=current["dmrNetwork"]["slot2"],
                ),
            )
            write_config_preserving_comments(config_model)
            run_service_action("restart")
            return {
                "id": cmd_id,
                "status": "completed",
                "result": f"Applied Controller config snapshot (Callsign={config_model.callsign}) & restarted MMDVMHost",
                "completedAt": completed_at,
            }
        return {"id": cmd_id, "status": "failed", "result": "Unknown command type", "completedAt": completed_at}
    except HTTPException as exc:
        return {"id": cmd_id, "status": "failed", "result": str(exc.detail), "completedAt": completed_at}
    except Exception as exc:
        return {"id": cmd_id, "status": "failed", "result": str(exc), "completedAt": completed_at}


def _http_post_json(url: str, token: str, body: dict[str, Any], timeout: float = 10.0) -> tuple[int, dict[str, Any]]:
    encoded = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=encoded,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw else {}
        except ValueError:
            parsed = {"detail": raw or f"HTTP {err.code}"}
        return err.code, parsed


async def _run_agent_push_pull_cycle() -> tuple[bool, Optional[str], int]:
    if agent_runtime.in_flight:
        return True, None, 0
    store = _load_fleet_store()
    if store["role"] != "agent":
        agent_runtime.sync_state = "idle"
        return False, "Host role is not set to Agent.", 0
    controller_url = store["agent"]["controllerUrl"]
    token = store["agent"]["token"]
    if not controller_url or not token:
        agent_runtime.sync_state = "idle"
        agent_runtime.last_error = "Controller URL and pairing token are required."
        return False, agent_runtime.last_error, 0

    try:
        safe_url = _validate_controller_url(controller_url)
    except HTTPException as exc:
        agent_runtime.sync_state = "error"
        agent_runtime.last_error = str(exc.detail)
        return False, agent_runtime.last_error, 0

    agent_runtime.in_flight = True
    agent_runtime.sync_state = "syncing"
    agent_runtime.last_attempt_ts = time.monotonic()

    try:
        telemetry = _build_local_telemetry_snapshot(store["agent"]["permissions"])
        acks_to_send = list(agent_runtime.pending_acks)
        status_code, data = await asyncio.to_thread(
            _http_post_json,
            f"{safe_url}/api/fleet/push-pull",
            token,
            {
                "agentName": store["agent"]["agentName"],
                "pollIntervalSec": store["agent"]["pollIntervalSec"],
                "telemetry": telemetry,
                "commandAcks": acks_to_send,
            },
        )
        if status_code >= 400:
            raise RuntimeError(str(data.get("detail") or f"Controller returned HTTP {status_code}"))

        if acks_to_send:
            sent_ids = {a["id"] for a in acks_to_send}
            agent_runtime.pending_acks = [a for a in agent_runtime.pending_acks if a["id"] not in sent_ids]

        agent_runtime.sync_state = "connected"
        agent_runtime.last_sync_at = datetime.now(timezone.utc).isoformat()
        agent_runtime.last_error = None
        agent_runtime.controller_time = data.get("controllerTime")

        pulled = data.get("commands") if isinstance(data.get("commands"), list) else []
        fresh_acks: list[dict[str, Any]] = []
        for cmd in pulled:
            if not isinstance(cmd, dict) or cmd.get("type") not in ALLOWED_FLEET_COMMANDS:
                continue
            ack = _execute_pulled_command_locally(cmd, store["agent"]["permissions"])
            fresh_acks.append(ack)
            agent_runtime.commands_executed += 1
            _append_fleet_audit(
                store,
                "agent",
                store["agent"]["agentName"],
                f"Executed {cmd['type']}: {ack['result']}",
                "ok" if ack["status"] == "completed" else ("warn" if ack["status"] == "rejected" else "error"),
            )

        if fresh_acks:
            agent_runtime.pending_acks.extend(fresh_acks)
            _save_fleet_store(store)
            try:
                refreshed_tel = _build_local_telemetry_snapshot(store["agent"]["permissions"])
                follow_code, _ = await asyncio.to_thread(
                    _http_post_json,
                    f"{safe_url}/api/fleet/push-pull",
                    token,
                    {
                        "agentName": store["agent"]["agentName"],
                        "pollIntervalSec": store["agent"]["pollIntervalSec"],
                        "telemetry": refreshed_tel,
                        "commandAcks": fresh_acks,
                    },
                )
                if follow_code < 400:
                    ack_ids = {a["id"] for a in fresh_acks}
                    agent_runtime.pending_acks = [a for a in agent_runtime.pending_acks if a["id"] not in ack_ids]
                    agent_runtime.last_sync_at = datetime.now(timezone.utc).isoformat()
            except Exception:
                pass

        return True, None, len(pulled)
    except Exception as exc:
        agent_runtime.sync_state = "error"
        agent_runtime.last_error = str(exc)
        return False, agent_runtime.last_error, 0
    finally:
        agent_runtime.in_flight = False


async def _agent_sync_background_loop() -> None:
    while True:
        await asyncio.sleep(5)
        try:
            store = _load_fleet_store()
            if store["role"] != "agent" or not store["agent"]["controllerUrl"] or not store["agent"]["token"]:
                continue
            interval = max(5, int(store["agent"]["pollIntervalSec"]))
            if (time.monotonic() - agent_runtime.last_attempt_ts) >= interval:
                await _run_agent_push_pull_cycle()
        except asyncio.CancelledError:
            raise
        except Exception:
            pass


@app.get("/api/fleet/status")
async def api_fleet_status():
    return _build_fleet_status_response(_load_fleet_store())


@app.put("/api/fleet/role")
async def api_fleet_set_role(payload: FleetRolePayload):
    store = _load_fleet_store()
    store["role"] = payload.role
    if payload.role != "agent":
        agent_runtime.sync_state = "idle"
        agent_runtime.last_error = None
    _append_fleet_audit(
        store,
        "agent" if payload.role == "agent" else "controller",
        socket.gethostname(),
        f"Switched host role to {payload.role}",
        "ok",
    )
    _save_fleet_store(store)
    return {"ok": True, "fleet": _build_fleet_status_response(store)}


@app.post("/api/fleet/controller/agents", status_code=201)
async def api_fleet_register_agent(payload: FleetRegisterAgentPayload):
    name = payload.name.replace("\r", "").replace("\n", "").strip()
    notes = payload.notes.replace("\r", "").replace("\n", "").strip()
    if len(name) < 2:
        raise HTTPException(status_code=400, detail="Agent name must be 2-48 characters.")
    store = _load_fleet_store()
    if store["role"] != "controller":
        store["role"] = "controller"
    token, token_hash, prefix = _generate_pairing_token()
    agent_id = f"agt_{secrets.token_hex(6)}"
    store["controller"]["agents"].insert(
        0,
        {
            "id": agent_id,
            "name": name,
            "notes": notes,
            "tokenHash": token_hash,
            "tokenPrefix": prefix,
            "createdAt": datetime.now(timezone.utc).isoformat(),
            "lastSeenAt": None,
            "pollIntervalSec": 15,
            "telemetry": None,
        },
    )
    _append_fleet_audit(store, "controller", name, f"Registered new Agent ({agent_id})", "ok")
    _save_fleet_store(store)
    return {
        "ok": True,
        "agentId": agent_id,
        "agentName": name,
        "token": token,
        "tokenPrefix": prefix,
        "fleet": _build_fleet_status_response(store),
    }


@app.post("/api/fleet/controller/agents/{agent_id}/rotate-token")
async def api_fleet_rotate_token(agent_id: str):
    store = _load_fleet_store()
    agent = next((a for a in store["controller"]["agents"] if a["id"] == agent_id), None)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found.")
    token, token_hash, prefix = _generate_pairing_token()
    agent["tokenHash"] = token_hash
    agent["tokenPrefix"] = prefix
    _append_fleet_audit(store, "controller", agent["name"], "Rotated Agent pairing token", "warn")
    _save_fleet_store(store)
    return {
        "ok": True,
        "agentId": agent["id"],
        "agentName": agent["name"],
        "token": token,
        "tokenPrefix": prefix,
        "fleet": _build_fleet_status_response(store),
    }


@app.delete("/api/fleet/controller/agents/{agent_id}")
async def api_fleet_delete_agent(agent_id: str):
    store = _load_fleet_store()
    existing = next((a for a in store["controller"]["agents"] if a["id"] == agent_id), None)
    if not existing:
        raise HTTPException(status_code=404, detail="Agent not found.")
    store["controller"]["agents"] = [a for a in store["controller"]["agents"] if a["id"] != agent_id]
    store["controller"]["commands"] = [c for c in store["controller"]["commands"] if c["agentId"] != agent_id]
    _append_fleet_audit(store, "controller", existing["name"], "Removed Agent from Controller fleet", "warn")
    _save_fleet_store(store)
    return {"ok": True, "fleet": _build_fleet_status_response(store)}


@app.post("/api/fleet/controller/agents/{agent_id}/commands", status_code=201)
async def api_fleet_queue_command(agent_id: str, payload: FleetCommandPayload):
    store = _load_fleet_store()
    if store["role"] != "controller":
        raise HTTPException(status_code=400, detail="Host must be in Controller role to queue commands.")
    agent = next((a for a in store["controller"]["agents"] if a["id"] == agent_id), None)
    if not agent:
        raise HTTPException(status_code=404, detail="Target Agent not found.")

    raw = payload.payload or {}
    validated: dict[str, Any] = {}
    summary = ""

    if payload.type == "ping":
        summary = "Queued ping / telemetry refresh"
    elif payload.type == "service_action":
        action = str(raw.get("action", "")).lower()
        if action not in ALLOWED_ACTIONS:
            raise HTTPException(status_code=400, detail="service_action requires action: start, stop, or restart.")
        validated = {"action": action}
        summary = f"Queued MMDVMHost {action}"
    elif payload.type == "tg_connect":
        mode = str(raw.get("mode", "")).lower()
        target = str(raw.get("target", "")).replace("\r", "").replace("\n", "").strip()[:32]
        if mode not in ALLOWED_DIGITAL_MODES or not target:
            raise HTTPException(status_code=400, detail="tg_connect requires a valid digital mode and target.")
        validated = {"mode": mode, "target": target}
        if mode == "dmr":
            validated["slot"] = 1 if raw.get("slot") == 1 else 2
        summary = f"Queued {mode.upper()} link to {target}" + (f" (TS{validated['slot']})" if "slot" in validated else "")
    elif payload.type == "tg_disconnect":
        mode = str(raw.get("mode", "")).lower()
        if mode not in ALLOWED_DIGITAL_MODES:
            raise HTTPException(status_code=400, detail="tg_disconnect requires a valid digital mode.")
        validated = {"mode": mode}
        if mode == "dmr":
            validated["slot"] = 1 if raw.get("slot") == 1 else 2
        summary = f"Queued {mode.upper()} unlink"
    elif payload.type == "config_sync":
        local_cfg = read_config_dict()
        validated = {
            "callsign": local_cfg["callsign"],
            "dmrId": local_cfg["dmrId"],
            "dmrColorCode": local_cfg["dmrColorCode"],
            "modes": local_cfg["modes"],
        }
        summary = f"Queued config snapshot push (Callsign={local_cfg['callsign']})"

    cmd_record = {
        "id": f"cmd_{secrets.token_hex(6)}",
        "agentId": agent["id"],
        "agentName": agent["name"],
        "type": payload.type,
        "payload": validated,
        "status": "queued",
        "result": None,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "dispatchedAt": None,
        "completedAt": None,
    }
    store["controller"]["commands"].insert(0, cmd_record)
    store["controller"]["commands"] = store["controller"]["commands"][:120]
    _append_fleet_audit(store, "controller", agent["name"], summary, "ok")
    _save_fleet_store(store)
    return {"ok": True, "command": cmd_record, "fleet": _build_fleet_status_response(store)}


@app.post("/api/fleet/controller/agents/{agent_id}/simulate-checkin")
async def api_fleet_simulate_checkin(agent_id: str):
    if not MOCK_MODE:
        raise HTTPException(status_code=403, detail="Simulated check-in is only enabled in MOCK_MODE.")
    store = _load_fleet_store()
    agent = next((a for a in store["controller"]["agents"] if a["id"] == agent_id), None)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found.")

    now = datetime.now(timezone.utc).isoformat()
    prev_tel = agent.get("telemetry") if isinstance(agent.get("telemetry"), dict) else {}
    prev_conns = dict(
        prev_tel.get(
            "connections",
            {
                "dmr": {"target": "91", "connected": True, "slot": 2},
                "ysf": {"target": "US-AmericaLink", "connected": True},
                "dstar": {"target": "", "connected": False},
                "p25": {"target": "", "connected": False},
                "nxdn": {"target": "", "connected": False},
            },
        )
    )
    running = bool(prev_tel.get("serviceRunning", True))
    perms = prev_tel.get(
        "permissions",
        {"allowServiceControl": True, "allowTgControl": True, "allowConfigPush": False},
    )
    pending = [c for c in store["controller"]["commands"] if c["agentId"] == agent_id and c["status"] in {"queued", "dispatched"}]
    for cmd in pending:
        cmd["dispatchedAt"] = cmd.get("dispatchedAt") or now
        cmd["completedAt"] = now
        if cmd["type"] == "ping":
            cmd["status"] = "completed"
            cmd["result"] = "Pong · telemetry refreshed (simulated Agent)"
        elif cmd["type"] == "service_action":
            act = str(cmd["payload"].get("action", "restart"))
            running = act != "stop"
            cmd["status"] = "completed"
            cmd["result"] = f"MMDVMHost {act} completed (simulated Agent)"
        elif cmd["type"] == "tg_connect":
            m = str(cmd["payload"].get("mode", "dmr"))
            t = str(cmd["payload"].get("target", ""))
            prev_conns[m] = {"target": t, "connected": True, **({"slot": cmd["payload"].get("slot", 2)} if m == "dmr" else {})}
            cmd["status"] = "completed"
            cmd["result"] = f"Linked {m.upper()} to {t}"
        elif cmd["type"] == "tg_disconnect":
            m = str(cmd["payload"].get("mode", "dmr"))
            prev_conns[m] = {"target": "", "connected": False, **({"slot": 2} if m == "dmr" else {})}
            cmd["status"] = "completed"
            cmd["result"] = f"Unlinked {m.upper()}"
        elif cmd["type"] == "config_sync":
            if not perms.get("allowConfigPush", False):
                cmd["status"] = "rejected"
                cmd["result"] = "Blocked by Agent permission (allowConfigPush=false)"
            else:
                cmd["status"] = "completed"
                cmd["result"] = "Applied Controller config snapshot"
        _append_fleet_audit(
            store,
            "controller",
            agent["name"],
            f"Agent ack ({cmd['type']}): {cmd['result']}",
            "ok" if cmd["status"] == "completed" else ("warn" if cmd["status"] == "rejected" else "error"),
        )

    local_cfg = read_config_dict()
    recent_entries, _, _ = read_recent_entries(4)
    agent["lastSeenAt"] = now
    agent["telemetry"] = {
        "hostname": re.sub(r"[^a-z0-9-]+", "-", agent["name"].lower()) + ".local",
        "platform": "linux arm64 (Raspberry Pi 4)",
        "callsign": prev_tel.get("callsign", local_cfg["callsign"]),
        "dmrId": prev_tel.get("dmrId", local_cfg["dmrId"]),
        "rxFrequency": 438800000,
        "txFrequency": 438800000,
        "duplex": False,
        "uartPort": "/dev/ttyAMA0",
        "display": "OLED",
        "serviceRunning": running,
        "serviceState": "RUNNING" if running else "STOPPED",
        "uptimeSeconds": 14280 if running else 0,
        "activeModes": ["DMR", "YSF", "D-Star"],
        "connections": prev_conns,
        "activeTransmission": None,
        "recentHeard": recent_entries,
        "permissions": perms,
        "capturedAt": now,
    }
    if not pending:
        _append_fleet_audit(store, "controller", agent["name"], "Received simulated Agent heartbeat Push/Pull", "ok")
    _save_fleet_store(store)
    return {"ok": True, "processedCommands": len(pending), "fleet": _build_fleet_status_response(store)}


@app.put("/api/fleet/agent/config")
async def api_fleet_agent_config(payload: AgentConfigPayload):
    store = _load_fleet_store()
    if payload.controllerUrl is not None:
        store["agent"]["controllerUrl"] = _validate_controller_url(payload.controllerUrl)
    if payload.agentName is not None and payload.agentName.strip():
        store["agent"]["agentName"] = payload.agentName.replace("\r", "").replace("\n", "").strip()[:48]
    if payload.pollIntervalSec is not None:
        store["agent"]["pollIntervalSec"] = max(5, min(300, payload.pollIntervalSec))
    if payload.clearToken:
        store["agent"]["token"] = ""
        store["agent"]["tokenPrefix"] = ""
    elif payload.token is not None and payload.token.strip():
        cleaned = payload.token.replace("\r", "").replace("\n", "").strip()[:128]
        store["agent"]["token"] = cleaned
        store["agent"]["tokenPrefix"] = cleaned[:12]
    if payload.permissions is not None:
        p = store["agent"]["permissions"]
        if payload.permissions.allowServiceControl is not None:
            p["allowServiceControl"] = payload.permissions.allowServiceControl
        if payload.permissions.allowTgControl is not None:
            p["allowTgControl"] = payload.permissions.allowTgControl
        if payload.permissions.allowConfigPush is not None:
            p["allowConfigPush"] = payload.permissions.allowConfigPush
    _append_fleet_audit(store, "agent", store["agent"]["agentName"], "Updated Agent Push/Pull settings & permissions", "ok")
    _save_fleet_store(store)
    return {"ok": True, "fleet": _build_fleet_status_response(store)}


@app.post("/api/fleet/agent/sync-now")
async def api_fleet_agent_sync_now():
    ok, error, pulled_count = await _run_agent_push_pull_cycle()
    store = _load_fleet_store()
    if not ok:
        return JSONResponse(
            {"ok": False, "detail": error or "Agent Push/Pull sync failed", "fleet": _build_fleet_status_response(store)},
            status_code=502,
        )
    return {"ok": True, "pulledCount": pulled_count, "fleet": _build_fleet_status_response(store)}


@app.post("/api/fleet/push-pull")
async def api_fleet_push_pull(request: Request):
    store = _load_fleet_store()
    if store["role"] != "controller":
        raise HTTPException(status_code=403, detail="This MultiStarConsole node is not configured as a Controller.")

    auth_header = request.headers.get("authorization", "")
    match = re.match(r"^Bearer\s+(.+)$", auth_header, re.IGNORECASE)
    raw_token = match.group(1).strip() if match else ""
    if not raw_token:
        raise HTTPException(status_code=401, detail="Missing Agent Bearer token.")

    matched_agent = next(
        (a for a in store["controller"]["agents"] if _constant_time_token_matches(raw_token, a.get("tokenHash", ""))),
        None,
    )
    if not matched_agent:
        raise HTTPException(status_code=401, detail="Invalid Agent pairing token.")

    body = await request.json()
    if not isinstance(body, dict):
        body = {}

    now = datetime.now(timezone.utc).isoformat()
    matched_agent["lastSeenAt"] = now
    if isinstance(body.get("pollIntervalSec"), (int, float)):
        matched_agent["pollIntervalSec"] = max(5, min(300, int(body["pollIntervalSec"])))
    if isinstance(body.get("telemetry"), dict):
        matched_agent["telemetry"] = body["telemetry"]

    incoming_acks = body.get("commandAcks") if isinstance(body.get("commandAcks"), list) else []
    for ack in incoming_acks:
        if not isinstance(ack, dict) or not ack.get("id"):
            continue
        target_cmd = next(
            (c for c in store["controller"]["commands"] if c["id"] == ack["id"] and c["agentId"] == matched_agent["id"]),
            None,
        )
        if not target_cmd:
            continue
        ack_status = ack.get("status")
        target_cmd["status"] = ack_status if ack_status in {"completed", "failed", "rejected"} else "completed"
        target_cmd["result"] = str(ack.get("result") or "Acknowledged")[:240]
        target_cmd["completedAt"] = str(ack.get("completedAt") or now)
        _append_fleet_audit(
            store,
            "controller",
            matched_agent["name"],
            f"Agent ack ({target_cmd['type']}): {target_cmd['result']}",
            "ok" if target_cmd["status"] == "completed" else ("warn" if target_cmd["status"] == "rejected" else "error"),
        )

    pending_to_pull = [
        c for c in reversed(store["controller"]["commands"]) if c["agentId"] == matched_agent["id"] and c["status"] == "queued"
    ]
    for cmd in pending_to_pull:
        cmd["status"] = "dispatched"
        cmd["dispatchedAt"] = now

    _save_fleet_store(store)
    return {
        "ok": True,
        "controllerTime": now,
        "agentId": matched_agent["id"],
        "agentName": matched_agent["name"],
        "commands": [
            {"id": c["id"], "type": c["type"], "payload": c["payload"], "createdAt": c["createdAt"]}
            for c in pending_to_pull
        ],
    }


# ---------------------------------------------------------------------------
# LAN Discovery Beacon (UDP Multicast 239.255.42.99:49888) & Conflict Engine
# ---------------------------------------------------------------------------
@app.get("/api/fleet/stream")
async def api_lan_beacon_stream(request: Request):
    """Server-Sent Events stream pushing real-time LAN Beacon snapshots."""
    loop = asyncio.get_running_loop()
    queue = lan_beacon.subscribe(loop)

    async def event_generator() -> AsyncGenerator[str, None]:
        try:
            initial = json.dumps(lan_beacon.get_snapshot())
            yield f"data: {initial}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    payload = await asyncio.wait_for(queue.get(), timeout=15.0)
                    yield f"data: {payload}\n\n"
                except asyncio.TimeoutError:
                    yield f": heartbeat {int(time.time() * 1000)}\n\n"
        finally:
            lan_beacon.unsubscribe(loop, queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/api/fleet/nodes")
async def api_lan_beacon_nodes():
    return lan_beacon.get_snapshot()


@app.get("/api/fleet/config")
async def api_lan_beacon_get_config():
    return {
        "configPath": str(lan_beacon.config_path),
        "overrideConfig": dict(lan_beacon.overrides),
    }


@app.put("/api/fleet/config")
async def api_lan_beacon_put_config(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        snapshot = await asyncio.to_thread(lan_beacon.update_overrides, body)
        return {"ok": True, "snapshot": snapshot}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to save beacon overrides: {exc}") from exc


@app.post("/api/fleet/broadcast")
async def api_lan_beacon_broadcast():
    snapshot = await asyncio.to_thread(lan_beacon.broadcast_now)
    return {"ok": True, "snapshot": snapshot}


@app.post("/api/fleet/simulate", status_code=201)
async def api_lan_beacon_add_sim(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        peer, snapshot = await asyncio.to_thread(lan_beacon.add_simulated_peer, body)
        return {"ok": True, "peer": peer, "snapshot": snapshot}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.delete("/api/fleet/simulate/{instance_id}")
async def api_lan_beacon_delete_sim_one(instance_id: str):
    snapshot = await asyncio.to_thread(lan_beacon.remove_simulated_peer, instance_id)
    return {"ok": True, "snapshot": snapshot}


@app.delete("/api/fleet/simulate")
async def api_lan_beacon_delete_sim_all():
    snapshot = await asyncio.to_thread(lan_beacon.remove_simulated_peer, None)
    return {"ok": True, "snapshot": snapshot}


# ---------------------------------------------------------------------------
# YSFParrot & DGIdGateway Services and Routing Mode API
# ---------------------------------------------------------------------------
YSF_SERVICE_UNITS: dict[str, str] = {
    "ysfgateway": "ysfgateway.service",
    "ysfparrot": "ysfparrot.service",
    "dgidgateway": "dgidgateway.service",
}


def _query_ysf_service_state(service_key: str) -> tuple[bool, str]:
    if MOCK_MODE:
        running = bool(state.mock_ysf_services.get(service_key, False))
        return running, ("RUNNING" if running else "STOPPED")
    unit = YSF_SERVICE_UNITS[service_key]
    try:
        running, label, _, _ = _query_systemd_unit(unit)
        return running, label
    except (FileNotFoundError, HTTPException):
        return False, "UNAVAILABLE"


def _query_dgid_instance_state(unit: str) -> tuple[bool, str]:
    if MOCK_MODE:
        running = bool(state.mock_dgid_instances.get(unit, False))
        return running, ("RUNNING" if running else "STOPPED")
    try:
        running, label, _, _ = _query_systemd_unit(unit)
        return running, label
    except (FileNotFoundError, HTTPException):
        return False, "UNAVAILABLE"


def _build_ysf_services_payload() -> dict[str, Any]:
    cfg_dir = MMDVM_INI_PATH.parent
    dgid_cfg = read_dgid_gateway_config(cfg_dir)
    ysf_ports = read_ysfgateway_ports(cfg_dir)
    parrot_port = read_ysf_parrot_port(cfg_dir)
    instances = load_dgid_instances(cfg_dir)
    station_meta = _read_station_meta(cfg_dir)

    gw_running, gw_state = _query_ysf_service_state("ysfgateway")
    parrot_running, parrot_state = _query_ysf_service_state("ysfparrot")
    dgid_running, dgid_state = _query_ysf_service_state("dgidgateway")

    routing_mode = detect_ysf_routing_mode(cfg_dir, dgid_running)
    parrot_bin = True if MOCK_MODE else os.access("/usr/local/bin/YSFParrot", os.X_OK)
    dgid_bin = True if MOCK_MODE else os.access("/usr/local/bin/DGIdGateway", os.X_OK)
    ysf2dmr_bin = True if MOCK_MODE else os.access("/usr/local/bin/YSF2DMR", os.X_OK)
    ysf2p25_bin = True if MOCK_MODE else os.access("/usr/local/bin/YSF2P25", os.X_OK)
    ysf2nxdn_bin = True if MOCK_MODE else os.access("/usr/local/bin/YSF2NXDN", os.X_OK)

    enriched_routes: list[dict[str, Any]] = []
    for route in dgid_cfg["routes"]:
        r_copy = dict(route)
        dg_id = int(route["dgId"])
        r_type = str(route["type"])
        if r_type in DGID_BRIDGE_TYPES:
            inst = instances.get(dg_id)
            if not inst:
                pool_lo = OUTBOUND_POOLS[r_type][0]
                inst = sanitize_bridge_instance(dg_id, r_type, None, None, station_meta, pool_lo + dg_id)
                instances[dg_id] = inst
            unit = bridge_service_unit(r_type, dg_id) or ""
            inst_running, inst_state = _query_dgid_instance_state(unit) if unit else (False, "STOPPED")
            r_copy["bridgeConfig"] = public_bridge_payload(
                route,
                inst,
                cfg_dir,
                station_meta,
                service_running=inst_running,
                service_state=inst_state,
            )
        else:
            r_copy["bridgeConfig"] = None
        enriched_routes.append(r_copy)

    port_broker = build_port_broker_summary(
        cfg_dir,
        dgid_cfg["routes"],
        instances,
        parrot_port,
        routing_mode,
        ysf_gateway_running=gw_running,
    )

    return {
        "routingMode": routing_mode,
        "ysfParrot": {
            "service": "ysfparrot.service",
            "port": parrot_port,
            "running": parrot_running,
            "state": parrot_state,
            "binaryInstalled": parrot_bin,
        },
        "ysfGateway": {
            "service": "ysfgateway.service",
            "rptPort": ysf_ports["rptPort"],
            "localPort": ysf_ports["localPort"],
            "parrotPort": ysf_ports["parrotPort"],
            "running": gw_running,
            "state": gw_state,
        },
        "dgIdGateway": {
            **dgid_cfg,
            "routes": enriched_routes,
            "service": "dgidgateway.service",
            "running": dgid_running,
            "state": dgid_state,
            "binaryInstalled": dgid_bin,
        },
        "binaries": {
            "ysfParrot": parrot_bin,
            "dgIdGateway": dgid_bin,
            "ysf2dmr": ysf2dmr_bin,
            "ysf2p25": ysf2p25_bin,
            "ysf2nxdn": ysf2nxdn_bin,
        },
        "portBroker": port_broker,
        "mockMode": MOCK_MODE,
    }


@app.get("/api/ysf-services")
async def api_get_ysf_services():
    return _build_ysf_services_payload()


@app.put("/api/ysf-services/config")
async def api_update_ysf_services_config(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")

    cfg_dir = MMDVM_INI_PATH.parent
    parrot_port = body.get("parrotPort")
    restart_services = bool(body.get("restartServices", True))
    existing_instances = load_dgid_instances(cfg_dir)
    station_meta = _read_station_meta(cfg_dir)
    saved_instances: dict[int, dict[str, Any]] = {}

    try:
        if parrot_port is not None:
            write_ysf_parrot_port(cfg_dir, int(parrot_port))

        dgid_payload = body.get("dgIdGateway")
        if isinstance(dgid_payload, dict):
            raw_routes = dgid_payload.get("routes")
            if isinstance(raw_routes, list):
                for route in raw_routes:
                    if not isinstance(route, dict):
                        continue
                    if (
                        parrot_port is not None
                        and route.get("type") == "Parrot"
                        and str(route.get("address", "")).strip() in {"127.0.0.1", "localhost"}
                    ):
                        route["port"] = int(parrot_port)

            saved_dgid = write_dgid_gateway_config(cfg_dir, dgid_payload)

            # Extract & validate per-DG-ID bridge configs from the submitted routes
            raw_by_dgid: dict[int, dict[str, Any]] = {}
            if isinstance(raw_routes, list):
                for item in raw_routes:
                    if isinstance(item, dict) and isinstance(item.get("dgId"), int):
                        raw_by_dgid[int(item["dgId"])] = item

            used_outbound: set[int] = set()
            for route in saved_dgid["routes"]:
                dg_id = int(route["dgId"])
                r_type = str(route["type"])
                if r_type not in DGID_BRIDGE_TYPES:
                    continue
                raw_bridge = (raw_by_dgid.get(dg_id) or {}).get("bridgeConfig")
                pool_lo, pool_hi = OUTBOUND_POOLS[r_type]
                fallback_out = next((p for p in range(pool_lo, pool_hi + 1) if p not in used_outbound), pool_lo)
                inst = sanitize_bridge_instance(
                    dg_id,
                    r_type,
                    raw_bridge if isinstance(raw_bridge, dict) else None,
                    existing_instances.get(dg_id),
                    station_meta,
                    fallback_out,
                )
                used_outbound.add(int(inst["outboundLocalPort"]))
                saved_instances[dg_id] = inst

            save_dgid_instances(cfg_dir, saved_instances)
            generate_bridge_ini_files(cfg_dir, saved_dgid["routes"], saved_instances)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    # Track previous vs next DG-ID bridge units so removed bridges stop/disable and new/updated bridges enable & start
    prev_bridge_units: set[str] = {
        u
        for dg_id, inst in existing_instances.items()
        if (u := bridge_service_unit(str(inst.get("type", "")), int(dg_id)))
    }
    next_bridge_entries: list[tuple[int, str, str]] = []
    for dg_id, inst in saved_instances.items():
        r_type = str(inst["type"])
        unit = bridge_service_unit(r_type, dg_id)
        if unit and _is_allowed_systemd_unit(unit):
            next_bridge_entries.append((dg_id, r_type, unit))
    next_bridge_units = {u for _, _, u in next_bridge_entries}
    removed_bridge_units = prev_bridge_units - next_bridge_units

    # Re-apply current routing mode ports in case DG-ID 0 Gateway ports changed
    dgid_running, _ = _query_ysf_service_state("dgidgateway")
    current_mode = detect_ysf_routing_mode(cfg_dir, dgid_running)
    if current_mode == "dgidgateway":
        apply_ysf_routing_mode(cfg_dir, "dgidgateway")

    started_units: list[str] = []
    service_warnings: list[str] = []

    if MOCK_MODE:
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.000")
        for unit in sorted(removed_bridge_units):
            state.mock_dgid_instances[unit] = False
            append_log_line(f"I: {ts} systemctl disable --now {unit}: stopped (MOCK_MODE)")
        if restart_services:
            for _, _, unit in next_bridge_entries:
                state.mock_dgid_instances[unit] = True
                started_units.append(unit)
                append_log_line(f"I: {ts} systemctl enable --now {unit}: started (MOCK_MODE)")
    else:
        for unit in sorted(removed_bridge_units):
            try:
                _run_systemctl_control("stop", unit)
            except Exception:
                pass
            try:
                _run_systemctl_boot_toggle("disable", unit)
            except Exception:
                pass

        if restart_services:
            for key, unit in YSF_SERVICE_UNITS.items():
                running, _ = _query_ysf_service_state(key)
                if running:
                    _restart_unit_if_available(unit)

            for _, r_type, unit in next_bridge_entries:
                binary_path = f"/usr/local/bin/{r_type}"
                if not os.access(binary_path, os.X_OK):
                    service_warnings.append(f"{unit}: binary {binary_path} not installed")
                    continue
                try:
                    _run_systemctl_boot_toggle("enable", unit)
                except Exception as exc:
                    detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
                    service_warnings.append(f"{unit} boot-enable skipped ({detail})")
                try:
                    _run_systemctl_control("restart", unit)
                    started_units.append(unit)
                except Exception as exc:
                    detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
                    service_warnings.append(f"{unit} failed to start ({detail})")

    msg = "Saved DGIdGateway routes, YSFParrot port, and per-channel bridge INI files."
    if started_units:
        msg = f"Saved DG-ID routes, enabled on boot, and started: {', '.join(started_units)}."
    if service_warnings:
        msg = f"{msg} Warning: {'; '.join(service_warnings)}"

    return {
        "ok": True,
        "startedUnits": started_units,
        "warnings": service_warnings,
        "message": msg,
        "data": _build_ysf_services_payload(),
    }


@app.post("/api/ysf-services/routing-mode")
async def api_set_ysf_routing_mode(request: Request):
    body = await request.json()
    mode = str((body or {}).get("mode") or "").strip().lower()
    if mode not in {"ysfgateway", "dgidgateway"}:
        raise HTTPException(status_code=400, detail="mode must be 'ysfgateway' or 'dgidgateway'.")

    cfg_dir = MMDVM_INI_PATH.parent
    ports = apply_ysf_routing_mode(cfg_dir, mode)  # type: ignore[arg-type]
    instances = load_dgid_instances(cfg_dir)

    if MOCK_MODE:
        state.mock_ysf_services["dgidgateway"] = mode == "dgidgateway"
        state.mock_ysf_services["ysfgateway"] = mode == "ysfgateway"
        for dg_id, inst in instances.items():
            unit = bridge_service_unit(str(inst.get("type", "")), int(dg_id))
            if unit:
                state.mock_dgid_instances[unit] = mode == "dgidgateway"
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.000")
        append_log_line(
            f"I: {ts} YSF routing mode set to {mode} (YSFGateway {ports['ysfRptPort']}/{ports['ysfLocalPort']}) [MOCK_MODE]"
        )
    else:
        if mode == "dgidgateway":
            if not os.access("/usr/local/bin/DGIdGateway", os.X_OK):
                raise HTTPException(
                    status_code=409,
                    detail="DGIdGateway binary (/usr/local/bin/DGIdGateway) is not installed yet. Run GitHub Update or install.sh first.",
                )
            try:
                _run_systemctl_boot_toggle("disable", "ysfgateway.service")
            except Exception:
                pass
            if _is_unit_running_safe("ysfgateway.service"):
                _restart_unit_if_available("ysfgateway.service")
            try:
                _run_systemctl_boot_toggle("enable", "dgidgateway.service")
            except Exception:
                pass
            _run_systemctl_control("restart", "dgidgateway.service")
            for dg_id, inst in instances.items():
                r_type = str(inst.get("type", ""))
                unit = bridge_service_unit(r_type, int(dg_id))
                if unit and os.access(f"/usr/local/bin/{r_type}", os.X_OK):
                    try:
                        _run_systemctl_boot_toggle("enable", unit)
                    except Exception:
                        pass
                    _restart_unit_if_available(unit)
        else:
            for dg_id, inst in instances.items():
                unit = bridge_service_unit(str(inst.get("type", "")), int(dg_id))
                if unit:
                    try:
                        _run_systemctl_control("stop", unit)
                    except Exception:
                        pass
            try:
                _run_systemctl_control("stop", "dgidgateway.service")
            except Exception:
                pass
            try:
                _run_systemctl_boot_toggle("disable", "dgidgateway.service")
            except Exception:
                pass
            try:
                _run_systemctl_boot_toggle("enable", "ysfgateway.service")
            except Exception:
                pass
            _restart_unit_if_available("ysfgateway.service")

    msg = (
        f"DG-ID enabled (DGIdGateway on UDP 3200/4200, YSFGateway chained on {ports['ysfLocalPort']}/{ports['ysfRptPort']})."
        if mode == "dgidgateway"
        else "DG-ID disabled (direct YSFGateway active on UDP 3200/4200 for Talkgroup & Reflector Connections)."
    )
    return {"ok": True, "message": msg, "data": _build_ysf_services_payload()}


@app.post("/api/ysf-services/broker/allocate")
async def api_broker_allocate(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")

    route_type = str(body.get("type") or "").strip()
    if route_type not in ALLOWED_DGID_TYPES:
        raise HTTPException(status_code=400, detail=f"Unsupported route type '{route_type}'.")

    preferred_dgid = body.get("preferredDgId")
    if preferred_dgid is not None and (isinstance(preferred_dgid, bool) or not isinstance(preferred_dgid, int)):
        raise HTTPException(status_code=400, detail="preferredDgId must be an integer 0-99.")

    target_tg = body.get("targetTg")
    if target_tg is not None and (isinstance(target_tg, bool) or not isinstance(target_tg, int)):
        raise HTTPException(status_code=400, detail="targetTg must be an integer.")

    cfg_dir = MMDVM_INI_PATH.parent
    dgid_cfg = read_dgid_gateway_config(cfg_dir)
    parrot_port = read_ysf_parrot_port(cfg_dir)
    dgid_running, _ = _query_ysf_service_state("dgidgateway")
    routing_mode = detect_ysf_routing_mode(cfg_dir, dgid_running)
    instances = load_dgid_instances(cfg_dir)
    station_meta = _read_station_meta(cfg_dir)

    # Allow caller to pass unsaved draft routes so sequential "+ Add" clicks never collide
    draft_routes = body.get("draftRoutes")
    routes_for_scan = dgid_cfg["routes"]
    if isinstance(draft_routes, list):
        routes_for_scan = []
        for item in draft_routes:
            if not isinstance(item, dict):
                continue
            try:
                dg = int(item["dgId"])
                routes_for_scan.append(
                    {
                        "dgId": dg,
                        "type": str(item.get("type") or "YSF"),
                        "static": bool(item.get("static", False)),
                        "address": str(item.get("address") or "127.0.0.1"),
                        "port": int(item.get("port", 42000)),
                        "local": int(item.get("local", 42030)),
                        "rfHangTime": int(item.get("rfHangTime", 120)),
                        "netHangTime": int(item.get("netHangTime", 60)),
                        "debug": bool(item.get("debug", False)),
                        "comment": str(item.get("comment") or ""),
                    }
                )
                if isinstance(item.get("bridgeConfig"), dict) and str(item.get("type")) in DGID_BRIDGE_TYPES:
                    bc = item["bridgeConfig"]
                    instances[dg] = sanitize_bridge_instance(
                        dg,
                        str(item["type"]),
                        bc,
                        instances.get(dg),
                        station_meta,
                        int(bc.get("outboundLocalPort") or OUTBOUND_POOLS[str(item["type"])][0]),
                    )
            except (KeyError, ValueError, TypeError):
                continue

    try:
        allocated = allocate_route_resources(
            cfg_dir,
            routes_for_scan,
            instances,
            parrot_port,
            routing_mode,
            route_type,
            preferred_dgid=preferred_dgid,
            target_tg=target_tg,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    route_out = allocated["route"]
    bridge_raw = allocated["bridgeConfig"]
    bridge_pub = (
        public_bridge_payload(route_out, bridge_raw, cfg_dir, station_meta, service_running=False, service_state="STOPPED")
        if bridge_raw
        else None
    )
    return {"ok": True, "route": {**route_out, "bridgeConfig": bridge_pub}}


@app.post("/api/ysf-services/broker/rebalance")
async def api_broker_rebalance(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}

    cfg_dir = MMDVM_INI_PATH.parent
    dgid_cfg = read_dgid_gateway_config(cfg_dir)
    parrot_port = read_ysf_parrot_port(cfg_dir)
    instances = load_dgid_instances(cfg_dir)

    new_routes, new_instances, changes = rebalance_all_routes(cfg_dir, dgid_cfg["routes"], instances, parrot_port)

    write_dgid_gateway_config(
        cfg_dir,
        {
            "rfHangTime": dgid_cfg["rfHangTime"],
            "netHangTime": dgid_cfg["netHangTime"],
            "bleep": dgid_cfg["bleep"],
            "debug": dgid_cfg["debug"],
            "routes": new_routes,
        },
    )
    save_dgid_instances(cfg_dir, new_instances)
    generate_bridge_ini_files(cfg_dir, new_routes, new_instances)

    dgid_running, _ = _query_ysf_service_state("dgidgateway")
    if detect_ysf_routing_mode(cfg_dir, dgid_running) == "dgidgateway":
        apply_ysf_routing_mode(cfg_dir, "dgidgateway")

    # Ensure all rebalanced DG-ID bridges remain enabled at boot and reloaded with updated INIs
    for dg_id, inst in new_instances.items():
        r_type = str(inst["type"])
        unit = bridge_service_unit(r_type, dg_id)
        if not unit or not _is_allowed_systemd_unit(unit):
            continue
        if MOCK_MODE:
            state.mock_dgid_instances[unit] = True
        elif os.access(f"/usr/local/bin/{r_type}", os.X_OK):
            try:
                _run_systemctl_boot_toggle("enable", unit)
            except Exception:
                pass
            _restart_unit_if_available(unit)

    msg = (
        f"Port Broker resolved {len(changes)} conflict(s), regenerated bridge INI files, and restarted bridge services."
        if changes
        else "All UDP ports, BrandMeister SSIDs, and divergent frequencies are already collision-free."
    )
    return {"ok": True, "changes": changes, "message": msg, "data": _build_ysf_services_payload()}


@app.post("/api/ysf-services/broker/disable-global-crossmodes")
async def api_broker_disable_global_crossmodes():
    cfg_dir = MMDVM_INI_PATH.parent
    disabled = disable_conflicting_global_crossmodes(cfg_dir)
    if MOCK_MODE:
        for sec in disabled:
            key = sec.lower()
            if key in state.mock_bridges:
                state.mock_bridges[key] = False
    else:
        for sec in disabled:
            unit = f"{sec.lower()}.service"
            try:
                _run_systemctl_control("stop", unit)
            except Exception:
                pass

    msg = (
        f"Disabled global CrossMode.ini bridge(s): {', '.join(disabled)}."
        if disabled
        else "All global CrossMode.ini YSF bridges are already disabled."
    )
    return {"ok": True, "disabled": disabled, "message": msg, "data": _build_ysf_services_payload()}


@app.post("/api/ysf-services/instances/{dg_id}/{action}")
async def api_control_dgid_instance(dg_id: int, action: str):
    act = action.strip().lower()
    if dg_id < 0 or dg_id > 99:
        raise HTTPException(status_code=400, detail="DG-ID must be between 0 and 99.")
    if act not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=400, detail="Unsupported action.")

    cfg_dir = MMDVM_INI_PATH.parent
    dgid_cfg = read_dgid_gateway_config(cfg_dir)
    route = next((r for r in dgid_cfg["routes"] if int(r["dgId"]) == dg_id), None)
    if not route or str(route.get("type")) not in DGID_BRIDGE_TYPES:
        raise HTTPException(
            status_code=404,
            detail=f"DG-ID {dg_id} is not saved as a managed YSF2DMR/YSF2P25/YSF2NXDN bridge route yet. Save changes first.",
        )

    route_type = str(route["type"])
    unit = bridge_service_unit(route_type, dg_id)
    if not unit or not _is_allowed_systemd_unit(unit):
        raise HTTPException(status_code=400, detail="Unsupported bridge service unit.")

    instances = load_dgid_instances(cfg_dir)
    station_meta = _read_station_meta(cfg_dir)
    if dg_id not in instances:
        instances[dg_id] = sanitize_bridge_instance(
            dg_id, route_type, None, None, station_meta, OUTBOUND_POOLS[route_type][0] + dg_id
        )
        save_dgid_instances(cfg_dir, instances)
    generate_bridge_ini_files(cfg_dir, dgid_cfg["routes"], instances)

    if MOCK_MODE:
        state.mock_dgid_instances[unit] = act in {"start", "restart"}
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.000")
        append_log_line(f"I: {ts} systemctl {act} {unit}: ok (MOCK_MODE)")
    else:
        binary_path = f"/usr/local/bin/{route_type}"
        if act in {"start", "restart"}:
            if not os.access(binary_path, os.X_OK):
                raise HTTPException(
                    status_code=409,
                    detail=f"{route_type} binary is not installed at {binary_path}. Run GitHub Update or install.sh first.",
                )
            try:
                _run_systemctl_boot_toggle("enable", unit)
            except Exception:
                pass
        _run_systemctl_control(act, unit)  # type: ignore[arg-type]

    return {
        "ok": True,
        "unit": unit,
        "message": f"{unit} {act} completed.",
        "data": _build_ysf_services_payload(),
    }


@app.post("/api/ysf-services/{service}/{action}")
async def api_control_ysf_service(service: str, action: str):
    key = service.strip().lower()
    act = action.strip().lower()
    if key not in YSF_SERVICE_UNITS:
        raise HTTPException(status_code=400, detail="Unsupported YSF service.")
    if act not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=400, detail="Unsupported action.")

    unit = YSF_SERVICE_UNITS[key]
    if MOCK_MODE:
        state.mock_ysf_services[key] = act in {"start", "restart"}
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.000")
        append_log_line(f"I: {ts} systemctl {act} {unit}: ok (MOCK_MODE)")
    else:
        if key == "ysfparrot" and act in {"start", "restart"} and not os.access("/usr/local/bin/YSFParrot", os.X_OK):
            raise HTTPException(status_code=409, detail="YSFParrot binary is not installed at /usr/local/bin/YSFParrot.")
        if key == "dgidgateway" and act in {"start", "restart"} and not os.access("/usr/local/bin/DGIdGateway", os.X_OK):
            raise HTTPException(status_code=409, detail="DGIdGateway binary is not installed at /usr/local/bin/DGIdGateway.")
        _run_systemctl_control(act, unit)  # type: ignore[arg-type]

    return {
        "ok": True,
        "message": f"{unit} {act} completed.",
        "data": _build_ysf_services_payload(),
    }


# ---------------------------------------------------------------------------
# Service Manager & Host Power Controls (Setup -> Service)
# ---------------------------------------------------------------------------
MANAGED_SERVICE_CATALOG: list[dict] = [
    {
        "unit": "mmdvmhost.service",
        "name": "MMDVMHost",
        "category": "core",
        "description": "Multi-mode digital voice modem host daemon",
        "defaultBoot": True,
    },
    {
        "unit": "asterisk.service",
        "name": "AllStarLink (Asterisk)",
        "category": "core",
        "description": "AllStarLink / Asterisk VoIP radio node daemon (if installed)",
        "defaultBoot": False,
    },
    {
        "unit": "dmrgateway.service",
        "name": "DMRGateway",
        "category": "gateway",
        "description": "DMR network gateway bridging MMDVMHost to BrandMeister / DMR masters",
        "defaultBoot": True,
    },
    {
        "unit": "ysfgateway.service",
        "name": "YSFGateway",
        "category": "gateway",
        "description": "Yaesu System Fusion reflector gateway (default YSF router)",
        "defaultBoot": True,
    },
    {
        "unit": "ysfparrot.service",
        "name": "YSFParrot",
        "category": "gateway",
        "description": "Local YSF echo and audio test reflector",
        "defaultBoot": True,
    },
    {
        "unit": "dgidgateway.service",
        "name": "DGIdGateway",
        "category": "gateway",
        "description": "Yaesu System Fusion DG-ID multi-route gateway (disabled by default)",
        "defaultBoot": False,
    },
    {
        "unit": "p25gateway.service",
        "name": "P25Gateway",
        "category": "gateway",
        "description": "APCO Project 25 reflector gateway (disabled on boot)",
        "defaultBoot": False,
    },
    {
        "unit": "nxdngateway.service",
        "name": "NXDNGateway",
        "category": "gateway",
        "description": "NXDN reflector gateway (disabled on boot)",
        "defaultBoot": False,
    },
    {
        "unit": "multistarconsole-oled.service",
        "name": "OLED Display",
        "category": "display",
        "description": "I2C OLED station status display daemon",
        "defaultBoot": True,
    },
    {
        "unit": "ysf2dmr.service",
        "name": "YSF2DMR",
        "category": "bridge",
        "description": "Global YSF to DMR cross-mode bridge",
        "defaultBoot": False,
    },
    {
        "unit": "dmr2ysf.service",
        "name": "DMR2YSF",
        "category": "bridge",
        "description": "Global DMR to YSF cross-mode bridge",
        "defaultBoot": False,
    },
    {
        "unit": "ysf2p25.service",
        "name": "YSF2P25",
        "category": "bridge",
        "description": "Global YSF to P25 cross-mode bridge",
        "defaultBoot": False,
    },
    {
        "unit": "ysf2nxdn.service",
        "name": "YSF2NXDN",
        "category": "bridge",
        "description": "Global YSF to NXDN cross-mode bridge",
        "defaultBoot": False,
    },
    {
        "unit": "dmr2nxdn.service",
        "name": "DMR2NXDN",
        "category": "bridge",
        "description": "Global DMR to NXDN cross-mode bridge",
        "defaultBoot": False,
    },
]

_POWER_ACTION_MAP: dict[str, str] = {
    "reboot": "reboot",
    "shutdown": "poweroff",
}


class HostPowerRequest(BaseModel):
    confirm: bool = False


def _read_host_uptime_seconds() -> int:
    try:
        raw = Path("/proc/uptime").read_text(encoding="utf-8").strip().split()[0]
        return max(0, int(float(raw)))
    except (OSError, ValueError, IndexError):
        return max(0, int((datetime.now(timezone.utc) - state.mock_started_at).total_seconds()))


def _query_systemd_unit_detailed(unit: str) -> dict:
    if not _is_allowed_systemd_unit(unit):
        raise HTTPException(status_code=400, detail="Unsupported systemd unit")

    systemctl_bin = _resolve_systemctl_bin()
    proc = subprocess.run(
        [
            systemctl_bin,
            "show",
            unit,
            "--property=ActiveState,SubState,LoadState,UnitFileState,ActiveEnterTimestampMonotonic",
            "--no-pager",
        ],
        capture_output=True,
        text=True,
        timeout=5,
        shell=False,
    )
    raw = (proc.stdout or proc.stderr).strip()
    props: dict[str, str] = {}
    for line in raw.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            props[k.strip()] = v.strip()

    active_state = props.get("ActiveState", "").lower()
    sub_state = props.get("SubState", "").lower()
    load_state = props.get("LoadState", "").lower()
    unit_file_state = props.get("UnitFileState", "").lower()
    running = active_state == "active"

    if running:
        status_label = "RUNNING"
    elif active_state in {"inactive", "deactivating", "failed"}:
        status_label = "STOPPED"
    else:
        status_label = "UNKNOWN"

    uptime_secs: Optional[int] = None
    if running:
        try:
            enter_us = int(props.get("ActiveEnterTimestampMonotonic", "0"))
            if enter_us > 0:
                uptime_secs = max(0, int(time.monotonic() - (enter_us / 1_000_000.0)))
        except ValueError:
            uptime_secs = None

    installed = load_state != "not-found" and bool(load_state)
    enabled_on_boot: Optional[bool] = None
    if unit_file_state in {"enabled", "enabled-runtime", "static"}:
        enabled_on_boot = True
    elif unit_file_state in {"disabled", "masked", "indirect"}:
        enabled_on_boot = False

    return {
        "running": running,
        "state": status_label,
        "subState": sub_state or None,
        "enabledOnBoot": enabled_on_boot,
        "uptimeSeconds": uptime_secs,
        "installed": installed,
    }


def _get_mock_unit_running(unit: str) -> bool:
    if unit == MMDVM_SERVICE:
        return state.mock_running
    if unit == "dgidgateway.service":
        return bool(state.mock_ysf_services.get("dgidgateway", False))
    if unit == "ysfparrot.service":
        return bool(state.mock_ysf_services.get("ysfparrot", False))
    if unit == "ysfgateway.service":
        return bool(state.mock_ysf_services.get("ysfgateway", False))
    if unit in state.mock_extra_services:
        return bool(state.mock_extra_services[unit])
    if unit.endswith(".service"):
        base = unit[:-8]
        if base in state.mock_bridges:
            return bool(state.mock_bridges[base])
    if DGID_TEMPLATE_UNIT_RE.match(unit):
        return bool(state.mock_dgid_instances.get(unit, False))
    return False


def _set_mock_unit_running(unit: str, running: bool) -> None:
    if unit == MMDVM_SERVICE:
        state.mock_running = running
        if running:
            state.mock_started_at = datetime.now(timezone.utc)
        else:
            state.active_transmission = None
        return
    if unit == "dgidgateway.service":
        state.mock_ysf_services["dgidgateway"] = running
        return
    if unit == "ysfparrot.service":
        state.mock_ysf_services["ysfparrot"] = running
        return
    if unit == "ysfgateway.service":
        state.mock_ysf_services["ysfgateway"] = running
        return
    if unit in state.mock_extra_services:
        state.mock_extra_services[unit] = running
        return
    if unit.endswith(".service"):
        base = unit[:-8]
        if base in state.mock_bridges:
            state.mock_bridges[base] = running
            return
    if DGID_TEMPLATE_UNIT_RE.match(unit):
        state.mock_dgid_instances[unit] = running


def _build_services_overview() -> dict:
    catalog: list[dict] = list(MANAGED_SERVICE_CATALOG)

    # Include any configured DG-ID cross-mode bridge instances dynamically
    try:
        dgid_cfg = read_dgid_gateway_config(MMDVM_INI_PATH.parent)
        for route in dgid_cfg.get("routes", []):
            rtype = str(route.get("type") or "")
            if rtype in {"YSF2DMR", "YSF2P25", "YSF2NXDN"}:
                dg_id = int(route.get("dgId", 0))
                unit = f"multistar-{rtype.lower()}@{dg_id:02d}.service"
                if _is_allowed_systemd_unit(unit) and not any(c["unit"] == unit for c in catalog):
                    catalog.append(
                        {
                            "unit": unit,
                            "name": f"{rtype} (DG-ID {dg_id})",
                            "category": "bridge",
                            "description": f"Per-DG-ID {rtype} bridge instance for slot {dg_id}",
                            "defaultBoot": True,
                        }
                    )
    except Exception:
        pass

    services: list[dict] = []
    mock_uptime = max(0, int((datetime.now(timezone.utc) - state.mock_started_at).total_seconds()))

    for item in catalog:
        unit = item["unit"]
        if MOCK_MODE:
            running = _get_mock_unit_running(unit)
            services.append(
                {
                    "unit": unit,
                    "name": item["name"],
                    "category": item["category"],
                    "description": item["description"],
                    "running": running,
                    "state": "RUNNING" if running else "STOPPED",
                    "subState": "running" if running else "dead",
                    "enabledOnBoot": bool(item.get("defaultBoot", False)),
                    "uptimeSeconds": mock_uptime if running else None,
                    "installed": True,
                }
            )
        else:
            try:
                details = _query_systemd_unit_detailed(unit)
                services.append(
                    {
                        "unit": unit,
                        "name": item["name"],
                        "category": item["category"],
                        "description": item["description"],
                        **details,
                    }
                )
            except FileNotFoundError:
                services.append(
                    {
                        "unit": unit,
                        "name": item["name"],
                        "category": item["category"],
                        "description": item["description"],
                        "running": False,
                        "state": "UNAVAILABLE",
                        "subState": None,
                        "enabledOnBoot": None,
                        "uptimeSeconds": None,
                        "installed": False,
                    }
                )
            except Exception:
                services.append(
                    {
                        "unit": unit,
                        "name": item["name"],
                        "category": item["category"],
                        "description": item["description"],
                        "running": False,
                        "state": "UNKNOWN",
                        "subState": None,
                        "enabledOnBoot": None,
                        "uptimeSeconds": None,
                        "installed": False,
                    }
                )

    return {
        "hostname": socket.gethostname(),
        "platform": f"{platform.system()} {platform.machine()}",
        "hostUptimeSeconds": _read_host_uptime_seconds(),
        "mockMode": MOCK_MODE,
        "services": services,
    }


@app.get("/api/services")
async def api_list_services():
    return await asyncio.to_thread(_build_services_overview)


@app.post("/api/services/{unit}/{action}")
async def api_control_managed_service(unit: str, action: str):
    clean_unit = unit.strip()
    act = action.strip().lower()
    if act not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=400, detail="Unsupported action. Allowed: start, stop, restart.")
    if not _is_allowed_systemd_unit(clean_unit):
        raise HTTPException(status_code=400, detail="Unsupported systemd unit.")

    mmdvm_status = None
    if clean_unit == MMDVM_SERVICE:
        res = run_service_action(act)  # type: ignore[arg-type]
        mmdvm_status = res.get("status")
    elif MOCK_MODE:
        _set_mock_unit_running(clean_unit, act in {"start", "restart"})
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.000")
        append_log_line(f"I: {ts} systemctl {act} {clean_unit}: ok (MOCK_MODE)")
    else:
        if clean_unit == "ysfparrot.service" and act in {"start", "restart"} and not os.access("/usr/local/bin/YSFParrot", os.X_OK):
            raise HTTPException(status_code=409, detail="YSFParrot binary is not installed at /usr/local/bin/YSFParrot.")
        if clean_unit == "dgidgateway.service" and act in {"start", "restart"} and not os.access("/usr/local/bin/DGIdGateway", os.X_OK):
            raise HTTPException(status_code=409, detail="DGIdGateway binary is not installed at /usr/local/bin/DGIdGateway.")
        await asyncio.to_thread(_run_systemctl_control, act, clean_unit)  # type: ignore[arg-type]

    overview = await asyncio.to_thread(_build_services_overview)
    past = "started" if act == "start" else "stopped" if act == "stop" else "restarted"
    payload: dict = {
        "ok": True,
        "unit": clean_unit,
        "action": act,
        "message": f"{clean_unit} {past} via systemd.",
        "overview": overview,
    }
    if mmdvm_status is not None:
        payload["mmdvmStatus"] = mmdvm_status
    return payload


@app.post("/api/system/power/{action}")
async def api_system_power(action: str, body: HostPowerRequest):
    act = action.strip().lower()
    if act not in _POWER_ACTION_MAP:
        raise HTTPException(status_code=400, detail="Unsupported power action. Allowed: reboot, shutdown.")
    if not body.confirm:
        raise HTTPException(status_code=400, detail="Explicit confirmation is required for host power actions.")

    sys_verb = _POWER_ACTION_MAP[act]

    if MOCK_MODE:
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.000")
        append_log_line(f"M: {ts} Host {act} requested via systemctl {sys_verb} (MOCK_MODE simulated)")
        return {
            "ok": True,
            "action": act,
            "simulated": True,
            "message": f"Simulated host {act} (Mock Mode). On a Raspberry Pi / Linux host this runs systemctl {sys_verb}.",
        }

    systemctl_bin = _resolve_systemctl_bin()
    if not os.path.exists(systemctl_bin):
        raise HTTPException(status_code=503, detail="systemctl binary not found on this host.")

    is_root = os.geteuid() == 0
    if not is_root:
        check_proc = subprocess.run(
            ["sudo", "-n", "-l", systemctl_bin, sys_verb],
            capture_output=True,
            text=True,
            timeout=5,
            shell=False,
        )
        if check_proc.returncode != 0:
            raise HTTPException(
                status_code=403,
                detail=(
                    f"Passwordless sudo for 'systemctl {sys_verb}' is not configured yet. "
                    "Click GitHub Update or re-run install.sh to update /etc/sudoers.d/multistarconsole."
                ),
            )

    cmd = [systemctl_bin, sys_verb] if is_root else ["sudo", "-n", systemctl_bin, sys_verb]

    def _delayed_power() -> None:
        time.sleep(1.2)
        try:
            subprocess.run(cmd, capture_output=True, text=True, timeout=15, shell=False)
        except Exception:
            pass

    threading.Thread(target=_delayed_power, daemon=True).start()
    return {
        "ok": True,
        "action": act,
        "simulated": False,
        "message": (
            "Host reboot initiated. The dashboard will reconnect once the system finishes booting."
            if act == "reboot"
            else "Host shutdown initiated. Wait for activity LEDs to stop before disconnecting power."
        ),
    }


# ---------------------------------------------------------------------------
# Networking & Wi-Fi Hotspot API (Setup -> Networking)
# ---------------------------------------------------------------------------
@app.get("/api/network")
async def api_get_network_status():
    return await asyncio.to_thread(network_service.get_status)


@app.post("/api/network/wifi/scan")
async def api_scan_wifi():
    networks = await asyncio.to_thread(network_service.scan_wifi)
    return {"ok": True, "networks": networks}


@app.post("/api/network/wifi/connect")
async def api_wifi_connect(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        res = await asyncio.to_thread(
            network_service.wifi_connect,
            str(body.get("ssid") or ""),
            str(body.get("password") or ""),
            str(body.get("iface") or "") or None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    status = await asyncio.to_thread(network_service.get_status)
    return {"ok": True, "message": res.get("message", "Connected to Wi-Fi."), "network": status}


@app.post("/api/network/wifi/activate")
async def api_wifi_activate(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        res = await asyncio.to_thread(network_service.wifi_activate, str(body.get("name") or ""))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    status = await asyncio.to_thread(network_service.get_status)
    return {"ok": True, "message": res.get("message", "Activated Wi-Fi profile."), "network": status}


@app.post("/api/network/wifi/forget")
async def api_wifi_forget(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        res = await asyncio.to_thread(network_service.wifi_forget, str(body.get("name") or ""))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    status = await asyncio.to_thread(network_service.get_status)
    return {"ok": True, "message": res.get("message", "Removed Wi-Fi profile."), "network": status}


@app.post("/api/network/wifi/priority")
async def api_wifi_priority(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        res = await asyncio.to_thread(
            network_service.wifi_set_priority,
            order=body.get("order") if "order" in body else None,
            name=str(body.get("name") or "") if "name" in body else None,
            priority=body.get("priority"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    status = await asyncio.to_thread(network_service.get_status)
    return {"ok": True, "message": res.get("message", "Updated Wi-Fi priority."), "network": status}


@app.post("/api/network/interface/ipv4")
async def api_configure_interface_ipv4(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        res = await asyncio.to_thread(
            network_service.configure_interface_ipv4,
            str(body.get("iface") or ""),
            str(body.get("method") or "dhcp"),
            str(body.get("cidr") or ""),
            str(body.get("gateway") or ""),
            body.get("dns"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    status = await asyncio.to_thread(network_service.get_status)
    return {"ok": True, "message": res.get("message", "Updated IPv4 settings."), "network": status}


@app.post("/api/network/hotspot/{action}")
async def api_network_hotspot(action: str, request: Request):
    act = action.strip().lower()
    if act not in {"start", "stop", "config"}:
        raise HTTPException(status_code=400, detail="Unsupported hotspot action. Allowed: start, stop, config.")
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        res = await asyncio.to_thread(network_service.hotspot_action, act, body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    status = await asyncio.to_thread(network_service.get_status)
    return {"ok": True, "message": res.get("message", f"Hotspot {act} completed."), "network": status}


@app.post("/api/network/nat")
async def api_network_nat(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        res = await asyncio.to_thread(network_service.configure_nat, body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    status = await asyncio.to_thread(network_service.get_status)
    return {"ok": True, "message": res.get("message", "Updated NAT sharing settings."), "network": status}


@app.post("/api/network/eth-setup")
async def api_network_eth_setup(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON object.")
    try:
        res = await asyncio.to_thread(
            network_service.eth_setup_action,
            str(body.get("mode") or "start"),
            body,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    status = await asyncio.to_thread(network_service.get_status)
    return {"ok": True, "message": res.get("message", "Updated direct eth0 setup mode."), "network": status}


@app.post("/api/network/wifi/client-mode")
async def api_network_wifi_client_mode(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    iface = str(body.get("iface") or "") if isinstance(body, dict) else ""
    try:
        res = await asyncio.to_thread(network_service.enter_wifi_client_mode, iface or None)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    status = await asyncio.to_thread(network_service.get_status)
    return {
        "ok": True,
        "message": res.get("message", "Switched Wi-Fi to client mode."),
        "networks": res.get("networks", []),
        "network": status,
    }


@app.get("/api/project-files")
async def api_project_files():
    """Return read-only allowlisted installer, systemd, config, and backend source files."""
    files: list[dict] = []
    root_prefix = str(PROJECT_ROOT) + os.sep
    for key, language, rel_path in INSPECTABLE_FILES:
        resolved = (PROJECT_ROOT / rel_path).resolve()
        if not str(resolved).startswith(root_prefix):
            continue
        if resolved.is_file():
            raw = resolved.read_text(encoding="utf-8", errors="replace")
            content = _mask_ini_secrets(raw) if key.endswith(".ini") else raw
            files.append(
                {
                    "key": key,
                    "label": key,
                    "language": language,
                    "content": content,
                }
            )
    return {"files": files}


# Serve compiled frontend on native Raspberry Pi / Debian installs
if STATIC_DIR.exists():
    assets_dir = STATIC_DIR / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str):
        if full_path.startswith("api/"):
            return JSONResponse({"detail": "Not found"}, status_code=404)
        candidate = (STATIC_DIR / full_path).resolve()
        if str(candidate).startswith(str(STATIC_DIR) + os.sep) and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(STATIC_DIR / "index.html")
