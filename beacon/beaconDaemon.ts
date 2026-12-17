/**
 * UDP Multicast Ham Radio Discovery Beacon Daemon & Express/SSE Route Binder.
 *
 * - Binds UDP4 port 49888 (reuseAddr: true) and joins multicast group 239.255.42.99
 *   (with optional subnet broadcast 255.255.255.255 via BEACON_USE_BROADCAST=true).
 * - Broadcasts a JSON heartbeat every 10 seconds for the local host and any running
 *   DockStar / Docker radio containers.
 * - Tracks all peers in an in-memory Map<string, NodeBeacon>:
 *     • Active:  <= 20s since lastSeen
 *     • Delayed: 20s–30s since lastSeen
 *     • Stale:   30s–60s since lastSeen
 *     • Expired: > 60s (pruned from peer table)
 * - Runs conflictEngine.ts on every peer change and pushes live snapshots over
 *   Server-Sent Events (/api/fleet/stream).
 */

import crypto from 'crypto';
import dgram from 'dgram';
import type { Express, Request, Response } from 'express';
import path from 'path';
import {
  buildLocalNodeBeacon,
  detectPrimaryLanIp,
  loadBeaconOverrides,
  sanitizeWebUiUrl,
  saveBeaconOverrides,
  scrapeDockerRadioContainers,
  scrapeLocalHostConfig,
  type ScrapedHostRadioConfig,
} from './configParser';
import { detectConflicts } from './conflictEngine';
import type {
  BeaconOverrideConfig,
  FleetBeaconSnapshot,
  NodeBeacon,
  SimulatePeerPayload,
} from './types';

export const MULTICAST_GROUP = process.env.BEACON_MULTICAST_GROUP || '239.255.42.99';
export const MULTICAST_PORT = Number.parseInt(process.env.BEACON_PORT || '49888', 10) || 49888;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const DELAYED_AFTER_MS = 20_000;
export const STALE_AFTER_MS = 30_000;
export const EXPIRE_AFTER_MS = 60_000;
const MAX_UDP_PACKET_BYTES = 16_384;
const MAX_PEERS = 128;
const MAX_SIMULATED_PEERS = 20;

export interface BeaconDaemonOptions {
  configPath?: string;
  mmdvmFallbackPath?: string;
  httpPort?: number;
  mockMode?: boolean;
  useBroadcast?: boolean;
}

function validateIncomingBeacon(raw: unknown, rinfoAddress?: string): NodeBeacon | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const instanceId = typeof obj.instanceId === 'string' ? obj.instanceId.trim().slice(0, 64) : '';
  const callsign = typeof obj.callsign === 'string' ? obj.callsign.trim().toUpperCase().slice(0, 16) : '';
  const hostname = typeof obj.hostname === 'string' ? obj.hostname.trim().slice(0, 64) : '';
  if (!instanceId || !callsign || !hostname) return null;

  const ipAddress =
    typeof obj.ipAddress === 'string' && /^(\d{1,3}\.){3}\d{1,3}$/.test(obj.ipAddress.trim())
      ? obj.ipAddress.trim()
      : rinfoAddress || '0.0.0.0';

  const nodeId = typeof obj.nodeId === 'string' ? obj.nodeId.trim().slice(0, 24) : hostname;
  const software = Array.isArray(obj.software)
    ? obj.software.map((s) => String(s).trim().slice(0, 24)).filter(Boolean).slice(0, 8)
    : [];
  const activeModes = Array.isArray(obj.activeModes)
    ? obj.activeModes.map((m) => String(m).trim().slice(0, 16)).filter(Boolean).slice(0, 12)
    : [];

  const rfObj = obj.rf && typeof obj.rf === 'object' ? (obj.rf as Record<string, unknown>) : {};
  const rxNum = typeof rfObj.rxFreqMhz === 'number' && Number.isFinite(rfObj.rxFreqMhz) && rfObj.rxFreqMhz > 0
    ? Number(rfObj.rxFreqMhz.toFixed(6))
    : null;
  const txNum = typeof rfObj.txFreqMhz === 'number' && Number.isFinite(rfObj.txFreqMhz) && rfObj.txFreqMhz > 0
    ? Number(rfObj.txFreqMhz.toFixed(6))
    : null;
  const toneOrCc =
    typeof rfObj.toneOrCc === 'string' && rfObj.toneOrCc.trim()
      ? rfObj.toneOrCc.trim().slice(0, 24)
      : null;

  const ports: Record<string, number> = {};
  if (obj.ports && typeof obj.ports === 'object' && !Array.isArray(obj.ports)) {
    let count = 0;
    for (const [k, v] of Object.entries(obj.ports as Record<string, unknown>)) {
      if (count >= 24) break;
      const label = String(k).trim().slice(0, 32);
      const port = Number(v);
      if (label && Number.isInteger(port) && port >= 1 && port <= 65535) {
        ports[label] = port;
        count++;
      }
    }
  }

  const fallbackUrl = `http://${ipAddress}:3099`;
  const webUiUrl = sanitizeWebUiUrl(typeof obj.webUiUrl === 'string' ? obj.webUiUrl : undefined, fallbackUrl);
  const uptimeSec =
    typeof obj.uptimeSec === 'number' && Number.isFinite(obj.uptimeSec) && obj.uptimeSec >= 0
      ? Math.floor(obj.uptimeSec)
      : 0;

  return {
    instanceId,
    nodeId,
    callsign,
    hostname,
    ipAddress,
    software,
    rf: { rxFreqMhz: rxNum, txFreqMhz: txNum, toneOrCc },
    activeModes,
    ports,
    webUiUrl,
    uptimeSec,
    lastSeen: Date.now(),
    siteNote: typeof obj.siteNote === 'string' ? obj.siteNote.trim().slice(0, 160) : undefined,
    containerName: typeof obj.containerName === 'string' ? obj.containerName.trim().slice(0, 64) : undefined,
    isLocal: false,
    simulated: false,
    status: 'active',
  };
}

