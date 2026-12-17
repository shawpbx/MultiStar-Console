/**
 * Real-time RF, Network Port, and Node Identity Conflict Detection Engine.
 *
 * Evaluates all active/delayed nodes in the local multicast peer table:
 *   1. Host / Container Port Collision (critical): Same IP + same port across two instances
 *   2. LAN Gateway Port Overlap (warning): Different IPs sharing external NAT gateway ports
 *   3. RF Frequency Proximity (critical / warning): Active RF frequencies within ±25 kHz (0.025 MHz)
 *   4. Duplicate Node ID / Bridge Loop (warning): Same ASL node number or identical DMR ID without distinct SSIDs
 */

import type { ConflictAlert, NodeBeacon } from './types';

const LAN_GATEWAY_PORTS: Record<number, string> = {
  4569: 'IAX2 (AllStarLink)',
  4570: 'IAX2 Alt',
  62030: 'DMR Master / BrandMeister',
  62031: 'DMR Network / TGIF',
  62032: 'DMR Gateway Local',
  42000: 'YSF Reflector UDP',
  42001: 'FCS Reflector UDP',
  41000: 'P25 Reflector UDP',
  41400: 'NXDN Reflector UDP',
  20001: 'D-Star / ircDDB Gateway',
  30001: 'DExtra / XRF Reflector',
  30051: 'DCS Reflector',
};

const RF_PROXIMITY_MHZ = 0.025; // ±25 kHz
const RF_EXACT_EPSILON_MHZ = 0.0005; // 500 Hz tolerance for "exact same frequency"

function nodeRef(n: NodeBeacon) {
  return {
    instanceId: n.instanceId,
    callsign: n.callsign,
    nodeId: n.nodeId,
    hostname: n.hostname,
    ipAddress: n.ipAddress,
  };
}

function nodeLabel(n: NodeBeacon): string {
  const base = n.nodeId && n.nodeId !== n.hostname ? `${n.callsign} (${n.nodeId})` : `${n.callsign} (${n.hostname})`;
  return n.containerName ? `${base} [${n.containerName}]` : base;
}

function normalizeToneOrCc(val: string | null | undefined): string {
  if (!val) return '';
  return val.trim().toUpperCase().replace(/\s+/g, '');
}

function isNumericId(val: string): boolean {
  return /^\d{4,10}$/.test(val.trim());
}

function sameRfPair(a: NodeBeacon, b: NodeBeacon): boolean {
  const aRx = a.rf.rxFreqMhz;
  const aTx = a.rf.txFreqMhz;
  const bRx = b.rf.rxFreqMhz;
  const bTx = b.rf.txFreqMhz;
  if (aRx === null || bRx === null) return false;
  const aTxEff = aTx ?? aRx;
  const bTxEff = bTx ?? bRx;
  const directMatch =
    Math.abs(aRx - bRx) <= RF_EXACT_EPSILON_MHZ && Math.abs(aTxEff - bTxEff) <= RF_EXACT_EPSILON_MHZ;
  const reversedMatch =
    Math.abs(aRx - bTxEff) <= RF_EXACT_EPSILON_MHZ && Math.abs(aTxEff - bRx) <= RF_EXACT_EPSILON_MHZ;
  return directMatch || reversedMatch;
}

function minRfDeltaMhz(a: NodeBeacon, b: NodeBeacon): { deltaMhz: number; freqA: number; freqB: number } | null {
  const freqsA = [a.rf.rxFreqMhz, a.rf.txFreqMhz].filter((v): v is number => typeof v === 'number' && v > 0);
  const freqsB = [b.rf.rxFreqMhz, b.rf.txFreqMhz].filter((v): v is number => typeof v === 'number' && v > 0);
  if (freqsA.length === 0 || freqsB.length === 0) return null;

  let best: { deltaMhz: number; freqA: number; freqB: number } | null = null;
  for (const fa of freqsA) {
    for (const fb of freqsB) {
      const delta = Math.abs(fa - fb);
      if (!best || delta < best.deltaMhz) {
        best = { deltaMhz: delta, freqA: fa, freqB: fb };
      }
    }
  }
  return best;
}

