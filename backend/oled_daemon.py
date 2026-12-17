"""
MultiStarConsole Native Linux I2C OLED Display Daemon

Drives 128x64 I2C OLED displays directly through the Linux kernel /dev/i2c-*
character device (no BCM2835 mmap or WiringPi), supporting Raspberry Pi 4,
Raspberry Pi 5 (RP1), and Debian hosts with modern MQTT-era g4klx MMDVMHost.

Supported MMDVM.ini [OLED] types:
  - Type=3 (default): 0.96" SSD1306 128x64 I2C (column offset 0)
  - Type=6          : 1.3"  SH1106  128x64 I2C (column offset 2)
  - Other Type=0..5 : Treated as SSD1306 128x64 I2C

Reads:
  - MMDVM_INI_PATH (default: /etc/mmdvmhost/MMDVM.ini)
  - MMDVM_LOG_DIR  (default: /var/log/mmdvm)
  - MMDVM_STDOUT_LOG (default: /var/log/mmdvm/mmdvmhost-stdout.log)
  - OLED_I2C_BUS   (default: /dev/i2c-1)
"""

from __future__ import annotations

import configparser
import fcntl
import os
import signal
import socket
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from backend.mmdvm_parser import parse_mmdvm_line

I2C_SLAVE = 0x0703
WIDTH = 128
HEIGHT = 64
PAGES = HEIGHT // 8

MMDVM_INI_PATH = Path(os.getenv("MMDVM_INI_PATH", "/etc/mmdvmhost/MMDVM.ini"))
MMDVM_LOG_DIR = Path(os.getenv("MMDVM_LOG_DIR", "/var/log/mmdvm"))
MMDVM_STDOUT_LOG = Path(os.getenv("MMDVM_STDOUT_LOG", "/var/log/mmdvm/mmdvmhost-stdout.log"))
MMDVM_SERVICE = os.getenv("MMDVM_SERVICE", "mmdvmhost.service").strip()
OLED_I2C_BUS = os.getenv("OLED_I2C_BUS", "/dev/i2c-1").strip()

