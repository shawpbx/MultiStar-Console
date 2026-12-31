#!/usr/bin/env bash
# ==============================================================================
# MultiStarConsole Touchscreen Display & Kiosk Autostart Setup
#
# Supported Displays:
#   - elecrow-7-1024x600 (Default): ELECROW 7" 1024x600 IPS HD HDMI Capacitive
#     Touchscreen Monitor (Plug-and-Play USB HID touch, Raspberry Pi 5 / 4 / 3,
#     Banana Pi, Jetson Nano)
#   - official-7-800x480: Official Raspberry Pi 7" 800x480 DSI Touchscreen
#
# Usage:
#   sudo multistarconsole-touchscreen --profile elecrow-7-1024x600
#   sudo multistarconsole-touchscreen --profile elecrow-7-1024x600 --rotate 180
#   sudo multistarconsole-touchscreen --profile official-7-800x480
#   sudo multistarconsole-touchscreen --disable
# ==============================================================================
set -euo pipefail

PROFILE="elecrow-7-1024x600"
ROTATE="0"
DISABLE_ONLY=0
SKIP_PACKAGES=0
KIOSK_URL="https://127.0.0.1/kiosk"
KIOSK_USER="${SUDO_USER:-}"

usage() {
  cat <<'EOF'
Usage: sudo multistarconsole-touchscreen [OPTIONS]

Options:
  --profile <name>   Display profile:
                       elecrow-7-1024x600  ELECROW 7" 1024x600 IPS HD HDMI Capacitive (default)
                       official-7-800x480  Official Raspberry Pi 7" 800x480 DSI
  --rotate <deg>     Screen rotation: 0, 90, 180, or 270 (default: 0)
  --user <username>  Linux desktop/kiosk user (default: auto-detected Pi user)
  --url <url>        Kiosk URL (default: https://127.0.0.1/kiosk)
  --skip-packages    Skip apt install of Chromium / X11 kiosk packages
  --disable          Remove managed touchscreen boot entries and disable kiosk autostart
  -h, --help         Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      PROFILE="${2:-}"
      shift 2
      ;;
    --rotate)
      ROTATE="${2:-0}"
      shift 2
      ;;
    --user)
      KIOSK_USER="${2:-}"
      shift 2
      ;;
    --url)
      KIOSK_URL="${2:-https://127.0.0.1/kiosk}"
      shift 2
      ;;
    --skip-packages)
      SKIP_PACKAGES=1
      shift
      ;;
    --disable)
      DISABLE_ONLY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "${EUID}" -ne 0 ]]; then
  echo "Error: Please run as root (e.g. sudo multistarconsole-touchscreen)." >&2
  exit 1
fi

case "${ROTATE}" in
  0|90|180|270) ;;
  *)
    echo "Error: --rotate must be 0, 90, 180, or 270." >&2
    exit 1
    ;;
esac

case "${PROFILE}" in
  elecrow-7-1024x600)
    WIDTH=1024
    HEIGHT=600
    DISPLAY_LABEL='ELECROW 7" 1024x600 IPS HD HDMI Capacitive Touchscreen'
    ;;
  official-7-800x480)
    WIDTH=800
    HEIGHT=480
    DISPLAY_LABEL='Official Raspberry Pi 7" 800x480 DSI Touchscreen'
    ;;
  *)
    echo "Error: Unsupported --profile '${PROFILE}'. Use 'elecrow-7-1024x600' or 'official-7-800x480'." >&2
    exit 1
    ;;
esac

# Detect boot directory (Raspberry Pi OS 12/13 uses /boot/firmware; legacy uses /boot)
BOOT_DIR=""
if [[ -f /boot/firmware/config.txt ]]; then
  BOOT_DIR="/boot/firmware"
elif [[ -f /boot/config.txt ]]; then
  BOOT_DIR="/boot"
fi

# Detect board model (Raspberry Pi 5 / 4 / 3, Banana Pi, Jetson Nano, generic Linux)
BOARD_MODEL="Generic Linux"
if [[ -r /proc/device-tree/model ]]; then
  BOARD_MODEL="$(tr -d '\0' < /proc/device-tree/model)"
fi

# Auto-detect interactive non-root user for kiosk browser session if not passed
if [[ -z "${KIOSK_USER}" || "${KIOSK_USER}" == "root" ]]; then
  if id -u pi >/dev/null 2>&1; then
    KIOSK_USER="pi"
  else
    KIOSK_USER="$(awk -F: '$3 >= 1000 && $3 < 65000 && $1 != "nobody" {print $1; exit}' /etc/passwd || true)"
  fi
