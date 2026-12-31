import { type FormEvent, Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FlaskConical,
  Radio,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BeaconOverrideConfig,
  ConflictAlert,
  FleetBeaconSnapshot,
  NodeBeacon,
  SimulatePeerPayload,
} from '../../beacon/types';
import { apiFetch, streamSseWithAuth } from '../lib/authFetch';

interface FleetStatusPageProps {
  onNotify?: (tone: 'success' | 'error', text: string) => void;
  standalone?: boolean;
}

type DrawerTab = 'override' | 'simulate';

function safeExternalUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0m 00s';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (d > 0) return `${d}d ${h}h ${String(m).padStart(2, '0')}m`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function formatAge(lastSeenMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.round((nowMs - lastSeenMs) / 1000));
  if (sec < 2) return 'just now';
  return `${sec}s ago`;
}

function formatFreqPair(rf: NodeBeacon['rf']): { primary: string; secondary: string } {
  if (rf.rxFreqMhz === null && rf.txFreqMhz === null) {
    return { primary: 'RF-less / Bridge', secondary: rf.toneOrCc || 'Network only' };
  }
  const rx = rf.rxFreqMhz ?? rf.txFreqMhz!;
  const tx = rf.txFreqMhz ?? rf.rxFreqMhz!;
  const isSimplex = Math.abs(rx - tx) < 0.0001;
  const primary = isSimplex ? `${rx.toFixed(4)} MHz` : `${rx.toFixed(4)} / ${tx.toFixed(4)} MHz`;
  const offsetMhz = tx - rx;
  const offsetLabel = isSimplex
    ? 'Simplex'
    : `${offsetMhz >= 0 ? '+' : ''}${offsetMhz.toFixed(3)} MHz`;
  const secondary = rf.toneOrCc ? `${offsetLabel} · ${rf.toneOrCc}` : offsetLabel;
  return { primary, secondary };
}

function parsePortsText(raw: string): Record<string, number> {
  const result: Record<string, number> = {};
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx === -1) continue;
    const label = trimmed.slice(0, colonIdx).trim();
    const port = Number.parseInt(trimmed.slice(colonIdx + 1).trim(), 10);
    if (label && Number.isInteger(port) && port >= 1 && port <= 65535) {
      result[label] = port;
    }
  }
  return result;
}

function portsMapToText(ports: Record<string, number> | undefined): string {
  if (!ports) return '';
  return Object.entries(ports)
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');
}

function getSoftwareTagClass(sw: string): string {
  const upper = sw.toUpperCase();
  if (upper.includes('ASL')) return 'border-emerald-500/35 bg-emerald-950/35 text-emerald-300';
  if (upper.includes('MMDVM')) return 'border-cyan-500/35 bg-cyan-950/35 text-cyan-300';
  if (upper.includes('MULTISTAR')) return 'border-indigo-500/35 bg-indigo-950/35 text-indigo-300';
  if (upper.includes('DVSWITCH') || upper.includes('ANALOG')) {
    return 'border-amber-500/35 bg-amber-950/35 text-amber-300';
  }
  return 'border-[#243247] bg-[#161E2C] text-slate-300';
}

function getModeTagClass(mode: string): string {
  const upper = mode.toUpperCase();
  if (upper === 'DMR') return 'border-cyan-500/35 bg-cyan-950/30 text-cyan-300';
  if (upper === 'YSF') return 'border-amber-500/35 bg-amber-950/30 text-amber-300';
  if (upper === 'ASL3' || upper === 'FM') return 'border-emerald-500/35 bg-emerald-950/30 text-emerald-300';
  if (upper === 'P25') return 'border-indigo-500/35 bg-indigo-950/30 text-indigo-300';
  if (upper === 'NXDN') return 'border-rose-500/35 bg-rose-950/30 text-rose-300';
  return 'border-[#243247] bg-[#161E2C] text-slate-300';
}

