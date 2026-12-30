import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const HOTSPOT_PROFILE_NAME = 'MultiStar-Hotspot';
const ETH_NAT_PROFILE_NAME = 'MultiStar-Eth-NAT';
const ETH_SETUP_PROFILE_NAME = 'MultiStar-Eth-Setup';
const NET_HELPER_BIN = '/usr/local/sbin/multistarconsole-net';
const IFACE_RE = /^[a-zA-Z0-9._-]{1,20}$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

export interface NetworkInterfaceItem {
  name: string;
  type: 'ethernet' | 'wifi';
  state: string;
  connected: boolean;
  connectionName: string | null;
  method: 'dhcp' | 'static' | 'shared';
  ipv4: string | null;
  cidr: string | null;
  gateway: string | null;
  dns: string[];
  mac: string | null;
  ssid: string | null;
  signal: number | null;
  mode: 'client' | 'ap';
}

export interface SavedWifiProfile {
  name: string;
  ssid: string;
  autoconnect: boolean;
  priority: number;
  active: boolean;
  iface: string;
}

export interface WifiScanNetwork {
  ssid: string;
  signal: number;
  security: string;
  inUse: boolean;
  band: '2.4 GHz' | '5 GHz';
  freqMhz: number;
}

export interface HotspotStatus {
  active: boolean;
  profileName: string;
  iface: string;
  ssid: string;
  band: 'bg' | 'a';
  channel: number;
  cidr: string;
  ipAddress: string;
  autoFallbackOnBoot: boolean;
  hasPassword: boolean;
  clientCount: number;
}

export interface NatStatus {
  wifiToEthEnabled: boolean;
  ethToWifiEnabled: boolean;
  ethShareCidr: string;
  activeDirection: 'none' | 'wifi_to_eth' | 'eth_to_wifi';
  ipForwarding: boolean;
  ethInternet: boolean;
  wifiInternet: boolean;
}

export interface EthDirectSetupStatus {
  enabledOnOffline: boolean;
  active: boolean;
  iface: string;
  cidr: string;
  ipAddress: string;
}

export interface NetworkStatusPayload {
  hostname: string;
  nmcliAvailable: boolean;
  mockMode: boolean;
  wifiInterface: string | null;
  interfaces: NetworkInterfaceItem[];
  savedWifiProfiles: SavedWifiProfile[];
  hotspot: HotspotStatus;
  nat: NatStatus;
  ethSetup: EthDirectSetupStatus;
}

