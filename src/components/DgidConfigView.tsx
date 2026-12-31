import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  GitBranch,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCw,
  Save,
  ShieldAlert,
  Square,
  Trash2,
  Wand2,
} from 'lucide-react';
import type {
  DgidBridgeConfig,
  DgidRoute,
  DgidRouteType,
  PortLedgerEntry,
  YsfRoutingMode,
  YsfServicesResponse,
} from '../types';
import { apiFetch } from '../lib/authFetch';

interface DgidConfigViewProps {
  onNotify: (tone: 'success' | 'error', message: string) => void;
  onRoutingModeChange?: (mode: YsfRoutingMode) => void;
}

const ROUTE_TYPES: DgidRouteType[] = [
  'Gateway',
  'Parrot',
  'YSF2DMR',
  'YSF2P25',
  'YSF2NXDN',
  'YSF',
  'FCS',
  'IMRS',
];

const BRIDGE_TYPE_SET = new Set<DgidRouteType>(['YSF2DMR', 'YSF2P25', 'YSF2NXDN']);

type LedgerFilter = 'all' | 'collisions' | 'ysf' | 'dmr' | 'p25' | 'nxdn' | 'core';

function isBridgeType(t: DgidRouteType): t is 'YSF2DMR' | 'YSF2P25' | 'YSF2NXDN' {
  return BRIDGE_TYPE_SET.has(t);
}

function formatFreqMhz(hz: number): string {
  if (!Number.isFinite(hz) || hz <= 0) return '—';
  return `${(hz / 1_000_000).toFixed(6)} MHz`;
}

