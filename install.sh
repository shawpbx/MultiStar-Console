#!/usr/bin/env bash
# MultiStarConsole Native Linux Installer
# Supports clean installations of:
#   - Raspberry Pi OS 12 (Bookworm) & 13 (Trixie) on Raspberry Pi 4 / 5
#   - Debian 12 (Bookworm) & Debian 13 (Trixie) on amd64 / arm64 / armhf
#
# Installs & configures:
#   - MMDVMHost, YSFGateway, YSFParrot, DGIdGateway, P25Gateway, NXDNGateway (compiled from g4klx sources)
#   - Local loopback-only Mosquitto MQTT broker (127.0.0.1:1883)
#   - MultiStarConsole FastAPI backend + Vite web dashboard in /opt/multistarconsole
#   - Least-privilege system users (mmdvm, multistarconsole) + systemd services

set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Error: Please run this installer as root (e.g., sudo bash install.sh)." >&2
  exit 1
fi

if [[ ! -f /etc/os-release ]]; then
  echo "Error: /etc/os-release not found. Debian 12/13 or Raspberry Pi OS is required." >&2
  exit 1
fi

# shellcheck source=/dev/null
source /etc/os-release
OS_ID="${ID:-unknown}"
OS_LIKE="${ID_LIKE:-}"
OS_VERSION_ID="${VERSION_ID:-unknown}"

if [[ "${OS_ID}" != "debian" && "${OS_ID}" != "raspbian" && "${OS_LIKE}" != *"debian"* ]]; then
  echo "Error: Unsupported OS '${OS_ID}'. Expected Debian 12/13 or Raspberry Pi OS." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="/opt/multistarconsole"
CONFIG_DIR="/etc/mmdvmhost"
LOG_DIR="/var/log/mmdvm"
# Use /var/tmp (disk-backed) rather than /tmp (often tmpfs in RAM on Debian 13 / Pi OS)
BUILD_DIR="$(mktemp -d /var/tmp/multistarconsole-build.XXXXXX)"
TEMP_SWAP_FILE=""

cleanup() {
  if [[ -n "${TEMP_SWAP_FILE}" ]]; then
    swapoff "${TEMP_SWAP_FILE}" 2>/dev/null || true
    rm -f "${TEMP_SWAP_FILE}"
  fi
  rm -rf "${BUILD_DIR}"
}
trap cleanup EXIT

log() {
  printf '\n[MultiStarConsole] %s\n' "$1"
}

MEM_TOTAL_MB="$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo 2>/dev/null || echo 1024)"
SWAP_TOTAL_MB="$(awk '/^SwapTotal:/ {print int($2 / 1024)}' /proc/meminfo 2>/dev/null || echo 0)"
CPU_CORES="$(nproc 2>/dev/null || echo 1)"

# Reserve ~1 GiB RAM per parallel C++ compile job to avoid cc1plus OOM kills
if [[ -z "${BUILD_JOBS:-}" ]]; then
  MEM_JOBS=$(( MEM_TOTAL_MB / 1024 ))
  if [[ "${MEM_JOBS}" -lt 1 ]]; then
    MEM_JOBS=1
  fi
  if [[ "${MEM_JOBS}" -lt "${CPU_CORES}" ]]; then
    BUILD_JOBS="${MEM_JOBS}"
  else
    BUILD_JOBS="${CPU_CORES}"
  fi
fi

ensure_build_swap() {
  local total_vm_mb=$(( MEM_TOTAL_MB + SWAP_TOTAL_MB ))
  if [[ "${total_vm_mb}" -ge 2048 ]]; then
    return 0
  fi
  local avail_mb
  avail_mb="$(df -Pm /var/tmp | awk 'NR==2 {print $4}')"
  if [[ -z "${avail_mb}" || "${avail_mb}" -lt 1536 ]]; then
    log "Low memory (${MEM_TOTAL_MB} MiB RAM, ${SWAP_TOTAL_MB} MiB swap) and <1.5 GiB free in /var/tmp — building with -j${BUILD_JOBS}."
    return 0
  fi
  local candidate="${BUILD_DIR}/multistarconsole-build.swap"
  log "Low memory detected (${MEM_TOTAL_MB} MiB RAM, ${SWAP_TOTAL_MB} MiB swap) — enabling temporary 1 GiB build swap..."
  if fallocate -l 1G "${candidate}" 2>/dev/null || dd if=/dev/zero of="${candidate}" bs=1M count=1024 status=none; then
    chmod 0600 "${candidate}"
    if mkswap "${candidate}" >/dev/null 2>&1 && swapon "${candidate}" 2>/dev/null; then
      TEMP_SWAP_FILE="${candidate}"
      log "Temporary 1 GiB build swap active (will be removed automatically when install finishes)."
    else
      rm -f "${candidate}"
      log "Could not activate temporary swap (normal in containers/VMs) — proceeding safely with -j${BUILD_JOBS}."
    fi
  fi
}

log "Detected ${PRETTY_NAME:-${OS_ID} ${OS_VERSION_ID}} ($(dpkg --print-architecture), ${MEM_TOTAL_MB} MiB RAM, ${CPU_CORES} cores, build jobs: ${BUILD_JOBS})"

# ---------------------------------------------------------------------------
# 1. System Build & Runtime Dependencies
# ---------------------------------------------------------------------------
log "Installing build tools, Mosquitto MQTT broker, Python venv, and serial libraries..."
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  build-essential \
  ca-certificates \
  curl \
  dnsmasq-base \
  git \
  gnupg \
  i2c-tools \
  iptables \
  iw \
  libi2c-dev \
  libmosquitto-dev \
  libmosquitto1 \
  libsamplerate0 \
  libsamplerate0-dev \
  mosquitto \
  network-manager \
  nginx \
  nlohmann-json3-dev \
  openssl \
  pkg-config \
  python3 \
  python3-pip \
  python3-venv \
  rsync \
  sudo \
  usbutils

