#!/usr/bin/env bash
# ==============================================================================
# MultiStarConsole — Safe GitHub Self-Updater
# Installed to /usr/local/sbin/multistarconsole-update (root:root, 0755)
# Pulls latest code from https://github.com/shawpbx/MultiStar-Console.git,
# rebuilds the Vite frontend, syncs Python/systemd files without overwriting
# /etc/mmdvmhost/*.ini, and restarts MultiStarConsole services cleanly.
# ==============================================================================
set -euo pipefail

REPO_URL="https://github.com/shawpbx/MultiStar-Console.git"
REPO_BRANCH="main"
INSTALL_DIR="/opt/multistarconsole"
LOG_DIR="/var/log/mmdvm"
STATE_FILE="${LOG_DIR}/multistarconsole-update.json"
LOCK_FILE="/run/multistarconsole-update.lock"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Error: multistarconsole-update must run as root." >&2
  exit 1
fi

mkdir -p "${LOG_DIR}"

write_state() {
  local status="$1"
  local step="$2"
  local message="$3"
  local commit="${4:-}"
  python3 - "${STATE_FILE}" "${status}" "${step}" "${message}" "${commit}" <<'PYEOF'
import json, os, sys
from datetime import datetime, timezone

path, status, step, message, commit = sys.argv[1:6]
payload = {
    "status": status,
    "step": step,
    "message": message,
    "commit": commit or None,
    "updatedAt": datetime.now(timezone.utc).isoformat(),
}
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(payload, fh)
os.chmod(tmp, 0o664)
os.replace(tmp, path)
PYEOF
  chown multistarconsole:mmdvm "${STATE_FILE}" 2>/dev/null || true
}

exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  echo "Update already in progress." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d /tmp/multistarconsole-update.XXXXXX)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

on_error() {
  local line="$1"
  write_state "error" "failed" "GitHub update failed at step (line ${line}). Check journalctl -u multistarconsole-web." ""
}
trap 'on_error $LINENO' ERR

write_state "updating" "cloning" "Fetching latest code from github.com/shawpbx/MultiStar-Console..." ""

git clone --depth 1 --branch "${REPO_BRANCH}" "${REPO_URL}" "${TMP_DIR}/repo" >/dev/null 2>&1
NEW_COMMIT="$(git -C "${TMP_DIR}/repo" rev-parse --short HEAD)"
NEW_SUBJECT="$(git -C "${TMP_DIR}/repo" log -1 --pretty=%s | tr -d '\r\n' | cut -c1-80)"

OLD_REQ_HASH=""
OLD_PKG_HASH=""
[[ -f "${INSTALL_DIR}/backend/requirements.txt" ]] && OLD_REQ_HASH="$(sha256sum "${INSTALL_DIR}/backend/requirements.txt" | awk '{print $1}')"
[[ -f "${INSTALL_DIR}/package.json" ]] && OLD_PKG_HASH="$(sha256sum "${INSTALL_DIR}/package.json" | awk '{print $1}')"

write_state "updating" "syncing" "Syncing MultiStarConsole files (${NEW_COMMIT})..." "${NEW_COMMIT}"

rsync -a --delete \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude 'dist' \
  --exclude 'venv' \
  --exclude 'logs' \
  --exclude '.git-commit' \
  "${TMP_DIR}/repo/" "${INSTALL_DIR}/"

printf '%s\n' "${NEW_COMMIT}" > "${INSTALL_DIR}/.git-commit"

NEW_REQ_HASH="$(sha256sum "${INSTALL_DIR}/backend/requirements.txt" | awk '{print $1}')"
if [[ "${OLD_REQ_HASH}" != "${NEW_REQ_HASH}" ]]; then
  write_state "updating" "python" "Updating Python dependencies..." "${NEW_COMMIT}"
  "${INSTALL_DIR}/venv/bin/pip" install --no-cache-dir -r "${INSTALL_DIR}/backend/requirements.txt" >/dev/null
fi

NEW_PKG_HASH="$(sha256sum "${INSTALL_DIR}/package.json" | awk '{print $1}')"
pushd "${INSTALL_DIR}" >/dev/null
if [[ "${OLD_PKG_HASH}" != "${NEW_PKG_HASH}" || ! -d "${INSTALL_DIR}/node_modules" ]]; then
  write_state "updating" "npm" "Installing frontend packages..." "${NEW_COMMIT}"
  npm install --no-audit --no-fund --legacy-peer-deps >/dev/null
fi

