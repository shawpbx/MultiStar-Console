import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Server,
  Square,
} from 'lucide-react';
import type {
  ManagedServiceItem,
  ServiceStatus,
  ServicesOverviewResponse,
} from '../types';
import { apiFetch } from '../lib/authFetch';

interface ServiceControlViewProps {
  onNotify: (tone: 'success' | 'error', text: string) => void;
  onMmdvmStatusChange?: (status: ServiceStatus) => void;
}

type StatusFilter = 'all' | 'running' | 'stopped';
type PowerAction = 'reboot' | 'shutdown';

function formatDuration(seconds?: number | null): string {
  if (seconds === null || seconds === undefined || seconds < 0) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (days > 0) return `${days}d ${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  return `${minutes}m ${String(secs).padStart(2, '0')}s`;
}

export function ServiceControlView({
  onNotify,
  onMmdvmStatusChange,
}: ServiceControlViewProps) {
  const [overview, setOverview] = useState<ServicesOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [busyUnits, setBusyUnits] = useState<Record<string, 'start' | 'stop' | 'restart'>>({});
  const [confirmPower, setConfirmPower] = useState<PowerAction | null>(null);
  const [powerBusy, setPowerBusy] = useState(false);
  const [powerNotice, setPowerNotice] = useState<{ action: PowerAction; text: string } | null>(null);

  const fetchOverview = useCallback(
    async (silent = false) => {
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      try {
        const res = await apiFetch('/api/services');
        if (!res.ok) throw new Error(`HTTP ${res.status}: Unable to load services`);
        const data: ServicesOverviewResponse = await res.json();
        setOverview(data);
      } catch (err) {
        onNotify('error', err instanceof Error ? err.message : 'Failed to load service list');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    void fetchOverview(false);
    const timer = window.setInterval(() => {
      void fetchOverview(true);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [fetchOverview]);

  const handleControl = async (
    service: ManagedServiceItem,
    action: 'start' | 'stop' | 'restart',
  ) => {
    setBusyUnits((prev) => ({ ...prev, [service.unit]: action }));
    try {
      const res = await apiFetch(
        `/api/services/${encodeURIComponent(service.unit)}/${action}`,
        { method: 'POST' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || `Failed to ${action} ${service.name}`);
      }
      if (data.overview) {
        setOverview(data.overview);
      } else {
        await fetchOverview(true);
      }
      if (data.mmdvmStatus && onMmdvmStatusChange) {
        onMmdvmStatusChange(data.mmdvmStatus as ServiceStatus);
      }
      const verb = action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'restarted';
      onNotify('success', `${service.name} ${verb}.`);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : `Unable to ${action} ${service.name}`,
      );
    } finally {
      setBusyUnits((prev) => {
        const next = { ...prev };
        delete next[service.unit];
        return next;
      });
    }
  };

  const handleConfirmPower = async () => {
    if (!confirmPower || powerBusy) return;
    const action = confirmPower;
    setPowerBusy(true);
    try {
      const res = await apiFetch(`/api/system/power/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || `Failed to ${action} host`);
      }
      const message =
        data.message ||
        (action === 'reboot'
          ? 'Host reboot initiated.'
          : 'Host shutdown initiated.');
      setPowerNotice({ action, text: message });
      onNotify('success', message);
      setConfirmPower(null);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : `Unable to ${action} host`);
    } finally {
      setPowerBusy(false);
    }
  };

  const services = overview?.services ?? [];
  const runningCount = useMemo(() => services.filter((s) => s.running).length, [services]);
  const stoppedCount = services.length - runningCount;

  const filteredServices = useMemo(() => {
    if (filter === 'running') return services.filter((s) => s.running);
    if (filter === 'stopped') return services.filter((s) => !s.running);
    return services;
  }, [services, filter]);

  const primaryServices = useMemo(
    () => filteredServices.filter((s) => s.category === 'core' || s.category === 'gateway'),
    [filteredServices],
  );
  const secondaryServices = useMemo(
    () => filteredServices.filter((s) => s.category === 'display' || s.category === 'bridge'),
    [filteredServices],
  );

  const renderServiceRow = (svc: ManagedServiceItem) => {
    const busyAction = busyUnits[svc.unit];
    const isBusy = Boolean(busyAction);
    const unavailable = svc.state === 'UNAVAILABLE' || !svc.installed;

    const dotClass = svc.running
      ? 'bg-emerald-500'
      : unavailable
        ? 'bg-amber-500'
        : 'bg-slate-600';
    const stateTextClass = svc.running
      ? 'text-emerald-400'
      : unavailable
        ? 'text-amber-400'
        : 'text-slate-400';

    return (
      <div
        key={svc.unit}
        className="flex flex-col md:flex-row md:items-center justify-between gap-3 px-4 py-3.5 border-b border-[#1A2434] last:border-b-0 hover:bg-[#111927]/70 transition-colors"
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span
              className={`inline-block h-2 w-2 rounded-full shrink-0 ${dotClass}`}
              aria-hidden="true"
            />
            <span className="text-sm font-semibold text-slate-100">{svc.name}</span>
            <span className="font-mono text-[11px] text-slate-500">{svc.unit}</span>
          </div>
          <p className="text-xs text-slate-400 pl-4">{svc.description}</p>
        </div>

        <div className="flex flex-wrap items-center justify-between md:justify-end gap-4 pl-4 md:pl-0">
          <div className="flex items-center gap-4 text-xs">
            <div className="min-w-[84px]">
              <div className={`font-medium ${stateTextClass}`}>
                {svc.running ? 'Running' : unavailable ? 'Unavailable' : 'Stopped'}
              </div>
              <div className="font-mono text-[11px] text-slate-500 tabular-nums">
                {svc.running
                  ? svc.uptimeSeconds !== null
                    ? `Up ${formatDuration(svc.uptimeSeconds)}`
                    : svc.subState || 'active'
                  : svc.enabledOnBoot === true
                    ? 'Boot: Auto'
                    : svc.enabledOnBoot === false
                      ? 'Boot: Manual'
                      : 'Not installed'}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={isBusy || svc.running || unavailable}
              onClick={() => void handleControl(svc, 'start')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] hover:border-emerald-500/45 disabled:opacity-35 disabled:cursor-not-allowed transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
            >
              <Play className="h-3 w-3 text-emerald-400 shrink-0" />
              <span>{busyAction === 'start' ? 'Starting...' : 'Start'}</span>
            </button>
            <button
              type="button"
              disabled={isBusy || !svc.running || unavailable}
              onClick={() => void handleControl(svc, 'stop')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] hover:border-rose-500/45 disabled:opacity-35 disabled:cursor-not-allowed transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
            >
              <Square className="h-3 w-3 text-rose-400 shrink-0" />
              <span>{busyAction === 'stop' ? 'Stopping...' : 'Stop'}</span>
            </button>
            <button
              type="button"
              disabled={isBusy || unavailable}
              onClick={() => void handleControl(svc, 'restart')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] hover:border-cyan-500/45 disabled:opacity-35 disabled:cursor-not-allowed transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
            >
              <RotateCw
                className={`h-3 w-3 text-cyan-400 shrink-0 ${
                  busyAction === 'restart' ? 'animate-spin' : ''
                }`}
              />
              <span>{busyAction === 'restart' ? 'Restarting...' : 'Restart'}</span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Top host summary & filter bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[#1F2A3C]">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
          <div className="flex items-center gap-2 text-slate-200 font-medium">
            <Server className="h-4 w-4 text-cyan-400 shrink-0" />
            <span className="font-mono">{overview?.hostname || '—'}</span>
            {overview?.platform && (
              <span className="text-slate-500 font-mono">({overview.platform})</span>
            )}
          </div>
          <div className="flex items-center gap-4 text-slate-400">
            <span>
              <strong className="font-mono text-emerald-400 tabular-nums">{runningCount}</strong>{' '}
              running
            </span>
            <span>
              <strong className="font-mono text-slate-300 tabular-nums">{stoppedCount}</strong>{' '}
              stopped
            </span>
            <span>
              Host uptime:{' '}
              <strong className="font-mono text-slate-200 tabular-nums">
                {formatDuration(overview?.hostUptimeSeconds)}
              </strong>
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <div
            role="group"
            aria-label="Filter services"
            className="inline-flex items-center p-0.5 bg-[#111722] border border-[#1F2A3C] rounded-md text-xs"
          >
            {(['all', 'running', 'stopped'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setFilter(mode)}
                className={`px-2.5 py-1 rounded font-medium capitalize transition-colors ${
                  filter === mode
                    ? 'bg-[#1D283A] text-cyan-300'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void fetchOverview(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] hover:border-cyan-500/40 disabled:opacity-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-cyan-400 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {powerNotice && (
        <div
          role="status"
          className={`px-4 py-3 rounded-lg border text-xs flex items-center justify-between gap-3 ${
            powerNotice.action === 'shutdown'
              ? 'bg-rose-950/35 border-rose-500/40 text-rose-200'
              : 'bg-amber-950/35 border-amber-500/40 text-amber-200'
          }`}
        >
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{powerNotice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setPowerNotice(null)}
            className="text-slate-300 hover:text-white shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Primary Radio & Gateway Services */}
      <section className="rounded-lg border border-[#1F2A3C] bg-[#0D121B] overflow-hidden">
        <div className="px-4 py-3 border-b border-[#1F2A3C] flex items-center justify-between bg-[#101723]">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Core &amp; Gateway Services</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Start, stop, or restart MMDVMHost and digital voice gateways managed by systemd.
            </p>
          </div>
          {overview?.mockMode && (
            <span className="text-[11px] font-mono text-slate-500">Mock Mode</span>
          )}
        </div>

        {loading && !overview ? (
          <div className="px-4 py-8 text-center text-xs text-slate-400">
            Checking systemd service states...
          </div>
        ) : primaryServices.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            No core or gateway services match the "{filter}" filter.
          </div>
        ) : (
          <div>{primaryServices.map(renderServiceRow)}</div>
        )}
      </section>

      {/* Display & Cross-Mode Bridge Services */}
      <section className="rounded-lg border border-[#1F2A3C] bg-[#0D121B] overflow-hidden">
        <div className="px-4 py-3 border-b border-[#1F2A3C] bg-[#101723]">
          <h3 className="text-sm font-semibold text-slate-100">Display &amp; Cross-Mode Bridges</h3>
          <p className="text-xs text-slate-400 mt-0.5">
            OLED display daemon, global cross-mode bridges, and configured DG-ID bridge instances.
          </p>
        </div>

        {loading && !overview ? (
          <div className="px-4 py-8 text-center text-xs text-slate-400">
            Checking bridge services...
          </div>
        ) : secondaryServices.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            No display or bridge services match the "{filter}" filter.
          </div>
        ) : (
          <div>{secondaryServices.map(renderServiceRow)}</div>
        )}
      </section>

      {/* Host Power Controls: Reboot & Shutdown */}
      <section className="rounded-lg border border-[#2B2229] bg-[#0D121B] overflow-hidden">
        <div className="px-4 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Power className="h-4 w-4 text-rose-400 shrink-0" />
              <span>Host Power Control</span>
            </h3>
            <p className="text-xs text-slate-400">
              Cleanly reboot or power off{' '}
              <span className="font-mono text-slate-300">{overview?.hostname || 'this node'}</span>.
              Active RF links and the web console will disconnect until the system starts back up.
            </p>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              disabled={powerBusy}
              onClick={() => setConfirmPower('reboot')}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md border border-amber-500/40 bg-amber-950/30 text-amber-200 hover:bg-amber-950/55 hover:border-amber-400/60 disabled:opacity-40 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              <RotateCcw className="h-3.5 w-3.5 text-amber-400 shrink-0" />
              <span>Reboot</span>
            </button>
            <button
              type="button"
              disabled={powerBusy}
              onClick={() => setConfirmPower('shutdown')}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md border border-rose-500/45 bg-rose-950/35 text-rose-200 hover:bg-rose-950/60 hover:border-rose-400/70 disabled:opacity-40 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
            >
              <Power className="h-3.5 w-3.5 text-rose-400 shrink-0" />
              <span>Shutdown</span>
            </button>
          </div>
        </div>
      </section>

      {/* Confirmation Modal (iframe-safe, never window.confirm) */}
      {confirmPower && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="power-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-[2px]"
        >
          <div className="w-full max-w-md rounded-lg border border-[#243247] bg-[#0F1623] shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1F2A3C] flex items-center gap-2.5">
              <AlertTriangle
                className={`h-5 w-5 shrink-0 ${
                  confirmPower === 'shutdown' ? 'text-rose-400' : 'text-amber-400'
                }`}
              />
              <h4 id="power-confirm-title" className="text-sm font-semibold text-slate-100">
                {confirmPower === 'reboot' ? 'Confirm Host Reboot' : 'Confirm Host Shutdown'}
              </h4>
            </div>
            <div className="px-5 py-4 text-xs text-slate-300 leading-relaxed space-y-2">
              {confirmPower === 'reboot' ? (
                <p>
                  This will immediately reboot{' '}
                  <strong className="font-mono text-slate-100">
                    {overview?.hostname || 'the host'}
                  </strong>{' '}
                  via <code className="font-mono text-amber-300">systemctl reboot</code>. The web
                  console will become unreachable for roughly 30–60 seconds while Linux restarts.
                </p>
              ) : (
                <p>
                  This will cleanly power off{' '}
                  <strong className="font-mono text-slate-100">
                    {overview?.hostname || 'the host'}
                  </strong>{' '}
                  via <code className="font-mono text-rose-300">systemctl poweroff</code>. You will
                  need to physically cycle power to turn the node back on.
                </p>
              )}
              {overview?.mockMode && (
                <p className="text-[11px] text-slate-400">
                  Mock Mode is active — this action will be simulated safely without powering off
                  the host.
                </p>
              )}
            </div>
            <div className="px-5 py-3.5 border-t border-[#1F2A3C] bg-[#0B1019] flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={powerBusy}
                onClick={() => setConfirmPower(null)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-300 hover:text-white hover:bg-[#1B2536] transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={powerBusy}
                onClick={() => void handleConfirmPower()}
                className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-md border transition-colors ${
                  confirmPower === 'shutdown'
                    ? 'border-rose-500/60 bg-rose-600 text-white hover:bg-rose-500'
                    : 'border-amber-500/60 bg-amber-600 text-slate-950 hover:bg-amber-500'
                }`}
              >
                {powerBusy
                  ? confirmPower === 'reboot'
                    ? 'Rebooting...'
                    : 'Shutting down...'
                  : confirmPower === 'reboot'
                    ? 'Reboot Now'
                    : 'Shutdown Now'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