# Minimal crisp 5x7 ASCII bitmap font (columns LSB=top, 5 bytes per glyph)
FONT_5X7: dict[str, tuple[int, int, int, int, int]] = {
    " ": (0x00, 0x00, 0x00, 0x00, 0x00),
    "!": (0x00, 0x00, 0x5F, 0x00, 0x00),
    '"': (0x00, 0x07, 0x00, 0x07, 0x00),
    "#": (0x14, 0x7F, 0x14, 0x7F, 0x14),
    "$": (0x24, 0x2A, 0x7F, 0x2A, 0x12),
    "%": (0x23, 0x13, 0x08, 0x64, 0x62),
    "&": (0x36, 0x49, 0x55, 0x22, 0x50),
    "'": (0x00, 0x05, 0x03, 0x00, 0x00),
    "(": (0x00, 0x1C, 0x22, 0x41, 0x00),
    ")": (0x00, 0x41, 0x22, 0x1C, 0x00),
    "*": (0x14, 0x08, 0x3E, 0x08, 0x14),
    "+": (0x08, 0x08, 0x3E, 0x08, 0x08),
    ",": (0x00, 0x50, 0x30, 0x00, 0x00),
    "-": (0x08, 0x08, 0x08, 0x08, 0x08),
    ".": (0x00, 0x60, 0x60, 0x00, 0x00),
    "/": (0x20, 0x10, 0x08, 0x04, 0x02),
    "0": (0x3E, 0x51, 0x49, 0x45, 0x3E),
    "1": (0x00, 0x42, 0x7F, 0x40, 0x00),
    "2": (0x42, 0x61, 0x51, 0x49, 0x46),
    "3": (0x21, 0x41, 0x45, 0x4B, 0x31),
    "4": (0x18, 0x14, 0x12, 0x7F, 0x10),
    "5": (0x27, 0x45, 0x45, 0x45, 0x39),
    "6": (0x3C, 0x4A, 0x49, 0x49, 0x30),
    "7": (0x01, 0x71, 0x09, 0x05, 0x03),
    "8": (0x36, 0x49, 0x49, 0x49, 0x36),
    "9": (0x06, 0x49, 0x49, 0x29, 0x1E),
    ":": (0x00, 0x36, 0x36, 0x00, 0x00),
    ";": (0x00, 0x56, 0x36, 0x00, 0x00),
    "<": (0x08, 0x14, 0x22, 0x41, 0x00),
    "=": (0x14, 0x14, 0x14, 0x14, 0x14),
    ">": (0x00, 0x41, 0x22, 0x14, 0x08),
    "?": (0x02, 0x01, 0x51, 0x09, 0x06),
    "@": (0x32, 0x49, 0x79, 0x41, 0x3E),
    "A": (0x7E, 0x11, 0x11, 0x11, 0x7E),
    "B": (0x7F, 0x49, 0x49, 0x49, 0x36),
    "C": (0x3E, 0x41, 0x41, 0x41, 0x22),
    "D": (0x7F, 0x41, 0x41, 0x22, 0x1C),
    "E": (0x7F, 0x49, 0x49, 0x49, 0x41),
    "F": (0x7F, 0x09, 0x09, 0x09, 0x01),
    "G": (0x3E, 0x41, 0x49, 0x49, 0x7A),
    "H": (0x7F, 0x08, 0x08, 0x08, 0x7F),
    "I": (0x00, 0x41, 0x7F, 0x41, 0x00),
    "J": (0x20, 0x40, 0x41, 0x3F, 0x01),
    "K": (0x7F, 0x08, 0x14, 0x22, 0x41),
    "L": (0x7F, 0x40, 0x40, 0x40, 0x40),
    "M": (0x7F, 0x02, 0x0C, 0x02, 0x7F),
    "N": (0x7F, 0x04, 0x08, 0x10, 0x7F),
    "O": (0x3E, 0x41, 0x41, 0x41, 0x3E),
    "P": (0x7F, 0x09, 0x09, 0x09, 0x06),
    "Q": (0x3E, 0x41, 0x51, 0x21, 0x5E),
    "R": (0x7F, 0x09, 0x19, 0x29, 0x46),
    "S": (0x46, 0x49, 0x49, 0x49, 0x31),
    "T": (0x01, 0x01, 0x7F, 0x01, 0x01),
    "U": (0x3F, 0x40, 0x40, 0x40, 0x3F),
    "V": (0x1F, 0x20, 0x40, 0x20, 0x1F),
    "W": (0x3F, 0x40, 0x38, 0x40, 0x3F),
    "X": (0x63, 0x14, 0x08, 0x14, 0x63),
    "Y": (0x07, 0x08, 0x70, 0x08, 0x07),
    "Z": (0x61, 0x51, 0x49, 0x45, 0x43),
    "[": (0x00, 0x7F, 0x41, 0x41, 0x00),
    "]": (0x00, 0x41, 0x41, 0x7F, 0x00),
    "_": (0x40, 0x40, 0x40, 0x40, 0x40),
    "a": (0x20, 0x54, 0x54, 0x54, 0x78),
    "b": (0x7F, 0x48, 0x44, 0x44, 0x38),
    "c": (0x38, 0x44, 0x44, 0x44, 0x20),
    "d": (0x38, 0x44, 0x44, 0x48, 0x7F),
    "e": (0x38, 0x54, 0x54, 0x54, 0x18),
    "f": (0x08, 0x7E, 0x09, 0x01, 0x02),
    "g": (0x0C, 0x52, 0x52, 0x52, 0x3E),
    "h": (0x7F, 0x08, 0x04, 0x04, 0x78),
    "i": (0x00, 0x44, 0x7D, 0x40, 0x00),
    "j": (0x20, 0x40, 0x44, 0x3D, 0x00),
    "k": (0x7F, 0x10, 0x28, 0x44, 0x00),
    "l": (0x00, 0x41, 0x7F, 0x40, 0x00),
    "m": (0x7C, 0x04, 0x18, 0x04, 0x78),
    "n": (0x7C, 0x08, 0x04, 0x04, 0x78),
    "o": (0x38, 0x44, 0x44, 0x44, 0x38),
    "p": (0x7C, 0x14, 0x14, 0x14, 0x08),
    "q": (0x08, 0x14, 0x14, 0x18, 0x7C),
    "r": (0x7C, 0x08, 0x04, 0x04, 0x08),
    "s": (0x48, 0x54, 0x54, 0x54, 0x20),
    "t": (0x04, 0x3F, 0x44, 0x40, 0x20),
    "u": (0x3C, 0x40, 0x40, 0x20, 0x7C),
    "v": (0x1C, 0x20, 0x40, 0x20, 0x1C),
    "w": (0x3C, 0x40, 0x30, 0x40, 0x3C),
    "x": (0x44, 0x28, 0x10, 0x28, 0x44),
    "y": (0x0C, 0x50, 0x50, 0x50, 0x3C),
    "z": (0x44, 0x64, 0x54, 0x4C, 0x44),
    "|": (0x00, 0x00, 0x7F, 0x00, 0x00),
}