write_state "updating" "building" "Building MultiStarConsole web UI (${NEW_COMMIT})..." "${NEW_COMMIT}"
MEM_TOTAL_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 1024)"
if [[ "${MEM_TOTAL_MB}" -lt 2048 ]]; then
  NODE_OPTIONS="--max-old-space-size=768" npm run build >/dev/null
else
  npm run build >/dev/null
fi
popd >/dev/null

chown -R multistarconsole:mmdvm "${INSTALL_DIR}"

write_state "updating" "systemd" "Updating systemd units, YSF services, and helper scripts..." "${NEW_COMMIT}"

# Build YSFParrot & DGIdGateway automatically if missing on an existing Pi install
if [[ (! -x /usr/local/bin/YSFParrot || ! -x /usr/local/bin/DGIdGateway) ]] && command -v make >/dev/null 2>&1 && command -v g++ >/dev/null 2>&1; then
  write_state "updating" "building-ysf" "Compiling YSFParrot & DGIdGateway from g4klx/YSFClients..." "${NEW_COMMIT}"
  YSF_JOBS=1
  if [[ "${MEM_TOTAL_MB}" -ge 2048 ]]; then
    YSF_JOBS="$(nproc 2>/dev/null || echo 2)"
    [[ "${YSF_JOBS}" -gt 2 ]] && YSF_JOBS=2
  fi
  if git clone --depth 1 https://github.com/g4klx/YSFClients.git "${TMP_DIR}/YSFClients" >/dev/null 2>&1; then
    if [[ ! -x /usr/local/bin/YSFParrot && -d "${TMP_DIR}/YSFClients/YSFParrot" ]]; then
      make -C "${TMP_DIR}/YSFClients/YSFParrot" -j"${YSF_JOBS}" >/dev/null 2>&1 || make -C "${TMP_DIR}/YSFClients/YSFParrot" -j1 >/dev/null 2>&1 || true
      if [[ -x "${TMP_DIR}/YSFClients/YSFParrot/YSFParrot" ]]; then
        install -m 0755 "${TMP_DIR}/YSFClients/YSFParrot/YSFParrot" /usr/local/bin/YSFParrot
      fi
    fi
    if [[ ! -x /usr/local/bin/DGIdGateway && -d "${TMP_DIR}/YSFClients/DGIdGateway" ]]; then
      make -C "${TMP_DIR}/YSFClients/DGIdGateway" -j"${YSF_JOBS}" >/dev/null 2>&1 || make -C "${TMP_DIR}/YSFClients/DGIdGateway" -j1 >/dev/null 2>&1 || true
      if [[ -x "${TMP_DIR}/YSFClients/DGIdGateway/DGIdGateway" ]]; then
        install -m 0755 "${TMP_DIR}/YSFClients/DGIdGateway/DGIdGateway" /usr/local/bin/DGIdGateway
      fi
    fi
  fi
fi

# Build missing YSF2DMR / YSF2P25 / YSF2NXDN binaries for DG-ID cross-mode channels
if [[ (! -x /usr/local/bin/YSF2DMR || ! -x /usr/local/bin/YSF2P25 || ! -x /usr/local/bin/YSF2NXDN) ]] && command -v make >/dev/null 2>&1 && command -v g++ >/dev/null 2>&1; then
  write_state "updating" "building-cm" "Compiling YSF2DMR / YSF2P25 / YSF2NXDN from MMDVM_CM..." "${NEW_COMMIT}"
  CM_JOBS=1
  if [[ "${MEM_TOTAL_MB}" -ge 2048 ]]; then
    CM_JOBS="$(nproc 2>/dev/null || echo 2)"
    [[ "${CM_JOBS}" -gt 2 ]] && CM_JOBS=2
  fi
  if git clone --depth 1 https://github.com/juribeparada/MMDVM_CM.git "${TMP_DIR}/MMDVM_CM" >/dev/null 2>&1; then
    for cm_bin in YSF2DMR YSF2P25 YSF2NXDN; do
      if [[ ! -x "/usr/local/bin/${cm_bin}" && -d "${TMP_DIR}/MMDVM_CM/${cm_bin}" ]]; then
        make -C "${TMP_DIR}/MMDVM_CM/${cm_bin}" -j"${CM_JOBS}" >/dev/null 2>&1 || make -C "${TMP_DIR}/MMDVM_CM/${cm_bin}" -j1 >/dev/null 2>&1 || true
        if [[ -x "${TMP_DIR}/MMDVM_CM/${cm_bin}/${cm_bin}" ]]; then
          install -m 0755 "${TMP_DIR}/MMDVM_CM/${cm_bin}/${cm_bin}" "/usr/local/bin/${cm_bin}"
        fi
      fi
    done
  fi
