import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import dotenv from 'dotenv';
import express, { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import { BeaconDaemon } from './beacon/beaconDaemon';
import { AuthHttpError, ExpressAuthManager } from './backend/auth';
import { ExpressNetworkManager } from './backend/networkManager';
import {
  ALLOWED_DGID_TYPES,
  DGID_BRIDGE_TYPES,
  OUTBOUND_POOLS,
  type DgidRouteRecord,
  type StoredBridgeInstance,
  allocateRouteResources,
  bridgeServiceUnit,
  buildPortBrokerSummary,
  generateBridgeIniFiles,
  loadDgidInstances,
  publicBridgePayload,
  readGlobalCrossModeConflicts,
  readStationMeta,
  rebalanceAllRoutes,
  sanitizeBridgeInstance,
  saveDgidInstances,
} from './backend/portBroker';

dotenv.config();

const execFileAsync = promisify(execFile);

const ROOT_DIR = process.cwd();
const PORT = Number(process.env.PORT || 3000);
const MOCK_MODE = (process.env.MOCK_MODE ?? 'true').toLowerCase() !== 'false';
const MMDVM_INI_PATH = path.resolve(ROOT_DIR, process.env.MMDVM_INI_PATH || './config/MMDVM.ini');
const CROSSMODE_INI_PATH = path.resolve(ROOT_DIR, process.env.CROSSMODE_INI_PATH || './config/CrossMode.ini');
const FLEET_CONFIG_PATH = path.join(path.dirname(MMDVM_INI_PATH), 'Fleet.json');
const MMDVM_LOG_DIR = path.resolve(ROOT_DIR, process.env.MMDVM_LOG_DIR || './logs');
const MMDVM_STDOUT_LOG = process.env.MMDVM_STDOUT_LOG || '/var/log/mmdvm/mmdvmhost-stdout.log';
const rawService = (process.env.MMDVM_SERVICE || 'mmdvmhost.service').trim();
const MMDVM_SERVICE = rawService.endsWith('.service') ? rawService : `${rawService}.service`;

const CALLSIGN_RE = /^[A-Z0-9/-]{3,12}$/;
const UART_PORT_RE = /^\/dev\/[a-zA-Z0-9._:/+-]{1,180}$/;
const SERIAL_DEV_NAME_RE = /^(ttyACM|ttyUSB|ttyAMA)\d+$/;
const HOST_RE = /^[a-zA-Z0-9.-]{1,128}$/;
const ALLOWED_BAUD_RATES = new Set([9600, 19200, 38400, 57600, 115200, 230400, 460800]);
const ALLOWED_ACTIONS = new Set(['start', 'stop', 'restart']);
const ALLOWED_BRIDGES = ['ysf2dmr', 'dmr2ysf', 'ysf2p25', 'ysf2nxdn', 'dmr2nxdn'] as const;
type CrossModeBridgeId = (typeof ALLOWED_BRIDGES)[number];
const ALLOWED_BRIDGE_SET = new Set<string>(ALLOWED_BRIDGES);
const ALLOWED_DIGITAL_MODES = ['dmr', 'ysf', 'dstar', 'p25', 'nxdn'] as const;
type DigitalModeId = (typeof ALLOWED_DIGITAL_MODES)[number];
const ALLOWED_DIGITAL_MODE_SET = new Set<string>(ALLOWED_DIGITAL_MODES);
const YSF_ROOM_RE = /^[A-Za-z0-9._ -]{1,32}$/;
const DSTAR_REFLECTOR_RE = /^(REF|XRF|DCS|XLX)[0-9]{3}[A-Z]$/;
const ALLOWED_SYSTEMD_UNITS = new Set<string>([
  'mmdvmhost.service',
  'multistarconsole-oled.service',
  'dmrgateway.service',
  'ysfgateway.service',
  'ysfparrot.service',
  'dgidgateway.service',
  'p25gateway.service',
  'nxdngateway.service',
  'ysf2dmr.service',
  'dmr2ysf.service',
  'ysf2p25.service',
  'ysf2nxdn.service',
  'dmr2nxdn.service',
  'asterisk.service',
]);
const DGID_TEMPLATE_UNIT_RE = /^multistar-ysf2(dmr|p25|nxdn)@[0-9]{2}\.service$/;

function isAllowedSystemdUnit(unit: string): boolean {
  return ALLOWED_SYSTEMD_UNITS.has(unit) || DGID_TEMPLATE_UNIT_RE.test(unit);
}

if (!ALLOWED_SYSTEMD_UNITS.has(MMDVM_SERVICE)) {
  throw new Error(`Unsupported MMDVM_SERVICE environment value: ${MMDVM_SERVICE}`);
}

// Strict allowlist for inspectable installer, systemd, config & backend files in the UI
const INSPECTABLE_FILES: Record<string, { label: string; language: string; relPath: string }> = {
  'install.sh': { label: 'install.sh', language: 'bash', relPath: 'install.sh' },
  'scripts/setup-https.sh': {
    label: 'scripts/setup-https.sh',
    language: 'bash',
    relPath: 'scripts/setup-https.sh',
  },
  'scripts/setup-touchscreen.sh': {
    label: 'scripts/setup-touchscreen.sh',
    language: 'bash',
    relPath: 'scripts/setup-touchscreen.sh',
  },
  'scripts/update-from-github.sh': {
    label: 'scripts/update-from-github.sh',
    language: 'bash',
    relPath: 'scripts/update-from-github.sh',
  },
  'systemd/multistarconsole-nginx.conf': {
    label: 'systemd/multistarconsole-nginx.conf',
    language: 'text',
    relPath: 'systemd/multistarconsole-nginx.conf',
  },
  'systemd/multistarconsole-web.service': {
    label: 'systemd/multistarconsole-web.service',
    language: 'ini',
    relPath: 'systemd/multistarconsole-web.service',
  },
  'systemd/multistarconsole-kiosk.service': {
    label: 'systemd/multistarconsole-kiosk.service',
    language: 'ini',
    relPath: 'systemd/multistarconsole-kiosk.service',
  },
  'systemd/multistarconsole-oled.service': {
    label: 'systemd/multistarconsole-oled.service',
    language: 'ini',
    relPath: 'systemd/multistarconsole-oled.service',
  },
  'systemd/mmdvmhost.service': {
    label: 'systemd/mmdvmhost.service',
    language: 'ini',
    relPath: 'systemd/mmdvmhost.service',
  },
  'systemd/dmrgateway.service': {
    label: 'systemd/dmrgateway.service',
    language: 'ini',
    relPath: 'systemd/dmrgateway.service',
  },
  'systemd/ysfgateway.service': {
    label: 'systemd/ysfgateway.service',
    language: 'ini',
    relPath: 'systemd/ysfgateway.service',
  },
  'systemd/ysfparrot.service': {
    label: 'systemd/ysfparrot.service',
    language: 'ini',
    relPath: 'systemd/ysfparrot.service',
  },
  'systemd/dgidgateway.service': {
    label: 'systemd/dgidgateway.service',
    language: 'ini',
    relPath: 'systemd/dgidgateway.service',
  },
  'systemd/multistar-ysf2dmr@.service': {
    label: 'systemd/multistar-ysf2dmr@.service',
    language: 'ini',
    relPath: 'systemd/multistar-ysf2dmr@.service',
  },
  'systemd/multistar-ysf2p25@.service': {
    label: 'systemd/multistar-ysf2p25@.service',
    language: 'ini',
    relPath: 'systemd/multistar-ysf2p25@.service',
  },
  'systemd/multistar-ysf2nxdn@.service': {
    label: 'systemd/multistar-ysf2nxdn@.service',
    language: 'ini',
    relPath: 'systemd/multistar-ysf2nxdn@.service',
  },
  'systemd/p25gateway.service': {
    label: 'systemd/p25gateway.service',
    language: 'ini',
    relPath: 'systemd/p25gateway.service',
  },
  'systemd/nxdngateway.service': {
    label: 'systemd/nxdngateway.service',
    language: 'ini',
    relPath: 'systemd/nxdngateway.service',
  },
  'systemd/radio-beacon.service': {
    label: 'systemd/radio-beacon.service',
    language: 'ini',
    relPath: 'systemd/radio-beacon.service',
  },
  'backend/lan_beacon.py': {
    label: 'backend/lan_beacon.py',
    language: 'python',
    relPath: 'backend/lan_beacon.py',
  },
  'backend/ysf_services.py': {
    label: 'backend/ysf_services.py',
    language: 'python',
    relPath: 'backend/ysf_services.py',
  },
  'backend/port_broker.py': {
    label: 'backend/port_broker.py',
    language: 'python',
    relPath: 'backend/port_broker.py',
  },
  'beacon/beaconDaemon.ts': {
    label: 'beacon/beaconDaemon.ts',
    language: 'typescript',
    relPath: 'beacon/beaconDaemon.ts',
  },
  'beacon/configParser.ts': {
    label: 'beacon/configParser.ts',
    language: 'typescript',
    relPath: 'beacon/configParser.ts',
  },
  'beacon/conflictEngine.ts': {
    label: 'beacon/conflictEngine.ts',
    language: 'typescript',
    relPath: 'beacon/conflictEngine.ts',
  },
  'systemd/multistarconsole-mosquitto.conf': {
    label: 'systemd/multistarconsole-mosquitto.conf',
    language: 'text',
    relPath: 'systemd/multistarconsole-mosquitto.conf',
  },
  'config/MMDVM.ini': { label: 'config/MMDVM.ini', language: 'ini', relPath: 'config/MMDVM.ini' },
  'config/DMRGateway.ini': { label: 'config/DMRGateway.ini', language: 'ini', relPath: 'config/DMRGateway.ini' },
  'config/YSFGateway.ini': { label: 'config/YSFGateway.ini', language: 'ini', relPath: 'config/YSFGateway.ini' },
  'config/DGIdGateway.ini': { label: 'config/DGIdGateway.ini', language: 'ini', relPath: 'config/DGIdGateway.ini' },
  'config/P25Gateway.ini': { label: 'config/P25Gateway.ini', language: 'ini', relPath: 'config/P25Gateway.ini' },
  'config/NXDNGateway.ini': { label: 'config/NXDNGateway.ini', language: 'ini', relPath: 'config/NXDNGateway.ini' },
  'config/CrossMode.ini': { label: 'config/CrossMode.ini', language: 'ini', relPath: 'config/CrossMode.ini' },
  'backend/main.py': { label: 'backend/main.py', language: 'python', relPath: 'backend/main.py' },
  'backend/oled_daemon.py': { label: 'backend/oled_daemon.py', language: 'python', relPath: 'backend/oled_daemon.py' },
  'backend/modem_probe.py': { label: 'backend/modem_probe.py', language: 'python', relPath: 'backend/modem_probe.py' },
  'backend/hostfiles.py': { label: 'backend/hostfiles.py', language: 'python', relPath: 'backend/hostfiles.py' },
  'backend/mmdvm_parser.py': { label: 'backend/mmdvm_parser.py', language: 'python', relPath: 'backend/mmdvm_parser.py' },
  'CREDITS.md': { label: 'CREDITS.md', language: 'markdown', relPath: 'CREDITS.md' },
};

export interface HeardEntry {
  id: string;
  timestamp: string;
  mode: string;
  modeGroup: 'DMR' | 'YSF' | 'D-Star' | 'P25' | 'NXDN';
  source: 'RF' | 'Net';
  callsign: string;
  dmrId: string | null;
  target: string;
  duration: number | null;
  ber: number | null;
  packetLoss: number | null;
  status: 'completed' | 'transmitting';
  rawLine: string;
}

// ---------------------------------------------------------------------------
// Authentic MMDVM-YYYY-MM-DD.log Parser (Mirrors backend/mmdvm_parser.py)
// ---------------------------------------------------------------------------
const LOG_PREFIX_RE = /^([A-Z]):\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+(.+)$/;

const END_PATTERNS: Array<{ group: HeardEntry['modeGroup']; re: RegExp }> = [
  {
    group: 'DMR',
    re: /^(DMR Slot [12]),\s+received\s+(RF|network)\s+(?:end of voice transmission|voice transmission lost|watchdog has expired)(?:\s+from\s+(.+?)\s+to\s+([^,]+))?(?:,\s*([\d.]+)\s+seconds)?(?:,\s*([\d.]+)%\s+packet loss)?(?:,\s*BER:\s*([\d.]+)%)?/i,
  },
  {
    group: 'YSF',
    re: /^(YSF),\s+received\s+(RF|network)\s+(?:end of transmission|data lost|watchdog has expired)(?:\s+from\s+(.+?)\s+to\s+([^,]+))?(?:\s*,\s*([\d.]+)\s+seconds)?(?:,\s*([\d.]+)%\s+packet loss)?(?:,\s*BER:\s*([\d.]+)%)?/i,
  },
  {
    group: 'D-Star',
    re: /^(D-Star),\s+received\s+(RF|network)\s+(?:end of transmission|transmission lost)(?:\s+from\s+(.+?)\s+to\s+(.+?))?\s*,\s*([\d.]+)\s+seconds(?:,\s*([\d.]+)%\s+packet loss)?(?:,\s*BER:\s*([\d.]+)%)?/i,
  },
  {
    group: 'P25',
    re: /^(P25),\s+received\s+(RF|network)\s+(?:end of transmission|transmission lost)(?:\s+from\s+(.+?)\s+to\s+([^,]+))?(?:,\s*([\d.]+)\s+seconds)?(?:,\s*([\d.]+)%\s+packet loss)?(?:,\s*BER:\s*([\d.]+)%)?/i,
  },
  {
    group: 'NXDN',
    re: /^(NXDN),\s+received\s+(RF|network)\s+(?:end of voice transmission|transmission lost)(?:\s+from\s+(.+?)\s+to\s+([^,]+))?(?:,\s*([\d.]+)\s+seconds)?(?:,\s*([\d.]+)%\s+packet loss)?(?:,\s*BER:\s*([\d.]+)%)?/i,
  },
];

const START_PATTERNS: Array<{ group: HeardEntry['modeGroup']; re: RegExp }> = [
  {
    group: 'DMR',
    re: /^(DMR Slot [12]),\s+received\s+(RF|network)\s+voice header\s+from\s+(.+?)\s+to\s+(.+)$/i,
  },
  {
    group: 'YSF',
    re: /^(YSF),\s+received\s+(RF|network)\s+(?:data|header|voice header)\s+from\s+(.+?)\s+to\s+(.+?)(?:\s+at\s+.+)?$/i,
  },
  {
    group: 'D-Star',
    re: /^(D-Star),\s+received\s+(RF|network)\s+header\s+from\s+(.+?)\s+to\s+(.+?)(?:\s+via\s+(\S+))?$/i,
  },
  {
    group: 'P25',
    re: /^(P25),\s+received\s+(RF|network)\s+(?:transmission|voice header)\s+from\s+(.+?)\s+to\s+(.+)$/i,
  },
  {
    group: 'NXDN',
    re: /^(NXDN),\s+received\s+(RF|network)\s+voice header\s+from\s+(.+?)\s+to\s+(.+)$/i,
  },
];

function normalizeCallsign(raw: string): { callsign: string; dmrId: string | null } {
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  const parenMatch = cleaned.match(/^([A-Z0-9/-]+)\s*\((\d{6,8})\)$/i);
  if (parenMatch) {
    return { callsign: parenMatch[1].toUpperCase(), dmrId: parenMatch[2] };
  }
  if (/^\d+$/.test(cleaned)) {
    return { callsign: cleaned, dmrId: cleaned };
  }
  return { callsign: cleaned.toUpperCase(), dmrId: null };
}

function parseMmdvmLine(line: string): HeardEntry | null {
  const stripped = line.trim();
  if (!stripped) return null;
  const prefix = stripped.match(LOG_PREFIX_RE);
  if (!prefix) return null;

  const timestamp = prefix[2].split('.')[0];
  const message = prefix[3].trim();
  const id = crypto.createHash('sha1').update(stripped).digest('hex').slice(0, 12);

  for (const { group, re } of END_PATTERNS) {
    const m = message.match(re);
    if (m) {
      const mode = m[1] || group;
      const source: 'RF' | 'Net' = m[2].toLowerCase() === 'rf' ? 'RF' : 'Net';
      const { callsign, dmrId } = normalizeCallsign(m[3] || 'UNKNOWN');
      const target = (m[4] || 'ALL').trim().replace(/\s+/g, ' ');
      const duration = m[5] !== undefined ? Number(m[5]) : null;
      const packetLoss = m[6] !== undefined ? Number(m[6]) : source === 'Net' ? 0.0 : null;
      const ber = m[7] !== undefined ? Number(m[7]) : null;
      return {
        id,
        timestamp,
        mode,
        modeGroup: group,
        source,
        callsign,
        dmrId,
        target,
        duration,
        ber,
        packetLoss,
        status: 'completed',
        rawLine: stripped,
      };
    }
  }

  for (const { group, re } of START_PATTERNS) {
    const m = message.match(re);
    if (m) {
      const mode = m[1] || group;
      const source: 'RF' | 'Net' = m[2].toLowerCase() === 'rf' ? 'RF' : 'Net';
      const { callsign, dmrId } = normalizeCallsign(m[3] || 'UNKNOWN');
      let target = (m[4] || 'ALL').trim().replace(/\s+/g, ' ');
      if (m[5]) {
        target = `${target} (${m[5]})`;
      }
      return {
        id,
        timestamp,
        mode,
        modeGroup: group,
        source,
        callsign,
        dmrId,
        target,
        duration: null,
        ber: null,
        packetLoss: null,
        status: 'transmitting',
        rawLine: stripped,
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// INI Reader & Comment-Preserving Writer
// ---------------------------------------------------------------------------
function parseIniToSections(content: string): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = {};
  let current = '';
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      current = line.slice(1, -1).trim();
      if (!sections[current]) sections[current] = {};
      continue;
    }
    const idx = line.indexOf('=');
    if (idx > 0 && current) {
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      sections[current][key] = val;
    }
  }
  return sections;
}

function maskIniSecrets(rawText: string): string {
  return rawText
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*(?:DMR)?Password\s*=\s*\S+/i.test(line)) {
        const key = line.slice(0, line.indexOf('='));
        return `${key}=••••••••`;
      }
      return line;
    })
    .join('\n');
}

const DEFAULT_LAST_HEARD_LIMIT = 20;

function getUiPrefsPaths(): string[] {
  const primary = path.join(path.dirname(MMDVM_INI_PATH), 'multistar-ui.json');
  const fallback = path.join(ROOT_DIR, 'config', 'multistar-ui.json');
  return path.resolve(primary) === path.resolve(fallback) ? [primary] : [primary, fallback];
}

