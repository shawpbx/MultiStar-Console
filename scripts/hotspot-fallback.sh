#!/usr/bin/env bash
# MultiStarConsole Boot Network Reconciler & Wi-Fi AP Fallback Helper
# Runs once after NetworkManager-wait-online.service:
#  1. Waits briefly for saved Ethernet (eth0) or Wi-Fi (wlan0) connections to settle.
#  2. Delegates to /usr/local/sbin/multistarconsole-net (action: boot_reconcile):
#     - If eth0 has internet and NAT eth0 -> Wi-Fi AP is enabled, starts NAT Hotspot.
#     - If Wi-Fi has internet and NAT Wi-Fi -> eth0 is enabled, starts eth0 NAT sharing.
#     - If NEITHER Ethernet nor Wi-Fi is connected (default fallback ON), turns on Wi-Fi AP mode.
set -euo pipefail

HELPER_BIN="/usr/local/sbin/multistarconsole-net"

if ! command -v nmcli >/dev/null 2>&1 || [[ ! -x "${HELPER_BIN}" ]]; then
  exit 0
fi

# Wait up to ~18s for either Ethernet or Wi-Fi to associate on boot
for _ in 1 2 3 4 5 6; do
  if nmcli -t -f TYPE,STATE device status 2>/dev/null | grep -Eq '^(ethernet|wifi):connected$'; then
    break
  fi
  sleep 3
done

printf '{"action":"boot_reconcile"}\n' | "${HELPER_BIN}" >/dev/null 2>&1 || true
