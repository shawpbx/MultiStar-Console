#!/usr/bin/env bash
# Interactive CLI tool to change or reset the MultiStarConsole HTTPS admin password.
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Error: Please run with sudo (e.g., sudo multistarconsole-passwd)." >&2
  exit 1
fi

INSTALL_DIR="/opt/multistarconsole"
PYTHON_BIN="${INSTALL_DIR}/venv/bin/python"
if [[ ! -x "${PYTHON_BIN}" ]]; then
  PYTHON_BIN="$(command -v python3)"
fi

cd "${INSTALL_DIR}"

if [[ "${1:-}" == "--reset" ]]; then
  MULTISTAR_AUTH_FILE="/etc/mmdvmhost/auth.json" "${PYTHON_BIN}" -m backend.auth reset
else
  MULTISTAR_AUTH_FILE="/etc/mmdvmhost/auth.json" "${PYTHON_BIN}" -m backend.auth set-password "$@"
fi

if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files multistarconsole-web.service >/dev/null 2>&1; then
  systemctl restart multistarconsole-web.service
  echo "Restarted multistarconsole-web.service (existing sessions signed out)."
fi
