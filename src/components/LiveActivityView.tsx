import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { Database, Link2, RotateCw, Search, Unlink } from 'lucide-react';
import type {
  ConnectionsResponse,
  DigitalModeId,
  HeardEntry,
  HostFilesUpdateResponse,
  MmdvmConfig,
  ModeGroup,
  ServiceStatus,
} from '../types';
import { apiFetch } from '../lib/authFetch';

interface LiveActivityViewProps {
  entries: HeardEntry[];
  activeTransmission: HeardEntry | null;
  status: ServiceStatus | null;
  config: MmdvmConfig | null;
  connections: ConnectionsResponse | null;
  loadingConnections: boolean;
  dgidEnabled: boolean;
  dgidBusy: boolean;
  onToggleDgid: (enabled: boolean) => Promise<void>;
  onOpenDgid: () => void;
  onConnectMode: (mode: DigitalModeId, target: string, slot?: 1 | 2) => Promise<void>;
  onDisconnectMode: (mode: DigitalModeId, slot?: 1 | 2) => Promise<void>;
  onOpenConfig: () => void;
  streamState: 'connecting' | 'connected' | 'reconnecting';
  loading: boolean;
  error: string | null;
}

interface ModeLinkSpec {
  id: DigitalModeId;
  label: string;
  modeGroup: ModeGroup;
  placeholder: string;
  targetPrefix: string;
  presets: Array<{ value: string; label: string }>;
  inputMode?: 'numeric' | 'text';
}

const DIGITAL_MODE_SPECS: ModeLinkSpec[] = [
  {
    id: 'dmr',
    label: 'DMR',
    modeGroup: 'DMR',
    placeholder: 'Talkgroup (e.g. 3100)',
    targetPrefix: 'TG ',
    inputMode: 'numeric',
    presets: [
      { value: '91', label: '91 WW' },
      { value: '93', label: '93 NA' },
      { value: '3100', label: '3100 USA' },
      { value: '9990', label: '9990 Parrot' },
    ],
  },
  {
    id: 'ysf',
    label: 'YSF',
    modeGroup: 'YSF',
    placeholder: 'Room name or 5-digit ID (e.g. US-AmericaLink or 95100)',
    targetPrefix: '',
    inputMode: 'text',
    presets: [
      { value: 'US-AmericaLink', label: 'AmericaLink' },
      { value: 'US-CQ-US', label: 'CQ-US' },
      { value: 'Parrot', label: 'Parrot' },
    ],
  },
  {
    id: 'dstar',
    label: 'D-Star',
    modeGroup: 'D-Star',
    placeholder: 'Reflector (e.g. REF030C)',
    targetPrefix: '',
    inputMode: 'text',
    presets: [
      { value: 'REF001C', label: 'REF001C' },
      { value: 'REF030C', label: 'REF030C' },
      { value: 'XRF001C', label: 'XRF001C' },
    ],
  },
  {
    id: 'p25',
    label: 'P25',
    modeGroup: 'P25',
    placeholder: 'Talkgroup (e.g. 10200)',
    targetPrefix: 'TG ',
    inputMode: 'numeric',
    presets: [
      { value: '10200', label: '10200 WW' },
      { value: '10310', label: '10310 USA' },
      { value: '10100', label: '10100 Parrot' },
    ],
  },
  {
    id: 'nxdn',
    label: 'NXDN',
    modeGroup: 'NXDN',
    placeholder: 'Talkgroup (e.g. 65000)',
    targetPrefix: 'TG ',
    inputMode: 'numeric',
    presets: [
      { value: '65000', label: '65000 WW' },
      { value: '3100', label: '3100 USA' },
      { value: '10', label: '10 Parrot' },
    ],
  },
];

const MODE_FILTERS: Array<{ id: 'ALL' | ModeGroup; label: string }> = [
  { id: 'ALL', label: 'All Modes' },
  { id: 'DMR', label: 'DMR' },
  { id: 'YSF', label: 'YSF' },
  { id: 'D-Star', label: 'D-Star' },
  { id: 'P25', label: 'P25' },
  { id: 'NXDN', label: 'NXDN' },
];

function formatTimeOnly(timestamp: string): string {
  const parts = timestamp.split(' ');
  return parts[1] || timestamp;
}

function getBerClass(ber: number | null): string {
  if (ber === null) return 'text-slate-500';
  if (ber < 1.5) return 'text-emerald-400';
  if (ber < 3.5) return 'text-amber-400';
  return 'text-rose-400';
}