class FrameBuffer128x64:
    """1-bit monochrome page-oriented framebuffer matching SSD1306/SH1106 GDDRAM layout."""

    def __init__(self) -> None:
        self.buf = bytearray(WIDTH * PAGES)

    def clear(self) -> None:
        for i in range(len(self.buf)):
            self.buf[i] = 0

    def set_pixel(self, x: int, y: int, on: bool = True) -> None:
        if 0 <= x < WIDTH and 0 <= y < HEIGHT:
            idx = (y // 8) * WIDTH + x
            mask = 1 << (y & 7)
            if on:
                self.buf[idx] |= mask
            else:
                self.buf[idx] &= ~mask

    def hline(self, x: int, y: int, length: int) -> None:
        for dx in range(length):
            self.set_pixel(x + dx, y, True)

    def draw_text(self, x: int, y: int, text: str, scale: int = 1) -> None:
        cursor_x = x
        for ch in text:
            glyph = FONT_5X7.get(ch) or FONT_5X7.get(ch.upper()) or FONT_5X7[" "]
            for col_idx, col_bits in enumerate(glyph):
                for row_idx in range(7):
                    if col_bits & (1 << row_idx):
                        if scale == 1:
                            self.set_pixel(cursor_x + col_idx, y + row_idx, True)
                        else:
                            for sx in range(scale):
                                for sy in range(scale):
                                    self.set_pixel(
                                        cursor_x + col_idx * scale + sx,
                                        y + row_idx * scale + sy,
                                        True,
                                    )
            cursor_x += 6 * scale
            if cursor_x >= WIDTH:
                break


class LinuxI2cOled:
    """Zero-dependency Linux /dev/i2c-* driver for SSD1306 (0.96") and SH1106 (1.3") OLEDs."""

    def __init__(self, bus_path: str = OLED_I2C_BUS) -> None:
        self.bus_path = bus_path
        self.fd: Optional[int] = None
        self.addr: Optional[int] = None
        self.oled_type: int = 3
        self.initialized: bool = False

    def close(self) -> None:
        if self.fd is not None:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None
        self.initialized = False

    def _open_and_probe(self) -> bool:
        self.close()
        candidates = [self.bus_path] + [p for p in ("/dev/i2c-1", "/dev/i2c-0") if p != self.bus_path]
        for dev in candidates:
            if not Path(dev).exists():
                continue
            try:
                fd = os.open(dev, os.O_RDWR)
            except OSError:
                continue
            for addr in (0x3C, 0x3D):
                try:
                    fcntl.ioctl(fd, I2C_SLAVE, addr)
                    # Probe by writing NOP command (0x00 control byte, 0xE3 NOP)
                    os.write(fd, bytes([0x00, 0xE3]))
                    self.fd = fd
                    self.addr = addr
                    self.bus_path = dev
                    return True
                except OSError:
                    continue
            try:
                os.close(fd)
            except OSError:
                pass
        return False

    def _cmd(self, *commands: int) -> None:
        if self.fd is None:
            raise OSError("I2C OLED device not open")
        payload = bytearray([0x00])
        payload.extend(c & 0xFF for c in commands)
        os.write(self.fd, payload)

    def init_display(self, oled_type: int, brightness: int, invert: bool, rotate: bool) -> bool:
        if self.fd is None and not self._open_and_probe():
            return False

        self.oled_type = oled_type
        contrast = 0xCF if brightness <= 0 else max(1, min(255, brightness))
        seg_remap = 0xA0 if rotate else 0xA1
        com_scan = 0xC0 if rotate else 0xC8
        inv_cmd = 0xA7 if invert else 0xA6

        try:
            self._cmd(
                0xAE,        # Display OFF
                0xD5, 0x80,  # Display clock divide ratio
                0xA8, 0x3F,  # Multiplex ratio = 64
                0xD3, 0x00,  # Display offset = 0
                0x40,        # Display start line = 0
                0x8D, 0x14,  # Charge pump enable (ignored cleanly by SH1106)
                0x20, 0x02,  # Page addressing mode (compatible with BOTH SSD1306 & SH1106)
                seg_remap,
                com_scan,
                0xDA, 0x12,  # COM pins hardware config (128x64)
                0x81, contrast,
                0xD9, 0xF1,  # Pre-charge period
                0xDB, 0x40,  # VCOMH deselect level
                0xA4,        # Entire display resume to RAM
                inv_cmd,
                0xAF,        # Display ON
            )
            self.initialized = True
            return True
        except OSError:
            self.close()
            return False

    def power_off(self) -> None:
        if self.fd is not None:
            try:
                self._cmd(0xAE)
            except OSError:
                pass
            self.close()

    def show(self, fb: FrameBuffer128x64) -> None:
        if self.fd is None or not self.initialized:
            raise OSError("OLED not initialized")
        col_offset = 2 if self.oled_type == 6 else 0
        low_col = col_offset & 0x0F
        high_col = 0x10 | ((col_offset >> 4) & 0x0F)

        for page in range(PAGES):
            self._cmd(0xB0 | page, low_col, high_col)
            start = page * WIDTH
            chunk = fb.buf[start : start + WIDTH]
            # Write in 32-byte I2C data chunks for broad Linux I2C controller compatibility
            for offset in range(0, WIDTH, 32):
                os.write(self.fd, b"\x40" + chunk[offset : offset + 32])


def read_oled_and_station_config() -> dict:
    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str
    if MMDVM_INI_PATH.is_file():
        parser.read(MMDVM_INI_PATH, encoding="utf-8")

    def get_bool(sec: str, key: str, default: bool = False) -> bool:
        if not parser.has_option(sec, key):
            return default
        return parser.get(sec, key).strip().lower() in {"1", "true", "yes"}

    def get_int(sec: str, key: str, default: int = 0) -> int:
        try:
            return int(float(parser.get(sec, key).strip()))
        except (configparser.Error, ValueError):
            return default

    display_raw = parser.get("General", "Display", fallback="None").strip().lower()
    modes = []
    if get_bool("DMR", "Enable", False):
        modes.append("DMR")
    if get_bool("System Fusion", "Enable", False):
        modes.append("YSF")
    if get_bool("D-Star", "Enable", False):
        modes.append("D*")
    if get_bool("P25", "Enable", False):
        modes.append("P25")
    if get_bool("NXDN", "Enable", False):
        modes.append("NX")

    rx_freq = get_int("Modem", "RXFrequency", 0) or get_int("Info", "RXFrequency", 430000000)
    tx_freq = get_int("Modem", "TXFrequency", 0) or get_int("Info", "TXFrequency", 430000000)

    return {
        "enabled": display_raw == "oled",
        "type": max(0, min(6, get_int("OLED", "Type", 3))),
        "brightness": max(0, min(255, get_int("OLED", "Brightness", 0))),
        "invert": get_bool("OLED", "Invert", False),
        "scroll": get_bool("OLED", "Scroll", True),
        "rotate": get_bool("OLED", "Rotate", False),
        "logoScreensaver": get_bool("OLED", "LogoScreensaver", True),
        "callsign": parser.get("General", "Callsign", fallback="N0CALL").strip().upper(),
        "dmrId": get_int("General", "Id", 0),
        "rxFreqMhz": rx_freq / 1_000_000.0,
        "txFreqMhz": tx_freq / 1_000_000.0,
        "modes": modes,
    }


def get_primary_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("1.1.1.1", 80))
            return s.getsockname()[0]
    except OSError:
        try:
            return socket.gethostbyname(socket.gethostname())
        except OSError:
            return "No IP"


