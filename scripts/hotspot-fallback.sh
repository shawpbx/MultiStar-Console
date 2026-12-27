#!/usr/bin/env bash
# MultiStarConsole Boot Hotspot Fallback Helper
# Runs once after NetworkManager-wait-online.service. If /etc/mmdvmhost/hotspot.json
# has "autoFallbackOnBoot": true and the Wi-Fi interface is not connected to a known
# SSID, brings up the MultiStar-Hotspot AP so a headless node stays reachable in the field.
set -euo pipefail

HOTSPOT_JSON="/etc/mmdvmhost/hotspot.json"
PROFILE="MultiStar-Hotspot"

if [[ ! -f "${HOTSPOT_JSON}" ]]; then
  exit 0
fi

ENABLED="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("1" if d.get("autoFallbackOnBoot") else "0")' "${HOTSPOT_JSON}" 2>/dev/null || echo "0")"
if [[ "${ENABLED}" != "1" ]]; then
  exit 0
fi

if ! command -v nmcli >/dev/null 2>&1; then
  exit 0
fi

# Wait briefly for any saved Wi-Fi connection to associate
for _ in 1 2 3 4 5 6; do
  if nmcli -t -f TYPE,STATE device status 2>/dev/null | grep -q '^wifi:connected$'; then
    exit 0
  fi
  sleep 3
done

if nmcli -t -f NAME connection show 2>/dev/null | grep -Fxq "${PROFILE}"; then
  nmcli connection up "${PROFILE}" >/dev/null 2>&1 || true
fi
