import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Link2,
  Network,
  Play,
  Radio,
  RefreshCw,
  RotateCw,
  Send,
  Shield,
  Sliders,
  Square,
  Unlink,
  UploadCloud,
} from 'lucide-react';
import type {
  AgentPermissions,
  DigitalModeId,
  FleetCommandType,
  FleetRole,
  FleetStatusResponse,
  RegisteredAgent,
} from '../types';
import { FleetPairingPanel } from './FleetPairingPanel';
import { apiFetch } from '../lib/authFetch';

interface FleetControlViewProps {
  onNotify: (tone: 'success' | 'error', text: string) => void;
}

type FleetSubTab = 'control' | 'pairing';

const MODE_LABELS: Array<{ id: DigitalModeId; label: string; placeholder: string }> = [
  { id: 'dmr', label: 'DMR', placeholder: 'TG e.g. 91 or 3100' },
  { id: 'ysf', label: 'YSF', placeholder: 'Room e.g. US-AmericaLink' },
  { id: 'dstar', label: 'D-Star', placeholder: 'Reflector e.g. REF030C' },
  { id: 'p25', label: 'P25', placeholder: 'TG e.g. 10200' },
  { id: 'nxdn', label: 'NXDN', placeholder: 'TG e.g. 65000' },
];

function formatRelativeTime(iso: string | null): string {
  if (!iso) return 'Never';
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(diffSec)) return 'Never';
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  return `${Math.floor(diffSec / 3600)}h ago`;
}

function formatFreqMhz(hz?: number): string {
  if (!hz || !Number.isFinite(hz)) return '—';
  return `${(hz / 1_000_000).toFixed(4)} MHz`;
}

function commandStatusColor(status: string): string {
  if (status === 'completed') return 'text-emerald-400';
  if (status === 'dispatched') return 'text-cyan-400';
  if (status === 'queued') return 'text-amber-300';
  if (status === 'rejected') return 'text-amber-400';
  return 'text-rose-400';
}