# ---------------------------------------------------------------------------
# 2. Ensure Node.js >= 20 (required to compile the Vite frontend on Debian 12/13)
# ---------------------------------------------------------------------------
ensure_nodejs() {
  local need_node=1
  if command -v node >/dev/null 2>&1; then
    local major
    major="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
    if [[ -n "${major}" && "${major}" -ge 20 ]]; then
      log "Found Node.js $(node -v) — skipping Node.js installation."
      need_node=0
    fi
  fi

  if [[ "${need_node}" -eq 1 ]]; then
    local arch
    arch="$(dpkg --print-architecture)"
    if [[ "${arch}" == "amd64" || "${arch}" == "arm64" ]]; then
      log "Installing Node.js 22 LTS from NodeSource (${arch})..."
      install -d -m 0755 /etc/apt/keyrings
      curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
        | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
      echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
        > /etc/apt/sources.list.d/nodesource.list
      apt-get update
      apt-get install -y --no-install-recommends nodejs
    elif [[ "${arch}" == "armhf" ]]; then
      log "Installing Node.js 22 LTS binary archive for armhf..."
      local node_ver="v22.14.0"
      local tarball="node-${node_ver}-linux-armv7l.tar.xz"
      curl -fsSL "https://nodejs.org/dist/${node_ver}/${tarball}" -o "${BUILD_DIR}/${tarball}"
      tar -xJf "${BUILD_DIR}/${tarball}" -C /usr/local --strip-components=1
    else
      echo "Error: Unsupported architecture '${arch}' for automatic Node.js 22 installation." >&2
      exit 1
    fi
    log "Installed Node.js $(node -v) and npm $(npm -v)."
  fi
}

ensure_nodejs

# ---------------------------------------------------------------------------
# 3. Least-Privilege System Users & Serial/GPIO Permissions
# ---------------------------------------------------------------------------
log "Configuring system users (mmdvm & multistarconsole)..."
if ! getent group mmdvm >/dev/null; then
  groupadd --system mmdvm
fi

if ! id -u mmdvm >/dev/null 2>&1; then
  useradd --system --gid mmdvm --no-create-home --shell /usr/sbin/nologin mmdvm
fi
usermod -aG dialout,tty mmdvm
if getent group gpio >/dev/null; then
  usermod -aG gpio mmdvm
fi
if getent group i2c >/dev/null; then
  usermod -aG i2c mmdvm
fi

if ! id -u multistarconsole >/dev/null 2>&1; then
  useradd --system --gid mmdvm --no-create-home --shell /usr/sbin/nologin multistarconsole
fi
usermod -aG mmdvm,dialout,tty multistarconsole
if getent group gpio >/dev/null; then
  usermod -aG gpio multistarconsole
fi
if getent group i2c >/dev/null; then
  usermod -aG i2c multistarconsole
fi

# Ensure serial modems (/dev/ttyAMA*, /dev/ttyACM*, /dev/ttyUSB*) and I2C OLED (/dev/i2c-*)
# always have consistent group permissions for least-privilege systemd services.
cat > /etc/udev/rules.d/99-multistarconsole-hardware.rules <<'EOF'
KERNEL=="ttyAMA[0-9]*|ttyACM[0-9]*|ttyUSB[0-9]*|ttyS[0-9]*", GROUP="dialout", MODE="0660", ENV{ID_MM_DEVICE_IGNORE}="1"
KERNEL=="i2c-[0-9]*", GROUP="i2c", MODE="0660"
EOF
chmod 0644 /etc/udev/rules.d/99-multistarconsole-hardware.rules
udevadm control --reload-rules 2>/dev/null || true
udevadm trigger --subsystem-match=tty --subsystem-match=i2c-dev 2>/dev/null || true

# ---------------------------------------------------------------------------
# 3b. Configure Raspberry Pi 4/5 GPIO UART (/dev/ttyAMA0 & /dev/serial0)
# ---------------------------------------------------------------------------
NEEDS_REBOOT=0

