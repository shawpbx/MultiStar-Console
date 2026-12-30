import { useEffect, useState } from 'react';
import {
  Activity,
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  Download,
  FileCode2,
  GitBranch,
  Network,
  Play,
  Radio,
  RotateCw,
  Server,
  Settings2,
  Sliders,
  Square,
  Terminal,
  Wifi,
  X,
} from 'lucide-react';
import type {
  CrossModeConfig,
  MmdvmConfig,
  NavTab,
  ServiceStatus,
  SetupSubTab,
  SystemUpdateStatus,
} from '../types';

interface SidebarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  status: ServiceStatus | null;
  config: MmdvmConfig | null;
  crossmode: CrossModeConfig | null;
  serviceBusy: boolean;
  onServiceAction: (action: 'start' | 'stop' | 'restart') => void;
  updateState: SystemUpdateStatus | null;
  updateBusy: boolean;
  onGitHubUpdate: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const PRIMARY_NAV_ITEMS: Array<{ id: 'live' | 'dgid' | 'crossmode' | 'beacon' | 'fleet'; label: string; icon: typeof Activity }> = [
  { id: 'live', label: 'Live Activity', icon: Activity },
  { id: 'dgid', label: 'DG-ID', icon: GitBranch },
  { id: 'crossmode', label: 'Cross-Mode', icon: ArrowLeftRight },
  { id: 'beacon', label: 'LAN Beacon', icon: Radio },
  { id: 'fleet', label: 'Fleet Control', icon: Network },
];

const SETUP_NAV_ITEMS: Array<{ id: SetupSubTab; label: string; icon: typeof Sliders }> = [
  { id: 'config', label: 'Configuration', icon: Sliders },
  { id: 'network', label: 'Networking', icon: Wifi },
  { id: 'service', label: 'Service', icon: Server },
  { id: 'logs', label: 'Raw Log', icon: Terminal },
  { id: 'install', label: 'Install & System', icon: FileCode2 },
];

function isSetupTab(tab: NavTab): tab is SetupSubTab {
  return (
    tab === 'config' ||
    tab === 'network' ||
    tab === 'service' ||
    tab === 'logs' ||
    tab === 'install'
  );
}