fi

# Build missing DMRGateway binary required by modern g4klx/MMDVMHost [DMR Network]
if [[ ! -x /usr/local/bin/DMRGateway ]] && command -v make >/dev/null 2>&1 && command -v g++ >/dev/null 2>&1; then
  write_state "updating" "building-dmrgateway" "Compiling DMRGateway from g4klx/DMRGateway..." "${NEW_COMMIT}"
  DMR_JOBS=1
  if [[ "${MEM_TOTAL_MB}" -ge 2048 ]]; then
    DMR_JOBS="$(nproc 2>/dev/null || echo 2)"
    [[ "${DMR_JOBS}" -gt 2 ]] && DMR_JOBS=2
  fi
  if git clone --depth 1 https://github.com/g4klx/DMRGateway.git "${TMP_DIR}/DMRGateway" >/dev/null 2>&1; then
    if [[ -f "${TMP_DIR}/DMRGateway/Makefile" ]] && grep -q '^GitVersion\.h:' "${TMP_DIR}/DMRGateway/Makefile"; then
      make -C "${TMP_DIR}/DMRGateway" GitVersion.h >/dev/null 2>&1 || true
    fi
    make -C "${TMP_DIR}/DMRGateway" -j"${DMR_JOBS}" >/dev/null 2>&1 || make -C "${TMP_DIR}/DMRGateway" -j1 >/dev/null 2>&1 || true
    for cand in DMRGateway DMR-Gateway; do
      if [[ -x "${TMP_DIR}/DMRGateway/${cand}" ]]; then
        install -m 0755 "${TMP_DIR}/DMRGateway/${cand}" /usr/local/bin/DMRGateway
        break
      fi
    done
    if [[ -d "${TMP_DIR}/DMRGateway/Audio" ]]; then
      install -d -m 0755 /usr/local/share/dmrgateway/Audio
      cp -rn "${TMP_DIR}/DMRGateway/Audio/." /usr/local/share/dmrgateway/Audio/ 2>/dev/null || true
    fi
  fi
fi

# Seed default DGIdGateway.ini, DMRGateway.ini, and repair MMDVM.ini [DMR Network] gateway socket keys
if [[ -d /etc/mmdvmhost ]]; then
  install -d -m 2770 -o mmdvm -g mmdvm /etc/mmdvmhost/dgid
  chmod 2770 /etc/mmdvmhost/dgid 2>/dev/null || true
  if [[ ! -f /etc/mmdvmhost/DGIdGateway.ini && -f "${INSTALL_DIR}/config/DGIdGateway.ini" ]]; then
    install -m 0660 -o mmdvm -g mmdvm "${INSTALL_DIR}/config/DGIdGateway.ini" /etc/mmdvmhost/DGIdGateway.ini
  fi
  if [[ ! -f /etc/mmdvmhost/DMRGateway.ini && -f "${INSTALL_DIR}/config/DMRGateway.ini" ]]; then
    install -m 0660 -o mmdvm -g mmdvm "${INSTALL_DIR}/config/DMRGateway.ini" /etc/mmdvmhost/DMRGateway.ini
  fi
  python3 - <<'PYEOF' || true
import configparser
from pathlib import Path

mmdvm_path = Path("/etc/mmdvmhost/MMDVM.ini")
dmrgw_path = Path("/etc/mmdvmhost/DMRGateway.ini")

def patch_ini(path: Path, updates: dict[str, dict[str, str]]) -> None:
    if not path.is_file():
        return
    lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    out: list[str] = []
    sec = None
    applied = {s: set() for s in updates}
    def flush(s):
        if s and s in updates:
            for k, v in updates[s].items():
                if k not in applied[s]:
                    out.append(f"{k}={v}")
                    applied[s].add(k)
    for line in lines:
        st = line.strip()
        if st.startswith("[") and st.endswith("]"):
            flush(sec)
            sec = st[1:-1].strip()
            out.append(line)
            continue
        if sec in updates and "=" in line and not st.startswith(("#", ";")):
            key = line.split("=", 1)[0].strip()
            if key in updates[sec]:
                out.append(f"{key}={updates[sec][key]}")
                applied[sec].add(key)
                continue
        out.append(line)
    flush(sec)
    path.write_text("\n".join(out) + "\n", encoding="utf-8")