fi
KIOSK_USER="${KIOSK_USER:-multistarconsole}"

log() {
  echo "[MultiStarConsole Touchscreen] $*"
}

clean_boot_config() {
  if [[ -z "${BOOT_DIR}" ]]; then
    return 0
  fi
  local cfg="${BOOT_DIR}/config.txt"
  local cmdline="${BOOT_DIR}/cmdline.txt"

  if [[ -f "${cfg}" ]]; then
    python3 - "${cfg}" <<'PYEOF'
import re, sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
text = cfg_path.read_text(encoding="utf-8", errors="replace")
text = re.sub(
    r"\n?# --- MultiStarConsole Touchscreen Config ---.*?# --- End MultiStarConsole Touchscreen Config ---\n?",
    "\n",
    text,
    flags=re.DOTALL,
)
cfg_path.write_text(text.rstrip() + "\n", encoding="utf-8")
PYEOF
  fi

  if [[ -f "${cmdline}" ]]; then
    python3 - "${cmdline}" <<'PYEOF'
import re, sys
from pathlib import Path

cmd_path = Path(sys.argv[1])
raw = cmd_path.read_text(encoding="utf-8", errors="replace").strip()
cleaned = re.sub(r"(?:^|\s)video=HDMI-A-1:1024x600M@60D(?:,rotate=\d+)?\b", "", raw)
cleaned = re.sub(r"\s+", " ", cleaned).strip()
cmd_path.write_text(cleaned + "\n", encoding="utf-8")
PYEOF
  fi
}

if [[ "${DISABLE_ONLY}" -eq 1 ]]; then
  log "Disabling MultiStarConsole kiosk autostart and removing managed display boot entries..."
  systemctl disable --now multistarconsole-kiosk.service 2>/dev/null || true
  rm -f /etc/default/multistarconsole-kiosk
  rm -f /etc/xdg/autostart/multistarconsole-kiosk.desktop
  clean_boot_config
  log "Done. Reboot to apply clean boot display defaults."
  exit 0
fi

log "Detected board  : ${BOARD_MODEL}"
log "Display profile : ${DISPLAY_LABEL} (${WIDTH}x${HEIGHT}, rotate=${ROTATE})"
log "Kiosk user      : ${KIOSK_USER}"

# ---------------------------------------------------------------------------
# 1. Configure Raspberry Pi Boot HDMI Timing (Pi 5 / Pi 4 KMS + Pi 3 FKMS/Legacy)
# ---------------------------------------------------------------------------
NEEDS_REBOOT=0
if [[ -n "${BOOT_DIR}" && "${BOARD_MODEL}" == *"Raspberry Pi"* ]]; then
  CFG="${BOOT_DIR}/config.txt"
  CMDLINE="${BOOT_DIR}/cmdline.txt"
  [[ -f "${CFG}.multistar-touch.bak" ]] || cp -a "${CFG}" "${CFG}.multistar-touch.bak"
  if [[ -f "${CMDLINE}" ]]; then
    [[ -f "${CMDLINE}.multistar-touch.bak" ]] || cp -a "${CMDLINE}" "${CMDLINE}.multistar-touch.bak"
  fi

  BEFORE_CFG_HASH="$(sha256sum "${CFG}" | awk '{print $1}')"
  BEFORE_CMD_HASH="$( [[ -f "${CMDLINE}" ]] && sha256sum "${CMDLINE}" | awk '{print $1}' || echo none )"

  clean_boot_config

  if [[ "${PROFILE}" == "elecrow-7-1024x600" ]]; then
    # Pi 4 & Pi 5 KMS (vc4-kms-v3d) honors kernel video=HDMI-A-1:1024x600M@60D in cmdline.txt.
    # Pi 3 & legacy/FKMS firmware honors hdmi_cvt 1024 600 60 6 0 0 0 inside [all] in config.txt.
    VIDEO_ARG="video=HDMI-A-1:1024x600M@60D"
    if [[ "${ROTATE}" != "0" ]]; then
      VIDEO_ARG="${VIDEO_ARG},rotate=${ROTATE}"
    fi

    if [[ -f "${CMDLINE}" ]]; then
      python3 - "${CMDLINE}" "${VIDEO_ARG}" <<'PYEOF'
import sys
from pathlib import Path

