/**
 * Safe, non-blocking Linux auto-config scraper for amateur radio nodes.
 *
 * Inspects standard paths (gracefully skipping missing or unreadable files):
 *   - /etc/asterisk/rpt.conf & /etc/asterisk/iax.conf (ASL3 node IDs, IAX2 bindport, USRP ports)
 *   - /etc/MMDVM.ini, /etc/mmdvmhost/MMDVM.ini, or local MMDVM_INI_PATH
 *   - /opt/Analog_Bridge/Analog_Bridge.ini (txPort, rxPort, usrpPort, tlvPort)
 *   - /var/run/docker.sock (DockStar / Docker radio containers via read-only Unix socket HTTP)
 *   - Local node-beacon.json manual overrides
 */

import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { BeaconOverrideConfig, BeaconRfConfig, NodeBeacon } from './types';

export interface ScrapedHostRadioConfig {
  callsign: string;
  nodeId: string;
  dmrId: string | null;
  aslNodes: string[];
  software: string[];
  rf: BeaconRfConfig;
  activeModes: string[];
  ports: Record<string, number>;
  scrapedSources: string[];
}

export interface DockerContainerBeaconSeed {
  containerId: string;
  containerName: string;
  image: string;
  callsign: string;
  nodeId: string;
  software: string[];
  rf: BeaconRfConfig;
  activeModes: string[];
  ports: Record<string, number>;
  webUiUrl: string;
  siteNote?: string;
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

export function parseIniSections(raw: string): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = {};
  let current = 'General';
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]/);
    if (secMatch) {
      current = secMatch[1].trim();
      if (!sections[current]) sections[current] = {};
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    // Strip inline comments after whitespace + ; or #
    const rawVal = trimmed.slice(eqIdx + 1).replace(/\s+[;#].*$/, '').trim();
    if (!sections[current]) sections[current] = {};
    sections[current][key] = rawVal;
  }
  return sections;
}

function parsePortNumber(value: string | undefined): number | null {
  if (!value) return null;
  const n = Number.parseInt(value.trim(), 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function parseFreqMhz(hzOrMhz: string | undefined): number | null {
  if (!hzOrMhz) return null;
  const num = Number.parseFloat(hzOrMhz.trim());
  if (!Number.isFinite(num) || num <= 0) return null;
  // Values > 10000 are in Hz (e.g. 438800000 -> 438.8000 MHz)
  const mhz = num > 10000 ? num / 1_000_000 : num;
  if (mhz < 1 || mhz > 10000) return null;
  return Number(mhz.toFixed(6));
}

export function sanitizeWebUiUrl(raw: string | undefined, fallback: string): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().slice(0, 240);
  if (!trimmed) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString().replace(/\/$/, '');
    }
  } catch {
    // Reject non-URL or dangerous schemes (javascript:, data:, etc.)
  }
  return fallback;
}