export function detectConflicts(nodes: NodeBeacon[]): ConflictAlert[] {
  const alerts: ConflictAlert[] = [];
  const seenAlertKeys = new Set<string>();

  const pushUnique = (alert: ConflictAlert) => {
    if (seenAlertKeys.has(alert.id)) return;
    seenAlertKeys.add(alert.id);
    alerts.push(alert);
  };

  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      const pairKey = [a.instanceId, b.instanceId].sort().join('::');

      // ------------------------------------------------------------------
      // 1 & 2. Host/Container Port Collision & LAN Gateway Port Overlap
      // ------------------------------------------------------------------
      const aEntries = Object.entries(a.ports || {});
      const bEntries = Object.entries(b.ports || {});

      for (const [labelA, portA] of aEntries) {
        for (const [labelB, portB] of bEntries) {
          if (portA !== portB) continue;

          if (a.ipAddress && b.ipAddress && a.ipAddress === b.ipAddress) {
            const portDesc = labelA === labelB ? labelA : `${labelA} / ${labelB}`;
            pushUnique({
              id: `host-port:${pairKey}:${portA}`,
              severity: 'critical',
              category: 'host_port_collision',
              title: `Host Port ${portA} Collision on ${a.ipAddress}`,
              message: `${nodeLabel(a)} and ${nodeLabel(b)} both bind port ${portA} (${portDesc}) on ${a.ipAddress}.`,
              fixHint: `Reassign ${labelB} on ${nodeLabel(b)} to an unused port (for example ${portA + 1}) so the two services do not fail with EADDRINUSE.`,
              nodes: [nodeRef(a), nodeRef(b)],
              metadata: { port: portA, portLabel: portDesc },
            });
          } else if (LAN_GATEWAY_PORTS[portA]) {
            const gwName = LAN_GATEWAY_PORTS[portA];
            pushUnique({
              id: `lan-gw:${pairKey}:${portA}`,
              severity: 'warning',
              category: 'lan_gateway_port_overlap',
              title: `LAN NAT Port ${portA} Overlap (${gwName})`,
              message: `${nodeLabel(a)} (${a.ipAddress}) and ${nodeLabel(b)} (${b.ipAddress}) both advertise external gateway port ${portA} (${gwName}).`,
              fixHint: `If both nodes accept inbound connections behind one router, change one node's bindport to ${portA + 1} (and update its router UDP forward & registration) to avoid NAT conflicts.`,
              nodes: [nodeRef(a), nodeRef(b)],
              metadata: { port: portA, portLabel: gwName },
            });
          }
        }
      }

      // ------------------------------------------------------------------
      // 3. RF Frequency Proximity (±25 kHz) & Co-Channel CC/Tone Collision
      // ------------------------------------------------------------------
      const rfDiff = minRfDeltaMhz(a, b);
      if (rfDiff && rfDiff.deltaMhz <= RF_PROXIMITY_MHZ + 1e-9) {
        const deltaKhz = Number((rfDiff.deltaMhz * 1000).toFixed(2));
        const exactPair = sameRfPair(a, b);
        const ccA = normalizeToneOrCc(a.rf.toneOrCc);
        const ccB = normalizeToneOrCc(b.rf.toneOrCc);
        const sameCcOrUnspecified = !ccA || !ccB || ccA === ccB;

        if (exactPair && sameCcOrUnspecified) {
          const toneLabel = ccA || ccB || 'no distinct Tone/CC';
          pushUnique({
            id: `rf-exact:${pairKey}`,
            severity: 'critical',
            category: 'rf_frequency_proximity',
            title: `Co-Channel RF Collision at ${rfDiff.freqA.toFixed(4)} MHz`,
            message: `${nodeLabel(a)} and ${nodeLabel(b)} operate on the exact same RF pair (${rfDiff.freqA.toFixed(4)} MHz) with ${toneLabel}.`,
            fixHint: `Move one hotspot at least 25 kHz away (e.g. ${(rfDiff.freqA + 0.025).toFixed(4)} MHz) or assign a different DMR Color Code / CTCSS PL tone if intentionally sharing a band segment.`,
            nodes: [nodeRef(a), nodeRef(b)],
            metadata: { freqDeltaKhz: deltaKhz, freqMhz: rfDiff.freqA },
          });
        } else {
          pushUnique({
            id: `rf-prox:${pairKey}`,
            severity: 'warning',
            category: 'rf_frequency_proximity',
            title: `RF Proximity Warning (${deltaKhz.toFixed(1)} kHz Separation)`,
            message: `${nodeLabel(a)} (${rfDiff.freqA.toFixed(4)} MHz${ccA ? ` · ${ccA}` : ''}) and ${nodeLabel(b)} (${rfDiff.freqB.toFixed(4)} MHz${ccB ? ` · ${ccB}` : ''}) are only ${deltaKhz.toFixed(1)} kHz apart (threshold ±25 kHz).`,
            fixHint: `Separate simplex/duplex hotspot frequencies by at least 50–100 kHz to prevent adjacent-channel receiver desense and elevated BER.`,
            nodes: [nodeRef(a), nodeRef(b)],
            metadata: { freqDeltaKhz: deltaKhz, freqMhz: rfDiff.freqA },
          });
        }
      }

      // ------------------------------------------------------------------
      // 4. Duplicate Node ID / DMR ID Without Distinct SSIDs
      // ------------------------------------------------------------------
      const idA = (a.nodeId || '').trim();
      const idB = (b.nodeId || '').trim();
      if (idA && idB && isNumericId(idA) && isNumericId(idB)) {
        const isDmr7 = idA.length === 7 && idB.length === 7;
        const isDmr9Same = idA.length === 9 && idB.length === 9 && idA === idB;
        const isAslSame = idA.length >= 4 && idA.length <= 6 && idA === idB;

        if (isAslSame) {
          pushUnique({
            id: `dup-asl:${pairKey}:${idA}`,
            severity: 'warning',
            category: 'duplicate_node_id',
            title: `Duplicate AllStarLink Node ID ${idA}`,
            message: `${nodeLabel(a)} (${a.ipAddress}) and ${nodeLabel(b)} (${b.ipAddress}) both advertise AllStarLink Node ${idA}.`,
            fixHint: `Assign a distinct ASL node number in /etc/asterisk/rpt.conf or stop the duplicate container to avoid registration flapping and bridge audio loops.`,
            nodes: [nodeRef(a), nodeRef(b)],
          });
        } else if ((isDmr7 && idA === idB) || isDmr9Same) {
          const base7 = idA.slice(0, 7);
          pushUnique({
            id: `dup-dmr:${pairKey}:${idA}`,
            severity: 'warning',
            category: 'duplicate_node_id',
            title: `Duplicate DMR ID ${idA} (Missing Distinct SSID)`,
            message: `${nodeLabel(a)} (${a.ipAddress}) and ${nodeLabel(b)} (${b.ipAddress}) both use DMR ID ${idA} without unique 2-digit SSIDs.`,
            fixHint: `Configure distinct 9-digit DMR SSIDs in MMDVM.ini (e.g. ${base7}01 and ${base7}02) so BrandMeister/TGIF does not drop or loop sessions.`,
            nodes: [nodeRef(a), nodeRef(b)],
          });
        }
      }
    }
  }

  // Sort critical alerts first, then alphabetically by title for deterministic rendering
  alerts.sort((x, y) => {
    if (x.severity !== y.severity) return x.severity === 'critical' ? -1 : 1;
    return x.title.localeCompare(y.title);
  });

  return alerts;
}