cmd_path = Path(sys.argv[1])
arg = sys.argv[2]
raw = cmd_path.read_text(encoding="utf-8", errors="replace").strip()
tokens = [t for t in raw.split() if not t.startswith("video=HDMI-A-1:1024x600")]
tokens.append(arg)
cmd_path.write_text(" ".join(tokens) + "\n", encoding="utf-8")
PYEOF
    fi

    python3 - "${CFG}" "${ROTATE}" <<'PYEOF'
import sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
rotate = sys.argv[2]
lcd_rot = {"0": "0", "90": "1", "180": "2", "270": "3"}.get(rotate, "0")
block = f"""# --- MultiStarConsole Touchscreen Config ---
# ELECROW 7" 1024x600 IPS HD HDMI Capacitive Touchscreen (Pi 5/4/3)
# USB capacitive touch is plug-and-play via Linux kernel hid-multitouch.
[all]
hdmi_force_hotplug=1
max_usb_current=1
hdmi_group=2
hdmi_mode=87
hdmi_cvt 1024 600 60 6 0 0 0
hdmi_drive=1
display_hdmi_rotate={lcd_rot}
# --- End MultiStarConsole Touchscreen Config ---"""

text = cfg_path.read_text(encoding="utf-8", errors="replace").rstrip()
cfg_path.write_text(text + "\n\n" + block + "\n", encoding="utf-8")
PYEOF
  elif [[ "${PROFILE}" == "official-7-800x480" && "${ROTATE}" != "0" ]]; then
    python3 - "${CFG}" "${ROTATE}" <<'PYEOF'
import sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
rotate = sys.argv[2]
lcd_rot = {"0": "0", "90": "1", "180": "2", "270": "3"}.get(rotate, "0")
block = f"""# --- MultiStarConsole Touchscreen Config ---
# Official Raspberry Pi 7" 800x480 DSI Touchscreen
[all]
lcd_rotate={lcd_rot}
# --- End MultiStarConsole Touchscreen Config ---"""

text = cfg_path.read_text(encoding="utf-8", errors="replace").rstrip()
cfg_path.write_text(text + "\n\n" + block + "\n", encoding="utf-8")
PYEOF
  fi

  AFTER_CFG_HASH="$(sha256sum "${CFG}" | awk '{print $1}')"
  AFTER_CMD_HASH="$( [[ -f "${CMDLINE}" ]] && sha256sum "${CMDLINE}" | awk '{print $1}' || echo none )"
  if [[ "${BEFORE_CFG_HASH}" != "${AFTER_CFG_HASH}" || "${BEFORE_CMD_HASH}" != "${AFTER_CMD_HASH}" ]]; then
    NEEDS_REBOOT=1
  fi
  log "Updated Raspberry Pi boot display settings in ${BOOT_DIR}."
else
  log "Non-Raspberry Pi SBC detected (${BOARD_MODEL}) — ELECROW 1024x600 HDMI + USB HID touch is plug-and-play via standard KMS/DRM."
fi

# ---------------------------------------------------------------------------
# 2. Install Lightweight Chromium Kiosk Launcher & Environment Config
# ---------------------------------------------------------------------------
if [[ "${SKIP_PACKAGES}" -eq 0 ]]; then
  if ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1; then
    log "Installing Chromium and minimal kiosk display utilities..."
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    apt-get install -y -qq --no-install-recommends chromium xserver-xorg x11-xserver-utils xinit openbox unclutter || \
      apt-get install -y -qq --no-install-recommends chromium-browser xserver-xorg x11-xserver-utils xinit openbox unclutter || true
  fi
fi

# Write kiosk display configuration used by both systemd & XDG desktop autostart
cat > /etc/default/multistarconsole-kiosk <<EOF
KIOSK_PROFILE=${PROFILE}
KIOSK_WIDTH=${WIDTH}
KIOSK_HEIGHT=${HEIGHT}
KIOSK_ROTATE=${ROTATE}
KIOSK_URL=${KIOSK_URL}
KIOSK_USER=${KIOSK_USER}
EOF
chmod 0644 /etc/default/multistarconsole-kiosk

# Install unified kiosk launcher wrapper (works under Wayland/labwc/Wayfire, X11 desktop, or headless xinit)
cat > /usr/local/bin/multistarconsole-kiosk-launch <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

[[ -f /etc/default/multistarconsole-kiosk ]] && source /etc/default/multistarconsole-kiosk
KIOSK_WIDTH="${KIOSK_WIDTH:-1024}"
KIOSK_HEIGHT="${KIOSK_HEIGHT:-600}"
KIOSK_URL="${KIOSK_URL:-https://127.0.0.1/kiosk}"