if mmdvm_path.is_file():
    p = configparser.ConfigParser(interpolation=None)
    p.optionxform = str
    p.read(mmdvm_path, encoding="utf-8")
    dmr_patch: dict[str, str] = {}
    if not p.get("DMR Network", "LocalAddress", fallback="").strip():
        dmr_patch["LocalAddress"] = "127.0.0.1"
    if not p.get("DMR Network", "LocalPort", fallback="").strip():
        dmr_patch["LocalPort"] = "62032"
    if not p.get("DMR Network", "GatewayAddress", fallback="").strip():
        dmr_patch["GatewayAddress"] = "127.0.0.1"
    if not p.get("DMR Network", "GatewayPort", fallback="").strip() or p.get("DMR Network", "GatewayPort", fallback="0").strip() == "0":
        dmr_patch["GatewayPort"] = "62031"
    if dmr_patch:
        patch_ini(mmdvm_path, {"DMR Network": dmr_patch})

    if dmrgw_path.is_file():
        dp = configparser.ConfigParser(interpolation=None)
        dp.optionxform = str
        dp.read(dmrgw_path, encoding="utf-8")
        if dp.get("Info", "Callsign", fallback="N0CALL").strip() == "N0CALL":
            gw_updates = {
                "General": {
                    "Id": p.get("General", "Id", fallback="1234567").strip(),
                    "RptAddress": "127.0.0.1",
                    "RptPort": p.get("DMR Network", "LocalPort", fallback="62032").strip() or "62032",
                    "LocalAddress": "127.0.0.1",
                    "LocalPort": "62031",
                },
                "Info": {
                    "Callsign": p.get("General", "Callsign", fallback="N0CALL").strip(),
                    "RXFrequency": p.get("Modem", "RXFrequency", fallback=p.get("Info", "RXFrequency", fallback="430000000")).strip(),
                    "TXFrequency": p.get("Modem", "TXFrequency", fallback=p.get("Info", "TXFrequency", fallback="430000000")).strip(),
                    "ColorCode": p.get("DMR", "ColorCode", fallback="1").strip(),
                    "Duplex": p.get("General", "Duplex", fallback="0").strip(),
                    "Slot1": p.get("DMR Network", "Slot1", fallback="0").strip(),
                    "Slot2": p.get("DMR Network", "Slot2", fallback="1").strip(),
                },
                "DMR Network 1": {
                    "Enabled": p.get("DMR Network", "Enable", fallback="1").strip(),
                    "Address": p.get("DMR Network", "RemoteAddress", fallback="3102.master.brandmeister.network").strip() or "3102.master.brandmeister.network",
                    "Port": p.get("DMR Network", "RemotePort", fallback="62031").strip() or "62031",
                    "Password": p.get("DMR Network", "Password", fallback="").strip(),
                    "Options": p.get("DMR Network", "Options", fallback="").strip(),
                },
            }
            patch_ini(dmrgw_path, gw_updates)
