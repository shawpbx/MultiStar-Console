/**
 * Central UDP Port Broker & Per-DG-ID Cross-Mode Bridge INI Generator (Node.js / Express mirror).
 *
 * Mirrors backend/port_broker.py so the AI Studio Express preview and production FastAPI backend
 * share identical port allocation, collision detection, BrandMeister SSID/frequency divergence,
 * and per-DG-ID bridge INI generation behavior.
 */

import fs from 'node:fs';
import path from 'node:path';

export const ALLOWED_DGID_TYPES = new Set([
  'Gateway',
  'Parrot',
  'YSF',
  'FCS',
  'IMRS',
  'YSF2DMR',
  'YSF2P25',
  'YSF2NXDN',
]);

export const DGID_BRIDGE_TYPES = new Set(['YSF2DMR', 'YSF2P25', 'YSF2NXDN']);

const HOST_RE = /^[a-zA-Z0-9.-]{1,128}$/;

export const LOOPBACK_POOL: [number, number] = [42030, 42299];
export const OUTBOUND_POOLS: Record<string, [number, number]> = {
  YSF2DMR: [62040, 62199],
  YSF2P25: [42300, 42399],
  YSF2NXDN: [14030, 14199],
};

const INSTANCES_FILENAME = 'dgid-instances.json';
const DGID_INI_SUBDIR = 'dgid';

const DEFAULT_BRIDGE_DEFAULTS: Record<
  string,
  {
    targetTg: number;
    startupPc: number;
    slot: number;
    remoteAddress: string;
    remotePort: number;
    tgUnlink: number;
    enableWiresX: boolean;
  }
> = {
  YSF2DMR: {
    targetTg: 314483,
    startupPc: 0,
    slot: 2,
    remoteAddress: '3102.master.brandmeister.network',
    remotePort: 62031,
    tgUnlink: 4000,
    enableWiresX: true,
  },
  YSF2P25: {
    targetTg: 10200,
    startupPc: 0,
    slot: 2,
    remoteAddress: '127.0.0.1',
    remotePort: 42020,
    tgUnlink: 9999,
    enableWiresX: true,
  },
  YSF2NXDN: {
    targetTg: 65000,
    startupPc: 0,
    slot: 2,
    remoteAddress: '127.0.0.1',
    remotePort: 14021,
    tgUnlink: 9999,
    enableWiresX: true,
  },
};

const SERVICE_PREFIX_BY_TYPE: Record<string, string> = {
  YSF2DMR: 'multistar-ysf2dmr',
  YSF2P25: 'multistar-ysf2p25',
  YSF2NXDN: 'multistar-ysf2nxdn',
};

const INI_PREFIX_BY_TYPE: Record<string, string> = {
  YSF2DMR: 'ysf2dmr',
  YSF2P25: 'ysf2p25',
  YSF2NXDN: 'ysf2nxdn',
};

export interface DgidRouteRecord {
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
}

export interface StoredBridgeInstance {
  dgId: number;
  type: string;
  targetTg: number;
  startupPc: number;
  slot: number;
  dmrIdWithSsid: number;
  divergentFreqHz: number;
  remoteAddress: string;
  remotePort: number;
  outboundLocalPort: number;
  password: string;
  enableWiresX: boolean;
  tgUnlink: number;
}

export interface StationMeta {
  callsign: string;
  baseDmrId: string;
  rxFrequency: number;
  txFrequency: number;
  power: number;
  latitude: string;
  longitude: string;
  height: number;
  location: string;
  description: string;
  url: string;
}

export interface PortLedgerEntry {
  port: number;
  protocol: 'UDP';
  service: string;
  category: string;
  key: string;
  direction: 'bind' | 'peer';
  dgId: number | null;
  pairWith: number | null;
  detail: string;
  active: boolean;
}

export interface PortBrokerCollision {
  id: string;
  severity: 'critical' | 'warning';
  kind: string;
  port?: number | null;
  dgIds: number[];
  services: string[];
  message: string;
  fixHint: string;
}

export function bridgeServiceUnit(routeType: string, dgId: number): string | null {
  const prefix = SERVICE_PREFIX_BY_TYPE[routeType];
  if (!prefix || !Number.isInteger(dgId) || dgId < 0 || dgId > 99) return null;
  return `${prefix}@${String(dgId).padStart(2, '0')}.service`;
}

export function bridgeIniFilename(routeType: string, dgId: number): string | null {
  const prefix = INI_PREFIX_BY_TYPE[routeType];
  if (!prefix || !Number.isInteger(dgId) || dgId < 0 || dgId > 99) return null;
  return `${prefix}-dgid${String(dgId).padStart(2, '0')}.ini`;
}

function sanitizeSingleLine(val: unknown, maxLen = 80): string {
  return String(val ?? '')
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function parseIniSections(raw: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let current = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      current = trimmed.slice(1, -1).trim();
      if (!out[current]) out[current] = {};
      continue;
    }
    const idx = line.indexOf('=');
    if (idx > 0 && current) {
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      out[current][key] = val;
    }
  }
  return out;
}