configure_raspberry_pi_gpio_uart() {
  if [[ "${SKIP_GPIO_UART:-0}" == "1" ]]; then
    log "SKIP_GPIO_UART=1 set — skipping Raspberry Pi GPIO UART configuration."
    return 0
  fi
  if [[ ! -r /proc/device-tree/model ]]; then
    return 0
  fi
  local pi_model
  pi_model="$(tr -d '\0' </proc/device-tree/model)"
  if [[ "${pi_model}" != *"Raspberry Pi"* ]]; then
    return 0
  fi

  local boot_dir=""
  if [[ -f /boot/firmware/config.txt ]]; then
    boot_dir="/boot/firmware"
  elif [[ -f /boot/config.txt ]]; then
    boot_dir="/boot"
  else
    log "Detected ${pi_model}, but boot config.txt was not found — skipping GPIO UART setup."
    return 0
  fi

  local cfg="${boot_dir}/config.txt"
  local cmdline="${boot_dir}/cmdline.txt"
  log "Detected ${pi_model} — configuring GPIO pins 14/15 UART (/dev/ttyAMA0) for MMDVM hats..."

  # Free GPIO UART from Linux serial login console
  systemctl disable --now serial-getty@ttyAMA0.service serial-getty@serial0.service serial-getty@ttyS0.service 2>/dev/null || true
  systemctl mask serial-getty@ttyAMA0.service serial-getty@serial0.service serial-getty@ttyS0.service 2>/dev/null || true

  if [[ -f "${cmdline}" ]] && grep -Eq '(^|[[:space:]])(console|kgdboc)=(serial0|ttyAMA0|ttyS0),[0-9]+' "${cmdline}"; then
    [[ -f "${cmdline}.multistarconsole.bak" ]] || cp -a "${cmdline}" "${cmdline}.multistarconsole.bak"
    sed -i -E 's/(^|[[:space:]])(console|kgdboc)=(serial0|ttyAMA0|ttyS0),[0-9]+//g; s/[[:space:]]+/ /g; s/^ //; s/ $//' "${cmdline}"
    NEEDS_REBOOT=1
  fi

  [[ -f "${cfg}.multistarconsole.bak" ]] || cp -a "${cfg}" "${cfg}.multistarconsole.bak"

  # Build a clean [all]-scoped hardware block.
  # Stock Raspberry Pi OS 12/13 config.txt ends with [cm4]/[cm5] sections; without [all],
  # appended UART/I2C directives are silently ignored on Raspberry Pi 4 and Pi 5!
  local desired_block=""
  local is_pi5="0"
  if [[ "${pi_model}" == *"Raspberry Pi 5"* ]]; then
    is_pi5="1"
    # On Raspberry Pi 5 (RP1), dtoverlay=uart0-pi5 alone cleanly routes GPIO 14/15 to /dev/ttyAMA0.
    # Avoid pairing dtparam=uart0=on with dtoverlay=uart0-pi5 or leaving dtparam=uart0_console active.
    desired_block=$'# --- MultiStarConsole Hardware Config ---\n[all]\ndtoverlay=uart0-pi5\ndtparam=i2c_arm=on\n# --- End MultiStarConsole Hardware Config ---'
  else
    # Raspberry Pi 4 and earlier: route hardware PL011 (/dev/ttyAMA0) to GPIO 14/15
    # and prevent hciuart/Bluetooth from seizing /dev/ttyAMA0.
    systemctl disable --now hciuart.service 2>/dev/null || true
    systemctl mask hciuart.service 2>/dev/null || true
    desired_block=$'# --- MultiStarConsole Hardware Config ---\n[all]\nenable_uart=1\ndtoverlay=disable-bt\ndtparam=i2c_arm=on\n# --- End MultiStarConsole Hardware Config ---'
  fi

  local before_hash after_hash
  before_hash="$(sha256sum "${cfg}" | awk '{print $1}')"

  # Clean up previous managed blocks and comment out conflicting UART/Bluetooth directives
  python3 - "${cfg}" "${desired_block}" "${is_pi5}" <<'PYEOF'
import re, sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
block = sys.argv[2]
is_pi5 = sys.argv[3] == "1"
text = cfg_path.read_text(encoding="utf-8", errors="replace")

# Remove previous managed block if present
for marker in ("MultiStarConsole", "DockStar"):
    text = re.sub(
        rf"\n?# --- {marker} Hardware Config ---.*?# --- End {marker} Hardware Config ---\n?",
        "\n",
        text,
        flags=re.DOTALL,
    )
# Remove legacy un-sectioned lines that lacked an [all] section header
legacy_patterns = [
    r"\n?# DockStar: enable Raspberry Pi 5 GPIO 14/15 UART0 \(/dev/ttyAMA0\) for MMDVM GPIO hats\ndtparam=uart0=on\n?",
    r"\n?# DockStar: enable Raspberry Pi GPIO 14/15 UART \(/dev/ttyAMA0\) for MMDVM GPIO hats\nenable_uart=1\n(?:dtoverlay=miniuart-bt\n)?",
    r"\n?# DockStar: enable Raspberry Pi I2C \(/dev/i2c-1\) for OLED displays\ndtparam=i2c_arm=on\n?",
]
for pat in legacy_patterns:
    text = re.sub(pat, "\n", text)

# Comment out conflicting UART / Bluetooth directives elsewhere in config.txt
if is_pi5:
    conflict_re = re.compile(
        r"^(\s*)(dtparam=uart0_console\b.*|dtparam=uart0=(?:on|off)\b.*|enable_uart=0\b.*)$",
        re.MULTILINE,
    )
else:
    conflict_re = re.compile(
        r"^(\s*)(dtoverlay=(?:pi3-)?miniuart-bt\b.*|enable_uart=0\b.*|dtparam=uart0=off\b.*)$",
        re.MULTILINE,
    )
text = conflict_re.sub(r"\1# \2 # disabled by MultiStarConsole", text)

text = text.rstrip() + "\n\n" + block + "\n"
cfg_path.write_text(text, encoding="utf-8")
PYEOF

  after_hash="$(sha256sum "${cfg}" | awk '{print $1}')"
  if [[ "${before_hash}" != "${after_hash}" ]]; then
    NEEDS_REBOOT=1
  fi

  install -d -m 0755 /etc/modules-load.d
  rm -f /etc/modules-load.d/dockstar-i2c.conf
  printf 'i2c-dev\n' > /etc/modules-load.d/multistarconsole-i2c.conf
  modprobe i2c-dev 2>/dev/null || true
}

configure_raspberry_pi_gpio_uart