def is_mmdvmhost_running() -> bool:
    try:
        proc = subprocess.run(
            ["/usr/bin/systemctl", "is-active", MMDVM_SERVICE],
            capture_output=True,
            text=True,
            timeout=2,
            shell=False,
        )
        return proc.stdout.strip() == "active"
    except Exception:
        return False


def get_latest_activity() -> tuple[Optional[dict], Optional[dict]]:
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    daily_log = MMDVM_LOG_DIR / f"MMDVM-{today}.log"
    log_path = daily_log if (daily_log.is_file() and daily_log.stat().st_size > 0) else MMDVM_STDOUT_LOG
    if not log_path.is_file():
        return None, None
    try:
        # Read only tail of log for low CPU usage on Pi
        size = log_path.stat().st_size
        with log_path.open("rb") as fh:
            if size > 16384:
                fh.seek(size - 16384)
            lines = fh.read().decode("utf-8", errors="replace").splitlines()
    except OSError:
        return None, None

    active = None
    last_completed = None
    for line in lines[-120:]:
        parsed = parse_mmdvm_line(line)
        if not parsed:
            continue
        if parsed.status == "transmitting":
            active = parsed.to_dict()
        else:
            last_completed = parsed.to_dict()
            if active and active["callsign"] == parsed.callsign:
                active = None
    return active, last_completed