function ipToUint32(ip: string): number {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function cidrsOverlap(cidrA: string, cidrB: string): boolean {
  const [ipA, pAStr] = cidrA.split('/');
  const [ipB, pBStr] = cidrB.split('/');
  const pA = Number.parseInt(pAStr, 10);
  const pB = Number.parseInt(pBStr, 10);
  const minPrefix = Math.min(pA, pB);
  const mask = minPrefix === 0 ? 0 : (~0 << (32 - minPrefix)) >>> 0;
  return (ipToUint32(ipA) & mask) === (ipToUint32(ipB) & mask);
}

function validateCidr(raw: string): string {
  const val = raw.trim();
  const parts = val.split('/');
  if (parts.length !== 2) throw new Error(`Invalid IPv4/CIDR '${val}' (expected e.g. 192.168.1.50/24).`);
  const [ip, prefixStr] = parts;
  const prefix = Number.parseInt(prefixStr, 10);
  if (!IPV4_RE.test(ip) || !Number.isInteger(prefix) || prefix < 8 || prefix > 30) {
    throw new Error(`Invalid IPv4/CIDR '${val}' (prefix must be /8–/30).`);
  }
  const ipNum = ipToUint32(ip);
  const mask = (~0 << (32 - prefix)) >>> 0;
  const net = (ipNum & mask) >>> 0;
  const bcast = (net | (~mask >>> 0)) >>> 0;
  if (ipNum === net || ipNum === bcast) {
    throw new Error(`IPv4 host address '${val}' cannot be the network or broadcast address.`);
  }
  return `${ip}/${prefix}`;
}

export class ExpressNetworkManager {
  private readonly mockMode: boolean;
  private readonly configDir: string;

  private mockInterfaces: Record<string, NetworkInterfaceItem> = {
    eth0: {
      name: 'eth0',
      type: 'ethernet',
      state: 'connected',
      connected: true,
      connectionName: 'Wired connection 1',
      method: 'dhcp',
      ipv4: '192.168.1.48',
      cidr: '192.168.1.48/24',
      gateway: '192.168.1.1',
      dns: ['1.1.1.1', '8.8.8.8'],
      mac: 'DC:A6:32:94:1E:0B',
      ssid: null,
      signal: null,
      mode: 'client',
    },
    wlan0: {
      name: 'wlan0',
      type: 'wifi',
      state: 'connected',
      connected: true,
      connectionName: 'Shack-5G',
      method: 'dhcp',
      ipv4: '192.168.1.84',
      cidr: '192.168.1.84/24',
      gateway: '192.168.1.1',
      dns: ['1.1.1.1'],
      mac: 'DC:A6:32:94:1E:0C',
      ssid: 'Shack-5G',
      signal: 82,
      mode: 'client',
    },
  };

  private mockProfiles: SavedWifiProfile[] = [
    { name: 'Shack-5G', ssid: 'Shack-5G', autoconnect: true, priority: 30, active: true, iface: 'wlan0' },
    { name: 'FieldPhone-Hotspot', ssid: 'FieldPhone-Hotspot', autoconnect: true, priority: 20, active: false, iface: 'wlan0' },
    { name: 'Club-Repeater-Site', ssid: 'Club-Repeater-Site', autoconnect: true, priority: 10, active: false, iface: 'wlan0' },
  ];

  private mockScan: WifiScanNetwork[] = [
    { ssid: 'Shack-5G', signal: 82, security: 'WPA2', inUse: true, band: '5 GHz', freqMhz: 5180 },
    { ssid: 'Shack-2.4G', signal: 91, security: 'WPA2', inUse: false, band: '2.4 GHz', freqMhz: 2437 },
    { ssid: 'FieldPhone-Hotspot', signal: 68, security: 'WPA2 WPA3', inUse: false, band: '5 GHz', freqMhz: 5745 },
    { ssid: 'ARRL-FieldDay-Mesh', signal: 54, security: 'Open', inUse: false, band: '2.4 GHz', freqMhz: 2412 },
    { ssid: 'NeighborNet-Guest', signal: 36, security: 'WPA2', inUse: false, band: '2.4 GHz', freqMhz: 2462 },
  ];

  private mockHotspot: HotspotStatus = {
    active: false,
    profileName: HOTSPOT_PROFILE_NAME,
    iface: 'wlan0',
    ssid: 'MultiStar-Hotspot',
    band: 'bg',
    channel: 6,
    cidr: '10.42.0.1/24',
    ipAddress: '10.42.0.1',
    autoFallbackOnBoot: true,
    hasPassword: true,
    clientCount: 0,
  };

  private mockNat = {
    wifiToEthEnabled: false,
    ethToWifiEnabled: false,
    ethShareCidr: '10.42.1.1/24',
    activeDirection: 'none' as 'none' | 'wifi_to_eth' | 'eth_to_wifi',
    ipForwarding: false,
  };

  private mockEthSetup: EthDirectSetupStatus = {
    enabledOnOffline: true,
    active: false,
    iface: 'eth0',
    cidr: '10.42.1.1/24',
    ipAddress: '10.42.1.1',
  };

  constructor(configDir: string, mockMode: boolean) {
    this.configDir = configDir;
    this.mockMode = mockMode;
  }

  private async invokeHelper(payload: Record<string, unknown>): Promise<{ ok: boolean; message?: string }> {
    if (!fs.existsSync(NET_HELPER_BIN)) {
      throw new Error(
        'Network helper /usr/local/sbin/multistarconsole-net is not installed yet. Click GitHub Update or re-run install.sh.',
      );
    }
    const isRoot = typeof process.geteuid === 'function' && process.geteuid() === 0;
    const cmd = isRoot ? NET_HELPER_BIN : 'sudo';
    const args = isRoot ? [] : ['-n', NET_HELPER_BIN];
    const child = execFile(cmd, args, { timeout: 35_000 });
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d) => {
        stdout += String(d);
      });
      child.stderr?.on('data', (d) => {
        stderr += String(d);
      });
      child.on('error', (err) => reject(err));
      child.on('close', (code) => {
        if (code !== 0) {
          let detail = stderr.trim() || stdout.trim() || 'Network helper command failed.';
          try {
            const parsed = JSON.parse(stderr.trim());
            if (parsed?.detail) detail = String(parsed.detail);
          } catch {
            // keep raw detail
          }
          reject(new Error(detail));
          return;
        }
        try {
          resolve(stdout.trim() ? JSON.parse(stdout.trim()) : { ok: true });
        } catch {
          resolve({ ok: true, message: stdout.trim() || 'Network updated.' });
        }
      });
      child.stdin?.write(JSON.stringify(payload));
      child.stdin?.end();
    });
  }

  async getStatus(): Promise<NetworkStatusPayload> {
    if (this.mockMode) {
      const eth = this.mockInterfaces.eth0;
      const wlan = this.mockInterfaces.wlan0;
      const ethInternet = Boolean(eth.connected && eth.method !== 'shared' && eth.gateway);
      const wifiInternet = Boolean(
        wlan.connected && wlan.mode === 'client' && !this.mockHotspot.active && wlan.gateway,
      );
      return {
        hostname: os.hostname(),
        nmcliAvailable: true,
        mockMode: true,
        wifiInterface: 'wlan0',
        interfaces: Object.values(this.mockInterfaces).map((i) => ({ ...i, dns: [...i.dns] })),
        savedWifiProfiles: [...this.mockProfiles]
          .sort((a, b) => b.priority - a.priority || Number(b.active) - Number(a.active) || a.name.localeCompare(b.name))
          .map((p) => ({ ...p })),
        hotspot: { ...this.mockHotspot },
        nat: {
          ...this.mockNat,
          ethInternet,
          wifiInternet,
        },
        ethSetup: {
          ...this.mockEthSetup,
          cidr: this.mockNat.ethShareCidr,
          ipAddress: this.mockNat.ethShareCidr.split('/')[0],
        },
      };
    }

    // Minimal native fallback when running Express directly on Linux
    try {
      await execFileAsync('nmcli', ['--version'], { timeout: 3000 });
    } catch {
      return {
        hostname: os.hostname(),
        nmcliAvailable: false,
        mockMode: false,
        wifiInterface: null,
        interfaces: [],
        savedWifiProfiles: [],
        hotspot: { ...this.mockHotspot, active: false, hasPassword: false },
        nat: {
          ...this.mockNat,
          activeDirection: 'none',
          ipForwarding: false,
          ethInternet: false,
          wifiInternet: false,
        },
        ethSetup: {
          ...this.mockEthSetup,
          active: false,
        },
      };
    }

    const metaPath = path.join(this.configDir, 'hotspot.json');
    let meta: Record<string, unknown> = {};
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      } catch {
        meta = {};
      }
    }
    const ethShareCidr = String(meta.ethShareCidr || '10.42.1.1/24');
    return {
      hostname: os.hostname(),
      nmcliAvailable: true,
      mockMode: false,
      wifiInterface: 'wlan0',
      interfaces: Object.values(this.mockInterfaces),
      savedWifiProfiles: [],
      hotspot: {
        ...this.mockHotspot,
        ...(meta as Partial<HotspotStatus>),
        active: false,
      },
      nat: {
        wifiToEthEnabled: Boolean(meta.natWifiToEth ?? false),
        ethToWifiEnabled: Boolean(meta.natEthToWifi ?? false),
        ethShareCidr,
        activeDirection: 'none',
        ipForwarding: false,
        ethInternet: false,
        wifiInternet: false,
      },
      ethSetup: {
        enabledOnOffline: Boolean(meta.ethDirectSetupOnOffline ?? true),
        active: false,
        iface: 'eth0',
        cidr: ethShareCidr,
        ipAddress: ethShareCidr.split('/')[0],
      },
    };
  }

  async scanWifi(): Promise<WifiScanNetwork[]> {
    if (this.mockMode) {
      const activeSsid = !this.mockHotspot.active ? this.mockInterfaces.wlan0.ssid : null;
      return this.mockScan.map((item) => ({
        ...item,
        inUse: Boolean(activeSsid && item.ssid === activeSsid),
      }));
    }
    return [];
  }

  async wifiConnect(ssid: string, password = '', iface?: string): Promise<{ ok: boolean; message: string }> {
    const cleanSsid = String(ssid || '').trim();
    if (!cleanSsid || cleanSsid.length > 32) {
      throw new Error('SSID must be 1–32 characters.');
    }
    if (password && (password.length < 8 || password.length > 63)) {
      throw new Error('Wi-Fi passphrase must be 8–63 characters (or leave blank for an open network).');
    }

    if (this.mockMode) {
      this.mockHotspot.active = false;
      this.mockHotspot.clientCount = 0;
      this.mockInterfaces.wlan0 = {
        ...this.mockInterfaces.wlan0,
        state: 'connected',
        connected: true,
        connectionName: cleanSsid,
        method: 'dhcp',
        ipv4: '192.168.1.84',
        cidr: '192.168.1.84/24',
        gateway: '192.168.1.1',
        ssid: cleanSsid,
        signal: 84,
        mode: 'client',
      };
      let found = false;
      for (const p of this.mockProfiles) {
        p.active = p.name === cleanSsid;
        if (p.name === cleanSsid) found = true;
      }
      if (!found) {
        this.mockProfiles.push({
          name: cleanSsid,
          ssid: cleanSsid,
          autoconnect: true,
          priority: 0,
          active: true,
          iface: 'wlan0',
        });
      }
      return { ok: true, message: `Connected wlan0 to '${cleanSsid}' (Mock Mode).` };
    }

    const res = await this.invokeHelper({ action: 'wifi_connect', ssid: cleanSsid, password, iface: iface || '' });
    return { ok: true, message: res.message || `Connected to '${cleanSsid}'.` };
  }

  async wifiActivate(name: string): Promise<{ ok: boolean; message: string }> {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Profile name is required.');
    if (this.mockMode) {
      if (!this.mockProfiles.some((p) => p.name === clean)) {
        throw new Error(`Saved profile '${clean}' not found.`);
      }
      return this.wifiConnect(clean);
    }
    const res = await this.invokeHelper({ action: 'wifi_activate', name: clean });
    return { ok: true, message: res.message || `Activated '${clean}'.` };
  }

  async wifiForget(name: string): Promise<{ ok: boolean; message: string }> {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Profile name is required.');
    if (this.mockMode) {
      this.mockProfiles = this.mockProfiles.filter((p) => p.name !== clean);
      if (this.mockInterfaces.wlan0.connectionName === clean) {
        this.mockInterfaces.wlan0 = {
          ...this.mockInterfaces.wlan0,
          state: 'disconnected',
          connected: false,
          connectionName: null,
          ipv4: null,
          cidr: null,
          ssid: null,
          signal: null,
        };
      }
      return { ok: true, message: `Removed saved Wi-Fi profile '${clean}' (Mock Mode).` };
    }
    const res = await this.invokeHelper({ action: 'wifi_forget', name: clean });
    return { ok: true, message: res.message || `Removed '${clean}'.` };
  }

  async wifiSetPriority(payload: {
    order?: unknown;
    name?: unknown;
    priority?: unknown;
  }): Promise<{ ok: boolean; message: string }> {
    if (payload.order !== undefined) {
      if (!Array.isArray(payload.order) || payload.order.length === 0 || payload.order.length > 64) {
        throw new Error('Provide a non-empty list of saved Wi-Fi profiles (max 64).');
      }
      const cleanOrder: string[] = [];
      const seen = new Set<string>();
      for (const item of payload.order) {
        const cleanName = String(item || '').trim();
        if (!cleanName) throw new Error('Wi-Fi profile name cannot be empty.');
        if (seen.has(cleanName)) throw new Error(`Duplicate Wi-Fi profile '${cleanName}' in priority list.`);
        seen.add(cleanName);
        cleanOrder.push(cleanName);
      }
      if (this.mockMode) {
        const byName = new Map(this.mockProfiles.map((p) => [p.name, p]));
        for (const n of cleanOrder) {
          if (!byName.has(n)) throw new Error(`Saved Wi-Fi profile '${n}' not found.`);
        }
        const total = cleanOrder.length;
        cleanOrder.forEach((profName, idx) => {
          const target = byName.get(profName);
          if (target) target.priority = Math.min(999, (total - idx) * 10);
        });
        return {
          ok: true,
          message: `Updated Wi-Fi connection priority order (${cleanOrder[0]} is #1) (Mock Mode).`,
        };
      }
      const res = await this.invokeHelper({ action: 'wifi_priority', order: cleanOrder });
      return { ok: true, message: res.message || 'Updated Wi-Fi priority order.' };
    }

    const clean = String(payload.name || '').trim();
    if (!clean) throw new Error('Profile name is required.');
    if (typeof payload.priority === 'boolean' || payload.priority === null || payload.priority === undefined) {
      throw new Error('Wi-Fi priority must be an integer between -999 and 999.');
    }
    const prioNum = Number(payload.priority);
    if (!Number.isInteger(prioNum) || prioNum < -999 || prioNum > 999) {
      throw new Error('Wi-Fi priority must be an integer between -999 and 999.');
    }
    if (this.mockMode) {
      const target = this.mockProfiles.find((p) => p.name === clean);
      if (!target) throw new Error(`Saved Wi-Fi profile '${clean}' not found.`);
      target.priority = prioNum;
      return { ok: true, message: `Set Wi-Fi priority for '${clean}' to ${prioNum} (Mock Mode).` };
    }
    const res = await this.invokeHelper({ action: 'wifi_priority', name: clean, priority: prioNum });
    return { ok: true, message: res.message || `Set Wi-Fi priority for '${clean}' to ${prioNum}.` };
  }

  async configureInterfaceIpv4(payload: {
    iface: string;
    method: string;
    cidr?: string;
    gateway?: string;
    dns?: string[] | string;
  }): Promise<{ ok: boolean; message: string }> {
    const iface = String(payload.iface || '').trim();
    const method = String(payload.method || 'dhcp').trim().toLowerCase();
    if (!IFACE_RE.test(iface)) throw new Error('Invalid interface name.');
    if (method !== 'dhcp' && method !== 'static') throw new Error("Method must be 'dhcp' or 'static'.");

    const dnsList = Array.isArray(payload.dns)
      ? payload.dns.map((s) => String(s).trim()).filter(Boolean)
      : typeof payload.dns === 'string'
        ? payload.dns
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

    let validCidr = '';
    let validGateway = '';
    if (method === 'static') {
      validCidr = validateCidr(String(payload.cidr || ''));
      const gw = String(payload.gateway || '').trim();
      if (gw) {
        if (!IPV4_RE.test(gw)) throw new Error(`Invalid gateway IPv4 '${gw}'.`);
        validGateway = gw;
      }
      for (const d of dnsList) {
        if (!IPV4_RE.test(d)) throw new Error(`Invalid DNS IPv4 '${d}'.`);
      }
    }

    if (this.mockMode) {
      const target = this.mockInterfaces[iface];
      if (!target) throw new Error(`Interface '${iface}' not found.`);
      if (method === 'dhcp') {
        const ip = iface === 'eth0' ? '192.168.1.48' : '192.168.1.84';
        this.mockInterfaces[iface] = {
          ...target,
          method: 'dhcp',
          ipv4: ip,
          cidr: `${ip}/24`,
          gateway: '192.168.1.1',
          dns: ['1.1.1.1', '8.8.8.8'],
        };
        return { ok: true, message: `Switched ${iface} to automatic DHCP (Mock Mode).` };
      }
      this.mockInterfaces[iface] = {
        ...target,
        method: 'static',
        ipv4: validCidr.split('/')[0],
        cidr: validCidr,
        gateway: validGateway || null,
        dns: dnsList,
      };
      return { ok: true, message: `Applied static IPv4 ${validCidr} to ${iface} (Mock Mode).` };
    }

    const res = await this.invokeHelper({
      action: 'interface_ipv4',
      iface,
      method,
      cidr: validCidr,
      gateway: validGateway,
      dns: dnsList,
    });
    return { ok: true, message: res.message || `Updated ${iface} IPv4.` };
  }

  async hotspotAction(
    action: 'start' | 'stop' | 'config',
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; message: string }> {
    if (this.mockMode) {
      if (action === 'stop') {
        this.mockHotspot.active = false;
        this.mockHotspot.clientCount = 0;
        this.mockInterfaces.wlan0 = {
          ...this.mockInterfaces.wlan0,
          state: 'connected',
          connected: true,
          connectionName: 'Shack-5G',
          method: 'dhcp',
          ipv4: '192.168.1.84',
          cidr: '192.168.1.84/24',
          gateway: '192.168.1.1',
          ssid: 'Shack-5G',
          signal: 82,
          mode: 'client',
        };
        return { ok: true, message: 'Wi-Fi Hotspot stopped; wlan0 returned to client mode (Mock Mode).' };
      }

      const ssid = String(payload.ssid ?? this.mockHotspot.ssid).trim();
      if (!ssid || ssid.length > 32) throw new Error('Hotspot SSID must be 1–32 characters.');
      const password = String(payload.password ?? '');
      if (password && (password.length < 8 || password.length > 63)) {
        throw new Error('Hotspot WPA2 passphrase must be 8–63 characters.');
      }
      const band = String(payload.band ?? this.mockHotspot.band).trim().toLowerCase();
      if (band !== 'bg' && band !== 'a') throw new Error("Band must be 'bg' or 'a'.");
      const channel = Number(payload.channel ?? this.mockHotspot.channel);
      if (!Number.isInteger(channel) || channel < 1 || channel > 165) {
        throw new Error('Invalid Wi-Fi channel.');
      }
      const cidr = validateCidr(String(payload.cidr ?? this.mockHotspot.cidr));
      const ipAddress = cidr.split('/')[0];

      this.mockHotspot = {
        ...this.mockHotspot,
        ssid,
        band,
        channel,
        cidr,
        ipAddress,
        autoFallbackOnBoot:
          payload.autoFallbackOnBoot !== undefined
            ? Boolean(payload.autoFallbackOnBoot)
            : this.mockHotspot.autoFallbackOnBoot,
        hasPassword: Boolean(password || this.mockHotspot.hasPassword),
      };

      if (action === 'start') {
        this.mockHotspot.active = true;
        this.mockHotspot.clientCount = 1;
        this.mockInterfaces.wlan0 = {
          ...this.mockInterfaces.wlan0,
          state: 'connected',
          connected: true,
          connectionName: HOTSPOT_PROFILE_NAME,
          method: 'shared',
          ipv4: ipAddress,
          cidr,
          gateway: null,
          ssid,
          signal: null,
          mode: 'ap',
        };
        for (const p of this.mockProfiles) p.active = false;
        return {
          ok: true,
          message: `Wi-Fi Hotspot '${ssid}' started on wlan0 (http://${ipAddress}:8000) [Mock Mode].`,
        };
      }
      return { ok: true, message: `Saved Wi-Fi Hotspot settings for '${ssid}' (Mock Mode).` };
    }

    const res = await this.invokeHelper({ action: `hotspot_${action}`, ...payload });
    return { ok: true, message: res.message || `Hotspot ${action} completed.` };
  }

  async configureNat(payload: {
    wifiToEthEnabled?: boolean;
    ethToWifiEnabled?: boolean;
    ethShareCidr?: string;
    autoFallbackOnBoot?: boolean;
  }): Promise<{ ok: boolean; message: string }> {
    const ethShareCidr = payload.ethShareCidr
      ? validateCidr(String(payload.ethShareCidr))
      : this.mockNat.ethShareCidr;

    if (cidrsOverlap(this.mockHotspot.cidr, ethShareCidr)) {
      throw new Error(
        `Ethernet NAT subnet (${ethShareCidr}) overlaps with Wi-Fi Hotspot subnet (${this.mockHotspot.cidr}).`,
      );
    }

    if (this.mockMode) {
      const prevW2e = this.mockNat.wifiToEthEnabled;
      const prevE2w = this.mockNat.ethToWifiEnabled;
      const w2e = payload.wifiToEthEnabled !== undefined ? Boolean(payload.wifiToEthEnabled) : prevW2e;
      const e2w = payload.ethToWifiEnabled !== undefined ? Boolean(payload.ethToWifiEnabled) : prevE2w;
      if (payload.autoFallbackOnBoot !== undefined) {
        this.mockHotspot.autoFallbackOnBoot = Boolean(payload.autoFallbackOnBoot);
      }
      this.mockNat.wifiToEthEnabled = w2e;
      this.mockNat.ethToWifiEnabled = e2w;
      this.mockNat.ethShareCidr = ethShareCidr;

      const eth = this.mockInterfaces.eth0;
      const wlan = this.mockInterfaces.wlan0;
      const ethInet = Boolean(eth.connected && eth.method !== 'shared' && eth.gateway);
      const wifiInet = Boolean(wlan.connected && wlan.mode === 'client' && !this.mockHotspot.active && wlan.gateway);

      let preferred: 'wifi_to_eth' | 'eth_to_wifi' | null = null;
      if (w2e && !prevW2e) preferred = 'wifi_to_eth';
      else if (e2w && !prevE2w) preferred = 'eth_to_wifi';

      let targetDir: 'none' | 'wifi_to_eth' | 'eth_to_wifi' = 'none';
      if (preferred === 'wifi_to_eth' && w2e && (wifiInet || this.mockHotspot.active)) {
        targetDir = 'wifi_to_eth';
      } else if (preferred === 'eth_to_wifi' && e2w && (ethInet || eth.method === 'shared')) {
        targetDir = 'eth_to_wifi';
      } else if (e2w && ethInet) {
        targetDir = 'eth_to_wifi';
      } else if (w2e && wifiInet) {
        targetDir = 'wifi_to_eth';
      }

      if (targetDir === 'wifi_to_eth') {
        this.mockHotspot.active = false;
        this.mockHotspot.clientCount = 0;
        this.mockInterfaces.wlan0 = {
          ...wlan,
          state: 'connected',
          connected: true,
          connectionName: 'Shack-5G',
          method: 'dhcp',
          ipv4: '192.168.1.84',
          cidr: '192.168.1.84/24',
          gateway: '192.168.1.1',
          ssid: 'Shack-5G',
          signal: 82,
          mode: 'client',
        };
        this.mockInterfaces.eth0 = {
          ...eth,
          state: 'connected',
          connected: true,
          connectionName: ETH_NAT_PROFILE_NAME,
          method: 'shared',
          ipv4: ethShareCidr.split('/')[0],
          cidr: ethShareCidr,
          gateway: null,
        };
        this.mockNat.activeDirection = 'wifi_to_eth';
        this.mockNat.ipForwarding = true;
        return {
          ok: true,
          message: `NAT active: sharing Wi-Fi (wlan0) internet to Ethernet (eth0, ${ethShareCidr}) [Mock Mode].`,
        };
      }

      if (targetDir === 'eth_to_wifi') {
        this.mockInterfaces.eth0 = {
          ...eth,
          state: 'connected',
          connected: true,
          connectionName: 'Wired connection 1',
          method: 'dhcp',
          ipv4: '192.168.1.48',
          cidr: '192.168.1.48/24',
          gateway: '192.168.1.1',
        };
        this.mockHotspot.active = true;
        this.mockHotspot.clientCount = 1;
        this.mockInterfaces.wlan0 = {
          ...wlan,
          state: 'connected',
          connected: true,
          connectionName: HOTSPOT_PROFILE_NAME,
          method: 'shared',
          ipv4: this.mockHotspot.ipAddress,
          cidr: this.mockHotspot.cidr,
          gateway: null,
          ssid: this.mockHotspot.ssid,
          signal: null,
          mode: 'ap',
        };
        this.mockNat.activeDirection = 'eth_to_wifi';
        this.mockNat.ipForwarding = true;
        return {
          ok: true,
          message: `NAT active: sharing Ethernet (eth0) internet over Wi-Fi Hotspot '${this.mockHotspot.ssid}' [Mock Mode].`,
        };
      }

      if (eth.connectionName === ETH_NAT_PROFILE_NAME) {
        this.mockInterfaces.eth0 = {
          ...eth,
          connectionName: 'Wired connection 1',
          method: 'dhcp',
          ipv4: '192.168.1.48',
          cidr: '192.168.1.48/24',
          gateway: '192.168.1.1',
        };
      }
      this.mockNat.activeDirection = 'none';
      this.mockNat.ipForwarding = false;
      return { ok: true, message: 'NAT internet sharing updated (Mock Mode).' };
    }

    const res = await this.invokeHelper({
      action: 'nat_config',
      wifiToEthEnabled: payload.wifiToEthEnabled,
      ethToWifiEnabled: payload.ethToWifiEnabled,
      ethShareCidr,
      autoFallbackOnBoot: payload.autoFallbackOnBoot,
      ethDirectSetupOnOffline: (payload as { ethDirectSetupOnOffline?: boolean }).ethDirectSetupOnOffline,
    });
    return { ok: true, message: res.message || 'NAT settings updated.' };
  }

  async ethSetupAction(payload: {
    mode?: string;
    enabled?: boolean;
    cidr?: string;
  }): Promise<{ ok: boolean; message: string }> {
    const mode = String(payload.mode || 'start').trim().toLowerCase();
    if (mode !== 'start' && mode !== 'stop' && mode !== 'config') {
      throw new Error("eth-setup mode must be 'start', 'stop', or 'config'.");
    }
    const cidr = payload.cidr ? validateCidr(String(payload.cidr)) : this.mockNat.ethShareCidr;
    if (cidrsOverlap(this.mockHotspot.cidr, cidr)) {
      throw new Error(
        `Direct eth0 setup subnet (${cidr}) overlaps with Wi-Fi Hotspot subnet (${this.mockHotspot.cidr}).`,
      );
    }

    if (this.mockMode) {
      if (payload.enabled !== undefined) {
        this.mockEthSetup.enabledOnOffline = Boolean(payload.enabled);
      }
      this.mockNat.ethShareCidr = cidr;
      this.mockEthSetup.cidr = cidr;
      this.mockEthSetup.ipAddress = cidr.split('/')[0];
      const eth = this.mockInterfaces.eth0;

      if (mode === 'stop') {
        this.mockEthSetup.active = false;
        if (eth.connectionName === ETH_SETUP_PROFILE_NAME) {
          this.mockInterfaces.eth0 = {
            ...eth,
            connectionName: 'Wired connection 1',
            method: 'dhcp',
            ipv4: '192.168.1.48',
            cidr: '192.168.1.48/24',
            gateway: '192.168.1.1',
          };
        }
        return { ok: true, message: 'Stopped direct eth0 setup mode; restored eth0 to DHCP (Mock Mode).' };
      }

      if (mode === 'start') {
        this.mockEthSetup.active = true;
        this.mockEthSetup.enabledOnOffline = true;
        this.mockNat.activeDirection = 'none';
        this.mockNat.ipForwarding = false;
        this.mockInterfaces.eth0 = {
          ...eth,
          state: 'connected',
          connected: true,
          connectionName: ETH_SETUP_PROFILE_NAME,
          method: 'shared',
          ipv4: cidr.split('/')[0],
          cidr,
          gateway: null,
        };
        return {
          ok: true,
          message: `Direct eth0 setup mode active (http://${cidr.split('/')[0]}:8000). Plug in via eth0 to configure Wi-Fi client (Mock Mode).`,
        };
      }

      return {
        ok: true,
        message: this.mockEthSetup.enabledOnOffline
          ? `Direct eth0 offline setup enabled (${cidr}) [Mock Mode].`
          : 'Direct eth0 offline setup fallback disabled (Mock Mode).',
      };
    }

    const res = await this.invokeHelper({
      action: 'eth_setup',
      mode,
      enabled: payload.enabled,
      cidr,
    });
    return { ok: true, message: res.message || 'Updated direct eth0 setup mode.' };
  }

  async enterWifiClientMode(iface?: string): Promise<{ ok: boolean; message: string; networks: WifiScanNetwork[] }> {
    if (this.mockMode) {
      this.mockHotspot.active = false;
      this.mockHotspot.clientCount = 0;
      if (this.mockNat.activeDirection === 'eth_to_wifi') {
        this.mockNat.activeDirection = 'none';
        this.mockNat.ipForwarding = false;
      }
      if (this.mockInterfaces.wlan0.mode === 'ap') {
        this.mockInterfaces.wlan0 = {
          ...this.mockInterfaces.wlan0,
          state: 'disconnected',
          connected: false,
          connectionName: null,
          method: 'dhcp',
          ipv4: null,
          cidr: null,
          gateway: null,
          ssid: null,
          signal: null,
          mode: 'client',
        };
      }
      return {
        ok: true,
        message: 'Switched wlan0 to Wi-Fi Client mode and scanned nearby networks (Mock Mode).',
        networks: await this.scanWifi(),
      };
    }

    const res = await this.invokeHelper({ action: 'wifi_client_mode', iface: iface || '' });
    return {
      ok: true,
      message: res.message || 'Switched Wi-Fi to client mode.',
      networks: await this.scanWifi(),
    };
  }
}