# ---------------------------------------------------------------------------
# 4. Configure Local Loopback Mosquitto MQTT Broker (127.0.0.1:1883)
# ---------------------------------------------------------------------------
log "Configuring loopback-only Mosquitto MQTT broker..."
install -d -m 0755 /etc/mosquitto/conf.d
rm -f /etc/mosquitto/conf.d/dockstar.conf
install -m 0644 "${SCRIPT_DIR}/systemd/multistarconsole-mosquitto.conf" /etc/mosquitto/conf.d/multistarconsole.conf
systemctl enable mosquitto
systemctl restart mosquitto

# ---------------------------------------------------------------------------
# 5. Compile Native g4klx MMDVMHost & Digital Voice Gateways
# ---------------------------------------------------------------------------
install_compiled_binary() {
  local src_dir="$1"
  local target_name="$2"
  shift 2
  for candidate in "$@"; do
    if [[ -x "${src_dir}/${candidate}" ]]; then
      install -m 0755 "${src_dir}/${candidate}" "/usr/local/bin/${target_name}"
      return 0
    fi
  done
  echo "Error: Built binary for ${target_name} not found in ${src_dir}." >&2
  exit 1
}

build_make_target() {
  local dir="$1"
  pushd "${dir}" >/dev/null
  # Pre-generate GitVersion.h before parallel build to avoid race conditions
  if [[ -f Makefile ]] && grep -q '^GitVersion\.h:' Makefile; then
    make GitVersion.h
  fi
  make -j"${BUILD_JOBS}"
  popd >/dev/null
}

ensure_build_swap

log "Building MMDVMHost (jobs: ${BUILD_JOBS})..."
git clone --depth 1 https://github.com/g4klx/MMDVMHost.git "${BUILD_DIR}/MMDVMHost"
build_make_target "${BUILD_DIR}/MMDVMHost"
install_compiled_binary "${BUILD_DIR}/MMDVMHost" "MMDVMHost" "MMDVMHost" "MMDVM-Host"

log "Building DMRGateway (jobs: ${BUILD_JOBS})..."
git clone --depth 1 https://github.com/g4klx/DMRGateway.git "${BUILD_DIR}/DMRGateway"
build_make_target "${BUILD_DIR}/DMRGateway"
install_compiled_binary "${BUILD_DIR}/DMRGateway" "DMRGateway" "DMRGateway" "DMR-Gateway"

log "Building YSFGateway, YSFParrot, and DGIdGateway..."
git clone --depth 1 https://github.com/g4klx/YSFClients.git "${BUILD_DIR}/YSFClients"
build_make_target "${BUILD_DIR}/YSFClients/YSFGateway"
install_compiled_binary "${BUILD_DIR}/YSFClients/YSFGateway" "YSFGateway" "YSFGateway" "YSF-Gateway"
build_make_target "${BUILD_DIR}/YSFClients/YSFParrot"
install_compiled_binary "${BUILD_DIR}/YSFClients/YSFParrot" "YSFParrot" "YSFParrot" "YSF-Parrot"
build_make_target "${BUILD_DIR}/YSFClients/DGIdGateway"
install_compiled_binary "${BUILD_DIR}/YSFClients/DGIdGateway" "DGIdGateway" "DGIdGateway" "DGId-Gateway"

log "Building P25Gateway..."
git clone --depth 1 https://github.com/g4klx/P25Clients.git "${BUILD_DIR}/P25Clients"
build_make_target "${BUILD_DIR}/P25Clients/P25Gateway"
install_compiled_binary "${BUILD_DIR}/P25Clients/P25Gateway" "P25Gateway" "P25Gateway" "P25-Gateway"

log "Building NXDNGateway..."
git clone --depth 1 https://github.com/g4klx/NXDNClients.git "${BUILD_DIR}/NXDNClients"
build_make_target "${BUILD_DIR}/NXDNClients/NXDNGateway"
install_compiled_binary "${BUILD_DIR}/NXDNClients/NXDNGateway" "NXDNGateway" "NXDNGateway" "NXDN-Gateway"

log "Building YSF2DMR, YSF2P25, and YSF2NXDN cross-mode bridges (MMDVM_CM)..."
if git clone --depth 1 https://github.com/juribeparada/MMDVM_CM.git "${BUILD_DIR}/MMDVM_CM"; then
  for cm_bin in YSF2DMR YSF2P25 YSF2NXDN; do
    if [[ -d "${BUILD_DIR}/MMDVM_CM/${cm_bin}" ]]; then
      build_make_target "${BUILD_DIR}/MMDVM_CM/${cm_bin}" || log "Warning: ${cm_bin} build skipped."
      if [[ -x "${BUILD_DIR}/MMDVM_CM/${cm_bin}/${cm_bin}" ]]; then
        install -m 0755 "${BUILD_DIR}/MMDVM_CM/${cm_bin}/${cm_bin}" "/usr/local/bin/${cm_bin}"
      fi
    fi
  done
else
  log "Warning: MMDVM_CM clone skipped; you can compile YSF2DMR/YSF2P25/YSF2NXDN later."
fi

# ---------------------------------------------------------------------------
# 6. Seed Clean Default Configuration & Lookup Files
# ---------------------------------------------------------------------------
log "Installing clean default configs into ${CONFIG_DIR} and log dir ${LOG_DIR}..."
install -d -m 2770 -o mmdvm -g mmdvm "${CONFIG_DIR}"
install -d -m 2770 -o mmdvm -g mmdvm "${CONFIG_DIR}/dgid"
install -d -m 0775 -o mmdvm -g mmdvm "${LOG_DIR}"
install -d -m 0755 /usr/local/share/p25gateway/Audio /usr/local/share/nxdngateway/Audio /usr/local/share/dmrgateway/Audio