def render_frame(
    fb: FrameBuffer128x64,
    cfg: dict,
    ip_addr: str,
    running: bool,
    active: Optional[dict],
    last_heard: Optional[dict],
    tick: int,
) -> None:
    fb.clear()

    if active:
        # Live Transmission Screen
        mode_hdr = f"{active['modeGroup']} {active['source']} TX"
        fb.draw_text(0, 0, mode_hdr[:21], scale=1)
        fb.hline(0, 10, WIDTH)
        callsign = str(active.get("callsign") or "UNKNOWN")[:10]
        fb.draw_text(0, 16, callsign, scale=2)
        target = f"TG: {active.get('target') or 'ALL'}"
        fb.draw_text(0, 38, target[:21], scale=1)
        fb.draw_text(0, 52, f"{cfg['callsign']}  {cfg['rxFreqMhz']:.4f}"[:21], scale=1)
        return

    # Header: Callsign + status
    status_tag = "RUN" if running else "STOP"
    header = f"{cfg['callsign'][:10]:<10}  {status_tag:>8}"
    fb.draw_text(0, 0, header[:21], scale=1)
    fb.hline(0, 9, WIDTH)

    # Frequency & Modes
    fb.draw_text(0, 13, f"QRG: {cfg['rxFreqMhz']:.4f} MHz"[:21], scale=1)
    modes_str = " ".join(cfg["modes"]) if cfg["modes"] else "NO MODES"
    fb.draw_text(0, 24, f"MOD: {modes_str}"[:21], scale=1)

    # Last Heard summary or IP/clock
    if last_heard and (tick % 6) < 3:
        lh_call = str(last_heard.get("callsign") or "")[:9]
        lh_tgt = str(last_heard.get("target") or "")[:10]
        fb.draw_text(0, 38, f"LH: {lh_call} {last_heard['modeGroup']}"[:21], scale=1)
        fb.draw_text(0, 50, f"TO: {lh_tgt}"[:21], scale=1)
    else:
        fb.draw_text(0, 38, f"IP: {ip_addr}"[:21], scale=1)
        now_utc = datetime.now(timezone.utc).strftime("%H:%M:%S UTC")
        fb.draw_text(0, 50, f"ID:{cfg['dmrId']} {now_utc}"[:21], scale=1)


def main() -> int:
    running_flag = True

    def handle_signal(_sig: int, _frame: object) -> None:
        nonlocal running_flag
        running_flag = False

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    oled = LinuxI2cOled(OLED_I2C_BUS)
    fb = FrameBuffer128x64()
    last_cfg_sig: Optional[tuple] = None
    last_ip = get_primary_ip()
    last_ip_check = time.monotonic()
    last_svc_check = 0.0
    svc_running = False
    tick = 0
    logged_missing = False

    print(f"[MultiStarConsole OLED] Daemon started (INI={MMDVM_INI_PATH}, I2C={OLED_I2C_BUS})", flush=True)

    try:
        while running_flag:
            cfg = read_oled_and_station_config()
            if not cfg["enabled"]:
                if oled.initialized:
                    print("[MultiStarConsole OLED] Display=None in MMDVM.ini — turning OLED off.", flush=True)
                    oled.power_off()
                    last_cfg_sig = None
                time.sleep(2.0)
                continue

            cfg_sig = (cfg["type"], cfg["brightness"], cfg["invert"], cfg["rotate"])
            if not oled.initialized or cfg_sig != last_cfg_sig:
                ok = oled.init_display(cfg["type"], cfg["brightness"], cfg["invert"], cfg["rotate"])
                if not ok:
                    if not logged_missing:
                        print(
                            f"[MultiStarConsole OLED] Waiting for I2C OLED on {OLED_I2C_BUS} (0x3C/0x3D)...",
                            flush=True,
                        )
                        logged_missing = True
                    time.sleep(5.0)
                    continue
                logged_missing = False
                last_cfg_sig = cfg_sig
                print(
                    f"[MultiStarConsole OLED] Initialized Type={cfg['type']} at {oled.bus_path} addr=0x{oled.addr:02x}",
                    flush=True,
                )

            now = time.monotonic()
            if now - last_ip_check >= 30.0:
                last_ip = get_primary_ip()
                last_ip_check = now
            if now - last_svc_check >= 4.0:
                svc_running = is_mmdvmhost_running()
                last_svc_check = now

            active, last_heard = get_latest_activity()
            render_frame(fb, cfg, last_ip, svc_running, active, last_heard, tick)
            try:
                oled.show(fb)
            except OSError as exc:
                print(f"[MultiStarConsole OLED] I2C write failed ({exc}); will re-probe.", flush=True)
                oled.close()
                last_cfg_sig = None
                time.sleep(2.0)
                continue

            tick += 1
            time.sleep(0.8 if active else 1.5)
    finally:
        oled.power_off()

    return 0


if __name__ == "__main__":
    sys.exit(main())