PYEOF
  chown mmdvm:mmdvm /etc/mmdvmhost 2>/dev/null || true
  chmod 2770 /etc/mmdvmhost 2>/dev/null || true
  chown mmdvm:mmdvm /etc/mmdvmhost/*.ini /etc/mmdvmhost/multistar-ui.json 2>/dev/null || true
  chmod 0660 /etc/mmdvmhost/*.ini /etc/mmdvmhost/multistar-ui.json 2>/dev/null || true
fi

for unit in multistarconsole-web.service multistarconsole-oled.service multistarconsole-hotspot-fallback.service multistarconsole-kiosk.service mmdvmhost.service dmrgateway.service ysfgateway.service ysfparrot.service dgidgateway.service p25gateway.service nxdngateway.service multistar-ysf2dmr@.service multistar-ysf2p25@.service multistar-ysf2nxdn@.service; do
  if [[ -f "${INSTALL_DIR}/systemd/${unit}" ]]; then
    install -m 0644 "${INSTALL_DIR}/systemd/${unit}" "/etc/systemd/system/${unit}"
  fi
done
if [[ -f "${INSTALL_DIR}/scripts/update-from-github.sh" ]]; then
  install -m 0755 -o root -g root "${INSTALL_DIR}/scripts/update-from-github.sh" /usr/local/sbin/multistarconsole-update
fi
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
if ! dpkg -s dnsmasq-base >/dev/null 2>&1 || ! dpkg -s iptables >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get update -qq && apt-get install -y -qq --no-install-recommends dnsmasq-base iptables iw || true
fi
if ! grep -q "/usr/local/sbin/multistarconsole-update" /etc/sudoers.d/multistarconsole 2>/dev/null; then
  SUDO_UPD_TMP="$(mktemp)"
  printf 'multistarconsole ALL=(root) NOPASSWD: /usr/local/sbin/multistarconsole-update ""\n' > "${SUDO_UPD_TMP}"
  if visudo -cf "${SUDO_UPD_TMP}" >/dev/null 2>&1; then
    install -m 0440 -o root -g root "${SUDO_UPD_TMP}" /etc/sudoers.d/multistarconsole-update
  fi
  rm -f "${SUDO_UPD_TMP}"
fi
if ! grep -q "systemctl enable multistar-ysf2dmr@" /etc/sudoers.d/multistarconsole /etc/sudoers.d/multistarconsole-ysfservices 2>/dev/null; then
  SUDO_YSF_TMP="$(mktemp)"
  cat > "${SUDO_YSF_TMP}" <<'EOF'
Cmnd_Alias MULTISTARCONSOLE_YSFSERVICES = \
  /usr/bin/systemctl start ysfparrot.service, \
  /usr/bin/systemctl stop ysfparrot.service, \
  /usr/bin/systemctl restart ysfparrot.service, \
  /usr/bin/systemctl start dgidgateway.service, \
  /usr/bin/systemctl stop dgidgateway.service, \
  /usr/bin/systemctl restart dgidgateway.service, \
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
  /bin/systemctl start ysfparrot.service, \
  /bin/systemctl stop ysfparrot.service, \
  /bin/systemctl restart ysfparrot.service, \
  /bin/systemctl start dgidgateway.service, \
  /bin/systemctl stop dgidgateway.service, \
  /bin/systemctl restart dgidgateway.service, \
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
  /bin/systemctl disable multistar-ysf2nxdn@[0-9][0-9].service
multistarconsole ALL=(root) NOPASSWD: MULTISTARCONSOLE_YSFSERVICES
EOF
  if visudo -cf "${SUDO_YSF_TMP}" >/dev/null 2>&1; then
    install -m 0440 -o root -g root "${SUDO_YSF_TMP}" /etc/sudoers.d/multistarconsole-ysfservices
  fi
  rm -f "${SUDO_YSF_TMP}"
fi
if ! grep -q "systemctl poweroff" /etc/sudoers.d/multistarconsole 2>/dev/null; then
  SUDO_PWR_TMP="$(mktemp)"
  cat > "${SUDO_PWR_TMP}" <<'EOF'
Cmnd_Alias MULTISTARCONSOLE_POWER = \
  /usr/bin/systemctl reboot, \
  /usr/bin/systemctl poweroff, \
  /bin/systemctl reboot, \
  /bin/systemctl poweroff
multistarconsole ALL=(root) NOPASSWD: MULTISTARCONSOLE_POWER
EOF
  if visudo -cf "${SUDO_PWR_TMP}" >/dev/null 2>&1; then
    install -m 0440 -o root -g root "${SUDO_PWR_TMP}" /etc/sudoers.d/multistarconsole-power
  fi
  rm -f "${SUDO_PWR_TMP}"
fi
if ! grep -q "/usr/local/sbin/multistarconsole-net" /etc/sudoers.d/multistarconsole /etc/sudoers.d/multistarconsole-network 2>/dev/null; then
  SUDO_NET_TMP="$(mktemp)"
  cat > "${SUDO_NET_TMP}" <<'EOF'
Cmnd_Alias MULTISTARCONSOLE_NETWORK = \
  /usr/local/sbin/multistarconsole-net "", \
  /usr/bin/systemctl enable dgidgateway.service, \
  /usr/bin/systemctl disable dgidgateway.service, \
  /usr/bin/systemctl enable ysfgateway.service, \
  /usr/bin/systemctl disable ysfgateway.service, \
  /bin/systemctl enable dgidgateway.service, \
  /bin/systemctl disable dgidgateway.service, \
  /bin/systemctl enable ysfgateway.service, \
  /bin/systemctl disable ysfgateway.service
multistarconsole ALL=(root) NOPASSWD: MULTISTARCONSOLE_NETWORK
EOF
  if visudo -cf "${SUDO_NET_TMP}" >/dev/null 2>&1; then
    install -m 0440 -o root -g root "${SUDO_NET_TMP}" /etc/sudoers.d/multistarconsole-network
  fi
  rm -f "${SUDO_NET_TMP}"
fi
if ! grep -q "dmrgateway.service" /etc/sudoers.d/multistarconsole /etc/sudoers.d/multistarconsole-dmrgateway 2>/dev/null; then
  SUDO_DMR_TMP="$(mktemp)"
  cat > "${SUDO_DMR_TMP}" <<'EOF'
Cmnd_Alias MULTISTARCONSOLE_DMRGW = \
  /usr/bin/systemctl start dmrgateway.service, \
  /usr/bin/systemctl stop dmrgateway.service, \
  /usr/bin/systemctl restart dmrgateway.service, \
  /bin/systemctl start dmrgateway.service, \
  /bin/systemctl stop dmrgateway.service, \
  /bin/systemctl restart dmrgateway.service
multistarconsole ALL=(root) NOPASSWD: MULTISTARCONSOLE_DMRGW
EOF
  if visudo -cf "${SUDO_DMR_TMP}" >/dev/null 2>&1; then
    install -m 0440 -o root -g root "${SUDO_DMR_TMP}" /etc/sudoers.d/multistarconsole-dmrgateway
  fi
  rm -f "${SUDO_DMR_TMP}"
fi
if [[ -f "${INSTALL_DIR}/scripts/setup-https.sh" ]]; then
  bash "${INSTALL_DIR}/scripts/setup-https.sh" "${INSTALL_DIR}" || true
fi
systemctl daemon-reload
systemctl enable multistarconsole-hotspot-fallback.service 2>/dev/null || true
# Disable DGIdGateway, P25Gateway, and NXDNGateway by default on boot;
# keep DMRGateway, YSFGateway & YSFParrot enabled for DMR + YSF monitoring.
systemctl disable --now dgidgateway.service p25gateway.service nxdngateway.service 2>/dev/null || true
if [[ -f /etc/mmdvmhost/YSFGateway.ini ]]; then
  sed -i 's/^[[:space:]]*RptPort[[:space:]]*=.*/RptPort=3200/' /etc/mmdvmhost/YSFGateway.ini || true
  sed -i 's/^[[:space:]]*LocalPort[[:space:]]*=.*/LocalPort=4200/' /etc/mmdvmhost/YSFGateway.ini || true