for cfg in MMDVM.ini DMRGateway.ini YSFGateway.ini DGIdGateway.ini P25Gateway.ini NXDNGateway.ini CrossMode.ini; do
  if [[ ! -f "${CONFIG_DIR}/${cfg}" ]]; then
    install -m 0660 -o mmdvm -g mmdvm "${SCRIPT_DIR}/config/${cfg}" "${CONFIG_DIR}/${cfg}"
  fi
done
if [[ -d "${BUILD_DIR}/DMRGateway/Audio" ]]; then
  cp -rn "${BUILD_DIR}/DMRGateway/Audio/." /usr/local/share/dmrgateway/Audio/
fi

# Copy upstream host lists and audio assets when present (never overwriting user edits)
if [[ -f "${BUILD_DIR}/YSFClients/YSFGateway/YSFHosts.txt" && ! -f "${CONFIG_DIR}/YSFHosts.txt" ]]; then
  install -m 0664 -o mmdvm -g mmdvm "${BUILD_DIR}/YSFClients/YSFGateway/YSFHosts.txt" "${CONFIG_DIR}/YSFHosts.txt"
fi
if [[ -f "${BUILD_DIR}/YSFClients/YSFGateway/FCSRooms.txt" && ! -f "${CONFIG_DIR}/FCSRooms.txt" ]]; then
  install -m 0664 -o mmdvm -g mmdvm "${BUILD_DIR}/YSFClients/YSFGateway/FCSRooms.txt" "${CONFIG_DIR}/FCSRooms.txt"
fi
if [[ -f "${BUILD_DIR}/P25Clients/P25Gateway/P25Hosts.txt" && ! -f "${CONFIG_DIR}/P25Hosts.txt" ]]; then
  install -m 0664 -o mmdvm -g mmdvm "${BUILD_DIR}/P25Clients/P25Gateway/P25Hosts.txt" "${CONFIG_DIR}/P25Hosts.txt"
fi
if [[ -d "${BUILD_DIR}/P25Clients/P25Gateway/Audio" ]]; then
  cp -rn "${BUILD_DIR}/P25Clients/P25Gateway/Audio/." /usr/local/share/p25gateway/Audio/
fi
if [[ -f "${BUILD_DIR}/NXDNClients/NXDNGateway/NXDNHosts.txt" && ! -f "${CONFIG_DIR}/NXDNHosts.txt" ]]; then
  install -m 0664 -o mmdvm -g mmdvm "${BUILD_DIR}/NXDNClients/NXDNGateway/NXDNHosts.txt" "${CONFIG_DIR}/NXDNHosts.txt"
fi
if [[ -d "${BUILD_DIR}/NXDNClients/NXDNGateway/Audio" ]]; then
  cp -rn "${BUILD_DIR}/NXDNClients/NXDNGateway/Audio/." /usr/local/share/nxdngateway/Audio/
fi

for lookup in DMRIds.dat NXDN.csv YSFHosts.json YSFHosts.txt FCSRooms.txt P25Hosts.txt P25HostsLocal.txt NXDNHosts.txt NXDNHostsLocal.txt; do
  if [[ ! -f "${CONFIG_DIR}/${lookup}" ]]; then
    touch "${CONFIG_DIR}/${lookup}"
    chown mmdvm:mmdvm "${CONFIG_DIR}/${lookup}"
    chmod 0664 "${CONFIG_DIR}/${lookup}"
  fi
done