export function DgidConfigView({ onNotify, onRoutingModeChange }: DgidConfigViewProps) {
  const [data, setData] = useState<YsfServicesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Editable form state
  const [parrotPort, setParrotPort] = useState<number>(42012);
  const [rfHangTime, setRfHangTime] = useState<number>(120);
  const [netHangTime, setNetHangTime] = useState<number>(120);
  const [bleep, setBleep] = useState<boolean>(true);
  const [debug, setDebug] = useState<boolean>(false);
  const [routes, setRoutes] = useState<DgidRoute[]>([]);
  const [dirty, setDirty] = useState<boolean>(false);

  // UI expansion states
  const [expandedDgIds, setExpandedDgIds] = useState<Record<number, boolean>>({});
  const [iniPreviewDgId, setIniPreviewDgId] = useState<number | null>(null);
  const [showRawDgidIni, setShowRawDgidIni] = useState<boolean>(false);
  const [ledgerFilter, setLedgerFilter] = useState<LedgerFilter>('all');
  const [copiedYcs, setCopiedYcs] = useState<boolean>(false);

  const syncFormFromPayload = useCallback((payload: YsfServicesResponse) => {
    setData(payload);
    setParrotPort(payload.ysfParrot.port);
    setRfHangTime(payload.dgIdGateway.rfHangTime);
    setNetHangTime(payload.dgIdGateway.netHangTime);
    setBleep(payload.dgIdGateway.bleep);
    setDebug(payload.dgIdGateway.debug);
    setRoutes(payload.dgIdGateway.routes);
    setDirty(false);
  }, []);

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/ysf-services');
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Failed to load DG-ID configuration.');
      syncFormFromPayload(json as YsfServicesResponse);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to load DG-ID configuration.');
    } finally {
      setLoading(false);
    }
  }, [onNotify, syncFormFromPayload]);

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  // Set of colliding UDP ports for instant highlighting in both tables
  const collidingPorts = useMemo(() => {
    const set = new Set<number>();
    if (!data) return set;
    for (const c of data.portBroker.collisions) {
      if (typeof c.port === 'number' && c.port > 0) set.add(c.port);
    }
    return set;
  }, [data]);

  const collidingDgIds = useMemo(() => {
    const set = new Set<number>();
    if (!data) return set;
    for (const c of data.portBroker.collisions) {
      for (const id of c.dgIds) set.add(id);
    }
    return set;
  }, [data]);

  // Live YCS Options string reflects draft edits immediately
  const liveYcsOptions = useMemo(() => {
    const ids = Array.from(new Set(routes.map((r) => r.dgId))).sort((a, b) => a - b);
    return ids.length > 0 ? `${ids.join(';')};` : '0;';
  }, [routes]);

  const filteredLedger = useMemo((): PortLedgerEntry[] => {
    if (!data) return [];
    const list = data.portBroker.ledger;
    if (ledgerFilter === 'all') return list;
    if (ledgerFilter === 'collisions') return list.filter((e) => collidingPorts.has(e.port));
    if (ledgerFilter === 'ysf') return list.filter((e) => e.category === 'ysf' || e.category === 'dgid');
    if (ledgerFilter === 'dmr') return list.filter((e) => e.category === 'dmr' || e.service.includes('YSF2DMR'));
    if (ledgerFilter === 'p25') return list.filter((e) => e.category === 'p25' || e.service.includes('YSF2P25'));
    if (ledgerFilter === 'nxdn') return list.filter((e) => e.category === 'nxdn' || e.service.includes('YSF2NXDN'));
    return list.filter((e) => e.category === 'core' || e.category === 'parrot' || e.category === 'crossmode');
  }, [data, ledgerFilter, collidingPorts]);

  const handleRoutingMode = async (mode: YsfRoutingMode) => {
    setBusyKey(`mode:${mode}`);
    try {
      const res = await apiFetch('/api/ysf-services/routing-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Failed to switch YSF routing mode.');
      if (json.data) {
        const next = json.data as YsfServicesResponse;
        syncFormFromPayload(next);
        onRoutingModeChange?.(next.routingMode);
      } else {
        onRoutingModeChange?.(mode);
      }
      onNotify('success', json.message || 'Updated YSF routing mode.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to switch routing mode.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCoreServiceAction = async (
    service: 'ysfgateway' | 'ysfparrot' | 'dgidgateway',
    action: 'start' | 'stop' | 'restart',
  ) => {
    setBusyKey(`${service}:${action}`);
    try {
      const res = await apiFetch(`/api/ysf-services/${service}/${action}`, { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `Failed to ${action} ${service}.`);
      if (json.data) syncFormFromPayload(json.data as YsfServicesResponse);
      onNotify('success', json.message || `${service} ${action} complete.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : `Failed to ${action} ${service}.`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstanceAction = async (dgId: number, action: 'start' | 'stop' | 'restart') => {
    if (dirty) {
      onNotify('error', 'Save your DG-ID changes first before starting or restarting this bridge daemon.');
      return;
    }
    setBusyKey(`inst:${dgId}:${action}`);
    try {
      const res = await apiFetch(`/api/ysf-services/instances/${dgId}/${action}`, { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `Failed to ${action} DG-ID ${dgId} bridge.`);
      if (json.data) syncFormFromPayload(json.data as YsfServicesResponse);
      onNotify('success', json.message || `DG-ID ${dgId} bridge ${action} completed.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : `Failed to ${action} bridge instance.`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleBrokerAllocate = async (
    type: DgidRouteType,
    preferredDgId?: number,
    targetTg?: number,
  ) => {
    setBusyKey(`alloc:${type}`);
    try {
      const res = await apiFetch('/api/ysf-services/broker/allocate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type,
          preferredDgId: preferredDgId ?? null,
          targetTg: targetTg ?? null,
          draftRoutes: routes,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `Port broker failed to allocate ${type} route.`);
      const allocated = json.route as DgidRoute;
      setRoutes((prev) => [...prev, allocated].sort((a, b) => a.dgId - b.dgId));
      setDirty(true);
      if (isBridgeType(allocated.type)) {
        setExpandedDgIds((prev) => ({ ...prev, [allocated.dgId]: true }));
      }
      onNotify(
        'success',
        `Broker allocated DG-ID ${allocated.dgId} (${allocated.type}) on UDP ${allocated.port}/${allocated.local}${
          allocated.bridgeConfig ? ` · Outbound ${allocated.bridgeConfig.outboundLocalPort}` : ''
        }. Save to generate INI.`,
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Port allocation failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRebalance = async () => {
    if (dirty) {
      onNotify('error', 'Save your current draft edits before running Auto-Fix Rebalance.');
      return;
    }
    setBusyKey('rebalance');
    try {
      const res = await apiFetch('/api/ysf-services/broker/rebalance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Port broker rebalance failed.');
      if (json.data) syncFormFromPayload(json.data as YsfServicesResponse);
      onNotify('success', json.message || 'Port broker rebalance complete.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Port broker rebalance failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleDisableGlobalCrossModes = async () => {
    setBusyKey('disable-cm');
    try {
      const res = await apiFetch('/api/ysf-services/broker/disable-global-crossmodes', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Failed to disable global cross-modes.');
      if (json.data) syncFormFromPayload(json.data as YsfServicesResponse);
      onNotify('success', json.message || 'Disabled conflicting global cross-mode bridges.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to disable global cross-modes.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await apiFetch('/api/ysf-services/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parrotPort,
          restartServices: true,
          dgIdGateway: {
            rfHangTime,
            netHangTime,
            bleep,
            debug,
            routes,
          },
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Unable to save DG-ID configuration.');
      if (json.data) syncFormFromPayload(json.data as YsfServicesResponse);
      onNotify('success', json.message || 'Saved DGIdGateway & per-channel bridge INI files.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to save DG-ID configuration.');
    } finally {
      setSaving(false);
    }
  };

  const updateRoute = (index: number, patch: Partial<DgidRoute>) => {
    setDirty(true);
    setRoutes((prev) =>
      prev.map((row, idx) => {
        if (idx !== index) return row;
        const next: DgidRoute = { ...row, ...patch };
        // If changing into a bridge type and no bridgeConfig exists yet, initialize sensible defaults
        if (patch.type && isBridgeType(patch.type) && (!next.bridgeConfig || next.bridgeConfig.type !== patch.type)) {
          const base7 = String(data?.dgIdGateway.id || 3107094).replace(/\D/g, '').slice(0, 7).padEnd(7, '0');
          const ssid = String(Math.max(1, Math.min(99, next.dgId || 1))).padStart(2, '0');
          const defaultTg = patch.type === 'YSF2DMR' ? 314483 : patch.type === 'YSF2P25' ? 10200 : 65000;
          const defaultOut = patch.type === 'YSF2DMR' ? 62040 + next.dgId : patch.type === 'YSF2P25' ? 42300 + next.dgId : 14030 + next.dgId;
          next.address = '127.0.0.1';
          next.bridgeConfig = {
            dgId: next.dgId,
            type: patch.type,
            targetTg: defaultTg,
            startupPc: 0,
            slot: 2,
            dmrIdWithSsid: Number.parseInt(`${base7}${ssid}`, 10),
            divergentFreqHz: 435_000_000 + (defaultTg % 999_999),
            remoteAddress:
              patch.type === 'YSF2DMR' ? '3102.master.brandmeister.network' : '127.0.0.1',
            remotePort: patch.type === 'YSF2DMR' ? 62031 : patch.type === 'YSF2P25' ? 42020 : 14021,
            outboundLocalPort: defaultOut,
            hasPassword: false,
            enableWiresX: true,
            tgUnlink: patch.type === 'YSF2DMR' ? 4000 : 9999,
            iniPath: '',
            serviceUnit: '',
            serviceRunning: false,
            serviceState: 'STOPPED',
            generatedIni: '',
          };
          setExpandedDgIds((exp) => ({ ...exp, [next.dgId]: true }));
        } else if (patch.type && !isBridgeType(patch.type)) {
          next.bridgeConfig = null;
        }
        return next;
      }),
    );
  };

  const updateBridge = (index: number, patch: Partial<DgidBridgeConfig>) => {
    setDirty(true);
    setRoutes((prev) =>
      prev.map((row, idx) => {
        if (idx !== index || !row.bridgeConfig) return row;
        return {
          ...row,
          bridgeConfig: {
            ...row.bridgeConfig,
            ...patch,
          },
        };
      }),
    );
  };

  const removeRoute = (index: number) => {
    setDirty(true);
    setRoutes((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleCopyYcs = async () => {
    try {
      await navigator.clipboard.writeText(liveYcsOptions);
      setCopiedYcs(true);
      window.setTimeout(() => setCopiedYcs(false), 1600);
    } catch {
      // Clipboard may be unavailable inside restricted iframes
    }
  };

  if (loading && !data) {
    return (
      <div className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-6 text-xs font-mono text-slate-400">
        Loading DG-ID multiplexer &amp; UDP Port Broker...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="border border-rose-500/35 bg-rose-950/20 rounded-lg p-5 text-xs text-rose-300 flex items-center justify-between gap-4">
        <span>Unable to load DG-ID configuration from backend.</span>
        <button
          type="button"
          onClick={() => void fetchData()}
          className="px-3 py-1.5 rounded-md border border-rose-500/40 bg-[#131A26] text-slate-200 hover:bg-[#1B2536] whitespace-nowrap shrink-0"
        >
          Retry
        </button>
      </div>
    );
  }

  const broker = data.portBroker;
  const isDgidMode = data.routingMode === 'dgidgateway';
  const missingBinaries = [
    !data.binaries.dgIdGateway && 'DGIdGateway',
    !data.binaries.ysfParrot && 'YSFParrot',
    !data.binaries.ysf2dmr && 'YSF2DMR',
    !data.binaries.ysf2p25 && 'YSF2P25',
    !data.binaries.ysf2nxdn && 'YSF2NXDN',
  ].filter(Boolean) as string[];

  return (
    <div className="space-y-6">
      {/* Header & primary action bar */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 pb-4 border-b border-[#1F2A3C]">
        <div>
          <div className="flex items-center gap-2.5">
            <GitBranch className="h-4 w-4 text-cyan-400 shrink-0" />
            <h2 className="text-base font-semibold text-slate-100">
              DG-ID Multiplexer &amp; Central UDP Port Broker
            </h2>
            {dirty && (
              <span className="text-[11px] font-medium text-amber-300">
                · Unsaved changes
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Route Yaesu C4FM DG-ID channels (00–99) to YSFGateway, YSFParrot, and multiple simultaneous
            YSF2DMR, YSF2P25, and YSF2NXDN instances with collision-free UDP port brokering.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busyKey !== null || saving}
            onClick={() => void fetchData()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-300 hover:bg-[#1B2536] disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            disabled={busyKey !== null || saving || dirty}
            title={dirty ? 'Save draft edits before running Auto-Fix Rebalance' : 'Reassign colliding UDP ports, BrandMeister SSIDs, and frequencies'}
            onClick={() => void handleRebalance()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-amber-500/35 bg-amber-950/25 text-amber-200 hover:bg-amber-950/45 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Wand2 className="h-3.5 w-3.5 text-amber-400" />
            <span>{busyKey === 'rebalance' ? 'Rebalancing...' : 'Auto-Fix Collisions'}</span>
          </button>
          <button
            type="button"
            disabled={saving || busyKey !== null}
            onClick={() => void handleSave()}
            title="Save DGIdGateway.ini, generate per-DG-ID bridge INIs, enable them on boot, and start their systemd services"
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Save className="h-3.5 w-3.5" />
            <span>{saving ? 'Saving & Starting...' : 'Save, Enable & Start'}</span>
          </button>
        </div>
      </div>

      {/* Missing binaries warning (real Pi before update) */}
      {missingBinaries.length > 0 && (
        <div className="border border-amber-500/35 bg-amber-950/20 rounded-lg px-4 py-3 text-xs text-amber-200 flex items-start gap-2.5">
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold">Missing compiled binaries in /usr/local/bin:</span>{' '}
            <span className="font-mono">{missingBinaries.join(', ')}</span>. Click{' '}
            <span className="font-medium text-slate-100">GitHub Update</span> in the sidebar (or re-run{' '}
            <code className="font-mono text-cyan-300">install.sh</code>) to build and install them automatically.
          </div>
        </div>
      )}

      {/* Conflict Guard & Port Broker Collision Banner */}
      {broker.collisionCount > 0 ? (
        <section className="border border-rose-500/40 bg-rose-950/20 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-rose-500/25 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-rose-200">
              <ShieldAlert className="h-4 w-4 text-rose-400 shrink-0" />
              <span>
                Port Broker &amp; Conflict Guard detected {broker.collisionCount} issue
                {broker.collisionCount === 1 ? '' : 's'}
                {broker.criticalCount > 0 ? ` (${broker.criticalCount} critical)` : ''}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {broker.globalCrossModeConflicts.length > 0 && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void handleDisableGlobalCrossModes()}
                  className="px-3 py-1.5 text-xs font-medium rounded-md border border-amber-500/40 bg-amber-950/35 text-amber-200 hover:bg-amber-950/55 disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  {busyKey === 'disable-cm' ? 'Disabling...' : 'Disable Global Cross-Modes'}
                </button>
              )}
              <button
                type="button"
                disabled={busyKey !== null || dirty}
                onClick={() => void handleRebalance()}
                className="px-3 py-1.5 text-xs font-medium rounded-md border border-rose-400/40 bg-rose-950/40 text-rose-100 hover:bg-rose-900/50 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                Auto-Fix Collisions
              </button>
            </div>
          </div>
          <div className="divide-y divide-rose-500/15">
            {broker.collisions.map((c) => (
              <div key={c.id} className="px-4 py-2.5 text-xs flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-1.5">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span
                      className={`font-mono text-[11px] uppercase font-semibold ${
                        c.severity === 'critical' ? 'text-rose-400' : 'text-amber-400'
                      }`}
                    >
                      {c.severity}
                    </span>
                    <span className="text-slate-100">{c.message}</span>
                  </div>
                  <p className="text-[11px] text-slate-400">{c.fixHint}</p>
                </div>
                {c.port && (
                  <span className="font-mono text-[11px] text-rose-300 tabular-nums shrink-0">
                    UDP {c.port}
                  </span>
                )}
              </div>
            ))}
          </div>
        </section>
      ) : (
        <div className="border border-emerald-500/25 bg-emerald-950/15 rounded-lg px-4 py-2.5 text-xs text-emerald-300 flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
            <span>
              Port Broker healthy · {broker.ledger.length} UDP sockets tracked · 0 port or BrandMeister SSID collisions
            </span>
          </span>
          <span className="font-mono text-[11px] text-slate-400">
            Radio Voice Mode: DN (V/D Mode 2) required for DMR transcoding
          </span>
        </div>
      )}

      {/* Top 3-column operational strip: Front-End Mode, Core Daemons, Port Pool Utilization */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        {/* 1. YSF Front-End Mode & YCS Options */}
        <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-4 flex flex-col justify-between gap-3.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  DG-ID Routing
                </h3>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isDgidMode}
                  disabled={busyKey !== null}
                  onClick={() => void handleRoutingMode(isDgidMode ? 'ysfgateway' : 'dgidgateway')}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 disabled:opacity-50 ${
                    isDgidMode
                      ? 'bg-cyan-500/80 border-cyan-400/70'
                      : 'bg-[#1A2434] border-[#2C3B54]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      isDgidMode ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
                <span className={`font-mono text-[11px] font-semibold ${isDgidMode ? 'text-cyan-300' : 'text-slate-500'}`}>
                  {isDgidMode ? 'ON' : 'OFF'}
                </span>
              </div>
              <span className="font-mono text-[11px] text-cyan-300">
                MMDVM 3200 ↔ 4200
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 mt-3">
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleRoutingMode('ysfgateway')}
                className={`text-left px-3 py-2.5 rounded-md border transition-colors ${
                  !isDgidMode
                    ? 'border-cyan-500/60 bg-[#162336] text-slate-100'
                    : 'border-[#243247] bg-[#0D131D] text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="text-xs font-semibold">Direct YSFGateway</div>
                <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                  UDP 3200 / 4200
                </div>
              </button>
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleRoutingMode('dgidgateway')}
                className={`text-left px-3 py-2.5 rounded-md border transition-colors ${
                  isDgidMode
                    ? 'border-cyan-500/60 bg-[#162336] text-slate-100'
                    : 'border-[#243247] bg-[#0D131D] text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="text-xs font-semibold">DGIdGateway Mux</div>
                <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                  DG-ID 0 → {data.ysfGateway.localPort}/{data.ysfGateway.rptPort}
                </div>
              </button>
            </div>
          </div>

          <div className="pt-3 border-t border-[#1F2A3C] space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-slate-400">YCS Network Options</span>
              <div className="flex items-center gap-1.5">
                <code className="font-mono text-xs text-cyan-300 bg-[#0B1018] px-2 py-0.5 rounded border border-[#1F2A3C]">
                  {liveYcsOptions}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyYcs()}
                  title="Copy YCS Network Options filter string"
                  className="p-1 text-slate-400 hover:text-slate-100 rounded border border-[#243247] bg-[#131A26]"
                >
                  {copiedYcs ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                </button>
              </div>
            </div>
            <p className="text-[11px] text-slate-500">
              Set RX DG-ID to <span className="font-mono text-slate-300">00</span> on your Yaesu radio (auto-open) and use{' '}
              <span className="font-mono text-slate-300">DN</span> mode for YSF2DMR talkgroups.
            </p>
          </div>
        </section>

        {/* 2. Core YSF Daemons & YSFParrot Port */}
        <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Core YSF Services
            </h3>
            <div className="flex items-center gap-1.5 text-xs">
              <label htmlFor="parrot-udp-port" className="text-slate-400">
                Parrot UDP
              </label>
              <input
                id="parrot-udp-port"
                type="number"
                min={1024}
                max={65535}
                value={parrotPort}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    setParrotPort(val);
                    setDirty(true);
                  }
                }}
                className="w-20 px-2 py-1 text-xs font-mono tabular-nums bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </div>
          </div>

          <div className="divide-y divide-[#1F2A3C]">
            {(
              [
                {
                  key: 'dgidgateway' as const,
                  label: 'DGIdGateway',
                  sub: `UDP ${data.dgIdGateway.rptPort} / ${data.dgIdGateway.localPort}`,
                  running: data.dgIdGateway.running,
                },
                {
                  key: 'ysfgateway' as const,
                  label: 'YSFGateway',
                  sub: `UDP ${data.ysfGateway.rptPort} / ${data.ysfGateway.localPort}`,
                  running: data.ysfGateway.running,
                },
                {
                  key: 'ysfparrot' as const,
                  label: 'YSFParrot',
                  sub: `Echo UDP ${data.ysfParrot.port}`,
                  running: data.ysfParrot.running,
                },
              ] as const
            ).map((svc) => (
              <div key={svc.key} className="py-2 first:pt-0 last:pb-0 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs font-medium text-slate-100">
                    <span
                      className={`h-2 w-2 rounded-full shrink-0 ${
                        svc.running ? 'bg-emerald-500' : 'bg-slate-600'
                      }`}
                    />
                    <span>{svc.label}</span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 pl-4 tabular-nums">
                    {svc.sub}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={busyKey !== null || svc.running}
                    onClick={() => void handleCoreServiceAction(svc.key, 'start')}
                    title={`Start ${svc.label}`}
                    className="p-1.5 rounded border border-[#243247] bg-[#131A26] text-emerald-400 hover:bg-[#1B2536] disabled:opacity-35"
                  >
                    <Play className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    disabled={busyKey !== null || !svc.running}
                    onClick={() => void handleCoreServiceAction(svc.key, 'stop')}
                    title={`Stop ${svc.label}`}
                    className="p-1.5 rounded border border-[#243247] bg-[#131A26] text-rose-400 hover:bg-[#1B2536] disabled:opacity-35"
                  >
                    <Square className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => void handleCoreServiceAction(svc.key, 'restart')}
                    title={`Restart ${svc.label}`}
                    className="p-1.5 rounded border border-[#243247] bg-[#131A26] text-cyan-400 hover:bg-[#1B2536] disabled:opacity-35"
                  >
                    <RotateCw className={`h-3 w-3 ${busyKey === `${svc.key}:restart` ? 'animate-spin' : ''}`} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* 3. Broker Port Pool Utilization */}
        <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Broker UDP Port Pools
            </h3>
            <span className="font-mono text-[11px] text-slate-500 tabular-nums">
              {routes.length}/100 DG-IDs
            </span>
          </div>

          <div className="space-y-2.5">
            {broker.pools.map((pool) => {
              const pct = Math.min(100, Math.round((pool.used / Math.max(1, pool.total)) * 100));
              return (
                <div key={pool.name} className="space-y-1">
                  <div className="flex items-baseline justify-between text-xs">
                    <span className="text-slate-300">{pool.name}</span>
                    <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                      {pool.start}–{pool.end} · {pool.used}/{pool.total}
                    </span>
                  </div>
                  <div className="h-1.5 bg-[#0B1018] rounded overflow-hidden border border-[#1F2A3C]">
                    <div
                      className="h-full bg-cyan-500/80 transition-all"
                      style={{ width: `${Math.max(pool.used > 0 ? 4 : 0, pct)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* 100-Channel DG-ID Routing & Per-Channel Bridge Table */}
      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-[#1F2A3C] flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 bg-[#0D131D]">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              DG-ID Channel Routing Table (00–99)
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Each bridge channel allocates a dedicated loopback pair (DGIdGateway Port = Bridge LocalPort, Local = Bridge DstPort) and unique outbound UDP port.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleBrokerAllocate('YSF2DMR')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-cyan-500/35 bg-[#132030] text-cyan-200 hover:bg-[#192A40] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>YSF2DMR</span>
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleBrokerAllocate('YSF2P25')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5 text-cyan-400" />
              <span>YSF2P25</span>
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleBrokerAllocate('YSF2NXDN')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5 text-cyan-400" />
              <span>YSF2NXDN</span>
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleBrokerAllocate('Parrot', 99)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-300 hover:bg-[#1B2536] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5 text-emerald-400" />
              <span>Parrot 99</span>
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleBrokerAllocate('Gateway', 0)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-300 hover:bg-[#1B2536] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5 text-slate-400" />
              <span>Gateway 0</span>
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleBrokerAllocate('YSF')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-300 hover:bg-[#1B2536] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5 text-slate-400" />
              <span>YSF Room</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#1F2A3C] bg-[#0B1018] text-[11px] uppercase tracking-wider text-slate-500">
                <th className="py-2.5 pl-4 pr-2 font-medium w-20">DG-ID</th>
                <th className="py-2.5 px-2 font-medium w-32">Type</th>
                <th className="py-2.5 px-2 font-medium">Destination / Target</th>
                <th className="py-2.5 px-2 font-medium w-44">Loopback TX ↔ RX</th>
                <th className="py-2.5 px-2 font-medium w-28">Outbound UDP</th>
                <th className="py-2.5 px-2 font-medium w-20 text-center">Static</th>
                <th className="py-2.5 pl-2 pr-4 font-medium text-right w-44">Bridge / Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1F2A3C]">
              {routes.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-500">
                    No DG-ID channels configured. Click <span className="text-cyan-300">+ YSF2DMR</span>,{' '}
                    <span className="text-slate-300">+ Parrot 99</span>, or{' '}
                    <span className="text-slate-300">+ Gateway 0</span> above to allocate channels automatically.
                  </td>
                </tr>
              ) : (
                routes.map((route, idx) => {
                  const bridge = isBridgeType(route.type) ? route.bridgeConfig : null;
                  const expanded = Boolean(expandedDgIds[route.dgId]);
                  const hasPortIssue =
                    collidingPorts.has(route.port) ||
                    collidingPorts.has(route.local) ||
                    route.port === route.local ||
                    (bridge ? collidingPorts.has(bridge.outboundLocalPort) : false);
                  const hasChannelIssue = hasPortIssue || collidingDgIds.has(route.dgId);

                  return (
                    <Fragment key={`dgid-group-${idx}`}>
                      <tr
                        className={`hover:bg-[#151D2B]/60 transition-colors ${
                          hasChannelIssue ? 'bg-rose-950/15' : ''
                        }`}
                      >
                        {/* DG-ID */}
                        <td className="py-2.5 pl-4 pr-2 align-middle">
                          <div className="flex items-center gap-1.5">
                            {bridge ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedDgIds((prev) => ({ ...prev, [route.dgId]: !prev[route.dgId] }))
                                }
                                aria-label={`Toggle DG-ID ${route.dgId} bridge details`}
                                className="p-0.5 text-slate-400 hover:text-cyan-300"
                              >
                                {expanded ? (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5" />
                                )}
                              </button>
                            ) : (
                              <span className="w-4" />
                            )}
                            <input
                              type="number"
                              min={0}
                              max={99}
                              value={route.dgId}
                              onChange={(e) => {
                                const val = Number.parseInt(e.target.value, 10);
                                if (Number.isFinite(val)) updateRoute(idx, { dgId: Math.max(0, Math.min(99, val)) });
                              }}
                              className="w-14 px-2 py-1 font-mono tabular-nums bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                            />
                          </div>
                        </td>

                        {/* Type */}
                        <td className="py-2.5 px-2 align-middle">
                          <select
                            value={route.type}
                            onChange={(e) => updateRoute(idx, { type: e.target.value as DgidRouteType })}
                            className="w-full px-2 py-1 font-mono bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                          >
                            {ROUTE_TYPES.map((t) => (
                              <option key={t} value={t}>
                                {t}
                              </option>
                            ))}
                          </select>
                        </td>

                        {/* Destination / Label */}
                        <td className="py-2.5 px-2 align-middle">
                          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5">
                            {bridge ? (
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="font-mono text-cyan-300 shrink-0 tabular-nums">
                                  TG {bridge.targetTg}
                                </span>
                                <span className="text-slate-500 truncate">
                                  {bridge.remoteAddress}:{bridge.remotePort}
                                </span>
                                {bridge.type === 'YSF2DMR' && (
                                  <span className="font-mono text-[11px] text-slate-400 hidden xl:inline tabular-nums">
                                    ID {bridge.dmrIdWithSsid}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <div className="flex items-center gap-1.5 w-full">
                                <input
                                  type="text"
                                  value={route.address}
                                  onChange={(e) => updateRoute(idx, { address: e.target.value })}
                                  placeholder="127.0.0.1"
                                  className="w-32 px-2 py-1 font-mono bg-[#0B1018] border border-[#243247] rounded text-slate-200 focus:outline-none focus:border-cyan-500"
                                />
                                <input
                                  type="text"
                                  value={route.comment}
                                  onChange={(e) => updateRoute(idx, { comment: e.target.value })}
                                  placeholder="Description / Reflector name"
                                  className="flex-1 min-w-[120px] px-2 py-1 bg-[#0B1018] border border-[#243247] rounded text-slate-300 focus:outline-none focus:border-cyan-500"
                                />
                              </div>
                            )}
                          </div>
                        </td>

                        {/* Loopback Port (TX out) / Local (RX in) */}
                        <td className="py-2.5 px-2 align-middle">
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              min={1}
                              max={65535}
                              title="DGIdGateway Port (TX out = Bridge LocalPort)"
                              value={route.port}
                              onChange={(e) => {
                                const val = Number.parseInt(e.target.value, 10);
                                if (Number.isFinite(val)) updateRoute(idx, { port: val });
                              }}
                              className={`w-[72px] px-1.5 py-1 font-mono tabular-nums bg-[#0B1018] border rounded focus:outline-none focus:border-cyan-500 ${
                                collidingPorts.has(route.port) || route.port === route.local
                                  ? 'border-rose-500 text-rose-300'
                                  : 'border-[#243247] text-slate-100'
                              }`}
                            />
                            <span className="text-slate-600 font-mono">/</span>
                            <input
                              type="number"
                              min={1024}
                              max={65535}
                              title="DGIdGateway Local (RX in = Bridge DstPort)"
                              value={route.local}
                              onChange={(e) => {
                                const val = Number.parseInt(e.target.value, 10);
                                if (Number.isFinite(val)) updateRoute(idx, { local: val });
                              }}
                              className={`w-[72px] px-1.5 py-1 font-mono tabular-nums bg-[#0B1018] border rounded focus:outline-none focus:border-cyan-500 ${
                                collidingPorts.has(route.local) || route.port === route.local
                                  ? 'border-rose-500 text-rose-300'
                                  : 'border-[#243247] text-slate-100'
                              }`}
                            />
                          </div>
                        </td>

                        {/* Outbound Local UDP */}
                        <td className="py-2.5 px-2 align-middle">
                          {bridge ? (
                            <input
                              type="number"
                              min={1024}
                              max={65535}
                              title="Outbound mode local UDP port"
                              value={bridge.outboundLocalPort}
                              onChange={(e) => {
                                const val = Number.parseInt(e.target.value, 10);
                                if (Number.isFinite(val)) updateBridge(idx, { outboundLocalPort: val });
                              }}
                              className={`w-20 px-2 py-1 font-mono tabular-nums bg-[#0B1018] border rounded focus:outline-none focus:border-cyan-500 ${
                                collidingPorts.has(bridge.outboundLocalPort)
                                  ? 'border-rose-500 text-rose-300'
                                  : 'border-[#243247] text-cyan-200'
                              }`}
                            />
                          ) : (
                            <span className="font-mono text-slate-600">—</span>
                          )}
                        </td>

                        {/* Static */}
                        <td className="py-2.5 px-2 align-middle text-center">
                          <input
                            type="checkbox"
                            checked={route.static}
                            onChange={(e) => updateRoute(idx, { static: e.target.checked })}
                            className="h-3.5 w-3.5 accent-cyan-500 rounded"
                          />
                        </td>

                        {/* Actions */}
                        <td className="py-2.5 pl-2 pr-4 align-middle">
                          <div className="flex items-center justify-end gap-1">
                            {bridge && (
                              <>
                                <span
                                  title={bridge.serviceUnit || 'Save first to create systemd unit'}
                                  className={`h-2 w-2 rounded-full mr-1 shrink-0 ${
                                    bridge.serviceRunning ? 'bg-emerald-500' : 'bg-slate-600'
                                  }`}
                                />
                                <button
                                  type="button"
                                  disabled={busyKey !== null || dirty || bridge.serviceRunning}
                                  onClick={() => void handleInstanceAction(route.dgId, 'start')}
                                  title="Start bridge instance"
                                  className="p-1.5 rounded border border-[#243247] bg-[#131A26] text-emerald-400 hover:bg-[#1B2536] disabled:opacity-35"
                                >
                                  <Play className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={busyKey !== null || dirty || !bridge.serviceRunning}
                                  onClick={() => void handleInstanceAction(route.dgId, 'stop')}
                                  title="Stop bridge instance"
                                  className="p-1.5 rounded border border-[#243247] bg-[#131A26] text-rose-400 hover:bg-[#1B2536] disabled:opacity-35"
                                >
                                  <Square className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={busyKey !== null || dirty}
                                  onClick={() => void handleInstanceAction(route.dgId, 'restart')}
                                  title="Restart bridge instance"
                                  className="p-1.5 rounded border border-[#243247] bg-[#131A26] text-cyan-400 hover:bg-[#1B2536] disabled:opacity-35"
                                >
                                  <RotateCw className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedDgIds((prev) => ({ ...prev, [route.dgId]: !prev[route.dgId] }))
                                  }
                                  className="px-2 py-1 text-[11px] font-medium rounded border border-[#243247] bg-[#131A26] text-slate-300 hover:text-cyan-300 whitespace-nowrap"
                                >
                                  {expanded ? 'Hide' : 'Config'}
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              onClick={() => removeRoute(idx)}
                              title={`Remove DG-ID ${route.dgId}`}
                              className="p-1.5 rounded border border-[#243247] bg-[#131A26] text-slate-400 hover:text-rose-400 hover:border-rose-500/40"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </td>
                      </tr>

                      {/* Expanded per-DG-ID bridge configuration drawer */}
                      {bridge && expanded && (
                        <tr key={`dgid-drawer-${idx}`} className="bg-[#0B1018]">
                          <td colSpan={7} className="px-5 py-4 border-t border-[#1A2434]">
                            <div className="space-y-4">
                              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-3 border-b border-[#1F2A3C]">
                                <div className="space-y-0.5">
                                  <div className="text-xs font-semibold text-cyan-300 flex items-center gap-2">
                                    <Radio className="h-3.5 w-3.5" />
                                    <span>
                                      DG-ID {String(route.dgId).padStart(2, '0')} · {bridge.type} Instance
                                    </span>
                                    {bridge.serviceUnit && (
                                      <code className="font-mono text-[11px] text-slate-400 font-normal">
                                        {bridge.serviceUnit}
                                      </code>
                                    )}
                                  </div>
                                  <p className="text-[11px] text-slate-400 font-mono">
                                    Loopback Handshake: DGIdGateway Port ({route.port}) → Bridge LocalPort ({route.port}) ·
                                    Bridge DstPort ({route.local}) → DGIdGateway Local ({route.local})
                                  </p>
                                </div>
                                {bridge.generatedIni && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setIniPreviewDgId((cur) => (cur === route.dgId ? null : route.dgId))
                                    }
                                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded border border-[#243247] bg-[#131A26] text-slate-300 hover:text-cyan-300 whitespace-nowrap shrink-0"
                                  >
                                    <FileCode2 className="h-3.5 w-3.5" />
                                    <span>{iniPreviewDgId === route.dgId ? 'Hide INI' : 'Preview Generated INI'}</span>
                                  </button>
                                )}
                              </div>

                              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                                {/* Target TG */}
                                <label className="space-y-1 block">
                                  <span className="text-[11px] text-slate-400">Target Talkgroup (StartupDstId)</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={16777215}
                                    value={bridge.targetTg}
                                    onChange={(e) => {
                                      const tg = Number.parseInt(e.target.value, 10);
                                      if (Number.isFinite(tg) && tg > 0) {
                                        updateBridge(idx, {
                                          targetTg: tg,
                                          divergentFreqHz: 435_000_000 + (tg % 999_999),
                                        });
                                        updateRoute(idx, {
                                          comment: `${bridge.type} -> ${bridge.type.slice(4)} TG ${tg}`,
                                        });
                                      }
                                    }}
                                    className="w-full px-2.5 py-1.5 font-mono tabular-nums bg-[#111722] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                                  />
                                </label>

                                {/* 9-digit DMR ID + SSID */}
                                <label className="space-y-1 block">
                                  <span className="text-[11px] text-slate-400">
                                    {bridge.type === 'YSF2DMR' ? 'DMR ID + 2-Digit SSID (9 digits)' : 'Radio / Gateway ID'}
                                  </span>
                                  <input
                                    type="number"
                                    min={100000}
                                    max={999999999}
                                    value={bridge.dmrIdWithSsid}
                                    onChange={(e) => {
                                      const val = Number.parseInt(e.target.value, 10);
                                      if (Number.isFinite(val)) updateBridge(idx, { dmrIdWithSsid: val });
                                    }}
                                    className="w-full px-2.5 py-1.5 font-mono tabular-nums bg-[#111722] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                                  />
                                </label>

                                {/* Divergent BM Frequency */}
                                <label className="space-y-1 block">
                                  <span className="text-[11px] text-slate-400 flex items-center justify-between">
                                    <span>Divergent Freq (Hz)</span>
                                    <span className="font-mono text-slate-500">
                                      {formatFreqMhz(bridge.divergentFreqHz)}
                                    </span>
                                  </span>
                                  <input
                                    type="number"
                                    min={144000000}
                                    max={1300000000}
                                    value={bridge.divergentFreqHz}
                                    onChange={(e) => {
                                      const val = Number.parseInt(e.target.value, 10);
                                      if (Number.isFinite(val)) updateBridge(idx, { divergentFreqHz: val });
                                    }}
                                    className="w-full px-2.5 py-1.5 font-mono tabular-nums bg-[#111722] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                                  />
                                </label>

                                {/* Outbound Local UDP */}
                                <label className="space-y-1 block">
                                  <span className="text-[11px] text-slate-400">Outbound Local UDP Port</span>
                                  <input
                                    type="number"
                                    min={1024}
                                    max={65535}
                                    value={bridge.outboundLocalPort}
                                    onChange={(e) => {
                                      const val = Number.parseInt(e.target.value, 10);
                                      if (Number.isFinite(val)) updateBridge(idx, { outboundLocalPort: val });
                                    }}
                                    className="w-full px-2.5 py-1.5 font-mono tabular-nums bg-[#111722] border border-[#243247] rounded text-cyan-200 focus:outline-none focus:border-cyan-500"
                                  />
                                </label>

                                {/* Remote Master / Gateway Host */}
                                <label className="space-y-1 block sm:col-span-2">
                                  <span className="text-[11px] text-slate-400">
                                    {bridge.type === 'YSF2DMR'
                                      ? 'BrandMeister / DMR Master Address'
                                      : `${bridge.type.slice(4)}Gateway / Reflector Address`}
                                  </span>
                                  <input
                                    type="text"
                                    value={bridge.remoteAddress}
                                    onChange={(e) => updateBridge(idx, { remoteAddress: e.target.value })}
                                    className="w-full px-2.5 py-1.5 font-mono bg-[#111722] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                                  />
                                </label>

                                {/* Remote Port */}
                                <label className="space-y-1 block">
                                  <span className="text-[11px] text-slate-400">Remote UDP Port</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={65535}
                                    value={bridge.remotePort}
                                    onChange={(e) => {
                                      const val = Number.parseInt(e.target.value, 10);
                                      if (Number.isFinite(val)) updateBridge(idx, { remotePort: val });
                                    }}
                                    className="w-full px-2.5 py-1.5 font-mono tabular-nums bg-[#111722] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                                  />
                                </label>

                                {/* WIRES-X toggle */}
                                <div className="flex items-end pb-1.5">
                                  <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={bridge.enableWiresX}
                                      onChange={(e) => updateBridge(idx, { enableWiresX: e.target.checked })}
                                      className="h-3.5 w-3.5 accent-cyan-500"
                                    />
                                    <span>Enable WIRES-X Passthrough</span>
                                  </label>
                                </div>

                                {/* YSF2DMR-only BrandMeister fields */}
                                {bridge.type === 'YSF2DMR' && (
                                  <>
                                    <label className="space-y-1 block">
                                      <span className="text-[11px] text-slate-400">DMR Timeslot</span>
                                      <select
                                        value={bridge.slot}
                                        onChange={(e) => updateBridge(idx, { slot: Number.parseInt(e.target.value, 10) })}
                                        className="w-full px-2.5 py-1.5 font-mono bg-[#111722] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                                      >
                                        <option value={2}>Slot 2 (Hotspot Default)</option>
                                        <option value={1}>Slot 1</option>
                                      </select>
                                    </label>

                                    <label className="space-y-1 block">
                                      <span className="text-[11px] text-slate-400">Unlink TG (TGUnlink)</span>
                                      <input
                                        type="number"
                                        min={0}
                                        max={16777215}
                                        value={bridge.tgUnlink}
                                        onChange={(e) => {
                                          const val = Number.parseInt(e.target.value, 10);
                                          if (Number.isFinite(val)) updateBridge(idx, { tgUnlink: val });
                                        }}
                                        className="w-full px-2.5 py-1.5 font-mono tabular-nums bg-[#111722] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                                      />
                                    </label>

                                    <div className="space-y-1 sm:col-span-2">
                                      <div className="flex items-center justify-between text-[11px]">
                                        <span className="text-slate-400">BrandMeister SelfCare Hotspot Password</span>
                                        {bridge.hasPassword && !bridge.clearPassword && (
                                          <span className="text-emerald-400 font-mono">Saved (masked)</span>
                                        )}
                                      </div>
                                      <div className="flex items-center gap-2">
                                        <input
                                          type="password"
                                          value={bridge.password || ''}
                                          onChange={(e) =>
                                            updateBridge(idx, { password: e.target.value, clearPassword: false })
                                          }
                                          placeholder={
                                            bridge.hasPassword && !bridge.clearPassword
                                              ? 'Leave blank to keep saved password'
                                              : 'Enter BrandMeister Hotspot Security password'
                                          }
                                          className="flex-1 px-2.5 py-1.5 font-mono bg-[#111722] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                                        />
                                        {bridge.hasPassword && !bridge.clearPassword && (
                                          <button
                                            type="button"
                                            onClick={() => updateBridge(idx, { password: '', clearPassword: true })}
                                            className="px-2.5 py-1.5 text-xs rounded border border-[#243247] bg-[#131A26] text-slate-400 hover:text-rose-300 whitespace-nowrap"
                                          >
                                            Clear
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  </>
                                )}
                              </div>

                              {/* Optional Masked INI Preview */}
                              {iniPreviewDgId === route.dgId && bridge.generatedIni && (
                                <div className="border border-[#1F2A3C] rounded-md overflow-hidden">
                                  <div className="px-3 py-1.5 bg-[#111722] border-b border-[#1F2A3C] text-[11px] font-mono text-slate-400 flex items-center justify-between">
                                    <span>{bridge.iniPath || `${bridge.type.toLowerCase()}-dgid${String(route.dgId).padStart(2, '0')}.ini`}</span>
                                    <span>Password masked</span>
                                  </div>
                                  <pre className="p-3 text-[11px] font-mono text-slate-300 bg-[#070B11] overflow-x-auto max-h-64 leading-relaxed">
                                    {bridge.generatedIni}
                                  </pre>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Global DGIdGateway timers footer */}
        <div className="px-4 py-3 border-t border-[#1F2A3C] bg-[#0D131D] flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-2 text-slate-400">
              <span>RF Hang (s)</span>
              <input
                type="number"
                min={0}
                max={3600}
                value={rfHangTime}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    setRfHangTime(val);
                    setDirty(true);
                  }
                }}
                className="w-16 px-2 py-1 font-mono tabular-nums bg-[#0B1018] border border-[#243247] rounded text-slate-100"
              />
            </label>
            <label className="inline-flex items-center gap-2 text-slate-400">
              <span>Net Hang (s)</span>
              <input
                type="number"
                min={0}
                max={3600}
                value={netHangTime}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    setNetHangTime(val);
                    setDirty(true);
                  }
                }}
                className="w-16 px-2 py-1 font-mono tabular-nums bg-[#0B1018] border border-[#243247] rounded text-slate-100"
              />
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={bleep}
                onChange={(e) => {
                  setBleep(e.target.checked);
                  setDirty(true);
                }}
                className="h-3.5 w-3.5 accent-cyan-500"
              />
              <span>Confirmation Bleep</span>
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={debug}
                onChange={(e) => {
                  setDebug(e.target.checked);
                  setDirty(true);
                }}
                className="h-3.5 w-3.5 accent-cyan-500"
              />
              <span>Debug Logging</span>
            </label>
          </div>

          <button
            type="button"
            onClick={() => setShowRawDgidIni((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-cyan-300 whitespace-nowrap"
          >
            <FileCode2 className="h-3.5 w-3.5" />
            <span>{showRawDgidIni ? 'Hide DGIdGateway.ini' : 'Inspect DGIdGateway.ini'}</span>
          </button>
        </div>

        {showRawDgidIni && (
          <div className="border-t border-[#1F2A3C] bg-[#070B11] p-4">
            <div className="text-[11px] font-mono text-slate-500 mb-2">{data.dgIdGateway.iniPath}</div>
            <pre className="text-xs font-mono text-slate-300 overflow-x-auto max-h-72 leading-relaxed">
              {data.dgIdGateway.rawIni}
            </pre>
          </div>
        )}
      </section>

      {/* Central UDP Port Broker Ledger */}
      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-[#1F2A3C] bg-[#0D131D] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              Central UDP Port Broker Ledger
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Live socket ownership across MMDVMHost, YSFGateway, DGIdGateway, YSFParrot, YSF2DMR, YSF2P25, YSF2NXDN, P25Gateway, and NXDNGateway.
            </p>
          </div>

          <div className="inline-flex items-center gap-1 p-1 bg-[#0B1018] border border-[#1F2A3C] rounded-md overflow-x-auto">
            {(
              [
                { id: 'all', label: `All (${broker.ledger.length})` },
                { id: 'collisions', label: `Collisions (${broker.collisionCount})` },
                { id: 'ysf', label: 'YSF / DG-ID' },
                { id: 'dmr', label: 'YSF2DMR' },
                { id: 'p25', label: 'YSF2P25' },
                { id: 'nxdn', label: 'YSF2NXDN' },
                { id: 'core', label: 'Core / Parrot' },
              ] as Array<{ id: LedgerFilter; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setLedgerFilter(tab.id)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  ledgerFilter === tab.id
                    ? 'bg-[#1D283A] text-cyan-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#1F2A3C] bg-[#0B1018] text-[11px] uppercase tracking-wider text-slate-500">
                <th className="py-2 pl-4 pr-2 font-medium w-24">UDP Port</th>
                <th className="py-2 px-2 font-medium w-44">Service / Instance</th>
                <th className="py-2 px-2 font-medium w-48">INI Key</th>
                <th className="py-2 px-2 font-medium w-28">Paired With</th>
                <th className="py-2 px-2 font-medium">Role &amp; Detail</th>
                <th className="py-2 pl-2 pr-4 font-medium text-right w-24">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1F2A3C]">
              {filteredLedger.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-slate-500">
                    {ledgerFilter === 'collisions'
                      ? 'No UDP port collisions detected.'
                      : 'No ports match this filter.'}
                  </td>
                </tr>
              ) : (
                filteredLedger.map((entry, idx) => {
                  const isConflict = entry.active && collidingPorts.has(entry.port);
                  return (
                    <tr
                      key={`${entry.port}-${entry.service}-${entry.key}-${idx}`}
                      className={isConflict ? 'bg-rose-950/20' : 'hover:bg-[#151D2B]/40'}
                    >
                      <td className="py-2 pl-4 pr-2 font-mono font-semibold tabular-nums text-slate-100">
                        {entry.port}
                      </td>
                      <td className="py-2 px-2 font-mono text-slate-200 whitespace-nowrap">
                        {entry.service}
                      </td>
                      <td className="py-2 px-2 font-mono text-slate-400 whitespace-nowrap">
                        {entry.key}
                      </td>
                      <td className="py-2 px-2 font-mono tabular-nums text-slate-400">
                        {entry.pairWith ? `UDP ${entry.pairWith}` : '—'}
                      </td>
                      <td className="py-2 px-2 text-slate-300">{entry.detail}</td>
                      <td className="py-2 pl-2 pr-4 text-right font-mono text-[11px]">
                        {isConflict ? (
                          <span className="text-rose-400 font-semibold">COLLISION</span>
                        ) : entry.active ? (
                          <span className="text-emerald-400">ACTIVE</span>
                        ) : (
                          <span className="text-slate-500">STANDBY</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