export function FleetControlView({ onNotify }: FleetControlViewProps) {
  const [subTab, setSubTab] = useState<FleetSubTab>('control');
  const [fleet, setFleet] = useState<FleetStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);

  // Remote TG link form inside selected Agent workspace
  const [remoteTgMode, setRemoteTgMode] = useState<DigitalModeId>('dmr');
  const [remoteTgTarget, setRemoteTgTarget] = useState('91');
  const [remoteDmrSlot, setRemoteDmrSlot] = useState<1 | 2>(2);

  // Local Agent permissions draft
  const [permDraft, setPermDraft] = useState<AgentPermissions>({
    allowServiceControl: true,
    allowTgControl: true,
    allowConfigPush: false,
  });

  const fetchFleet = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiFetch('/api/fleet/status');
      if (!res.ok) throw new Error('Unable to load fleet status');
      const data: FleetStatusResponse = await res.json();
      setFleet(data);
      setPermDraft(data.agent.permissions);
      setSelectedAgentId((prev) => {
        if (prev && data.controller.agents.some((a) => a.id === prev)) return prev;
        return data.controller.agents[0]?.id ?? null;
      });
    } catch (err) {
      if (!silent) {
        onNotify('error', err instanceof Error ? err.message : 'Unable to load fleet status');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void fetchFleet();
    const timer = window.setInterval(() => {
      void fetchFleet(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [fetchFleet]);

  const handleSetRole = async (role: FleetRole) => {
    setBusy(true);
    try {
      const res = await apiFetch('/api/fleet/role', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to switch role');
      if (data.fleet) setFleet(data.fleet);
      onNotify('success', `Host role set to ${role.toUpperCase()}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to switch role');
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterAgent = async (name: string, notes: string) => {
    setBusy(true);
    try {
      const res = await apiFetch('/api/fleet/controller/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, notes }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to register Agent');
      if (data.fleet) setFleet(data.fleet);
      if (data.agentId) setSelectedAgentId(data.agentId);
      onNotify('success', `Registered Agent "${name}". Copy the one-time token.`);
      return { agentName: String(data.agentName || name), token: String(data.token || '') };
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to register Agent');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleRotateToken = async (agentId: string) => {
    setBusy(true);
    try {
      const res = await apiFetch(`/api/fleet/controller/agents/${agentId}/rotate-token`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to rotate token');
      if (data.fleet) setFleet(data.fleet);
      onNotify('success', `Rotated pairing token for ${data.agentName}.`);
      return { agentName: String(data.agentName || ''), token: String(data.token || '') };
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to rotate token');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAgent = async (agentId: string) => {
    setBusy(true);
    try {
      const res = await apiFetch(`/api/fleet/controller/agents/${agentId}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to remove Agent');
      if (data.fleet) setFleet(data.fleet);
      onNotify('success', 'Removed Agent from fleet.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to remove Agent');
    } finally {
      setBusy(false);
    }
  };

  const handleQueueCommand = async (
    agentId: string,
    type: FleetCommandType,
    payload: Record<string, unknown> = {},
  ) => {
    setBusy(true);
    try {
      const res = await apiFetch(`/api/fleet/controller/agents/${agentId}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, payload }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to queue command');
      if (data.fleet) setFleet(data.fleet);
      onNotify('success', `Queued ${type} command for Agent pull on next check-in.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to queue command');
    } finally {
      setBusy(false);
    }
  };

  const handleSimulateCheckIn = async (agentId: string) => {
    setBusy(true);
    try {
      const res = await apiFetch(`/api/fleet/controller/agents/${agentId}/simulate-checkin`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Simulated check-in failed');
      if (data.fleet) setFleet(data.fleet);
      onNotify(
        'success',
        data.processedCommands > 0
          ? `Simulated Agent Push/Pull: processed ${data.processedCommands} queued command(s).`
          : 'Simulated Agent heartbeat & telemetry push received.',
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Simulated check-in failed');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAgentConfig = async (payload: {
    controllerUrl?: string;
    agentName?: string;
    token?: string;
    clearToken?: boolean;
    pollIntervalSec?: number;
    permissions?: AgentPermissions;
  }) => {
    setBusy(true);
    try {
      const res = await apiFetch('/api/fleet/agent/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to save Agent settings');
      if (data.fleet) setFleet(data.fleet);
      onNotify('success', 'Saved Agent Push/Pull configuration.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to save Agent settings');
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setBusy(true);
    try {
      const res = await apiFetch('/api/fleet/agent/sync-now', { method: 'POST' });
      const data = await res.json();
      if (data.fleet) setFleet(data.fleet);
      if (!res.ok) throw new Error(data.detail || 'Push/Pull sync failed');
      onNotify(
        'success',
        data.pulledCount > 0
          ? `Push/Pull succeeded · executed ${data.pulledCount} pulled command(s).`
          : 'Push/Pull heartbeat succeeded.',
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Push/Pull sync failed');
    } finally {
      setBusy(false);
    }
  };

  const filteredAgents = useMemo(() => {
    if (!fleet) return [] as RegisteredAgent[];
    const q = filterText.trim().toLowerCase();
    if (!q) return fleet.controller.agents;
    return fleet.controller.agents.filter((a) => {
      const callsign = a.telemetry?.callsign?.toLowerCase() || '';
      const host = a.telemetry?.hostname?.toLowerCase() || '';
      return a.name.toLowerCase().includes(q) || callsign.includes(q) || host.includes(q);
    });
  }, [fleet, filterText]);

  const selectedAgent = useMemo(() => {
    if (!fleet || !selectedAgentId) return null;
    return fleet.controller.agents.find((a) => a.id === selectedAgentId) ?? null;
  }, [fleet, selectedAgentId]);

  const selectedAgentCommands = useMemo(() => {
    if (!fleet || !selectedAgent) return [];
    return fleet.controller.commands.filter((c) => c.agentId === selectedAgent.id).slice(0, 12);
  }, [fleet, selectedAgent]);

  if (loading && !fleet) {
    return (
      <div className="bg-[#111722] border border-[#1F2A3C] rounded-lg p-8 text-center text-sm text-slate-400">
        Loading Controller-Agent fleet state...
      </div>
    );
  }

  if (!fleet) return null;

  const onlineCount = fleet.controller.agents.filter((a) => a.online).length;
  const activeModeMeta = MODE_LABELS.find((m) => m.id === remoteTgMode) || MODE_LABELS[0];

  return (
    <div className="space-y-6">
      {/* Header + Sub-tabs matching Setup bar & reference two-subtab structure */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-[#1F2A3C]">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-slate-100">Controller-Agent Fleet</h2>
            <span className="text-xs font-mono text-slate-400">
              · Role:{' '}
              <span className={fleet.role === 'standalone' ? 'text-slate-300' : 'text-cyan-300'}>
                {fleet.role.toUpperCase()}
              </span>
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            Outbound HTTP/HTTPS Push/Pull telemetry &amp; remote command queue — no inbound firewall ports required on Agents.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <div
            role="tablist"
            aria-label="Fleet sections"
            className="inline-flex items-center gap-1 p-1 bg-[#111722] border border-[#1F2A3C] rounded-lg"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'control'}
              onClick={() => setSubTab('control')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                subTab === 'control' ? 'bg-[#1D283A] text-cyan-300' : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              <Network className="h-3.5 w-3.5 shrink-0" />
              <span>Fleet Control</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'pairing'}
              onClick={() => setSubTab('pairing')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                subTab === 'pairing' ? 'bg-[#1D283A] text-cyan-300' : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              <Sliders className="h-3.5 w-3.5 shrink-0" />
              <span>Role &amp; Pairing</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => void fetchFleet()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] whitespace-nowrap shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {subTab === 'pairing' ? (
        <FleetPairingPanel
          fleet={fleet}
          busy={busy}
          onSetRole={handleSetRole}
          onRegisterAgent={handleRegisterAgent}
          onRotateToken={handleRotateToken}
          onDeleteAgent={handleDeleteAgent}
          onSaveAgentConfig={handleSaveAgentConfig}
          onSyncNow={handleSyncNow}
        />
      ) : (
        <div className="space-y-6">
          {/* STANDALONE MODE PROMPT */}
          {fleet.role === 'standalone' && (
            <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg p-6">
              <div className="max-w-2xl space-y-3">
                <h3 className="text-sm font-semibold text-slate-100">
                  This node is currently running in Standalone mode
                </h3>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Enable the <strong className="text-slate-200">Controller-Agent Push/Pull</strong> architecture to monitor and control multiple MultiStarConsole hotspots from one dashboard. Remote Raspberry Pi Agents push live MMDVM telemetry and pull queued commands over outbound HTTP/HTTPS without opening inbound firewall ports.
                </p>
                <div className="flex flex-wrap items-center gap-2.5 pt-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      await handleSetRole('controller');
                      setSubTab('pairing');
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-md bg-cyan-600 hover:bg-cyan-500 text-slate-950 whitespace-nowrap shrink-0"
                  >
                    Configure as Controller
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      await handleSetRole('agent');
                      setSubTab('pairing');
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] whitespace-nowrap shrink-0"
                  >
                    Configure as Remote Agent
                  </button>
                </div>
              </div>
            </section>
          )}

          {/* CONTROLLER FLEET VIEW */}
          {fleet.role === 'controller' && (
            <>
              <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-hidden">
                <div className="px-5 py-3.5 border-b border-[#1F2A3C] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div className="text-xs text-slate-400 tabular-nums">
                    <span className="text-sm font-semibold text-slate-100 mr-2">Managed Agents</span>
                    <span>
                      {onlineCount} online · {fleet.controller.agents.length} paired
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={filterText}
                      onChange={(e) => setFilterText(e.target.value)}
                      placeholder="Filter agent, callsign, host..."
                      className="px-3 py-1.5 text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500 w-56"
                    />
                    <button
                      type="button"
                      onClick={() => setSubTab('pairing')}
                      className="px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-cyan-300 hover:bg-[#1B2536] whitespace-nowrap shrink-0"
                    >
                      + Register Agent
                    </button>
                  </div>
                </div>

                {filteredAgents.length === 0 ? (
                  <div className="px-5 py-10 text-center text-xs text-slate-400">
                    {fleet.controller.agents.length === 0
                      ? 'No Agents paired yet. Open Role & Pairing to register your first remote hotspot.'
                      : 'No Agents match the current filter.'}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[#1F2A3C] text-[11px] uppercase tracking-wider text-slate-500 bg-[#0D121B]">
                          <th className="px-5 py-2.5 font-medium">Agent Node</th>
                          <th className="px-4 py-2.5 font-medium">Station &amp; RF</th>
                          <th className="px-4 py-2.5 font-medium">MMDVMHost</th>
                          <th className="px-4 py-2.5 font-medium">Push/Pull Sync</th>
                          <th className="px-4 py-2.5 font-medium text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1A2434]">
                        {filteredAgents.map((agent) => {
                          const selected = agent.id === selectedAgent?.id;
                          const tel = agent.telemetry;
                          return (
                            <tr
                              key={agent.id}
                              onClick={() => setSelectedAgentId(agent.id)}
                              className={`cursor-pointer transition-colors ${
                                selected ? 'bg-[#162030]/75' : 'hover:bg-[#141C29]/60'
                              }`}
                            >
                              <td className="px-5 py-3">
                                <div className="font-semibold text-slate-100">{agent.name}</div>
                                <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                                  {tel ? `${tel.hostname} · ${tel.platform}` : agent.notes || 'Awaiting first check-in'}
                                </div>
                              </td>
                              <td className="px-4 py-3 font-mono tabular-nums">
                                {tel ? (
                                  <div>
                                    <span className="text-slate-100 font-medium">{tel.callsign}</span>
                                    <span className="text-slate-500"> · {formatFreqMhz(tel.rxFrequency)}</span>
                                    <div className="text-[11px] text-slate-400 font-sans mt-0.5">
                                      {tel.activeModes.length > 0 ? tel.activeModes.join(' · ') : 'No modes'}
                                    </div>
                                  </div>
                                ) : (
                                  <span className="text-slate-500">—</span>
                                )}
                              </td>
                              <td className="px-4 py-3">
                                {tel ? (
                                  <span className="inline-flex items-center gap-1.5 font-medium">
                                    <span
                                      className={`h-2 w-2 rounded-full ${
                                        tel.serviceRunning ? 'bg-emerald-400' : 'bg-rose-500'
                                      }`}
                                    />
                                    <span className={tel.serviceRunning ? 'text-emerald-300' : 'text-rose-300'}>
                                      {tel.serviceRunning ? 'Running' : 'Stopped'}
                                    </span>
                                  </span>
                                ) : (
                                  <span className="text-slate-500">Unknown</span>
                                )}
                              </td>
                              <td className="px-4 py-3 tabular-nums">
                                <div className="inline-flex items-center gap-1.5">
                                  <span
                                    className={`h-2 w-2 rounded-full ${
                                      agent.online ? 'bg-emerald-400' : 'bg-slate-500'
                                    }`}
                                  />
                                  <span className={agent.online ? 'text-slate-100' : 'text-slate-400'}>
                                    {agent.online ? 'Online' : 'Offline'}
                                  </span>
                                  <span className="text-slate-500">· {formatRelativeTime(agent.lastSeenAt)}</span>
                                </div>
                                {agent.queuedCommandCount > 0 && (
                                  <div className="text-[11px] text-amber-300 mt-0.5">
                                    {agent.queuedCommandCount} command(s) pending pull
                                  </div>
                                )}
                              </td>
                              <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                                <div className="flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleQueueCommand(agent.id, 'ping')}
                                    className="px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] whitespace-nowrap shrink-0"
                                  >
                                    Ping
                                  </button>
                                  {fleet.mockMode && (
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void handleSimulateCheckIn(agent.id)}
                                      className="px-2.5 py-1.5 text-xs font-medium rounded-md border border-cyan-500/40 bg-cyan-950/30 text-cyan-300 hover:bg-cyan-900/40 whitespace-nowrap shrink-0"
                                    >
                                      Simulate Sync
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* Selected Agent Workspace: Telemetry + Pull Command Dispatch */}
              {selectedAgent && (
                <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
                  {/* Left: Remote Telemetry & Active TG Links */}
                  <section className="xl:col-span-7 bg-[#111722] border border-[#1F2A3C] rounded-lg p-5 space-y-5">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#1F2A3C]">
                      <div>
                        <h3 className="text-sm font-semibold text-slate-100">
                          Remote Telemetry · {selectedAgent.name}
                        </h3>
                        <p className="text-xs text-slate-400 mt-0.5">
                          {selectedAgent.telemetry
                            ? `Captured ${formatRelativeTime(selectedAgent.telemetry.capturedAt)} · Modem ${selectedAgent.telemetry.uartPort} · Display ${selectedAgent.telemetry.display}`
                            : 'Waiting for Agent to push its first telemetry snapshot.'}
                        </p>
                      </div>
                      {fleet.mockMode && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleSimulateCheckIn(selectedAgent.id)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-cyan-500/40 bg-cyan-950/30 text-cyan-300 hover:bg-cyan-900/40 whitespace-nowrap shrink-0"
                        >
                          <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                          <span>Run Simulated Agent Push/Pull</span>
                        </button>
                      )}
                    </div>

                    {selectedAgent.telemetry ? (
                      <>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
                          <div>
                            <div className="text-slate-500">Callsign / DMR ID</div>
                            <div className="font-mono text-slate-100 font-medium mt-1 tabular-nums">
                              {selectedAgent.telemetry.callsign} · {selectedAgent.telemetry.dmrId}
                            </div>
                          </div>
                          <div>
                            <div className="text-slate-500">Frequency</div>
                            <div className="font-mono text-slate-200 mt-1 tabular-nums">
                              {formatFreqMhz(selectedAgent.telemetry.rxFrequency)}
                            </div>
                          </div>
                          <div>
                            <div className="text-slate-500">MMDVMHost</div>
                            <div
                              className={`font-medium mt-1 ${
                                selectedAgent.telemetry.serviceRunning ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {selectedAgent.telemetry.serviceState}
                            </div>
                          </div>
                          <div>
                            <div className="text-slate-500">Remote Permissions</div>
                            <div className="text-slate-300 mt-1">
                              {[
                                selectedAgent.telemetry.permissions.allowServiceControl && 'Service',
                                selectedAgent.telemetry.permissions.allowTgControl && 'TG',
                                selectedAgent.telemetry.permissions.allowConfigPush && 'Config',
                              ]
                                .filter(Boolean)
                                .join(' · ') || 'Read-only'}
                            </div>
                          </div>
                        </div>

                        {/* Linked TGs reported by Agent */}
                        <div className="pt-4 border-t border-[#1F2A3C]">
                          <div className="text-xs font-medium text-slate-300 mb-2.5 flex items-center gap-1.5">
                            <Radio className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                            <span>Reported Mode Connections</span>
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
                            {MODE_LABELS.map((m) => {
                              const conn = selectedAgent.telemetry?.connections?.[m.id];
                              return (
                                <div
                                  key={m.id}
                                  className="bg-[#0D121B] border border-[#1F2A3C] rounded-md px-3 py-2"
                                >
                                  <div className="text-[11px] text-slate-500 flex items-center justify-between">
                                    <span>{m.label}</span>
                                    {m.id === 'dmr' && conn?.slot ? (
                                      <span className="font-mono">TS{conn.slot}</span>
                                    ) : null}
                                  </div>
                                  <div
                                    className={`font-mono truncate mt-1 ${
                                      conn?.connected ? 'text-cyan-300' : 'text-slate-500'
                                    }`}
                                    title={conn?.target || 'Unlinked'}
                                  >
                                    {conn?.connected ? conn.target : 'Unlinked'}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>

                        {/* Recent Last Heard pushed by Agent */}
                        <div className="pt-4 border-t border-[#1F2A3C]">
                          <div className="text-xs font-medium text-slate-300 mb-2 flex items-center gap-1.5">
                            <Activity className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                            <span>Latest Heard on Agent</span>
                          </div>
                          {selectedAgent.telemetry.recentHeard.length === 0 ? (
                            <p className="text-xs text-slate-500">No recent transmissions reported.</p>
                          ) : (
                            <div className="divide-y divide-[#1A2434] text-xs font-mono">
                              {selectedAgent.telemetry.recentHeard.slice(0, 5).map((item) => (
                                <div key={item.id} className="py-1.5 flex items-center justify-between gap-3">
                                  <div className="truncate">
                                    <span className="text-slate-100 font-semibold">{item.callsign}</span>
                                    <span className="text-slate-500"> → {item.target}</span>
                                  </div>
                                  <div className="text-slate-400 shrink-0 tabular-nums">
                                    {item.modeGroup} · {item.source}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </>
                    ) : (
                      <div className="py-8 text-center text-xs text-slate-400">
                        Configure this Agent&apos;s pairing token on the remote Pi, or click{' '}
                        <span className="text-cyan-300">Run Simulated Agent Push/Pull</span> above in preview mode.
                      </div>
                    )}
                  </section>

                  {/* Right: Queue Remote Commands (Pulled by Agent) */}
                  <section className="xl:col-span-5 bg-[#111722] border border-[#1F2A3C] rounded-lg p-5 space-y-5">
                    <div className="pb-3 border-b border-[#1F2A3C]">
                      <h3 className="text-sm font-semibold text-slate-100">Queue Remote Commands</h3>
                      <p className="text-xs text-slate-400 mt-0.5">
                        Allowlisted commands queued here are pulled &amp; executed by {selectedAgent.name} on its next check-in.
                      </p>
                    </div>

                    {/* Service actions */}
                    <div className="space-y-2">
                      <div className="text-xs font-medium text-slate-300">MMDVMHost Service Control</div>
                      <div className="grid grid-cols-3 gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleQueueCommand(selectedAgent.id, 'service_action', { action: 'start' })}
                          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:border-emerald-500/40 whitespace-nowrap"
                        >
                          <Play className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                          <span>Start</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleQueueCommand(selectedAgent.id, 'service_action', { action: 'stop' })}
                          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:border-rose-500/40 whitespace-nowrap"
                        >
                          <Square className="h-3.5 w-3.5 text-rose-400 shrink-0" />
                          <span>Stop</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleQueueCommand(selectedAgent.id, 'service_action', { action: 'restart' })}
                          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:border-cyan-500/40 whitespace-nowrap"
                        >
                          <RotateCw className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                          <span>Restart</span>
                        </button>
                      </div>
                    </div>

                    {/* Remote TG Link / Unlink */}
                    <div className="space-y-2.5 pt-3 border-t border-[#1F2A3C]">
                      <div className="text-xs font-medium text-slate-300">Remote Talkgroup / Reflector Link</div>
                      <div className="grid grid-cols-12 gap-2">
                        <select
                          aria-label="Digital mode"
                          value={remoteTgMode}
                          onChange={(e) => setRemoteTgMode(e.target.value as DigitalModeId)}
                          className="col-span-4 px-2.5 py-2 text-xs bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                        >
                          {MODE_LABELS.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          value={remoteTgTarget}
                          onChange={(e) => setRemoteTgTarget(e.target.value)}
                          placeholder={activeModeMeta.placeholder}
                          className="col-span-8 px-2.5 py-2 text-xs font-mono bg-[#090D14] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                        />
                      </div>

                      {remoteTgMode === 'dmr' && (
                        <div className="flex items-center gap-3 text-xs text-slate-400">
                          <span>DMR Timeslot:</span>
                          {([1, 2] as const).map((slot) => (
                            <label key={slot} className="inline-flex items-center gap-1.5 cursor-pointer text-slate-200">
                              <input
                                type="radio"
                                name="remote-dmr-slot"
                                checked={remoteDmrSlot === slot}
                                onChange={() => setRemoteDmrSlot(slot)}
                                className="accent-cyan-500"
                              />
                              <span>TS{slot}</span>
                            </label>
                          ))}
                        </div>
                      )}

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={busy || !remoteTgTarget.trim()}
                          onClick={() =>
                            void handleQueueCommand(selectedAgent.id, 'tg_connect', {
                              mode: remoteTgMode,
                              target: remoteTgTarget.trim(),
                              ...(remoteTgMode === 'dmr' ? { slot: remoteDmrSlot } : {}),
                            })
                          }
                          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md bg-cyan-600 hover:bg-cyan-500 text-slate-950 disabled:opacity-40 whitespace-nowrap"
                        >
                          <Link2 className="h-3.5 w-3.5 shrink-0" />
                          <span>Queue Link</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleQueueCommand(selectedAgent.id, 'tg_disconnect', {
                              mode: remoteTgMode,
                              ...(remoteTgMode === 'dmr' ? { slot: remoteDmrSlot } : {}),
                            })
                          }
                          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:border-rose-500/40 whitespace-nowrap shrink-0"
                        >
                          <Unlink className="h-3.5 w-3.5 text-rose-400 shrink-0" />
                          <span>Unlink</span>
                        </button>
                      </div>
                    </div>

                    {/* Config Push & Ping */}
                    <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-[#1F2A3C]">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleQueueCommand(selectedAgent.id, 'config_sync')}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] whitespace-nowrap"
                      >
                        <UploadCloud className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                        <span>Push Modes &amp; Station ID</span>
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleQueueCommand(selectedAgent.id, 'ping')}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] whitespace-nowrap shrink-0"
                      >
                        <Send className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                        <span>Ping</span>
                      </button>
                    </div>

                    {/* Command Queue & Execution Receipts */}
                    <div className="pt-3 border-t border-[#1F2A3C] space-y-2">
                      <div className="text-xs font-medium text-slate-300">
                        Command Queue &amp; Receipts ({selectedAgentCommands.length})
                      </div>
                      {selectedAgentCommands.length === 0 ? (
                        <p className="text-xs text-slate-500">No commands queued for this Agent yet.</p>
                      ) : (
                        <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                          {selectedAgentCommands.map((cmd) => (
                            <div
                              key={cmd.id}
                              className="bg-[#0D121B] border border-[#1F2A3C] rounded-md px-3 py-2 text-xs"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono text-slate-200">{cmd.type}</span>
                                <span className={`font-medium uppercase text-[11px] ${commandStatusColor(cmd.status)}`}>
                                  {cmd.status}
                                </span>
                              </div>
                              <div className="text-[11px] text-slate-400 mt-0.5 truncate" title={cmd.result || ''}>
                                {cmd.result || `Queued ${formatRelativeTime(cmd.createdAt)} · awaiting Agent pull`}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </section>
                </div>
              )}
            </>
          )}

          {/* AGENT OUTBOUND SYNC & LOCAL PERMISSIONS VIEW */}
          {fleet.role === 'agent' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg p-5 space-y-4">
                <div className="flex items-center justify-between gap-2 pb-3 border-b border-[#1F2A3C]">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-100">Outbound Push/Pull Status</h3>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Periodic telemetry push &amp; command pull from Controller
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busy || !fleet.agent.controllerUrl || !fleet.agent.hasToken}
                    onClick={() => void handleSyncNow()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] disabled:opacity-40 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                    <span>Sync Now</span>
                  </button>
                </div>

                <dl className="space-y-3 text-xs">
                  <div className="flex items-baseline justify-between gap-4">
                    <dt className="text-slate-500">Sync State</dt>
                    <dd className="font-medium flex items-center gap-1.5">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          fleet.agent.syncState === 'connected'
                            ? 'bg-emerald-400'
                            : fleet.agent.syncState === 'error'
                              ? 'bg-rose-500'
                              : fleet.agent.syncState === 'syncing'
                                ? 'bg-cyan-400'
                                : 'bg-slate-500'
                        }`}
                      />
                      <span className="capitalize text-slate-100">{fleet.agent.syncState}</span>
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-4">
                    <dt className="text-slate-500">Controller URL</dt>
                    <dd className="font-mono text-slate-200 truncate">
                      {fleet.agent.controllerUrl || 'Not configured'}
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-4">
                    <dt className="text-slate-500">Agent Name</dt>
                    <dd className="font-mono text-slate-200">{fleet.agent.agentName}</dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-4">
                    <dt className="text-slate-500">Sync Interval</dt>
                    <dd className="font-mono text-slate-200 tabular-nums">
                      Every {fleet.agent.pollIntervalSec}s
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-4">
                    <dt className="text-slate-500">Last Successful Sync</dt>
                    <dd className="font-mono text-slate-200 tabular-nums">
                      {formatRelativeTime(fleet.agent.lastSyncAt)}
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-4">
                    <dt className="text-slate-500">Pulled Commands Executed</dt>
                    <dd className="font-mono text-slate-200 tabular-nums">{fleet.agent.commandsExecuted}</dd>
                  </div>
                </dl>

                {fleet.agent.lastError && (
                  <div className="p-3 rounded-md bg-rose-950/30 border border-rose-500/35 text-xs text-rose-300">
                    {fleet.agent.lastError}
                  </div>
                )}
              </section>

              <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg p-5 space-y-4">
                <div className="flex items-center gap-2 pb-3 border-b border-[#1F2A3C]">
                  <Shield className="h-4 w-4 text-cyan-400 shrink-0" />
                  <div>
                    <h3 className="text-sm font-semibold text-slate-100">Local Agent Permissions</h3>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Control which pulled Controller commands this node is allowed to execute locally.
                    </p>
                  </div>
                </div>

                <div className="space-y-3 text-xs">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={permDraft.allowServiceControl}
                      onChange={(e) =>
                        setPermDraft((prev) => ({ ...prev, allowServiceControl: e.target.checked }))
                      }
                      className="mt-0.5 accent-cyan-500"
                    />
                    <div>
                      <div className="font-medium text-slate-100">Allow Remote Service Control</div>
                      <div className="text-slate-400 mt-0.5">
                        Permit Controller to start, stop, or restart local MMDVMHost via systemd.
                      </div>
                    </div>
                  </label>

                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={permDraft.allowTgControl}
                      onChange={(e) =>
                        setPermDraft((prev) => ({ ...prev, allowTgControl: e.target.checked }))
                      }
                      className="mt-0.5 accent-cyan-500"
                    />
                    <div>
                      <div className="font-medium text-slate-100">Allow Remote Talkgroup &amp; Reflector Linking</div>
                      <div className="text-slate-400 mt-0.5">
                        Permit Controller to link or unlink DMR, YSF, D-Star, P25, and NXDN targets.
                      </div>
                    </div>
                  </label>

                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={permDraft.allowConfigPush}
                      onChange={(e) =>
                        setPermDraft((prev) => ({ ...prev, allowConfigPush: e.target.checked }))
                      }
                      className="mt-0.5 accent-cyan-500"
                    />
                    <div>
                      <div className="font-medium text-slate-100">Allow Remote Mode &amp; Identity Config Push</div>
                      <div className="text-slate-400 mt-0.5">
                        Permit Controller to update enabled digital modes and station ID (local UART modem port is always preserved).
                      </div>
                    </div>
                  </label>
                </div>

                <div className="pt-3 border-t border-[#1F2A3C] flex justify-end">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSaveAgentConfig({ permissions: permDraft })}
                    className="px-4 py-2 text-xs font-semibold rounded-md bg-cyan-600 hover:bg-cyan-500 text-slate-950 disabled:opacity-40 whitespace-nowrap"
                  >
                    Save Permissions
                  </button>
                </div>
              </section>
            </div>
          )}

          {/* Fleet Audit Log */}
          <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-hidden">
            <div className="px-5 py-3 border-b border-[#1F2A3C] flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Recent Fleet Activity
              </h3>
              <span className="text-[11px] font-mono text-slate-500 tabular-nums">
                {fleet.auditLog.length} events
              </span>
            </div>
            {fleet.auditLog.length === 0 ? (
              <div className="px-5 py-6 text-center text-xs text-slate-500">
                No Controller-Agent events recorded yet.
              </div>
            ) : (
              <div className="divide-y divide-[#1A2434] max-h-56 overflow-y-auto">
                {fleet.auditLog.slice(0, 15).map((entry) => (
                  <div
                    key={entry.id}
                    className="px-5 py-2.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 text-xs"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                          entry.outcome === 'ok'
                            ? 'bg-emerald-400'
                            : entry.outcome === 'warn'
                              ? 'bg-amber-400'
                              : 'bg-rose-500'
                        }`}
                      />
                      <span className="font-mono text-slate-300 shrink-0">{entry.agentName}</span>
                      <span className="text-slate-400 truncate">{entry.summary}</span>
                    </div>
                    <span className="text-[11px] font-mono text-slate-500 shrink-0 tabular-nums">
                      {formatRelativeTime(entry.timestamp)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