log "Downloading initial YSF, P25, and NXDN reflector host lists into ${CONFIG_DIR}..."
python3 "${SCRIPT_DIR}/backend/hostfiles.py" "${CONFIG_DIR}" || log "Warning: Initial host file download skipped (offline?); you can update them from the web UI."
chown -R mmdvm:mmdvm "${CONFIG_DIR}"
chmod 0664 "${CONFIG_DIR}"/*.txt "${CONFIG_DIR}"/*.json "${CONFIG_DIR}"/*.csv "${CONFIG_DIR}"/*.dat 2>/dev/null || true

# ---------------------------------------------------------------------------
# 7. Install MultiStarConsole Application, Python venv, and Built Frontend
# ---------------------------------------------------------------------------
log "Installing MultiStarConsole dashboard to ${INSTALL_DIR}..."
install -d -m 0755 "${INSTALL_DIR}"
if [[ "${SCRIPT_DIR}" != "${INSTALL_DIR}" ]]; then
  rsync -a --delete \
    --exclude '.git' \
    --exclude 'node_modules' \
    --exclude 'dist' \
    --exclude 'venv' \
    --exclude 'logs' \
    "${SCRIPT_DIR}/" "${INSTALL_DIR}/"
fi

if [[ -d "${SCRIPT_DIR}/.git" ]]; then
  git -C "${SCRIPT_DIR}" rev-parse --short HEAD > "${INSTALL_DIR}/.git-commit" 2>/dev/null || true
fi

log "Creating Python virtual environment in ${INSTALL_DIR}/venv..."
python3 -m venv "${INSTALL_DIR}/venv"
"${INSTALL_DIR}/venv/bin/pip" install --upgrade pip
"${INSTALL_DIR}/venv/bin/pip" install --no-cache-dir -r "${INSTALL_DIR}/backend/requirements.txt"

log "Building MultiStarConsole web interface..."
pushd "${INSTALL_DIR}" >/dev/null
npm install --no-audit --no-fund --legacy-peer-deps
if [[ "${MEM_TOTAL_MB}" -lt 2048 ]]; then
  NODE_OPTIONS="--max-old-space-size=768" npm run build
else
  npm run build
fi
popd >/dev/null

chown -R multistarconsole:mmdvm "${INSTALL_DIR}"

if [[ -f "${INSTALL_DIR}/scripts/update-from-github.sh" ]]; then
  install -m 0755 -o root -g root "${INSTALL_DIR}/scripts/update-from-github.sh" /usr/local/sbin/multistarconsole-update
fi

# ---------------------------------------------------------------------------
# 8. Install systemd Units & Scoped sudoers Policy
# ---------------------------------------------------------------------------
log "Installing systemd units and scoped sudoers policy..."
# Stop and disable legacy dockstar-web.service if migrating an existing installation
if systemctl list-unit-files dockstar-web.service >/dev/null 2>&1; then
  systemctl disable --now dockstar-web.service 2>/dev/null || true
  rm -f /etc/systemd/system/dockstar-web.service
  rm -rf /etc/systemd/system/dockstar-web.service.d
fi

for unit in multistarconsole-web.service multistarconsole-oled.service multistarconsole-hotspot-fallback.service multistarconsole-kiosk.service mmdvmhost.service dmrgateway.service ysfgateway.service ysfparrot.service dgidgateway.service p25gateway.service nxdngateway.service multistar-ysf2dmr@.service multistar-ysf2p25@.service multistar-ysf2nxdn@.service; do
  install -m 0644 "${INSTALL_DIR}/systemd/${unit}" "/etc/systemd/system/${unit}"
done
if [[ -f "${INSTALL_DIR}/scripts/multistarconsole-net.py" ]]; then
  install -m 0755 -o root -g root "${INSTALL_DIR}/scripts/multistarconsole-net.py" /usr/local/sbin/multistarconsole-net
fi
if [[ -f "${INSTALL_DIR}/scripts/hotspot-fallback.sh" ]]; then
  install -m 0755 -o root -g root "${INSTALL_DIR}/scripts/hotspot-fallback.sh" /usr/local/sbin/multistarconsole-hotspot-fallback
fi
if [[ -f "${INSTALL_DIR}/scripts/multistarconsole-passwd.sh" ]]; then
  install -m 0755 -o root -g root "${INSTALL_DIR}/scripts/multistarconsole-passwd.sh" /usr/local/sbin/multistarconsole-passwd
fi
if [[ -f "${INSTALL_DIR}/scripts/setup-touchscreen.sh" ]]; then
  install -m 0755 -o root -g root "${INSTALL_DIR}/scripts/setup-touchscreen.sh" /usr/local/sbin/multistarconsole-touchscreen
fi

# Grant dialout/tty/gpio/i2c supplementary groups to mmdvmhost.service & multistarconsole-web.service
MMDVM_EXTRA_GROUPS="dialout tty"
if getent group gpio >/dev/null; then
  MMDVM_EXTRA_GROUPS="${MMDVM_EXTRA_GROUPS} gpio"
fi
if getent group i2c >/dev/null; then
  MMDVM_EXTRA_GROUPS="${MMDVM_EXTRA_GROUPS} i2c"
fi
install -d -m 0755 /etc/systemd/system/mmdvmhost.service.d
cat > /etc/systemd/system/mmdvmhost.service.d/gpio.conf <<EOF
[Service]
SupplementaryGroups=${MMDVM_EXTRA_GROUPS}
EOF
chmod 0644 /etc/systemd/system/mmdvmhost.service.d/gpio.conf

if getent group i2c >/dev/null; then
  install -d -m 0755 /etc/systemd/system/multistarconsole-web.service.d
  cat > /etc/systemd/system/multistarconsole-web.service.d/i2c.conf <<'EOF'
[Service]
SupplementaryGroups=dialout tty i2c
EOF
  chmod 0644 /etc/systemd/system/multistarconsole-web.service.d/i2c.conf
fi

SUDOERS_TMP="${BUILD_DIR}/multistarconsole.sudoers"
cat > "${SUDOERS_TMP}" <<'EOF'
# Allow multistarconsole web service to start/stop/restart ONLY MultiStarConsole radio services
# and invoke the root-owned GitHub self-updater with no arguments.
Defaults:multistarconsole !requiretty
Cmnd_Alias MULTISTARCONSOLE_SYSTEMCTL = \
  /usr/bin/systemctl start mmdvmhost.service, \
  /usr/bin/systemctl stop mmdvmhost.service, \
  /usr/bin/systemctl restart mmdvmhost.service, \
  /usr/bin/systemctl start asterisk.service, \
  /usr/bin/systemctl stop asterisk.service, \
  /usr/bin/systemctl restart asterisk.service, \
  /usr/bin/systemctl start multistarconsole-oled.service, \
  /usr/bin/systemctl stop multistarconsole-oled.service, \
  /usr/bin/systemctl restart multistarconsole-oled.service, \
  /usr/bin/systemctl start dmrgateway.service, \
  /usr/bin/systemctl stop dmrgateway.service, \
  /usr/bin/systemctl restart dmrgateway.service, \
  /usr/bin/systemctl start ysfgateway.service, \
  /usr/bin/systemctl stop ysfgateway.service, \
  /usr/bin/systemctl restart ysfgateway.service, \
  /usr/bin/systemctl start ysfparrot.service, \
  /usr/bin/systemctl stop ysfparrot.service, \
  /usr/bin/systemctl restart ysfparrot.service, \
  /usr/bin/systemctl start dgidgateway.service, \
  /usr/bin/systemctl stop dgidgateway.service, \
  /usr/bin/systemctl restart dgidgateway.service, \
  /usr/bin/systemctl start p25gateway.service, \
  /usr/bin/systemctl stop p25gateway.service, \
  /usr/bin/systemctl restart p25gateway.service, \
  /usr/bin/systemctl start nxdngateway.service, \
  /usr/bin/systemctl stop nxdngateway.service, \
  /usr/bin/systemctl restart nxdngateway.service, \
  /usr/bin/systemctl start ysf2dmr.service, \
  /usr/bin/systemctl stop ysf2dmr.service, \
  /usr/bin/systemctl restart ysf2dmr.service, \
  /usr/bin/systemctl start dmr2ysf.service, \
  /usr/bin/systemctl stop dmr2ysf.service, \
  /usr/bin/systemctl restart dmr2ysf.service, \
  /usr/bin/systemctl start ysf2p25.service, \
  /usr/bin/systemctl stop ysf2p25.service, \
  /usr/bin/systemctl restart ysf2p25.service, \
  /usr/bin/systemctl start ysf2nxdn.service, \
  /usr/bin/systemctl stop ysf2nxdn.service, \
  /usr/bin/systemctl restart ysf2nxdn.service, \
  /usr/bin/systemctl start dmr2nxdn.service, \
  /usr/bin/systemctl stop dmr2nxdn.service, \
  /usr/bin/systemctl restart dmr2nxdn.service, \
  /bin/systemctl start mmdvmhost.service, \
  /bin/systemctl stop mmdvmhost.service, \
  /bin/systemctl restart mmdvmhost.service, \
  /bin/systemctl start asterisk.service, \
  /bin/systemctl stop asterisk.service, \
  /bin/systemctl restart asterisk.service, \
  /bin/systemctl start multistarconsole-oled.service, \
  /bin/systemctl stop multistarconsole-oled.service, \
  /bin/systemctl restart multistarconsole-oled.service, \
  /bin/systemctl start dmrgateway.service, \
  /bin/systemctl stop dmrgateway.service, \
  /bin/systemctl restart dmrgateway.service, \
  /bin/systemctl start ysfgateway.service, \
  /bin/systemctl stop ysfgateway.service, \
  /bin/systemctl restart ysfgateway.service, \
  /bin/systemctl start ysfparrot.service, \
  /bin/systemctl stop ysfparrot.service, \
  /bin/systemctl restart ysfparrot.service, \
  /bin/systemctl start dgidgateway.service, \
  /bin/systemctl stop dgidgateway.service, \
  /bin/systemctl restart dgidgateway.service, \
  /bin/systemctl start p25gateway.service, \
  /bin/systemctl stop p25gateway.service, \
  /bin/systemctl restart p25gateway.service, \
  /bin/systemctl start nxdngateway.service, \
  /bin/systemctl stop nxdngateway.service, \
  /bin/systemctl restart nxdngateway.service, \
  /bin/systemctl start ysf2dmr.service, \
  /bin/systemctl stop ysf2dmr.service, \
  /bin/systemctl restart ysf2dmr.service, \
  /bin/systemctl start dmr2ysf.service, \
  /bin/systemctl stop dmr2ysf.service, \
  /bin/systemctl restart dmr2ysf.service, \
  /bin/systemctl start ysf2p25.service, \
  /bin/systemctl stop ysf2p25.service, \
  /bin/systemctl restart ysf2p25.service, \
  /bin/systemctl start ysf2nxdn.service, \
  /bin/systemctl stop ysf2nxdn.service, \
  /bin/systemctl restart ysf2nxdn.service, \
  /bin/systemctl start dmr2nxdn.service, \
  /bin/systemctl stop dmr2nxdn.service, \
  /bin/systemctl restart dmr2nxdn.service, \
  /usr/bin/systemctl start multistar-ysf2dmr@[0-9][0-9].service, \
  /usr/bin/systemctl stop multistar-ysf2dmr@[0-9][0-9].service, \
  /usr/bin/systemctl restart multistar-ysf2dmr@[0-9][0-9].service, \
  /usr/bin/systemctl enable multistar-ysf2dmr@[0-9][0-9].service, \
  /usr/bin/systemctl disable multistar-ysf2dmr@[0-9][0-9].service, \
  /usr/bin/systemctl start multistar-ysf2p25@[0-9][0-9].service, \
  /usr/bin/systemctl stop multistar-ysf2p25@[0-9][0-9].service, \
  /usr/bin/systemctl restart multistar-ysf2p25@[0-9][0-9].service, \
  /usr/bin/systemctl enable multistar-ysf2p25@[0-9][0-9].service, \
  /usr/bin/systemctl disable multistar-ysf2p25@[0-9][0-9].service, \
  /usr/bin/systemctl start multistar-ysf2nxdn@[0-9][0-9].service, \
  /usr/bin/systemctl stop multistar-ysf2nxdn@[0-9][0-9].service, \
  /usr/bin/systemctl restart multistar-ysf2nxdn@[0-9][0-9].service, \
  /usr/bin/systemctl enable multistar-ysf2nxdn@[0-9][0-9].service, \
  /usr/bin/systemctl disable multistar-ysf2nxdn@[0-9][0-9].service, \
  /bin/systemctl start multistar-ysf2dmr@[0-9][0-9].service, \
  /bin/systemctl stop multistar-ysf2dmr@[0-9][0-9].service, \
  /bin/systemctl restart multistar-ysf2dmr@[0-9][0-9].service, \
  /bin/systemctl enable multistar-ysf2dmr@[0-9][0-9].service, \
  /bin/systemctl disable multistar-ysf2dmr@[0-9][0-9].service, \
  /bin/systemctl start multistar-ysf2p25@[0-9][0-9].service, \
  /bin/systemctl stop multistar-ysf2p25@[0-9][0-9].service, \
  /bin/systemctl restart multistar-ysf2p25@[0-9][0-9].service, \
  /bin/systemctl enable multistar-ysf2p25@[0-9][0-9].service, \
  /bin/systemctl disable multistar-ysf2p25@[0-9][0-9].service, \
  /bin/systemctl start multistar-ysf2nxdn@[0-9][0-9].service, \
  /bin/systemctl stop multistar-ysf2nxdn@[0-9][0-9].service, \
  /bin/systemctl restart multistar-ysf2nxdn@[0-9][0-9].service, \
  /bin/systemctl enable multistar-ysf2nxdn@[0-9][0-9].service, \
  /bin/systemctl disable multistar-ysf2nxdn@[0-9][0-9].service, \
  /usr/bin/systemctl enable dgidgateway.service, \
  /usr/bin/systemctl disable dgidgateway.service, \
  /usr/bin/systemctl enable ysfgateway.service, \
  /usr/bin/systemctl disable ysfgateway.service, \
  /bin/systemctl enable dgidgateway.service, \
  /bin/systemctl disable dgidgateway.service, \
  /bin/systemctl enable ysfgateway.service, \
  /bin/systemctl disable ysfgateway.service, \
  /usr/bin/systemctl reboot, \
  /usr/bin/systemctl poweroff, \
  /bin/systemctl reboot, \
  /bin/systemctl poweroff, \
  /usr/local/sbin/multistarconsole-net "", \
  /usr/local/sbin/multistarconsole-update ""

multistarconsole ALL=(root) NOPASSWD: MULTISTARCONSOLE_SYSTEMCTL
EOF

visudo -cf "${SUDOERS_TMP}"
install -m 0440 -o root -g root "${SUDOERS_TMP}" /etc/sudoers.d/multistarconsole
rm -f /etc/sudoers.d/dockstar

# ---------------------------------------------------------------------------
# 9. Enable & Start Services
# ---------------------------------------------------------------------------
log "Configuring HTTPS (Nginx on ports 80/443 -> FastAPI Unix socket) and starting systemd services..."
if [[ -f "${INSTALL_DIR}/scripts/setup-https.sh" ]]; then
  bash "${INSTALL_DIR}/scripts/setup-https.sh" "${INSTALL_DIR}"
fi
systemctl daemon-reload
systemctl enable --now multistarconsole-web.service
systemctl reload-or-restart nginx.service 2>/dev/null || true
systemctl enable --now multistarconsole-oled.service || true
systemctl enable multistarconsole-hotspot-fallback.service 2>/dev/null || true
# Disable DGIdGateway, P25Gateway, and NXDNGateway by default on boot;
# MMDVMHost monitors both DMR (via DMRGateway) and YSF (via YSFGateway + YSFParrot).
systemctl disable --now dgidgateway.service p25gateway.service nxdngateway.service 2>/dev/null || true
systemctl enable --now dmrgateway.service ysfgateway.service ysfparrot.service || true
systemctl enable --now mmdvmhost.service || true

# Only auto-enable per-DG-ID bridge instances if DGIdGateway is explicitly enabled
if systemctl is-enabled --quiet dgidgateway.service 2>/dev/null && [[ -d "${CONFIG_DIR}/dgid" ]]; then
  for ini_path in "${CONFIG_DIR}"/dgid/ysf2*-dgid[0-9][0-9].ini; do
    [[ -f "${ini_path}" ]] || continue
    ini_base="$(basename "${ini_path}")"
    if [[ "${ini_base}" =~ ^(ysf2dmr|ysf2p25|ysf2nxdn)-dgid([0-9]{2})\.ini$ ]]; then
      systemctl enable --now "multistar-${BASH_REMATCH[1]}@${BASH_REMATCH[2]}.service" 2>/dev/null || true
    fi
  done
fi

HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
HOST_IP="${HOST_IP:-127.0.0.1}"

cat <<EOF

========================================================================
 MultiStarConsole installation complete!
========================================================================
 Dashboard URL : https://${HOST_IP}  (HTTP automatically redirects to HTTPS)
 Config Dir    : ${CONFIG_DIR}
 Log Dir       : ${LOG_DIR}

 Next steps:
   1. Open https://${HOST_IP} (create your admin login on first visit) -> Setup -> Configuration
   2. Set your Callsign, DMR ID, TX/RX Frequency, and Hardware Profile (USB or Pi GPIO Simplex/Duplex)
   3. Enable OLED Display (Type 3 = 0.96" SSD1306, Type 6 = 1.3" SH1106) if attached via I2C
   4. Enable your desired digital modes and click "Save & Restart MMDVMHost"

 Useful commands:
   systemctl status multistarconsole-web multistarconsole-oled mmdvmhost ysfgateway ysfparrot dgidgateway p25gateway nxdngateway
   journalctl -u mmdvmhost -f
   journalctl -u multistarconsole-oled -f
   tail -f ${LOG_DIR}/mmdvmhost-stdout.log
========================================================================
EOF

if [[ "${NEEDS_REBOOT}" -eq 1 ]] || ([[ -r /proc/device-tree/model ]] && grep -qi "Raspberry Pi" /proc/device-tree/model && [[ ! -e /dev/ttyAMA0 ]]); then
  echo ""
  echo "[MultiStarConsole] IMPORTANT: Raspberry Pi GPIO UART (/dev/ttyAMA0) / I2C (/dev/i2c-1) settings require a reboot."
  echo "[MultiStarConsole] Please run 'sudo reboot' before using a GPIO Simplex/Duplex MMDVM hat or I2C OLED display."
fi