CHROMIUM_BIN="$(command -v chromium || command -v chromium-browser || true)"
if [[ -z "${CHROMIUM_BIN}" ]]; then
  echo "Error: Chromium not installed. Run: sudo apt-get install -y chromium" >&2
  exit 1
fi

# Wait briefly for local MultiStarConsole HTTPS server to accept connections
for _ in $(seq 1 30); do
  if curl -ks --max-time 2 "${KIOSK_URL}" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

COMMON_FLAGS=(
  --kiosk
  --noerrdialogs
  --disable-infobars
  --no-first-run
  --disable-session-crashed-bubble
  --disable-translate
  --disable-features=TranslateUI
  --ignore-certificate-errors
  --touch-events=enabled
  --enable-features=OverlayScrollbar
  --disable-pinch
  --overscroll-history-navigation=0
  "--window-size=${KIOSK_WIDTH},${KIOSK_HEIGHT}"
  --window-position=0,0
  --app="${KIOSK_URL}"
)

if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
  exec "${CHROMIUM_BIN}" --ozone-platform=wayland "${COMMON_FLAGS[@]}"
fi

if [[ -n "${DISPLAY:-}" ]]; then
  xset s off -dpms s noblank 2>/dev/null || true
  exec "${CHROMIUM_BIN}" "${COMMON_FLAGS[@]}"
fi

# Headless console boot (Lite OS): launch lightweight X11 session for the touchscreen
exec xinit /usr/bin/env bash -c "xset s off -dpms s noblank 2>/dev/null || true; openbox & sleep 1; exec '${CHROMIUM_BIN}' $(printf '%q ' "${COMMON_FLAGS[@]}")" -- :0 vt1 -nocursor
EOF
chmod 0755 /usr/local/bin/multistarconsole-kiosk-launch

# Desktop XDG autostart entry (for Raspberry Pi OS Desktop with Wayland/labwc or X11)
install -d -m 0755 /etc/xdg/autostart
cat > /etc/xdg/autostart/multistarconsole-kiosk.desktop <<EOF
[Desktop Entry]
Type=Application
Name=MultiStarConsole Touchscreen Kiosk
Comment=Launch MultiStarConsole 7-Inch Touchscreen Kiosk (${WIDTH}x${HEIGHT})
Exec=/usr/local/bin/multistarconsole-kiosk-launch
X-GNOME-Autostart-enabled=true
Terminal=false
EOF
chmod 0644 /etc/xdg/autostart/multistarconsole-kiosk.desktop

# Install and enable systemd kiosk unit for Lite/headless Raspberry Pi OS images
if [[ -f /opt/multistarconsole/systemd/multistarconsole-kiosk.service ]]; then
  install -m 0644 /opt/multistarconsole/systemd/multistarconsole-kiosk.service /etc/systemd/system/multistarconsole-kiosk.service
  systemctl daemon-reload
  # Only auto-enable headless xinit service when no graphical display manager is enabled
  if ! systemctl is-enabled --quiet lightdm.service gdm3.service sddm.service 2>/dev/null; then
    systemctl enable multistarconsole-kiosk.service
    log "Enabled headless multistarconsole-kiosk.service for boot-to-touchscreen."
  else
    log "Graphical desktop detected — configured /etc/xdg/autostart/multistarconsole-kiosk.desktop."
  fi
fi

cat <<EOF

========================================================================
 MultiStarConsole Touchscreen Kiosk Ready!
========================================================================
 Display Profile : ${DISPLAY_LABEL}
 Resolution      : ${WIDTH}x${HEIGHT} (rotate ${ROTATE}°)
 Kiosk Route     : ${KIOSK_URL}
 Touch Input     : Plug-and-play USB Capacitive (hid-multitouch)

 Hardware Wiring (ELECROW 7" 1024x600 IPS HD):
   1. Connect HDMI (or Micro-HDMI on Pi 4/5) to the ELECROW HDMI port.
   2. Connect USB-A on the Pi to the ELECROW "Touch / Power" Micro-USB port
      for capacitive touch input (use a 5V/3A+ Pi supply for stable touch).
========================================================================
EOF

if [[ "${NEEDS_REBOOT}" -eq 1 ]]; then
  echo "[MultiStarConsole Touchscreen] Boot display settings were updated. Run 'sudo reboot' to apply 1024x600 timing."
fi