function readUiPrefs(): { lastHeardLimit: number } {
  let bestLimit: number | null = null;
  let bestMtime = -1;
  for (const prefsPath of getUiPrefsPaths()) {
    try {
      if (!fs.existsSync(prefsPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(prefsPath, 'utf-8')) as Record<string, unknown>;
      const rawLimit = Number(parsed?.lastHeardLimit);
      if (Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 150) {
        const mtime = fs.statSync(prefsPath).mtimeMs;
        if (mtime >= bestMtime) {
          bestMtime = mtime;
          bestLimit = rawLimit;
        }
      }
    } catch {
      // Try next candidate path
    }
  }
  return { lastHeardLimit: bestLimit ?? DEFAULT_LAST_HEARD_LIMIT };
}

function writeUiPrefs(prefs: { lastHeardLimit: number }): void {
  const clamped = Math.max(1, Math.min(150, Math.round(prefs.lastHeardLimit)));
  let lastError: unknown = null;
  for (const prefsPath of getUiPrefsPaths()) {
    let existing: Record<string, unknown> = {};
    try {
      if (fs.existsSync(prefsPath)) {
        const parsed = JSON.parse(fs.readFileSync(prefsPath, 'utf-8'));
        if (parsed && typeof parsed === 'object') {
          existing = parsed as Record<string, unknown>;
        }
      }
    } catch {
      existing = {};
    }
    const merged = { ...existing, lastHeardLimit: clamped };
    try {
      fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
      fs.writeFileSync(prefsPath, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
      return;
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) {
    throw lastError;
  }
}

function readConfigFromDisk() {
  if (!fs.existsSync(MMDVM_INI_PATH)) {
    throw new Error(`MMDVM.ini not found at ${MMDVM_INI_PATH}`);
  }
  const rawIni = fs.readFileSync(MMDVM_INI_PATH, 'utf-8');
  const s = parseIniToSections(rawIni);

  const getBool = (sec: string, key: string, fallback = false) => {
    const val = s[sec]?.[key];
    if (val === undefined) return fallback;
    return val === '1' || val.toLowerCase() === 'true';
  };
  const getInt = (sec: string, key: string, fallback = 0) => {
    const parsed = Number.parseInt(s[sec]?.[key] ?? '', 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const getFloat = (sec: string, key: string, fallback = 0) => {
    const parsed = Number.parseFloat(s[sec]?.[key] ?? '');
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const existingPw = (s['DMR Network']?.['Password'] || '').trim();
  const rawType = (s['DMR Network']?.['Type'] || 'Direct').trim();
  const rawDisplay = (s['General']?.['Display'] || 'None').trim();
  const displayMode: 'None' | 'OLED' = rawDisplay.toLowerCase() === 'oled' ? 'OLED' : 'None';

  let ysfSuffix = '';
  const ysfIniPath = path.join(path.dirname(MMDVM_INI_PATH), 'YSFGateway.ini');
  if (fs.existsSync(ysfIniPath)) {
    try {
      const ysfSections = parseIniToSections(fs.readFileSync(ysfIniPath, 'utf-8'));
      ysfSuffix = (ysfSections['General']?.['Suffix'] || '').trim().toUpperCase().slice(0, 4);
    } catch {
      ysfSuffix = '';
    }
  }

  const rawIdStr = (s['General']?.['Id'] || '1234567').trim();
  let dmrIdVal = getInt('General', 'Id', 1234567);
  let dmrIdSuffix = '';
  if (/^\d{8,9}$/.test(rawIdStr) && Number.parseInt(rawIdStr, 10) > 16777215) {
    dmrIdVal = Number.parseInt(rawIdStr.slice(0, -2), 10);
    dmrIdSuffix = rawIdStr.slice(-2);
  }

  const uiPrefs = readUiPrefs();

  return {
    iniPath: MMDVM_INI_PATH,
    callsign: s['General']?.['Callsign'] || 'N0CALL',
    ysfSuffix,
    dmrId: dmrIdVal,
    dmrIdSuffix,
    duplex: getBool('General', 'Duplex', false),
    display: displayMode,
    timeout: getInt('General', 'Timeout', 180),
    rfModeHang: getInt('General', 'RFModeHang', 10),
    rxFrequency: getInt('Modem', 'RXFrequency', 0) || getInt('Info', 'RXFrequency', 430000000),
    txFrequency: getInt('Modem', 'TXFrequency', 0) || getInt('Info', 'TXFrequency', 430000000),
    power: getInt('Info', 'Power', 1),
    latitude: getFloat('Info', 'Latitude', 0),
    longitude: getFloat('Info', 'Longitude', 0),
    height: getInt('Info', 'Height', 0),
    location: s['Info']?.['Location'] || '',
    description: s['Info']?.['Description'] || '',
    dmrColorCode: getInt('DMR', 'ColorCode', 1),
    modes: {
      dmr: getBool('DMR', 'Enable', true),
      ysf: getBool('System Fusion', 'Enable', true),
      dstar: getBool('D-Star', 'Enable', false),
      nxdn: getBool('NXDN', 'Enable', false),
      p25: getBool('P25', 'Enable', false),
      dmrNetwork: getBool('DMR Network', 'Enable', true),
      ysfNetwork: getBool('System Fusion Network', 'Enable', true),
      dstarNetwork: getBool('D-Star Network', 'Enable', false),
      nxdnNetwork: getBool('NXDN Network', 'Enable', false),
      p25Network: getBool('P25 Network', 'Enable', false),
    },
    modem: {
      protocol: (s['Modem']?.['Protocol'] || 'uart').toLowerCase() === 'i2c' ? 'i2c' : 'uart',
      uartPort: s['Modem']?.['UARTPort'] || '/dev/ttyACM0',
      uartSpeed: getInt('Modem', 'UARTSpeed', 115200),
      rxInvert: getBool('Modem', 'RXInvert', false),
      txInvert: getBool('Modem', 'TXInvert', false),
      pttInvert: getBool('Modem', 'PTTInvert', false),
      txDelay: getInt('Modem', 'TXDelay', 100),
      rxOffset: getInt('Modem', 'RXOffset', 0),
      txOffset: getInt('Modem', 'TXOffset', 0),
      dmrDelay: getInt('Modem', 'DMRDelay', 0),
      rxLevel: getInt('Modem', 'RXLevel', 50),
      txLevel: getInt('Modem', 'TXLevel', 50),
      rfLevel: getInt('Modem', 'RFLevel', 100),
    },
    oled: {
      type: Math.max(0, Math.min(6, getInt('OLED', 'Type', 3))),
      brightness: Math.max(0, Math.min(255, getInt('OLED', 'Brightness', 0))),
      invert: getBool('OLED', 'Invert', false),
      scroll: getBool('OLED', 'Scroll', true),
      rotate: getBool('OLED', 'Rotate', false),
      logoScreensaver: getBool('OLED', 'LogoScreensaver', true),
    },
    dmrNetwork: {
      type: rawType.toLowerCase() === 'gateway' ? 'Gateway' : 'Direct',
      remoteAddress: s['DMR Network']?.['RemoteAddress'] || '3102.master.brandmeister.network',
      remotePort: getInt('DMR Network', 'RemotePort', 62031),
      localPort: getInt('DMR Network', 'LocalPort', 62032),
      jitter: getInt('DMR Network', 'Jitter', 360),
      slot1: getBool('DMR Network', 'Slot1', false),
      slot2: getBool('DMR Network', 'Slot2', true),
      hasPassword: existingPw.length > 0,
    },
    lastHeardLimit: uiPrefs.lastHeardLimit,
    rawIni: maskIniSecrets(rawIni),
  };
}



function sanitizeIniString(value: unknown, maxLen: number): string {
  return String(value ?? '')
    .replace(/[\r\n]/g, '')
    .trim()
    .slice(0, maxLen);
}

function validateAndWriteConfig(body: Record<string, unknown>) {
  const callsign = sanitizeIniString(body.callsign, 12).toUpperCase();
  if (!CALLSIGN_RE.test(callsign)) {
    throw new Error('Callsign must be 3-12 characters (A-Z, 0-9, /, -).');
  }
  const ysfSuffix = sanitizeIniString(body.ysfSuffix ?? '', 4).toUpperCase();
  if (ysfSuffix && !/^[A-Z0-9]{1,4}$/.test(ysfSuffix)) {
    throw new Error('YSF Suffix must be blank or 1-4 alphanumeric characters (A-Z, 0-9).');
  }
  const dmrId = Number(body.dmrId);
  if (!Number.isInteger(dmrId) || dmrId < 1 || dmrId > 16777215) {
    throw new Error('DMR ID must be an integer between 1 and 16777215.');
  }
  const dmrIdSuffix = sanitizeIniString(body.dmrIdSuffix ?? '', 2);
  if (dmrIdSuffix && !/^[0-9]{2}$/.test(dmrIdSuffix)) {
    throw new Error('DMR ID Suffix (ESSID) must be blank or two digits (00-99).');
  }
  const effectiveDmrId = dmrIdSuffix ? `${dmrId}${dmrIdSuffix}` : String(dmrId);
  const rxFrequency = Number(body.rxFrequency);
  const txFrequency = Number(body.txFrequency);
  if (!Number.isInteger(rxFrequency) || rxFrequency < 50_000_000 || rxFrequency > 1_300_000_000) {
    throw new Error('RX Frequency must be in Hz between 50,000,000 and 1,300,000,000.');
  }
  if (!Number.isInteger(txFrequency) || txFrequency < 50_000_000 || txFrequency > 1_300_000_000) {
    throw new Error('TX Frequency must be in Hz between 50,000,000 and 1,300,000,000.');
  }
  const latitude = Number(body.latitude);
  const longitude = Number(body.longitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new Error('Latitude must be between -90 and 90.');
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error('Longitude must be between -180 and 180.');
  }
  const timeout = Math.max(0, Math.min(3600, Math.round(Number(body.timeout ?? 180))));
  const rfModeHang = Math.max(0, Math.min(120, Math.round(Number(body.rfModeHang ?? 10))));
  const power = Math.max(0, Math.min(100, Math.round(Number(body.power ?? 1))));
  const height = Math.max(-500, Math.min(10000, Math.round(Number(body.height ?? 0))));
  const dmrColorCode = Math.max(0, Math.min(15, Math.round(Number(body.dmrColorCode ?? 1))));
  const rawLastHeardLimit = body.lastHeardLimit !== undefined ? Number(body.lastHeardLimit) : readUiPrefs().lastHeardLimit;
  if (!Number.isInteger(rawLastHeardLimit) || rawLastHeardLimit < 1 || rawLastHeardLimit > 150) {
    throw new Error('Last Heard Activity count must be an integer between 1 and 150.');
  }
  const lastHeardLimit = rawLastHeardLimit;
  const duplex = Boolean(body.duplex);
  const location = sanitizeIniString(body.location, 64);
  const description = sanitizeIniString(body.description, 80);

  const modes = (body.modes && typeof body.modes === 'object' ? body.modes : {}) as Record<string, unknown>;
  const modemRaw = (body.modem && typeof body.modem === 'object' ? body.modem : {}) as Record<string, unknown>;
  const oledRaw = (body.oled && typeof body.oled === 'object' ? body.oled : {}) as Record<string, unknown>;
  const dmrNetRaw = (body.dmrNetwork && typeof body.dmrNetwork === 'object' ? body.dmrNetwork : {}) as Record<string, unknown>;

  const displayMode = String(body.display ?? 'None').trim().toLowerCase() === 'oled' ? 'OLED' : 'None';
  const oledType = Math.max(0, Math.min(6, Math.round(Number(oledRaw.type ?? 3))));
  const oledBrightness = Math.max(0, Math.min(255, Math.round(Number(oledRaw.brightness ?? 0))));

  const protocol = String(modemRaw.protocol ?? 'uart').toLowerCase();
  if (protocol !== 'uart' && protocol !== 'i2c') {
    throw new Error('Modem protocol must be either uart or i2c.');
  }
  const uartPort = sanitizeIniString(modemRaw.uartPort ?? '/dev/ttyACM0', 185);
  if (!UART_PORT_RE.test(uartPort) || uartPort.includes('..')) {
    throw new Error('Modem UART Port must be a valid Linux device path under /dev/ (e.g. /dev/ttyACM0).');
  }
  const uartSpeed = Number(modemRaw.uartSpeed ?? 115200);
  if (!ALLOWED_BAUD_RATES.has(uartSpeed)) {
    throw new Error('Unsupported UART baud rate.');
  }
  const txDelay = Math.max(0, Math.min(1000, Math.round(Number(modemRaw.txDelay ?? 100))));
  const rxOffset = Math.max(-2000, Math.min(2000, Math.round(Number(modemRaw.rxOffset ?? 0))));
  const txOffset = Math.max(-2000, Math.min(2000, Math.round(Number(modemRaw.txOffset ?? 0))));
  const dmrDelay = Math.max(0, Math.min(200, Math.round(Number(modemRaw.dmrDelay ?? 0))));
  const rxLevel = Math.max(0, Math.min(100, Math.round(Number(modemRaw.rxLevel ?? 50))));
  const txLevel = Math.max(0, Math.min(100, Math.round(Number(modemRaw.txLevel ?? 50))));
  const rfLevel = Math.max(0, Math.min(100, Math.round(Number(modemRaw.rfLevel ?? 100))));

  const dmrNetType = String(dmrNetRaw.type ?? 'Direct').toLowerCase() === 'gateway' ? 'Gateway' : 'Direct';
  const remoteAddress = sanitizeIniString(dmrNetRaw.remoteAddress ?? '3102.master.brandmeister.network', 128);
  if (!HOST_RE.test(remoteAddress)) {
    throw new Error('BrandMeister / DMR Network address must be a valid hostname or IPv4 address.');
  }
  const remotePort = Math.max(1, Math.min(65535, Math.round(Number(dmrNetRaw.remotePort ?? 62031))));
  const localPort = Math.max(1, Math.min(65535, Math.round(Number(dmrNetRaw.localPort ?? 62032))));
  const jitter = Math.max(0, Math.min(2000, Math.round(Number(dmrNetRaw.jitter ?? 360))));
  const clearPassword = Boolean(dmrNetRaw.clearPassword);
  const incomingPassword =
    typeof dmrNetRaw.password === 'string'
      ? dmrNetRaw.password.replace(/[\r\n]/g, '').slice(0, 128)
      : '';

  const dmrNetworkUpdates: Record<string, string> = {
    Enable: modes.dmrNetwork ? '1' : '0',
    Type: dmrNetType,
    LocalAddress: '127.0.0.1',
    LocalPort: String(localPort),
    GatewayAddress: '127.0.0.1',
    GatewayPort: '62031',
    RemoteAddress: remoteAddress,
    RemotePort: String(remotePort),
    Jitter: String(jitter),
    Slot1: dmrNetRaw.slot1 === false ? '0' : '1',
    Slot2: dmrNetRaw.slot2 === false ? '0' : '1',
  };
  if (clearPassword) {
    dmrNetworkUpdates.Password = '';
  } else if (incomingPassword.length > 0) {
    dmrNetworkUpdates.Password = incomingPassword;
  }

  const updates: Record<string, Record<string, string>> = {
    General: {
      Callsign: callsign,
      Id: effectiveDmrId,
      Duplex: duplex ? '1' : '0',
      Display: displayMode,
      Timeout: String(timeout),
      RFModeHang: String(rfModeHang),
    },
    Info: {
      RXFrequency: String(rxFrequency),
      TXFrequency: String(txFrequency),
      Power: String(power),
      Latitude: latitude.toFixed(4),
      Longitude: longitude.toFixed(4),
      Height: String(height),
      Location: location,
      Description: description,
    },
    Modem: {
      Protocol: protocol,
      UARTPort: uartPort,
      UARTSpeed: String(uartSpeed),
      RXFrequency: String(rxFrequency),
      TXFrequency: String(txFrequency),
      RXInvert: modemRaw.rxInvert ? '1' : '0',
      TXInvert: modemRaw.txInvert ? '1' : '0',
      PTTInvert: modemRaw.pttInvert ? '1' : '0',
      TXDelay: String(txDelay),
      RXOffset: String(rxOffset),
      TXOffset: String(txOffset),
      DMRDelay: String(dmrDelay),
      RXLevel: String(rxLevel),
      TXLevel: String(txLevel),
      RFLevel: String(rfLevel),
    },
    OLED: {
      Type: String(oledType),
      Brightness: String(oledBrightness),
      Invert: oledRaw.invert ? '1' : '0',
      Scroll: oledRaw.scroll === false ? '0' : '1',
      Rotate: oledRaw.rotate ? '1' : '0',
      LogoScreensaver: oledRaw.logoScreensaver === false ? '0' : '1',
    },
    DMR: {
      Enable: modes.dmr ? '1' : '0',
      ColorCode: String(dmrColorCode),
    },
    'System Fusion': { Enable: modes.ysf ? '1' : '0' },
    'D-Star': { Enable: modes.dstar ? '1' : '0' },
    NXDN: { Enable: modes.nxdn ? '1' : '0' },
    P25: { Enable: modes.p25 ? '1' : '0' },
    'DMR Network': dmrNetworkUpdates,
    'System Fusion Network': { Enable: modes.ysfNetwork ? '1' : '0' },
    'D-Star Network': { Enable: modes.dstarNetwork ? '1' : '0' },
    'NXDN Network': { Enable: modes.nxdnNetwork ? '1' : '0' },
    'P25 Network': { Enable: modes.p25Network ? '1' : '0' },
  };

  const lines = fs.readFileSync(MMDVM_INI_PATH, 'utf-8').split(/\r?\n/);
  let currentSection: string | null = null;
  const applied: Record<string, Set<string>> = {};
  for (const sec of Object.keys(updates)) applied[sec] = new Set();
  const output: string[] = [];

  const flushMissing = (sec: string | null) => {
    if (sec && updates[sec]) {
      for (const [k, v] of Object.entries(updates[sec])) {
        if (!applied[sec].has(k)) {
          output.push(`${k}=${v}`);
          applied[sec].add(k);
        }
      }
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      flushMissing(currentSection);
      currentSection = trimmed.slice(1, -1).trim();
      output.push(line);
      continue;
    }
    if (currentSection && updates[currentSection] && line.includes('=') && !trimmed.startsWith('#') && !trimmed.startsWith(';')) {
      const key = line.slice(0, line.indexOf('=')).trim();
      if (key in updates[currentSection]) {
        output.push(`${key}=${updates[currentSection][key]}`);
        applied[currentSection].add(key);
        continue;
      }
    }
    output.push(line);
  }
  flushMissing(currentSection);

  for (const [sec, kv] of Object.entries(updates)) {
    if (applied[sec].size === 0) {
      output.push('', `[${sec}]`);
      for (const [k, v] of Object.entries(kv)) {
        output.push(`${k}=${v}`);
      }
    }
  }

  fs.writeFileSync(MMDVM_INI_PATH, output.join('\n').replace(/\n*$/, '\n'), 'utf-8');

  const cfgDir = path.dirname(MMDVM_INI_PATH);
  const ysfIdentityPatch = {
    General: {
      Callsign: callsign,
      Suffix: ysfSuffix,
      Id: effectiveDmrId,
    },
    Info: {
      RXFrequency: String(rxFrequency),
      TXFrequency: String(txFrequency),
      Power: String(power),
      Latitude: latitude.toFixed(4),
      Longitude: longitude.toFixed(4),
      Height: String(height),
      Name: location,
      Description: description,
    },
  };
  for (const ysfFile of ['YSFGateway.ini', 'DGIdGateway.ini']) {
    const targetPath = path.join(cfgDir, ysfFile);
    if (fs.existsSync(targetPath)) {
      try {
        patchIniFilePreservingComments(targetPath, ysfIdentityPatch);
      } catch {
        // Ignore read-only secondary gateway INI
      }
    }
  }
  for (const gwFile of ['P25Gateway.ini', 'NXDNGateway.ini']) {
    const gwPath = path.join(cfgDir, gwFile);
    if (fs.existsSync(gwPath)) {
      try {
        patchIniFilePreservingComments(gwPath, { General: { Callsign: callsign } });
      } catch {
        // Ignore read-only secondary gateway INI
      }
    }
  }
  const dmrgwPath = path.join(cfgDir, 'DMRGateway.ini');
  if (fs.existsSync(dmrgwPath)) {
    const dmrgwNet1: Record<string, string> = {
      Enabled: modes.dmrNetwork ? '1' : '0',
      Address: remoteAddress,
      Port: String(remotePort),
    };
    if (clearPassword) {
      dmrgwNet1.Password = '';
    } else if (incomingPassword.length > 0) {
      dmrgwNet1.Password = incomingPassword;
    }
    try {
      patchIniFilePreservingComments(dmrgwPath, {
        General: {
          Id: effectiveDmrId,
          RptAddress: '127.0.0.1',
          RptPort: String(localPort),
          LocalAddress: '127.0.0.1',
          LocalPort: '62031',
        },
        Info: {
          Callsign: callsign,
          RXFrequency: String(rxFrequency),
          TXFrequency: String(txFrequency),
          Power: String(power),
          ColorCode: String(dmrColorCode),
          Duplex: duplex ? '1' : '0',
          Slot1: dmrNetRaw.slot1 === false ? '0' : '1',
          Slot2: dmrNetRaw.slot2 === false ? '0' : '1',
          Latitude: latitude.toFixed(4),
          Longitude: longitude.toFixed(4),
          Height: String(height),
          Location: location,
          Description: description,
        },
        'DMR Network 1': dmrgwNet1,
      });
    } catch {
      // Ignore read-only secondary gateway INI
    }
  }

  writeUiPrefs({ lastHeardLimit });
}

// ---------------------------------------------------------------------------
// Cross-Mode Bridge Config & Process Management (CrossMode.ini)
// ---------------------------------------------------------------------------
const mockBridgeRunning: Record<CrossModeBridgeId, boolean> = {
  ysf2dmr: false,
  dmr2ysf: false,
  ysf2p25: false,
  ysf2nxdn: false,
  dmr2nxdn: false,
};

const mockYsfServices: Record<string, boolean> = {
  ysfgateway: true,
  ysfparrot: true,
  dgidgateway: false,
};

const mockExtraServices: Record<string, boolean> = {
  'dmrgateway.service': true,
  'p25gateway.service': false,
  'nxdngateway.service': false,
  'multistarconsole-oled.service': true,
  'asterisk.service': true,
};

async function querySystemdUnit(unit: string): Promise<{ running: boolean; state: string; rawStatus: string }> {
  if (!isAllowedSystemdUnit(unit)) {
    throw new Error(`Unsupported systemd unit: ${unit}`);
  }
  const { stdout, stderr } = await execFileAsync(
    'systemctl',
    ['show', unit, '--property=ActiveState,SubState', '--no-pager'],
    { timeout: 5000 },
  );
  const raw = (stdout || stderr).trim();
  const props: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  const activeState = (props.ActiveState || '').toLowerCase();
  const subState = (props.SubState || '').toLowerCase();
  const running = activeState === 'active';
  const state = running
    ? 'RUNNING'
    : activeState === 'inactive' || activeState === 'deactivating' || activeState === 'failed'
      ? 'STOPPED'
      : 'UNKNOWN';
  return {
    running,
    state,
    rawStatus: activeState ? `${activeState} (${subState})` : raw,
  };
}

async function runSystemctlControl(action: 'start' | 'stop' | 'restart', unit: string): Promise<string> {
  if (!ALLOWED_ACTIONS.has(action)) {
    throw new Error('Unsupported systemd action');
  }
  if (!isAllowedSystemdUnit(unit)) {
    throw new Error(`Unsupported systemd unit: ${unit}`);
  }
  const isRoot = typeof process.geteuid === 'function' && process.geteuid() === 0;
  const cmd = isRoot ? 'systemctl' : 'sudo';
  const args = isRoot ? [action, unit] : ['-n', '/usr/bin/systemctl', action, unit];
  const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 15_000 });
  return (stdout || stderr).trim();
}

const BOOT_TOGGLE_UNITS = new Set<string>([
  'dgidgateway.service',
  'ysfgateway.service',
]);

async function runSystemctlBootToggle(action: 'enable' | 'disable', unit: string): Promise<string> {
  if (action !== 'enable' && action !== 'disable') {
    throw new Error('Unsupported systemd boot action');
  }
  if (!BOOT_TOGGLE_UNITS.has(unit) && !DGID_TEMPLATE_UNIT_RE.test(unit)) {
    throw new Error(`Boot toggle is only permitted for managed YSF/DG-ID units: ${unit}`);
  }
  const isRoot = typeof process.geteuid === 'function' && process.geteuid() === 0;
  const cmd = isRoot ? 'systemctl' : 'sudo';
  const args = isRoot ? [action, unit] : ['-n', '/usr/bin/systemctl', action, unit];
  const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 15_000 });
  return (stdout || stderr).trim();
}

async function getBridgeStatus(bridge: CrossModeBridgeId) {
  if (MOCK_MODE) {
    const running = mockBridgeRunning[bridge];
    return { program: bridge, running, state: running ? 'RUNNING' : 'STOPPED' };
  }
  try {
    const result = await querySystemdUnit(`${bridge}.service`);
    return { program: bridge, running: result.running, state: result.state };
  } catch {
    return { program: bridge, running: false, state: 'UNAVAILABLE' };
  }
}

async function controlBridgeService(bridge: CrossModeBridgeId, action: 'start' | 'stop' | 'restart') {
  if (MOCK_MODE) {
    mockBridgeRunning[bridge] = action !== 'stop';
    appendLogLineAndBroadcast(
      `I: ${formatMmdvmTimestamp()} systemctl ${action} ${bridge}.service: ${action === 'stop' ? 'stopped' : 'running'} (MOCK_MODE)`,
    );
    return getBridgeStatus(bridge);
  }
  await runSystemctlControl(action, `${bridge}.service`);
  return getBridgeStatus(bridge);
}

async function readCrossModeFromDisk() {
  if (!fs.existsSync(CROSSMODE_INI_PATH)) {
    throw new Error(`CrossMode.ini not found at ${CROSSMODE_INI_PATH}`);
  }
  const rawIni = fs.readFileSync(CROSSMODE_INI_PATH, 'utf-8');
  const s = parseIniToSections(rawIni);

  const getBool = (sec: string, key: string, fallback = false) => {
    const val = s[sec]?.[key];
    if (val === undefined) return fallback;
    return val === '1' || val.toLowerCase() === 'true';
  };
  const getInt = (sec: string, key: string, fallback = 0) => {
    const parsed = Number.parseInt(s[sec]?.[key] ?? '', 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const processes: Record<string, { program: CrossModeBridgeId; running: boolean; state: string }> = {};
  for (const b of ALLOWED_BRIDGES) {
    processes[b] = await getBridgeStatus(b);
  }

  return {
    iniPath: CROSSMODE_INI_PATH,
    ysf2dmr: {
      enable: getBool('YSF2DMR', 'Enable', false),
      startupDstId: getInt('YSF2DMR', 'StartupDstId', 91),
      startupPC: getBool('YSF2DMR', 'StartupPC', false),
      dmrNetworkAddress: s['YSF2DMR']?.['DMRNetworkAddress'] || '3102.master.brandmeister.network',
      dmrNetworkPort: getInt('YSF2DMR', 'DMRNetworkPort', 62031),
      dmrNetworkLocal: getInt('YSF2DMR', 'DMRNetworkLocal', 62036),
      enableWiresX: getBool('YSF2DMR', 'EnableWiresX', true),
      dropDynamicGroups: getBool('YSF2DMR', 'DropDynamicGroups', true),
      hasPassword: (s['YSF2DMR']?.['DMRPassword'] || '').trim().length > 0,
    },
    dmr2ysf: {
      enable: getBool('DMR2YSF', 'Enable', false),
      defaultTG: getInt('DMR2YSF', 'DefaultTG', 70001),
      ysfStartupHost: s['DMR2YSF']?.['YSFStartupHost'] || '',
      ysfNetworkAddress: s['DMR2YSF']?.['YSFNetworkAddress'] || '127.0.0.1',
      ysfNetworkPort: getInt('DMR2YSF', 'YSFNetworkPort', 42000),
      ysfLocalPort: getInt('DMR2YSF', 'YSFLocalPort', 42013),
    },
    ysf2p25: {
      enable: getBool('YSF2P25', 'Enable', false),
      startupDstId: getInt('YSF2P25', 'StartupDstId', 10200),
      p25NetworkAddress: s['YSF2P25']?.['P25NetworkAddress'] || '127.0.0.1',
      p25NetworkPort: getInt('YSF2P25', 'P25NetworkPort', 42020),
      p25LocalPort: getInt('YSF2P25', 'P25LocalPort', 42014),
    },
    ysf2nxdn: {
      enable: getBool('YSF2NXDN', 'Enable', false),
      startupDstId: getInt('YSF2NXDN', 'StartupDstId', 65000),
      nxdnNetworkAddress: s['YSF2NXDN']?.['NXDNNetworkAddress'] || '127.0.0.1',
      nxdnNetworkPort: getInt('YSF2NXDN', 'NXDNNetworkPort', 14021),
      nxdnLocalPort: getInt('YSF2NXDN', 'NXDNLocalPort', 42015),
    },
    dmr2nxdn: {
      enable: getBool('DMR2NXDN', 'Enable', false),
      defaultTG: getInt('DMR2NXDN', 'DefaultTG', 65000),
      startupDstId: getInt('DMR2NXDN', 'StartupDstId', 65000),
      nxdnNetworkAddress: s['DMR2NXDN']?.['NXDNNetworkAddress'] || '127.0.0.1',
      nxdnNetworkPort: getInt('DMR2NXDN', 'NXDNNetworkPort', 14021),
      nxdnLocalPort: getInt('DMR2NXDN', 'NXDNLocalPort', 14022),
    },
    processes,
    rawIni: maskIniSecrets(rawIni),
  };
}

function validateHost(raw: unknown, label: string): string {
  const cleaned = sanitizeIniString(raw, 128);
  if (!HOST_RE.test(cleaned)) {
    throw new Error(`${label} must be a valid hostname or IPv4 address.`);
  }
  return cleaned;
}

function clampPort(raw: unknown, fallback: number): number {
  const n = Math.round(Number(raw ?? fallback));
  if (!Number.isFinite(n) || n < 1 || n > 65535) return fallback;
  return n;
}

function validateAndWriteCrossMode(body: Record<string, unknown>) {
  const y2d = (body.ysf2dmr || {}) as Record<string, unknown>;
  const d2y = (body.dmr2ysf || {}) as Record<string, unknown>;
  const y2p = (body.ysf2p25 || {}) as Record<string, unknown>;
  const y2n = (body.ysf2nxdn || {}) as Record<string, unknown>;
  const d2n = (body.dmr2nxdn || {}) as Record<string, unknown>;

  const ysf2dmrUpdates: Record<string, string> = {
    Enable: y2d.enable ? '1' : '0',
    StartupDstId: String(Math.max(1, Math.min(16777215, Math.round(Number(y2d.startupDstId ?? 91))))),
    StartupPC: y2d.startupPC ? '1' : '0',
    DMRNetworkAddress: validateHost(y2d.dmrNetworkAddress ?? '3102.master.brandmeister.network', 'YSF2DMR Master address'),
    DMRNetworkPort: String(clampPort(y2d.dmrNetworkPort, 62031)),
    DMRNetworkLocal: String(clampPort(y2d.dmrNetworkLocal, 62036)),
    EnableWiresX: y2d.enableWiresX === false ? '0' : '1',
    DropDynamicGroups: y2d.dropDynamicGroups === false ? '0' : '1',
  };
  if (y2d.clearPassword) {
    ysf2dmrUpdates.DMRPassword = '';
  } else if (typeof y2d.dmrPassword === 'string' && y2d.dmrPassword.length > 0) {
    ysf2dmrUpdates.DMRPassword = y2d.dmrPassword.replace(/[\r\n]/g, '').slice(0, 128);
  }

  const updates: Record<string, Record<string, string>> = {
    YSF2DMR: ysf2dmrUpdates,
    DMR2YSF: {
      Enable: d2y.enable ? '1' : '0',
      DefaultTG: String(Math.max(1, Math.min(16777215, Math.round(Number(d2y.defaultTG ?? 70001))))),
      YSFStartupHost: sanitizeIniString(d2y.ysfStartupHost ?? 'US-AmericaLink', 64),
      YSFNetworkAddress: validateHost(d2y.ysfNetworkAddress ?? 'americalink.ysfreflector.de', 'DMR2YSF Reflector address'),
      YSFNetworkPort: String(clampPort(d2y.ysfNetworkPort, 42000)),
      YSFLocalPort: String(clampPort(d2y.ysfLocalPort, 42013)),
    },
    YSF2P25: {
      Enable: y2p.enable ? '1' : '0',
      StartupDstId: String(Math.max(1, Math.min(65535, Math.round(Number(y2p.startupDstId ?? 10200))))),
      P25NetworkAddress: validateHost(y2p.p25NetworkAddress ?? '127.0.0.1', 'YSF2P25 Gateway address'),
      P25NetworkPort: String(clampPort(y2p.p25NetworkPort, 42020)),
      P25LocalPort: String(clampPort(y2p.p25LocalPort, 42014)),
    },
    YSF2NXDN: {
      Enable: y2n.enable ? '1' : '0',
      StartupDstId: String(Math.max(1, Math.min(65535, Math.round(Number(y2n.startupDstId ?? 65000))))),
      NXDNNetworkAddress: validateHost(y2n.nxdnNetworkAddress ?? '127.0.0.1', 'YSF2NXDN Gateway address'),
      NXDNNetworkPort: String(clampPort(y2n.nxdnNetworkPort, 14021)),
      NXDNLocalPort: String(clampPort(y2n.nxdnLocalPort, 42015)),
    },
    DMR2NXDN: {
      Enable: d2n.enable ? '1' : '0',
      DefaultTG: String(Math.max(1, Math.min(16777215, Math.round(Number(d2n.defaultTG ?? 65000))))),
      StartupDstId: String(Math.max(1, Math.min(65535, Math.round(Number(d2n.startupDstId ?? 65000))))),
      NXDNNetworkAddress: validateHost(d2n.nxdnNetworkAddress ?? '127.0.0.1', 'DMR2NXDN Gateway address'),
      NXDNNetworkPort: String(clampPort(d2n.nxdnNetworkPort, 14021)),
      NXDNLocalPort: String(clampPort(d2n.nxdnLocalPort, 14022)),
    },
  };

  const lines = fs.readFileSync(CROSSMODE_INI_PATH, 'utf-8').split(/\r?\n/);
  let currentSection: string | null = null;
  const applied: Record<string, Set<string>> = {};
  for (const sec of Object.keys(updates)) applied[sec] = new Set();
  const output: string[] = [];

  const flushMissing = (sec: string | null) => {
    if (sec && updates[sec]) {
      for (const [k, v] of Object.entries(updates[sec])) {
        if (!applied[sec].has(k)) {
          output.push(`${k}=${v}`);
          applied[sec].add(k);
        }
      }
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      flushMissing(currentSection);
      currentSection = trimmed.slice(1, -1).trim();
      output.push(line);
      continue;
    }
    if (currentSection && updates[currentSection] && line.includes('=') && !trimmed.startsWith('#') && !trimmed.startsWith(';')) {
      const key = line.slice(0, line.indexOf('=')).trim();
      if (key in updates[currentSection]) {
        output.push(`${key}=${updates[currentSection][key]}`);
        applied[currentSection].add(key);
        continue;
      }
    }
    output.push(line);
  }
  flushMissing(currentSection);

  fs.writeFileSync(CROSSMODE_INI_PATH, output.join('\n').replace(/\n*$/, '\n'), 'utf-8');
  return {
    ysf2dmr: Boolean(y2d.enable),
    dmr2ysf: Boolean(d2y.enable),
    ysf2p25: Boolean(y2p.enable),
    ysf2nxdn: Boolean(y2n.enable),
    dmr2nxdn: Boolean(d2n.enable),
  };
}

// ---------------------------------------------------------------------------
// Digital Mode Talkgroup / Reflector Connections (DMR, YSF, D-Star, P25, NXDN)
// ---------------------------------------------------------------------------
const connectionUpdatedAt: Record<DigitalModeId, string | null> = {
  dmr: null,
  ysf: null,
  dstar: null,
  p25: null,
  nxdn: null,
};

function patchIniFilePreservingComments(
  iniPath: string,
  updates: Record<string, Record<string, string>>,
  createIfMissing = false,
) {
  if (!fs.existsSync(iniPath)) {
    if (!createIfMissing) {
      throw new Error(`Configuration file not found: ${path.basename(iniPath)}`);
    }
    const created: string[] = [];
    for (const [sec, kv] of Object.entries(updates)) {
      created.push(`[${sec}]`);
      for (const [k, v] of Object.entries(kv)) {
        created.push(`${k}=${v}`);
      }
      created.push('');
    }
    fs.writeFileSync(iniPath, created.join('\n'), 'utf-8');
    return;
  }

  const lines = fs.readFileSync(iniPath, 'utf-8').split(/\r?\n/);
  let currentSection: string | null = null;
  const applied: Record<string, Set<string>> = {};
  for (const sec of Object.keys(updates)) applied[sec] = new Set();
  const output: string[] = [];

  const flushMissing = (sec: string | null) => {
    if (sec && updates[sec]) {
      for (const [k, v] of Object.entries(updates[sec])) {
        if (!applied[sec].has(k)) {
          output.push(`${k}=${v}`);
          applied[sec].add(k);
        }
      }
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      flushMissing(currentSection);
      currentSection = trimmed.slice(1, -1).trim();
      output.push(line);
      continue;
    }
    if (
      currentSection &&
      updates[currentSection] &&
      line.includes('=') &&
      !trimmed.startsWith('#') &&
      !trimmed.startsWith(';')
    ) {
      const key = line.slice(0, line.indexOf('=')).trim();
      if (key in updates[currentSection]) {
        output.push(`${key}=${updates[currentSection][key]}`);
        applied[currentSection].add(key);
        continue;
      }
    }
    output.push(line);
  }
  flushMissing(currentSection);

  for (const [sec, kv] of Object.entries(updates)) {
    if (applied[sec].size === 0) {
      output.push('', `[${sec}]`);
      for (const [k, v] of Object.entries(kv)) {
        output.push(`${k}=${v}`);
      }
    }
  }

  fs.writeFileSync(iniPath, output.join('\n').replace(/\n*$/, '\n'), 'utf-8');
}

function parseDmrOptionsLink(optionsRaw: string): { target: string; slot: 1 | 2 } | null {
  const m = optionsRaw.match(/(?:^|;)\s*TS([12])_1=(\d{1,8})\s*(?:;|$)/i);
  if (!m) return null;
  return {
    slot: m[1] === '1' ? 1 : 2,
    target: m[2],
  };
}

function updateDmrOptionsLink(existingOptions: string, tg: number | null, slot: 1 | 2): string {
  const tokens = existingOptions
    .split(';')
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^TS[12]_1=/i.test(t));
  if (tg !== null) {
    tokens.push(`TS${slot}_1=${tg}`);
  }
  return tokens.length > 0 ? `${tokens.join(';')};` : '';
}

async function isUnitRunningSafe(unit: string): Promise<boolean> {
  if (MOCK_MODE) {
    if (unit === MMDVM_SERVICE) return mockRunning;
    if (unit === 'ysfgateway.service') return Boolean(mockYsfServices.ysfgateway);
    if (unit === 'ysfparrot.service') return Boolean(mockYsfServices.ysfparrot);
    if (unit === 'dgidgateway.service') return Boolean(mockYsfServices.dgidgateway);
    if (unit in mockExtraServices) return Boolean(mockExtraServices[unit]);
    return mockRunning;
  }
  try {
    const result = await querySystemdUnit(unit);
    return result.running;
  } catch {
    return false;
  }
}

async function restartUnitIfAvailable(unit: string): Promise<void> {
  if (MOCK_MODE) return;
  try {
    await runSystemctlControl('restart', unit);
  } catch {
    // Allow saving target even if the gateway service is not installed/running yet
  }
}

async function readModeConnections() {
  const cfgDir = path.dirname(MMDVM_INI_PATH);
  const ysfIniPath = path.join(cfgDir, 'YSFGateway.ini');
  const p25IniPath = path.join(cfgDir, 'P25Gateway.ini');
  const nxdnIniPath = path.join(cfgDir, 'NXDNGateway.ini');
  const dstarIniPath = path.join(cfgDir, 'DStarReflector.ini');

  const readSectionKey = (filePath: string, section: string, key: string): string => {
    if (!fs.existsSync(filePath)) return '';
    const parsed = parseIniToSections(fs.readFileSync(filePath, 'utf-8'));
    return (parsed[section]?.[key] || '').trim();
  };

  const mmdvmSections = fs.existsSync(MMDVM_INI_PATH)
    ? parseIniToSections(fs.readFileSync(MMDVM_INI_PATH, 'utf-8'))
    : {};
  const dmrOptions = (mmdvmSections['DMR Network']?.['Options'] || '').trim();
  const dmrLink = parseDmrOptionsLink(dmrOptions);
  const defaultSlot: 1 | 2 = (mmdvmSections['General']?.['Duplex'] || '0').trim() === '1' ? 1 : 2;

  const ysfTarget = readSectionKey(ysfIniPath, 'Network', 'Startup');
  const p25Target = readSectionKey(p25IniPath, 'Network', 'Startup');
  const nxdnTarget = readSectionKey(nxdnIniPath, 'Network', 'Startup');
  const dstarTarget = readSectionKey(dstarIniPath, 'Network', 'Startup');

  const [mmdvmRunning, ysfRunning, p25Running, nxdnRunning] = await Promise.all([
    isUnitRunningSafe(MMDVM_SERVICE),
    isUnitRunningSafe('ysfgateway.service'),
    isUnitRunningSafe('p25gateway.service'),
    isUnitRunningSafe('nxdngateway.service'),
  ]);

  return {
    modes: {
      dmr: {
        mode: 'dmr' as const,
        label: 'DMR',
        target: dmrLink?.target || '',
        connected: Boolean(dmrLink),
        slot: dmrLink?.slot ?? defaultSlot,
        service: MMDVM_SERVICE,
        serviceRunning: mmdvmRunning,
        configFile: path.basename(MMDVM_INI_PATH),
        updatedAt: connectionUpdatedAt.dmr,
      },
      ysf: {
        mode: 'ysf' as const,
        label: 'YSF',
        target: ysfTarget,
        connected: ysfTarget.length > 0,
        service: 'ysfgateway.service',
        serviceRunning: ysfRunning,
        configFile: 'YSFGateway.ini',
        updatedAt: connectionUpdatedAt.ysf,
      },
      dstar: {
        mode: 'dstar' as const,
        label: 'D-Star',
        target: dstarTarget,
        connected: dstarTarget.length > 0,
        service: MMDVM_SERVICE,
        serviceRunning: mmdvmRunning,
        configFile: 'DStarReflector.ini',
        updatedAt: connectionUpdatedAt.dstar,
      },
      p25: {
        mode: 'p25' as const,
        label: 'P25',
        target: p25Target,
        connected: p25Target.length > 0,
        service: 'p25gateway.service',
        serviceRunning: p25Running,
        configFile: 'P25Gateway.ini',
        updatedAt: connectionUpdatedAt.p25,
      },
      nxdn: {
        mode: 'nxdn' as const,
        label: 'NXDN',
        target: nxdnTarget,
        connected: nxdnTarget.length > 0,
        service: 'nxdngateway.service',
        serviceRunning: nxdnRunning,
        configFile: 'NXDNGateway.ini',
        updatedAt: connectionUpdatedAt.nxdn,
      },
    },
    mockMode: MOCK_MODE,
  };
}

async function applyModeConnection(mode: DigitalModeId, rawTarget: string | null, rawSlot?: unknown) {
  const cfgDir = path.dirname(MMDVM_INI_PATH);
  const ts = formatMmdvmTimestamp();

  if (mode === 'dmr') {
    const slot: 1 | 2 = Number(rawSlot) === 1 ? 1 : 2;
    const dmrgwPath = path.join(cfgDir, 'DMRGateway.ini');
    const mmdvmSections = fs.existsSync(MMDVM_INI_PATH)
      ? parseIniToSections(fs.readFileSync(MMDVM_INI_PATH, 'utf-8'))
      : {};
    const dmrgwSections = fs.existsSync(dmrgwPath)
      ? parseIniToSections(fs.readFileSync(dmrgwPath, 'utf-8'))
      : {};
    const existingOptions = (
      mmdvmSections['DMR Network']?.['Options'] ||
      dmrgwSections['DMR Network 1']?.['Options'] ||
      ''
    ).trim();

    if (rawTarget === null) {
      const nextOptions = updateDmrOptionsLink(existingOptions, null, slot);
      patchIniFilePreservingComments(MMDVM_INI_PATH, { 'DMR Network': { Options: nextOptions } });
      if (fs.existsSync(dmrgwPath)) {
        patchIniFilePreservingComments(dmrgwPath, { 'DMR Network 1': { Options: nextOptions } });
        await restartUnitIfAvailable('dmrgateway.service');
      }
      await restartUnitIfAvailable(MMDVM_SERVICE);
      connectionUpdatedAt.dmr = new Date().toISOString();
      if (MOCK_MODE) {
        appendLogLineAndBroadcast(`M: ${ts} DMR Slot ${slot}, unlinked static talkgroup (Options cleared)`);
      }
      return { message: 'Unlinked DMR static talkgroup.' };
    }

    const cleaned = sanitizeIniString(rawTarget, 12);
    if (!/^\d+$/.test(cleaned)) {
      throw new Error('DMR Talkgroup must be a numeric TG ID (1–16777215).');
    }
    const tgNum = Number.parseInt(cleaned, 10);
    if (!Number.isInteger(tgNum) || tgNum < 1 || tgNum > 16777215) {
      throw new Error('DMR Talkgroup must be between 1 and 16777215.');
    }
    const nextOptions = updateDmrOptionsLink(existingOptions, tgNum, slot);
    patchIniFilePreservingComments(MMDVM_INI_PATH, { 'DMR Network': { Options: nextOptions } });
    if (fs.existsSync(dmrgwPath)) {
      patchIniFilePreservingComments(dmrgwPath, { 'DMR Network 1': { Options: nextOptions } });
      await restartUnitIfAvailable('dmrgateway.service');
    }
    await restartUnitIfAvailable(MMDVM_SERVICE);
    connectionUpdatedAt.dmr = new Date().toISOString();
    if (MOCK_MODE) {
      appendLogLineAndBroadcast(`M: ${ts} DMR Slot ${slot}, linked static talkgroup TG ${tgNum} via DMRGateway`);
    }
    return { message: `Linked DMR Slot ${slot} to TG ${tgNum}.` };
  }

  if (mode === 'ysf') {
    const ysfPath = path.join(cfgDir, 'YSFGateway.ini');
    if (rawTarget === null) {
      patchIniFilePreservingComments(ysfPath, { Network: { Startup: '', Revert: '0' } });
      await restartUnitIfAvailable('ysfgateway.service');
      connectionUpdatedAt.ysf = new Date().toISOString();
      if (MOCK_MODE) {
        appendLogLineAndBroadcast(`M: ${ts} YSFGateway, unlinked from YSF reflector`);
      }
      return { message: 'Unlinked YSF reflector.' };
    }
    const room = sanitizeIniString(rawTarget, 32);
    if (!YSF_ROOM_RE.test(room)) {
      throw new Error('YSF room/reflector must be 1–32 characters (letters, digits, spaces, ., _, -).');
    }
    const ysfPatch: Record<string, Record<string, string>> = {
      Network: { Startup: room, Revert: '1' },
      'YSF Network': { Enable: '1' },
    };
    const jsonHosts = path.join(cfgDir, 'YSFHosts.json');
    if (fs.existsSync(jsonHosts) && fs.statSync(jsonHosts).size > 20) {
      ysfPatch['YSF Network'].Hosts = jsonHosts;
    }
    patchIniFilePreservingComments(ysfPath, ysfPatch);
    await restartUnitIfAvailable('ysfgateway.service');
    connectionUpdatedAt.ysf = new Date().toISOString();
    if (MOCK_MODE) {
      appendLogLineAndBroadcast(`M: ${ts} YSFGateway, linked to ${room}`);
    }
    return { message: `Linked YSFGateway to ${room}.` };
  }

  if (mode === 'dstar') {
    const dstarPath = path.join(cfgDir, 'DStarReflector.ini');
    if (rawTarget === null) {
      if (fs.existsSync(dstarPath)) {
        patchIniFilePreservingComments(dstarPath, { Network: { Startup: '' } }, true);
      }
      connectionUpdatedAt.dstar = new Date().toISOString();
      if (MOCK_MODE) {
        appendLogLineAndBroadcast(`M: ${ts} D-Star, unlinked reflector`);
      }
      return { message: 'Unlinked D-Star reflector.' };
    }
    const reflector = sanitizeIniString(rawTarget, 10).toUpperCase().replace(/\s+/g, '');
    if (!DSTAR_REFLECTOR_RE.test(reflector)) {
      throw new Error('D-Star reflector must match REF/XRF/DCS/XLX + 3 digits + module letter (e.g. REF030C).');
    }
    patchIniFilePreservingComments(dstarPath, { Network: { Startup: reflector } }, true);
    connectionUpdatedAt.dstar = new Date().toISOString();
    if (MOCK_MODE) {
      appendLogLineAndBroadcast(`M: ${ts} D-Star, linked to reflector ${reflector}`);
    }
    return { message: `Linked D-Star reflector to ${reflector}.` };
  }

  if (mode === 'p25') {
    const p25Path = path.join(cfgDir, 'P25Gateway.ini');
    if (rawTarget === null) {
      patchIniFilePreservingComments(p25Path, { Network: { Startup: '' } });
      await restartUnitIfAvailable('p25gateway.service');
      connectionUpdatedAt.p25 = new Date().toISOString();
      if (MOCK_MODE) {
        appendLogLineAndBroadcast(`M: ${ts} P25Gateway, unlinked from P25 talkgroup`);
      }
      return { message: 'Unlinked P25 talkgroup.' };
    }
    const cleaned = sanitizeIniString(rawTarget, 8);
    if (!/^\d+$/.test(cleaned)) {
      throw new Error('P25 Talkgroup must be a numeric TG ID (1–65535).');
    }
    const tgNum = Number.parseInt(cleaned, 10);
    if (!Number.isInteger(tgNum) || tgNum < 1 || tgNum > 65535) {
      throw new Error('P25 Talkgroup must be between 1 and 65535.');
    }
    patchIniFilePreservingComments(p25Path, { Network: { Startup: String(tgNum) } });
    await restartUnitIfAvailable('p25gateway.service');
    connectionUpdatedAt.p25 = new Date().toISOString();
    if (MOCK_MODE) {
      appendLogLineAndBroadcast(`M: ${ts} P25Gateway, linked to TG ${tgNum}`);
    }
    return { message: `Linked P25Gateway to TG ${tgNum}.` };
  }

  // NXDN
  const nxdnPath = path.join(cfgDir, 'NXDNGateway.ini');
  if (rawTarget === null) {
    patchIniFilePreservingComments(nxdnPath, { Network: { Startup: '' } });
    await restartUnitIfAvailable('nxdngateway.service');
    connectionUpdatedAt.nxdn = new Date().toISOString();
    if (MOCK_MODE) {
      appendLogLineAndBroadcast(`M: ${ts} NXDNGateway, unlinked from NXDN talkgroup`);
    }
    return { message: 'Unlinked NXDN talkgroup.' };
  }
  const cleaned = sanitizeIniString(rawTarget, 8);
  if (!/^\d+$/.test(cleaned)) {
    throw new Error('NXDN Talkgroup must be a numeric TG ID (1–65535).');
  }
  const tgNum = Number.parseInt(cleaned, 10);
  if (!Number.isInteger(tgNum) || tgNum < 1 || tgNum > 65535) {
    throw new Error('NXDN Talkgroup must be between 1 and 65535.');
  }
  patchIniFilePreservingComments(nxdnPath, { Network: { Startup: String(tgNum) } });
  await restartUnitIfAvailable('nxdngateway.service');
  connectionUpdatedAt.nxdn = new Date().toISOString();
  if (MOCK_MODE) {
    appendLogLineAndBroadcast(`M: ${ts} NXDNGateway, linked to TG ${tgNum}`);
  }
  return { message: `Linked NXDNGateway to TG ${tgNum}.` };
}

// ---------------------------------------------------------------------------
// Log File Management, Mock Runtime & SSE Broadcast
// ---------------------------------------------------------------------------
function getTodayLogPath(): string {
  fs.mkdirSync(MMDVM_LOG_DIR, { recursive: true });
  const dateStr = new Date().toISOString().slice(0, 10);
  const dailyPath = path.join(MMDVM_LOG_DIR, `MMDVM-${dateStr}.log`);
  if (fs.existsSync(dailyPath) && fs.statSync(dailyPath).size > 0) {
    return dailyPath;
  }
  if (fs.existsSync(MMDVM_STDOUT_LOG) && fs.statSync(MMDVM_STDOUT_LOG).size > 0) {
    return MMDVM_STDOUT_LOG;
  }
  return dailyPath;
}

function formatMmdvmTimestamp(date = new Date()): string {
  const iso = date.toISOString(); // 2026-12-09T23:00:01.123Z
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}

let mockRunning = true;
let mockStartedAt = Date.now();
let activeTransmission: HeardEntry | null = null;
const sseClients = new Set<Response>();

function broadcastSse(payload: unknown) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

function appendLogLineAndBroadcast(line: string) {
  const logPath = getTodayLogPath();
  fs.appendFileSync(logPath, `${line}\n`, 'utf-8');
  const parsed = parseMmdvmLine(line);
  if (parsed) {
    if (parsed.status === 'transmitting') {
      activeTransmission = parsed;
    } else if (activeTransmission && activeTransmission.callsign === parsed.callsign) {
      activeTransmission = null;
    }
  }
  broadcastSse({
    type: 'line',
    rawLine: line,
    entry: parsed,
    activeTransmission,
  });
}

function readRecentEntries(limit = 100) {
  const logPath = getTodayLogPath();
  if (!fs.existsSync(logPath)) {
    return { entries: [] as HeardEntry[], rawLines: [] as string[], activeTransmission: null as HeardEntry | null };
  }
  const rawAll = fs.readFileSync(logPath, 'utf-8').split(/\r?\n/).filter(Boolean);
  const entries: HeardEntry[] = [];
  let active: HeardEntry | null = null;

  for (const line of rawAll.slice(-800)) {
    const parsed = parseMmdvmLine(line);
    if (!parsed) continue;
    if (parsed.status === 'transmitting') {
      active = parsed;
    } else {
      entries.push(parsed);
      if (active && active.callsign === parsed.callsign) {
        active = null;
      }
    }
  }
  entries.reverse();
  return {
    entries: entries.slice(0, limit),
    rawLines: rawAll.slice(-150),
    activeTransmission: active ?? activeTransmission,
  };
}

async function getServiceStatus() {
  if (MOCK_MODE) {
    return {
      program: MMDVM_SERVICE,
      state: mockRunning ? 'RUNNING' : 'STOPPED',
      running: mockRunning,
      uptimeSeconds: mockRunning ? Math.floor((Date.now() - mockStartedAt) / 1000) : 0,
      mockMode: true,
      logFile: getTodayLogPath(),
      iniPath: MMDVM_INI_PATH,
      activeTransmission,
    };
  }
  try {
    const result = await querySystemdUnit(MMDVM_SERVICE);
    return {
      program: MMDVM_SERVICE,
      state: result.state,
      running: result.running,
      rawStatus: result.rawStatus,
      mockMode: false,
      logFile: getTodayLogPath(),
      iniPath: MMDVM_INI_PATH,
      activeTransmission,
    };
  } catch {
    return {
      program: MMDVM_SERVICE,
      state: 'UNAVAILABLE',
      running: false,
      rawStatus: 'systemctl not found (set MOCK_MODE=true for local simulation)',
      mockMode: false,
      logFile: getTodayLogPath(),
      iniPath: MMDVM_INI_PATH,
      activeTransmission: null,
    };
  }
}

// ---------------------------------------------------------------------------
// Controller-Agent (Push/Pull) Fleet Architecture Engine
// ---------------------------------------------------------------------------
type FleetRole = 'standalone' | 'controller' | 'agent';
type FleetCommandType = 'ping' | 'service_action' | 'tg_connect' | 'tg_disconnect' | 'config_sync';
type FleetCommandStatus = 'queued' | 'dispatched' | 'completed' | 'failed' | 'rejected';

const ALLOWED_FLEET_ROLES = new Set<string>(['standalone', 'controller', 'agent']);
const ALLOWED_FLEET_COMMANDS = new Set<string>(['ping', 'service_action', 'tg_connect', 'tg_disconnect', 'config_sync']);

interface AgentPermissions {
  allowServiceControl: boolean;
  allowTgControl: boolean;
  allowConfigPush: boolean;
}

interface StoredAgentRecord {
  id: string;
  name: string;
  notes: string;
  tokenHash: string;
  tokenPrefix: string;
  createdAt: string;
  lastSeenAt: string | null;
  pollIntervalSec: number;
  telemetry: Record<string, unknown> | null;
}

interface StoredFleetCommand {
  id: string;
  agentId: string;
  agentName: string;
  type: FleetCommandType;
  payload: Record<string, unknown>;
  status: FleetCommandStatus;
  result: string | null;
  createdAt: string;
  dispatchedAt: string | null;
  completedAt: string | null;
}

interface StoredFleetAudit {
  id: string;
  timestamp: string;
  actor: 'controller' | 'agent';
  agentName: string;
  summary: string;
  outcome: 'ok' | 'warn' | 'error';
}

interface FleetStore {
  role: FleetRole;
  controller: {
    agents: StoredAgentRecord[];
    commands: StoredFleetCommand[];
  };
  agent: {
    controllerUrl: string;
    agentName: string;
    token: string;
    tokenPrefix: string;
    pollIntervalSec: number;
    permissions: AgentPermissions;
  };
  auditLog: StoredFleetAudit[];
}

interface CommandAck {
  id: string;
  status: 'completed' | 'failed' | 'rejected';
  result: string;
  completedAt: string;
}

const agentRuntime = {
  syncState: 'idle' as 'idle' | 'syncing' | 'connected' | 'error',
  lastSyncAt: null as string | null,
  lastAttemptMs: 0,
  lastError: null as string | null,
  controllerTime: null as string | null,
  commandsExecuted: 0,
  pendingAcks: [] as CommandAck[],
  inFlight: false,
};

function defaultFleetStore(): FleetStore {
  return {
    role: 'standalone',
    controller: { agents: [], commands: [] },
    agent: {
      controllerUrl: '',
      agentName: os.hostname().slice(0, 48) || 'multistar-agent',
      token: '',
      tokenPrefix: '',
      pollIntervalSec: 15,
      permissions: {
        allowServiceControl: true,
        allowTgControl: true,
        allowConfigPush: false,
      },
    },
    auditLog: [],
  };
}

function loadFleetStore(): FleetStore {
  const base = defaultFleetStore();
  if (!fs.existsSync(FLEET_CONFIG_PATH)) return base;
  try {
    const parsed = JSON.parse(fs.readFileSync(FLEET_CONFIG_PATH, 'utf-8')) as Partial<FleetStore>;
    const role: FleetRole = ALLOWED_FLEET_ROLES.has(String(parsed.role || ''))
      ? (parsed.role as FleetRole)
      : 'standalone';
    return {
      role,
      controller: {
        agents: Array.isArray(parsed.controller?.agents) ? parsed.controller.agents : [],
        commands: Array.isArray(parsed.controller?.commands) ? parsed.controller.commands : [],
      },
      agent: {
        controllerUrl: typeof parsed.agent?.controllerUrl === 'string' ? parsed.agent.controllerUrl : '',
        agentName:
          typeof parsed.agent?.agentName === 'string' && parsed.agent.agentName.trim()
            ? parsed.agent.agentName.trim().slice(0, 48)
            : base.agent.agentName,
        token: typeof parsed.agent?.token === 'string' ? parsed.agent.token : '',
        tokenPrefix: typeof parsed.agent?.tokenPrefix === 'string' ? parsed.agent.tokenPrefix : '',
        pollIntervalSec: Math.max(5, Math.min(300, Math.round(Number(parsed.agent?.pollIntervalSec ?? 15)) || 15)),
        permissions: {
          allowServiceControl: parsed.agent?.permissions?.allowServiceControl !== false,
          allowTgControl: parsed.agent?.permissions?.allowTgControl !== false,
          allowConfigPush: Boolean(parsed.agent?.permissions?.allowConfigPush),
        },
      },
      auditLog: Array.isArray(parsed.auditLog) ? parsed.auditLog.slice(0, 60) : [],
    };
  } catch {
    return base;
  }
}

function saveFleetStore(store: FleetStore) {
  fs.mkdirSync(path.dirname(FLEET_CONFIG_PATH), { recursive: true });
  const tmpPath = `${FLEET_CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, FLEET_CONFIG_PATH);
}

function hashPairingToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function constantTimeTokenMatches(rawToken: string, expectedHexHash: string): boolean {
  if (!rawToken || !expectedHexHash || expectedHexHash.length !== 64) return false;
  const incoming = Buffer.from(hashPairingToken(rawToken), 'hex');
  const expected = Buffer.from(expectedHexHash, 'hex');
  if (incoming.length !== expected.length) return false;
  return crypto.timingSafeEqual(incoming, expected);
}

function generatePairingToken(): { token: string; hash: string; prefix: string } {
  const token = `msc_${crypto.randomBytes(28).toString('base64url')}`;
  return {
    token,
    hash: hashPairingToken(token),
    prefix: token.slice(0, 12),
  };
}

function validateControllerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Controller URL must be a valid http:// or https:// address.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Controller URL must use http:// or https://.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host.startsWith('fe80:')
  ) {
    throw new Error('Controller URL points to a blocked link-local or metadata host.');
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`.replace(/\/+$/, '');
}

function appendFleetAudit(
  store: FleetStore,
  actor: 'controller' | 'agent',
  agentName: string,
  summary: string,
  outcome: 'ok' | 'warn' | 'error' = 'ok',
) {
  store.auditLog.unshift({
    id: `aud_${crypto.randomBytes(6).toString('hex')}`,
    timestamp: new Date().toISOString(),
    actor,
    agentName: agentName.slice(0, 64),
    summary: summary.slice(0, 220),
    outcome,
  });
  store.auditLog = store.auditLog.slice(0, 60);
}

function isAgentOnline(agent: StoredAgentRecord): boolean {
  if (!agent.lastSeenAt) return false;
  const ageSec = (Date.now() - Date.parse(agent.lastSeenAt)) / 1000;
  const threshold = Math.max(45, (agent.pollIntervalSec || 15) * 3);
  return Number.isFinite(ageSec) && ageSec <= threshold;
}

function buildFleetStatusResponse(store: FleetStore) {
  return {
    role: store.role,
    hostname: os.hostname(),
    mockMode: MOCK_MODE,
    controller: {
      agents: store.controller.agents.map((a) => ({
        id: a.id,
        name: a.name,
        notes: a.notes,
        tokenPrefix: a.tokenPrefix,
        createdAt: a.createdAt,
        lastSeenAt: a.lastSeenAt,
        pollIntervalSec: a.pollIntervalSec,
        online: isAgentOnline(a),
        queuedCommandCount: store.controller.commands.filter(
          (c) => c.agentId === a.id && (c.status === 'queued' || c.status === 'dispatched'),
        ).length,
        telemetry: a.telemetry,
      })),
      commands: store.controller.commands.slice(0, 80),
    },
    agent: {
      controllerUrl: store.agent.controllerUrl,
      agentName: store.agent.agentName,
      hasToken: store.agent.token.length > 0,
      tokenPrefix: store.agent.tokenPrefix,
      pollIntervalSec: store.agent.pollIntervalSec,
      permissions: store.agent.permissions,
      syncState: agentRuntime.syncState,
      lastSyncAt: agentRuntime.lastSyncAt,
      lastError: agentRuntime.lastError,
      controllerTime: agentRuntime.controllerTime,
      commandsExecuted: agentRuntime.commandsExecuted,
    },
    auditLog: store.auditLog,
  };
}

async function performLocalServiceAction(action: 'start' | 'stop' | 'restart') {
  if (MOCK_MODE) {
    if (action === 'start') {
      mockRunning = true;
      mockStartedAt = Date.now();
      appendLogLineAndBroadcast(`I: ${formatMmdvmTimestamp()} systemctl start ${MMDVM_SERVICE}: started (MOCK_MODE)`);
    } else if (action === 'stop') {
      mockRunning = false;
      activeTransmission = null;
      appendLogLineAndBroadcast(`I: ${formatMmdvmTimestamp()} systemctl stop ${MMDVM_SERVICE}: stopped (MOCK_MODE)`);
    } else {
      mockRunning = true;
      mockStartedAt = Date.now();
      activeTransmission = null;
      appendLogLineAndBroadcast(`I: ${formatMmdvmTimestamp()} systemctl restart ${MMDVM_SERVICE}: restarted (MOCK_MODE)`);
    }
    const status = await getServiceStatus();
    broadcastSse({ type: 'heartbeat', status });
    return { status, output: '' };
  }
  const output = await runSystemctlControl(action, MMDVM_SERVICE);
  const status = await getServiceStatus();
  broadcastSse({ type: 'heartbeat', status });
  return { status, output };
}

async function buildLocalTelemetrySnapshot(permissions: AgentPermissions) {
  const cfg = readConfigFromDisk();
  const status = await getServiceStatus();
  const connRes = await readModeConnections();
  const recent = readRecentEntries(10);
  const activeModes = [
    cfg.modes.dmr && 'DMR',
    cfg.modes.ysf && 'YSF',
    cfg.modes.dstar && 'D-Star',
    cfg.modes.p25 && 'P25',
    cfg.modes.nxdn && 'NXDN',
  ].filter(Boolean) as string[];

  return {
    hostname: os.hostname(),
    platform: `${process.platform} ${process.arch}`,
    callsign: cfg.callsign,
    dmrId: cfg.dmrId,
    rxFrequency: cfg.rxFrequency,
    txFrequency: cfg.txFrequency,
    duplex: cfg.duplex,
    uartPort: cfg.modem.uartPort,
    display: cfg.display,
    serviceRunning: status.running,
    serviceState: status.state,
    uptimeSeconds: status.uptimeSeconds ?? 0,
    activeModes,
    connections: {
      dmr: { target: connRes.modes.dmr.target, connected: connRes.modes.dmr.connected, slot: connRes.modes.dmr.slot },
      ysf: { target: connRes.modes.ysf.target, connected: connRes.modes.ysf.connected },
      dstar: { target: connRes.modes.dstar.target, connected: connRes.modes.dstar.connected },
      p25: { target: connRes.modes.p25.target, connected: connRes.modes.p25.connected },
      nxdn: { target: connRes.modes.nxdn.target, connected: connRes.modes.nxdn.connected },
    },
    activeTransmission: status.activeTransmission,
    recentHeard: recent.entries.slice(0, 8),
    permissions,
    capturedAt: new Date().toISOString(),
  };
}

async function executePulledCommandLocally(
  cmd: { id: string; type: FleetCommandType; payload: Record<string, unknown> },
  permissions: AgentPermissions,
): Promise<CommandAck> {
  const completedAt = new Date().toISOString();
  try {
    if (cmd.type === 'ping') {
      return { id: cmd.id, status: 'completed', result: 'Pong · telemetry refreshed', completedAt };
    }
    if (cmd.type === 'service_action') {
      if (!permissions.allowServiceControl) {
        return {
          id: cmd.id,
          status: 'rejected',
          result: 'Blocked by local Agent permission (allowServiceControl=false)',
          completedAt,
        };
      }
      const action = String(cmd.payload?.action || '').toLowerCase();
      if (!ALLOWED_ACTIONS.has(action)) {
        return { id: cmd.id, status: 'failed', result: 'Unsupported service action', completedAt };
      }
      await performLocalServiceAction(action as 'start' | 'stop' | 'restart');
      return { id: cmd.id, status: 'completed', result: `MMDVMHost ${action} completed`, completedAt };
    }
    if (cmd.type === 'tg_connect') {
      if (!permissions.allowTgControl) {
        return {
          id: cmd.id,
          status: 'rejected',
          result: 'Blocked by local Agent permission (allowTgControl=false)',
          completedAt,
        };
      }
      const mode = String(cmd.payload?.mode || '').toLowerCase();
      if (!ALLOWED_DIGITAL_MODE_SET.has(mode)) {
        return { id: cmd.id, status: 'failed', result: 'Unsupported digital mode', completedAt };
      }
      const target = String(cmd.payload?.target || '').trim();
      const outcome = await applyModeConnection(mode as DigitalModeId, target, cmd.payload?.slot);
      return { id: cmd.id, status: 'completed', result: outcome.message, completedAt };
    }
    if (cmd.type === 'tg_disconnect') {
      if (!permissions.allowTgControl) {
        return {
          id: cmd.id,
          status: 'rejected',
          result: 'Blocked by local Agent permission (allowTgControl=false)',
          completedAt,
        };
      }
      const mode = String(cmd.payload?.mode || '').toLowerCase();
      if (!ALLOWED_DIGITAL_MODE_SET.has(mode)) {
        return { id: cmd.id, status: 'failed', result: 'Unsupported digital mode', completedAt };
      }
      const outcome = await applyModeConnection(mode as DigitalModeId, null, cmd.payload?.slot);
      return { id: cmd.id, status: 'completed', result: outcome.message, completedAt };
    }
    if (cmd.type === 'config_sync') {
      if (!permissions.allowConfigPush) {
        return {
          id: cmd.id,
          status: 'rejected',
          result: 'Blocked by local Agent permission (allowConfigPush=false)',
          completedAt,
        };
      }
      const current = readConfigFromDisk();
      const patch = (cmd.payload || {}) as Record<string, unknown>;
      const merged = {
        ...current,
        callsign: typeof patch.callsign === 'string' && patch.callsign.trim() ? patch.callsign : current.callsign,
        dmrId: Number.isInteger(Number(patch.dmrId)) && Number(patch.dmrId) > 0 ? Number(patch.dmrId) : current.dmrId,
        dmrColorCode:
          Number.isInteger(Number(patch.dmrColorCode)) ? Number(patch.dmrColorCode) : current.dmrColorCode,
        modes:
          patch.modes && typeof patch.modes === 'object'
            ? { ...current.modes, ...(patch.modes as Record<string, boolean>) }
            : current.modes,
      };
      validateAndWriteConfig(merged);
      await performLocalServiceAction('restart');
      return {
        id: cmd.id,
        status: 'completed',
        result: `Applied Controller config snapshot (Callsign=${merged.callsign}) & restarted MMDVMHost`,
        completedAt,
      };
    }
    return { id: cmd.id, status: 'failed', result: 'Unknown command type', completedAt };
  } catch (err) {
    return {
      id: cmd.id,
      status: 'failed',
      result: err instanceof Error ? err.message : 'Command execution failed',
      completedAt,
    };
  }
}

async function runAgentPushPullCycle(): Promise<{ ok: boolean; error?: string; pulledCount: number }> {
  if (agentRuntime.inFlight) {
    return { ok: true, pulledCount: 0 };
  }
  const store = loadFleetStore();
  if (store.role !== 'agent') {
    agentRuntime.syncState = 'idle';
    return { ok: false, error: 'Host role is not set to Agent.', pulledCount: 0 };
  }
  if (!store.agent.controllerUrl || !store.agent.token) {
    agentRuntime.syncState = 'idle';
    agentRuntime.lastError = 'Controller URL and pairing token are required.';
    return { ok: false, error: agentRuntime.lastError, pulledCount: 0 };
  }

  let safeUrl: string;
  try {
    safeUrl = validateControllerUrl(store.agent.controllerUrl);
  } catch (err) {
    agentRuntime.syncState = 'error';
    agentRuntime.lastError = err instanceof Error ? err.message : 'Invalid Controller URL';
    return { ok: false, error: agentRuntime.lastError, pulledCount: 0 };
  }

  agentRuntime.inFlight = true;
  agentRuntime.syncState = 'syncing';
  agentRuntime.lastAttemptMs = Date.now();

  try {
    const telemetry = await buildLocalTelemetrySnapshot(store.agent.permissions);
    const acksToSend = [...agentRuntime.pendingAcks];
    const response = await fetch(`${safeUrl}/api/fleet/push-pull`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${store.agent.token}`,
      },
      body: JSON.stringify({
        agentName: store.agent.agentName,
        pollIntervalSec: store.agent.pollIntervalSec,
        telemetry,
        commandAcks: acksToSend,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(String(data.detail || `Controller returned HTTP ${response.status}`));
    }

    // Clear sent acks once Controller accepted them
    if (acksToSend.length > 0) {
      const sentIds = new Set(acksToSend.map((a) => a.id));
      agentRuntime.pendingAcks = agentRuntime.pendingAcks.filter((a) => !sentIds.has(a.id));
    }

    agentRuntime.syncState = 'connected';
    agentRuntime.lastSyncAt = new Date().toISOString();
    agentRuntime.lastError = null;
    agentRuntime.controllerTime = typeof data.controllerTime === 'string' ? data.controllerTime : null;

    const pulled = Array.isArray(data.commands) ? data.commands : [];
    const freshAcks: CommandAck[] = [];
    for (const rawCmd of pulled) {
      const cmd = rawCmd as { id?: string; type?: string; payload?: Record<string, unknown> };
      if (!cmd.id || !cmd.type || !ALLOWED_FLEET_COMMANDS.has(cmd.type)) continue;
      const ack = await executePulledCommandLocally(
        { id: cmd.id, type: cmd.type as FleetCommandType, payload: cmd.payload || {} },
        store.agent.permissions,
      );
      freshAcks.push(ack);
      agentRuntime.commandsExecuted += 1;
      appendFleetAudit(
        store,
        'agent',
        store.agent.agentName,
        `Executed ${cmd.type}: ${ack.result}`,
        ack.status === 'completed' ? 'ok' : ack.status === 'rejected' ? 'warn' : 'error',
      );
    }

    if (freshAcks.length > 0) {
      agentRuntime.pendingAcks.push(...freshAcks);
      saveFleetStore(store);

      // Immediately push updated telemetry & command receipts back to Controller
      try {
        const refreshedTelemetry = await buildLocalTelemetrySnapshot(store.agent.permissions);
        const followUp = await fetch(`${safeUrl}/api/fleet/push-pull`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${store.agent.token}`,
          },
          body: JSON.stringify({
            agentName: store.agent.agentName,
            pollIntervalSec: store.agent.pollIntervalSec,
            telemetry: refreshedTelemetry,
            commandAcks: freshAcks,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (followUp.ok) {
          const ackIds = new Set(freshAcks.map((a) => a.id));
          agentRuntime.pendingAcks = agentRuntime.pendingAcks.filter((a) => !ackIds.has(a.id));
          agentRuntime.lastSyncAt = new Date().toISOString();
        }
      } catch {
        // Keep acks queued for the next periodic sync cycle
      }
    }

    return { ok: true, pulledCount: pulled.length };
  } catch (err) {
    agentRuntime.syncState = 'error';
    agentRuntime.lastError = err instanceof Error ? err.message : 'Unable to reach Controller';
    return { ok: false, error: agentRuntime.lastError, pulledCount: 0 };
  } finally {
    agentRuntime.inFlight = false;
  }
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '256kb' }));

  const authFilePath = path.resolve(
    ROOT_DIR,
    process.env.MULTISTAR_AUTH_FILE || path.join(path.dirname(MMDVM_INI_PATH), '.multistar-auth.json'),
  );
  const authManager = new ExpressAuthManager(authFilePath);

  const isHttpsRequest = (req: Request): boolean => {
    const fwd = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    return fwd === 'https' || req.secure || req.protocol === 'https';
  };

  const getClientIp = (req: Request): string => {
    const fwd = String(req.headers['x-forwarded-for'] || '')
      .split(',')[0]
      .trim();
    return fwd || req.ip || req.socket.remoteAddress || 'unknown';
  };

  const PUBLIC_API_PATHS = new Set<string>([
    '/api/auth/status',
    '/api/auth/setup',
    '/api/auth/login',
    '/api/auth/logout',
    '/api/fleet/push-pull',
  ]);

  app.get('/api/auth/status', (req: Request, res: Response) => {
    res.json(authManager.getStatus(req.headers.authorization, isHttpsRequest(req)));
  });

  app.post('/api/auth/setup', (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      res.json(authManager.setupAdmin(body.username ?? 'admin', body.password ?? ''));
    } catch (err) {
      const status = err instanceof AuthHttpError ? err.statusCode : 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Unable to create admin account.' });
    }
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      res.json(authManager.login(body.username ?? '', body.password ?? '', getClientIp(req)));
    } catch (err) {
      const status = err instanceof AuthHttpError ? err.statusCode : 401;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Invalid username or password.' });
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    res.json(authManager.logout(req.headers.authorization));
  });

  app.post('/api/auth/change-password', (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      res.json(
        authManager.changePassword(
          req.headers.authorization,
          body.currentPassword ?? '',
          body.newPassword ?? '',
          body.username,
        ),
      );
    } catch (err) {
      const status = err instanceof AuthHttpError ? err.statusCode : 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Unable to update credentials.' });
    }
  });

  // Protect all remaining /api/* routes with server-verified Bearer token sessions
  app.use('/api', (req: Request, res: Response, next) => {
    const fullPath = `/api${req.path}`;
    if (req.method === 'OPTIONS' || PUBLIC_API_PATHS.has(fullPath)) {
      next();
      return;
    }
    const session = authManager.verifyBearer(req.headers.authorization);
    if (!session) {
      res.status(401).json({ detail: 'Authentication required.' });
      return;
    }
    next();
  });

  // 0. UDP Multicast Ham Radio Discovery Beacon & Local Fleet Status API (/api/fleet/stream, /api/fleet/nodes, etc.)
  const beaconDaemon = new BeaconDaemon({
    configPath: path.join(path.dirname(MMDVM_INI_PATH), 'node-beacon.json'),
    mmdvmFallbackPath: MMDVM_INI_PATH,
    httpPort: PORT,
    mockMode: MOCK_MODE,
  });
  await beaconDaemon.start();
  beaconDaemon.mountRoutes(app);

  // 1. Service Status
  app.get('/api/status', async (_req: Request, res: Response) => {
    res.json(await getServiceStatus());
  });

  // 2. Recent Last Heard & Raw Log lines
  app.get('/api/logs/recent', (req: Request, res: Response) => {
    const limit = Math.max(1, Math.min(250, Number(req.query.limit) || 100));
    const snapshot = readRecentEntries(limit);
    res.json({
      ...snapshot,
      logFile: getTodayLogPath(),
    });
  });

  // 3. Real-time Server-Sent Events (SSE) Log Stream
  app.get('/api/logs/stream', async (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const snapshot = readRecentEntries(100);
    const status = await getServiceStatus();
    res.write(
      `data: ${JSON.stringify({
        type: 'snapshot',
        entries: snapshot.entries,
        rawLines: snapshot.rawLines,
        activeTransmission: snapshot.activeTransmission,
        status,
      })}\n\n`,
    );

    sseClients.add(res);

    const heartbeat = setInterval(async () => {
      try {
        const currentStatus = await getServiceStatus();
        res.write(`data: ${JSON.stringify({ type: 'heartbeat', status: currentStatus })}\n\n`);
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 8000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  // 4. Read MMDVM.ini
  app.get('/api/config', (_req: Request, res: Response) => {
    try {
      res.json(readConfigFromDisk());
    } catch (err) {
      res.status(404).json({ detail: err instanceof Error ? err.message : 'Unable to read MMDVM.ini' });
    }
  });

  // 5. Write MMDVM.ini
  app.put('/api/config', (req: Request, res: Response) => {
    try {
      validateAndWriteConfig(req.body || {});
      const updated = readConfigFromDisk();
      if (MOCK_MODE) {
        appendLogLineAndBroadcast(
          `I: ${formatMmdvmTimestamp()} Configuration saved to ${path.basename(MMDVM_INI_PATH)} (Callsign=${updated.callsign}, ID=${updated.dmrId})`,
        );
      }
      res.json({ ok: true, config: updated });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Invalid MMDVM.ini configuration' });
    }
  });

  // 5b. Scan attached USB / UART serial modem devices (pure filesystem, no shell commands)
  const readSysfsText = (filePath: string): string | null => {
    try {
      const raw = fs.readFileSync(filePath, 'utf-8').replace(/[\x00-\x1f\x7f]/g, '').trim();
      return raw ? raw.slice(0, 80) : null;
    } catch {
      return null;
    }
  };

  const lookupUsbSysfsMetadata = (devName: string): { manufacturer: string | null; product: string | null } => {
    if (!SERIAL_DEV_NAME_RE.test(devName)) {
      return { manufacturer: null, product: null };
    }
    const sysDevice = path.join('/sys/class/tty', devName, 'device');
    let resolvedSys: string;
    try {
      resolvedSys = fs.realpathSync(sysDevice);
    } catch {
      return { manufacturer: null, product: null };
    }
    const candidates = [path.dirname(resolvedSys), path.dirname(path.dirname(resolvedSys))];
    for (const candidate of candidates) {
      const manufacturer = readSysfsText(path.join(candidate, 'manufacturer'));
      const product = readSysfsText(path.join(candidate, 'product'));
      if (manufacturer || product) {
        return { manufacturer, product };
      }
    }
    return { manufacturer: null, product: null };
  };

  app.get('/api/modem/devices', (_req: Request, res: Response) => {
    const byIdMap = new Map<string, string>();
    const byIdDir = '/dev/serial/by-id';
    let serial0Target: string | null = null;

    try {
      if (fs.existsSync('/dev/serial0')) {
        const resolved = fs.realpathSync('/dev/serial0');
        if (path.dirname(resolved) === '/dev' && SERIAL_DEV_NAME_RE.test(path.basename(resolved))) {
          serial0Target = resolved;
        }
      }
    } catch {
      serial0Target = null;
    }

    try {
      if (fs.existsSync(byIdDir)) {
        for (const name of fs.readdirSync(byIdDir).sort()) {
          const fullById = path.join(byIdDir, name);
          try {
            const resolved = fs.realpathSync(fullById);
            if (path.dirname(resolved) === '/dev' && SERIAL_DEV_NAME_RE.test(path.basename(resolved))) {
              byIdMap.set(resolved, fullById);
            }
          } catch {
            // Skip broken symlinks
          }
        }
      }
    } catch {
      // /dev/serial/by-id unavailable
    }

    const devices: Array<{
      path: string;
      byIdPath: string | null;
      label: string;
      manufacturer: string | null;
      product: string | null;
      accessible: boolean;
      simulated: boolean;
    }> = [];

    try {
      if (fs.existsSync('/dev')) {
        for (const name of fs.readdirSync('/dev').sort()) {
          if (!SERIAL_DEV_NAME_RE.test(name)) continue;
          const devPath = `/dev/${name}`;
          const { manufacturer, product } = lookupUsbSysfsMetadata(name);
          const isPiGpioUart = serial0Target === devPath;
          const byIdPath = byIdMap.get(devPath) ?? (isPiGpioUart ? '/dev/serial0' : null);

          let label: string;
          if (product && manufacturer) {
            label = `${manufacturer} ${product}`;
          } else if (product) {
            label = product;
          } else if (isPiGpioUart) {
            label = `Raspberry Pi GPIO UART (${name} · GPIO 14/15)`;
          } else if (byIdPath) {
            label = path.basename(byIdPath).replace(/^usb-/, '').replace(/_/g, ' ');
          } else if (name === 'ttyAMA10') {
            label = 'Raspberry Pi 5 Debug UART (ttyAMA10 · not GPIO header)';
          } else if (name.startsWith('ttyACM')) {
            label = `USB CDC-ACM Modem (${name})`;
          } else if (name.startsWith('ttyUSB')) {
            label = `USB Serial Adapter (${name})`;
          } else {
            label = `GPIO / UART Serial Device (${name})`;
          }

          let accessible = false;
          try {
            fs.accessSync(devPath, fs.constants.R_OK | fs.constants.W_OK);
            accessible = true;
          } catch {
            accessible = false;
          }

          devices.push({
            path: devPath,
            byIdPath,
            label,
            manufacturer: manufacturer ?? (isPiGpioUart ? 'Raspberry Pi GPIO' : null),
            product: product ?? (isPiGpioUart ? 'PL011 Hardware UART' : null),
            accessible,
            simulated: false,
          });
        }
      }
    } catch {
      // Unable to enumerate /dev
    }

    if (devices.length === 0 && MOCK_MODE) {
      devices.push(
        {
          path: '/dev/ttyACM0',
          byIdPath: '/dev/serial/by-id/usb-STMicroelectronics_MMDVM_HS_ZUMspot-if00',
          label: 'ZUM Radio ZUMspot-USB (Simulated)',
          manufacturer: 'ZUM Radio / STMicroelectronics',
          product: 'ZUMspot-USB ADF7021',
          accessible: true,
          simulated: true,
        },
        {
          path: '/dev/ttyAMA0',
          byIdPath: '/dev/serial0',
          label: 'Raspberry Pi GPIO UART (ttyAMA0 · GPIO 14/15 · Simulated)',
          manufacturer: 'Raspberry Pi GPIO',
          product: 'Generic MMDVM_HS Hat (Simplex / Duplex)',
          accessible: true,
          simulated: true,
        },
      );
    }

    const i2cDevices: Array<{ path: string; accessible: boolean; simulated: boolean }> = [];
    try {
      if (fs.existsSync('/dev')) {
        for (const name of fs.readdirSync('/dev').sort()) {
          if (!/^i2c-\d+$/.test(name)) continue;
          const i2cPath = `/dev/${name}`;
          let accessible = false;
          try {
            fs.accessSync(i2cPath, fs.constants.R_OK | fs.constants.W_OK);
            accessible = true;
          } catch {
            accessible = false;
          }
          i2cDevices.push({ path: i2cPath, accessible, simulated: false });
        }
      }
    } catch {
      // Unable to enumerate /dev/i2c-*
    }

    if (i2cDevices.length === 0 && MOCK_MODE) {
      i2cDevices.push({ path: '/dev/i2c-1', accessible: true, simulated: true });
    }

    res.json({
      devices,
      i2cDevices,
      usbBusMounted: fs.existsSync('/dev/bus/usb'),
      mockMode: MOCK_MODE,
    });
  });

  app.post('/api/modem/probe', async (req: Request, res: Response) => {
    const cfg = readConfigFromDisk();
    const rawPort = typeof req.body?.preferredPort === 'string' ? req.body.preferredPort.trim() : '';
    const rawBaud = Number.parseInt(String(req.body?.preferredBaud ?? ''), 10);
    const preferredPort = rawPort || cfg.modem.uartPort || '/dev/ttyAMA0';
    const preferredBaud = Number.isFinite(rawBaud) && rawBaud >= 9600 ? rawBaud : cfg.modem.uartSpeed || 115200;

    if (MOCK_MODE) {
      res.json({
        ok: true,
        simulated: true,
        detected: {
          port: preferredPort,
          baudRate: preferredBaud,
          protocolVersion: 1,
          firmware: 'MMDVM_HS_Hat-v1.6.1 20230516 14.7456MHz ADF7021 FW by CA6JAU (Simulated)',
        },
        ports: [
          {
            port: preferredPort,
            opened: true,
            responded: true,
            baudRate: preferredBaud,
            protocolVersion: 1,
            firmware: 'MMDVM_HS_Hat-v1.6.1 20230516 14.7456MHz ADF7021 FW by CA6JAU (Simulated)',
            rawBytesHex: 'e0 38 00 01 4d 4d 44 56 4d 5f 48 53',
            error: null,
          },
        ],
        diagnostics: {
          piModel: 'Raspberry Pi 5 Model B Rev 1.0 (Simulated)',
          serial0Target: '/dev/ttyAMA0',
          gpioPins: {
            tool: 'pinctrl',
            lines: [
              '14: a4    -- | hi // GPIO14 = TXD0',
              '15: a4    pu | hi // GPIO15 = RXD0',
            ],
            uartMuxOk: true,
          },
          conflictingServices: [],
          configUart: {
            path: '/boot/firmware/config.txt',
            lines: ['[all]', 'dtoverlay=uart0-pi5', 'dtparam=i2c_arm=on'],
          },
          mmdvmWasPaused: false,
        },
        hints: [`Modem communication verified on ${preferredPort} at ${preferredBaud} baud (Simulated Mock Mode).`],
      });
      return;
    }

    try {
      const { stdout } = await execFileAsync('python3', ['-m', 'backend.modem_probe', '--json'], {
        cwd: ROOT_DIR,
        timeout: 12000,
      });
      res.json(JSON.parse(stdout));
    } catch (err) {
      const e = err as { stdout?: string; message?: string };
      if (e.stdout) {
        try {
          res.json(JSON.parse(e.stdout));
          return;
        } catch {
          // fall through
        }
      }
      res.status(500).json({ detail: e.message || 'Modem firmware probe failed.' });
    }
  });

  // 6. Process Control via systemd / systemctl (start / stop / restart)
  app.post('/api/service/:action', async (req: Request, res: Response) => {
    const action = String(req.params.action || '').toLowerCase();
    if (!ALLOWED_ACTIONS.has(action)) {
      res.status(400).json({ detail: 'Unsupported action. Allowed: start, stop, restart.' });
      return;
    }

    try {
      const { status, output } = await performLocalServiceAction(action as 'start' | 'stop' | 'restart');
      res.json({ ok: true, action, ...(output ? { output } : {}), status });
    } catch (err) {
      res.status(503).json({ detail: err instanceof Error ? err.message : 'systemctl command failed' });
    }
  });

  // 6b. GitHub Self-Update (https://github.com/shawpbx/MultiStar-Console)
  const GITHUB_REPO_URL = 'https://github.com/shawpbx/MultiStar-Console.git';
  const UPDATER_BIN = '/usr/local/sbin/multistarconsole-update';
  const UPDATE_STATE_FILE = path.join(MMDVM_LOG_DIR, 'multistarconsole-update.json');
  const mockUpdateState: {
    status: 'idle' | 'updating' | 'completed' | 'error';
    step: string;
    message: string;
    commit: string | null;
    updatedAt: string | null;
  } = {
    status: 'idle',
    step: 'idle',
    message: '',
    commit: null,
    updatedAt: null,
  };

  const readLocalCommit = async (): Promise<string | null> => {
    const commitFile = path.join(ROOT_DIR, '.git-commit');
    if (fs.existsSync(commitFile)) {
      try {
        const val = fs.readFileSync(commitFile, 'utf-8').trim();
        if (val) return val.slice(0, 12);
      } catch {
        // ignore
      }
    }
    if (fs.existsSync(path.join(ROOT_DIR, '.git'))) {
      try {
        const { stdout } = await execFileAsync('git', ['-C', ROOT_DIR, 'rev-parse', '--short', 'HEAD'], {
          timeout: 3000,
        });
        if (stdout.trim()) return stdout.trim().slice(0, 12);
      } catch {
        // ignore
      }
    }
    return MOCK_MODE ? 'mock-dev' : null;
  };

  const readUpdateState = async (checkRemote = false) => {
    const currentCommit = await readLocalCommit();
    let remoteCommit: string | null = null;
    if (checkRemote) {
      if (MOCK_MODE) {
        remoteCommit = 'latest';
      } else {
        try {
          const { stdout } = await execFileAsync('git', ['ls-remote', GITHUB_REPO_URL, 'HEAD'], { timeout: 6000 });
          const sha = stdout.trim().split(/\s+/)[0];
          if (sha) remoteCommit = sha.slice(0, 7);
        } catch {
          remoteCommit = null;
        }
      }
    }

    if (MOCK_MODE) {
      return {
        status: mockUpdateState.status,
        step: mockUpdateState.step,
        message: mockUpdateState.message,
        currentCommit: mockUpdateState.commit || currentCommit,
        remoteCommit,
        updateAvailable: false,
        repoUrl: GITHUB_REPO_URL,
        updatedAt: mockUpdateState.updatedAt,
        mockMode: true,
      };
    }

    let stored: Record<string, unknown> = {};
    if (fs.existsSync(UPDATE_STATE_FILE)) {
      try {
        stored = JSON.parse(fs.readFileSync(UPDATE_STATE_FILE, 'utf-8'));
      } catch {
        stored = {};
      }
    }
    const updateAvailable = Boolean(
      remoteCommit && currentCommit && !remoteCommit.startsWith(currentCommit) && !currentCommit.startsWith(remoteCommit),
    );
    return {
      status: (stored.status as string) || 'idle',
      step: (stored.step as string) || 'idle',
      message: (stored.message as string) || '',
      currentCommit: currentCommit || (stored.commit as string | null) || null,
      remoteCommit,
      updateAvailable,
      repoUrl: GITHUB_REPO_URL,
      updatedAt: (stored.updatedAt as string | null) || null,
      mockMode: false,
    };
  };

  app.get('/api/system/update', async (req: Request, res: Response) => {
    const check = String(req.query.check || '') === '1' || String(req.query.check || '').toLowerCase() === 'true';
    res.json(await readUpdateState(check));
  });

  app.post('/api/system/update', async (_req: Request, res: Response) => {
    if (MOCK_MODE) {
      if (mockUpdateState.status === 'updating') {
        res.status(409).json({ detail: 'GitHub update is already in progress.' });
        return;
      }
      mockUpdateState.status = 'updating';
      mockUpdateState.step = 'cloning';
      mockUpdateState.message = 'Fetching latest code from github.com/shawpbx/MultiStar-Console (Simulated)...';
      mockUpdateState.updatedAt = new Date().toISOString();

      setTimeout(() => {
        mockUpdateState.step = 'building';
        mockUpdateState.message = 'Building MultiStarConsole web UI (Simulated)...';
        mockUpdateState.updatedAt = new Date().toISOString();
      }, 950);

      setTimeout(() => {
        mockUpdateState.status = 'completed';
        mockUpdateState.step = 'done';
        mockUpdateState.commit = 'main-ok';
        mockUpdateState.message = 'Simulated GitHub update complete (Mock Mode).';
        mockUpdateState.updatedAt = new Date().toISOString();
      }, 2100);

      res.json({ ok: true, state: await readUpdateState(false) });
      return;
    }

    const current = await readUpdateState(false);
    if (current.status === 'updating') {
      res.status(409).json({ detail: 'A GitHub update is already in progress.' });
      return;
    }
    if (!fs.existsSync(UPDATER_BIN)) {
      res.status(500).json({
        detail:
          'GitHub updater helper (/usr/local/sbin/multistarconsole-update) is not installed yet. Pull the repo and run sudo ./install.sh once to enable one-click updates.',
      });
      return;
    }

    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const bin = isRoot ? UPDATER_BIN : 'sudo';
    const args = isRoot ? [] : ['-n', UPDATER_BIN];
    if (!isRoot) {
      try {
        await execFileAsync('sudo', ['-n', '-l', UPDATER_BIN], { timeout: 5000 });
      } catch {
        res.status(500).json({
          detail:
            'sudoers policy for /usr/local/sbin/multistarconsole-update is not installed yet. Re-run sudo ./install.sh once to enable one-click GitHub updates.',
        });
        return;
      }
    }

    const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
    child.unref();
    res.json({ ok: true, state: await readUpdateState(false) });
  });

  // 6c. Reflector Host File Updater (YSF, P25, NXDN, FCS)
  const buildMockHostFilesStatus = () => {
    const cfgDir = path.dirname(MMDVM_INI_PATH);
    const nowIso = new Date().toISOString();
    return {
      configDir: cfgDir,
      mockMode: true,
      files: [
        {
          key: 'ysfJson',
          filename: 'YSFHosts.json',
          label: 'YSF (JSON · YSFGateway)',
          path: path.join(cfgDir, 'YSFHosts.json'),
          exists: true,
          sizeBytes: 312400,
          entryCount: 1284,
          updatedAt: nowIso,
          simulated: true,
        },
        {
          key: 'ysfTxt',
          filename: 'YSFHosts.txt',
          label: 'YSF (TXT · Bridges)',
          path: path.join(cfgDir, 'YSFHosts.txt'),
          exists: true,
          sizeBytes: 118900,
          entryCount: 1284,
          updatedAt: nowIso,
          simulated: true,
        },
        {
          key: 'p25',
          filename: 'P25Hosts.txt',
          label: 'P25 Hosts',
          path: path.join(cfgDir, 'P25Hosts.txt'),
          exists: true,
          sizeBytes: 16420,
          entryCount: 418,
          updatedAt: nowIso,
          simulated: true,
        },
        {
          key: 'nxdn',
          filename: 'NXDNHosts.txt',
          label: 'NXDN Hosts',
          path: path.join(cfgDir, 'NXDNHosts.txt'),
          exists: true,
          sizeBytes: 12180,
          entryCount: 312,
          updatedAt: nowIso,
          simulated: true,
        },
        {
          key: 'fcs',
          filename: 'FCSRooms.txt',
          label: 'FCS Rooms',
          path: path.join(cfgDir, 'FCSRooms.txt'),
          exists: true,
          sizeBytes: 4210,
          entryCount: 89,
          updatedAt: nowIso,
          simulated: true,
        },
      ],
    };
  };

  app.get('/api/hostfiles', async (_req: Request, res: Response) => {
    if (MOCK_MODE) {
      res.json(buildMockHostFilesStatus());
      return;
    }
    try {
      const cfgDir = path.dirname(MMDVM_INI_PATH);
      const { stdout } = await execFileAsync(
        'python3',
        [
          '-c',
          'import json, sys; from pathlib import Path; from backend.hostfiles import get_hostfiles_status; print(json.dumps(get_hostfiles_status(Path(sys.argv[1]), False)))',
          cfgDir,
        ],
        { cwd: ROOT_DIR, timeout: 8000 },
      );
      res.json(JSON.parse(stdout));
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : 'Unable to inspect host files.' });
    }
  });

  app.post('/api/hostfiles/update', async (req: Request, res: Response) => {
    const rawTargets = Array.isArray(req.body?.targets) ? req.body.targets : ['ysf', 'p25', 'nxdn'];
    const targets = rawTargets
      .map((t: unknown) => String(t).toLowerCase())
      .filter((t: string) => t === 'ysf' || t === 'p25' || t === 'nxdn');
    const finalTargets = targets.length > 0 ? targets : ['ysf', 'p25', 'nxdn'];

    if (MOCK_MODE) {
      const results = [];
      if (finalTargets.includes('ysf')) {
        results.push({
          mode: 'ysf',
          ok: true,
          entries: 1284,
          source: 'https://hostfiles.refcheck.radio/YSFHosts.json (Simulated)',
          files: ['YSFHosts.json', 'YSFHosts.txt', 'FCSRooms.txt'],
          error: null,
        });
      }
      if (finalTargets.includes('p25')) {
        results.push({
          mode: 'p25',
          ok: true,
          entries: 418,
          source: 'https://hostfiles.refcheck.radio/P25Hosts.txt (Simulated)',
          files: ['P25Hosts.txt'],
          error: null,
        });
      }
      if (finalTargets.includes('nxdn')) {
        results.push({
          mode: 'nxdn',
          ok: true,
          entries: 312,
          source: 'https://hostfiles.refcheck.radio/NXDNHosts.txt (Simulated)',
          files: ['NXDNHosts.txt'],
          error: null,
        });
      }
      res.json({ ok: true, simulated: true, results, status: buildMockHostFilesStatus() });
      return;
    }

    try {
      const cfgDir = path.dirname(MMDVM_INI_PATH);
      const { stdout } = await execFileAsync(
        'python3',
        [
          '-c',
          'import json, sys; from pathlib import Path; from backend.hostfiles import update_host_files; print(json.dumps(update_host_files(Path(sys.argv[1]), json.loads(sys.argv[2]), None, False)))',
          cfgDir,
          JSON.stringify(finalTargets),
        ],
        { cwd: ROOT_DIR, timeout: 30000 },
      );
      res.json(JSON.parse(stdout));
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : 'Unable to update host files.' });
    }
  });

  // 7. Cross-Mode Configuration & Service Control
  app.get('/api/crossmode', async (_req: Request, res: Response) => {
    try {
      res.json(await readCrossModeFromDisk());
    } catch (err) {
      res.status(404).json({ detail: err instanceof Error ? err.message : 'Unable to read CrossMode.ini' });
    }
  });

  app.put('/api/crossmode', async (req: Request, res: Response) => {
    try {
      const desired = validateAndWriteCrossMode(req.body || {});
      if (req.body?.syncServices) {
        for (const bridge of ALLOWED_BRIDGES) {
          await controlBridgeService(bridge, desired[bridge] ? 'restart' : 'stop');
        }
      } else if (MOCK_MODE) {
        appendLogLineAndBroadcast(`I: ${formatMmdvmTimestamp()} Cross-Mode settings saved to CrossMode.ini`);
      }
      res.json({ ok: true, crossmode: await readCrossModeFromDisk() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Invalid CrossMode.ini configuration' });
    }
  });

  app.post('/api/crossmode/:bridge/:action', async (req: Request, res: Response) => {
    const bridge = String(req.params.bridge || '').toLowerCase();
    const action = String(req.params.action || '').toLowerCase();
    if (!ALLOWED_BRIDGE_SET.has(bridge)) {
      res.status(400).json({ detail: 'Unsupported Cross-Mode bridge.' });
      return;
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      res.status(400).json({ detail: 'Unsupported action. Allowed: start, stop, restart.' });
      return;
    }
    try {
      const processState = await controlBridgeService(
        bridge as CrossModeBridgeId,
        action as 'start' | 'stop' | 'restart',
      );
      res.json({
        ok: true,
        bridge,
        action,
        process: processState,
        crossmode: await readCrossModeFromDisk(),
      });
    } catch (err) {
      res.status(503).json({ detail: err instanceof Error ? err.message : 'Bridge systemctl action failed' });
    }
  });

  // 7b. Digital Mode Talkgroup / Reflector Connections (DMR, YSF, D-Star, P25, NXDN)
  app.get('/api/connections', async (_req: Request, res: Response) => {
    try {
      res.json(await readModeConnections());
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : 'Unable to read mode connections' });
    }
  });

  app.post('/api/connections/:mode', async (req: Request, res: Response) => {
    const mode = String(req.params.mode || '').toLowerCase();
    if (!ALLOWED_DIGITAL_MODE_SET.has(mode)) {
      res.status(400).json({ detail: 'Unsupported digital mode. Allowed: dmr, ysf, dstar, p25, nxdn.' });
      return;
    }
    const target = typeof req.body?.target === 'string' ? req.body.target : String(req.body?.target ?? '');
    if (!target.trim()) {
      res.status(400).json({ detail: 'A talkgroup or reflector target is required.' });
      return;
    }
    try {
      const outcome = await applyModeConnection(mode as DigitalModeId, target, req.body?.slot);
      res.json({ ok: true, message: outcome.message, connections: await readModeConnections() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to connect talkgroup' });
    }
  });

  app.post('/api/connections/:mode/disconnect', async (req: Request, res: Response) => {
    const mode = String(req.params.mode || '').toLowerCase();
    if (!ALLOWED_DIGITAL_MODE_SET.has(mode)) {
      res.status(400).json({ detail: 'Unsupported digital mode. Allowed: dmr, ysf, dstar, p25, nxdn.' });
      return;
    }
    try {
      const outcome = await applyModeConnection(mode as DigitalModeId, null, req.body?.slot);
      res.json({ ok: true, message: outcome.message, connections: await readModeConnections() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to unlink talkgroup' });
    }
  });

  // 7c. Controller-Agent (Push/Pull) Fleet Management & Sync Endpoints
  app.get('/api/fleet/status', (_req: Request, res: Response) => {
    const store = loadFleetStore();
    res.json(buildFleetStatusResponse(store));
  });

  app.put('/api/fleet/role', (req: Request, res: Response) => {
    const role = String(req.body?.role || '').toLowerCase();
    if (!ALLOWED_FLEET_ROLES.has(role)) {
      res.status(400).json({ detail: 'Role must be standalone, controller, or agent.' });
      return;
    }
    const store = loadFleetStore();
    store.role = role as FleetRole;
    if (role !== 'agent') {
      agentRuntime.syncState = 'idle';
      agentRuntime.lastError = null;
    }
    appendFleetAudit(store, role === 'agent' ? 'agent' : 'controller', os.hostname(), `Switched host role to ${role}`, 'ok');
    saveFleetStore(store);
    res.json({ ok: true, fleet: buildFleetStatusResponse(store) });
  });

  app.post('/api/fleet/controller/agents', (req: Request, res: Response) => {
    const name = sanitizeIniString(req.body?.name, 48);
    const notes = sanitizeIniString(req.body?.notes ?? '', 120);
    if (!name || name.length < 2) {
      res.status(400).json({ detail: 'Agent name must be 2–48 characters.' });
      return;
    }
    const store = loadFleetStore();
    if (store.role !== 'controller') {
      store.role = 'controller';
    }
    const { token, hash, prefix } = generatePairingToken();
    const record: StoredAgentRecord = {
      id: `agt_${crypto.randomBytes(6).toString('hex')}`,
      name,
      notes,
      tokenHash: hash,
      tokenPrefix: prefix,
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
      pollIntervalSec: 15,
      telemetry: null,
    };
    store.controller.agents.unshift(record);
    appendFleetAudit(store, 'controller', name, `Registered new Agent (${record.id})`, 'ok');
    saveFleetStore(store);
    res.status(201).json({
      ok: true,
      agentId: record.id,
      agentName: record.name,
      token,
      tokenPrefix: prefix,
      fleet: buildFleetStatusResponse(store),
    });
  });

  app.post('/api/fleet/controller/agents/:agentId/rotate-token', (req: Request, res: Response) => {
    const agentId = String(req.params.agentId || '');
    const store = loadFleetStore();
    const agent = store.controller.agents.find((a) => a.id === agentId);
    if (!agent) {
      res.status(404).json({ detail: 'Agent not found.' });
      return;
    }
    const { token, hash, prefix } = generatePairingToken();
    agent.tokenHash = hash;
    agent.tokenPrefix = prefix;
    appendFleetAudit(store, 'controller', agent.name, 'Rotated Agent pairing token', 'warn');
    saveFleetStore(store);
    res.json({
      ok: true,
      agentId: agent.id,
      agentName: agent.name,
      token,
      tokenPrefix: prefix,
      fleet: buildFleetStatusResponse(store),
    });
  });

  app.delete('/api/fleet/controller/agents/:agentId', (req: Request, res: Response) => {
    const agentId = String(req.params.agentId || '');
    const store = loadFleetStore();
    const existing = store.controller.agents.find((a) => a.id === agentId);
    if (!existing) {
      res.status(404).json({ detail: 'Agent not found.' });
      return;
    }
    store.controller.agents = store.controller.agents.filter((a) => a.id !== agentId);
    store.controller.commands = store.controller.commands.filter((c) => c.agentId !== agentId);
    appendFleetAudit(store, 'controller', existing.name, 'Removed Agent from Controller fleet', 'warn');
    saveFleetStore(store);
    res.json({ ok: true, fleet: buildFleetStatusResponse(store) });
  });

  app.post('/api/fleet/controller/agents/:agentId/commands', (req: Request, res: Response) => {
    const agentId = String(req.params.agentId || '');
    const store = loadFleetStore();
    if (store.role !== 'controller') {
      res.status(400).json({ detail: 'Host must be in Controller role to queue commands.' });
      return;
    }
    const agent = store.controller.agents.find((a) => a.id === agentId);
    if (!agent) {
      res.status(404).json({ detail: 'Target Agent not found.' });
      return;
    }

    const type = String(req.body?.type || '').toLowerCase();
    if (!ALLOWED_FLEET_COMMANDS.has(type)) {
      res.status(400).json({ detail: 'Unsupported command type.' });
      return;
    }

    const rawPayload = (req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {}) as Record<
      string,
      unknown
    >;
    let validatedPayload: Record<string, unknown> = {};
    let summary = '';

    if (type === 'ping') {
      summary = 'Queued ping / telemetry refresh';
    } else if (type === 'service_action') {
      const action = String(rawPayload.action || '').toLowerCase();
      if (!ALLOWED_ACTIONS.has(action)) {
        res.status(400).json({ detail: 'service_action requires action: start, stop, or restart.' });
        return;
      }
      validatedPayload = { action };
      summary = `Queued MMDVMHost ${action}`;
    } else if (type === 'tg_connect') {
      const mode = String(rawPayload.mode || '').toLowerCase();
      const target = sanitizeIniString(rawPayload.target ?? '', 32);
      if (!ALLOWED_DIGITAL_MODE_SET.has(mode) || !target) {
        res.status(400).json({ detail: 'tg_connect requires a valid digital mode and target.' });
        return;
      }
      const slot = mode === 'dmr' ? (Number(rawPayload.slot) === 1 ? 1 : 2) : undefined;
      validatedPayload = slot ? { mode, target, slot } : { mode, target };
      summary = `Queued ${mode.toUpperCase()} link to ${target}${slot ? ` (TS${slot})` : ''}`;
    } else if (type === 'tg_disconnect') {
      const mode = String(rawPayload.mode || '').toLowerCase();
      if (!ALLOWED_DIGITAL_MODE_SET.has(mode)) {
        res.status(400).json({ detail: 'tg_disconnect requires a valid digital mode.' });
        return;
      }
      const slot = mode === 'dmr' ? (Number(rawPayload.slot) === 1 ? 1 : 2) : undefined;
      validatedPayload = slot ? { mode, slot } : { mode };
      summary = `Queued ${mode.toUpperCase()} unlink`;
    } else if (type === 'config_sync') {
      const localCfg = readConfigFromDisk();
      validatedPayload = {
        callsign: localCfg.callsign,
        dmrId: localCfg.dmrId,
        dmrColorCode: localCfg.dmrColorCode,
        modes: localCfg.modes,
      };
      summary = `Queued config snapshot push (Callsign=${localCfg.callsign})`;
    }

    const command: StoredFleetCommand = {
      id: `cmd_${crypto.randomBytes(6).toString('hex')}`,
      agentId: agent.id,
      agentName: agent.name,
      type: type as FleetCommandType,
      payload: validatedPayload,
      status: 'queued',
      result: null,
      createdAt: new Date().toISOString(),
      dispatchedAt: null,
      completedAt: null,
    };

    store.controller.commands.unshift(command);
    store.controller.commands = store.controller.commands.slice(0, 120);
    appendFleetAudit(store, 'controller', agent.name, summary, 'ok');
    saveFleetStore(store);

    res.status(201).json({
      ok: true,
      command,
      fleet: buildFleetStatusResponse(store),
    });
  });

  // Preview/MOCK_MODE helper to simulate an Agent Push/Pull cycle for a registered Agent
  app.post('/api/fleet/controller/agents/:agentId/simulate-checkin', async (req: Request, res: Response) => {
    if (!MOCK_MODE) {
      res.status(403).json({ detail: 'Simulated check-in is only enabled in MOCK_MODE.' });
      return;
    }
    const agentId = String(req.params.agentId || '');
    const store = loadFleetStore();
    const agent = store.controller.agents.find((a) => a.id === agentId);
    if (!agent) {
      res.status(404).json({ detail: 'Agent not found.' });
      return;
    }

    const now = new Date().toISOString();
    const prevTel = (agent.telemetry || {}) as Record<string, unknown>;
    const prevConns = (prevTel.connections || {
      dmr: { target: '91', connected: true, slot: 2 },
      ysf: { target: 'US-AmericaLink', connected: true },
      dstar: { target: '', connected: false },
      p25: { target: '', connected: false },
      nxdn: { target: '', connected: false },
    }) as Record<DigitalModeId, { target: string; connected: boolean; slot?: 1 | 2 }>;

    let running = typeof prevTel.serviceRunning === 'boolean' ? prevTel.serviceRunning : true;
    const perms: AgentPermissions = (prevTel.permissions as AgentPermissions) || {
      allowServiceControl: true,
      allowTgControl: true,
      allowConfigPush: false,
    };

    const pending = store.controller.commands.filter(
      (c) => c.agentId === agent.id && (c.status === 'queued' || c.status === 'dispatched'),
    );
    for (const cmd of pending) {
      cmd.dispatchedAt = cmd.dispatchedAt || now;
      cmd.completedAt = now;
      if (cmd.type === 'ping') {
        cmd.status = 'completed';
        cmd.result = 'Pong · telemetry refreshed (simulated Agent)';
      } else if (cmd.type === 'service_action') {
        const act = String(cmd.payload.action || 'restart');
        running = act !== 'stop';
        cmd.status = 'completed';
        cmd.result = `MMDVMHost ${act} completed (simulated Agent)`;
      } else if (cmd.type === 'tg_connect') {
        const m = String(cmd.payload.mode || 'dmr') as DigitalModeId;
        const t = String(cmd.payload.target || '');
        const slot = m === 'dmr' ? (Number(cmd.payload.slot) === 1 ? 1 : 2) : undefined;
        prevConns[m] = slot ? { target: t, connected: true, slot } : { target: t, connected: true };
        cmd.status = 'completed';
        cmd.result = `Linked ${m.toUpperCase()} to ${t}`;
      } else if (cmd.type === 'tg_disconnect') {
        const m = String(cmd.payload.mode || 'dmr') as DigitalModeId;
        prevConns[m] = m === 'dmr' ? { target: '', connected: false, slot: 2 } : { target: '', connected: false };
        cmd.status = 'completed';
        cmd.result = `Unlinked ${m.toUpperCase()}`;
      } else if (cmd.type === 'config_sync') {
        if (!perms.allowConfigPush) {
          cmd.status = 'rejected';
          cmd.result = 'Blocked by Agent permission (allowConfigPush=false)';
        } else {
          cmd.status = 'completed';
          cmd.result = 'Applied Controller config snapshot';
        }
      }
      appendFleetAudit(
        store,
        'controller',
        agent.name,
        `Agent ack (${cmd.type}): ${cmd.result}`,
        cmd.status === 'completed' ? 'ok' : cmd.status === 'rejected' ? 'warn' : 'error',
      );
    }

    const localCfg = readConfigFromDisk();
    agent.lastSeenAt = now;
    agent.telemetry = {
      hostname: `${agent.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}.local`,
      platform: 'linux arm64 (Raspberry Pi 4)',
      callsign: typeof prevTel.callsign === 'string' ? prevTel.callsign : localCfg.callsign,
      dmrId: typeof prevTel.dmrId === 'number' ? prevTel.dmrId : localCfg.dmrId,
      rxFrequency: 438800000,
      txFrequency: 438800000,
      duplex: false,
      uartPort: '/dev/ttyAMA0',
      display: 'OLED',
      serviceRunning: running,
      serviceState: running ? 'RUNNING' : 'STOPPED',
      uptimeSeconds: running ? 14280 : 0,
      activeModes: ['DMR', 'YSF', 'D-Star'],
      connections: prevConns,
      activeTransmission: null,
      recentHeard: readRecentEntries(4).entries,
      permissions: perms,
      capturedAt: now,
    };

    if (pending.length === 0) {
      appendFleetAudit(store, 'controller', agent.name, 'Received simulated Agent heartbeat Push/Pull', 'ok');
    }
    saveFleetStore(store);
    res.json({ ok: true, processedCommands: pending.length, fleet: buildFleetStatusResponse(store) });
  });

  app.put('/api/fleet/agent/config', (req: Request, res: Response) => {
    const store = loadFleetStore();
    try {
      if (typeof req.body?.controllerUrl === 'string') {
        store.agent.controllerUrl = validateControllerUrl(req.body.controllerUrl);
      }
      if (typeof req.body?.agentName === 'string' && req.body.agentName.trim()) {
        store.agent.agentName = sanitizeIniString(req.body.agentName, 48);
      }
      if (req.body?.pollIntervalSec !== undefined) {
        const interval = Math.round(Number(req.body.pollIntervalSec));
        if (!Number.isFinite(interval) || interval < 5 || interval > 300) {
          throw new Error('Poll interval must be between 5 and 300 seconds.');
        }
        store.agent.pollIntervalSec = interval;
      }
      if (req.body?.clearToken) {
        store.agent.token = '';
        store.agent.tokenPrefix = '';
      } else if (typeof req.body?.token === 'string' && req.body.token.trim()) {
        const cleanedToken = req.body.token.trim().replace(/[\r\n]/g, '').slice(0, 128);
        store.agent.token = cleanedToken;
        store.agent.tokenPrefix = cleanedToken.slice(0, 12);
      }
      if (req.body?.permissions && typeof req.body.permissions === 'object') {
        const p = req.body.permissions as Record<string, unknown>;
        store.agent.permissions = {
          allowServiceControl:
            p.allowServiceControl !== undefined ? Boolean(p.allowServiceControl) : store.agent.permissions.allowServiceControl,
          allowTgControl:
            p.allowTgControl !== undefined ? Boolean(p.allowTgControl) : store.agent.permissions.allowTgControl,
          allowConfigPush:
            p.allowConfigPush !== undefined ? Boolean(p.allowConfigPush) : store.agent.permissions.allowConfigPush,
        };
      }
      appendFleetAudit(store, 'agent', store.agent.agentName, 'Updated Agent Push/Pull settings & permissions', 'ok');
      saveFleetStore(store);
      res.json({ ok: true, fleet: buildFleetStatusResponse(store) });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Invalid Agent configuration' });
    }
  });

  app.post('/api/fleet/agent/sync-now', async (_req: Request, res: Response) => {
    const result = await runAgentPushPullCycle();
    const store = loadFleetStore();
    if (!result.ok) {
      res.status(502).json({
        ok: false,
        detail: result.error || 'Agent Push/Pull sync failed',
        fleet: buildFleetStatusResponse(store),
      });
      return;
    }
    res.json({
      ok: true,
      pulledCount: result.pulledCount,
      fleet: buildFleetStatusResponse(store),
    });
  });

  // Controller Push/Pull Ingestion Endpoint (authenticated by per-Agent Bearer pairing token)
  app.post('/api/fleet/push-pull', (req: Request, res: Response) => {
    const store = loadFleetStore();
    if (store.role !== 'controller') {
      res.status(403).json({ detail: 'This MultiStarConsole node is not configured as a Controller.' });
      return;
    }

    const authHeader = String(req.headers.authorization || '');
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    const rawToken = bearerMatch ? bearerMatch[1].trim() : '';
    if (!rawToken) {
      res.status(401).json({ detail: 'Missing Agent Bearer token.' });
      return;
    }

    const matchedAgent = store.controller.agents.find((a) => constantTimeTokenMatches(rawToken, a.tokenHash));
    if (!matchedAgent) {
      res.status(401).json({ detail: 'Invalid Agent pairing token.' });
      return;
    }

    const now = new Date().toISOString();
    matchedAgent.lastSeenAt = now;
    if (typeof req.body?.pollIntervalSec === 'number') {
      matchedAgent.pollIntervalSec = Math.max(5, Math.min(300, Math.round(req.body.pollIntervalSec)));
    }
    if (req.body?.telemetry && typeof req.body.telemetry === 'object') {
      matchedAgent.telemetry = req.body.telemetry as Record<string, unknown>;
    }

    // Apply command execution acknowledgements pushed from Agent
    const incomingAcks = Array.isArray(req.body?.commandAcks) ? req.body.commandAcks : [];
    for (const rawAck of incomingAcks) {
      const ack = rawAck as Partial<CommandAck>;
      if (!ack.id) continue;
      const targetCmd = store.controller.commands.find((c) => c.id === ack.id && c.agentId === matchedAgent.id);
      if (!targetCmd) continue;
      const validStatus = ack.status === 'completed' || ack.status === 'failed' || ack.status === 'rejected';
      targetCmd.status = validStatus ? ack.status! : 'completed';
      targetCmd.result = typeof ack.result === 'string' ? ack.result.slice(0, 240) : 'Acknowledged';
      targetCmd.completedAt = typeof ack.completedAt === 'string' ? ack.completedAt : now;
      appendFleetAudit(
        store,
        'controller',
        matchedAgent.name,
        `Agent ack (${targetCmd.type}): ${targetCmd.result}`,
        targetCmd.status === 'completed' ? 'ok' : targetCmd.status === 'rejected' ? 'warn' : 'error',
      );
    }

    // Pull any queued commands waiting for this Agent
    const pendingToPull = store.controller.commands
      .filter((c) => c.agentId === matchedAgent.id && c.status === 'queued')
      .reverse(); // FIFO execution order

    for (const cmd of pendingToPull) {
      cmd.status = 'dispatched';
      cmd.dispatchedAt = now;
    }

    saveFleetStore(store);

    res.json({
      ok: true,
      controllerTime: now,
      agentId: matchedAgent.id,
      agentName: matchedAgent.name,
      commands: pendingToPull.map((c) => ({
        id: c.id,
        type: c.type,
        payload: c.payload,
        createdAt: c.createdAt,
      })),
    });
  });

  // Background Agent Push/Pull scheduler (runs only when host role === 'agent')
  const agentScheduler = setInterval(() => {
    const store = loadFleetStore();
    if (store.role !== 'agent' || !store.agent.controllerUrl || !store.agent.token) return;
    const intervalMs = Math.max(5, store.agent.pollIntervalSec) * 1000;
    if (Date.now() - agentRuntime.lastAttemptMs >= intervalMs) {
      void runAgentPushPullCycle();
    }
  }, 5000);
  agentScheduler.unref?.();

  // 7b. YSFParrot, DGIdGateway & Central UDP Port Broker Configuration
  const YSF_SERVICE_UNITS: Record<string, string> = {
    ysfgateway: 'ysfgateway.service',
    ysfparrot: 'ysfparrot.service',
    dgidgateway: 'dgidgateway.service',
  };
  const mockDgidInstances: Record<string, boolean> = {};

  const ensureDgidIniPath = (): string => {
    const cfgDir = path.dirname(MMDVM_INI_PATH);
    const dgidPath = path.join(cfgDir, 'DGIdGateway.ini');
    if (!fs.existsSync(dgidPath)) {
      const tpl = path.resolve(ROOT_DIR, 'config/DGIdGateway.ini');
      if (fs.existsSync(tpl)) {
        fs.copyFileSync(tpl, dgidPath);
      }
    }
    return dgidPath;
  };

  const readYsfParrotPort = (): number => {
    const cfgDir = path.dirname(MMDVM_INI_PATH);
    const envPath = path.join(cfgDir, 'ysfparrot.env');
    if (fs.existsSync(envPath)) {
      const raw = fs.readFileSync(envPath, 'utf-8');
      const m = raw.match(/YSFPARROT_PORT\s*=\s*"?(\d{4,5})"?/);
      if (m) {
        const val = Number.parseInt(m[1], 10);
        if (val >= 1024 && val <= 65535) return val;
      }
    }
    const ysfPath = path.join(cfgDir, 'YSFGateway.ini');
    if (fs.existsSync(ysfPath)) {
      const parsed = parseIniToSections(fs.readFileSync(ysfPath, 'utf-8'));
      const val = Number.parseInt(parsed['YSF Network']?.ParrotPort || '42012', 10);
      if (val >= 1024 && val <= 65535) return val;
    }
    return 42012;
  };

  const readDgidConfig = () => {
    const dgidPath = ensureDgidIniPath();
    const rawIni = fs.existsSync(dgidPath) ? fs.readFileSync(dgidPath, 'utf-8') : '';
    const sections = parseIniToSections(rawIni);
    const comments: Record<number, string> = {};
    let currentDgId: number | null = null;
    for (const line of rawIni.split(/\r?\n/)) {
      const s = line.trim();
      if (s.startsWith('[') && s.endsWith(']')) {
        const m = s.slice(1, -1).trim().match(/^DGId=(\d{1,2})$/i);
        currentDgId = m ? Number.parseInt(m[1], 10) : null;
        continue;
      }
      if (currentDgId !== null && !(currentDgId in comments) && s.startsWith('#')) {
        const note = s.replace(/^#+/, '').trim();
        if (note) comments[currentDgId] = note.slice(0, 80);
      }
    }

    const g = sections.General || {};
    const routes: Array<{
      dgId: number;
      type: string;
      static: boolean;
      address: string;
      port: number;
      local: number;
      rfHangTime: number;
      netHangTime: number;
      debug: boolean;
      comment: string;
    }> = [];

    for (const [secName, kv] of Object.entries(sections)) {
      const m = secName.trim().match(/^DGId=(\d{1,2})$/i);
      if (!m) continue;
      const dgId = Number.parseInt(m[1], 10);
      const rawType = (kv.Type || 'YSF').trim();
      routes.push({
        dgId,
        type: ALLOWED_DGID_TYPES.has(rawType) ? rawType : 'YSF',
        static: (kv.Static || (dgId === 0 ? '1' : '0')).trim() === '1',
        address: (kv.Address || '127.0.0.1').trim(),
        port: Number.parseInt(kv.Port || '42000', 10) || 42000,
        local: Number.parseInt(kv.Local || String(42010 + dgId), 10) || 42010 + dgId,
        rfHangTime: Number.parseInt(kv.RFHangTime || '120', 10) || 0,
        netHangTime: Number.parseInt(kv.NetHangTime || '60', 10) || 0,
        debug: (kv.Debug || '0').trim() === '1',
        comment: comments[dgId] || '',
      });
    }
    routes.sort((a, b) => a.dgId - b.dgId);

    return {
      iniPath: dgidPath,
      callsign: (g.Callsign || 'N0CALL').trim(),
      suffix: (g.Suffix || 'RPT').trim(),
      id: Number.parseInt(g.Id || '1234567', 10) || 1234567,
      rptAddress: (g.RptAddress || '127.0.0.1').trim(),
      rptPort: Number.parseInt(g.RptPort || '3200', 10) || 3200,
      localAddress: (g.LocalAddress || '127.0.0.1').trim(),
      localPort: Number.parseInt(g.LocalPort || '4200', 10) || 4200,
      rfHangTime: Number.parseInt(g.RFHangTime || '120', 10) || 120,
      netHangTime: Number.parseInt(g.NetHangTime || '120', 10) || 120,
      bleep: (g.Bleep || '1').trim() === '1',
      debug: (g.Debug || '0').trim() === '1',
      routes,
      rawIni,
    };
  };

  const getDgidInstanceState = async (unit: string) => {
    if (MOCK_MODE) {
      const running = Boolean(mockDgidInstances[unit]);
      return { running, state: running ? 'RUNNING' : 'STOPPED' };
    }
    try {
      const st = await querySystemdUnit(unit);
      return { running: st.running, state: st.state };
    } catch {
      return { running: false, state: 'UNAVAILABLE' };
    }
  };

  const writeDgidIniFromRoutes = (
    existing: ReturnType<typeof readDgidConfig>,
    rfHang: number,
    netHang: number,
    bleep: boolean,
    debug: boolean,
    cleanRoutes: DgidRouteRecord[],
  ) => {
    const existingSec = parseIniToSections(existing.rawIni);
    const info = existingSec.Info || {};
    const lines: string[] = [
      '[General]',
      `Callsign=${existing.callsign}`,
      `Suffix=${existing.suffix}`,
      `Id=${existing.id}`,
      `RptAddress=${existing.rptAddress}`,
      `RptPort=${existing.rptPort}`,
      `LocalAddress=${existing.localAddress}`,
      `LocalPort=${existing.localPort}`,
      `RFHangTime=${rfHang}`,
      `NetHangTime=${netHang}`,
      `Bleep=${bleep ? 1 : 0}`,
      `Debug=${debug ? 1 : 0}`,
      'Daemon=0',
      '',
      '[Info]',
      `RXFrequency=${info.RXFrequency || '430000000'}`,
      `TXFrequency=${info.TXFrequency || '430000000'}`,
      `Power=${info.Power || '1'}`,
      `Latitude=${info.Latitude || '0.0'}`,
      `Longitude=${info.Longitude || '0.0'}`,
      `Height=${info.Height || '0'}`,
      `Name=${info.Name || ''}`,
      `Description=${info.Description || ''}`,
      '',
      '[Log]',
      '# Logging levels, 0=No logging',
      'DisplayLevel=1',
      'MQTTLevel=1',
      '',
      '[MQTT]',
      'Address=127.0.0.1',
      'Port=1883',
      'Keepalive=60',
      'Auth=0',
      'Name=dgid-gateway',
    ];
    for (const r of cleanRoutes) {
      lines.push('', `[DGId=${r.dgId}]`);
      if (r.comment) lines.push(`# ${r.comment}`);
      lines.push(
        `Type=${r.type}`,
        `Static=${r.static ? 1 : 0}`,
        `Address=${r.address}`,
        `Port=${r.port}`,
        `Local=${r.local}`,
        `RFHangTime=${r.rfHangTime}`,
        `NetHangTime=${r.netHangTime}`,
        `Debug=${r.debug ? 1 : 0}`,
      );
    }
    fs.writeFileSync(existing.iniPath, `${lines.join('\n')}\n`, 'utf-8');
  };

  const buildYsfServicesPayload = async () => {
    const cfgDir = path.dirname(MMDVM_INI_PATH);
    const ysfPath = path.join(cfgDir, 'YSFGateway.ini');
    const ysfSec = fs.existsSync(ysfPath) ? parseIniToSections(fs.readFileSync(ysfPath, 'utf-8')) : {};
    const ysfRptPort = Number.parseInt(ysfSec.General?.RptPort || '3200', 10) || 3200;
    const ysfLocalPort = Number.parseInt(ysfSec.General?.LocalPort || '4200', 10) || 4200;
    const ysfParrotPortInIni = Number.parseInt(ysfSec['YSF Network']?.ParrotPort || '42012', 10) || 42012;

    const getState = async (key: string) => {
      if (MOCK_MODE) {
        const running = Boolean(mockYsfServices[key]);
        return { running, state: running ? 'RUNNING' : 'STOPPED' };
      }
      const st = await querySystemdUnit(YSF_SERVICE_UNITS[key]);
      return { running: st.running, state: st.state };
    };

    const [gwSt, parrotSt, dgidSt] = await Promise.all([
      getState('ysfgateway'),
      getState('ysfparrot'),
      getState('dgidgateway'),
    ]);

    const dgidCfg = readDgidConfig();
    const parrotPort = readYsfParrotPort();
    const routingMode = dgidSt.running || ysfLocalPort !== 4200 ? 'dgidgateway' : 'ysfgateway';
    const instances = loadDgidInstances(cfgDir);
    const stationMeta = readStationMeta(cfgDir);

    const enrichedRoutes = await Promise.all(
      dgidCfg.routes.map(async (route) => {
        if (!DGID_BRIDGE_TYPES.has(route.type)) {
          return { ...route, bridgeConfig: null };
        }
        let inst = instances[route.dgId];
        if (!inst) {
          const [poolLo] = OUTBOUND_POOLS[route.type];
          inst = sanitizeBridgeInstance(route.dgId, route.type, null, undefined, stationMeta, poolLo + route.dgId);
          instances[route.dgId] = inst;
        }
        const unit = bridgeServiceUnit(route.type, route.dgId) || '';
        const st = unit ? await getDgidInstanceState(unit) : { running: false, state: 'STOPPED' };
        return {
          ...route,
          bridgeConfig: publicBridgePayload(route, inst, cfgDir, stationMeta, st.running, st.state),
        };
      }),
    );

    const portBroker = buildPortBrokerSummary(cfgDir, dgidCfg.routes, instances, parrotPort, routingMode, gwSt.running);
    const binaries = {
      ysfParrot: MOCK_MODE ? true : fs.existsSync('/usr/local/bin/YSFParrot'),
      dgIdGateway: MOCK_MODE ? true : fs.existsSync('/usr/local/bin/DGIdGateway'),
      ysf2dmr: MOCK_MODE ? true : fs.existsSync('/usr/local/bin/YSF2DMR'),
      ysf2p25: MOCK_MODE ? true : fs.existsSync('/usr/local/bin/YSF2P25'),
      ysf2nxdn: MOCK_MODE ? true : fs.existsSync('/usr/local/bin/YSF2NXDN'),
    };

    return {
      routingMode,
      ysfParrot: {
        service: 'ysfparrot.service',
        port: parrotPort,
        running: parrotSt.running,
        state: parrotSt.state,
        binaryInstalled: binaries.ysfParrot,
      },
      ysfGateway: {
        service: 'ysfgateway.service',
        rptPort: ysfRptPort,
        localPort: ysfLocalPort,
        parrotPort: ysfParrotPortInIni,
        running: gwSt.running,
        state: gwSt.state,
      },
      dgIdGateway: {
        ...dgidCfg,
        routes: enrichedRoutes,
        service: 'dgidgateway.service',
        running: dgidSt.running,
        state: dgidSt.state,
        binaryInstalled: binaries.dgIdGateway,
      },
      binaries,
      portBroker,
      mockMode: MOCK_MODE,
    };
  };

  app.get('/api/ysf-services', async (_req: Request, res: Response) => {
    try {
      res.json(await buildYsfServicesPayload());
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : 'Failed to load YSF services.' });
    }
  });

  app.put('/api/ysf-services/config', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const cfgDir = path.dirname(MMDVM_INI_PATH);

      if (body.parrotPort !== undefined) {
        const pPort = Number(body.parrotPort);
        if (!Number.isInteger(pPort) || pPort < 1024 || pPort > 65535) {
          res.status(400).json({ detail: 'YSFParrot UDP port must be an integer between 1024 and 65535.' });
          return;
        }
        fs.writeFileSync(path.join(cfgDir, 'ysfparrot.env'), `YSFPARROT_PORT=${pPort}\n`, 'utf-8');
        const ysfPath = path.join(cfgDir, 'YSFGateway.ini');
        if (fs.existsSync(ysfPath)) {
          patchIniFilePreservingComments(ysfPath, {
            'YSF Network': { ParrotAddress: '127.0.0.1', ParrotPort: String(pPort) },
          });
        }
      }

      if (body.dgIdGateway && typeof body.dgIdGateway === 'object') {
        const dg = body.dgIdGateway;
        const existing = readDgidConfig();
        const rfHang = Number(dg.rfHangTime ?? existing.rfHangTime);
        const netHang = Number(dg.netHangTime ?? existing.netHangTime);
        if (!Number.isInteger(rfHang) || rfHang < 0 || rfHang > 3600) {
          res.status(400).json({ detail: 'RFHangTime must be between 0 and 3600.' });
          return;
        }
        if (!Number.isInteger(netHang) || netHang < 0 || netHang > 3600) {
          res.status(400).json({ detail: 'NetHangTime must be between 0 and 3600.' });
          return;
        }
        if (!Array.isArray(dg.routes) || dg.routes.length > 50) {
          res.status(400).json({ detail: 'routes must be an array of at most 50 entries.' });
          return;
        }

        const seenDgIds = new Set<number>();
        const seenLocals = new Set<number>();
        const cleanRoutes: DgidRouteRecord[] = [];
        const rawByDgId = new Map<number, Record<string, unknown>>();

        for (const r of dg.routes) {
          const dgId = Number(r.dgId);
          if (!Number.isInteger(dgId) || dgId < 0 || dgId > 99) {
            res.status(400).json({ detail: 'Each DG-ID must be an integer between 0 and 99.' });
            return;
          }
          if (seenDgIds.has(dgId)) {
            res.status(400).json({ detail: `Duplicate DG-ID ${dgId} in routing table.` });
            return;
          }
          seenDgIds.add(dgId);
          const type = String(r.type || '').trim();
          if (!ALLOWED_DGID_TYPES.has(type)) {
            res.status(400).json({ detail: `Unsupported DG-ID type '${type}'.` });
            return;
          }
          const address = String(r.address || '').trim();
          if (!HOST_RE.test(address)) {
            res.status(400).json({ detail: `Invalid host/IP address '${address}' for DG-ID ${dgId}.` });
            return;
          }
          let port = Number(r.port);
          if (type === 'Parrot' && (address === '127.0.0.1' || address === 'localhost') && body.parrotPort !== undefined) {
            port = Number(body.parrotPort);
          }
          const local = Number(r.local);
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            res.status(400).json({ detail: `Invalid Port for DG-ID ${dgId}.` });
            return;
          }
          if (!Number.isInteger(local) || local < 1024 || local > 65535) {
            res.status(400).json({ detail: `Invalid Local Port for DG-ID ${dgId}.` });
            return;
          }
          if (seenLocals.has(local)) {
            res.status(400).json({ detail: `Duplicate Local UDP port ${local} across DG-ID routes.` });
            return;
          }
          seenLocals.add(local);
          const rRfHang = Number(r.rfHangTime ?? rfHang);
          const rNetHang = Number(r.netHangTime ?? netHang);
          if (!Number.isInteger(rRfHang) || rRfHang < 0 || rRfHang > 3600 || !Number.isInteger(rNetHang) || rNetHang < 0 || rNetHang > 3600) {
            res.status(400).json({ detail: `Invalid hang times for DG-ID ${dgId}.` });
            return;
          }
          rawByDgId.set(dgId, r as Record<string, unknown>);
          cleanRoutes.push({
            dgId,
            type,
            static: Boolean(r.static),
            address,
            port,
            local,
            rfHangTime: rRfHang,
            netHangTime: rNetHang,
            debug: Boolean(r.debug),
            comment: String(r.comment || '').replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 80),
          });
        }
        cleanRoutes.sort((a, b) => a.dgId - b.dgId);
        writeDgidIniFromRoutes(existing, rfHang, netHang, Boolean(dg.bleep), Boolean(dg.debug), cleanRoutes);

        // Persist per-DG-ID bridge configs & generate INI files
        const existingInstances = loadDgidInstances(cfgDir);
        const stationMeta = readStationMeta(cfgDir);
        const savedInstances: Record<number, StoredBridgeInstance> = {};
        const usedOut = new Set<number>();

        for (const route of cleanRoutes) {
          if (!DGID_BRIDGE_TYPES.has(route.type)) continue;
          const rawBridge = rawByDgId.get(route.dgId)?.bridgeConfig as Record<string, unknown> | undefined;
          const [poolLo, poolHi] = OUTBOUND_POOLS[route.type];
          let fallbackOut = poolLo;
          for (let p = poolLo; p <= poolHi; p += 1) {
            if (!usedOut.has(p)) {
              fallbackOut = p;
              break;
            }
          }
          const inst = sanitizeBridgeInstance(
            route.dgId,
            route.type,
            rawBridge,
            existingInstances[route.dgId],
            stationMeta,
            fallbackOut,
          );
          usedOut.add(inst.outboundLocalPort);
          savedInstances[route.dgId] = inst;
        }
        saveDgidInstances(cfgDir, savedInstances);
        generateBridgeIniFiles(cfgDir, cleanRoutes, savedInstances);

        const restartServices = body.restartServices !== false;
        const prevUnits = new Set<string>();
        for (const [idStr, inst] of Object.entries(existingInstances)) {
          const u = bridgeServiceUnit(inst.type, Number(idStr));
          if (u) prevUnits.add(u);
        }
        const nextEntries: Array<{ dgId: number; type: string; unit: string }> = [];
        for (const [idStr, inst] of Object.entries(savedInstances)) {
          const dgId = Number(idStr);
          const u = bridgeServiceUnit(inst.type, dgId);
          if (u && isAllowedSystemdUnit(u)) {
            nextEntries.push({ dgId, type: inst.type, unit: u });
          }
        }
        const nextUnits = new Set(nextEntries.map((e) => e.unit));
        const removedUnits = [...prevUnits].filter((u) => !nextUnits.has(u));

        const startedUnits: string[] = [];
        const serviceWarnings: string[] = [];

        if (MOCK_MODE) {
          const ts = formatMmdvmTimestamp();
          for (const unit of removedUnits) {
            mockDgidInstances[unit] = false;
            appendLogLineAndBroadcast(`I: ${ts} systemctl disable --now ${unit}: stopped (MOCK_MODE)`);
          }
          if (restartServices) {
            for (const entry of nextEntries) {
              mockDgidInstances[entry.unit] = true;
              startedUnits.push(entry.unit);
              appendLogLineAndBroadcast(`I: ${ts} systemctl enable --now ${entry.unit}: started (MOCK_MODE)`);
            }
          }
        } else {
          for (const unit of removedUnits) {
            try {
              await runSystemctlControl('stop', unit);
            } catch {
              // ignore if already stopped
            }
            try {
              await runSystemctlBootToggle('disable', unit);
            } catch {
              // ignore if already disabled
            }
          }
          if (restartServices) {
            for (const entry of nextEntries) {
              const binPath = `/usr/local/bin/${entry.type}`;
              if (!fs.existsSync(binPath)) {
                serviceWarnings.push(`${entry.unit}: binary ${binPath} not installed`);
                continue;
              }
              try {
                await runSystemctlBootToggle('enable', entry.unit);
              } catch (err) {
                serviceWarnings.push(`${entry.unit} boot-enable skipped (${err instanceof Error ? err.message : 'sudoers'})`);
              }
              try {
                await runSystemctlControl('restart', entry.unit);
                startedUnits.push(entry.unit);
              } catch (err) {
                serviceWarnings.push(`${entry.unit} failed to start (${err instanceof Error ? err.message : 'error'})`);
              }
            }
          }
        }

        let message = 'Saved DGIdGateway routes, YSFParrot port, and per-channel bridge INI files.';
        if (startedUnits.length > 0) {
          message = `Saved DG-ID routes, enabled on boot, and started: ${startedUnits.join(', ')}.`;
        }
        if (serviceWarnings.length > 0) {
          message = `${message} Warning: ${serviceWarnings.join('; ')}`;
        }

        res.json({
          ok: true,
          startedUnits,
          warnings: serviceWarnings,
          message,
          data: await buildYsfServicesPayload(),
        });
        return;
      }

      res.json({
        ok: true,
        message: 'Saved DGIdGateway routes, YSFParrot port, and per-channel bridge INI files.',
        data: await buildYsfServicesPayload(),
      });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to save YSF services config.' });
    }
  });

  app.post('/api/ysf-services/routing-mode', async (req: Request, res: Response) => {
    const mode = String(req.body?.mode || '').trim().toLowerCase();
    if (mode !== 'ysfgateway' && mode !== 'dgidgateway') {
      res.status(400).json({ detail: "mode must be 'ysfgateway' or 'dgidgateway'." });
      return;
    }

    const cfgDir = path.dirname(MMDVM_INI_PATH);
    const ysfPath = path.join(cfgDir, 'YSFGateway.ini');
    const dgidCfg = readDgidConfig();

    let ysfRpt = 3200;
    let ysfLocal = 4200;
    if (mode === 'dgidgateway') {
      const gwRoute = dgidCfg.routes.find((r) => r.dgId === 0 && r.type === 'Gateway');
      ysfLocal = gwRoute ? gwRoute.port : 42025;
      ysfRpt = gwRoute ? gwRoute.local : 42026;
      patchIniFilePreservingComments(dgidCfg.iniPath, {
        General: { RptAddress: '127.0.0.1', RptPort: '3200', LocalAddress: '127.0.0.1', LocalPort: '4200' },
      });
      if (fs.existsSync(ysfPath)) {
        patchIniFilePreservingComments(ysfPath, {
          General: {
            RptAddress: '127.0.0.1',
            RptPort: String(ysfRpt),
            LocalAddress: '127.0.0.1',
            LocalPort: String(ysfLocal),
          },
        });
      }
    } else if (fs.existsSync(ysfPath)) {
      patchIniFilePreservingComments(ysfPath, {
        General: { RptAddress: '127.0.0.1', RptPort: '3200', LocalAddress: '127.0.0.1', LocalPort: '4200' },
      });
    }

    const instances = loadDgidInstances(cfgDir);

    if (MOCK_MODE) {
      mockYsfServices.dgidgateway = mode === 'dgidgateway';
      mockYsfServices.ysfgateway = mode === 'ysfgateway';
      for (const [idStr, inst] of Object.entries(instances)) {
        const unit = bridgeServiceUnit(inst.type, Number(idStr));
        if (unit) mockDgidInstances[unit] = mode === 'dgidgateway';
      }
      const ts = new Date().toISOString().replace('T', ' ').slice(0, 23);
      appendLogLineAndBroadcast(
        `I: ${ts} YSF routing mode set to ${mode} (YSFGateway ${ysfRpt}/${ysfLocal}) [MOCK_MODE]`,
      );
    } else {
      if (mode === 'dgidgateway') {
        try {
          await runSystemctlBootToggle('disable', 'ysfgateway.service');
        } catch {
          // ignore
        }
        if (await isUnitRunningSafe('ysfgateway.service')) {
          await restartUnitIfAvailable('ysfgateway.service');
        }
        try {
          await runSystemctlBootToggle('enable', 'dgidgateway.service');
        } catch {
          // ignore
        }
        await runSystemctlControl('restart', 'dgidgateway.service');
        for (const [idStr, inst] of Object.entries(instances)) {
          const unit = bridgeServiceUnit(inst.type, Number(idStr));
          if (unit && fs.existsSync(`/usr/local/bin/${inst.type}`)) {
            try {
              await runSystemctlBootToggle('enable', unit);
            } catch {
              // ignore
            }
            await restartUnitIfAvailable(unit);
          }
        }
      } else {
        for (const [idStr, inst] of Object.entries(instances)) {
          const unit = bridgeServiceUnit(inst.type, Number(idStr));
          if (unit) {
            try {
              await runSystemctlControl('stop', unit);
            } catch {
              // ignore
            }
          }
        }
        try {
          await runSystemctlControl('stop', 'dgidgateway.service');
        } catch {
          // ignore if already stopped
        }
        try {
          await runSystemctlBootToggle('disable', 'dgidgateway.service');
        } catch {
          // ignore
        }
        try {
          await runSystemctlBootToggle('enable', 'ysfgateway.service');
        } catch {
          // ignore
        }
        await restartUnitIfAvailable('ysfgateway.service');
      }
    }

    const message =
      mode === 'dgidgateway'
        ? `DG-ID enabled (DGIdGateway on UDP 3200/4200, YSFGateway chained on ${ysfLocal}/${ysfRpt}).`
        : 'DG-ID disabled (direct YSFGateway active on UDP 3200/4200 for Talkgroup & Reflector Connections).';
    res.json({ ok: true, message, data: await buildYsfServicesPayload() });
  });

  app.post('/api/ysf-services/broker/allocate', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const routeType = String(body.type || '').trim();
      if (!ALLOWED_DGID_TYPES.has(routeType)) {
        res.status(400).json({ detail: `Unsupported route type '${routeType}'.` });
        return;
      }
      const preferredDgId = body.preferredDgId !== undefined && body.preferredDgId !== null ? Number(body.preferredDgId) : null;
      const targetTg = body.targetTg !== undefined && body.targetTg !== null ? Number(body.targetTg) : null;

      const cfgDir = path.dirname(MMDVM_INI_PATH);
      const dgidCfg = readDgidConfig();
      const parrotPort = readYsfParrotPort();
      const ysfPath = path.join(cfgDir, 'YSFGateway.ini');
      const ysfSec = fs.existsSync(ysfPath) ? parseIniToSections(fs.readFileSync(ysfPath, 'utf-8')) : {};
      const ysfLocalPort = Number.parseInt(ysfSec.General?.LocalPort || '4200', 10) || 4200;
      const routingMode = mockYsfServices.dgidgateway || ysfLocalPort !== 4200 ? 'dgidgateway' : 'ysfgateway';
      const instances = loadDgidInstances(cfgDir);
      const stationMeta = readStationMeta(cfgDir);

      let routesForScan: DgidRouteRecord[] = dgidCfg.routes;
      if (Array.isArray(body.draftRoutes)) {
        routesForScan = [];
        for (const item of body.draftRoutes) {
          if (!item || typeof item !== 'object') continue;
          const dg = Number(item.dgId);
          if (!Number.isInteger(dg) || dg < 0 || dg > 99) continue;
          const rType = String(item.type || 'YSF');
          routesForScan.push({
            dgId: dg,
            type: rType,
            static: Boolean(item.static),
            address: String(item.address || '127.0.0.1'),
            port: Number(item.port) || 42000,
            local: Number(item.local) || 42030,
            rfHangTime: Number(item.rfHangTime) || 120,
            netHangTime: Number(item.netHangTime) || 60,
            debug: Boolean(item.debug),
            comment: String(item.comment || ''),
          });
          if (item.bridgeConfig && typeof item.bridgeConfig === 'object' && DGID_BRIDGE_TYPES.has(rType)) {
            const bc = item.bridgeConfig as Record<string, unknown>;
            try {
              instances[dg] = sanitizeBridgeInstance(
                dg,
                rType,
                bc,
                instances[dg],
                stationMeta,
                Number(bc.outboundLocalPort) || OUTBOUND_POOLS[rType][0],
              );
            } catch {
              // ignore invalid draft field
            }
          }
        }
      }

      const allocated = allocateRouteResources(
        cfgDir,
        routesForScan,
        instances,
        parrotPort,
        routingMode,
        routeType,
        preferredDgId,
        targetTg,
      );
      const bridgePub = allocated.bridgeConfig
        ? publicBridgePayload(allocated.route, allocated.bridgeConfig, cfgDir, stationMeta, false, 'STOPPED')
        : null;
      res.json({ ok: true, route: { ...allocated.route, bridgeConfig: bridgePub } });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to allocate DG-ID route.' });
    }
  });

  app.post('/api/ysf-services/broker/rebalance', async (_req: Request, res: Response) => {
    try {
      const cfgDir = path.dirname(MMDVM_INI_PATH);
      const existing = readDgidConfig();
      const parrotPort = readYsfParrotPort();
      const instances = loadDgidInstances(cfgDir);

      const { routes: newRoutes, instances: newInstances, changes } = rebalanceAllRoutes(
        cfgDir,
        existing.routes,
        instances,
        parrotPort,
      );

      writeDgidIniFromRoutes(existing, existing.rfHangTime, existing.netHangTime, existing.bleep, existing.debug, newRoutes);
      saveDgidInstances(cfgDir, newInstances);
      generateBridgeIniFiles(cfgDir, newRoutes, newInstances);

      const ysfPath = path.join(cfgDir, 'YSFGateway.ini');
      const ysfSec = fs.existsSync(ysfPath) ? parseIniToSections(fs.readFileSync(ysfPath, 'utf-8')) : {};
      const ysfLocalPort = Number.parseInt(ysfSec.General?.LocalPort || '4200', 10) || 4200;
      if ((mockYsfServices.dgidgateway || ysfLocalPort !== 4200) && fs.existsSync(ysfPath)) {
        const gwRoute = newRoutes.find((r) => r.dgId === 0 && r.type === 'Gateway');
        const chainLocal = gwRoute ? gwRoute.port : 42025;
        const chainRpt = gwRoute ? gwRoute.local : 42026;
        patchIniFilePreservingComments(ysfPath, {
          General: {
            RptAddress: '127.0.0.1',
            RptPort: String(chainRpt),
            LocalAddress: '127.0.0.1',
            LocalPort: String(chainLocal),
          },
        });
      }

      for (const [idStr, inst] of Object.entries(newInstances)) {
        const unit = bridgeServiceUnit(inst.type, Number(idStr));
        if (!unit || !isAllowedSystemdUnit(unit)) continue;
        if (MOCK_MODE) {
          mockDgidInstances[unit] = true;
        } else if (fs.existsSync(`/usr/local/bin/${inst.type}`)) {
          try {
            await runSystemctlBootToggle('enable', unit);
          } catch {
            // ignore
          }
          await restartUnitIfAvailable(unit);
        }
      }

      const message =
        changes.length > 0
          ? `Port Broker resolved ${changes.length} conflict(s), regenerated bridge INI files, and restarted bridge services.`
          : 'All UDP ports, BrandMeister SSIDs, and divergent frequencies are already collision-free.';
      res.json({ ok: true, changes, message, data: await buildYsfServicesPayload() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to rebalance DG-ID ports.' });
    }
  });

  app.post('/api/ysf-services/broker/disable-global-crossmodes', async (_req: Request, res: Response) => {
    try {
      const cfgDir = path.dirname(MMDVM_INI_PATH);
      const conflicts = readGlobalCrossModeConflicts(cfgDir);
      const disabled = conflicts.map((c) => c.section);
      if (disabled.length > 0 && fs.existsSync(CROSSMODE_INI_PATH)) {
        const updates: Record<string, Record<string, string>> = {};
        for (const sec of disabled) {
          updates[sec] = { Enable: '0' };
        }
        patchIniFilePreservingComments(CROSSMODE_INI_PATH, updates);
      }
      if (MOCK_MODE) {
        for (const sec of disabled) {
          const key = sec.toLowerCase() as CrossModeBridgeId;
          if (key in mockBridgeRunning) mockBridgeRunning[key] = false;
        }
      } else {
        for (const sec of disabled) {
          try {
            await runSystemctlControl('stop', `${sec.toLowerCase()}.service`);
          } catch {
            // ignore
          }
        }
      }
      const message =
        disabled.length > 0
          ? `Disabled global CrossMode.ini bridge(s): ${disabled.join(', ')}.`
          : 'All global CrossMode.ini YSF bridges are already disabled.';
      res.json({ ok: true, disabled, message, data: await buildYsfServicesPayload() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to disable global cross-modes.' });
    }
  });

  app.post('/api/ysf-services/instances/:dgId/:action', async (req: Request, res: Response) => {
    const dgId = Number.parseInt(String(req.params.dgId || ''), 10);
    const action = String(req.params.action || '').toLowerCase();
    if (!Number.isInteger(dgId) || dgId < 0 || dgId > 99) {
      res.status(400).json({ detail: 'DG-ID must be between 0 and 99.' });
      return;
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      res.status(400).json({ detail: 'Unsupported action.' });
      return;
    }

    const cfgDir = path.dirname(MMDVM_INI_PATH);
    const dgidCfg = readDgidConfig();
    const route = dgidCfg.routes.find((r) => r.dgId === dgId);
    if (!route || !DGID_BRIDGE_TYPES.has(route.type)) {
      res.status(404).json({
        detail: `DG-ID ${dgId} is not saved as a managed YSF2DMR/YSF2P25/YSF2NXDN bridge route yet. Save changes first.`,
      });
      return;
    }

    const unit = bridgeServiceUnit(route.type, dgId);
    if (!unit || !isAllowedSystemdUnit(unit)) {
      res.status(400).json({ detail: 'Unsupported bridge service unit.' });
      return;
    }

    const instances = loadDgidInstances(cfgDir);
    const stationMeta = readStationMeta(cfgDir);
    if (!instances[dgId]) {
      instances[dgId] = sanitizeBridgeInstance(dgId, route.type, null, undefined, stationMeta, OUTBOUND_POOLS[route.type][0] + dgId);
      saveDgidInstances(cfgDir, instances);
    }
    generateBridgeIniFiles(cfgDir, dgidCfg.routes, instances);

    if (MOCK_MODE) {
      mockDgidInstances[unit] = action === 'start' || action === 'restart';
      const ts = new Date().toISOString().replace('T', ' ').slice(0, 23);
      appendLogLineAndBroadcast(`I: ${ts} systemctl ${action} ${unit}: ok (MOCK_MODE)`);
    } else {
      if (action === 'start' || action === 'restart') {
        try {
          await runSystemctlBootToggle('enable', unit);
        } catch {
          // ignore if already enabled
        }
      }
      await runSystemctlControl(action as 'start' | 'stop' | 'restart', unit);
    }

    res.json({ ok: true, unit, message: `${unit} ${action} completed.`, data: await buildYsfServicesPayload() });
  });

  app.post('/api/ysf-services/:service/:action', async (req: Request, res: Response) => {
    const key = String(req.params.service || '').toLowerCase();
    const action = String(req.params.action || '').toLowerCase();
    if (!(key in YSF_SERVICE_UNITS)) {
      res.status(400).json({ detail: 'Unsupported YSF service.' });
      return;
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      res.status(400).json({ detail: 'Unsupported action.' });
      return;
    }
    const unit = YSF_SERVICE_UNITS[key];
    if (MOCK_MODE) {
      mockYsfServices[key] = action === 'start' || action === 'restart';
      const ts = new Date().toISOString().replace('T', ' ').slice(0, 23);
      appendLogLineAndBroadcast(`I: ${ts} systemctl ${action} ${unit}: ok (MOCK_MODE)`);
    } else {
      await runSystemctlControl(action as 'start' | 'stop' | 'restart', unit);
    }
    res.json({ ok: true, message: `${unit} ${action} completed.`, data: await buildYsfServicesPayload() });
  });

  // 7c. Service Manager & Host Power Controls (Setup -> Service)
  const MANAGED_SERVICE_CATALOG: Array<{
    unit: string;
    name: string;
    category: 'core' | 'gateway' | 'bridge' | 'display';
    description: string;
    defaultBoot: boolean;
  }> = [
    {
      unit: 'mmdvmhost.service',
      name: 'MMDVMHost',
      category: 'core',
      description: 'Multi-mode digital voice modem host daemon',
      defaultBoot: true,
    },
    {
      unit: 'asterisk.service',
      name: 'AllStarLink (Asterisk)',
      category: 'core',
      description: 'AllStarLink / Asterisk VoIP radio node daemon (if installed)',
      defaultBoot: false,
    },
    {
      unit: 'dmrgateway.service',
      name: 'DMRGateway',
      category: 'gateway',
      description: 'DMR network gateway bridging MMDVMHost to BrandMeister / DMR masters',
      defaultBoot: true,
    },
    {
      unit: 'ysfgateway.service',
      name: 'YSFGateway',
      category: 'gateway',
      description: 'Yaesu System Fusion reflector gateway (default YSF router)',
      defaultBoot: true,
    },
    {
      unit: 'ysfparrot.service',
      name: 'YSFParrot',
      category: 'gateway',
      description: 'Local YSF echo and audio test reflector',
      defaultBoot: true,
    },
    {
      unit: 'dgidgateway.service',
      name: 'DGIdGateway',
      category: 'gateway',
      description: 'Yaesu System Fusion DG-ID multi-route gateway (disabled by default)',
      defaultBoot: false,
    },
    {
      unit: 'p25gateway.service',
      name: 'P25Gateway',
      category: 'gateway',
      description: 'APCO Project 25 reflector gateway (disabled on boot)',
      defaultBoot: false,
    },
    {
      unit: 'nxdngateway.service',
      name: 'NXDNGateway',
      category: 'gateway',
      description: 'NXDN reflector gateway (disabled on boot)',
      defaultBoot: false,
    },
    {
      unit: 'multistarconsole-oled.service',
      name: 'OLED Display',
      category: 'display',
      description: 'I2C OLED station status display daemon',
      defaultBoot: true,
    },
    {
      unit: 'ysf2dmr.service',
      name: 'YSF2DMR',
      category: 'bridge',
      description: 'Global YSF to DMR cross-mode bridge',
      defaultBoot: false,
    },
    {
      unit: 'dmr2ysf.service',
      name: 'DMR2YSF',
      category: 'bridge',
      description: 'Global DMR to YSF cross-mode bridge',
      defaultBoot: false,
    },
    {
      unit: 'ysf2p25.service',
      name: 'YSF2P25',
      category: 'bridge',
      description: 'Global YSF to P25 cross-mode bridge',
      defaultBoot: false,
    },
    {
      unit: 'ysf2nxdn.service',
      name: 'YSF2NXDN',
      category: 'bridge',
      description: 'Global YSF to NXDN cross-mode bridge',
      defaultBoot: false,
    },
    {
      unit: 'dmr2nxdn.service',
      name: 'DMR2NXDN',
      category: 'bridge',
      description: 'Global DMR to NXDN cross-mode bridge',
      defaultBoot: false,
    },
  ];

  const getMockUnitRunning = (unit: string): boolean => {
    if (unit === MMDVM_SERVICE) return mockRunning;
    if (unit === 'dgidgateway.service') return Boolean(mockYsfServices.dgidgateway);
    if (unit === 'ysfparrot.service') return Boolean(mockYsfServices.ysfparrot);
    if (unit === 'ysfgateway.service') return Boolean(mockYsfServices.ysfgateway);
    if (unit in mockExtraServices) return Boolean(mockExtraServices[unit]);
    if (unit.endsWith('.service')) {
      const base = unit.slice(0, -8) as CrossModeBridgeId;
      if (ALLOWED_BRIDGE_SET.has(base)) return Boolean(mockBridgeRunning[base]);
    }
    if (DGID_TEMPLATE_UNIT_RE.test(unit)) return Boolean(mockDgidInstances[unit]);
    return false;
  };

  const setMockUnitRunning = (unit: string, running: boolean): void => {
    if (unit === MMDVM_SERVICE) {
      mockRunning = running;
      if (running) {
        mockStartedAt = Date.now();
      } else {
        activeTransmission = null;
      }
      return;
    }
    if (unit === 'dgidgateway.service') {
      mockYsfServices.dgidgateway = running;
      return;
    }
    if (unit === 'ysfparrot.service') {
      mockYsfServices.ysfparrot = running;
      return;
    }
    if (unit === 'ysfgateway.service') {
      mockYsfServices.ysfgateway = running;
      return;
    }
    if (unit in mockExtraServices) {
      mockExtraServices[unit] = running;
      return;
    }
    if (unit.endsWith('.service')) {
      const base = unit.slice(0, -8) as CrossModeBridgeId;
      if (ALLOWED_BRIDGE_SET.has(base)) {
        mockBridgeRunning[base] = running;
        return;
      }
    }
    if (DGID_TEMPLATE_UNIT_RE.test(unit)) {
      mockDgidInstances[unit] = running;
    }
  };

  const querySystemdUnitDetailed = async (unit: string) => {
    if (!isAllowedSystemdUnit(unit)) {
      throw new Error(`Unsupported systemd unit: ${unit}`);
    }
    const { stdout, stderr } = await execFileAsync(
      'systemctl',
      [
        'show',
        unit,
        '--property=ActiveState,SubState,LoadState,UnitFileState,ActiveEnterTimestampMonotonic',
        '--no-pager',
      ],
      { timeout: 5000 },
    );
    const raw = (stdout || stderr).trim();
    const props: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    const activeState = (props.ActiveState || '').toLowerCase();
    const subState = (props.SubState || '').toLowerCase();
    const loadState = (props.LoadState || '').toLowerCase();
    const unitFileState = (props.UnitFileState || '').toLowerCase();
    const running = activeState === 'active';
    const state = running
      ? 'RUNNING'
      : activeState === 'inactive' || activeState === 'deactivating' || activeState === 'failed'
        ? 'STOPPED'
        : 'UNKNOWN';
    const installed = loadState !== 'not-found' && Boolean(loadState);
    let enabledOnBoot: boolean | null = null;
    if (unitFileState === 'enabled' || unitFileState === 'enabled-runtime' || unitFileState === 'static') {
      enabledOnBoot = true;
    } else if (unitFileState === 'disabled' || unitFileState === 'masked' || unitFileState === 'indirect') {
      enabledOnBoot = false;
    }
    return {
      running,
      state,
      subState: subState || null,
      enabledOnBoot,
      uptimeSeconds: null as number | null,
      installed,
    };
  };

  const buildServicesOverview = async () => {
    const catalog = [...MANAGED_SERVICE_CATALOG];
    try {
      const dgidCfg = readDgidConfig();
      for (const route of dgidCfg.routes) {
        if (route.type === 'YSF2DMR' || route.type === 'YSF2P25' || route.type === 'YSF2NXDN') {
          const unit = `multistar-${route.type.toLowerCase()}@${String(route.dgId).padStart(2, '0')}.service`;
          if (isAllowedSystemdUnit(unit) && !catalog.some((c) => c.unit === unit)) {
            catalog.push({
              unit,
              name: `${route.type} (DG-ID ${route.dgId})`,
              category: 'bridge',
              description: `Per-DG-ID ${route.type} bridge instance for slot ${route.dgId}`,
              defaultBoot: true,
            });
          }
        }
      }
    } catch {
      // ignore if DGIdGateway.ini isn't present
    }

    const mockUptime = Math.max(0, Math.floor((Date.now() - mockStartedAt) / 1000));
    const services = await Promise.all(
      catalog.map(async (item) => {
        if (MOCK_MODE) {
          const running = getMockUnitRunning(item.unit);
          return {
            unit: item.unit,
            name: item.name,
            category: item.category,
            description: item.description,
            running,
            state: running ? 'RUNNING' : 'STOPPED',
            subState: running ? 'running' : 'dead',
            enabledOnBoot: item.defaultBoot,
            uptimeSeconds: running ? mockUptime : null,
            installed: true,
          };
        }
        try {
          const details = await querySystemdUnitDetailed(item.unit);
          return {
            unit: item.unit,
            name: item.name,
            category: item.category,
            description: item.description,
            ...details,
          };
        } catch {
          return {
            unit: item.unit,
            name: item.name,
            category: item.category,
            description: item.description,
            running: false,
            state: 'UNAVAILABLE',
            subState: null,
            enabledOnBoot: null,
            uptimeSeconds: null,
            installed: false,
          };
        }
      }),
    );

    return {
      hostname: os.hostname(),
      platform: `${os.platform()} ${os.arch()}`,
      hostUptimeSeconds: Math.floor(os.uptime()),
      mockMode: MOCK_MODE,
      services,
    };
  };

  app.get('/api/services', async (_req: Request, res: Response) => {
    res.json(await buildServicesOverview());
  });

  app.post('/api/services/:unit/:action', async (req: Request, res: Response) => {
    const unit = String(req.params.unit || '').trim();
    const action = String(req.params.action || '').trim().toLowerCase();
    if (!ALLOWED_ACTIONS.has(action)) {
      res.status(400).json({ detail: 'Unsupported action. Allowed: start, stop, restart.' });
      return;
    }
    if (!isAllowedSystemdUnit(unit)) {
      res.status(400).json({ detail: 'Unsupported systemd unit.' });
      return;
    }

    try {
      let mmdvmStatus: unknown = undefined;
      if (unit === MMDVM_SERVICE) {
        const result = await performLocalServiceAction(action as 'start' | 'stop' | 'restart');
        mmdvmStatus = result.status;
      } else if (MOCK_MODE) {
        setMockUnitRunning(unit, action === 'start' || action === 'restart');
        appendLogLineAndBroadcast(
          `I: ${formatMmdvmTimestamp()} systemctl ${action} ${unit}: ok (MOCK_MODE)`,
        );
      } else {
        await runSystemctlControl(action as 'start' | 'stop' | 'restart', unit);
      }
      const overview = await buildServicesOverview();
      const past = action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'restarted';
      res.json({
        ok: true,
        unit,
        action,
        message: `${unit} ${past} via systemd.`,
        overview,
        ...(mmdvmStatus ? { mmdvmStatus } : {}),
      });
    } catch (err) {
      res.status(503).json({
        detail: err instanceof Error ? err.message : `Failed to ${action} ${unit}`,
      });
    }
  });

  app.post('/api/system/power/:action', async (req: Request, res: Response) => {
    const action = String(req.params.action || '').trim().toLowerCase();
    const powerMap: Record<string, 'reboot' | 'poweroff'> = {
      reboot: 'reboot',
      shutdown: 'poweroff',
    };
    const sysVerb = powerMap[action];
    if (!sysVerb) {
      res.status(400).json({ detail: 'Unsupported power action. Allowed: reboot, shutdown.' });
      return;
    }
    if (!req.body || req.body.confirm !== true) {
      res.status(400).json({ detail: 'Explicit confirmation is required for host power actions.' });
      return;
    }

    if (MOCK_MODE) {
      appendLogLineAndBroadcast(
        `M: ${formatMmdvmTimestamp()} Host ${action} requested via systemctl ${sysVerb} (MOCK_MODE simulated)`,
      );
      res.json({
        ok: true,
        action,
        simulated: true,
        message: `Simulated host ${action} (Mock Mode). On a Raspberry Pi / Linux host this runs systemctl ${sysVerb}.`,
      });
      return;
    }

    const isRoot = typeof process.geteuid === 'function' && process.geteuid() === 0;
    if (!isRoot) {
      try {
        await execFileAsync('sudo', ['-n', '-l', '/usr/bin/systemctl', sysVerb], { timeout: 5000 });
      } catch {
        res.status(403).json({
          detail: `Passwordless sudo for 'systemctl ${sysVerb}' is not configured yet. Click GitHub Update or re-run install.sh.`,
        });
        return;
      }
    }

    setTimeout(() => {
      const cmd = isRoot ? '/usr/bin/systemctl' : 'sudo';
      const args = isRoot ? [sysVerb] : ['-n', '/usr/bin/systemctl', sysVerb];
      void execFileAsync(cmd, args, { timeout: 15_000 }).catch(() => undefined);
    }, 1200);

    res.json({
      ok: true,
      action,
      simulated: false,
      message:
        action === 'reboot'
          ? 'Host reboot initiated. The dashboard will reconnect once the system finishes booting.'
          : 'Host shutdown initiated. Wait for activity LEDs to stop before disconnecting power.',
    });
  });

  // 7d. Networking & Wi-Fi Hotspot API (Setup -> Networking)
  const networkManager = new ExpressNetworkManager(path.dirname(MMDVM_INI_PATH), MOCK_MODE);

  app.get('/api/network', async (_req: Request, res: Response) => {
    res.json(await networkManager.getStatus());
  });

  app.post('/api/network/wifi/scan', async (_req: Request, res: Response) => {
    const networks = await networkManager.scanWifi();
    res.json({ ok: true, networks });
  });

  app.post('/api/network/wifi/connect', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await networkManager.wifiConnect(
        String(body.ssid || ''),
        String(body.password || ''),
        body.iface ? String(body.iface) : undefined,
      );
      res.json({ ok: true, message: result.message, network: await networkManager.getStatus() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to connect to Wi-Fi.' });
    }
  });

  app.post('/api/network/wifi/activate', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await networkManager.wifiActivate(String(body.name || ''));
      res.json({ ok: true, message: result.message, network: await networkManager.getStatus() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to activate Wi-Fi profile.' });
    }
  });

  app.post('/api/network/wifi/forget', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await networkManager.wifiForget(String(body.name || ''));
      res.json({ ok: true, message: result.message, network: await networkManager.getStatus() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to forget Wi-Fi profile.' });
    }
  });

  app.post('/api/network/wifi/priority', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await networkManager.wifiSetPriority({
        order: 'order' in body ? body.order : undefined,
        name: 'name' in body ? body.name : undefined,
        priority: 'priority' in body ? body.priority : undefined,
      });
      res.json({ ok: true, message: result.message, network: await networkManager.getStatus() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to update Wi-Fi priority.' });
    }
  });

  app.post('/api/network/interface/ipv4', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await networkManager.configureInterfaceIpv4({
        iface: String(body.iface || ''),
        method: String(body.method || 'dhcp'),
        cidr: body.cidr ? String(body.cidr) : undefined,
        gateway: body.gateway ? String(body.gateway) : undefined,
        dns: body.dns,
      });
      res.json({ ok: true, message: result.message, network: await networkManager.getStatus() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to configure IPv4.' });
    }
  });

  app.post('/api/network/hotspot/:action', async (req: Request, res: Response) => {
    const action = String(req.params.action || '').trim().toLowerCase();
    if (action !== 'start' && action !== 'stop' && action !== 'config') {
      res.status(400).json({ detail: 'Unsupported hotspot action. Allowed: start, stop, config.' });
      return;
    }
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await networkManager.hotspotAction(action, body);
      res.json({ ok: true, message: result.message, network: await networkManager.getStatus() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : `Failed to ${action} Wi-Fi Hotspot.` });
    }
  });

  app.post('/api/network/nat', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await networkManager.configureNat({
        wifiToEthEnabled: body.wifiToEthEnabled !== undefined ? Boolean(body.wifiToEthEnabled) : undefined,
        ethToWifiEnabled: body.ethToWifiEnabled !== undefined ? Boolean(body.ethToWifiEnabled) : undefined,
        ethShareCidr: body.ethShareCidr ? String(body.ethShareCidr) : undefined,
        autoFallbackOnBoot: body.autoFallbackOnBoot !== undefined ? Boolean(body.autoFallbackOnBoot) : undefined,
      });
      res.json({ ok: true, message: result.message, network: await networkManager.getStatus() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to update NAT settings.' });
    }
  });

  app.post('/api/network/eth-setup', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await networkManager.ethSetupAction({
        mode: body.mode ? String(body.mode) : 'start',
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
        cidr: body.cidr ? String(body.cidr) : undefined,
      });
      res.json({ ok: true, message: result.message, network: await networkManager.getStatus() });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to update direct eth0 setup mode.' });
    }
  });

  app.post('/api/network/wifi/client-mode', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await networkManager.enterWifiClientMode(body.iface ? String(body.iface) : undefined);
      res.json({
        ok: true,
        message: result.message,
        networks: result.networks,
        network: await networkManager.getStatus(),
      });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Failed to switch Wi-Fi to client mode.' });
    }
  });

  // 8. Safe allowlisted inspection of MultiStarConsole installer, systemd, config & backend source files
  app.get('/api/project-files', (_req: Request, res: Response) => {
    const files: Array<{ key: string; label: string; language: string; content: string }> = [];
    for (const [key, meta] of Object.entries(INSPECTABLE_FILES)) {
      const resolved = path.resolve(ROOT_DIR, meta.relPath);
      if (!resolved.startsWith(ROOT_DIR + path.sep)) continue;
      if (fs.existsSync(resolved)) {
        const raw = fs.readFileSync(resolved, 'utf-8');
        files.push({
          key,
          label: meta.label,
          language: meta.language,
          content: key.endsWith('.ini') ? maskIniSecrets(raw) : raw,
        });
      }
    }
    res.json({ files });
  });

  // Mount Vite in dev mode or static dist in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MultiStarConsole preview server listening on http://0.0.0.0:${PORT} (MOCK_MODE=${MOCK_MODE})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start MultiStarConsole server:', err);
  process.exit(1);
});