function getLossClass(loss: number | null): string {
  if (loss === null) return 'text-slate-500';
  if (loss === 0) return 'text-slate-300';
  if (loss <= 2) return 'text-amber-400';
  return 'text-rose-400';
}

function getModeTextClass(group: ModeGroup): string {
  switch (group) {
    case 'DMR':
      return 'text-cyan-300';
    case 'YSF':
      return 'text-amber-300';
    case 'D-Star':
      return 'text-emerald-300';
    case 'P25':
      return 'text-indigo-300';
    case 'NXDN':
      return 'text-rose-300';
  }
}

export function LiveActivityView({
  entries,
  activeTransmission,
  status,
  config,
  connections,
  loadingConnections,
  dgidEnabled,
  dgidBusy,
  onToggleDgid,
  onOpenDgid,
  onConnectMode,
  onDisconnectMode,
  onOpenConfig,
  streamState,
  loading,
  error,
}: LiveActivityViewProps) {
  const [modeFilter, setModeFilter] = useState<'ALL' | ModeGroup>('ALL');
  const [query, setQuery] = useState('');
  const [draftTargets, setDraftTargets] = useState<Record<DigitalModeId, string>>({
    dmr: '',
    ysf: '',
    dstar: '',
    p25: '',
    nxdn: '',
  });
  const [dmrSlot, setDmrSlot] = useState<1 | 2>(2);
  const [busyMode, setBusyMode] = useState<DigitalModeId | null>(null);
  const [updatingHosts, setUpdatingHosts] = useState(false);
  const [hostUpdateNotice, setHostUpdateNotice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!connections) return;
    setDraftTargets((prev) => ({
      dmr: connections.modes.dmr.target || prev.dmr,
      ysf: connections.modes.ysf.target || prev.ysf,
      dstar: connections.modes.dstar.target || prev.dstar,
      p25: connections.modes.p25.target || prev.p25,
      nxdn: connections.modes.nxdn.target || prev.nxdn,
    }));
    if (connections.modes.dmr.slot) {
      setDmrSlot(connections.modes.dmr.slot);
    }
  }, [connections]);

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((item) => {
      if (modeFilter !== 'ALL' && item.modeGroup !== modeFilter) return false;
      if (!q) return true;
      return (
        item.callsign.toLowerCase().includes(q) ||
        (item.dmrId && item.dmrId.includes(q)) ||
        item.target.toLowerCase().includes(q) ||
        item.mode.toLowerCase().includes(q)
      );
    });
  }, [entries, modeFilter, query]);

  const lastHeardLimit = Math.max(1, Math.min(150, config?.lastHeardLimit ?? 20));

  const visibleEntries = useMemo(
    () => filteredEntries.slice(0, lastHeardLimit),
    [filteredEntries, lastHeardLimit],
  );

  const metrics = useMemo(() => {
    const total = entries.length;
    const berValues = entries.map((e) => e.ber).filter((v): v is number => v !== null);
    const avgBer = berValues.length > 0 ? berValues.reduce((a, b) => a + b, 0) / berValues.length : null;
    const rfCount = entries.filter((e) => e.source === 'RF').length;
    const netCount = total - rfCount;
    return { total, avgBer, rfCount, netCount };
  }, [entries]);

  const networkMonitors = useMemo(() => {
    const dmrEntries = entries.filter((e) => e.modeGroup === 'DMR');
    const ysfEntries = entries.filter((e) => e.modeGroup === 'YSF');
    const running = Boolean(status?.running);

    const dmrModeOn = Boolean(config?.modes.dmr);
    const dmrNetOn = Boolean(config?.modes.dmrNetwork);
    const dmrMonitoring = running && dmrModeOn && dmrNetOn;
    const dmrLink = connections?.modes.dmr;

    const ysfModeOn = Boolean(config?.modes.ysf);
    const ysfNetOn = Boolean(config?.modes.ysfNetwork);
    const ysfGatewayRunning = dgidEnabled ? true : Boolean(connections?.modes.ysf?.serviceRunning ?? running);
    const ysfMonitoring = running && ysfModeOn && ysfNetOn && ysfGatewayRunning;
    const ysfLink = connections?.modes.ysf;

    const activeNetworkNames: string[] = [];
    if (dmrMonitoring) activeNetworkNames.push('DMR');
    if (ysfMonitoring) activeNetworkNames.push('YSF');

    return {
      activeNetworkNames,
      dmr: {
        monitoring: dmrMonitoring,
        modeOn: dmrModeOn,
        netOn: dmrNetOn,
        count: dmrEntries.length,
        lastHeard: dmrEntries[0] || null,
        master: config?.dmrNetwork.remoteAddress || 'BrandMeister',
        linkedTarget: dmrLink?.connected && dmrLink.target ? `TG ${dmrLink.target} · TS${dmrLink.slot || 2}` : null,
      },
      ysf: {
        monitoring: ysfMonitoring,
        modeOn: ysfModeOn,
        netOn: ysfNetOn,
        gatewayRunning: ysfGatewayRunning,
        routerLabel: dgidEnabled ? 'DGIdGateway' : 'YSFGateway (Direct)',
        count: ysfEntries.length,
        lastHeard: ysfEntries[0] || null,
        linkedTarget: ysfLink?.connected && ysfLink.target ? ysfLink.target : null,
      },
    };
  }, [entries, status, config, connections, dgidEnabled]);

  const linkedCount = useMemo(() => {
    if (!connections) return 0;
    return DIGITAL_MODE_SPECS.filter((spec) => connections.modes[spec.id]?.connected).length;
  }, [connections]);

  const isModeEnabledInConfig = (mode: DigitalModeId): boolean => {
    if (!config) return false;
    switch (mode) {
      case 'dmr':
        return config.modes.dmr;
      case 'ysf':
        return config.modes.ysf;
      case 'dstar':
        return config.modes.dstar;
      case 'p25':
        return config.modes.p25;
      case 'nxdn':
        return config.modes.nxdn;
    }
  };

  const isModeNetEnabledInConfig = (mode: DigitalModeId): boolean => {
    if (!config) return false;
    switch (mode) {
      case 'dmr':
        return config.modes.dmrNetwork;
      case 'ysf':
        return config.modes.ysfNetwork;
      case 'dstar':
        return config.modes.dstarNetwork;
      case 'p25':
        return config.modes.p25Network;
      case 'nxdn':
        return config.modes.nxdnNetwork;
    }
  };

  const handleUpdateHostFiles = async () => {
    setUpdatingHosts(true);
    setHostUpdateNotice(null);
    try {
      const res = await apiFetch('/api/hostfiles/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data: HostFilesUpdateResponse & { detail?: string } = await res.json().catch(() => ({
        ok: false,
        results: [],
        status: { configDir: '', files: [], mockMode: false },
      }));
      if (!res.ok) {
        throw new Error(data.detail || `HTTP ${res.status}`);
      }
      const okParts = (data.results || [])
        .filter((r) => r.ok)
        .map((r) => `${r.mode.toUpperCase()} (${r.entries.toLocaleString()})`);
      const errParts = (data.results || [])
        .filter((r) => !r.ok)
        .map((r) => `${r.mode.toUpperCase()}: ${r.error || 'failed'}`);
      setHostUpdateNotice({
        ok: Boolean(data.ok),
        text: data.ok
          ? okParts.length > 0
            ? `Updated ${okParts.join(' · ')}${data.simulated ? ' (Simulated)' : ''}.`
            : 'Updated YSF, P25, and NXDN host files.'
          : errParts.length > 0
            ? `Update incomplete — ${errParts.join('; ')}`
            : 'One or more host files failed to update.',
      });
    } catch (err) {
      setHostUpdateNotice({
        ok: false,
        text: err instanceof Error ? err.message : 'Unable to update reflector host files.',
      });
    } finally {
      setUpdatingHosts(false);
    }
  };

  const handleConnectSubmit = async (e: FormEvent, mode: DigitalModeId) => {
    e.preventDefault();
    const target = draftTargets[mode].trim();
    if (!target) return;
    setBusyMode(mode);
    try {
      await onConnectMode(mode, target, mode === 'dmr' ? dmrSlot : undefined);
    } finally {
      setBusyMode(null);
    }
  };

  const handleDisconnectClick = async (mode: DigitalModeId) => {
    setBusyMode(mode);
    try {
      await onDisconnectMode(mode, mode === 'dmr' ? dmrSlot : undefined);
      setDraftTargets((prev) => ({ ...prev, [mode]: '' }));
    } finally {
      setBusyMode(null);
    }
  };

  const isRunning = Boolean(status?.running);

  return (
    <div className="space-y-6">
      {/* Live Carrier & Telemetry Strip (single flat elevation, hairline borders) */}
      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-[#1F2A3C] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          {activeTransmission ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="inline-flex items-center gap-2 text-xs font-semibold text-amber-400">
                <span className="h-2 w-2 rounded-full bg-amber-400" aria-hidden="true" />
                Active Carrier ({activeTransmission.source})
              </span>
              <span className="font-mono text-base font-semibold text-slate-100 tabular-nums">
                {activeTransmission.callsign}
                {activeTransmission.dmrId && activeTransmission.dmrId !== activeTransmission.callsign
                  ? ` (${activeTransmission.dmrId})`
                  : ''}
              </span>
              <span className="text-slate-500" aria-hidden="true">
                →
              </span>
              <span className="font-mono text-sm text-cyan-300">
                {activeTransmission.target}
              </span>
              <span className="text-xs text-slate-400">
                {activeTransmission.mode}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 text-sm">
              <span
                className={`h-2 w-2 rounded-full shrink-0 ${
                  isRunning ? 'bg-emerald-500' : 'bg-rose-500'
                }`}
                aria-hidden="true"
              />
              <span className="font-medium text-slate-200">
                {isRunning ? 'Standby — Monitoring RF & Network' : 'MMDVMHost Stopped'}
              </span>
              <span className="text-slate-600 hidden sm:inline" aria-hidden="true">
                ·
              </span>
              <span className="text-xs text-slate-400 hidden sm:inline">
                {isRunning
                  ? networkMonitors.activeNetworkNames.length > 0
                    ? `Monitoring ${networkMonitors.activeNetworkNames.join(' & ')} ${
                        networkMonitors.activeNetworkNames.length > 1 ? 'networks' : 'network'
                      }`
                    : 'Listening on configured digital voice slots'
                  : 'Start MMDVMHost from the sidebar to resume log monitoring'}
              </span>
            </div>
          )}

          <div className="flex items-center gap-2 text-xs text-slate-400 whitespace-nowrap shrink-0">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                streamState === 'connected'
                  ? 'bg-emerald-400'
                  : streamState === 'connecting'
                    ? 'bg-amber-400'
                    : 'bg-rose-400'
              }`}
              aria-hidden="true"
            />
            <span>
              {streamState === 'connected'
                ? 'SSE Stream Live'
                : streamState === 'connecting'
                  ? 'Connecting Stream'
                  : 'Reconnecting Stream'}
            </span>
          </div>
        </div>

        {/* Dual-Network Live Monitoring Strip (DMR + YSF) */}
        <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#1F2A3C] border-b border-[#1F2A3C] bg-[#0D131D]/60">
          {/* DMR Network Monitor */}
          <button
            type="button"
            onClick={() => setModeFilter((prev) => (prev === 'DMR' ? 'ALL' : 'DMR'))}
            className={`px-5 py-3 text-left flex items-center justify-between gap-4 transition-colors ${
              modeFilter === 'DMR' ? 'bg-cyan-500/10' : 'hover:bg-[#141D2C]/70'
            }`}
            title="Click to filter Last Heard log to DMR traffic"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2 w-2 rounded-full shrink-0 ${
                    networkMonitors.dmr.monitoring
                      ? 'bg-emerald-400'
                      : networkMonitors.dmr.modeOn
                        ? 'bg-amber-400'
                        : 'bg-slate-600'
                  }`}
                  aria-hidden="true"
                />
                <span className="font-mono text-xs font-semibold text-cyan-300">DMR Network</span>
                <span className="text-[11px] font-medium text-slate-400">
                  {!isRunning
                    ? 'Stopped'
                    : networkMonitors.dmr.monitoring
                      ? 'Monitoring'
                      : networkMonitors.dmr.modeOn
                        ? 'RF Only'
                        : 'Disabled'}
                </span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-slate-400 truncate">
                {networkMonitors.dmr.linkedTarget
                  ? `${networkMonitors.dmr.linkedTarget} · ${networkMonitors.dmr.master}`
                  : networkMonitors.dmr.master}
              </div>
            </div>
            <div className="text-right shrink-0">
              <div className="font-mono text-xs font-semibold text-slate-200 tabular-nums">
                {networkMonitors.dmr.count} heard
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500 truncate max-w-[140px]">
                {networkMonitors.dmr.lastHeard
                  ? `${networkMonitors.dmr.lastHeard.callsign} → ${networkMonitors.dmr.lastHeard.target}`
                  : 'Standby'}
              </div>
            </div>
          </button>

          {/* YSF Network Monitor */}
          <button
            type="button"
            onClick={() => setModeFilter((prev) => (prev === 'YSF' ? 'ALL' : 'YSF'))}
            className={`px-5 py-3 text-left flex items-center justify-between gap-4 transition-colors ${
              modeFilter === 'YSF' ? 'bg-amber-500/10' : 'hover:bg-[#141D2C]/70'
            }`}
            title="Click to filter Last Heard log to YSF traffic"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2 w-2 rounded-full shrink-0 ${
                    networkMonitors.ysf.monitoring
                      ? 'bg-emerald-400'
                      : networkMonitors.ysf.modeOn
                        ? 'bg-amber-400'
                        : 'bg-slate-600'
                  }`}
                  aria-hidden="true"
                />
                <span className="font-mono text-xs font-semibold text-amber-300">YSF Network</span>
                <span className="text-[11px] font-medium text-slate-400">
                  {!isRunning
                    ? 'Stopped'
                    : networkMonitors.ysf.monitoring
                      ? 'Monitoring'
                      : !networkMonitors.ysf.modeOn
                        ? 'Disabled'
                        : !networkMonitors.ysf.netOn
                          ? 'RF Only'
                          : 'Gateway Off'}
                </span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-slate-400 truncate">
                {networkMonitors.ysf.linkedTarget
                  ? `${networkMonitors.ysf.linkedTarget} · ${networkMonitors.ysf.routerLabel}`
                  : `${networkMonitors.ysf.routerLabel} · DG-ID ${dgidEnabled ? 'ON' : 'OFF'}`}
              </div>
            </div>
            <div className="text-right shrink-0">
              <div className="font-mono text-xs font-semibold text-slate-200 tabular-nums">
                {networkMonitors.ysf.count} heard
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500 truncate max-w-[140px]">
                {networkMonitors.ysf.lastHeard
                  ? `${networkMonitors.ysf.lastHeard.callsign} → ${networkMonitors.ysf.lastHeard.target}`
                  : 'Standby'}
              </div>
            </div>
          </button>
        </div>

        {/* 4-column unboxed KPI strip separated by hairlines */}
        <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#1F2A3C]">
          <div className="px-5 py-3.5">
            <div className="text-xs text-slate-400">Transmissions Logged</div>
            <div className="mt-1 font-mono text-xl font-semibold text-slate-100 tabular-nums">
              {metrics.total}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-slate-400">Mean Bit Error Rate</div>
            <div className={`mt-1 font-mono text-xl font-semibold tabular-nums ${getBerClass(metrics.avgBer)}`}>
              {metrics.avgBer !== null ? `${metrics.avgBer.toFixed(2)}%` : '—'}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-slate-400">RF / Network Split</div>
            <div className="mt-1 font-mono text-xl font-semibold text-slate-100 tabular-nums">
              {metrics.rfCount}
              <span className="text-slate-600 mx-1.5 text-base">/</span>
              {metrics.netCount}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-slate-400">Active Log File</div>
            <div className="mt-1.5 font-mono text-xs text-slate-300 truncate" title={status?.logFile || ''}>
              {status?.logFile ? status.logFile.split('/').pop() : 'MMDVM.log'}
            </div>
          </div>
        </div>
      </section>

      {/* Filter & Search Toolbar */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div className="flex items-center gap-1 p-1 bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-x-auto">
          {MODE_FILTERS.map((item) => {
            const active = modeFilter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setModeFilter(item.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                  active
                    ? 'bg-[#1D283A] text-cyan-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <div className="relative w-full md:w-72">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-500"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter callsign, DMR ID, or TG..."
            aria-label="Filter transmissions"
            className="w-full h-9 pl-9 pr-3 text-sm bg-[#111722] border border-[#1F2A3C] rounded-lg text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500 transition-colors"
          />
        </div>
      </div>

      {/* Error banner */}
      {error && (
        <div
          role="alert"
          className="px-4 py-3 text-sm text-rose-300 bg-rose-950/30 border border-rose-500/30 rounded-lg"
        >
          {error}
        </div>
      )}

      {/* Last Heard Data Grid */}
      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1F2A3C] flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-slate-100">Last Heard Activity</h2>
          <span className="text-xs text-slate-400 font-mono tabular-nums">
            Showing {visibleEntries.length} of {filteredEntries.length} · Limit {lastHeardLimit}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[760px]">
            <thead>
              <tr className="border-b border-[#1F2A3C] bg-[#0D131D] text-xs font-medium text-slate-400">
                <th className="py-2.5 pl-5 pr-3 font-medium">Time (UTC)</th>
                <th className="py-2.5 px-3 font-medium">Mode</th>
                <th className="py-2.5 px-3 font-medium">Callsign / DMR ID</th>
                <th className="py-2.5 px-3 font-medium">Target / Talkgroup</th>
                <th className="py-2.5 px-3 font-medium">Source</th>
                <th className="py-2.5 px-3 font-medium text-right">Duration</th>
                <th className="py-2.5 px-3 font-medium text-right">BER</th>
                <th className="py-2.5 pl-3 pr-5 font-medium text-right">Packet Loss</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1A2434] text-sm">
              {loading ? (
                Array.from({ length: 6 }).map((_, idx) => (
                  <tr key={idx} className="h-10">
                    <td className="py-2.5 pl-5 pr-3">
                      <div className="h-3.5 w-16 rounded bg-[#1B2536]" />
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="h-3.5 w-20 rounded bg-[#1B2536]" />
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="h-3.5 w-28 rounded bg-[#1B2536]" />
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="h-3.5 w-24 rounded bg-[#1B2536]" />
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="h-3.5 w-10 rounded bg-[#1B2536]" />
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <div className="h-3.5 w-12 ml-auto rounded bg-[#1B2536]" />
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <div className="h-3.5 w-10 ml-auto rounded bg-[#1B2536]" />
                    </td>
                    <td className="py-2.5 pl-3 pr-5 text-right">
                      <div className="h-3.5 w-10 ml-auto rounded bg-[#1B2536]" />
                    </td>
                  </tr>
                ))
              ) : visibleEntries.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-14 px-6 text-center">
                    <p className="text-sm font-medium text-slate-300">
                      {entries.length === 0
                        ? 'No transmissions parsed yet from today’s MMDVM log.'
                        : 'No transmissions match your current mode filter or search query.'}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      {entries.length === 0
                        ? 'Incoming RF or network headers will appear here automatically via Server-Sent Events.'
                        : 'Clear the search filter or switch back to All Modes to inspect recent traffic.'}
                    </p>
                  </td>
                </tr>
              ) : (
                visibleEntries.map((row) => (
                  <tr
                    key={row.id}
                    className="h-10 hover:bg-[#161E2C] transition-colors duration-100"
                  >
                    <td
                      className="py-2.5 pl-5 pr-3 font-mono text-xs text-slate-400 tabular-nums whitespace-nowrap"
                      title={row.timestamp}
                    >
                      {formatTimeOnly(row.timestamp)}
                    </td>
                    <td
                      className={`py-2.5 px-3 font-mono text-xs font-medium whitespace-nowrap ${getModeTextClass(
                        row.modeGroup,
                      )}`}
                    >
                      {row.mode}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span className="font-mono font-semibold text-slate-100">
                        {row.callsign}
                      </span>
                      {row.dmrId && row.dmrId !== row.callsign && (
                        <span className="ml-2 font-mono text-xs text-slate-500 tabular-nums">
                          {row.dmrId}
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-xs text-slate-200 whitespace-nowrap">
                      {row.target}
                    </td>
                    <td className="py-2.5 px-3 text-xs whitespace-nowrap">
                      <span className={row.source === 'RF' ? 'text-amber-300 font-medium' : 'text-slate-400'}>
                        {row.source}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-xs text-slate-200 text-right tabular-nums whitespace-nowrap">
                      {row.duration !== null ? `${row.duration.toFixed(1)}s` : '—'}
                    </td>
                    <td
                      className={`py-2.5 px-3 font-mono text-xs font-medium text-right tabular-nums whitespace-nowrap ${getBerClass(
                        row.ber,
                      )}`}
                    >
                      {row.ber !== null ? `${row.ber.toFixed(1)}%` : '—'}
                    </td>
                    <td
                      className={`py-2.5 pl-3 pr-5 font-mono text-xs text-right tabular-nums whitespace-nowrap ${getLossClass(
                        row.packetLoss,
                      )}`}
                    >
                      {row.packetLoss !== null ? `${row.packetLoss.toFixed(1)}%` : '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Talkgroup & Reflector Connections */}
      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1F2A3C] flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-sm font-semibold text-slate-100">Talkgroup &amp; Reflector Connections</h2>
              {/* DG-ID On/Off Switch */}
              <div className="inline-flex items-center gap-2 pl-2.5 border-l border-[#243247]">
                <button
                  type="button"
                  role="switch"
                  aria-checked={dgidEnabled}
                  disabled={dgidBusy}
                  onClick={() => void onToggleDgid(!dgidEnabled)}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 disabled:opacity-50 ${
                    dgidEnabled
                      ? 'bg-cyan-500/80 border-cyan-400/70'
                      : 'bg-[#1A2434] border-[#2C3B54]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      dgidEnabled ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
                <span className="text-xs font-medium text-slate-300 whitespace-nowrap">
                  DG-ID{' '}
                  <span className={`font-mono ${dgidEnabled ? 'text-cyan-300' : 'text-slate-500'}`}>
                    {dgidBusy ? '…' : dgidEnabled ? 'ON' : 'OFF'}
                  </span>
                </span>
                {dgidEnabled && (
                  <button
                    type="button"
                    onClick={onOpenDgid}
                    className="text-[11px] text-cyan-400 hover:text-cyan-300 underline underline-offset-2 whitespace-nowrap"
                  >
                    Configure
                  </button>
                )}
              </div>
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              {dgidEnabled
                ? 'DG-ID routing is active for YSF (DG-ID 00 chains to YSFGateway). Turn DG-ID off for direct YSFGateway reflector linking.'
                : 'Direct gateway mode active — link DMR talkgroups and YSF, D-Star, P25, or NXDN reflectors directly.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 text-xs text-slate-400 font-mono tabular-nums whitespace-nowrap">
            <span>{loadingConnections ? 'Loading…' : `${linkedCount} of 5 linked`}</span>
            <span className="text-slate-600" aria-hidden="true">
              ·
            </span>
            <button
              type="button"
              disabled={updatingHosts}
              onClick={() => void handleUpdateHostFiles()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 font-sans text-xs font-medium rounded-md border border-[#243247] bg-[#0D131D] text-slate-200 hover:bg-[#172030] hover:border-cyan-500/40 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Database className={`h-3 w-3 text-cyan-400 ${updatingHosts ? 'animate-pulse' : ''}`} />
              <span>{updatingHosts ? 'Updating…' : 'Update Host Files'}</span>
            </button>
            <button
              type="button"
              onClick={onOpenConfig}
              className="font-sans text-cyan-400 hover:text-cyan-300 transition-colors rounded"
            >
              Mode Settings
            </button>
          </div>
        </div>

        {hostUpdateNotice && (
          <div
            className={`px-5 py-2 border-b border-[#1F2A3C] text-xs flex items-center justify-between gap-3 ${
              hostUpdateNotice.ok
                ? 'bg-emerald-950/20 text-emerald-300'
                : 'bg-rose-950/25 text-rose-300'
            }`}
          >
            <span>{hostUpdateNotice.text}</span>
            <button
              type="button"
              onClick={() => setHostUpdateNotice(null)}
              className="text-slate-300 hover:text-white text-[11px] font-medium shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        <div className="divide-y divide-[#1A2434]">
          {DIGITAL_MODE_SPECS.map((spec) => {
            const conn = connections?.modes[spec.id];
            const enabledInConfig = isModeEnabledInConfig(spec.id);
            const netEnabledInConfig = isModeNetEnabledInConfig(spec.id);
            const isBusy = busyMode === spec.id;
            const currentValue = draftTargets[spec.id] ?? '';
            const isLinked = Boolean(conn?.connected && conn.target);

            return (
              <form
                key={spec.id}
                onSubmit={(e) => void handleConnectSubmit(e, spec.id)}
                className="px-5 py-3 flex flex-col xl:flex-row xl:items-center gap-3 hover:bg-[#131B2A]/50 transition-colors"
              >
                {/* Column 1: Mode identity & current linked target */}
                <div className="flex items-center justify-between xl:justify-start gap-4 xl:w-[270px] shrink-0">
                  <div className="min-w-[84px]">
                    <div className={`font-mono text-xs font-semibold ${getModeTextClass(spec.modeGroup)}`}>
                      {spec.label}
                    </div>
                    <div
                      className={`text-[11px] mt-0.5 whitespace-nowrap ${
                        enabledInConfig && !netEnabledInConfig ? 'text-amber-400' : 'text-slate-500'
                      }`}
                    >
                      {!enabledInConfig
                        ? 'Mode off in Setup'
                        : !netEnabledInConfig
                          ? 'Net off in Setup'
                          : 'Mode + Net on'}
                    </div>
                  </div>

                  <div className="text-right xl:text-left min-w-0">
                    {isLinked ? (
                      <div className="flex items-center gap-1.5 font-mono text-xs font-medium text-emerald-300 tabular-nums truncate">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" aria-hidden="true" />
                        <span className="truncate">
                          {spec.targetPrefix}
                          {conn?.target}
                          {spec.id === 'dmr' && conn?.slot ? ` · TS${conn.slot}` : ''}
                        </span>
                      </div>
                    ) : (
                      <span className="text-xs text-slate-500">Not linked</span>
                    )}
                    <div className="text-[11px] text-slate-500 font-mono truncate">
                      {conn?.configFile || '—'}
                    </div>
                  </div>
                </div>

                {/* Column 2: Quick preset selectors + target input + DMR slot */}
                <div className="flex-1 flex flex-col sm:flex-row sm:items-center gap-2 min-w-0">
                  <div className="flex items-center gap-1.5 flex-1 min-w-0">
                    {spec.id === 'dmr' && (
                      <div
                        role="group"
                        aria-label="DMR Timeslot"
                        className="flex items-center p-0.5 bg-[#0D131D] border border-[#1F2A3C] rounded-md shrink-0"
                      >
                        {([1, 2] as const).map((slotNum) => (
                          <button
                            key={slotNum}
                            type="button"
                            disabled={isBusy}
                            onClick={() => setDmrSlot(slotNum)}
                            className={`px-2 py-1 text-[11px] font-mono font-medium rounded whitespace-nowrap transition-colors ${
                              dmrSlot === slotNum
                                ? 'bg-[#1D283A] text-cyan-300'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            TS{slotNum}
                          </button>
                        ))}
                      </div>
                    )}

                    <input
                      type="text"
                      disabled={isBusy}
                      inputMode={spec.inputMode}
                      value={currentValue}
                      onChange={(e) =>
                        setDraftTargets((prev) => ({
                          ...prev,
                          [spec.id]: e.target.value,
                        }))
                      }
                      placeholder={spec.placeholder}
                      aria-label={`${spec.label} talkgroup or reflector`}
                      className="flex-1 min-w-[150px] h-8 px-2.5 text-xs font-mono bg-[#0D131D] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500/60"
                    />
                  </div>

                  {/* Quick-fill talkgroup presets */}
                  <div className="flex items-center gap-1 overflow-x-auto">
                    {spec.presets.map((preset) => (
                      <button
                        key={preset.value}
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          setDraftTargets((prev) => ({
                            ...prev,
                            [spec.id]: preset.value,
                          }))
                        }
                        className="px-2 py-1 text-[11px] font-mono rounded border border-[#1F2A3C] bg-[#0D131D] text-slate-300 hover:border-cyan-500/40 hover:text-cyan-200 transition-colors whitespace-nowrap shrink-0"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Column 3: Connect & Unlink actions */}
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="submit"
                    disabled={isBusy || !currentValue.trim()}
                    className="inline-flex items-center justify-center gap-1.5 h-8 px-3 text-xs font-medium rounded-md border border-cyan-500/40 bg-cyan-950/35 text-cyan-200 hover:bg-cyan-900/45 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                  >
                    {isBusy ? (
                      <RotateCw className="h-3.5 w-3.5 animate-spin shrink-0" />
                    ) : (
                      <Link2 className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>Connect</span>
                  </button>
                  <button
                    type="button"
                    disabled={isBusy || !isLinked}
                    onClick={() => void handleDisconnectClick(spec.id)}
                    className="inline-flex items-center justify-center gap-1.5 h-8 px-2.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-300 hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                  >
                    <Unlink className="h-3.5 w-3.5 shrink-0" />
                    <span>Unlink</span>
                  </button>
                </div>
              </form>
            );
          })}
        </div>
      </section>
    </div>
  );
}