export function FleetStatusPage({ onNotify, standalone = false }: FleetStatusPageProps) {
  const [snapshot, setSnapshot] = useState<FleetBeaconSnapshot | null>(null);
  const [streamState, setStreamState] = useState<'connecting' | 'connected' | 'reconnecting'>('connecting');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Peer table UI state
  const [query, setQuery] = useState('');
  const [softwareFilter, setSoftwareFilter] = useState<string>('ALL');
  const [expandedPeers, setExpandedPeers] = useState<Record<string, boolean>>({});
  const [broadcasting, setBroadcasting] = useState(false);

  // Slide-over drawer state (Manual Override + Simulate Peer)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('override');
  const [savingOverride, setSavingOverride] = useState(false);
  const [simulating, setSimulating] = useState(false);

  // Override form fields
  const [ovCallsign, setOvCallsign] = useState('');
  const [ovNodeId, setOvNodeId] = useState('');
  const [ovRxMhz, setOvRxMhz] = useState('');
  const [ovTxMhz, setOvTxMhz] = useState('');
  const [ovToneOrCc, setOvToneOrCc] = useState('');
  const [ovModes, setOvModes] = useState('');
  const [ovWebUiUrl, setOvWebUiUrl] = useState('');
  const [ovSiteNote, setOvSiteNote] = useState('');
  const [ovExtraPorts, setOvExtraPorts] = useState('');

  // Simulator form fields
  const [simCallsign, setSimCallsign] = useState('W6TEST');
  const [simNodeId, setSimNodeId] = useState('20899');
  const [simHostname, setSimHostname] = useState('asl3-bench-pi');
  const [simIp, setSimIp] = useState('192.168.1.77');
  const [simRxMhz, setSimRxMhz] = useState('438.8000');
  const [simTxMhz, setSimTxMhz] = useState('438.8000');
  const [simTone, setSimTone] = useState('CC1');
  const [simSoftware, setSimSoftware] = useState('ASL3, DVSwitch');
  const [simModes, setSimModes] = useState('ASL3, DMR');
  const [simPorts, setSimPorts] = useState('IAX2:4569, USRP TX:34001');
  const [simNote, setSimNote] = useState('Simulated peer for collision check');

  const notify = useCallback(
    (tone: 'success' | 'error', text: string) => {
      if (onNotify) onNotify(tone, text);
    },
    [onNotify],
  );

  // 1-second local clock tick for live heartbeat age counters
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Real-time Server-Sent Events connection to /api/fleet/stream (authenticated Bearer stream)
  useEffect(() => {
    let controller: AbortController | null = null;
    let reconnectTimer: number | null = null;
    let unmounted = false;

    const connect = () => {
      if (unmounted) return;
      controller = new AbortController();
      setStreamState((prev) => (prev === 'connected' ? 'connected' : 'connecting'));

      void streamSseWithAuth(
        '/api/fleet/stream',
        {
          onOpen: () => {
            if (unmounted) return;
            setStreamState('connected');
            setLoadError(null);
          },
          onMessage: (raw) => {
            if (unmounted) return;
            try {
              const data: FleetBeaconSnapshot = JSON.parse(raw);
              setSnapshot(data);
              setLoadError(null);
            } catch {
              // Ignore malformed SSE frame
            }
          },
          onError: (statusCode) => {
            if (unmounted || statusCode === 401) return;
            setStreamState('reconnecting');
            reconnectTimer = window.setTimeout(connect, 2500);
          },
        },
        controller.signal,
      ).catch(() => {
        if (unmounted) return;
        setStreamState('reconnecting');
        reconnectTimer = window.setTimeout(connect, 2500);
      });
    };

    connect();

    return () => {
      unmounted = true;
      controller?.abort();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    };
  }, []);

  const hydrateOverrideForm = useCallback((snap: FleetBeaconSnapshot) => {
    const ov = snap.overrideConfig || {};
    setOvCallsign(ov.callsign ?? snap.localNode.callsign ?? '');
    setOvNodeId(ov.nodeId ?? snap.localNode.nodeId ?? '');
    const rx = ov.rxFreqMhz !== undefined ? ov.rxFreqMhz : snap.localNode.rf.rxFreqMhz;
    const tx = ov.txFreqMhz !== undefined ? ov.txFreqMhz : snap.localNode.rf.txFreqMhz;
    setOvRxMhz(rx !== null && rx !== undefined ? String(rx) : '');
    setOvTxMhz(tx !== null && tx !== undefined ? String(tx) : '');
    setOvToneOrCc(ov.toneOrCc !== undefined ? ov.toneOrCc || '' : snap.localNode.rf.toneOrCc || '');
    setOvModes((ov.activeModes && ov.activeModes.length > 0 ? ov.activeModes : snap.localNode.activeModes).join(', '));
    setOvWebUiUrl(ov.webUiUrl ?? snap.localNode.webUiUrl ?? '');
    setOvSiteNote(ov.siteNote ?? snap.localNode.siteNote ?? '');
    setOvExtraPorts(portsMapToText(ov.extraPorts));
  }, []);

  const openDrawer = (tab: DrawerTab) => {
    if (snapshot) {
      hydrateOverrideForm(snapshot);
    }
    setDrawerTab(tab);
    setDrawerOpen(true);
  };

  const handleBroadcastNow = async () => {
    setBroadcasting(true);
    try {
      const res = await apiFetch('/api/fleet/broadcast', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Broadcast failed');
      if (data.snapshot) setSnapshot(data.snapshot);
      notify('success', 'Broadcasted UDP multicast heartbeat & refreshed local radio configs.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Unable to trigger beacon broadcast.');
    } finally {
      setBroadcasting(false);
    }
  };

  const handleSaveOverride = async (e: FormEvent) => {
    e.preventDefault();
    setSavingOverride(true);
    try {
      const payload: BeaconOverrideConfig = {
        callsign: ovCallsign.trim() || undefined,
        nodeId: ovNodeId.trim() || undefined,
        rxFreqMhz: ovRxMhz.trim() ? Number.parseFloat(ovRxMhz.trim()) : null,
        txFreqMhz: ovTxMhz.trim() ? Number.parseFloat(ovTxMhz.trim()) : null,
        toneOrCc: ovToneOrCc.trim() || null,
        activeModes: ovModes
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean),
        webUiUrl: ovWebUiUrl.trim() || undefined,
        siteNote: ovSiteNote.trim(),
        extraPorts: parsePortsText(ovExtraPorts),
      };
      const res = await apiFetch('/api/fleet/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Unable to save node-beacon.json');
      if (data.snapshot) setSnapshot(data.snapshot);
      notify('success', 'Saved overrides to node-beacon.json and rebroadcasted beacon.');
      setDrawerOpen(false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to save node-beacon.json');
    } finally {
      setSavingOverride(false);
    }
  };

  const submitSimulatedPeer = async (payload: SimulatePeerPayload, label?: string) => {
    setSimulating(true);
    try {
      const res = await apiFetch('/api/fleet/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Unable to inject simulated peer');
      if (data.snapshot) setSnapshot(data.snapshot);
      notify('success', label ? `Injected ${label}.` : `Added simulated peer ${payload.callsign}.`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Unable to simulate peer');
    } finally {
      setSimulating(false);
    }
  };

  const handleSimulateSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await submitSimulatedPeer({
      callsign: simCallsign,
      nodeId: simNodeId,
      hostname: simHostname,
      ipAddress: simIp,
      rxFreqMhz: simRxMhz.trim() ? Number.parseFloat(simRxMhz.trim()) : null,
      txFreqMhz: simTxMhz.trim() ? Number.parseFloat(simTxMhz.trim()) : null,
      toneOrCc: simTone.trim() || null,
      software: simSoftware
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      activeModes: simModes
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean),
      ports: parsePortsText(simPorts),
      siteNote: simNote.trim(),
    });
  };

  const handleRemoveSimulated = async (instanceId?: string) => {
    try {
      const url = instanceId
        ? `/api/fleet/simulate/${encodeURIComponent(instanceId)}`
        : '/api/fleet/simulate';
      const res = await apiFetch(url, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to remove simulated peer');
      if (data.snapshot) setSnapshot(data.snapshot);
      notify('success', instanceId ? 'Removed simulated peer.' : 'Cleared all simulated peers.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to remove simulated peer');
    }
  };

  const triggerConflictPreset = (preset: 'host-port' | 'rf-exact' | 'rf-prox' | 'dup-id') => {
    if (!snapshot) return;
    const local = snapshot.localNode;
    const baseFreq = local.rf.rxFreqMhz ?? 438.8;
    const baseCc = local.rf.toneOrCc || 'CC1';
    const localPortEntry = Object.entries(local.ports)[0] || ['IAX2', 4569];
    const subnet = local.ipAddress.split('.').slice(0, 3).join('.') || '192.168.1';

    if (preset === 'host-port') {
      void submitSimulatedPeer(
        {
          callsign: 'N0CLASH',
          nodeId: '20888',
          hostname: local.hostname,
          ipAddress: local.ipAddress,
          software: ['MultiStar-Console', 'ASL3'],
          rxFreqMhz: 446.5,
          txFreqMhz: 446.5,
          toneOrCc: 'PL 123.0',
          activeModes: ['ASL3', 'FM'],
          ports: { [localPortEntry[0]]: localPortEntry[1] },
          siteNote: `Test node binding port ${localPortEntry[1]} on ${local.ipAddress}`,
        },
        `Host Port ${localPortEntry[1]} Collision test`,
      );
      return;
    }

    if (preset === 'rf-exact') {
      void submitSimulatedPeer(
        {
          callsign: 'K6RFCLASH',
          nodeId: '310999901',
          hostname: 'hotspot-cochannel',
          ipAddress: `${subnet}.88`,
          software: ['MMDVMHost'],
          rxFreqMhz: baseFreq,
          txFreqMhz: local.rf.txFreqMhz ?? baseFreq,
          toneOrCc: baseCc,
          activeModes: ['DMR'],
          ports: { 'DMR Local': 62035 },
          siteNote: `Co-channel RF test on ${baseFreq.toFixed(4)} MHz (${baseCc})`,
        },
        `Co-Channel RF Collision at ${baseFreq.toFixed(4)} MHz`,
      );
      return;
    }

    if (preset === 'rf-prox') {
      const nearby = Number((baseFreq + 0.0125).toFixed(4));
      void submitSimulatedPeer(
        {
          callsign: 'W6NEARBY',
          nodeId: '310999902',
          hostname: 'hotspot-adjacent',
          ipAddress: `${subnet}.89`,
          software: ['MMDVMHost'],
          rxFreqMhz: nearby,
          txFreqMhz: nearby,
          toneOrCc: 'CC3',
          activeModes: ['DMR', 'YSF'],
          ports: { 'DMR Local': 62036 },
          siteNote: `Adjacent-channel RF test (+12.5 kHz from ${baseFreq.toFixed(4)} MHz)`,
        },
        `RF +12.5 kHz Proximity test (${nearby.toFixed(4)} MHz)`,
      );
      return;
    }

    void submitSimulatedPeer(
      {
        callsign: `${local.callsign}-2`,
        nodeId: local.nodeId,
        hostname: 'duplicate-id-node',
        ipAddress: `${subnet}.90`,
        software: local.software,
        rxFreqMhz: 432.2,
        txFreqMhz: 432.2,
        toneOrCc: 'CC2',
        activeModes: local.activeModes,
        ports: { 'DMR Local': 62039 },
        siteNote: `Duplicate Node/DMR ID (${local.nodeId}) without distinct SSID`,
      },
      `Duplicate Node ID (${local.nodeId}) test`,
    );
  };

  // Collect conflicting node IDs and port numbers for subtle inline highlighting
  const conflictIndex = useMemo(() => {
    const nodeSeverity = new Map<string, 'critical' | 'warning'>();
    const portConflicts = new Set<number>();
    if (!snapshot) return { nodeSeverity, portConflicts };
    for (const c of snapshot.conflicts) {
      if (c.metadata?.port) portConflicts.add(c.metadata.port);
      for (const n of c.nodes) {
        const prev = nodeSeverity.get(n.instanceId);
        if (c.severity === 'critical' || !prev) {
          nodeSeverity.set(n.instanceId, c.severity);
        }
      }
    }
    return { nodeSeverity, portConflicts };
  }, [snapshot]);

  const filteredPeers = useMemo(() => {
    if (!snapshot) return [];
    const q = query.trim().toLowerCase();
    return snapshot.peers.filter((peer) => {
      if (
        softwareFilter !== 'ALL' &&
        !peer.software.some((s) => s.toLowerCase().includes(softwareFilter.toLowerCase()))
      ) {
        return false;
      }
      if (!q) return true;
      const portsText = Object.entries(peer.ports)
        .map(([k, v]) => `${k} ${v}`)
        .join(' ')
        .toLowerCase();
      return (
        peer.callsign.toLowerCase().includes(q) ||
        peer.nodeId.toLowerCase().includes(q) ||
        peer.hostname.toLowerCase().includes(q) ||
        peer.ipAddress.toLowerCase().includes(q) ||
        peer.activeModes.some((m) => m.toLowerCase().includes(q)) ||
        peer.software.some((s) => s.toLowerCase().includes(q)) ||
        portsText.includes(q)
      );
    });
  }, [snapshot, query, softwareFilter]);

  const criticalCount = snapshot?.conflicts.filter((c) => c.severity === 'critical').length ?? 0;
  const warningCount = snapshot?.conflicts.filter((c) => c.severity === 'warning').length ?? 0;
  const simulatedCount = snapshot?.peers.filter((p) => p.simulated).length ?? 0;

  const togglePeerPorts = (instanceId: string) => {
    setExpandedPeers((prev) => ({ ...prev, [instanceId]: !prev[instanceId] }));
  };

  if (!snapshot) {
    return (
      <div className={standalone ? 'min-h-screen bg-[#090D14] text-[#E6EDF5] p-6 lg:p-8' : 'space-y-6'}>
        <div className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-6 space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1.5">
              <div className="h-5 w-56 rounded bg-[#1B2536]" />
              <div className="h-3.5 w-80 rounded bg-[#161F2E]" />
            </div>
            <span className="text-xs font-mono text-slate-400">
              {loadError || 'Connecting to /api/fleet/stream...'}
            </span>
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 pt-2">
            <div className="h-16 rounded bg-[#151D2B]" />
            <div className="h-16 rounded bg-[#151D2B]" />
            <div className="h-16 rounded bg-[#151D2B]" />
            <div className="h-16 rounded bg-[#151D2B]" />
          </div>
        </div>
      </div>
    );
  }

  const localRf = formatFreqPair(snapshot.localNode.rf);
  const localPortEntries = Object.entries(snapshot.localNode.ports);

  return (
    <div className={standalone ? 'min-h-screen bg-[#090D14] text-[#E6EDF5] px-5 lg:px-8 py-6' : 'space-y-6'}>
      <div className={standalone ? 'max-w-[1440px] mx-auto space-y-6' : 'space-y-6'}>
        {standalone && (
          <header className="pb-4 border-b border-[#1F2A3C] flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-lg font-semibold text-slate-100">
                Ham Radio Local Fleet Status
              </h1>
              <p className="text-xs text-slate-400 mt-0.5 font-mono">
                UDP Multicast {snapshot.multicastGroup}:{snapshot.multicastPort} · {snapshot.transportMode}
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs font-mono text-slate-400">
              <span
                className={`h-2 w-2 rounded-full ${
                  streamState === 'connected' ? 'bg-emerald-500' : 'bg-amber-400'
                }`}
                aria-hidden="true"
              />
              <span>{streamState === 'connected' ? 'SSE Live' : 'Reconnecting'}</span>
            </div>
          </header>
        )}

        {/* 1. COLLISION ALERT BANNER */}
        {snapshot.conflicts.length > 0 ? (
          <section
            aria-label="RF and Network Collision Alerts"
            className={`rounded-lg border overflow-hidden ${
              criticalCount > 0
                ? 'border-rose-500/50 bg-rose-950/25'
                : 'border-amber-500/45 bg-amber-950/20'
            }`}
          >
            <div
              className={`px-5 py-3 border-b flex flex-wrap items-center justify-between gap-3 ${
                criticalCount > 0 ? 'border-rose-500/30 bg-rose-950/35' : 'border-amber-500/30 bg-amber-950/30'
              }`}
            >
              <div className="flex items-center gap-2.5">
                {criticalCount > 0 ? (
                  <ShieldAlert className="h-4 w-4 text-rose-400 shrink-0" />
                ) : (
                  <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
                )}
                <h2
                  className={`text-sm font-semibold ${
                    criticalCount > 0 ? 'text-rose-200' : 'text-amber-200'
                  }`}
                >
                  {snapshot.conflicts.length}{' '}
                  {snapshot.conflicts.length === 1 ? 'Fleet Collision Detected' : 'Fleet Collisions Detected'}
                </h2>
                <span className="text-xs font-mono text-slate-300 tabular-nums">
                  {criticalCount > 0 ? `${criticalCount} Critical` : ''}
                  {criticalCount > 0 && warningCount > 0 ? ' · ' : ''}
                  {warningCount > 0 ? `${warningCount} Warning${warningCount === 1 ? '' : 's'}` : ''}
                </span>
              </div>
              <button
                type="button"
                onClick={() => openDrawer('override')}
                className="text-xs font-medium text-slate-200 hover:text-white underline underline-offset-2 whitespace-nowrap shrink-0"
              >
                Adjust Local Config
              </button>
            </div>

            <div className="divide-y divide-[#1F2A3C]/70">
              {snapshot.conflicts.map((alert: ConflictAlert) => {
                const isCrit = alert.severity === 'critical';
                return (
                  <div key={alert.id} className="px-5 py-3 flex flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span
                        className={`font-mono font-semibold uppercase tracking-wide ${
                          isCrit ? 'text-rose-300' : 'text-amber-300'
                        }`}
                      >
                        {isCrit ? 'Critical' : 'Warning'}
                      </span>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span className="font-semibold text-slate-100">{alert.title}</span>
                    </div>
                    <p className="text-xs text-slate-200 leading-relaxed">{alert.message}</p>
                    <p className="text-xs text-slate-400 leading-relaxed">
                      <span className="text-slate-300 font-medium">Fix:</span> {alert.fixHint}
                    </p>
                  </div>
                );
              })}
            </div>
          </section>
        ) : (
          <section className="rounded-lg border border-emerald-500/30 bg-emerald-950/15 px-5 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-xs text-emerald-300">
              <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
              <span className="font-medium">No RF, port, or node ID collisions detected</span>
              <span className="text-slate-500" aria-hidden="true">
                ·
              </span>
              <span className="text-slate-400 font-mono tabular-nums">
                {snapshot.allNodes.length} active {snapshot.allNodes.length === 1 ? 'node' : 'nodes'} monitored
              </span>
            </div>
            <button
              type="button"
              onClick={() => openDrawer('simulate')}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-cyan-400 hover:text-cyan-300 whitespace-nowrap shrink-0"
            >
              <FlaskConical className="h-3.5 w-3.5" />
              <span>Test Collision Simulator</span>
            </button>
          </section>
        )}

        {/* 2. "THIS LOCAL NODE" HERO CARD */}
        <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
          <div className="px-6 py-4 border-b border-[#1F2A3C] flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <Radio className="h-4 w-4 text-cyan-400 shrink-0" />
                <span className="text-xs font-medium text-cyan-400">This Local Node</span>
                <span className="text-slate-600" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono text-xs text-slate-400 tabular-nums">
                  {snapshot.multicastGroup}:{snapshot.multicastPort} ({snapshot.transportMode})
                </span>
                <span className="text-slate-600" aria-hidden="true">
                  ·
                </span>
                <span className="inline-flex items-center gap-1.5 text-xs font-mono text-slate-400">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      streamState === 'connected' ? 'bg-emerald-500' : 'bg-amber-400'
                    }`}
                    aria-hidden="true"
                  />
                  <span>{streamState === 'connected' ? 'Live SSE' : 'Reconnecting'}</span>
                </span>
              </div>

              <div className="flex flex-wrap items-baseline gap-3">
                <h2 className="text-2xl font-mono font-semibold text-slate-100 tracking-tight tabular-nums">
                  {snapshot.localNode.callsign}
                </h2>
                <span className="font-mono text-sm text-cyan-300 tabular-nums">
                  Node {snapshot.localNode.nodeId}
                </span>
                <span className="text-xs font-mono text-slate-400 tabular-nums">
                  {snapshot.localNode.hostname} · {snapshot.localNode.ipAddress}
                </span>
              </div>

              {snapshot.localNode.siteNote && (
                <p className="text-xs text-slate-400">{snapshot.localNode.siteNote}</p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={broadcasting}
                onClick={() => void handleBroadcastNow()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#0D131D] text-slate-200 hover:bg-[#161E2C] hover:border-cyan-500/40 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
              >
                <RefreshCw className={`h-3.5 w-3.5 text-cyan-400 ${broadcasting ? 'animate-spin' : ''}`} />
                <span>Broadcast Now</span>
              </button>
              <button
                type="button"
                onClick={() => openDrawer('override')}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#0D131D] text-slate-200 hover:bg-[#161E2C] hover:border-cyan-500/40 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-cyan-400" />
                <span>Edit Override</span>
              </button>
              <button
                type="button"
                onClick={() => openDrawer('simulate')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
              >
                <FlaskConical className="h-3.5 w-3.5" />
                <span>Simulate Peer</span>
              </button>
            </div>
          </div>

          {/* 4-column unboxed KPI strip separated by hairlines */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[#1F2A3C]">
            <div className="px-6 py-4 space-y-1">
              <div className="text-xs text-slate-400">RF Frequency &amp; Tone / CC</div>
              <div className="font-mono text-sm font-semibold text-slate-100 tabular-nums">
                {localRf.primary}
              </div>
              <div className="text-xs font-mono text-slate-400 tabular-nums">{localRf.secondary}</div>
            </div>

            <div className="px-6 py-4 space-y-2">
              <div className="text-xs text-slate-400">Active Modes</div>
              <div className="flex flex-wrap items-center gap-1.5">
                {snapshot.localNode.activeModes.map((mode) => (
                  <span
                    key={mode}
                    className={`px-2 py-0.5 text-[11px] font-mono font-medium rounded border ${getModeTagClass(mode)}`}
                  >
                    {mode}
                  </span>
                ))}
              </div>
            </div>

            <div className="px-6 py-4 space-y-1.5">
              <div className="text-xs text-slate-400">Software Stack &amp; Uptime</div>
              <div className="flex flex-wrap items-center gap-1.5">
                {snapshot.localNode.software.map((sw) => (
                  <span
                    key={sw}
                    className={`px-2 py-0.5 text-[11px] font-mono font-medium rounded border ${getSoftwareTagClass(sw)}`}
                  >
                    {sw}
                  </span>
                ))}
              </div>
              <div className="text-xs font-mono text-slate-400 tabular-nums">
                Uptime {formatUptime(snapshot.localNode.uptimeSec)}
              </div>
            </div>

            <div className="px-6 py-4 space-y-1.5">
              <div className="text-xs text-slate-400">
                Bound Ports ({localPortEntries.length})
              </div>
              {localPortEntries.length > 0 ? (
                <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-xs tabular-nums">
                  {localPortEntries.map(([label, port]) => (
                    <span
                      key={`${label}-${port}`}
                      className={
                        conflictIndex.portConflicts.has(port) ? 'text-amber-300 font-semibold' : 'text-slate-300'
                      }
                    >
                      <span className="text-slate-500">{label}:</span> {port}
                    </span>
                  ))}
                </div>
              ) : (
                <div className="text-xs text-slate-500">No network ports detected</div>
              )}
            </div>
          </div>

          <div className="px-6 py-2.5 bg-[#0D131D] border-t border-[#1F2A3C] flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
            <span className="font-mono truncate">
              Scraped:{' '}
              {snapshot.scrapedSources.length > 0
                ? snapshot.scrapedSources.join(' · ')
                : 'No local radio ini files found (using node-beacon.json / defaults)'}
            </span>
            <span className="font-mono truncate">Overrides: {snapshot.configPath}</span>
          </div>
        </section>

        {/* 3. DISCOVERED NETWORK PEERS TABLE */}
        <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-[#1F2A3C] flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Discovered Network Peers ({snapshot.peers.length})
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Live LAN radio nodes heard via UDP multicast (stale at 30s, expired at 60s).
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative">
                <Search className="h-3.5 w-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter callsign, host, IP, port..."
                  aria-label="Filter discovered network peers"
                  className="h-8 w-56 pl-8 pr-3 text-xs bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div
                role="group"
                aria-label="Filter by software stack"
                className="inline-flex items-center gap-0.5 p-0.5 bg-[#0B1018] border border-[#1F2A3C] rounded-md"
              >
                {(['ALL', 'MultiStar-Console', 'ASL3', 'MMDVMHost', 'DVSwitch'] as const).map((sw) => (
                  <button
                    key={sw}
                    type="button"
                    onClick={() => setSoftwareFilter(sw)}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                      softwareFilter === sw
                        ? 'bg-[#1D283A] text-cyan-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {sw === 'ALL' ? 'All' : sw}
                  </button>
                ))}
              </div>

              {simulatedCount > 0 && (
                <button
                  type="button"
                  onClick={() => void handleRemoveSimulated()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0D131D] text-slate-300 hover:text-rose-300 hover:border-rose-500/40 transition-colors whitespace-nowrap shrink-0"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>Clear Simulated ({simulatedCount})</span>
                </button>
              )}
            </div>
          </div>

          {filteredPeers.length === 0 ? (
            <div className="px-6 py-12 text-center space-y-3">
              <Server className="h-8 w-8 text-slate-600 mx-auto" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-slate-200">
                  {snapshot.peers.length === 0
                    ? 'Listening for peer beacons on UDP 239.255.42.99:49888'
                    : 'No peers match your current filter'}
                </p>
                <p className="text-xs text-slate-400 max-w-md mx-auto">
                  {snapshot.peers.length === 0
                    ? 'Run MultiStar-Console on another ASL3, MMDVMHost, or DVSwitch host on this LAN, or inject a simulated peer to test collision alerts.'
                    : 'Clear the search box or switch the software filter back to All.'}
                </p>
              </div>
              {snapshot.peers.length === 0 && (
                <button
                  type="button"
                  onClick={() => openDrawer('simulate')}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 transition-colors whitespace-nowrap"
                >
                  <FlaskConical className="h-3.5 w-3.5" />
                  <span>Simulate Peer</span>
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#1F2A3C] bg-[#0D131D] text-[11px] font-medium text-slate-400">
                    <th className="py-2.5 px-5 whitespace-nowrap">Heartbeat</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Node &amp; Console</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Software Stack</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">RF Frequency &amp; Tone / CC</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Active Modes</th>
                    <th className="py-2.5 px-5 text-right whitespace-nowrap">Ports</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1A2434] text-xs">
                  {filteredPeers.map((peer) => {
                    const ageSec = Math.max(0, Math.round((nowMs - peer.lastSeen) / 1000));
                    const isStale = peer.status === 'stale' || ageSec >= 30;
                    const isDelayed = !isStale && (peer.status === 'delayed' || ageSec >= 20);
                    const dotClass = isStale
                      ? 'bg-rose-500'
                      : isDelayed
                        ? 'bg-amber-400'
                        : 'bg-emerald-500';
                    const statusLabel = isStale ? 'Stale' : isDelayed ? 'Delayed' : 'Active';
                    const statusTextClass = isStale
                      ? 'text-rose-300'
                      : isDelayed
                        ? 'text-amber-300'
                        : 'text-emerald-300';
                    const rf = formatFreqPair(peer.rf);
                    const portList = Object.entries(peer.ports || {});
                    const isExpanded = Boolean(expandedPeers[peer.instanceId]);
                    const safeUrl = safeExternalUrl(peer.webUiUrl);
                    const sev = conflictIndex.nodeSeverity.get(peer.instanceId);

                    return (
                      <Fragment key={peer.instanceId}>
                        <tr className="hover:bg-[#141C2A]/70 transition-colors">
                          <td className="py-3 px-5 whitespace-nowrap align-top">
                            <div className="flex items-center gap-2">
                              <span
                                className={`h-2 w-2 rounded-full shrink-0 ${dotClass}`}
                                aria-hidden="true"
                              />
                              <span className={`font-medium ${statusTextClass}`}>{statusLabel}</span>
                            </div>
                            <div className="text-[11px] font-mono text-slate-500 mt-0.5 tabular-nums">
                              {formatAge(peer.lastSeen, nowMs)}
                            </div>
                          </td>

                          <td className="py-3 px-4 align-top">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-mono font-semibold text-slate-100">
                                {peer.callsign}
                              </span>
                              <span className="font-mono text-[11px] text-cyan-300 tabular-nums">
                                #{peer.nodeId}
                              </span>
                              {sev && (
                                <span
                                  className={`text-[11px] font-mono font-medium ${
                                    sev === 'critical' ? 'text-rose-400' : 'text-amber-400'
                                  }`}
                                >
                                  {sev === 'critical' ? '· Collision' : '· Warning'}
                                </span>
                              )}
                              {peer.simulated && (
                                <span className="text-[11px] text-slate-500">· Simulated</span>
                              )}
                            </div>

                            <div className="flex items-center gap-2 mt-0.5 font-mono text-[11px] text-slate-400">
                              {safeUrl ? (
                                <a
                                  href={safeUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-cyan-400 hover:text-cyan-300 hover:underline underline-offset-2"
                                >
                                  <span>{peer.hostname}</span>
                                  <ExternalLink className="h-3 w-3 shrink-0" />
                                </a>
                              ) : (
                                <span>{peer.hostname}</span>
                              )}
                              <span className="text-slate-600" aria-hidden="true">
                                ·
                              </span>
                              <span className="tabular-nums">{peer.ipAddress}</span>
                            </div>

                            {peer.siteNote && (
                              <div className="text-[11px] text-slate-500 mt-0.5 truncate max-w-[300px]">
                                {peer.siteNote}
                              </div>
                            )}
                          </td>

                          <td className="py-3 px-4 align-top">
                            <div className="flex flex-wrap gap-1">
                              {peer.software.map((sw) => (
                                <span
                                  key={sw}
                                  className={`px-2 py-0.5 text-[11px] font-mono font-medium rounded border ${getSoftwareTagClass(sw)}`}
                                >
                                  {sw}
                                </span>
                              ))}
                            </div>
                          </td>

                          <td className="py-3 px-4 align-top whitespace-nowrap">
                            <div className="font-mono font-medium text-slate-100 tabular-nums">
                              {rf.primary}
                            </div>
                            <div className="text-[11px] font-mono text-slate-400 mt-0.5 tabular-nums">
                              {rf.secondary}
                            </div>
                          </td>

                          <td className="py-3 px-4 align-top">
                            <div className="flex flex-wrap gap-1">
                              {peer.activeModes.map((m) => (
                                <span
                                  key={m}
                                  className={`px-1.5 py-0.5 text-[11px] font-mono rounded border ${getModeTagClass(m)}`}
                                >
                                  {m}
                                </span>
                              ))}
                            </div>
                          </td>

                          <td className="py-3 px-5 align-top text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => togglePeerPorts(peer.instanceId)}
                                aria-expanded={isExpanded}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-mono font-medium rounded border border-[#243247] bg-[#0D131D] text-slate-300 hover:text-cyan-300 hover:border-cyan-500/40 transition-colors whitespace-nowrap"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="h-3 w-3" />
                                ) : (
                                  <ChevronRight className="h-3 w-3" />
                                )}
                                <span>Ports ({portList.length})</span>
                              </button>
                              {peer.simulated && (
                                <button
                                  type="button"
                                  onClick={() => void handleRemoveSimulated(peer.instanceId)}
                                  title="Remove simulated peer"
                                  aria-label={`Remove simulated peer ${peer.callsign}`}
                                  className="p-1.5 rounded border border-[#243247] bg-[#0D131D] text-slate-400 hover:text-rose-400 hover:border-rose-500/40 transition-colors"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr className="bg-[#0B1018]">
                            <td colSpan={6} className="px-5 py-3">
                              <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                                <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 font-mono tabular-nums">
                                  {portList.length > 0 ? (
                                    portList.map(([pLabel, pNum]) => (
                                      <span
                                        key={`${pLabel}-${pNum}`}
                                        className={
                                          conflictIndex.portConflicts.has(pNum)
                                            ? 'text-amber-300 font-semibold'
                                            : 'text-slate-300'
                                        }
                                      >
                                        <span className="text-slate-500">{pLabel}:</span> {pNum}
                                      </span>
                                    ))
                                  ) : (
                                    <span className="text-slate-500 font-sans">
                                      No bound ports advertised by this peer.
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-4 text-[11px] font-mono text-slate-500 tabular-nums">
                                  <span>Uptime {formatUptime(peer.uptimeSec)}</span>
                                  <span>ID {peer.instanceId.slice(0, 14)}</span>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* 4. MANUAL OVERRIDE & PEER SIMULATOR SLIDE-OVER DRAWER */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div
            className="fixed inset-0 bg-black/65"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <aside
            aria-label="Beacon Override and Peer Simulator"
            className="relative z-10 w-full max-w-lg h-full bg-[#0D121B] border-l border-[#1F2A3C] flex flex-col overflow-hidden"
          >
            <div className="px-6 py-4 border-b border-[#1F2A3C] flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  Beacon Overrides &amp; Peer Simulator
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Save custom node metadata to <span className="font-mono text-slate-300">node-beacon.json</span> or simulate peers.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close drawer"
                className="p-1.5 text-slate-400 hover:text-slate-100 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="px-6 py-3 border-b border-[#1F2A3C]">
              <div className="grid grid-cols-2 gap-1 p-1 bg-[#090D14] border border-[#1F2A3C] rounded-md">
                <button
                  type="button"
                  onClick={() => setDrawerTab('override')}
                  className={`py-1.5 text-xs font-medium rounded transition-colors ${
                    drawerTab === 'override'
                      ? 'bg-[#1D283A] text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Local Node Override
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerTab('simulate')}
                  className={`py-1.5 text-xs font-medium rounded transition-colors ${
                    drawerTab === 'simulate'
                      ? 'bg-[#1D283A] text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Simulate LAN Peer
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-5">
              {drawerTab === 'override' ? (
                <form onSubmit={(e) => void handleSaveOverride(e)} className="space-y-4">
                  <div className="grid grid-cols-2 gap-3">
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-slate-300">Callsign</span>
                      <input
                        type="text"
                        value={ovCallsign}
                        onChange={(e) => setOvCallsign(e.target.value)}
                        placeholder="KE6UPI"
                        className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-slate-300">Node / DMR ID</span>
                      <input
                        type="text"
                        value={ovNodeId}
                        onChange={(e) => setOvNodeId(e.target.value)}
                        placeholder="3107094 or 20801"
                        className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-slate-300">RX Frequency (MHz)</span>
                      <input
                        type="text"
                        value={ovRxMhz}
                        onChange={(e) => setOvRxMhz(e.target.value)}
                        placeholder="446.1000"
                        className="w-full h-9 px-3 font-mono text-xs tabular-nums bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-slate-300">TX Frequency (MHz)</span>
                      <input
                        type="text"
                        value={ovTxMhz}
                        onChange={(e) => setOvTxMhz(e.target.value)}
                        placeholder="446.1000"
                        className="w-full h-9 px-3 font-mono text-xs tabular-nums bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-slate-300">PL Tone / Color Code</span>
                      <input
                        type="text"
                        value={ovToneOrCc}
                        onChange={(e) => setOvToneOrCc(e.target.value)}
                        placeholder="CC1 or PL 100.0"
                        className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-slate-300">Active Modes</span>
                      <input
                        type="text"
                        value={ovModes}
                        onChange={(e) => setOvModes(e.target.value)}
                        placeholder="DMR, YSF, ASL3, FM"
                        className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </label>
                  </div>

                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-300">Web Console URL</span>
                    <input
                      type="url"
                      value={ovWebUiUrl}
                      onChange={(e) => setOvWebUiUrl(e.target.value)}
                      placeholder="https://192.168.1.40"
                      className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-300">Antenna / Site Note</span>
                    <input
                      type="text"
                      value={ovSiteNote}
                      onChange={(e) => setOvSiteNote(e.target.value)}
                      placeholder="Shack Pi 4 · Diamond X50 · Attic mount"
                      className="w-full h-9 px-3 text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-300">Extra Bound Ports (label:port)</span>
                    <input
                      type="text"
                      value={ovExtraPorts}
                      onChange={(e) => setOvExtraPorts(e.target.value)}
                      placeholder="IAX2:4569, USRP TX:34001"
                      className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </label>

                  <div className="pt-2 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setDrawerOpen(false)}
                      className="px-3.5 py-2 text-xs font-medium rounded-md border border-[#243247] text-slate-300 hover:text-slate-100"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={savingOverride}
                      className="px-4 py-2 text-xs font-medium rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 disabled:opacity-40 transition-colors"
                    >
                      {savingOverride ? 'Saving…' : 'Save node-beacon.json'}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="space-y-5">
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-slate-200">
                      Quick Collision Test Scenarios
                    </div>
                    <p className="text-xs text-slate-400">
                      Inject a temporary peer to verify real-time critical &amp; warning alerts immediately.
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={simulating}
                        onClick={() => triggerConflictPreset('host-port')}
                        className="text-left px-3 py-2.5 rounded-md border border-rose-500/35 bg-rose-950/20 hover:bg-rose-950/35 transition-colors"
                      >
                        <div className="text-xs font-semibold text-rose-300">Host Port Collision</div>
                        <div className="text-[11px] text-slate-400 mt-0.5">Same IP + same port (Critical)</div>
                      </button>
                      <button
                        type="button"
                        disabled={simulating}
                        onClick={() => triggerConflictPreset('rf-exact')}
                        className="text-left px-3 py-2.5 rounded-md border border-rose-500/35 bg-rose-950/20 hover:bg-rose-950/35 transition-colors"
                      >
                        <div className="text-xs font-semibold text-rose-300">Co-Channel RF Clash</div>
                        <div className="text-[11px] text-slate-400 mt-0.5">Exact freq + CC match (Critical)</div>
                      </button>
                      <button
                        type="button"
                        disabled={simulating}
                        onClick={() => triggerConflictPreset('rf-prox')}
                        className="text-left px-3 py-2.5 rounded-md border border-amber-500/35 bg-amber-950/20 hover:bg-amber-950/35 transition-colors"
                      >
                        <div className="text-xs font-semibold text-amber-300">RF +12.5 kHz Proximity</div>
                        <div className="text-[11px] text-slate-400 mt-0.5">Within ±25 kHz guard (Warning)</div>
                      </button>
                      <button
                        type="button"
                        disabled={simulating}
                        onClick={() => triggerConflictPreset('dup-id')}
                        className="text-left px-3 py-2.5 rounded-md border border-amber-500/35 bg-amber-950/20 hover:bg-amber-950/35 transition-colors"
                      >
                        <div className="text-xs font-semibold text-amber-300">Duplicate Node / DMR ID</div>
                        <div className="text-[11px] text-slate-400 mt-0.5">Same ID without SSID (Warning)</div>
                      </button>
                    </div>
                  </div>

                  <form
                    onSubmit={(e) => void handleSimulateSubmit(e)}
                    className="pt-4 border-t border-[#1F2A3C] space-y-3"
                  >
                    <div className="text-xs font-semibold text-slate-200">Custom Simulated Peer</div>
                    <div className="grid grid-cols-2 gap-3">
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-400">Callsign</span>
                        <input
                          type="text"
                          required
                          value={simCallsign}
                          onChange={(e) => setSimCallsign(e.target.value)}
                          className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-400">Node / DMR ID</span>
                        <input
                          type="text"
                          required
                          value={simNodeId}
                          onChange={(e) => setSimNodeId(e.target.value)}
                          className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </label>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-400">IPv4 Address</span>
                        <input
                          type="text"
                          required
                          value={simIp}
                          onChange={(e) => setSimIp(e.target.value)}
                          className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-400">Hostname</span>
                        <input
                          type="text"
                          value={simHostname}
                          onChange={(e) => setSimHostname(e.target.value)}
                          className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </label>
                    </div>

                    <div className="grid grid-cols-3 gap-2">
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-400">RX MHz</span>
                        <input
                          type="text"
                          value={simRxMhz}
                          onChange={(e) => setSimRxMhz(e.target.value)}
                          className="w-full h-9 px-2.5 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-400">TX MHz</span>
                        <input
                          type="text"
                          value={simTxMhz}
                          onChange={(e) => setSimTxMhz(e.target.value)}
                          className="w-full h-9 px-2.5 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-400">Tone / CC</span>
                        <input
                          type="text"
                          value={simTone}
                          onChange={(e) => setSimTone(e.target.value)}
                          className="w-full h-9 px-2.5 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </label>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-400">Software Stack</span>
                        <input
                          type="text"
                          value={simSoftware}
                          onChange={(e) => setSimSoftware(e.target.value)}
                          className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-400">Modes</span>
                        <input
                          type="text"
                          value={simModes}
                          onChange={(e) => setSimModes(e.target.value)}
                          className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </label>
                    </div>

                    <label className="block space-y-1">
                      <span className="text-xs text-slate-400">Ports (label:port, comma separated)</span>
                      <input
                        type="text"
                        value={simPorts}
                        onChange={(e) => setSimPorts(e.target.value)}
                        className="w-full h-9 px-3 font-mono text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="text-xs text-slate-400">Site Note</span>
                      <input
                        type="text"
                        value={simNote}
                        onChange={(e) => setSimNote(e.target.value)}
                        className="w-full h-9 px-3 text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </label>

                    <div className="pt-2 flex items-center justify-end gap-2">
                      <button
                        type="submit"
                        disabled={simulating}
                        className="px-4 py-2 text-xs font-medium rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 disabled:opacity-40 transition-colors"
                      >
                        {simulating ? 'Injecting…' : 'Inject Simulated Peer'}
                      </button>
                    </div>
                  </form>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