function readIniFile(filePath: string): Record<string, Record<string, string>> {
  if (!fs.existsSync(filePath)) return {};
  try {
    return parseIniSections(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return {};
  }
}

function getInt(ini: Record<string, Record<string, string>>, sec: string, key: string, fallback = 0): number {
  const raw = ini[sec]?.[key]?.trim();
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function getBool(ini: Record<string, Record<string, string>>, sec: string, key: string, fallback = false): boolean {
  const raw = (ini[sec]?.[key] ?? (fallback ? '1' : '0')).trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function atomicWriteSecure(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.tmp.${process.pid}`);
  fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o640 });
  fs.renameSync(tmpPath, targetPath);
}

export function readStationMeta(cfgDir: string): StationMeta {
  const mmdvm = readIniFile(path.join(cfgDir, 'MMDVM.ini'));
  const dgid = readIniFile(path.join(cfgDir, 'DGIdGateway.ini'));

  const callsign = (mmdvm.General?.Callsign || dgid.General?.Callsign || 'N0CALL').trim() || 'N0CALL';
  const rawId = (mmdvm.General?.Id || dgid.General?.Id || '1234567').trim() || '1234567';
  const digits = rawId.replace(/\D/g, '');
  const baseDmrId = digits.length >= 7 ? digits.slice(0, 7) : (digits || '1234567').padEnd(7, '0');

  return {
    callsign,
    baseDmrId,
    rxFrequency: getInt(mmdvm, 'Info', 'RXFrequency', 435000000),
    txFrequency: getInt(mmdvm, 'Info', 'TXFrequency', 435000000),
    power: getInt(mmdvm, 'Info', 'Power', 1),
    latitude: (mmdvm.Info?.Latitude || '0.0').trim() || '0.0',
    longitude: (mmdvm.Info?.Longitude || '0.0').trim() || '0.0',
    height: getInt(mmdvm, 'Info', 'Height', 0),
    location: sanitizeSingleLine(mmdvm.Info?.Location || 'MultiStarConsole', 60),
    description: sanitizeSingleLine(mmdvm.Info?.Description || `${callsign}_MultiStar`, 60),
    url: sanitizeSingleLine(mmdvm.Info?.URL || 'https://multistar.local', 80),
  };
}

export function computeDivergentFreq(targetTg: number, usedFreqs: Set<number>): number {
  const base = 435_000_000 + (Math.abs(Math.trunc(targetTg)) % 999_999);
  let candidate = base;
  while (usedFreqs.has(candidate)) {
    candidate += 10;
    if (candidate > 439_999_990) {
      candidate = 435_000_000 + ((candidate - 435_000_000) % 999_990);
    }
  }
  return candidate;
}

export function computeUniqueDmrSsid(baseDmrId: string, dgId: number, usedIds: Set<number>): number {
  const base7 = baseDmrId.replace(/\D/g, '').slice(0, 7).padEnd(7, '0');
  const startSuffix = Math.max(1, Math.min(99, dgId > 0 ? dgId : 1));
  for (let offset = 0; offset < 100; offset += 1) {
    const suffix = ((startSuffix - 1 + offset) % 99) + 1;
    const candidate = Number.parseInt(`${base7}${String(suffix).padStart(2, '0')}`, 10);
    if (!usedIds.has(candidate)) return candidate;
  }
  return Number.parseInt(`${base7}${String(startSuffix).padStart(2, '0')}`, 10);
}

export function loadDgidInstances(cfgDir: string): Record<number, StoredBridgeInstance> {
  const filePath = path.join(cfgDir, INSTANCES_FILENAME);
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, StoredBridgeInstance>;
    const out: Record<number, StoredBridgeInstance> = {};
    for (const [k, v] of Object.entries(raw || {})) {
      if (!/^\d{1,2}$/.test(k) || !v || typeof v !== 'object') continue;
      const id = Number.parseInt(k, 10);
      if (id >= 0 && id <= 99) out[id] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveDgidInstances(cfgDir: string, instances: Record<number, StoredBridgeInstance>): void {
  const sorted: Record<string, StoredBridgeInstance> = {};
  for (const id of Object.keys(instances)
    .map((k) => Number.parseInt(k, 10))
    .sort((a, b) => a - b)) {
    sorted[String(id)] = instances[id];
  }
  atomicWriteSecure(path.join(cfgDir, INSTANCES_FILENAME), `${JSON.stringify(sorted, null, 2)}\n`);
}

export function sanitizeBridgeInstance(
  dgId: number,
  routeType: string,
  rawCfg: Record<string, unknown> | null | undefined,
  existingCfg: StoredBridgeInstance | undefined,
  stationMeta: StationMeta,
  fallbackOutboundPort: number,
): StoredBridgeInstance {
  const defaults = DEFAULT_BRIDGE_DEFAULTS[routeType];
  const src = rawCfg && typeof rawCfg === 'object' ? rawCfg : {};
  const prev = existingCfg || ({} as Partial<StoredBridgeInstance>);

  const intField = (key: keyof StoredBridgeInstance, def: number, lo: number, hi: number): number => {
    const rawVal = (src as Record<string, unknown>)[key] ?? prev[key] ?? def;
    const num = typeof rawVal === 'string' && /^\d+$/.test(rawVal.trim()) ? Number.parseInt(rawVal.trim(), 10) : Number(rawVal);
    if (typeof rawVal === 'boolean' || !Number.isInteger(num) || num < lo || num > hi) {
      throw new Error(`DG-ID ${dgId} ${String(key)} must be an integer between ${lo} and ${hi}.`);
    }
    return num;
  };

  const targetTg = intField('targetTg', defaults.targetTg, 1, 16_777_215);
  const startupPc = intField('startupPc', defaults.startupPc, 0, 1);
  const slot = intField('slot', defaults.slot, 1, 2);
  const remotePort = intField('remotePort', defaults.remotePort, 1, 65535);
  const outboundLocalPort = intField('outboundLocalPort', fallbackOutboundPort, 1024, 65535);
  const tgUnlink = intField('tgUnlink', defaults.tgUnlink, 0, 16_777_215);

  const defaultDmrId = Number.parseInt(
    `${stationMeta.baseDmrId}${String(Math.max(1, Math.min(99, dgId || 1))).padStart(2, '0')}`,
    10,
  );
  const dmrIdWithSsid = intField('dmrIdWithSsid', defaultDmrId, 100000, 999_999_999);
  const defaultFreq = 435_000_000 + (targetTg % 999_999);
  const divergentFreqHz = intField('divergentFreqHz', defaultFreq, 144_000_000, 1_300_000_000);

  const remoteAddress = String(src.remoteAddress || prev.remoteAddress || defaults.remoteAddress).trim();
  if (!HOST_RE.test(remoteAddress)) {
    throw new Error(`DG-ID ${dgId} invalid remoteAddress '${remoteAddress}'.`);
  }

  let password = prev.password || '';
  if (src.clearPassword === true) {
    password = '';
  } else if (typeof src.password === 'string' && src.password !== '') {
    password = sanitizeSingleLine(src.password, 128).replace(/"/g, '');
  }

  const enableWiresX = Boolean(src.enableWiresX ?? prev.enableWiresX ?? defaults.enableWiresX);

  return {
    dgId,
    type: routeType,
    targetTg,
    startupPc,
    slot,
    dmrIdWithSsid,
    divergentFreqHz,
    remoteAddress,
    remotePort,
    outboundLocalPort,
    password,
    enableWiresX,
    tgUnlink,
  };
}

export function renderBridgeIni(
  route: DgidRouteRecord,
  instance: StoredBridgeInstance,
  stationMeta: StationMeta,
  maskPassword = false,
): string {
  const dgId = route.dgId;
  const padId = String(dgId).padStart(2, '0');
  const displayPassword = maskPassword && instance.password ? '********' : instance.password;
  const enableWiresX = instance.enableWiresX ? 1 : 0;

  const common = [
    '[Info]',
    `; Divergent frequency encodes TG ${instance.targetTg} to prevent BrandMeister duplicate-repeater collisions`,
    `RXFrequency=${instance.divergentFreqHz}`,
    `TXFrequency=${instance.divergentFreqHz}`,
    `Power=${stationMeta.power}`,
    `Latitude=${stationMeta.latitude}`,
    `Longitude=${stationMeta.longitude}`,
    `Height=${stationMeta.height}`,
    `Location="${stationMeta.location}"`,
    `Description=${stationMeta.description}_DG${padId}`,
    `URL=${stationMeta.url}`,
    '',
    '[YSF Network]',
    `Callsign=${stationMeta.callsign}`,
    'Suffix=Y',
    'DstAddress=127.0.0.1',
    `DstPort=${route.local}`,
    'LocalAddress=127.0.0.1',
    `LocalPort=${route.port}`,
    `EnableWiresX=${enableWiresX}`,
    'RemoteGateway=0',
    'HangTime=1000',
    'WiresXMakeUpper=1',
    'Daemon=0',
    '',
  ];

  if (route.type === 'YSF2DMR') {
    return `${[
      ...common,
      '[DMR Network]',
      `Id=${instance.dmrIdWithSsid}`,
      `StartupDstId=${instance.targetTg}`,
      `StartupPC=${instance.startupPc}`,
      `Slot=${instance.slot}`,
      `Address=${instance.remoteAddress}`,
      `Port=${instance.remotePort}`,
      'Jitter=500',
      'EnableUnlink=1',
      `TGUnlink=${instance.tgUnlink}`,
      'PCUnlink=0',
      `Local=${instance.outboundLocalPort}`,
      `Password="${displayPassword}"`,
      'TGListFile=/etc/mmdvmhost/TGList_BM.txt',
      'Debug=0',
      '',
      '[DMR Id Lookup]',
      'File=/etc/mmdvmhost/DMRIds.dat',
      'Time=24',
      'DropUnknown=0',
      '',
      '[Log]',
      'DisplayLevel=1',
      'FileLevel=1',
      'FilePath=/var/log/mmdvm',
      `FileRoot=YSF2DMR-DG${padId}`,
    ].join('\n')}\n`;
  }

  if (route.type === 'YSF2P25') {
    return `${[
      ...common,
      '[P25 Network]',
      `Id=${instance.dmrIdWithSsid}`,
      `StartupDstId=${instance.targetTg}`,
      `DstAddress=${instance.remoteAddress}`,
      `DstPort=${instance.remotePort}`,
      'LocalAddress=127.0.0.1',
      `LocalPort=${instance.outboundLocalPort}`,
      'Debug=0',
      '',
      '[DMR Id Lookup]',
      'File=/etc/mmdvmhost/DMRIds.dat',
      'Time=24',
      'DropUnknown=0',
      '',
      '[Log]',
      'DisplayLevel=1',
      'FileLevel=1',
      'FilePath=/var/log/mmdvm',
      `FileRoot=YSF2P25-DG${padId}`,
    ].join('\n')}\n`;
  }

  return `${[
    ...common,
    '[NXDN Network]',
    `Id=${instance.dmrIdWithSsid % 65535 || 1}`,
    `StartupDstId=${instance.targetTg}`,
    `DstAddress=${instance.remoteAddress}`,
    `DstPort=${instance.remotePort}`,
    'LocalAddress=127.0.0.1',
    `LocalPort=${instance.outboundLocalPort}`,
    'Debug=0',
    '',
    '[NXDN Id Lookup]',
    'File=/etc/mmdvmhost/NXDN.csv',
    'Time=24',
    'DropUnknown=0',
    '',
    '[Log]',
    'DisplayLevel=1',
    'FileLevel=1',
    'FilePath=/var/log/mmdvm',
    `FileRoot=YSF2NXDN-DG${padId}`,
  ].join('\n')}\n`;
}

export function generateBridgeIniFiles(
  cfgDir: string,
  routes: DgidRouteRecord[],
  instances: Record<number, StoredBridgeInstance>,
): string[] {
  const dgidDir = path.join(cfgDir, DGID_INI_SUBDIR);
  fs.mkdirSync(dgidDir, { recursive: true });
  const stationMeta = readStationMeta(cfgDir);

  const activeNames = new Set<string>();
  const written: string[] = [];

  for (const route of routes) {
    if (!DGID_BRIDGE_TYPES.has(route.type)) continue;
    const inst = instances[route.dgId];
    if (!inst) continue;
    const fname = bridgeIniFilename(route.type, route.dgId);
    if (!fname) continue;
    const target = path.join(dgidDir, fname);
    atomicWriteSecure(target, renderBridgeIni(route, inst, stationMeta, false));
    activeNames.add(fname);
    written.push(target);
  }

  for (const fname of fs.readdirSync(dgidDir)) {
    if (/^ysf2(dmr|p25|nxdn)-dgid\d{2}\.ini$/.test(fname) && !activeNames.has(fname)) {
      try {
        fs.unlinkSync(path.join(dgidDir, fname));
      } catch {
        // ignore
      }
    }
  }

  return written;
}

export function readGlobalCrossModeConflicts(cfgDir: string) {
  const cm = readIniFile(path.join(cfgDir, 'CrossMode.ini'));
  const checks: Array<[string, string]> = [
    ['YSF2DMR', 'DMRNetworkLocal'],
    ['YSF2P25', 'P25LocalPort'],
    ['YSF2NXDN', 'NXDNLocalPort'],
  ];
  const conflicts: Array<{ section: string; localPort: number; reason: string }> = [];
  for (const [section, portKey] of checks) {
    if (cm[section] && getBool(cm, section, 'Enable', false)) {
      conflicts.push({
        section,
        localPort: getInt(cm, section, portKey, 0),
        reason: `Global CrossMode.ini [${section}] is enabled. Disable it so it does not conflict with DGIdGateway per-channel bridge routing.`,
      });
    }
  }
  return conflicts;
}

function collectAllBoundPorts(
  cfgDir: string,
  routes: DgidRouteRecord[],
  instances: Record<number, StoredBridgeInstance>,
  parrotPort: number,
  routingMode: string,
  ysfGatewayRunning?: boolean,
): { ledger: PortLedgerEntry[]; boundPorts: Set<number> } {
  const ledger: PortLedgerEntry[] = [];
  const add = (
    port: number,
    service: string,
    category: string,
    key: string,
    direction: 'bind' | 'peer',
    detail: string,
    opts?: { dgId?: number | null; pairWith?: number | null; active?: boolean },
  ) => {
    if (!port || port <= 0) return;
    ledger.push({
      port,
      protocol: 'UDP',
      service,
      category,
      key,
      direction,
      dgId: opts?.dgId ?? null,
      pairWith: opts?.pairWith ?? null,
      detail,
      active: opts?.active ?? true,
    });
  };

  const mmdvm = readIniFile(path.join(cfgDir, 'MMDVM.ini'));
  const ysf = readIniFile(path.join(cfgDir, 'YSFGateway.ini'));
  const p25 = readIniFile(path.join(cfgDir, 'P25Gateway.ini'));
  const nxdn = readIniFile(path.join(cfgDir, 'NXDNGateway.ini'));
  const dgid = readIniFile(path.join(cfgDir, 'DGIdGateway.ini'));
  const cm = readIniFile(path.join(cfgDir, 'CrossMode.ini'));

  const ysfNetEnabled = getBool(mmdvm, 'System Fusion Network', 'Enable', true);
  const mmdvmYsfLocal = getInt(mmdvm, 'System Fusion Network', 'LocalPort', 3200);
  const mmdvmYsfGw = getInt(mmdvm, 'System Fusion Network', 'GatewayPort', 4200);
  add(
    mmdvmYsfLocal,
    'MMDVMHost',
    'core',
    'System Fusion Network.LocalPort',
    'bind',
    `YSF radio RX from front-end (pairs with ${mmdvmYsfGw})`,
    { pairWith: mmdvmYsfGw, active: ysfNetEnabled },
  );
  if (getBool(mmdvm, 'DMR Network', 'Enable', false)) {
    add(getInt(mmdvm, 'DMR Network', 'Local', 62032), 'MMDVMHost', 'core', 'DMR Network.Local', 'bind', 'Native MMDVMHost DMR outbound local port');
  }
  if (getBool(mmdvm, 'P25 Network', 'Enable', false)) {
    add(getInt(mmdvm, 'P25 Network', 'LocalPort', 32010), 'MMDVMHost', 'core', 'P25 Network.LocalPort', 'bind', 'Native MMDVMHost P25 loopback RX');
  }
  if (getBool(mmdvm, 'NXDN Network', 'Enable', false)) {
    add(getInt(mmdvm, 'NXDN Network', 'LocalPort', 14020), 'MMDVMHost', 'core', 'NXDN Network.LocalPort', 'bind', 'Native MMDVMHost NXDN loopback RX');
  }

  const ysfActive = ysfGatewayRunning ?? routingMode === 'ysfgateway';
  const ysfLocal = getInt(ysf, 'General', 'LocalPort', 4200);
  const ysfRpt = getInt(ysf, 'General', 'RptPort', 3200);
  add(
    ysfLocal,
    'YSFGateway',
    'ysf',
    'General.LocalPort',
    'bind',
    routingMode === 'dgidgateway' ? 'Chained behind DG-ID 0' : 'Direct MMDVMHost YSF front-end',
    { pairWith: ysfRpt, active: ysfActive },
  );
  add(getInt(ysf, 'Network', 'Port', 42000), 'YSFGateway', 'ysf', 'Network.Port', 'bind', 'YSF reflector outbound/inbound UDP socket', {
    active: ysfActive,
  });
  if (getBool(ysf, 'Remote Commands', 'Enable', false)) {
    add(getInt(ysf, 'Remote Commands', 'Port', 6073), 'YSFGateway', 'ysf', 'Remote Commands.Port', 'bind', 'YSFGateway remote control socket', {
      active: ysfActive,
    });
  }

  add(parrotPort, 'YSFParrot', 'parrot', 'YSFPARROT_PORT', 'bind', 'Local C4FM voice echo server');

  add(getInt(p25, 'General', 'LocalPort', 42020), 'P25Gateway', 'p25', 'General.LocalPort', 'bind', 'P25Gateway local repeater/bridge intake', {
    pairWith: getInt(p25, 'General', 'RptPort', 32010),
  });
  add(getInt(p25, 'Network', 'Port', 42010), 'P25Gateway', 'p25', 'Network.Port', 'bind', 'P25 reflector WAN UDP socket');

  add(getInt(nxdn, 'General', 'LocalPort', 14021), 'NXDNGateway', 'nxdn', 'General.LocalPort', 'bind', 'NXDNGateway local repeater/bridge intake', {
    pairWith: getInt(nxdn, 'General', 'RptPort', 14020),
  });
  add(getInt(nxdn, 'Network', 'Port', 14050), 'NXDNGateway', 'nxdn', 'Network.Port', 'bind', 'NXDN reflector WAN UDP socket');

  for (const [sec, key] of [
    ['YSF2DMR', 'DMRNetworkLocal'],
    ['DMR2YSF', 'YSFLocalPort'],
    ['YSF2P25', 'P25LocalPort'],
    ['YSF2NXDN', 'NXDNLocalPort'],
    ['DMR2NXDN', 'NXDNLocalPort'],
  ] as const) {
    if (cm[sec] && getBool(cm, sec, 'Enable', false)) {
      add(getInt(cm, sec, key, 0), `CrossMode:${sec}`, 'crossmode', `${sec}.${key}`, 'bind', `Global CrossMode.ini [${sec}] bridge socket`);
    }
  }

  const dgidActive = routingMode === 'dgidgateway';
  add(getInt(dgid, 'General', 'LocalPort', 4200), 'DGIdGateway', 'dgid', 'General.LocalPort', 'bind', 'DG-ID multiplexer front-end from MMDVMHost', {
    pairWith: getInt(dgid, 'General', 'RptPort', 3200),
    active: dgidActive,
  });

  for (const route of routes) {
    const dgId = route.dgId;
    add(route.local, `DGIdGateway [DGId=${dgId}]`, 'dgid', `DGId=${dgId}.Local`, 'bind', `RX loopback from ${route.type} (pairs with TX ${route.port})`, {
      dgId,
      pairWith: route.port,
      active: dgidActive,
    });

    if (DGID_BRIDGE_TYPES.has(route.type)) {
      const inst = instances[dgId];
      const tgLabel = inst ? `TG ${inst.targetTg}` : 'unconfigured';
      const unitLabel = `${route.type}@${String(dgId).padStart(2, '0')}`;
      const cat = route.type === 'YSF2DMR' ? 'dmr' : route.type === 'YSF2P25' ? 'p25' : 'nxdn';
      add(route.port, unitLabel, cat, 'YSF Network.LocalPort', 'bind', `YSF loopback intake from DGId=${dgId} (${tgLabel})`, {
        dgId,
        pairWith: route.local,
        active: dgidActive,
      });
      if (inst) {
        const outKey =
          route.type === 'YSF2DMR'
            ? 'DMR Network.Local'
            : route.type === 'YSF2P25'
              ? 'P25 Network.LocalPort'
              : 'NXDN Network.LocalPort';
        add(
          inst.outboundLocalPort,
          unitLabel,
          cat,
          outKey,
          'bind',
          `Outbound ${route.type.slice(4)} socket -> ${inst.remoteAddress}:${inst.remotePort} (${tgLabel})`,
          { dgId, pairWith: inst.remotePort, active: dgidActive },
        );
      }
    }
  }

  const boundPorts = new Set(ledger.filter((e) => e.direction === 'bind').map((e) => e.port));
  ledger.sort((a, b) => (a.port !== b.port ? a.port - b.port : a.service.localeCompare(b.service)));
  return { ledger, boundPorts };
}

export function buildPortBrokerSummary(
  cfgDir: string,
  routes: DgidRouteRecord[],
  instances: Record<number, StoredBridgeInstance>,
  parrotPort: number,
  routingMode: string,
  ysfGatewayRunning?: boolean,
) {
  const { ledger } = collectAllBoundPorts(cfgDir, routes, instances, parrotPort, routingMode, ysfGatewayRunning);
  const collisions: PortBrokerCollision[] = [];

  const byPort = new Map<number, PortLedgerEntry[]>();
  for (const entry of ledger) {
    if (entry.direction === 'bind' && entry.active) {
      const arr = byPort.get(entry.port) || [];
      arr.push(entry);
      byPort.set(entry.port, arr);
    }
  }
  for (const [port, entries] of Array.from(byPort.entries()).sort((a, b) => a[0] - b[0])) {
    if (entries.length > 1) {
      const services = entries.map((e) => e.service);
      const dgIds = Array.from(new Set(entries.map((e) => e.dgId).filter((v): v is number => v !== null))).sort((a, b) => a - b);
      collisions.push({
        id: `port-${port}`,
        severity: 'critical',
        kind: 'port_collision',
        port,
        dgIds,
        services,
        message: `UDP port ${port} is bound by multiple active services: ${services.join(', ')}.`,
        fixHint: "Click 'Auto-Fix Collisions' to assign a clean loopback or outbound UDP port.",
      });
    }
  }

  for (const route of routes) {
    if (route.port === route.local) {
      collisions.push({
        id: `selfloop-${route.dgId}`,
        severity: 'critical',
        kind: 'loopback_mismatch',
        port: route.port,
        dgIds: [route.dgId],
        services: [`DGIdGateway [DGId=${route.dgId}]`],
        message: `DG-ID ${route.dgId} uses the same UDP port (${route.port}) for both Port (TX) and Local (RX).`,
        fixHint: 'Port and Local must be distinct UDP ports so DGIdGateway and the target bridge do not deadlock.',
      });
    }
  }

  const dmrRoutes = routes.filter((r) => r.type === 'YSF2DMR' && instances[r.dgId]);
  const dmrIdMap = new Map<number, number[]>();
  const freqMap = new Map<number, number[]>();

  for (const r of dmrRoutes) {
    const inst = instances[r.dgId];
    dmrIdMap.set(inst.dmrIdWithSsid, [...(dmrIdMap.get(inst.dmrIdWithSsid) || []), r.dgId]);
    freqMap.set(inst.divergentFreqHz, [...(freqMap.get(inst.divergentFreqHz) || []), r.dgId]);
    if (dmrRoutes.length > 1 && inst.dmrIdWithSsid < 100_000_000) {
      collisions.push({
        id: `bm-ssid-len-${r.dgId}`,
        severity: 'warning',
        kind: 'brandmeister_ssid',
        dgIds: [r.dgId],
        services: [`YSF2DMR@${String(r.dgId).padStart(2, '0')}`],
        message: `DG-ID ${r.dgId} uses a 7-digit DMR ID (${inst.dmrIdWithSsid}) without a 2-digit SSID while multiple YSF2DMR instances are active.`,
        fixHint: 'Append a unique 2-digit SSID (9 digits total) so BrandMeister treats each bridge as a distinct hotspot.',
      });
    }
  }

  for (const [dmrId, dgIds] of dmrIdMap.entries()) {
    if (dgIds.length > 1) {
      collisions.push({
        id: `bm-id-${dmrId}`,
        severity: 'critical',
        kind: 'brandmeister_id',
        dgIds,
        services: dgIds.map((d) => `YSF2DMR@${String(d).padStart(2, '0')}`),
        message: `Duplicate BrandMeister DMR ID ${dmrId} shared by DG-IDs ${dgIds.join(', ')}. BrandMeister will reject connections with 'Repeater ID has wrong configuration'.`,
        fixHint: "Click 'Auto-Fix Collisions' to assign each YSF2DMR channel a unique 9-digit DMR ID + SSID.",
      });
    }
  }

  for (const [freq, dgIds] of freqMap.entries()) {
    if (dgIds.length > 1) {
      collisions.push({
        id: `bm-freq-${freq}`,
        severity: 'critical',
        kind: 'brandmeister_freq',
        dgIds,
        services: dgIds.map((d) => `YSF2DMR@${String(d).padStart(2, '0')}`),
        message: `Duplicate BrandMeister RX/TX frequency (${freq} Hz) across DG-IDs ${dgIds.join(', ')}.`,
        fixHint: "Encode each instance's Target TG into the frequency suffix (435000000 + TG) via 'Auto-Fix Collisions'.",
      });
    }
  }

  const globalCrossModeConflicts = readGlobalCrossModeConflicts(cfgDir);
  if (globalCrossModeConflicts.length > 0 && (routingMode === 'dgidgateway' || routes.some((r) => DGID_BRIDGE_TYPES.has(r.type)))) {
    for (const item of globalCrossModeConflicts) {
      collisions.push({
        id: `crossmode-${item.section}`,
        severity: 'warning',
        kind: 'global_crossmode',
        port: item.localPort || null,
        dgIds: [],
        services: [`CrossMode:${item.section}`],
        message: item.reason,
        fixHint: "Click 'Disable Global Cross-Modes' so DGIdGateway exclusively owns YSF bridge routing.",
      });
    }
  }

  const sortedDgIds = Array.from(new Set(routes.map((r) => r.dgId))).sort((a, b) => a - b);
  const ycsOptions = sortedDgIds.length > 0 ? `${sortedDgIds.join(';')};` : '';

  const usedPorts = new Set(ledger.filter((e) => e.direction === 'bind').map((e) => e.port));
  const poolStats = (name: string, [start, end]: [number, number]) => {
    let used = 0;
    for (const p of usedPorts) {
      if (p >= start && p <= end) used += 1;
    }
    return { name, start, end, used, total: end - start + 1 };
  };

  return {
    ledger,
    collisions,
    collisionCount: collisions.length,
    criticalCount: collisions.filter((c) => c.severity === 'critical').length,
    ycsOptions,
    globalCrossModeConflicts,
    pools: [
      poolStats('DG-ID Loopback Pairs', LOOPBACK_POOL),
      poolStats('YSF2DMR Outbound', OUTBOUND_POOLS.YSF2DMR),
      poolStats('YSF2P25 Outbound', OUTBOUND_POOLS.YSF2P25),
      poolStats('YSF2NXDN Outbound', OUTBOUND_POOLS.YSF2NXDN),
    ],
  };
}

function findFreeLoopbackPair(reserved: Set<number>): [number, number] {
  const [lo, hi] = LOOPBACK_POOL;
  for (let p = lo; p + 1 <= hi; p += 2) {
    if (!reserved.has(p) && !reserved.has(p + 1)) {
      reserved.add(p);
      reserved.add(p + 1);
      return [p, p + 1];
    }
  }
  for (let p = lo; p < hi; p += 1) {
    if (!reserved.has(p) && !reserved.has(p + 1)) {
      reserved.add(p);
      reserved.add(p + 1);
      return [p, p + 1];
    }
  }
  throw new Error('No free UDP loopback port pairs remain in 42030-42299.');
}

function findFreeSinglePort([lo, hi]: [number, number], reserved: Set<number>): number {
  for (let p = lo; p <= hi; p += 1) {
    if (!reserved.has(p)) {
      reserved.add(p);
      return p;
    }
  }
  throw new Error(`No free UDP ports remain in pool ${lo}-${hi}.`);
}

export function allocateRouteResources(
  cfgDir: string,
  routes: DgidRouteRecord[],
  instances: Record<number, StoredBridgeInstance>,
  parrotPort: number,
  routingMode: string,
  routeType: string,
  preferredDgId?: number | null,
  targetTg?: number | null,
): { route: DgidRouteRecord; bridgeConfig: StoredBridgeInstance | null } {
  const usedDgIds = new Set(routes.map((r) => r.dgId));
  let dgId: number | null = null;
  if (typeof preferredDgId === 'number' && Number.isInteger(preferredDgId) && preferredDgId >= 0 && preferredDgId <= 99 && !usedDgIds.has(preferredDgId)) {
    dgId = preferredDgId;
  } else if (routeType === 'Gateway' && !usedDgIds.has(0)) {
    dgId = 0;
  } else if (routeType === 'Parrot' && !usedDgIds.has(99)) {
    dgId = 99;
  } else {
    const start = DGID_BRIDGE_TYPES.has(routeType) ? 10 : 1;
    for (let d = start; d <= 99; d += 1) {
      if (!usedDgIds.has(d)) {
        dgId = d;
        break;
      }
    }
    if (dgId === null) {
      for (let d = 0; d <= 99; d += 1) {
        if (!usedDgIds.has(d)) {
          dgId = d;
          break;
        }
      }
    }
  }
  if (dgId === null) throw new Error('All 100 DG-ID channels (0-99) are already allocated.');

  const { boundPorts: reserved } = collectAllBoundPorts(cfgDir, routes, instances, parrotPort, routingMode);
  for (const r of routes) {
    reserved.add(r.port);
    reserved.add(r.local);
  }
  for (const fixed of [3200, 4200, 42000, 42010, 42011, 42012, 42020, 42025, 42026, 14020, 14021, 14050]) {
    reserved.add(fixed);
  }

  const stationMeta = readStationMeta(cfgDir);

  if (routeType === 'Gateway') {
    const usedLocals = new Set(routes.map((r) => r.local));
    const [port, local] = !usedLocals.has(42025) && !usedLocals.has(42026) ? [42025, 42026] : findFreeLoopbackPair(reserved);
    return {
      route: {
        dgId,
        type: 'Gateway',
        static: true,
        address: '127.0.0.1',
        port,
        local,
        rfHangTime: 120,
        netHangTime: 60,
        debug: false,
        comment: 'Default chained YSFGateway (WIRES-X & YSF reflectors)',
      },
      bridgeConfig: null,
    };
  }

  if (routeType === 'Parrot') {
    const local = !reserved.has(42013) ? 42013 : findFreeSinglePort(LOOPBACK_POOL, reserved);
    return {
      route: {
        dgId,
        type: 'Parrot',
        static: false,
        address: '127.0.0.1',
        port: parrotPort,
        local,
        rfHangTime: 30,
        netHangTime: 30,
        debug: false,
        comment: 'Local YSFParrot audio echo test',
      },
      bridgeConfig: null,
    };
  }

  if (DGID_BRIDGE_TYPES.has(routeType)) {
    const [port, local] = findFreeLoopbackPair(reserved);
    const outbound = findFreeSinglePort(OUTBOUND_POOLS[routeType], reserved);
    const defaults = DEFAULT_BRIDGE_DEFAULTS[routeType];
    const tg = typeof targetTg === 'number' && Number.isInteger(targetTg) && targetTg > 0 ? targetTg : defaults.targetTg;

    const usedIds = new Set(Object.values(instances).map((i) => i.dmrIdWithSsid));
    const usedFreqs = new Set(Object.values(instances).map((i) => i.divergentFreqHz));
    const dmrId = computeUniqueDmrSsid(stationMeta.baseDmrId, dgId, usedIds);
    const freqHz = computeDivergentFreq(tg, usedFreqs);

    let inheritedPw = '';
    if (routeType === 'YSF2DMR') {
      const donor = Object.values(instances).find((i) => i.type === 'YSF2DMR' && i.password);
      if (donor) inheritedPw = donor.password;
    }

    const bridgeConfig: StoredBridgeInstance = {
      dgId,
      type: routeType,
      targetTg: tg,
      startupPc: defaults.startupPc,
      slot: defaults.slot,
      dmrIdWithSsid: dmrId,
      divergentFreqHz: freqHz,
      remoteAddress: defaults.remoteAddress,
      remotePort: defaults.remotePort,
      outboundLocalPort: outbound,
      password: inheritedPw,
      enableWiresX: true,
      tgUnlink: defaults.tgUnlink,
    };

    return {
      route: {
        dgId,
        type: routeType,
        static: false,
        address: '127.0.0.1',
        port,
        local,
        rfHangTime: 120,
        netHangTime: 60,
        debug: false,
        comment: `${routeType} -> ${routeType.slice(4)} TG ${tg}`,
      },
      bridgeConfig,
    };
  }

  const local = findFreeSinglePort(LOOPBACK_POOL, reserved);
  return {
    route: {
      dgId,
      type: routeType,
      static: false,
      address: '127.0.0.1',
      port: 42000,
      local,
      rfHangTime: 120,
      netHangTime: 60,
      debug: false,
      comment: `Direct ${routeType} Reflector`,
    },
    bridgeConfig: null,
  };
}

export function rebalanceAllRoutes(
  cfgDir: string,
  routes: DgidRouteRecord[],
  instances: Record<number, StoredBridgeInstance>,
  parrotPort: number,
): { routes: DgidRouteRecord[]; instances: Record<number, StoredBridgeInstance>; changes: string[] } {
  const stationMeta = readStationMeta(cfgDir);
  const changes: string[] = [];

  const mmdvm = readIniFile(path.join(cfgDir, 'MMDVM.ini'));
  const ysf = readIniFile(path.join(cfgDir, 'YSFGateway.ini'));
  const p25 = readIniFile(path.join(cfgDir, 'P25Gateway.ini'));
  const nxdn = readIniFile(path.join(cfgDir, 'NXDNGateway.ini'));

  const reserved = new Set<number>([
    getInt(mmdvm, 'System Fusion Network', 'LocalPort', 3200),
    4200,
    getInt(ysf, 'Network', 'Port', 42000),
    parrotPort,
    getInt(p25, 'General', 'LocalPort', 42020),
    getInt(p25, 'Network', 'Port', 42010),
    getInt(nxdn, 'General', 'LocalPort', 14021),
    getInt(nxdn, 'Network', 'Port', 14050),
  ]);
  if (getBool(mmdvm, 'DMR Network', 'Enable', false)) {
    reserved.add(getInt(mmdvm, 'DMR Network', 'Local', 62032));
  }

  const usedDmrIds = new Set<number>();
  const usedFreqs = new Set<number>();
  const newRoutes: DgidRouteRecord[] = [];
  const newInstances: Record<number, StoredBridgeInstance> = {};

  for (const r of [...routes].sort((a, b) => a.dgId - b.dgId)) {
    const route = { ...r };
    const dgId = route.dgId;

    if (route.type === 'Gateway') {
      if (route.port === route.local || reserved.has(route.local) || reserved.has(route.port)) {
        const old = `${route.port}/${route.local}`;
        if (!reserved.has(42025) && !reserved.has(42026)) {
          route.port = 42025;
          route.local = 42026;
          reserved.add(42025);
          reserved.add(42026);
        } else {
          const [p, l] = findFreeLoopbackPair(reserved);
          route.port = p;
          route.local = l;
        }
        changes.push(`DG-ID ${dgId} (Gateway): moved loopback ${old} -> ${route.port}/${route.local}`);
      } else {
        reserved.add(route.port);
        reserved.add(route.local);
      }
      newRoutes.push(route);
      continue;
    }

    if (route.type === 'Parrot') {
      if (route.port !== parrotPort) {
        changes.push(`DG-ID ${dgId} (Parrot): synced TX port ${route.port} -> ${parrotPort}`);
        route.port = parrotPort;
      }
      if (reserved.has(route.local) || route.local === route.port) {
        const old = route.local;
        route.local = !reserved.has(42013) && 42013 !== route.port ? 42013 : findFreeSinglePort(LOOPBACK_POOL, reserved);
        reserved.add(route.local);
        changes.push(`DG-ID ${dgId} (Parrot): moved RX Local ${old} -> ${route.local}`);
      } else {
        reserved.add(route.local);
      }
      newRoutes.push(route);
      continue;
    }

    if (DGID_BRIDGE_TYPES.has(route.type)) {
      if (route.port === route.local || reserved.has(route.port) || reserved.has(route.local)) {
        const old = `${route.port}/${route.local}`;
        const [p, l] = findFreeLoopbackPair(reserved);
        route.port = p;
        route.local = l;
        changes.push(`DG-ID ${dgId} (${route.type}): moved loopback ${old} -> ${route.port}/${route.local}`);
      } else {
        reserved.add(route.port);
        reserved.add(route.local);
      }

      const existing = instances[dgId];
      const fallbackOut = findFreeSinglePort(OUTBOUND_POOLS[route.type], new Set(reserved));
      const inst = sanitizeBridgeInstance(dgId, route.type, existing as unknown as Record<string, unknown>, existing, stationMeta, fallbackOut);

      if (reserved.has(inst.outboundLocalPort)) {
        const oldOut = inst.outboundLocalPort;
        inst.outboundLocalPort = findFreeSinglePort(OUTBOUND_POOLS[route.type], reserved);
        changes.push(`DG-ID ${dgId} (${route.type}): moved outbound local UDP ${oldOut} -> ${inst.outboundLocalPort}`);
      } else {
        reserved.add(inst.outboundLocalPort);
      }

      if (route.type === 'YSF2DMR') {
        if (usedDmrIds.has(inst.dmrIdWithSsid) || inst.dmrIdWithSsid < 100_000_000) {
          const oldId = inst.dmrIdWithSsid;
          inst.dmrIdWithSsid = computeUniqueDmrSsid(stationMeta.baseDmrId, dgId, usedDmrIds);
          changes.push(`DG-ID ${dgId} (YSF2DMR): assigned unique 9-digit DMR SSID ${oldId} -> ${inst.dmrIdWithSsid}`);
        }
        usedDmrIds.add(inst.dmrIdWithSsid);

        if (usedFreqs.has(inst.divergentFreqHz)) {
          const oldFreq = inst.divergentFreqHz;
          inst.divergentFreqHz = computeDivergentFreq(inst.targetTg, usedFreqs);
          changes.push(`DG-ID ${dgId} (YSF2DMR): assigned divergent BM frequency ${oldFreq} -> ${inst.divergentFreqHz} Hz`);
        }
        usedFreqs.add(inst.divergentFreqHz);
      }

      newInstances[dgId] = inst;
      newRoutes.push(route);
      continue;
    }

    if (reserved.has(route.local) || route.local === route.port) {
      const old = route.local;
      route.local = findFreeSinglePort(LOOPBACK_POOL, reserved);
      changes.push(`DG-ID ${dgId} (${route.type}): moved RX Local ${old} -> ${route.local}`);
    } else {
      reserved.add(route.local);
    }
    newRoutes.push(route);
  }

  return { routes: newRoutes, instances: newInstances, changes };
}

export function publicBridgePayload(
  route: DgidRouteRecord,
  instance: StoredBridgeInstance,
  cfgDir: string,
  stationMeta: StationMeta,
  serviceRunning = false,
  serviceState = 'STOPPED',
) {
  const fname = bridgeIniFilename(route.type, route.dgId) || '';
  const iniPath = fname ? path.join(cfgDir, DGID_INI_SUBDIR, fname) : '';
  const serviceUnit = bridgeServiceUnit(route.type, route.dgId) || '';

  return {
    dgId: route.dgId,
    type: route.type,
    targetTg: instance.targetTg,
    startupPc: instance.startupPc,
    slot: instance.slot,
    dmrIdWithSsid: instance.dmrIdWithSsid,
    divergentFreqHz: instance.divergentFreqHz,
    remoteAddress: instance.remoteAddress,
    remotePort: instance.remotePort,
    outboundLocalPort: instance.outboundLocalPort,
    hasPassword: Boolean(instance.password),
    enableWiresX: instance.enableWiresX,
    tgUnlink: instance.tgUnlink,
    iniPath,
    serviceUnit,
    serviceRunning,
    serviceState,
    generatedIni: renderBridgeIni(route, instance, stationMeta, true),
  };
}