export function detectPrimaryLanIp(): string {
  const envIp = process.env.BEACON_ADVERTISE_IP?.trim();
  if (envIp && /^(\d{1,3}\.){3}\d{1,3}$/.test(envIp)) {
    return envIp;
  }
  const nets = os.networkInterfaces();
  const candidates: Array<{ ip: string; score: number }> = [];
  for (const [iface, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      // Prefer physical LAN interfaces (eth0, wlan0, enp*, end0) over docker/bridge interfaces
      let score = 50;
      if (/^(eth|en|wlan|wl)/i.test(iface)) score += 30;
      if (/^(docker|br-|veth|virbr|tailscale|wg)/i.test(iface)) score -= 35;
      if (addr.address.startsWith('192.168.') || addr.address.startsWith('10.')) score += 10;
      candidates.push({ ip: addr.address, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.ip || '127.0.0.1';
}

/**
 * Parse /etc/asterisk/rpt.conf and /etc/asterisk/iax.conf for ASL3 node IDs,
 * IAX2 bindport, and connected USRP rx/tx UDP ports.
 */
export function parseAsteriskConfigs(
  rptRaw: string | null,
  iaxRaw: string | null,
): {
  aslNodes: string[];
  ports: Record<string, number>;
  callsign: string | null;
  activeModes: string[];
} {
  const aslNodes: string[] = [];
  const ports: Record<string, number> = {};
  const activeModes: string[] = [];
  let callsign: string | null = null;

  if (rptRaw) {
    const sections = parseIniSections(rptRaw);
    for (const [secName, kv] of Object.entries(sections)) {
      // Standard ASL3 numeric node stanza e.g. [58241] or [20801](node-main)
      const nodeMatch = secName.match(/^(\d{4,7})/);
      if (nodeMatch) {
        const nodeNum = nodeMatch[1];
        if (!aslNodes.includes(nodeNum)) aslNodes.push(nodeNum);
        const rxChan = kv['rxchannel'] || '';
        // rxchannel = USRP/127.0.0.1:34001:32001  (txPort:rxPort)
        const usrpMatch = rxChan.match(/USRP\/[^:\s]+:(\d{2,5}):(\d{2,5})/i);
        if (usrpMatch) {
          const txP = parsePortNumber(usrpMatch[1]);
          const rxP = parsePortNumber(usrpMatch[2]);
          if (txP) ports['USRP TX'] = txP;
          if (rxP) ports['USRP RX'] = rxP;
          if (!activeModes.includes('USRP')) activeModes.push('USRP');
        } else if (/SimpleUSB|Radio\/usb/i.test(rxChan)) {
          if (!activeModes.includes('FM')) activeModes.push('FM');
        }
        const idRec = kv['idrecording'] || '';
        const callMatch = idRec.match(/\|i([A-Z0-9]{3,8})/i);
        if (callMatch && !callsign) {
          callsign = callMatch[1].toUpperCase();
        }
      }
    }
    if (aslNodes.length > 0 && !activeModes.includes('ASL3')) {
      activeModes.unshift('ASL3');
    }
  }

  if (iaxRaw) {
    const sections = parseIniSections(iaxRaw);
    const general = sections['general'] || sections['General'] || {};
    const bindPort = parsePortNumber(general['bindport']) ?? (aslNodes.length > 0 ? 4569 : null);
    if (bindPort) {
      ports['IAX2'] = bindPort;
    }
  } else if (aslNodes.length > 0) {
    ports['IAX2'] = 4569;
  }

  return { aslNodes, ports, callsign, activeModes };
}

/**
 * Parse MMDVM.ini for Callsign, DMR ID, RX/TX frequencies, ColorCode,
 * enabled modes, and active network ports.
 */
export function parseMmdvmIni(raw: string): {
  callsign: string | null;
  dmrId: string | null;
  rf: BeaconRfConfig;
  activeModes: string[];
  ports: Record<string, number>;
} {
  const sections = parseIniSections(raw);
  const general = sections['General'] || {};
  const info = sections['Info'] || {};
  const dmr = sections['DMR'] || {};
  const dmrNet = sections['DMR Network'] || {};
  const ysf = sections['System Fusion'] || {};
  const ysfNet = sections['System Fusion Network'] || {};
  const p25 = sections['P25'] || {};
  const p25Net = sections['P25 Network'] || {};
  const nxdn = sections['NXDN'] || {};
  const nxdnNet = sections['NXDN Network'] || {};
  const dstar = sections['D-Star'] || {};
  const dstarNet = sections['D-Star Network'] || {};

  const callsign = (general['Callsign'] || '').trim().toUpperCase() || null;
  const dmrId = (general['Id'] || dmr['Id'] || '').trim() || null;
  const rxFreqMhz = parseFreqMhz(info['RXFrequency']);
  const txFreqMhz = parseFreqMhz(info['TXFrequency']);
  const colorCode = (dmr['ColorCode'] || '').trim();

  const activeModes: string[] = [];
  const ports: Record<string, number> = {};

  if (dmr['Enable'] === '1') {
    activeModes.push('DMR');
    if (dmrNet['Enable'] === '1') {
      const rp = parsePortNumber(dmrNet['RemotePort']);
      const lp = parsePortNumber(dmrNet['LocalPort']);
      if (rp) ports['DMR Remote'] = rp;
      if (lp) ports['DMR Local'] = lp;
    }
  }
  if (ysf['Enable'] === '1') {
    activeModes.push('YSF');
    if (ysfNet['Enable'] === '1') {
      const gp = parsePortNumber(ysfNet['GatewayPort']);
      const lp = parsePortNumber(ysfNet['LocalPort']);
      if (gp) ports['YSF Gateway'] = gp;
      if (lp) ports['YSF Local'] = lp;
    }
  }
  if (p25['Enable'] === '1') {
    activeModes.push('P25');
    if (p25Net['Enable'] === '1') {
      const gp = parsePortNumber(p25Net['GatewayPort']);
      const lp = parsePortNumber(p25Net['LocalPort']);
      if (gp) ports['P25 Gateway'] = gp;
      if (lp) ports['P25 Local'] = lp;
    }
  }
  if (nxdn['Enable'] === '1') {
    activeModes.push('NXDN');
    if (nxdnNet['Enable'] === '1') {
      const gp = parsePortNumber(nxdnNet['GatewayPort']);
      const lp = parsePortNumber(nxdnNet['LocalPort']);
      if (gp) ports['NXDN Gateway'] = gp;
      if (lp) ports['NXDN Local'] = lp;
    }
  }
  if (dstar['Enable'] === '1') {
    activeModes.push('D-Star');
    if (dstarNet['Enable'] === '1') {
      const gp = parsePortNumber(dstarNet['GatewayPort']);
      const lp = parsePortNumber(dstarNet['LocalPort']);
      if (gp) ports['D-Star Gateway'] = gp;
      if (lp) ports['D-Star Local'] = lp;
    }
  }

  return {
    callsign,
    dmrId,
    rf: {
      rxFreqMhz,
      txFreqMhz,
      toneOrCc: colorCode ? `CC${colorCode}` : null,
    },
    activeModes,
    ports,
  };
}

/**
 * Parse /opt/Analog_Bridge/Analog_Bridge.ini for USRP / TLV / DVSwitch bridge ports.
 */
export function parseAnalogBridgeIni(raw: string): {
  ports: Record<string, number>;
  dmrId: string | null;
  callsign: string | null;
} {
  const sections = parseIniSections(raw);
  const ports: Record<string, number> = {};
  const general = sections['GENERAL'] || sections['General'] || {};
  const usrp = sections['USRP'] || {};
  const ambe = sections['AMBE_AUDIO'] || {};
  const dmr = sections['DMR'] || {};

  const txPort = parsePortNumber(usrp['txPort'] || general['txPort']);
  const rxPort = parsePortNumber(usrp['rxPort'] || general['rxPort']);
  const usrpPort = parsePortNumber(usrp['usrpPort'] || general['usrpPort']);
  const tlvPort = parsePortNumber(ambe['txPort'] || general['tlvPort'] || dmr['tlvPort']);
  const tlvRxPort = parsePortNumber(ambe['rxPort']);

  if (txPort) ports['AB USRP TX'] = txPort;
  if (rxPort) ports['AB USRP RX'] = rxPort;
  if (usrpPort) ports['AB USRP'] = usrpPort;
  if (tlvPort) ports['AB TLV TX'] = tlvPort;
  if (tlvRxPort && tlvRxPort !== tlvPort) ports['AB TLV RX'] = tlvRxPort;

  const dmrId = (ambe['repeaterID'] || ambe['subscriberID'] || '').trim() || null;
  const callsign = (ambe['callsign'] || general['callsign'] || '').trim().toUpperCase() || null;

  return { ports, dmrId, callsign };
}

/**
 * Inspect running Docker / DockStar radio containers via read-only Unix socket HTTP.
 * Gracefully returns [] when /var/run/docker.sock is absent or inaccessible.
 */
export async function scrapeDockerRadioContainers(
  hostIp: string,
  socketPath = '/var/run/docker.sock',
): Promise<DockerContainerBeaconSeed[]> {
  try {
    await fs.promises.access(socketPath, fs.constants.R_OK);
  } catch {
    return [];
  }

  return new Promise<DockerContainerBeaconSeed[]>((resolve) => {
    const req = http.request(
      {
        socketPath,
        path: '/containers/json',
        method: 'GET',
        timeout: 1500,
      },
      (res) => {
        if ((res.statusCode || 500) >= 400) {
          res.resume();
          resolve([]);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 2 * 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            if (!Array.isArray(parsed)) {
              resolve([]);
              return;
            }
            const RADIO_PATTERN =
              /(dockstar|allstar|asl|mmdvm|dvswitch|analog_bridge|ysfgateway|p25gateway|nxdngateway|dmrgateway|multistar)/i;
            const results: DockerContainerBeaconSeed[] = [];

            for (const c of parsed) {
              if (!c || typeof c !== 'object') continue;
              const labels: Record<string, string> =
                c.Labels && typeof c.Labels === 'object' ? c.Labels : {};
              const hasRadioLabel = Object.keys(labels).some((k) => k.startsWith('com.radio.'));
              const rawName = Array.isArray(c.Names) && c.Names[0] ? String(c.Names[0]).replace(/^\//, '') : '';
              const image = String(c.Image || '');

              if (!hasRadioLabel && !RADIO_PATTERN.test(rawName) && !RADIO_PATTERN.test(image)) {
                continue;
              }

              const ports: Record<string, number> = {};
              if (Array.isArray(c.Ports)) {
                for (const p of c.Ports) {
                  const pub = Number(p?.PublicPort);
                  const priv = Number(p?.PrivatePort);
                  const proto = String(p?.Type || 'udp').toUpperCase();
                  if (Number.isInteger(pub) && pub >= 1 && pub <= 65535) {
                    ports[`${priv}/${proto}`] = pub;
                  }
                }
              }

              // Optional com.radio.ports="IAX2:4569,USRP:34001"
              if (labels['com.radio.ports']) {
                for (const pair of labels['com.radio.ports'].split(',')) {
                  const [k, v] = pair.split(':');
                  const num = parsePortNumber(v);
                  if (k?.trim() && num) ports[k.trim()] = num;
                }
              }

              const softwareSet = new Set<string>(['DockStar']);
              if (labels['com.radio.software']) {
                for (const s of labels['com.radio.software'].split(',')) {
                  if (s.trim()) softwareSet.add(s.trim());
                }
              } else {
                if (/asl|allstar/i.test(rawName + image)) softwareSet.add('ASL3');
                if (/mmdvm/i.test(rawName + image)) softwareSet.add('MMDVMHost');
                if (/dvswitch|analog/i.test(rawName + image)) softwareSet.add('DVSwitch');
              }

              const modes = (labels['com.radio.modes'] || '')
                .split(',')
                .map((m) => m.trim())
                .filter(Boolean);

              const webPort =
                Object.values(ports).find((p) => p === 80 || p === 8000 || p === 8080 || p === 3000 || p === 3099) ||
                3099;
              const defaultWeb = `http://${hostIp}:${webPort}`;

              results.push({
                containerId: String(c.Id || rawName).slice(0, 16),
                containerName: rawName || 'radio-container',
                image,
                callsign: (labels['com.radio.callsign'] || rawName || 'DOCKSTAR').toUpperCase().slice(0, 16),
                nodeId: (labels['com.radio.node_id'] || labels['com.radio.nodeid'] || rawName).slice(0, 24),
                software: Array.from(softwareSet),
                rf: {
                  rxFreqMhz: parseFreqMhz(labels['com.radio.rx_mhz'] || labels['com.radio.rx_freq']),
                  txFreqMhz: parseFreqMhz(labels['com.radio.tx_mhz'] || labels['com.radio.tx_freq']),
                  toneOrCc: labels['com.radio.tone_or_cc'] || labels['com.radio.cc'] || null,
                },
                activeModes: modes.length > 0 ? modes : ['ASL3'],
                ports,
                webUiUrl: sanitizeWebUiUrl(labels['com.radio.web_ui_url'], defaultWeb),
                siteNote: labels['com.radio.note'] || `Container ${image}`,
              });
            }
            resolve(results);
          } catch {
            resolve([]);
          }
        });
      },
    );

    req.on('error', () => resolve([]));
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
    req.end();
  });
}

export async function loadBeaconOverrides(configPath: string): Promise<BeaconOverrideConfig> {
  const raw = await readTextIfExists(configPath);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: BeaconOverrideConfig = {};
    if (typeof parsed.callsign === 'string' && parsed.callsign.trim()) {
      out.callsign = parsed.callsign.trim().toUpperCase().slice(0, 16);
    }
    if (typeof parsed.nodeId === 'string' && parsed.nodeId.trim()) {
      out.nodeId = parsed.nodeId.trim().slice(0, 24);
    }
    if (parsed.rxFreqMhz === null || (typeof parsed.rxFreqMhz === 'number' && Number.isFinite(parsed.rxFreqMhz))) {
      out.rxFreqMhz = parsed.rxFreqMhz;
    }
    if (parsed.txFreqMhz === null || (typeof parsed.txFreqMhz === 'number' && Number.isFinite(parsed.txFreqMhz))) {
      out.txFreqMhz = parsed.txFreqMhz;
    }
    if (parsed.toneOrCc === null || typeof parsed.toneOrCc === 'string') {
      out.toneOrCc = typeof parsed.toneOrCc === 'string' ? parsed.toneOrCc.trim().slice(0, 24) || null : null;
    }
    if (Array.isArray(parsed.activeModes)) {
      out.activeModes = parsed.activeModes
        .map((m: unknown) => String(m).trim().slice(0, 16))
        .filter(Boolean)
        .slice(0, 12);
    }
    if (typeof parsed.webUiUrl === 'string' && parsed.webUiUrl.trim()) {
      out.webUiUrl = sanitizeWebUiUrl(parsed.webUiUrl, '');
    }
    if (typeof parsed.siteNote === 'string') {
      out.siteNote = parsed.siteNote.trim().slice(0, 160);
    }
    if (parsed.extraPorts && typeof parsed.extraPorts === 'object' && !Array.isArray(parsed.extraPorts)) {
      const cleanPorts: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed.extraPorts)) {
        const label = String(k).trim().slice(0, 32);
        const port = Number(v);
        if (label && Number.isInteger(port) && port >= 1 && port <= 65535) {
          cleanPorts[label] = port;
        }
      }
      out.extraPorts = cleanPorts;
    }
    return out;
  } catch {
    return {};
  }
}