export class BeaconDaemon {
  readonly localInstanceId: string;
  readonly configPath: string;
  readonly mmdvmFallbackPath?: string;
  readonly httpPort: number;
  readonly mockMode: boolean;
  readonly useBroadcast: boolean;

  private readonly bootTimeMs = Date.now();
  private socket: dgram.Socket | null = null;
  private transportMode: 'multicast' | 'broadcast' | 'local-only' = 'local-only';
  private peers = new Map<string, NodeBeacon>();
  private sseClients = new Set<Response>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  private overrides: BeaconOverrideConfig = {};
  private lastScraped: ScrapedHostRadioConfig = {
    callsign: 'N0CALL',
    nodeId: 'local',
    dmrId: null,
    aslNodes: [],
    software: ['MMDVMHost'],
    rf: { rxFreqMhz: null, txFreqMhz: null, toneOrCc: null },
    activeModes: ['DMR'],
    ports: {},
    scrapedSources: [],
  };

  constructor(options?: BeaconDaemonOptions) {
    this.localInstanceId = crypto.randomUUID();
    this.configPath = path.resolve(
      options?.configPath || process.env.BEACON_CONFIG_PATH || path.join(process.cwd(), 'config', 'node-beacon.json'),
    );
    this.mmdvmFallbackPath = options?.mmdvmFallbackPath;
    this.httpPort = options?.httpPort || Number.parseInt(process.env.BEACON_HTTP_PORT || process.env.PORT || '3099', 10) || 3099;
    this.mockMode = Boolean(options?.mockMode);
    this.useBroadcast =
      options?.useBroadcast ??
      ['1', 'true', 'yes', 'on'].includes((process.env.BEACON_USE_BROADCAST || '').toLowerCase());
  }

  async start(): Promise<void> {
    this.overrides = await loadBeaconOverrides(this.configPath);
    await this.refreshLocalAndContainers();

    if (this.mockMode) {
      this.seedMockLanPeers();
    }

    this.initUdpSocket();

    this.heartbeatTimer = setInterval(() => {
      void this.tickBroadcast();
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();

    this.sweepTimer = setInterval(() => {
      this.sweepPeersAndNotify();
    }, 5_000);
    this.sweepTimer.unref?.();

    // Send initial beacon promptly
    setTimeout(() => {
      void this.tickBroadcast();
    }, 400).unref?.();
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // Ignore close errors
      }
      this.socket = null;
    }
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
    this.sseClients.clear();
  }