fi
if [[ -x /usr/local/bin/DMRGateway ]]; then
  systemctl enable --now dmrgateway.service 2>/dev/null || true
fi
if [[ -x /usr/local/bin/YSFGateway ]]; then
  systemctl enable --now ysfgateway.service 2>/dev/null || true
fi
if [[ -x /usr/local/bin/YSFParrot ]]; then
  systemctl enable --now ysfparrot.service 2>/dev/null || true
fi
# Only auto-enable per-DG-ID bridge instances if DGIdGateway is enabled
if systemctl is-enabled --quiet dgidgateway.service 2>/dev/null && [[ -d /etc/mmdvmhost/dgid ]]; then
  for ini_path in /etc/mmdvmhost/dgid/ysf2*-dgid[0-9][0-9].ini; do
    [[ -f "${ini_path}" ]] || continue
    ini_base="$(basename "${ini_path}")"
    if [[ "${ini_base}" =~ ^(ysf2dmr|ysf2p25|ysf2nxdn)-dgid([0-9]{2})\.ini$ ]]; then
      systemctl enable --now "multistar-${BASH_REMATCH[1]}@${BASH_REMATCH[2]}.service" 2>/dev/null || true
    fi
  done
fi

write_state "completed" "restarting" "Updated to ${NEW_COMMIT} (${NEW_SUBJECT}). Restarting dashboard..." "${NEW_COMMIT}"

systemctl restart multistarconsole-oled.service 2>/dev/null || true
for gw in dmrgateway.service ysfgateway.service ysfparrot.service dgidgateway.service; do
  if systemctl is-active --quiet "${gw}" 2>/dev/null; then
    systemctl restart "${gw}" 2>/dev/null || true
  fi
done
systemctl restart mmdvmhost.service 2>/dev/null || true

# Restart the web service asynchronously after a short grace delay so the browser receives the final status
if command -v systemd-run >/dev/null 2>&1; then
  systemd-run --on-active=1s --unit="multistarconsole-web-restart-$(date +%s)" /usr/bin/systemctl restart multistarconsole-web.service >/dev/null 2>&1 || \
    (sleep 1.5 && systemctl restart multistarconsole-web.service) &
else
  (sleep 1.5 && systemctl restart multistarconsole-web.service) &
fi
