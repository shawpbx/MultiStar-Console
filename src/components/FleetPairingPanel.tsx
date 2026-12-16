import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
  Waypoints,
} from 'lucide-react';
import type { FleetRole, FleetStatusResponse } from '../types';

interface FleetPairingPanelProps {
  fleet: FleetStatusResponse;
  busy: boolean;
  onSetRole: (role: FleetRole) => Promise<void>;
  onRegisterAgent: (name: string, notes: string) => Promise<{ agentName: string; token: string } | null>;
  onRotateToken: (agentId: string) => Promise<{ agentName: string; token: string } | null>;
  onDeleteAgent: (agentId: string) => Promise<void>;
  onSaveAgentConfig: (payload: {
    controllerUrl: string;
    agentName: string;
    token?: string;
    clearToken?: boolean;
    pollIntervalSec: number;
  }) => Promise<void>;
  onSyncNow: () => Promise<void>;
}

const ROLE_OPTIONS: Array<{
  id: FleetRole;
  title: string;
  subtitle: string;
}> = [
  {
    id: 'standalone',
    title: 'Standalone',
    subtitle: 'Local MMDVM hotspot only · Push/Pull disabled',
  },
  {
    id: 'controller',
    title: 'Controller',
    subtitle: 'Central hub · ingests telemetry & queues commands for Agents',
  },
  {
    id: 'agent',
    title: 'Agent',
    subtitle: 'Remote hotspot · outbound Push/Pull to Controller (no port forwarding)',
  },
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

export function FleetPairingPanel({
  fleet,
  busy,
  onSetRole,
  onRegisterAgent,
  onRotateToken,
  onDeleteAgent,
  onSaveAgentConfig,
  onSyncNow,
}: FleetPairingPanelProps) {
  const [newAgentName, setNewAgentName] = useState('');
  const [newAgentNotes, setNewAgentNotes] = useState('');
  const [issuedSecret, setIssuedSecret] = useState<{ agentName: string; token: string } | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [controllerUrl, setControllerUrl] = useState(fleet.agent.controllerUrl);
  const [agentName, setAgentName] = useState(fleet.agent.agentName);
  const [tokenInput, setTokenInput] = useState('');
  const [pollIntervalSec, setPollIntervalSec] = useState(fleet.agent.pollIntervalSec);

  useEffect(() => {
    setControllerUrl(fleet.agent.controllerUrl);
    setAgentName(fleet.agent.agentName);
    setPollIntervalSec(fleet.agent.pollIntervalSec);
  }, [fleet.agent.controllerUrl, fleet.agent.agentName, fleet.agent.pollIntervalSec]);

  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://<controller-ip>:8000';

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(key);
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newAgentName.trim();
    if (cleaned.length < 2) return;
    const issued = await onRegisterAgent(cleaned, newAgentNotes.trim());
    if (issued) {
      setIssuedSecret(issued);
      setNewAgentName('');
      setNewAgentNotes('');
    }
  };

  const handleRotate = async (agentId: string) => {
    const issued = await onRotateToken(agentId);
    if (issued) {
      setIssuedSecret(issued);
    }
  };

  const handleSaveAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSaveAgentConfig({
      controllerUrl: controllerUrl.trim(),
      agentName: agentName.trim(),
      ...(tokenInput.trim() ? { token: tokenInput.trim() } : {}),
      pollIntervalSec: Math.max(5, Math.min(300, Number(pollIntervalSec) || 15)),
    });
    setTokenInput('');
  };

  return (
    <div className="space-y-6">
      {/* Host Role Selector */}
      <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-4 border-b border-[#1F2A3C]">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Node Architecture Role</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Choose whether this host acts as a central Controller or a remote Push/Pull Agent.
            </p>
          </div>
          <span className="text-xs font-mono text-slate-400">
            Host: <span className="text-slate-200">{fleet.hostname}</span>
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mt-4">
          {ROLE_OPTIONS.map((option) => {
            const active = fleet.role === option.id;
            return (
              <button
                key={option.id}
                type="button"
                disabled={busy}
                onClick={() => void onSetRole(option.id)}
                className={`text-left p-4 rounded-lg border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                  active
                    ? 'bg-[#162030] border-cyan-500/60 text-slate-100'
                    : 'bg-[#0D121B] border-[#1F2A3C] text-slate-300 hover:border-[#2F405B]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold">{option.title}</span>
                  <span
                    className={`h-2 w-2 rounded-full shrink-0 ${
                      active ? 'bg-cyan-400' : 'bg-slate-600'
                    }`}
                  />
                </div>
                <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">{option.subtitle}</p>
              </button>
            );
          })}
        </div>
      </section>

      {/* One-time Issued Token Banner */}
      {issuedSecret && (
        <section className="bg-emerald-950/25 border border-emerald-500/40 rounded-lg p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-emerald-300 text-sm font-semibold">
              <KeyRound className="h-4 w-4 shrink-0" />
              <span>Pairing Token Generated for {issuedSecret.agentName}</span>
            </div>
            <button
              type="button"
              onClick={() => setIssuedSecret(null)}
              className="text-xs text-slate-400 hover:text-slate-100 whitespace-nowrap shrink-0"
            >
              Dismiss
            </button>
          </div>
          <p className="text-xs text-slate-300">
            Copy this token now. The Controller stores only its SHA-256 hash and cannot display the plaintext again.
          </p>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="bg-[#090D14] border border-[#1F2A3C] rounded-md p-3 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[11px] uppercase tracking-wider text-slate-500">Agent Bearer Token</div>
                <div className="font-mono text-xs text-emerald-300 truncate mt-0.5">{issuedSecret.token}</div>
              </div>
              <button
                type="button"
                onClick={() => void copyText('token', issuedSecret.token)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] whitespace-nowrap shrink-0"
              >
                {copiedField === 'token' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedField === 'token' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <div className="bg-[#090D14] border border-[#1F2A3C] rounded-md p-3 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[11px] uppercase tracking-wider text-slate-500">Controller Endpoint URL</div>
                <div className="font-mono text-xs text-cyan-300 truncate mt-0.5">{currentOrigin}</div>
              </div>
              <button
                type="button"
                onClick={() => void copyText('origin', currentOrigin)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] whitespace-nowrap shrink-0"
              >
                {copiedField === 'origin' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedField === 'origin' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Controller Registration & Paired Agents Table */}
      {fleet.role === 'controller' && (
        <div className="space-y-6">
          <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg p-5">
            <div className="flex items-center gap-2 pb-4 border-b border-[#1F2A3C]">
              <Server className="h-4 w-4 text-cyan-400 shrink-0" />
              <div>
                <h3 className="text-sm font-semibold text-slate-100">Register Remote Agent</h3>
                <p className="text-xs text-slate-400">
                  Issue a per-node Bearer token for a Raspberry Pi or Debian hotspot running MultiStarConsole in Agent mode.
                </p>
              </div>
            </div>

            <form onSubmit={handleRegister} className="grid grid-cols-1 md:grid-cols-12 gap-3 mt-4 items-end">
              <div className="md:col-span-5">
                <label htmlFor="agent-reg-name" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Agent Name
                </label>
                <input
                  id="agent-reg-name"
                  type="text"
                  required
                  minLength={2}
                  maxLength={48}
                  value={newAgentName}
                  onChange={(e) => setNewAgentName(e.target.value)}
                  placeholder="e.g. Pi4-Shack-UHF or Mobile-Hotspot"
                  className="w-full px-3 py-2 text-sm bg-[#090D14] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                />
              </div>
              <div className="md:col-span-5">
                <label htmlFor="agent-reg-notes" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Location / Hardware Notes
                </label>
                <input
                  id="agent-reg-notes"
                  type="text"
                  maxLength={120}
                  value={newAgentNotes}
                  onChange={(e) => setNewAgentNotes(e.target.value)}
                  placeholder="e.g. Garage Pi 5 · ZUMspot-USB · 438.800 MHz"
                  className="w-full px-3 py-2 text-sm bg-[#090D14] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                />
              </div>
              <div className="md:col-span-2">
                <button
                  type="submit"
                  disabled={busy || newAgentName.trim().length < 2}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md bg-cyan-600 hover:bg-cyan-500 text-slate-950 disabled:opacity-40 whitespace-nowrap transition-colors"
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  <span>Register Agent</span>
                </button>
              </div>
            </form>
          </section>

          <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#1F2A3C] flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-100">
                Registered Agents ({fleet.controller.agents.length})
              </h3>
              <span className="text-xs font-mono text-slate-400">
                Push/Pull Endpoint: <span className="text-slate-200">/api/fleet/push-pull</span>
              </span>
            </div>

            {fleet.controller.agents.length === 0 ? (
              <div className="px-5 py-10 text-center text-xs text-slate-400">
                No Agents registered yet. Add an Agent above to generate a pairing token.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#1F2A3C] text-[11px] uppercase tracking-wider text-slate-500 bg-[#0D121B]">
                      <th className="px-5 py-2.5 font-medium">Agent</th>
                      <th className="px-4 py-2.5 font-medium">Token Prefix</th>
                      <th className="px-4 py-2.5 font-medium">Last Push/Pull</th>
                      <th className="px-4 py-2.5 font-medium text-right">Credentials</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1A2434]">
                    {fleet.controller.agents.map((agent) => (
                      <tr key={agent.id} className="hover:bg-[#141C29]/60">
                        <td className="px-5 py-3">
                          <div className="font-medium text-slate-100">{agent.name}</div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            {agent.notes || agent.id}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-300 tabular-nums">
                          {agent.tokenPrefix}••••••••
                        </td>
                        <td className="px-4 py-3 text-slate-300 tabular-nums">
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className={`h-2 w-2 rounded-full ${
                                agent.online ? 'bg-emerald-400' : 'bg-slate-500'
                              }`}
                            />
                            <span>{agent.online ? 'Online' : 'Offline'}</span>
                            <span className="text-slate-500">· {formatRelativeTime(agent.lastSeenAt)}</span>
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleRotate(agent.id)}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] whitespace-nowrap shrink-0"
                            >
                              <RefreshCw className="h-3 w-3 text-cyan-400 shrink-0" />
                              <span>Rotate Token</span>
                            </button>
                            {confirmDeleteId === agent.id ? (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setConfirmDeleteId(null);
                                  void onDeleteAgent(agent.id);
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-rose-500/50 bg-rose-950/40 text-rose-200 hover:bg-rose-900/50 whitespace-nowrap shrink-0"
                              >
                                Confirm Remove
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => setConfirmDeleteId(agent.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-rose-300 hover:border-rose-500/40 whitespace-nowrap shrink-0"
                              >
                                <Trash2 className="h-3 w-3 shrink-0" />
                                <span>Remove</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* Agent Outbound Push/Pull Configuration */}
      {fleet.role === 'agent' && (
        <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg p-5">
          <div className="flex items-center gap-2 pb-4 border-b border-[#1F2A3C]">
            <Waypoints className="h-4 w-4 text-cyan-400 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Outbound Push/Pull Connection to Controller</h3>
              <p className="text-xs text-slate-400">
                This Agent initiates all HTTPS/HTTP connections outbound to the Controller — works behind CGNAT, LTE, and home routers without port forwarding.
              </p>
            </div>
          </div>

          <form onSubmit={handleSaveAgent} className="mt-4 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="agent-ctrl-url" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Controller Base URL
                </label>
                <input
                  id="agent-ctrl-url"
                  type="url"
                  required
                  value={controllerUrl}
                  onChange={(e) => setControllerUrl(e.target.value)}
                  placeholder="http://192.168.1.50:8000 or https://hub.example.org"
                  className="w-full px-3 py-2 text-sm font-mono bg-[#090D14] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div>
                <label htmlFor="agent-local-name" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Local Agent Display Name
                </label>
                <input
                  id="agent-local-name"
                  type="text"
                  required
                  maxLength={48}
                  value={agentName}
                  onChange={(e) => setAgentName(e.target.value)}
                  placeholder="Pi4-Garage-Node"
                  className="w-full px-3 py-2 text-sm bg-[#090D14] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div>
                <label htmlFor="agent-pairing-token" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Pairing Bearer Token{' '}
                  <span className="text-slate-500 font-normal">
                    {fleet.agent.hasToken ? `(Saved: ${fleet.agent.tokenPrefix}••••)` : '(Not set)'}
                  </span>
                </label>
                <input
                  id="agent-pairing-token"
                  type="password"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder={fleet.agent.hasToken ? 'Leave blank to keep existing token' : 'Paste token generated on Controller'}
                  className="w-full px-3 py-2 text-sm font-mono bg-[#090D14] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div>
                <label htmlFor="agent-poll-interval" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Push/Pull Sync Interval (seconds, 5–300)
                </label>
                <input
                  id="agent-poll-interval"
                  type="number"
                  min={5}
                  max={300}
                  value={pollIntervalSec}
                  onChange={(e) => setPollIntervalSec(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-[#090D14] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#1F2A3C]">
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0" />
                <span>Token is stored write-only with 0600 file permissions and sent via Authorization Bearer header.</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy || !fleet.agent.controllerUrl || !fleet.agent.hasToken}
                  onClick={() => void onSyncNow()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  <RefreshCw className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                  <span>Sync Now</span>
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-cyan-600 hover:bg-cyan-500 text-slate-950 disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  Save Agent Settings
                </button>
              </div>
            </div>
          </form>
        </section>
      )}
    </div>
  );
}