  private initUdpSocket(): void {
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.socket = sock;

      sock.on('error', (err) => {
        console.warn(`[radio-beacon] UDP socket warning (${err.message}); continuing in local-only mode.`);
        this.transportMode = 'local-only';
      });

      sock.on('message', (msg, rinfo) => {
        if (msg.length > MAX_UDP_PACKET_BYTES) return;
        try {
          const parsed = JSON.parse(msg.toString('utf-8'));
          const peer = validateIncomingBeacon(parsed, rinfo.address);
          if (!peer) return;
          // Ignore our own host & local Docker container loopback beacons
          if (peer.instanceId === this.localInstanceId || peer.instanceId.startsWith(`${this.localInstanceId}:`)) {
            return;
          }
          if (!this.peers.has(peer.instanceId) && this.peers.size >= MAX_PEERS) {
            return;
          }
          this.peers.set(peer.instanceId, peer);
          this.broadcastSseSnapshot();
        } catch {
          // Drop malformed UDP frames silently
        }
      });

      sock.bind(MULTICAST_PORT, () => {
        try {
          if (this.useBroadcast) {
            sock.setBroadcast(true);
            this.transportMode = 'broadcast';
          } else {
            sock.addMembership(MULTICAST_GROUP);
            sock.setMulticastTTL(2);
            sock.setMulticastLoopback(false);
            this.transportMode = 'multicast';
          }
        } catch (err) {
          console.warn(
            `[radio-beacon] Multicast join fallback (${err instanceof Error ? err.message : String(err)}).`,
          );
          try {
            sock.setBroadcast(true);
            this.transportMode = 'broadcast';
          } catch {
            this.transportMode = 'local-only';
          }
        }
      });
    } catch {
      this.transportMode = 'local-only';
    }
  }

  private seedMockLanPeers(): void {
    const now = Date.now();
    const localIp = detectPrimaryLanIp();
    const subnetPrefix = localIp.split('.').slice(0, 3).join('.') || '192.168.1';

    const mockPeers: NodeBeacon[] = [
      {
        instanceId: 'sim-asl3-shack-20801',
        nodeId: '20801',
        callsign: 'KE6UPI',
        hostname: 'asl3-shack-pi4',
        ipAddress: `${subnetPrefix}.50`,
        software: ['ASL3', 'DVSwitch'],
        rf: { rxFreqMhz: 446.1, txFreqMhz: 446.1, toneOrCc: 'PL 100.0' },
        activeModes: ['ASL3', 'FM', 'USRP'],
        ports: { IAX2: 4569, 'USRP TX': 34001, 'USRP RX': 32001 },
        webUiUrl: `http://${subnetPrefix}.50:3099`,
        uptimeSec: 184220,
        lastSeen: now - 4_000,
        siteNote: 'Shack AllStarLink 3 simplex node · Diamond X50',
        isLocal: false,
        simulated: true,
        status: 'active',
      },
      {
        instanceId: 'sim-dockstar-20802',
        nodeId: '20802',
        callsign: 'KE6UPI-B',
        hostname: 'dockstar-nuc',
        ipAddress: `${subnetPrefix}.51`,
        software: ['DockStar', 'ASL3', 'DVSwitch'],
        rf: { rxFreqMhz: 438.8125, txFreqMhz: 438.8125, toneOrCc: 'CC1' },
        activeModes: ['ASL3', 'DMR', 'USRP'],
        ports: { IAX2: 4569, 'AB USRP TX': 34002, 'AB TLV TX': 31100 },
        webUiUrl: `http://${subnetPrefix}.51:3099`,
        uptimeSec: 92410,
        lastSeen: now - 8_000,
        siteNote: 'DockStar bridge container · Garage rack',
        containerName: 'dockstar-asl-20802',
        isLocal: false,
        simulated: true,
        status: 'active',
      },
      {
        instanceId: 'sim-ysf-garage',
        nodeId: '310709402',
        callsign: 'W6LAB-YSF',
        hostname: 'ysf-hotspot-zero2w',
        ipAddress: `${subnetPrefix}.54`,
        software: ['MMDVMHost'],
        rf: { rxFreqMhz: 434.5, txFreqMhz: 434.5, toneOrCc: 'DG-ID 00' },
        activeModes: ['YSF', 'P25'],
        ports: { 'YSF Gateway': 42000, 'P25 Gateway': 41000 },
        webUiUrl: `http://${subnetPrefix}.54:8000`,
        uptimeSec: 41205,
        lastSeen: now - 23_000,
        siteNote: 'Garage C4FM/P25 portable hotspot',
        isLocal: false,
        simulated: true,
        status: 'delayed',
      },
    ];

    for (const p of mockPeers) {
      this.peers.set(p.instanceId, p);
    }
  }

  private async refreshLocalAndContainers(): Promise<NodeBeacon[]> {
    const ipAddress = detectPrimaryLanIp();
    this.lastScraped = await scrapeLocalHostConfig({ mmdvmFallbackPath: this.mmdvmFallbackPath });

    const localBeacon = buildLocalNodeBeacon({
      instanceId: this.localInstanceId,
      scraped: this.lastScraped,
      overrides: this.overrides,
      ipAddress,
      defaultWebUiUrl: `http://${ipAddress}:${this.httpPort}`,
      bootTimeMs: this.bootTimeMs,
    });
    this.peers.set(this.localInstanceId, localBeacon);

    const emitted: NodeBeacon[] = [localBeacon];

    // Scrape Docker / DockStar radio containers and register/broadcast each as its own beacon
    const containers = await scrapeDockerRadioContainers(ipAddress);
    const activeContainerKeys = new Set<string>();
    for (const c of containers) {
      const containerInstanceId = `${this.localInstanceId}:docker:${c.containerId}`;
      activeContainerKeys.add(containerInstanceId);
      const cBeacon: NodeBeacon = {
        instanceId: containerInstanceId,
        nodeId: c.nodeId,
        callsign: c.callsign,
        hostname: localBeacon.hostname,
        ipAddress,
        software: c.software,
        rf: c.rf,
        activeModes: c.activeModes,
        ports: c.ports,
        webUiUrl: c.webUiUrl,
        uptimeSec: localBeacon.uptimeSec,
        lastSeen: Date.now(),
        siteNote: c.siteNote,
        containerName: c.containerName,
        isLocal: false,
        simulated: false,
        status: 'active',
      };
      this.peers.set(containerInstanceId, cBeacon);
      emitted.push(cBeacon);
    }

    // Prune vanished local Docker containers
    for (const key of Array.from(this.peers.keys())) {
      if (key.startsWith(`${this.localInstanceId}:docker:`) && !activeContainerKeys.has(key)) {
        this.peers.delete(key);
      }
    }

    return emitted;
  }

  private sendBeaconPacket(beacon: NodeBeacon): void {
    if (!this.socket || this.transportMode === 'local-only') return;
    const wirePayload = {
      instanceId: beacon.instanceId,
      nodeId: beacon.nodeId,
      callsign: beacon.callsign,
      hostname: beacon.hostname,
      ipAddress: beacon.ipAddress,
      software: beacon.software,
      rf: beacon.rf,
      activeModes: beacon.activeModes,
      ports: beacon.ports,
      webUiUrl: beacon.webUiUrl,
      uptimeSec: beacon.uptimeSec,
      lastSeen: beacon.lastSeen,
      siteNote: beacon.siteNote,
      containerName: beacon.containerName,
    };
    const buf = Buffer.from(JSON.stringify(wirePayload), 'utf-8');
    const targetAddr = this.transportMode === 'broadcast' ? '255.255.255.255' : MULTICAST_GROUP;
    this.socket.send(buf, 0, buf.length, MULTICAST_PORT, targetAddr, () => {
      // Non-fatal if network interface is offline
    });
  }

  async tickBroadcast(): Promise<FleetBeaconSnapshot> {
    const emitted = await this.refreshLocalAndContainers();
    for (const beacon of emitted) {
      this.sendBeaconPacket(beacon);
    }
    this.sweepPeersAndNotify();
    return this.getSnapshot();
  }

  private sweepPeersAndNotify(): void {
    const now = Date.now();
    for (const [id, peer] of this.peers.entries()) {
      if (id === this.localInstanceId) {
        peer.lastSeen = now;
        peer.uptimeSec = Math.max(0, Math.floor((now - this.bootTimeMs) / 1000));
        peer.status = 'active';
        continue;
      }
      // Keep simulated demo peers alive with fresh heartbeats (except intentional delayed preview)
      if (peer.simulated) {
        peer.uptimeSec += 5;
        if (peer.instanceId === 'sim-ysf-garage') {
          peer.lastSeen = now - 23_000;
          peer.status = 'delayed';
        } else {
          peer.lastSeen = now - 3_000;
          peer.status = 'active';
        }
        continue;
      }
      const age = now - peer.lastSeen;
      if (age >= EXPIRE_AFTER_MS) {
        this.peers.delete(id);
      } else if (age >= STALE_AFTER_MS) {
        peer.status = 'stale';
      } else if (age >= DELAYED_AFTER_MS) {
        peer.status = 'delayed';
      } else {
        peer.status = 'active';
      }
    }
    this.broadcastSseSnapshot();
  }

  getSnapshot(): FleetBeaconSnapshot {
    const now = Date.now();
    const localNode = this.peers.get(this.localInstanceId)!;
    const peers: NodeBeacon[] = [];
    for (const [id, peer] of this.peers.entries()) {
      if (id === this.localInstanceId) continue;
      peers.push({ ...peer });
    }
    peers.sort((a, b) => a.hostname.localeCompare(b.hostname) || a.callsign.localeCompare(b.callsign));
    const allNodes = [{ ...localNode }, ...peers];
    const conflicts = detectConflicts(allNodes);

    return {
      multicastGroup: MULTICAST_GROUP,
      multicastPort: MULTICAST_PORT,
      transportMode: this.transportMode,
      localInstanceId: this.localInstanceId,
      localNode: { ...localNode },
      peers,
      allNodes,
      conflicts,
      overrideConfig: { ...this.overrides },
      configPath: this.configPath,
      scrapedSources: [...this.lastScraped.scrapedSources],
      mockMode: this.mockMode,
      timestamp: now,
    };
  }

  private broadcastSseSnapshot(): void {
    if (this.sseClients.size === 0) return;
    const payload = `data: ${JSON.stringify(this.getSnapshot())}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  async updateOverrides(incoming: BeaconOverrideConfig): Promise<FleetBeaconSnapshot> {
    this.overrides = await saveBeaconOverrides(this.configPath, incoming);
    return this.tickBroadcast();
  }

  addSimulatedPeer(payload: SimulatePeerPayload): { peer: NodeBeacon; snapshot: FleetBeaconSnapshot } {
    const currentSimCount = Array.from(this.peers.values()).filter((p) => p.simulated).length;
    if (currentSimCount >= MAX_SIMULATED_PEERS) {
      throw new Error(`Maximum of ${MAX_SIMULATED_PEERS} simulated peers reached.`);
    }

    const callsign = String(payload.callsign || '').trim().toUpperCase().slice(0, 16);
    const nodeId = String(payload.nodeId || '').trim().slice(0, 24);
    const ipAddress = String(payload.ipAddress || '').trim();
    if (!callsign) throw new Error('Callsign is required for simulated peer.');
    if (!nodeId) throw new Error('Node ID is required for simulated peer.');
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ipAddress)) {
      throw new Error('IPv4 address must be valid (e.g. 192.168.1.50).');
    }

    const ports: Record<string, number> = {};
    if (payload.ports && typeof payload.ports === 'object') {
      for (const [k, v] of Object.entries(payload.ports)) {
        const label = String(k).trim().slice(0, 32);
        const port = Number(v);
        if (label && Number.isInteger(port) && port >= 1 && port <= 65535) {
          ports[label] = port;
        }
      }
    }

    const instanceId = `sim-${crypto.randomBytes(4).toString('hex')}`;
    const hostname =
      String(payload.hostname || '').trim().slice(0, 64) ||
      `${callsign.toLowerCase().replace(/[^a-z0-9-]/g, '')}-${nodeId.slice(0, 8)}`;

    const peer: NodeBeacon = {
      instanceId,
      nodeId,
      callsign,
      hostname,
      ipAddress,
      software:
        Array.isArray(payload.software) && payload.software.length > 0
          ? payload.software.map((s) => String(s).trim().slice(0, 24)).filter(Boolean).slice(0, 6)
          : ['ASL3'],
      rf: {
        rxFreqMhz:
          typeof payload.rxFreqMhz === 'number' && Number.isFinite(payload.rxFreqMhz) && payload.rxFreqMhz > 0
            ? Number(payload.rxFreqMhz.toFixed(6))
            : null,
        txFreqMhz:
          typeof payload.txFreqMhz === 'number' && Number.isFinite(payload.txFreqMhz) && payload.txFreqMhz > 0
            ? Number(payload.txFreqMhz.toFixed(6))
            : null,
        toneOrCc: payload.toneOrCc ? String(payload.toneOrCc).trim().slice(0, 24) : null,
      },
      activeModes:
        Array.isArray(payload.activeModes) && payload.activeModes.length > 0
          ? payload.activeModes.map((m) => String(m).trim().slice(0, 16)).filter(Boolean).slice(0, 8)
          : ['ASL3'],
      ports,
      webUiUrl: sanitizeWebUiUrl(payload.webUiUrl, `http://${ipAddress}:3099`),
      uptimeSec: 120,
      lastSeen: Date.now(),
      siteNote: payload.siteNote ? String(payload.siteNote).trim().slice(0, 160) : 'Simulated LAN peer',
      isLocal: false,
      simulated: true,
      status: 'active',
    };

    this.peers.set(instanceId, peer);
    this.broadcastSseSnapshot();
    return { peer, snapshot: this.getSnapshot() };
  }

  removeSimulatedPeer(instanceId?: string): FleetBeaconSnapshot {
    if (instanceId) {
      const existing = this.peers.get(instanceId);
      if (existing?.simulated) {
        this.peers.delete(instanceId);
      }
    } else {
      for (const [id, peer] of Array.from(this.peers.entries())) {
        if (peer.simulated) this.peers.delete(id);
      }
    }
    this.broadcastSseSnapshot();
    return this.getSnapshot();
  }

  mountRoutes(app: Express): void {
    // Live Server-Sent Events stream for real-time fleet status without polling
    app.get('/api/fleet/stream', (req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      this.sseClients.add(res);
      res.write(`data: ${JSON.stringify(this.getSnapshot())}\n\n`);

      const keepAlive = setInterval(() => {
        try {
          res.write(`: heartbeat ${Date.now()}\n\n`);
        } catch {
          clearInterval(keepAlive);
          this.sseClients.delete(res);
        }
      }, 15_000);

      req.on('close', () => {
        clearInterval(keepAlive);
        this.sseClients.delete(res);
      });
    });

    app.get('/api/fleet/nodes', (_req: Request, res: Response) => {
      res.json(this.getSnapshot());
    });

    app.get('/api/fleet/config', (_req: Request, res: Response) => {
      res.json({
        configPath: this.configPath,
        overrideConfig: this.overrides,
      });
    });

    app.put('/api/fleet/config', async (req: Request, res: Response) => {
      try {
        const snapshot = await this.updateOverrides((req.body || {}) as BeaconOverrideConfig);
        res.json({ ok: true, snapshot });
      } catch (err) {
        res.status(400).json({ detail: err instanceof Error ? err.message : 'Unable to save node-beacon.json' });
      }
    });

    app.post('/api/fleet/broadcast', async (_req: Request, res: Response) => {
      const snapshot = await this.tickBroadcast();
      res.json({ ok: true, snapshot });
    });

    app.post('/api/fleet/simulate', (req: Request, res: Response) => {
      try {
        const { peer, snapshot } = this.addSimulatedPeer((req.body || {}) as SimulatePeerPayload);
        res.status(201).json({ ok: true, peer, snapshot });
      } catch (err) {
        res.status(400).json({ detail: err instanceof Error ? err.message : 'Invalid simulated peer payload' });
      }
    });

    app.delete('/api/fleet/simulate/:instanceId', (req: Request, res: Response) => {
      const snapshot = this.removeSimulatedPeer(req.params.instanceId);
      res.json({ ok: true, snapshot });
    });

    app.delete('/api/fleet/simulate', (_req: Request, res: Response) => {
      const snapshot = this.removeSimulatedPeer();
      res.json({ ok: true, snapshot });
    });
  }
}