export async function saveBeaconOverrides(
  configPath: string,
  incoming: BeaconOverrideConfig,
): Promise<BeaconOverrideConfig> {
  const sanitized: BeaconOverrideConfig = {};
  if (typeof incoming.callsign === 'string' && incoming.callsign.trim()) {
    sanitized.callsign = incoming.callsign.trim().toUpperCase().slice(0, 16);
  }
  if (typeof incoming.nodeId === 'string' && incoming.nodeId.trim()) {
    sanitized.nodeId = incoming.nodeId.trim().slice(0, 24);
  }
  if (incoming.rxFreqMhz === null) {
    sanitized.rxFreqMhz = null;
  } else if (typeof incoming.rxFreqMhz === 'number' && Number.isFinite(incoming.rxFreqMhz) && incoming.rxFreqMhz > 0) {
    sanitized.rxFreqMhz = Number(incoming.rxFreqMhz.toFixed(6));
  }
  if (incoming.txFreqMhz === null) {
    sanitized.txFreqMhz = null;
  } else if (typeof incoming.txFreqMhz === 'number' && Number.isFinite(incoming.txFreqMhz) && incoming.txFreqMhz > 0) {
    sanitized.txFreqMhz = Number(incoming.txFreqMhz.toFixed(6));
  }
  if (incoming.toneOrCc === null) {
    sanitized.toneOrCc = null;
  } else if (typeof incoming.toneOrCc === 'string') {
    sanitized.toneOrCc = incoming.toneOrCc.trim().slice(0, 24) || null;
  }
  if (Array.isArray(incoming.activeModes)) {
    sanitized.activeModes = incoming.activeModes
      .map((m) => String(m).trim().slice(0, 16))
      .filter(Boolean)
      .slice(0, 12);
  }
  if (typeof incoming.webUiUrl === 'string' && incoming.webUiUrl.trim()) {
    const cleanUrl = sanitizeWebUiUrl(incoming.webUiUrl, '');
    if (cleanUrl) sanitized.webUiUrl = cleanUrl;
  }
  if (typeof incoming.siteNote === 'string') {
    sanitized.siteNote = incoming.siteNote.trim().slice(0, 160);
  }
  if (incoming.extraPorts && typeof incoming.extraPorts === 'object' && !Array.isArray(incoming.extraPorts)) {
    const cleanPorts: Record<string, number> = {};
    for (const [k, v] of Object.entries(incoming.extraPorts)) {
      const label = String(k).trim().slice(0, 32);
      const port = Number(v);
      if (label && Number.isInteger(port) && port >= 1 && port <= 65535) {
        cleanPorts[label] = port;
      }
    }
    sanitized.extraPorts = cleanPorts;
  }

  await fs.promises.mkdir(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.tmp.${process.pid}`;
  await fs.promises.writeFile(tmpPath, JSON.stringify(sanitized, null, 2) + '\n', { mode: 0o664 });
  await fs.promises.rename(tmpPath, configPath);
  return sanitized;
}

/**
 * Full host scrape combining ASL3, MMDVMHost, Analog_Bridge, and optional local MMDVM fallback.
 */
export async function scrapeLocalHostConfig(options?: {
  mmdvmFallbackPath?: string;
}): Promise<ScrapedHostRadioConfig> {
  const scrapedSources: string[] = [];
  const software = new Set<string>();
  const activeModes = new Set<string>();
  const ports: Record<string, number> = {};

  const [rptRaw, iaxRaw, analogRaw] = await Promise.all([
    readTextIfExists('/etc/asterisk/rpt.conf'),
    readTextIfExists('/etc/asterisk/iax.conf'),
    readTextIfExists('/opt/Analog_Bridge/Analog_Bridge.ini'),
  ]);

  // Check standard MMDVM paths in priority order
  const mmdvmCandidates = [
    process.env.MMDVM_INI_PATH,
    '/etc/MMDVM.ini',
    '/etc/mmdvmhost/MMDVM.ini',
    options?.mmdvmFallbackPath,
  ].filter((p): p is string => Boolean(p));

  let mmdvmRaw: string | null = null;
  let mmdvmSource: string | null = null;
  for (const candidate of mmdvmCandidates) {
    const text = await readTextIfExists(candidate);
    if (text) {
      mmdvmRaw = text;
      mmdvmSource = candidate;
      break;
    }
  }

  let callsign = '';
  let dmrId: string | null = null;
  let aslNodes: string[] = [];
  let rf: BeaconRfConfig = { rxFreqMhz: null, txFreqMhz: null, toneOrCc: null };

  if (rptRaw || iaxRaw) {
    if (rptRaw) scrapedSources.push('/etc/asterisk/rpt.conf');
    if (iaxRaw) scrapedSources.push('/etc/asterisk/iax.conf');
    const asl = parseAsteriskConfigs(rptRaw, iaxRaw);
    aslNodes = asl.aslNodes;
    if (aslNodes.length > 0 || Object.keys(asl.ports).length > 0) {
      software.add('ASL3');
    }
    if (asl.callsign && !callsign) callsign = asl.callsign;
    for (const m of asl.activeModes) activeModes.add(m);
    Object.assign(ports, asl.ports);
  }

  if (mmdvmRaw && mmdvmSource) {
    scrapedSources.push(mmdvmSource);
    software.add('MMDVMHost');
    const mmdvm = parseMmdvmIni(mmdvmRaw);
    if (mmdvm.callsign) callsign = mmdvm.callsign;
    if (mmdvm.dmrId) dmrId = mmdvm.dmrId;
    rf = mmdvm.rf;
    for (const m of mmdvm.activeModes) activeModes.add(m);
    Object.assign(ports, mmdvm.ports);
  }

  if (analogRaw) {
    scrapedSources.push('/opt/Analog_Bridge/Analog_Bridge.ini');
    software.add('DVSwitch');
    const ab = parseAnalogBridgeIni(analogRaw);
    if (!callsign && ab.callsign) callsign = ab.callsign;
    if (!dmrId && ab.dmrId) dmrId = ab.dmrId;
    Object.assign(ports, ab.ports);
  }

  const nodeId = aslNodes[0] || dmrId || os.hostname();
  return {
    callsign: callsign || 'N0CALL',
    nodeId,
    dmrId,
    aslNodes,
    software: software.size > 0 ? Array.from(software) : ['MMDVMHost'],
    rf,
    activeModes: activeModes.size > 0 ? Array.from(activeModes) : ['DMR'],
    ports,
    scrapedSources,
  };
}

/**
 * Assemble the local NodeBeacon by merging auto-scraped values with node-beacon.json overrides.
 */
export function buildLocalNodeBeacon(params: {
  instanceId: string;
  scraped: ScrapedHostRadioConfig;
  overrides: BeaconOverrideConfig;
  ipAddress: string;
  defaultWebUiUrl: string;
  bootTimeMs: number;
}): NodeBeacon {
  const { instanceId, scraped, overrides, ipAddress, defaultWebUiUrl, bootTimeMs } = params;
  const mergedPorts: Record<string, number> = {
    ...scraped.ports,
    ...(overrides.extraPorts || {}),
  };

  return {
    instanceId,
    nodeId: overrides.nodeId || scraped.nodeId,
    callsign: overrides.callsign || scraped.callsign,
    hostname: os.hostname(),
    ipAddress,
    software: scraped.software,
    rf: {
      rxFreqMhz: overrides.rxFreqMhz !== undefined ? overrides.rxFreqMhz : scraped.rf.rxFreqMhz,
      txFreqMhz: overrides.txFreqMhz !== undefined ? overrides.txFreqMhz : scraped.rf.txFreqMhz,
      toneOrCc: overrides.toneOrCc !== undefined ? overrides.toneOrCc : scraped.rf.toneOrCc,
    },
    activeModes:
      overrides.activeModes && overrides.activeModes.length > 0
        ? overrides.activeModes
        : scraped.activeModes,
    ports: mergedPorts,
    webUiUrl: sanitizeWebUiUrl(overrides.webUiUrl, defaultWebUiUrl),
    uptimeSec: Math.max(0, Math.floor((Date.now() - bootTimeMs) / 1000)),
    lastSeen: Date.now(),
    siteNote: overrides.siteNote || '',
    isLocal: true,
    status: 'active',
  };
}
