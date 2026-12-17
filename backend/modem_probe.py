"""Zero-dependency MMDVM serial firmware prober & Raspberry Pi GPIO UART diagnostic.

Sends the authentic MMDVM serial GET_VERSION frame (0xE0 0x03 0x00) across detected
UART / USB serial ports and common MMDVM baud rates (115200, 230400, 460800), and
collects Raspberry Pi GPIO 14/15 pin-mux & systemd conflict diagnostics.

Runnable both programmatically (from backend/main.py) and directly over SSH:
    sudo /opt/multistarconsole/venv/bin/python -m backend.modem_probe
"""

from __future__ import annotations

import json
import os
import re
import select
import shutil
import subprocess
import sys
import termios
import time
from pathlib import Path
from typing import Any, Callable, Optional

MMDVM_FRAME_START = 0xE0
MMDVM_CMD_GET_VERSION = 0x00
MMDVM_GET_VERSION_PACKET = bytes([MMDVM_FRAME_START, 0x03, MMDVM_CMD_GET_VERSION])

SAFE_SERIAL_PATH_RE = re.compile(r"^/dev/(ttyAMA\d+|ttyACM\d+|ttyUSB\d+|ttyS\d+|serial0)$")
SERIAL_NAME_RE = re.compile(r"^(ttyACM\d+|ttyUSB\d+|ttyAMA\d+|ttyS\d+)$")

BAUD_MAP: dict[int, int] = {}
for _rate in (115200, 230400, 460800, 57600, 38400):
    _const = getattr(termios, f"B{_rate}", None)
    if _const is not None:
        BAUD_MAP[_rate] = _const

DEFAULT_BAUD_RATES: list[int] = [r for r in (115200, 230400, 460800) if r in BAUD_MAP]

CONFLICTING_SERVICES = (
    "serial-getty@ttyAMA0.service",
    "serial-getty@serial0.service",
    "serial-getty@ttyS0.service",
    "hciuart.service",
    "ModemManager.service",
)


