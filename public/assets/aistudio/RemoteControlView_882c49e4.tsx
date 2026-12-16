import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Globe,
  KeyRound,
  Lock,
  Maximize2,
  Minimize2,
  Network,
  Power,
  RefreshCw,
  Save,
  Search,
  Server,
  ShieldCheck,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type {
  RemoteControlHttpsSessionResponse,
  RemoteControlSatelliteSettings,
  RemoteControlSiteEntry,
  RemoteControlSshTicketResponse,
  RemoteControlStatusResponse,
} from '../types/dvswitch';
import { authFetch } from '../lib/auth';
import { NodeSyncPanel } from './NodeSyncPanel';

export type RemoteControlSubTab = 'remote' | 'sync';

interface RemoteControlViewProps {
  remoteControlEnabled?: boolean;
  syncEnabled?: boolean;
  initialSubTab?: RemoteControlSubTab;
  onSubTabChange?: (tab: RemoteControlSubTab) => void;
  onNotice?: (message: string) => void;
}

type ActiveRemoteSession =
  | {
      kind: 'https';
      siteId: string;
      siteName: string;
      launchUrl: string;
      proxyPath: string;
      iframeKey: number;
    }
  | {
      kind: 'ssh';
      siteId: string;
      siteName: string;
      sshPort: number;
    };