function formatUptime(seconds?: number): string {
  if (!seconds || seconds <= 0) return '0m 00s';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export function Sidebar({
  activeTab,
  onSelectTab,
  status,
  config,
  crossmode,
  serviceBusy,
  onServiceAction,
  updateState,
  updateBusy,
  onGitHubUpdate,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const inSetup = isSetupTab(activeTab);
  const [setupExpanded, setSetupExpanded] = useState<boolean>(inSetup);
  const [lastSetupTab, setLastSetupTab] = useState<SetupSubTab>('config');

  useEffect(() => {
    if (isSetupTab(activeTab)) {
      setSetupExpanded(true);
      setLastSetupTab(activeTab);
    }
  }, [activeTab]);

  const isRunning = Boolean(status?.running);
  const isTransmitting = Boolean(status?.activeTransmission);

  const activeCrossModes = crossmode
    ? (['ysf2dmr', 'dmr2ysf', 'ysf2p25', 'ysf2nxdn', 'dmr2nxdn'] as const)
        .filter((b) => crossmode.processes[b]?.running)
        .map((b) => b.toUpperCase())
    : [];

  const enabledModes = config
    ? [
        config.modes.dmr && 'DMR',
        config.modes.ysf && 'YSF',
        config.modes.dstar && 'D-Star',
        config.modes.p25 && 'P25',
        config.modes.nxdn && 'NXDN',
      ].filter(Boolean)
    : [];

  const statusText = !status
    ? 'Checking'
    : !isRunning
      ? 'Stopped'
      : isTransmitting
        ? 'Transmitting'
        : 'Running · Idle';

  const statusColorClass = !status
    ? 'text-slate-400'
    : !isRunning
      ? 'text-rose-400'
      : isTransmitting
        ? 'text-amber-400'
        : 'text-emerald-400';

  const dotColorClass = !status
    ? 'bg-slate-500'
    : !isRunning
      ? 'bg-rose-500'
      : isTransmitting
        ? 'bg-amber-400'
        : 'bg-emerald-500';

  const handleSetupClick = () => {
    if (!inSetup) {
      setSetupExpanded(true);
      onSelectTab(lastSetupTab);
    } else {
      setSetupExpanded((prev) => !prev);
    }
  };

  const sidebarContent = (
    <div className="flex h-full flex-col bg-[#0D121B] border-r border-[#1F2A3C]">
      {/* Brand header */}
      <div className="flex h-14 items-center justify-between px-5 border-b border-[#1F2A3C]">
        <button
          type="button"
          onClick={() => {
            onSelectTab('live');
            onCloseMobile();
          }}
          className="text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
        >
          <span className="text-base font-semibold tracking-tight text-slate-100 whitespace-nowrap">
            MultiStarConsole
          </span>
        </button>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="lg:hidden p-1.5 text-slate-400 hover:text-slate-100 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Primary navigation */}
      <nav aria-label="Primary navigation" className="px-3 py-4 space-y-1">
        {PRIMARY_NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                onSelectTab(item.id);
                onCloseMobile();
              }}
              className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-md transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                active
                  ? 'bg-[#162030] text-cyan-300'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-[#131A26]'
              }`}
            >
              <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-cyan-400' : 'text-slate-500'}`} />
              <span>{item.label}</span>
            </button>
          );
        })}

        {/* Setup parent tab with nested Configuration, Raw Log, and Install & System */}
        <div className="pt-0.5">
          <button
            type="button"
            onClick={handleSetupClick}
            aria-expanded={setupExpanded}
            className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 text-sm font-medium rounded-md transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
              inSetup
                ? 'bg-[#131C2B] text-cyan-300'
                : 'text-slate-400 hover:text-slate-100 hover:bg-[#131A26]'
            }`}
          >
            <span className="flex items-center gap-3">
              <Settings2 className={`h-4 w-4 shrink-0 ${inSetup ? 'text-cyan-400' : 'text-slate-500'}`} />
              <span>Setup</span>
            </span>
            {setupExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
            )}
          </button>

          {setupExpanded && (
            <div className="mt-1 ml-4 pl-2.5 border-l border-[#1F2A3C] space-y-0.5">
              {SETUP_NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onSelectTab(item.id);
                      onCloseMobile();
                    }}
                    className={`w-full flex items-center gap-2.5 px-2.5 py-2 text-[13px] font-medium rounded-md transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                      active
                        ? 'bg-[#162030] text-cyan-300'
                        : 'text-slate-400 hover:text-slate-100 hover:bg-[#131A26]'
                    }`}
                  >
                    <Icon className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-cyan-400' : 'text-slate-500'}`} />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </nav>

      {/* Station summary (unboxed metadata separated by hairline) */}
      <div className="mx-5 my-2 pt-4 border-t border-[#1F2A3C] space-y-3 text-xs">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-slate-500">Station</span>
          <span className="font-mono font-medium text-slate-200 tabular-nums">
            {config ? config.callsign : '—'}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-slate-500">DMR ID</span>
          <span className="font-mono text-slate-300 tabular-nums">
            {config ? (config.dmrIdSuffix ? `${config.dmrId}${config.dmrIdSuffix}` : config.dmrId) : '—'}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-slate-500">Frequency</span>
          <span className="font-mono text-slate-300 tabular-nums">
            {config ? `${(config.rxFrequency / 1_000_000).toFixed(4)} MHz` : '—'}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-slate-500">Modem</span>
          <span className="font-mono text-slate-300 truncate max-w-[130px]" title={config?.modem.uartPort || ''}>
            {config ? config.modem.uartPort : '—'}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-slate-500">Active Modes</span>
          <span className="text-slate-300 text-right truncate max-w-[130px]">
            {enabledModes.length > 0 ? enabledModes.join(' · ') : 'None'}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-slate-500">Cross-Mode</span>
          <span
            className={`text-right truncate max-w-[130px] font-mono ${
              activeCrossModes.length > 0 ? 'text-cyan-300' : 'text-slate-500'
            }`}
          >
            {activeCrossModes.length > 0 ? activeCrossModes.join(' · ') : 'Off'}
          </span>
        </div>
      </div>

      {/* Process Control via systemd */}
      <div className="mt-auto p-5 border-t border-[#1F2A3C] space-y-3.5">
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-400">MMDVMHost</span>
            <span className="font-mono text-slate-500 tabular-nums">
              {isRunning && status?.uptimeSeconds !== undefined ? formatUptime(status.uptimeSeconds) : 'Offline'}
            </span>
          </div>
          <div className="flex items-center gap-2 text-xs font-medium">
            <span
              className={`inline-block h-2 w-2 rounded-full shrink-0 ${dotColorClass}`}
              aria-hidden="true"
            />
            <span className={statusColorClass}>{statusText}</span>
          </div>
          {status?.mockMode && (
            <p className="text-[11px] text-slate-500 pt-0.5">
              Mock Mode active · systemd simulated
            </p>
          )}
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            disabled={serviceBusy || isRunning}
            onClick={() => onServiceAction('start')}
            className="flex items-center justify-center gap-1.5 py-2 px-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] hover:border-emerald-500/40 disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
          >
            <Play className="h-3 w-3 text-emerald-400 shrink-0" />
            <span>Start</span>
          </button>
          <button
            type="button"
            disabled={serviceBusy || !isRunning}
            onClick={() => onServiceAction('stop')}
            className="flex items-center justify-center gap-1.5 py-2 px-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] hover:border-rose-500/40 disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
          >
            <Square className="h-3 w-3 text-rose-400 shrink-0" />
            <span>Stop</span>
          </button>
          <button
            type="button"
            disabled={serviceBusy}
            onClick={() => onServiceAction('restart')}
            className="flex items-center justify-center gap-1.5 py-2 px-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] hover:border-cyan-500/40 disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
          >
            <RotateCw className={`h-3 w-3 text-cyan-400 shrink-0 ${serviceBusy ? 'animate-spin' : ''}`} />
            <span>Restart</span>
          </button>
        </div>

        {/* GitHub Update (Left Lower Panel) */}
        <div className="pt-3 border-t border-[#1F2A3C] space-y-2">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-slate-500">GitHub</span>
            <span className="font-mono text-slate-400 truncate max-w-[140px]">
              {updateState?.currentCommit ? `rev ${updateState.currentCommit}` : 'shawpbx/MultiStar-Console'}
            </span>
          </div>
          <button
            type="button"
            disabled={updateBusy}
            onClick={onGitHubUpdate}
            className="w-full flex items-center justify-center gap-2 py-2 px-3 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] hover:border-cyan-500/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
          >
            {updateBusy ? (
              <RotateCw className="h-3.5 w-3.5 text-cyan-400 shrink-0 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
            )}
            <span>{updateBusy ? 'Updating from GitHub...' : 'GitHub Update'}</span>
          </button>
          {updateState?.message && (updateBusy || updateState.status === 'error' || updateState.status === 'completed') && (
            <p
              className={`text-[11px] leading-snug ${
                updateState.status === 'error'
                  ? 'text-rose-400'
                  : updateState.status === 'completed'
                    ? 'text-emerald-400'
                    : 'text-slate-400'
              }`}
            >
              {updateState.message}
            </p>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 h-screen sticky top-0">
        {sidebarContent}
      </aside>

      {/* Mobile slide-over drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/65"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative w-64 max-w-[82vw] h-full z-10">
            {sidebarContent}
          </aside>
        </div>
      )}
    </>
  );
}