def _run_cmd(args: list[str], timeout: float = 2.5) -> tuple[int, str]:
    exe = shutil.which(args[0])
    if not exe:
        return (127, "")
    try:
        proc = subprocess.run(
            [exe, *args[1:]],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        output = (proc.stdout or proc.stderr or "").strip()
        return (proc.returncode, output)
    except (OSError, subprocess.SubprocessError):
        return (1, "")


def _read_pi_model() -> Optional[str]:
    model_path = Path("/proc/device-tree/model")
    if not model_path.is_file():
        return None
    try:
        return model_path.read_text(encoding="utf-8", errors="ignore").replace("\x00", "").strip() or None
    except OSError:
        return None


def _read_serial0_target() -> Optional[str]:
    p = Path("/dev/serial0")
    if not p.exists():
        return None
    try:
        return str(p.resolve(strict=True))
    except OSError:
        return None


def _read_gpio_uart_pins() -> dict[str, Any]:
    """Inspect Raspberry Pi GPIO 14 (TXD) & GPIO 15 (RXD) hardware pin mux state."""
    tool = None
    raw = ""
    if shutil.which("pinctrl"):
        tool = "pinctrl"
        rc, out = _run_cmd(["pinctrl", "get", "14-15"])
        if rc == 0 and out:
            raw = out
    elif shutil.which("raspi-gpio"):
        tool = "raspi-gpio"
        rc, out = _run_cmd(["raspi-gpio", "get", "14-15"])
        if rc == 0 and out:
            raw = out

    lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    upper = raw.upper()
    tx_ok = "TXD0" in upper or "TXD1" in upper
    rx_ok = "RXD0" in upper or "RXD1" in upper
    uart_mux_ok: Optional[bool] = (tx_ok and rx_ok) if lines else None

    return {
        "tool": tool,
        "lines": lines,
        "uartMuxOk": uart_mux_ok,
    }


def _read_active_config_uart_lines() -> dict[str, Any]:
    for candidate in (Path("/boot/firmware/config.txt"), Path("/boot/config.txt")):
        if candidate.is_file():
            try:
                content = candidate.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            relevant: list[str] = []
            for raw_line in content.splitlines():
                stripped = raw_line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                low = stripped.lower()
                if (
                    stripped.startswith("[")
                    or "uart" in low
                    or "bt" in low
                    or "i2c" in low
                ):
                    relevant.append(stripped)
            return {"path": str(candidate), "lines": relevant[-25:]}
    return {"path": None, "lines": []}


def _check_conflicting_services() -> list[str]:
    active: list[str] = []
    if not shutil.which("systemctl"):
        return active
    for unit in CONFLICTING_SERVICES:
        rc, out = _run_cmd(["systemctl", "is-active", unit])
        if rc == 0 and out.strip() == "active":
            active.append(unit)
    return active


def _configure_raw_serial(fd: int, baud_rate: int) -> None:
    baud_flag = BAUD_MAP[baud_rate]
    attrs = termios.tcgetattr(fd)
    # Raw 8N1, no flow control, no echo, no canonical line processing
    attrs[0] = termios.IGNPAR  # iflag
    attrs[1] = 0  # oflag
    attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL  # cflag
    attrs[3] = 0  # lflag
    attrs[4] = baud_flag  # ispeed
    attrs[5] = baud_flag  # ospeed
    attrs[6][termios.VMIN] = 0
    attrs[6][termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSANOW, attrs)


def _parse_mmdvm_version_reply(buf: bytes) -> Optional[dict[str, Any]]:
    """Parse an MMDVM GET_VERSION response frame: 0xE0 <len> 0x00 <proto_ver> <fw_ascii...>."""
    idx = 0
    total = len(buf)
    while idx < total:
        if buf[idx] != MMDVM_FRAME_START:
            idx += 1
            continue
        if idx + 4 > total:
            break
        frame_len = buf[idx + 1]
        cmd = buf[idx + 2]
        if frame_len >= 4 and cmd == MMDVM_CMD_GET_VERSION and idx + frame_len <= total:
            proto_ver = buf[idx + 3]
            raw_desc = buf[idx + 4 : idx + frame_len]
            # Strip trailing NULs or non-printable control bytes
            cleaned = "".join(chr(b) for b in raw_desc if 32 <= b <= 126).strip()
            if cleaned:
                return {
                    "protocolVersion": int(proto_ver),
                    "firmware": cleaned,
                }
        idx += 1
    return None


def probe_single_port(port: str, baud_rates: Optional[list[int]] = None) -> dict[str, Any]:
    """Probe a single serial port across baud rates for an MMDVM GET_VERSION reply."""
    if not SAFE_SERIAL_PATH_RE.match(port):
        return {
            "port": port,
            "opened": False,
            "responded": False,
            "baudRate": None,
            "protocolVersion": None,
            "firmware": None,
            "rawBytesHex": None,
            "error": "Unsupported device path.",
        }

    rates = [r for r in (baud_rates or DEFAULT_BAUD_RATES) if r in BAUD_MAP]
    if not rates:
        rates = DEFAULT_BAUD_RATES

    if not os.path.exists(port):
        return {
            "port": port,
            "opened": False,
            "responded": False,
            "baudRate": None,
            "protocolVersion": None,
            "firmware": None,
            "rawBytesHex": None,
            "error": "Device node does not exist.",
        }

    fd: Optional[int] = None
    saw_non_empty_hex: Optional[str] = None
    try:
        fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    except PermissionError:
        return {
            "port": port,
            "opened": False,
            "responded": False,
            "baudRate": None,
            "protocolVersion": None,
            "firmware": None,
            "rawBytesHex": None,
            "error": "Permission denied (check dialout/tty group and udev rules).",
        }
    except OSError as exc:
        return {
            "port": port,
            "opened": False,
            "responded": False,
            "baudRate": None,
            "protocolVersion": None,
            "firmware": None,
            "rawBytesHex": None,
            "error": f"Unable to open port: {exc.strerror or exc}",
        }

    try:
        for baud in rates:
            try:
                _configure_raw_serial(fd, baud)
            except termios.error as exc:
                return {
                    "port": port,
                    "opened": True,
                    "responded": False,
                    "baudRate": None,
                    "protocolVersion": None,
                    "firmware": None,
                    "rawBytesHex": None,
                    "error": f"Serial termios error at {baud} baud: {exc}",
                }

            # Attempt twice per baud rate to wake an idle STM32 UART buffer
            for _attempt in range(2):
                try:
                    termios.tcflush(fd, termios.TCIOFLUSH)
                except termios.error:
                    pass
                time.sleep(0.02)
                try:
                    os.write(fd, MMDVM_GET_VERSION_PACKET)
                except OSError:
                    continue

                buf = bytearray()
                deadline = time.monotonic() + 0.28
                while time.monotonic() < deadline:
                    remaining = max(0.01, deadline - time.monotonic())
                    ready, _, _ = select.select([fd], [], [], remaining)
                    if not ready:
                        break
                    try:
                        chunk = os.read(fd, 256)
                    except BlockingIOError:
                        continue
                    except OSError:
                        break
                    if not chunk:
                        break
                    buf.extend(chunk)
                    parsed = _parse_mmdvm_version_reply(bytes(buf))
                    if parsed:
                        return {
                            "port": port,
                            "opened": True,
                            "responded": True,
                            "baudRate": baud,
                            "protocolVersion": parsed["protocolVersion"],
                            "firmware": parsed["firmware"],
                            "rawBytesHex": bytes(buf[:48]).hex(" "),
                            "error": None,
                        }
                if buf and not saw_non_empty_hex:
                    saw_non_empty_hex = bytes(buf[:32]).hex(" ")

        return {
            "port": port,
            "opened": True,
            "responded": False,
            "baudRate": None,
            "protocolVersion": None,
            "firmware": None,
            "rawBytesHex": saw_non_empty_hex,
            "error": (
                "Received non-MMDVM bytes (check baud rate or conflicting device)."
                if saw_non_empty_hex
                else "No firmware reply after probing 115200 / 230400 / 460800 baud."
            ),
        }
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def discover_candidate_ports(preferred_port: Optional[str] = None) -> list[str]:
    """Build an ordered, deduplicated list of host serial ports to probe."""
    candidates: list[str] = []
    seen_real: set[str] = set()

    def _add(p: str) -> None:
        if not SAFE_SERIAL_PATH_RE.match(p):
            return
        if not os.path.exists(p):
            return
        try:
            real = str(Path(p).resolve(strict=True))
        except OSError:
            real = p
        # Skip Pi 5 dedicated debug UART header (/dev/ttyAMA10) unless explicitly requested
        if Path(real).name == "ttyAMA10" and p != preferred_port:
            return
        if real in seen_real:
            return
        seen_real.add(real)
        candidates.append(real)

    if preferred_port:
        _add(preferred_port)
    for common in ("/dev/ttyAMA0", "/dev/ttyACM0", "/dev/ttyUSB0", "/dev/serial0"):
        _add(common)

    dev_dir = Path("/dev")
    if dev_dir.is_dir():
        try:
            for entry in sorted(dev_dir.iterdir(), key=lambda item: item.name):
                if SERIAL_NAME_RE.match(entry.name):
                    # Avoid probing unused legacy ttyS1..ttyS31 on x86/Debian
                    if entry.name.startswith("ttyS") and entry.name != "ttyS0":
                        continue
                    _add(str(entry))
        except OSError:
            pass

    return candidates


def _build_diagnostic_hints(
    detected: Optional[dict[str, Any]],
    results: list[dict[str, Any]],
    pi_model: Optional[str],
    serial0_target: Optional[str],
    gpio_pins: dict[str, Any],
    conflicting_services: list[str],
    config_uart: dict[str, Any],
    configured_port: Optional[str],
    configured_baud: Optional[int],
) -> list[str]:
    hints: list[str] = []

    if detected:
        if configured_port and detected["port"] != configured_port:
            hints.append(
                f"Modem responded on {detected['port']} (currently configured for {configured_port}). Click 'Apply Detected Modem' and save."
            )
        if configured_baud and detected["baudRate"] != configured_baud:
            hints.append(
                f"Modem responded at {detected['baudRate']} baud (currently configured for {configured_baud}). Click 'Apply Detected Modem' and save."
            )
        if not hints:
            hints.append(
                f"Modem communication verified on {detected['port']} at {detected['baudRate']} baud ({detected['firmware']})."
            )
        return hints

    if conflicting_services:
        hints.append(
            f"Conflicting services are active ({', '.join(conflicting_services)}). Stop/mask them or re-run install.sh and reboot."
        )

    if gpio_pins.get("uartMuxOk") is False:
        hints.append(
            "GPIO pins 14 & 15 are NOT currently muxed to UART TXD0/RXD0. Re-run sudo ./install.sh and reboot so config.txt UART overlays take effect."
        )

    is_pi5 = bool(pi_model and "Raspberry Pi 5" in pi_model)
    cfg_lines_lower = [ln.lower() for ln in config_uart.get("lines", [])]
    if is_pi5:
        has_overlay = any("dtoverlay=uart0-pi5" in ln for ln in cfg_lines_lower)
        has_dtparam_uart0 = any("dtparam=uart0=on" in ln for ln in cfg_lines_lower)
        if has_overlay and has_dtparam_uart0:
            hints.append(
                "Both dtparam=uart0=on and dtoverlay=uart0-pi5 are active in config.txt on Raspberry Pi 5. Re-run sudo ./install.sh and reboot to keep only dtoverlay=uart0-pi5."
            )
        elif not has_overlay:
            hints.append(
                "Raspberry Pi 5 requires dtoverlay=uart0-pi5 under [all] in /boot/firmware/config.txt. Re-run sudo ./install.sh and reboot."
            )
    elif pi_model and "Raspberry Pi" in pi_model:
        if serial0_target == "/dev/ttyS0":
            hints.append(
                "/dev/serial0 points to mini-UART (/dev/ttyS0) instead of PL011 (/dev/ttyAMA0). Ensure dtoverlay=disable-bt and enable_uart=1 are under [all] in config.txt and reboot."
            )
        if any("miniuart-bt" in ln for ln in cfg_lines_lower):
            hints.append(
                "Found conflicting dtoverlay=miniuart-bt in config.txt. Re-run sudo ./install.sh and reboot so /dev/ttyAMA0 maps to GPIO 14/15 instead of Bluetooth."
            )

    if any(r.get("rawBytesHex") for r in results):
        hints.append(
            "Bytes were received on the serial line, but not a valid MMDVM GET_VERSION reply. Check whether the hat firmware is MMDVM_HS and verify TX/RX pin seating."
        )
    elif any(r.get("opened") for r in results):
        hints.append(
            "Serial port opened cleanly with zero reply across 115200/230400/460800 baud. Power-cycle the Pi completely (cold boot, not just soft reboot) to reset the STM32 hat, verify the 40-pin header alignment (especially pins 8/10 = GPIO 14/15), and check that the MMDVM hat's green/red STM32 status LEDs illuminate."
        )
    else:
        hints.append(
            "No accessible serial ports were opened. Verify udev permissions (dialout/tty groups) and that the hat or USB modem is connected."
        )

    return hints


def reset_stm32_gpio_hat() -> dict[str, Any]:
    """Pulse Raspberry Pi GPIO 20 (STM32 BOOT0=LOW) and GPIO 21 (STM32 NRST LOW->HIGH).

    Many generic MMDVM_HS GPIO hats (STM32F103C8T6 + ADF7021) latch up during Pi boot
    or soft reboots until BOOT0 is held LOW and NRST is pulsed cleanly.
    """
    pi_model = _read_pi_model()
    if not pi_model or "Raspberry Pi" not in pi_model:
        return {"attempted": False, "ok": False, "tool": None, "reason": "Not a Raspberry Pi"}

    tool = "pinctrl" if shutil.which("pinctrl") else ("raspi-gpio" if shutil.which("raspi-gpio") else None)
    if not tool:
        return {"attempted": False, "ok": False, "tool": None, "reason": "pinctrl/raspi-gpio not installed"}

    try:
        steps_before = [
            [tool, "set", "20", "op", "dl"],  # BOOT0 = LOW (normal firmware run mode)
            [tool, "set", "21", "op", "dl"],  # NRST = LOW (assert STM32 reset)
        ]
        for cmd in steps_before:
            rc, out = _run_cmd(cmd, timeout=2.0)
            if rc != 0:
                return {"attempted": True, "ok": False, "tool": tool, "reason": out or f"{tool} exited {rc}"}

        time.sleep(0.15)
        rc, out = _run_cmd([tool, "set", "21", "op", "dh"], timeout=2.0)  # NRST = HIGH (release reset)
        if rc != 0:
            return {"attempted": True, "ok": False, "tool": tool, "reason": out or f"{tool} exited {rc}"}

        time.sleep(0.50)  # Wait for STM32F103 + ADF7021 firmware initialization
        return {"attempted": True, "ok": True, "tool": tool, "reason": "STM32 GPIO 20/21 reset pulse completed"}
    finally:
        # Always release GPIO 20 & 21 back to inputs so pins are never left driven
        _run_cmd([tool, "set", "20", "ip"], timeout=2.0)
        _run_cmd([tool, "set", "21", "ip"], timeout=2.0)


def _read_configured_uart_port(ini_path: str) -> Optional[str]:
    """Read [Modem] UARTPort from an MMDVM.ini file without external dependencies."""
    p = Path(ini_path)
    if not p.is_file():
        return None
    in_modem = False
    try:
        for raw_line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or line.startswith(";"):
                continue
            if line.startswith("[") and line.endswith("]"):
                in_modem = line[1:-1].strip().lower() == "modem"
                continue
            if in_modem and "=" in line:
                key, val = line.split("=", 1)
                if key.strip().lower() == "uartport":
                    return val.strip()
    except OSError:
        return None
    return None


def probe_modems(
    *,
    preferred_port: Optional[str] = None,
    preferred_baud: Optional[int] = None,
    mmdvm_service: str = "mmdvmhost.service",
    pause_mmdvm: bool = False,
    systemctl_runner: Optional[Callable[[str, str], tuple[int, str]]] = None,
    mock_mode: bool = False,
) -> dict[str, Any]:
    """Probe all candidate serial ports for an MMDVM modem and return full diagnostics."""
    if mock_mode:
        port = preferred_port or "/dev/ttyAMA0"
        baud = preferred_baud or 115200
        return {
            "ok": True,
            "simulated": True,
            "detected": {
                "port": port,
                "baudRate": baud,
                "protocolVersion": 1,
                "firmware": "MMDVM_HS_Hat-v1.6.1 20230516 14.7456MHz ADF7021 FW by CA6JAU (Simulated)",
            },
            "ports": [
                {
                    "port": port,
                    "opened": True,
                    "responded": True,
                    "baudRate": baud,
                    "protocolVersion": 1,
                    "firmware": "MMDVM_HS_Hat-v1.6.1 20230516 14.7456MHz ADF7021 FW by CA6JAU (Simulated)",
                    "rawBytesHex": "e0 38 00 01 4d 4d 44 56 4d 5f 48 53",
                    "error": None,
                }
            ],
            "diagnostics": {
                "piModel": "Raspberry Pi 5 Model B Rev 1.0 (Simulated)",
                "serial0Target": "/dev/ttyAMA0",
                "gpioPins": {
                    "tool": "pinctrl",
                    "lines": [
                        "14: a4    -- | hi // GPIO14 = TXD0",
                        "15: a4    pu | hi // GPIO15 = RXD0",
                    ],
                    "uartMuxOk": True,
                },
                "conflictingServices": [],
                "configUart": {
                    "path": "/boot/firmware/config.txt",
                    "lines": ["[all]", "dtoverlay=uart0-pi5", "dtparam=i2c_arm=on"],
                },
                "mmdvmWasPaused": False,
                "stm32Reset": {"attempted": False, "ok": False, "tool": None, "reason": "Not needed"},
            },
            "hints": [
                f"Modem communication verified on {port} at {baud} baud (Simulated Mock Mode)."
            ],
        }

    # Build baud order putting preferred_baud first for speed
    baud_order: list[int] = []
    if preferred_baud and preferred_baud in BAUD_MAP:
        baud_order.append(preferred_baud)
    for rate in DEFAULT_BAUD_RATES:
        if rate not in baud_order:
            baud_order.append(rate)

    # Pause mmdvmhost.service while probing so serial port reads are never contested
    mmdvm_was_active = False
    if pause_mmdvm and shutil.which("systemctl"):
        rc, out = _run_cmd(["systemctl", "is-active", mmdvm_service])
        if rc == 0 and out.strip() == "active":
            mmdvm_was_active = True
            if systemctl_runner:
                systemctl_runner("stop", mmdvm_service)
            else:
                _run_cmd(["systemctl", "stop", mmdvm_service], timeout=6.0)
            time.sleep(0.35)

    try:
        candidates = discover_candidate_ports(preferred_port=preferred_port)
        results: list[dict[str, Any]] = []
        detected: Optional[dict[str, Any]] = None
        stm32_reset: dict[str, Any] = {"attempted": False, "ok": False, "tool": None, "reason": "Not needed"}

        for port in candidates:
            res = probe_single_port(port, baud_rates=baud_order)
            results.append(res)
            if res.get("responded") and detected is None:
                detected = {
                    "port": res["port"],
                    "baudRate": res["baudRate"],
                    "protocolVersion": res["protocolVersion"],
                    "firmware": res["firmware"],
                }

        pi_model = _read_pi_model()
        # If /dev/ttyAMA0 opened cleanly on a Raspberry Pi with zero reply, pulse GPIO 20/21
        # (STM32 BOOT0=LOW + NRST) once and retry /dev/ttyAMA0 automatically.
        if detected is None and pi_model and "Raspberry Pi" in pi_model:
            ama0_idx = next(
                (idx for idx, item in enumerate(results) if item["port"] == "/dev/ttyAMA0" and item["opened"]),
                None,
            )
            if ama0_idx is not None:
                stm32_reset = reset_stm32_gpio_hat()
                if stm32_reset.get("ok"):
                    retry_res = probe_single_port("/dev/ttyAMA0", baud_rates=baud_order)
                    results[ama0_idx] = retry_res
                    if retry_res.get("responded"):
                        detected = {
                            "port": retry_res["port"],
                            "baudRate": retry_res["baudRate"],
                            "protocolVersion": retry_res["protocolVersion"],
                            "firmware": retry_res["firmware"],
                        }

        serial0_target = _read_serial0_target()
        gpio_pins = _read_gpio_uart_pins()
        conflicting_services = _check_conflicting_services()
        config_uart = _read_active_config_uart_lines()
        hints = _build_diagnostic_hints(
            detected=detected,
            results=results,
            pi_model=pi_model,
            serial0_target=serial0_target,
            gpio_pins=gpio_pins,
            conflicting_services=conflicting_services,
            config_uart=config_uart,
            configured_port=preferred_port,
            configured_baud=preferred_baud,
        )
        if detected and stm32_reset.get("ok"):
            hints.append(
                "Modem woke up after pulsing STM32 GPIO 20 (BOOT0=LOW) and GPIO 21 (RESET). mmdvmhost.service now performs this reset automatically on startup."
            )

        return {
            "ok": detected is not None,
            "simulated": False,
            "detected": detected,
            "ports": results,
            "diagnostics": {
                "piModel": pi_model,
                "serial0Target": serial0_target,
                "gpioPins": gpio_pins,
                "conflictingServices": conflicting_services,
                "configUart": config_uart,
                "mmdvmWasPaused": mmdvm_was_active,
                "stm32Reset": stm32_reset,
            },
            "hints": hints,
        }
    finally:
        if mmdvm_was_active:
            if systemctl_runner:
                systemctl_runner("start", mmdvm_service)
            else:
                _run_cmd(["systemctl", "start", mmdvm_service], timeout=6.0)


def main() -> int:
    if "--reset-gpio-if-uart" in sys.argv:
        idx = sys.argv.index("--reset-gpio-if-uart")
        ini_path = (
            sys.argv[idx + 1]
            if idx + 1 < len(sys.argv) and not sys.argv[idx + 1].startswith("-")
            else os.getenv("MMDVM_INI_PATH", "/etc/mmdvmhost/MMDVM.ini")
        )
        uart_port = _read_configured_uart_port(ini_path)
        if uart_port not in ("/dev/ttyAMA0", "/dev/serial0"):
            return 0
        res = reset_stm32_gpio_hat()
        if res.get("attempted"):
            print(f"MMDVM STM32 GPIO 20/21 reset ({res.get('tool')}): {res.get('reason')}")
        return 0 if res.get("ok") or not res.get("attempted") else 1

    if "--reset-gpio" in sys.argv:
        res = reset_stm32_gpio_hat()
        print(f"MMDVM STM32 GPIO 20/21 reset ({res.get('tool')}): {res.get('reason')}")
        return 0 if res.get("ok") else 1

    as_json = "--json" in sys.argv
    report = probe_modems(pause_mmdvm=True, mock_mode=False)
    if as_json:
        print(json.dumps(report, indent=2))
        return 0 if report["ok"] else 1

    diag = report["diagnostics"]
    print("=== MultiStarConsole MMDVM Modem Probe ===")
    print(f"Hardware:        {diag['piModel'] or 'Generic Linux host'}")
    print(f"/dev/serial0 ->  {diag['serial0Target'] or '(missing)'}")
    if diag["gpioPins"]["lines"]:
        print(f"GPIO 14/15 ({diag['gpioPins']['tool']}):")
        for line in diag["gpioPins"]["lines"]:
            print(f"  {line}")
    if diag.get("stm32Reset", {}).get("attempted"):
        print(f"STM32 Reset:     {diag['stm32Reset'].get('reason')}")
    if diag["conflictingServices"]:
        print(f"Conflicts:       {', '.join(diag['conflictingServices'])}")
    print("")
    if not report["ports"]:
        print("No serial ports found under /dev/ttyAMA*, /dev/ttyACM*, /dev/ttyUSB*, or /dev/ttyS0.")
    else:
        for item in report["ports"]:
            if item["responded"]:
                print(
                    f"[FOUND] {item['port']} @ {item['baudRate']} baud -> "
                    f"Protocol v{item['protocolVersion']} | {item['firmware']}"
                )
            else:
                status = "OPENED (no reply)" if item["opened"] else "CANNOT OPEN"
                extra = f" | raw={item['rawBytesHex']}" if item.get("rawBytesHex") else ""
                print(f"[MISS ] {item['port']}: {status} — {item['error']}{extra}")
    print("")
    for hint in report["hints"]:
        print(f"Hint: {hint}")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