function formatRelativeTime(iso: string | null): string {
  if (!iso) return 'Never';
  const diffMs = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diffMs) || diffMs < 0) return 'Just now';
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export function RemoteControlView({
  remoteControlEnabled = true,
  syncEnabled = true,
  initialSubTab = 'remote',
  onSubTabChange,
  onNotice,
}: RemoteControlViewProps) {
  const [activeSubTab, setActiveSubTab] = useState<RemoteControlSubTab>(
    initialSubTab === 'sync' && syncEnabled
      ? 'sync'
      : remoteControlEnabled
      ? 'remote'
      : 'sync'
  );
  const [status, setStatus] = useState<RemoteControlStatusResponse | null>(null);
  const [loading, setLoading] = useState(remoteControlEnabled);
  const [refreshing, setRefreshing] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  // Satellite remote access settings draft
  const [satDraft, setSatDraft] = useState<RemoteControlSatelliteSettings>({
    allowRemoteHttps: true,
    allowRemoteSsh: true,
    sshPort: 22,
  });
  const [satDraftDirty, setSatDraftDirty] = useState(false);
  const [savingSatSettings, setSavingSatSettings] = useState(false);
  const [reconnectingSat, setReconnectingSat] = useState(false);

  // Active remote session (HTTPS Console or SSH Terminal)
  const [activeSession, setActiveSession] = useState<ActiveRemoteSession | null>(null);
  const [launchingSiteId, setLaunchingSiteId] = useState<string | null>(null);
  const [expandedWorkspace, setExpandedWorkspace] = useState(false);
  const [copiedProxyUrl, setCopiedProxyUrl] = useState(false);

  // SSH auth + live terminal state
  const [sshUser, setSshUser] = useState('pi');
  const [sshAuthMethod, setSshAuthMethod] = useState<'password' | 'privateKey'>('password');
  const [sshPassword, setSshPassword] = useState('');
  const [sshPrivateKey, setSshPrivateKey] = useState('');
  const [sshPassphrase, setSshPassphrase] = useState('');
  const [sshState, setSshState] = useState<'idle' | 'connecting' | 'connected' | 'error' | 'closed'>('idle');
  const [sshStatusMessage, setSshStatusMessage] = useState<string>('');
  const [sshConnectedUser, setSshConnectedUser] = useState<string>('');

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const sshWsRef = useRef<WebSocket | null>(null);
  const lastUsersBySiteRef = useRef<Record<string, string>>({});

  const fetchStatus = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const res = await authFetch('/api/remote-control/status', {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const data = (await res.json()) as RemoteControlStatusResponse;
      setStatus(data);
      setErrorBanner(null);
      if (!satDraftDirty && data.satelliteTunnel?.settings) {
        setSatDraft(data.satelliteTunnel.settings);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to load Remote Control status.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [satDraftDirty]);

  useEffect(() => {
    if (initialSubTab === 'sync' && syncEnabled) {
      setActiveSubTab('sync');
    } else if (initialSubTab === 'remote' && remoteControlEnabled) {
      setActiveSubTab('remote');
    } else if (!remoteControlEnabled && syncEnabled) {
      setActiveSubTab('sync');
    } else if (remoteControlEnabled && !syncEnabled) {
      setActiveSubTab('remote');
    }
  }, [initialSubTab, remoteControlEnabled, syncEnabled]);

  useEffect(() => {
    if (!remoteControlEnabled) {
      setLoading(false);
      return;
    }
    void fetchStatus(false);
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [fetchStatus, remoteControlEnabled]);

  const handleSelectSubTab = useCallback(
    (tab: RemoteControlSubTab) => {
      setActiveSubTab(tab);
      onSubTabChange?.(tab);
      if (tab === 'remote' && remoteControlEnabled) {
        void fetchStatus(false);
      }
    },
    [fetchStatus, onSubTabChange, remoteControlEnabled]
  );

  const closeSshSocket = useCallback(() => {
    if (sshWsRef.current) {
      const ws = sshWsRef.current;
      sshWsRef.current = null;
      try {
        ws.close(1000, 'Closed by operator');
      } catch {
        // ignore
      }
    }
  }, []);

  const disposeTerminal = useCallback(() => {
    closeSshSocket();
    if (termRef.current) {
      try {
        termRef.current.dispose();
      } catch {
        // ignore
      }
      termRef.current = null;
      fitAddonRef.current = null;
    }
  }, [closeSshSocket]);

  useEffect(() => {
    return () => {
      disposeTerminal();
    };
  }, [disposeTerminal]);

  // Mount xterm.js when SSH session workspace is active
  useEffect(() => {
    if (activeSession?.kind !== 'ssh') {
      disposeTerminal();
      return;
    }
    const container = termContainerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.25,
      theme: {
        background: '#0B0F14',
        foreground: '#E2E8F0',
        cursor: '#38BDF8',
        selectionBackground: '#1E3A5F',
        black: '#0F172A',
        red: '#F87171',
        green: '#4ADE80',
        yellow: '#FBBF24',
        blue: '#60A5FA',
        magenta: '#C084FC',
        cyan: '#38BDF8',
        white: '#E2E8F0',
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    fitAddon.fit();

    term.writeln(`\x1b[36mRemote SSH Tunnel — ${activeSession.siteName}\x1b[0m`);
    term.writeln('\x1b[90mEnter your Satellite Linux SSH credentials above and click Connect.\x1b[0m\r\n');

    term.onData((data) => {
      const ws = sshWsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    term.onResize(({ cols, rows }) => {
      const ws = sshWsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols, rows }));
      }
    });

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const onResize = () => {
      try {
        fitAddon.fit();
      } catch {
        // ignore fit errors during layout transitions
      }
    };
    window.addEventListener('resize', onResize);

    return () => {
      window.removeEventListener('resize', onResize);
      disposeTerminal();
    };
  }, [activeSession?.kind === 'ssh' ? activeSession.siteId : null, disposeTerminal]);

  // Refit terminal when workspace height toggles
  useEffect(() => {
    if (activeSession?.kind !== 'ssh') return;
    const timer = window.setTimeout(() => {
      try {
        fitAddonRef.current?.fit();
      } catch {
        // ignore
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [expandedWorkspace, activeSession?.kind]);

  const handleOpenHttpsConsole = async (site: RemoteControlSiteEntry) => {
    setLaunchingSiteId(site.siteId);
    setErrorBanner(null);
    disposeTerminal();
    try {
      const res = await authFetch(
        `/api/remote-control/sites/${encodeURIComponent(site.siteId)}/https-session`,
        {
          method: 'POST',
          headers: { Accept: 'application/json' },
        }
      );
      const body = (await res.json().catch(() => ({}))) as Partial<RemoteControlHttpsSessionResponse> & {
        error?: string;
      };
      if (!res.ok || !body.ok || !body.launchUrl || !body.proxyPath) {
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      setActiveSession({
        kind: 'https',
        siteId: site.siteId,
        siteName: site.siteName,
        launchUrl: body.launchUrl,
        proxyPath: body.proxyPath,
        iframeKey: Date.now(),
      });
      onNotice?.(`Opened remote Web Console for ${site.siteName}.`);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : `Unable to open remote Web Console for ${site.siteName}.`
      );
    } finally {
      setLaunchingSiteId(null);
    }
  };

  const handleOpenSshWorkspace = (site: RemoteControlSiteEntry) => {
    setErrorBanner(null);
    closeSshSocket();
    setSshState('idle');
    setSshStatusMessage('');
    setSshConnectedUser('');
    setSshPassword('');
    setSshPassphrase('');
    setSshUser(lastUsersBySiteRef.current[site.siteId] || 'pi');
    setActiveSession({
      kind: 'ssh',
      siteId: site.siteId,
      siteName: site.siteName,
      sshPort: site.sshPort,
    });
  };

  const handleConnectSsh = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeSession?.kind !== 'ssh') return;
    const cleanUser = sshUser.trim();
    if (!cleanUser) {
      setSshState('error');
      setSshStatusMessage('Enter the Linux SSH username for this Satellite.');
      return;
    }
    if (sshAuthMethod === 'password' && !sshPassword) {
      setSshState('error');
      setSshStatusMessage('Enter the SSH password.');
      return;
    }
    if (sshAuthMethod === 'privateKey' && !sshPrivateKey.trim()) {
      setSshState('error');
      setSshStatusMessage('Paste a PEM private key.');
      return;
    }

    closeSshSocket();
    setSshState('connecting');
    setSshStatusMessage(`Requesting one-time SSH tunnel ticket for ${activeSession.siteName}...`);
    lastUsersBySiteRef.current[activeSession.siteId] = cleanUser;

    try {
      const res = await authFetch(
        `/api/remote-control/sites/${encodeURIComponent(activeSession.siteId)}/ssh-ticket`,
        {
          method: 'POST',
          headers: { Accept: 'application/json' },
        }
      );
      const body = (await res.json().catch(() => ({}))) as Partial<RemoteControlSshTicketResponse> & {
        error?: string;
      };
      if (!res.ok || !body.ok || !body.wsPath) {
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }

      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${window.location.host}${body.wsPath}`;
      const ws = new WebSocket(wsUrl);
      sshWsRef.current = ws;

      const pwdToSend = sshPassword;
      const keyToSend = sshPrivateKey;
      const passToSend = sshPassphrase;
      // Clear secret inputs from React state immediately after handoff
      setSshPassword('');
      setSshPassphrase('');

      ws.onopen = () => {
        fitAddonRef.current?.fit();
        const cols = termRef.current?.cols ?? 100;
        const rows = termRef.current?.rows ?? 30;
        setSshStatusMessage(`Authenticating ${cleanUser}@${activeSession.siteName} over reverse SSH tunnel...`);
        ws.send(
          JSON.stringify({
            type: 'auth',
            sshUser: cleanUser,
            authMethod: sshAuthMethod,
            password: sshAuthMethod === 'password' ? pwdToSend : undefined,
            privateKey: sshAuthMethod === 'privateKey' ? keyToSend : undefined,
            passphrase: sshAuthMethod === 'privateKey' && passToSend ? passToSend : undefined,
            cols,
            rows,
          })
        );
      };

      ws.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof msg.type === 'string' ? msg.type : '';
        if (type === 'status' && typeof msg.message === 'string') {
          setSshStatusMessage(msg.message);
        } else if (type === 'ready') {
          setSshState('connected');
          setSshConnectedUser(cleanUser);
          setSshStatusMessage(`Connected to ${cleanUser}@${activeSession.siteName}`);
          termRef.current?.clear();
          termRef.current?.focus();
          fitAddonRef.current?.fit();
          void fetchStatus(false);
        } else if (type === 'data' && typeof msg.data === 'string') {
          termRef.current?.write(msg.data);
        } else if (type === 'error' && typeof msg.message === 'string') {
          setSshState('error');
          setSshStatusMessage(msg.message);
          termRef.current?.writeln(`\r\n\x1b[31m[SSH Error] ${msg.message}\x1b[0m`);
        } else if (type === 'exit') {
          setSshState('closed');
          setSshStatusMessage(typeof msg.message === 'string' ? msg.message : 'Remote shell closed.');
          termRef.current?.writeln('\r\n\x1b[33m[Remote SSH session ended]\x1b[0m');
        }
      };

      ws.onerror = () => {
        setSshState('error');
        setSshStatusMessage('WebSocket connection error during SSH tunnel session.');
      };

      ws.onclose = () => {
        if (sshWsRef.current === ws) {
          sshWsRef.current = null;
        }
        setSshState((prev) => (prev === 'error' ? prev : 'closed'));
        void fetchStatus(false);
      };
    } catch (err) {
      setSshState('error');
      setSshStatusMessage(err instanceof Error ? err.message : 'Failed to open SSH tunnel.');
    }
  };

  const handleSaveSatelliteSettings = async () => {
    setSavingSatSettings(true);
    setErrorBanner(null);
    try {
      const res = await authFetch('/api/remote-control/satellite-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(satDraft),
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        settings?: RemoteControlSatelliteSettings;
        error?: string;
      };
      if (!res.ok || !body.ok || !body.settings) {
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      setSatDraft(body.settings);
      setSatDraftDirty(false);
      onNotice?.('Satellite remote access settings saved.');
      void fetchStatus(false);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to save Satellite settings.');
    } finally {
      setSavingSatSettings(false);
    }
  };

  const handleReconnectSatellite = async () => {
    setReconnectingSat(true);
    setErrorBanner(null);
    try {
      const res = await authFetch('/api/remote-control/satellite/reconnect', {
        method: 'POST',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      onNotice?.('Reconnecting outbound reverse tunnel to Primary...');
      window.setTimeout(() => void fetchStatus(false), 1200);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to trigger tunnel reconnect.');
    } finally {
      setReconnectingSat(false);
    }
  };

  const handleCopyProxyUrl = async (proxyPath: string) => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${proxyPath}`);
      setCopiedProxyUrl(true);
      window.setTimeout(() => setCopiedProxyUrl(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const filteredSites = useMemo(() => {
    const sites = status?.sites ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sites;
    return sites.filter(
      (s) =>
        s.siteName.toLowerCase().includes(q) ||
        s.siteId.toLowerCase().includes(q) ||
        (s.remoteHostname ?? '').toLowerCase().includes(q) ||
        s.nodeNumbers.some((n) => n.includes(q))
    );
  }, [status?.sites, searchQuery]);

  const connectedCount = useMemo(
    () => (status?.sites ?? []).filter((s) => s.tunnelConnected).length,
    [status?.sites]
  );

  const isSatelliteMode = status?.mode === 'satellite';
  const showSubTabBar = remoteControlEnabled && syncEnabled;

  return (
    <div className="space-y-6">
      {showSubTabBar && (
        <div
          role="tablist"
          aria-label="Remote Control & Node Sync Sections"
          className="flex flex-wrap items-center gap-1 border-b border-[#222B38]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'remote'}
            onClick={() => handleSelectSubTab('remote')}
            className={`relative -mb-px inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-medium transition-colors cursor-pointer ${
              activeSubTab === 'remote'
                ? 'border-[#38BDF8] text-[#EEF2F6]'
                : 'border-transparent text-[#94A3B8] hover:text-[#CBD5E1]'
            }`}
          >
            <TerminalIcon className="h-3.5 w-3.5" />
            <span>Remote Access (HTTPS &amp; SSH)</span>
            {!isSatelliteMode && (status?.sites.length ?? 0) > 0 && (
              <span className="rounded bg-[#0F2436] px-1.5 py-0.5 font-mono text-[10px] text-[#38BDF8] tabular-nums">
                {connectedCount}/{status?.sites.length ?? 0}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'sync'}
            onClick={() => handleSelectSubTab('sync')}
            className={`relative -mb-px inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-medium transition-colors cursor-pointer ${
              activeSubTab === 'sync'
                ? 'border-[#38BDF8] text-[#EEF2F6]'
                : 'border-transparent text-[#94A3B8] hover:text-[#CBD5E1]'
            }`}
          >
            <Network className="h-3.5 w-3.5" />
            <span>Node Sync (Primary / Satellite)</span>
          </button>
        </div>
      )}

      {activeSubTab === 'sync' && syncEnabled ? (
        <NodeSyncPanel
          onNotice={onNotice}
          onSyncChanged={() => {
            if (remoteControlEnabled) {
              void fetchStatus(false);
            }
          }}
        />
      ) : loading && !status ? (
        <div className="space-y-4">
          <div className="h-20 rounded-md border border-[#222B38] bg-[#11161D] animate-pulse" />
          <div className="h-56 rounded-md border border-[#222B38] bg-[#11161D] animate-pulse" />
        </div>
      ) : (
        <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 rounded-md border border-[#222B38] bg-[#11161D] p-5">
        <div className="space-y-1">
          <h2 className="font-display text-base font-semibold text-[#EEF2F6]">
            Remote Control — Reverse HTTPS &amp; SSH Tunnels
          </h2>
          <p className="text-xs text-[#94A3B8] max-w-2xl">
            {isSatelliteMode
              ? 'This server is running in Satellite mode and maintains an outbound reverse WebSocket tunnel back to the Primary Console without requiring inbound port forwarding.'
              : 'Access paired remote Satellite servers directly through their outbound reverse WebSocket tunnels — launch a Satellite Web Console over HTTPS or open an interactive SSH command prompt.'}
          </p>
          <div className="pt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-[#64748B] tabular-nums">
            <span>Role: <span className="text-[#CBD5E1]">{isSatelliteMode ? 'Satellite' : 'Primary'}</span></span>
            <span aria-hidden="true">·</span>
            {isSatelliteMode ? (
              <span>
                Outbound Tunnel:{' '}
                <span
                  className={
                    status?.satelliteTunnel.status === 'connected'
                      ? 'text-[#22C55E]'
                      : status?.satelliteTunnel.status === 'error'
                      ? 'text-[#F87171]'
                      : 'text-[#F59E0B]'
                  }
                >
                  {status?.satelliteTunnel.status ?? 'disconnected'}
                </span>
              </span>
            ) : (
              <span>
                Tunnels Online:{' '}
                <span className="text-[#CBD5E1]">
                  {connectedCount} / {status?.sites.length ?? 0}
                </span>
              </span>
            )}
            <span aria-hidden="true">·</span>
            <span>Admin-only access</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!isSatelliteMode && (status?.sites.length ?? 0) > 1 && (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#64748B]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter satellites..."
                className="w-44 rounded-md border border-[#222B38] bg-[#0B0F14] pl-8 pr-3 py-1.5 text-xs text-[#EEF2F6] placeholder:text-[#64748B] focus:border-[#38BDF8] focus:outline-none"
              />
            </div>
          )}

          {syncEnabled && (
            <button
              type="button"
              onClick={() => handleSelectSubTab('sync')}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#222B38] bg-[#0B0F14] px-3 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#38BDF8] hover:text-[#EEF2F6] whitespace-nowrap cursor-pointer"
            >
              <Network className="h-3.5 w-3.5 text-[#38BDF8]" />
              <span>Configure Node Sync</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void fetchStatus(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#222B38] bg-[#0B0F14] px-3 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#38BDF8] hover:text-[#EEF2F6] disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorBanner && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-md border border-[#DC2626]/50 bg-[#261114] px-4 py-3 text-xs text-[#FCA5A5]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-[#F87171] mt-0.5" />
          <span>{errorBanner}</span>
        </div>
      )}

      {/* =================================================================== */}
      {/* SATELLITE MODE: Outbound Reverse Tunnel Status & Permissions        */}
      {/* =================================================================== */}
      {isSatelliteMode && status && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <section className="lg:col-span-6 rounded-md border border-[#222B38] bg-[#11161D] p-5 space-y-4">
            <div className="flex items-center justify-between gap-3 border-b border-[#1E2734] pb-3">
              <div className="flex items-center gap-2">
                <Server className="h-4 w-4 text-[#38BDF8]" />
                <h3 className="text-sm font-semibold text-[#EEF2F6]">Outbound Reverse Tunnel</h3>
              </div>
              <button
                type="button"
                onClick={() => void handleReconnectSatellite()}
                disabled={reconnectingSat}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#222B38] bg-[#0B0F14] px-3 py-1.5 text-xs text-[#CBD5E1] hover:border-[#38BDF8] hover:text-[#EEF2F6] disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${reconnectingSat ? 'animate-spin' : ''}`} />
                <span>Reconnect</span>
              </button>
            </div>

            <dl className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#94A3B8]">Tunnel Status</dt>
                <dd
                  className={`font-mono font-medium ${
                    status.satelliteTunnel.status === 'connected'
                      ? 'text-[#22C55E]'
                      : status.satelliteTunnel.status === 'error'
                      ? 'text-[#F87171]'
                      : 'text-[#F59E0B]'
                  }`}
                >
                  {status.satelliteTunnel.status === 'connected'
                    ? 'Connected'
                    : status.satelliteTunnel.status === 'connecting'
                    ? 'Connecting...'
                    : status.satelliteTunnel.status === 'error'
                    ? 'Error'
                    : status.satelliteTunnel.status === 'disabled'
                    ? 'Module Disabled'
                    : 'Disconnected'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#94A3B8]">Primary Console URL</dt>
                <dd className="font-mono text-[#CBD5E1] truncate max-w-[280px]">
                  {status.satelliteTunnel.primaryUrl || 'Not configured'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#94A3B8]">Assigned Site Name</dt>
                <dd className="font-mono text-[#EEF2F6]">
                  {status.satelliteTunnel.assignedSiteName || 'Pending handshake'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#94A3B8]">Connected Since</dt>
                <dd className="font-mono text-[#CBD5E1] tabular-nums">
                  {formatRelativeTime(status.satelliteTunnel.connectedAt)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#94A3B8]">Active Proxied Channels</dt>
                <dd className="font-mono text-[#CBD5E1] tabular-nums">
                  {status.satelliteTunnel.activeHttpChannels} HTTPS ·{' '}
                  {status.satelliteTunnel.activeSshSessions} SSH
                </dd>
              </div>
            </dl>

            {status.satelliteTunnel.lastError && (
              <div className="rounded border border-[#DC2626]/40 bg-[#261114] px-3 py-2 text-[11px] text-[#FCA5A5]">
                {status.satelliteTunnel.lastError}
              </div>
            )}
          </section>

          <section className="lg:col-span-6 rounded-md border border-[#222B38] bg-[#11161D] p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-[#1E2734] pb-3">
              <ShieldCheck className="h-4 w-4 text-[#38BDF8]" />
              <h3 className="text-sm font-semibold text-[#EEF2F6]">
                Local Satellite Remote Access Permissions
              </h3>
            </div>

            <div className="space-y-3">
              <label className="flex items-start justify-between gap-4 rounded border border-[#1E2734] bg-[#0B0F14] p-3.5 cursor-pointer hover:border-[#334155]">
                <div className="space-y-0.5">
                  <div className="text-xs font-medium text-[#EEF2F6]">
                    Allow Remote HTTPS Web Console
                  </div>
                  <p className="text-[11px] text-[#94A3B8]">
                    Permits Primary Admins to open this Satellite&apos;s local DVSwitch Web Console through the reverse tunnel.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={satDraft.allowRemoteHttps}
                  onChange={(e) => {
                    setSatDraft((prev) => ({ ...prev, allowRemoteHttps: e.target.checked }));
                    setSatDraftDirty(true);
                  }}
                  className="mt-1 h-4 w-4 accent-[#0284C7] cursor-pointer"
                />
              </label>

              <label className="flex items-start justify-between gap-4 rounded border border-[#1E2734] bg-[#0B0F14] p-3.5 cursor-pointer hover:border-[#334155]">
                <div className="space-y-0.5">
                  <div className="text-xs font-medium text-[#EEF2F6]">
                    Allow Remote SSH Terminal
                  </div>
                  <p className="text-[11px] text-[#94A3B8]">
                    Bridges authenticated SSH sessions strictly to local <code className="font-mono text-[#CBD5E1]">127.0.0.1</code> <code className="font-mono text-[#CBD5E1]">sshd</code> (Linux user login still required).
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={satDraft.allowRemoteSsh}
                  onChange={(e) => {
                    setSatDraft((prev) => ({ ...prev, allowRemoteSsh: e.target.checked }));
                    setSatDraftDirty(true);
                  }}
                  className="mt-1 h-4 w-4 accent-[#0284C7] cursor-pointer"
                />
              </label>

              <div className="flex flex-wrap items-end justify-between gap-4 pt-1">
                <div>
                  <label htmlFor="rc-ssh-port" className="block text-xs text-[#94A3B8]">
                    Local SSH Daemon Port (127.0.0.1)
                  </label>
                  <input
                    id="rc-ssh-port"
                    type="number"
                    min={1}
                    max={65535}
                    value={satDraft.sshPort}
                    onChange={(e) => {
                      setSatDraft((prev) => ({ ...prev, sshPort: Number(e.target.value) || 22 }));
                      setSatDraftDirty(true);
                    }}
                    className="mt-1.5 w-32 rounded-md border border-[#222B38] bg-[#0B0F14] px-3 py-2 font-mono text-xs text-[#EEF2F6] tabular-nums focus:border-[#38BDF8] focus:outline-none"
                  />
                </div>

                <button
                  type="button"
                  onClick={() => void handleSaveSatelliteSettings()}
                  disabled={savingSatSettings}
                  className="inline-flex items-center gap-2 rounded-md bg-[#0284C7] px-4 py-2 text-xs font-medium text-white hover:bg-[#0369A1] disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{savingSatSettings ? 'Saving...' : 'Save Permissions'}</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* =================================================================== */}
      {/* PRIMARY MODE: Satellite Server Directory Table                      */}
      {/* =================================================================== */}
      {!isSatelliteMode && (
        <section className="rounded-md border border-[#222B38] bg-[#11161D] overflow-hidden">
          <div className="flex items-center justify-between gap-4 border-b border-[#1E2734] px-5 py-3.5">
            <h3 className="text-sm font-semibold text-[#EEF2F6]">Remote Satellite Servers</h3>
            <span className="font-mono text-[11px] text-[#64748B] tabular-nums">
              {filteredSites.length} {filteredSites.length === 1 ? 'server' : 'servers'}
            </span>
          </div>

          {filteredSites.length === 0 ? (
            <div className="px-6 py-12 text-center space-y-3">
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-md border border-[#222B38] bg-[#0B0F14] text-[#64748B]">
                <Server className="h-5 w-5" />
              </div>
              <div className="space-y-1">
                <div className="text-sm font-medium text-[#EEF2F6]">
                  {(status?.sites.length ?? 0) === 0
                    ? 'No Remote Satellite Servers Paired Yet'
                    : 'No Matching Satellite Servers'}
                </div>
                <p className="mx-auto max-w-md text-xs text-[#94A3B8]">
                  {(status?.sites.length ?? 0) === 0
                    ? 'Register a Satellite site under Node Sync and pair it with its token. Once connected, each Satellite automatically opens an outbound reverse tunnel here for one-click HTTPS Web Console and SSH access.'
                    : 'Try clearing your search filter to view all registered Satellites.'}
                </p>
              </div>
              {(status?.sites.length ?? 0) === 0 && syncEnabled && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => handleSelectSubTab('sync')}
                    className="inline-flex items-center gap-2 rounded-md bg-[#0284C7] px-4 py-2 text-xs font-medium text-white hover:bg-[#0369A1] cursor-pointer"
                  >
                    <Network className="h-3.5 w-3.5" />
                    <span>Open Node Sync</span>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#1E2734] bg-[#0B0F14]/60 text-[11px] font-medium text-[#94A3B8]">
                    <th className="py-2.5 pl-5 pr-4">Satellite Name</th>
                    <th className="py-2.5 px-4">ASL Nodes</th>
                    <th className="py-2.5 px-4">Reverse Tunnel</th>
                    <th className="py-2.5 px-4">Permissions</th>
                    <th className="py-2.5 pl-4 pr-5 text-right">Remote Access</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1E2734] text-xs">
                  {filteredSites.map((site) => {
                    const isActiveHttps =
                      activeSession?.kind === 'https' && activeSession.siteId === site.siteId;
                    const isActiveSsh =
                      activeSession?.kind === 'ssh' && activeSession.siteId === site.siteId;
                    const canHttps = site.tunnelConnected && site.allowRemoteHttps;
                    const canSsh = site.tunnelConnected && site.allowRemoteSsh;

                    return (
                      <tr
                        key={site.siteId}
                        className={`transition-colors ${
                          isActiveHttps || isActiveSsh
                            ? 'bg-[#17202D]/80'
                            : 'hover:bg-[#161D27]/70'
                        }`}
                      >
                        <td className="py-3 pl-5 pr-4 align-middle">
                          <div className="font-medium text-[#EEF2F6]">{site.siteName}</div>
                          <div className="mt-0.5 font-mono text-[11px] text-[#64748B]">
                            {site.remoteHostname ? `${site.remoteHostname}` : site.siteId}
                            {site.remotePlatform ? ` · ${site.remotePlatform}` : ''}
                          </div>
                        </td>

                        <td className="py-3 px-4 align-middle font-mono text-[11px] text-[#CBD5E1] tabular-nums">
                          {site.nodeNumbers.length > 0
                            ? site.nodeNumbers.slice(0, 4).join(', ') +
                              (site.nodeNumbers.length > 4 ? ` +${site.nodeNumbers.length - 4}` : '')
                            : '—'}
                        </td>

                        <td className="py-3 px-4 align-middle">
                          <div className="flex items-center gap-2">
                            <span
                              className={`h-2 w-2 rounded-full shrink-0 ${
                                site.tunnelConnected
                                  ? 'bg-[#22C55E]'
                                  : site.syncOnline
                                  ? 'bg-[#F59E0B]'
                                  : 'bg-[#475569]'
                              }`}
                              aria-hidden="true"
                            />
                            <span
                              className={
                                site.tunnelConnected
                                  ? 'text-[#22C55E] font-medium'
                                  : site.syncOnline
                                  ? 'text-[#F59E0B]'
                                  : 'text-[#64748B]'
                              }
                            >
                              {site.tunnelConnected
                                ? 'Tunnel Online'
                                : site.syncOnline
                                ? 'Sync Only (Update Satellite)'
                                : 'Offline'}
                            </span>
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] text-[#64748B] tabular-nums">
                            {site.tunnelConnected
                              ? `Connected ${formatRelativeTime(site.tunnelConnectedAt)}`
                              : `Last sync ${formatRelativeTime(site.lastHeartbeatAt)}`}
                          </div>
                        </td>

                        <td className="py-3 px-4 align-middle font-mono text-[11px] text-[#94A3B8] tabular-nums">
                          {site.tunnelConnected ? (
                            <>
                              <span className={site.allowRemoteHttps ? 'text-[#CBD5E1]' : 'text-[#64748B]'}>
                                HTTPS {site.allowRemoteHttps ? 'On' : 'Off'}
                              </span>
                              <span className="mx-1.5 text-[#334155]">·</span>
                              <span className={site.allowRemoteSsh ? 'text-[#CBD5E1]' : 'text-[#64748B]'}>
                                SSH :{site.sshPort} {site.allowRemoteSsh ? 'On' : 'Off'}
                              </span>
                            </>
                          ) : (
                            <span className="text-[#64748B]">Awaiting tunnel</span>
                          )}
                        </td>

                        <td className="py-3 pl-4 pr-5 align-middle text-right">
                          <div className="inline-flex items-center justify-end gap-2">
                            <button
                              type="button"
                              disabled={!canHttps || launchingSiteId === site.siteId}
                              onClick={() => void handleOpenHttpsConsole(site)}
                              title={
                                !site.tunnelConnected
                                  ? 'Satellite reverse tunnel is offline'
                                  : !site.allowRemoteHttps
                                  ? 'Remote HTTPS Web Console is disabled on this Satellite'
                                  : `Open ${site.siteName} Web Console over HTTPS tunnel`
                              }
                              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                                canHttps
                                  ? isActiveHttps
                                    ? 'bg-[#0284C7] text-white cursor-pointer'
                                    : 'border border-[#0284C7]/60 bg-[#0B2336] text-[#38BDF8] hover:bg-[#0284C7] hover:text-white cursor-pointer'
                                  : 'border border-[#1E2734] bg-[#0B0F14] text-[#475569] cursor-not-allowed'
                              }`}
                            >
                              <Globe className="h-3.5 w-3.5" />
                              <span>
                                {launchingSiteId === site.siteId ? 'Opening...' : 'HTTPS'}
                              </span>
                            </button>

                            <button
                              type="button"
                              disabled={!canSsh}
                              onClick={() => handleOpenSshWorkspace(site)}
                              title={
                                !site.tunnelConnected
                                  ? 'Satellite reverse tunnel is offline'
                                  : !site.allowRemoteSsh
                                  ? 'Remote SSH is disabled on this Satellite'
                                  : `Open interactive SSH command prompt on ${site.siteName}`
                              }
                              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                                canSsh
                                  ? isActiveSsh
                                    ? 'bg-[#16A34A] text-white cursor-pointer'
                                    : 'border border-[#222B38] bg-[#0B0F14] text-[#EEF2F6] hover:border-[#22C55E] hover:text-[#4ADE80] cursor-pointer'
                                  : 'border border-[#1E2734] bg-[#0B0F14] text-[#475569] cursor-not-allowed'
                              }`}
                            >
                              <TerminalIcon className="h-3.5 w-3.5" />
                              <span>SSH</span>
                            </button>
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
      )}

      {/* =================================================================== */}
      {/* ACTIVE REMOTE HTTPS WEB CONSOLE VIEWER                              */}
      {/* =================================================================== */}
      {activeSession?.kind === 'https' && (
        <section className="rounded-md border border-[#222B38] bg-[#11161D] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1E2734] bg-[#0E131A] px-4 py-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <Lock className="h-4 w-4 text-[#38BDF8] shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[#EEF2F6] truncate">
                  Remote Web Console — {activeSession.siteName}
                </div>
                <div className="font-mono text-[11px] text-[#64748B] truncate">
                  Reverse Tunnel Proxy · {activeSession.proxyPath}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleCopyProxyUrl(activeSession.proxyPath)}
                className="inline-flex items-center gap-1.5 rounded border border-[#222B38] bg-[#0B0F14] px-2.5 py-1.5 text-[11px] text-[#CBD5E1] hover:border-[#38BDF8] hover:text-[#EEF2F6] cursor-pointer"
              >
                {copiedProxyUrl ? <Check className="h-3.5 w-3.5 text-[#22C55E]" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedProxyUrl ? 'Copied' : 'Copy URL'}</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  setActiveSession((prev) =>
                    prev?.kind === 'https' ? { ...prev, iframeKey: Date.now() } : prev
                  )
                }
                className="inline-flex items-center gap-1.5 rounded border border-[#222B38] bg-[#0B0F14] px-2.5 py-1.5 text-[11px] text-[#CBD5E1] hover:border-[#38BDF8] hover:text-[#EEF2F6] cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Reload</span>
              </button>

              <button
                type="button"
                onClick={() => setExpandedWorkspace((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded border border-[#222B38] bg-[#0B0F14] px-2.5 py-1.5 text-[11px] text-[#CBD5E1] hover:border-[#38BDF8] hover:text-[#EEF2F6] cursor-pointer"
              >
                {expandedWorkspace ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
                <span>{expandedWorkspace ? 'Compact' : 'Expand'}</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveSession(null)}
                aria-label="Close remote Web Console"
                className="inline-flex items-center gap-1 rounded border border-[#222B38] bg-[#0B0F14] px-2.5 py-1.5 text-[11px] text-[#94A3B8] hover:border-[#EF4444] hover:text-[#FCA5A5] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
                <span>Close</span>
              </button>
            </div>
          </div>

          <iframe
            key={activeSession.iframeKey}
            src={activeSession.launchUrl}
            title={`Remote Web Console for ${activeSession.siteName}`}
            className={`w-full border-0 bg-[#0B0F14] ${
              expandedWorkspace ? 'h-[82vh]' : 'h-[660px]'
            }`}
          />
        </section>
      )}

      {/* =================================================================== */}
      {/* ACTIVE REMOTE SSH TERMINAL WORKSPACE                                */}
      {/* =================================================================== */}
      {activeSession?.kind === 'ssh' && (
        <section className="rounded-md border border-[#222B38] bg-[#11161D] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1E2734] bg-[#0E131A] px-4 py-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <TerminalIcon className="h-4 w-4 text-[#4ADE80] shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[#EEF2F6] truncate">
                  Remote SSH Prompt — {activeSession.siteName}
                </div>
                <div className="font-mono text-[11px] text-[#64748B] truncate tabular-nums">
                  {sshState === 'connected'
                    ? `${sshConnectedUser}@${activeSession.siteName} (127.0.0.1:${activeSession.sshPort} via reverse tunnel)`
                    : sshStatusMessage || `Target: 127.0.0.1:${activeSession.sshPort} via Satellite reverse tunnel`}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {sshState === 'connected' && (
                <button
                  type="button"
                  onClick={() => {
                    closeSshSocket();
                    setSshState('closed');
                    setSshStatusMessage('Disconnected from remote SSH session.');
                  }}
                  className="inline-flex items-center gap-1.5 rounded border border-[#DC2626]/50 bg-[#261114] px-2.5 py-1.5 text-[11px] text-[#FCA5A5] hover:bg-[#3A161A] cursor-pointer"
                >
                  <Power className="h-3.5 w-3.5" />
                  <span>Disconnect</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setExpandedWorkspace((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded border border-[#222B38] bg-[#0B0F14] px-2.5 py-1.5 text-[11px] text-[#CBD5E1] hover:border-[#38BDF8] hover:text-[#EEF2F6] cursor-pointer"
              >
                {expandedWorkspace ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
                <span>{expandedWorkspace ? 'Compact' : 'Expand'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  disposeTerminal();
                  setActiveSession(null);
                  setSshState('idle');
                }}
                aria-label="Close remote SSH terminal"
                className="inline-flex items-center gap-1 rounded border border-[#222B38] bg-[#0B0F14] px-2.5 py-1.5 text-[11px] text-[#94A3B8] hover:border-[#EF4444] hover:text-[#FCA5A5] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
                <span>Close</span>
              </button>
            </div>
          </div>

          {/* Inline SSH Authentication Bar (hidden while connected) */}
          {sshState !== 'connected' && (
            <form
              onSubmit={(e) => void handleConnectSsh(e)}
              className="border-b border-[#1E2734] bg-[#11161D] p-4 space-y-3"
            >
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label htmlFor="rc-ssh-user" className="block text-[11px] text-[#94A3B8]">
                    SSH Username
                  </label>
                  <input
                    id="rc-ssh-user"
                    type="text"
                    autoComplete="username"
                    value={sshUser}
                    onChange={(e) => setSshUser(e.target.value)}
                    placeholder="pi"
                    className="mt-1 w-40 rounded-md border border-[#222B38] bg-[#0B0F14] px-3 py-1.5 font-mono text-xs text-[#EEF2F6] focus:border-[#38BDF8] focus:outline-none"
                  />
                </div>

                <div>
                  <label htmlFor="rc-ssh-method" className="block text-[11px] text-[#94A3B8]">
                    Auth Method
                  </label>
                  <select
                    id="rc-ssh-method"
                    value={sshAuthMethod}
                    onChange={(e) =>
                      setSshAuthMethod(e.target.value === 'privateKey' ? 'privateKey' : 'password')
                    }
                    className="mt-1 rounded-md border border-[#222B38] bg-[#0B0F14] px-2.5 py-1.5 text-xs text-[#EEF2F6] focus:border-[#38BDF8] focus:outline-none"
                  >
                    <option value="password">Password</option>
                    <option value="privateKey">Private Key (PEM)</option>
                  </select>
                </div>

                {sshAuthMethod === 'password' ? (
                  <div className="flex-1 min-w-[200px] max-w-sm">
                    <label htmlFor="rc-ssh-pass" className="block text-[11px] text-[#94A3B8]">
                      SSH Password (never saved)
                    </label>
                    <input
                      id="rc-ssh-pass"
                      type="password"
                      autoComplete="current-password"
                      value={sshPassword}
                      onChange={(e) => setSshPassword(e.target.value)}
                      placeholder="Enter Satellite Linux password"
                      className="mt-1 w-full rounded-md border border-[#222B38] bg-[#0B0F14] px-3 py-1.5 font-mono text-xs text-[#EEF2F6] focus:border-[#38BDF8] focus:outline-none"
                    />
                  </div>
                ) : (
                  <div className="flex-1 min-w-[200px] max-w-sm">
                    <label htmlFor="rc-ssh-passphrase" className="block text-[11px] text-[#94A3B8]">
                      Key Passphrase (optional)
                    </label>
                    <input
                      id="rc-ssh-passphrase"
                      type="password"
                      value={sshPassphrase}
                      onChange={(e) => setSshPassphrase(e.target.value)}
                      placeholder="Leave blank if unencrypted"
                      className="mt-1 w-full rounded-md border border-[#222B38] bg-[#0B0F14] px-3 py-1.5 font-mono text-xs text-[#EEF2F6] focus:border-[#38BDF8] focus:outline-none"
                    />
                  </div>
                )}

                <button
                  type="submit"
                  disabled={sshState === 'connecting'}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#0284C7] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#0369A1] disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  <span>{sshState === 'connecting' ? 'Connecting...' : 'Connect SSH'}</span>
                </button>
              </div>

              {sshAuthMethod === 'privateKey' && (
                <div>
                  <label htmlFor="rc-ssh-key" className="block text-[11px] text-[#94A3B8]">
                    Private Key (PEM — sent once over encrypted WebSocket, never stored)
                  </label>
                  <textarea
                    id="rc-ssh-key"
                    rows={3}
                    value={sshPrivateKey}
                    onChange={(e) => setSshPrivateKey(e.target.value)}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    className="mt-1 w-full rounded-md border border-[#222B38] bg-[#0B0F14] px-3 py-2 font-mono text-[11px] text-[#EEF2F6] focus:border-[#38BDF8] focus:outline-none"
                  />
                </div>
              )}

              {sshState === 'error' && sshStatusMessage && (
                <div className="flex items-center gap-2 text-xs text-[#FCA5A5]">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#F87171]" />
                  <span>{sshStatusMessage}</span>
                </div>
              )}
            </form>
          )}

          {/* xterm.js Container */}
          <div
            ref={termContainerRef}
            className={`w-full bg-[#0B0F14] p-2.5 ${
              expandedWorkspace ? 'h-[74vh]' : 'h-[460px]'
            }`}
          />
        </section>
      )}

      {/* =================================================================== */}
      {/* RECENT TUNNEL & SESSION ACTIVITY LOG                                */}
      {/* =================================================================== */}
      {(status?.auditLog.length ?? 0) > 0 && (
        <section className="rounded-md border border-[#222B38] bg-[#11161D] overflow-hidden">
          <div className="border-b border-[#1E2734] px-5 py-3 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-[#CBD5E1]">Recent Remote Control Activity</h3>
            <span className="font-mono text-[11px] text-[#64748B] tabular-nums">
              {status!.auditLog.length} events
            </span>
          </div>
          <div className="max-h-48 overflow-y-auto divide-y divide-[#1E2734]/70 font-mono text-[11px]">
            {status!.auditLog.slice(0, 15).map((entry) => (
              <div key={entry.id} className="flex items-baseline gap-3 px-5 py-2">
                <span className="text-[#64748B] tabular-nums shrink-0">
                  {new Date(entry.timestamp).toLocaleTimeString()}
                </span>
                <span
                  className={`shrink-0 ${
                    entry.level === 'ERROR'
                      ? 'text-[#F87171]'
                      : entry.level === 'WARN'
                      ? 'text-[#F59E0B]'
                      : 'text-[#38BDF8]'
                  }`}
                >
                  {entry.level}
                </span>
                <span className="text-[#CBD5E1] break-words">{entry.message}</span>
              </div>
            ))}
          </div>
        </section>
      )}
        </div>
      )}
    </div>
  );
}
