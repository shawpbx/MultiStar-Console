/**
 * Standalone Ham Radio Node Discovery Beacon & Local Fleet Status HTTP Server.
 *
 * Runs independently on any MultiStar-Console, ASL3, MMDVMHost, or DVSwitch node on port 3099:
 *   npm run beacon
 *   # or via systemd: systemctl enable --now radio-beacon.service
 *
 * Environment variables:
 *   BEACON_HTTP_PORT=3099          HTTP port serving the Fleet Status Page & SSE API
 *   BEACON_MULTICAST_GROUP=239.255.42.99
 *   BEACON_PORT=49888
 *   BEACON_USE_BROADCAST=false     Set true to fall back to 255.255.255.255 subnet broadcast
 *   BEACON_CONFIG_PATH=/etc/radio-beacon/node-beacon.json
 *   BEACON_ADVERTISE_IP=           Optional explicit LAN IPv4 address
 *   MOCK_MODE=false                Set true only for offline local UI testing
 */

import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { BeaconDaemon } from './beaconDaemon';

dotenv.config();

const HTTP_PORT = Number.parseInt(process.env.BEACON_HTTP_PORT || '3099', 10) || 3099;
const MOCK_MODE = ['1', 'true', 'yes', 'on'].includes((process.env.MOCK_MODE || 'false').toLowerCase());
const ROOT_DIR = process.cwd();
const DIST_DIR = path.resolve(ROOT_DIR, process.env.BEACON_STATIC_DIR || './dist');

async function main() {
  const app = express();
  app.use(express.json({ limit: '128kb' }));

  const daemon = new BeaconDaemon({
    configPath: process.env.BEACON_CONFIG_PATH || path.join(ROOT_DIR, 'config', 'node-beacon.json'),
    mmdvmFallbackPath: path.join(ROOT_DIR, 'config', 'MMDVM.ini'),
    httpPort: HTTP_PORT,
    mockMode: MOCK_MODE,
  });

  await daemon.start();
  daemon.mountRoutes(app);

  app.get('/healthz', (_req, res) => {
    const snap = daemon.getSnapshot();
    res.json({
      ok: true,
      instanceId: snap.localInstanceId,
      callsign: snap.localNode.callsign,
      peers: snap.peers.length,
      conflicts: snap.conflicts.length,
      transportMode: snap.transportMode,
    });
  });

  // Serve the compiled React dashboard on http://<node-ip>:3099
  if (fs.existsSync(DIST_DIR)) {
    app.use(express.static(DIST_DIR));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res
        .status(200)
        .type('text/plain')
        .send(
          'Radio Discovery Beacon API is running on /api/fleet/stream and /api/fleet/nodes.\nRun "npm run build" to serve the FleetStatusPage UI.',
        );
    });
  }

  const server = app.listen(HTTP_PORT, '0.0.0.0', () => {
    const snap = daemon.getSnapshot();
    console.log(
      `[radio-beacon] Listening on http://0.0.0.0:${HTTP_PORT} | UDP ${snap.multicastGroup}:${snap.multicastPort} (${snap.transportMode}) | Node ${snap.localNode.callsign} (${snap.localNode.nodeId})`,
    );
  });

  const shutdown = () => {
    daemon.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main();
