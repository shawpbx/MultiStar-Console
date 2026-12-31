import { useCallback, useEffect, useState } from 'react';
import { FileCode2, Server, Sliders, Terminal, Wifi } from 'lucide-react';
import { ArchitectureView } from './components/ArchitectureView';
import { ConfigEditorView } from './components/ConfigEditorView';
import { CrossModeView } from './components/CrossModeView';
import { DgidConfigView } from './components/DgidConfigView';
import { FleetControlView } from './components/FleetControlView';
import { FleetStatusPage } from './components/FleetStatusPage';
import { KioskModeView } from './components/KioskModeView';
import { LiveActivityView } from './components/LiveActivityView';
import { LoginView, type AuthSessionResult } from './components/LoginView';
import { NetworkView } from './components/NetworkView';
import { RawLogView } from './components/RawLogView';
import { ServiceControlView } from './components/ServiceControlView';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import {
  apiFetch,
  setAuthToken,
  setOnUnauthorized,
  streamSseWithAuth,
} from './lib/authFetch';
import type {
  ConnectionsResponse,
  CrossModeBridgeId,
  CrossModeConfig,
  CrossModeSavePayload,
  DigitalModeId,
  HeardEntry,
  MmdvmConfig,
  MmdvmConfigSavePayload,
  NavTab,
  ServiceStatus,
  SetupSubTab,
  SystemUpdateStatus,
} from './types';

interface ToastMessage {
  id: number;
  tone: 'success' | 'error';
  text: string;
}

const SETUP_SUB_TABS: Array<{ id: SetupSubTab; label: string; icon: typeof Sliders }> = [
  { id: 'config', label: 'Configuration', icon: Sliders },
  { id: 'network', label: 'Networking', icon: Wifi },
  { id: 'service', label: 'Service', icon: Server },
  { id: 'logs', label: 'Raw Log', icon: Terminal },
  { id: 'install', label: 'Install & System', icon: FileCode2 },
];

interface AuthStatusState {
  checking: boolean;
  authenticated: boolean;
  needsSetup: boolean;
  envPasswordConfigured: boolean;
  httpsActive: boolean;
  username: string | null;
  defaultUsername: string;
}

export default function App() {
  const isStandaloneBeacon =
    typeof window !== 'undefined' &&
    (window.location.port === '3099' ||
      new URLSearchParams(window.location.search).get('view') === 'beacon');

  const [authState, setAuthState] = useState<AuthStatusState>({
    checking: true,
    authenticated: false,
    needsSetup: false,
    envPasswordConfigured: false,
    httpsActive: typeof window !== 'undefined' && window.location.protocol === 'https:',
    username: null,
    defaultUsername: 'admin',
  });

  const [isKioskRoute, setIsKioskRoute] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.location.pathname.replace(/\/+$/, '') === '/kiosk';
  });

  useEffect(() => {
    const syncPath = () => {
      setIsKioskRoute(window.location.pathname.replace(/\/+$/, '') === '/kiosk');
    };
    window.addEventListener('popstate', syncPath);
    return () => window.removeEventListener('popstate', syncPath);
  }, []);

  const handleLaunchKiosk = useCallback(() => {
    if (window.location.pathname.replace(/\/+$/, '') !== '/kiosk') {
      window.history.pushState({}, '', '/kiosk');
    }
    setIsKioskRoute(true);
  }, []);

  const handleExitKiosk = useCallback(() => {
    if (window.location.pathname.replace(/\/+$/, '') === '/kiosk') {
      window.history.pushState({}, '', '/');
    }
    setIsKioskRoute(false);
  }, []);

  const [activeTab, setActiveTab] = useState<NavTab>(isStandaloneBeacon ? 'beacon' : 'live');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [entries, setEntries] = useState<HeardEntry[]>([]);
  const [rawLines, setRawLines] = useState<string[]>([]);
  const [activeTransmission, setActiveTransmission] = useState<HeardEntry | null>(null);
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [config, setConfig] = useState<MmdvmConfig | null>(null);
  const [crossmode, setCrossmode] = useState<CrossModeConfig | null>(null);
  const [connections, setConnections] = useState<ConnectionsResponse | null>(null);

  const [loadingLogs, setLoadingLogs] = useState(true);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [loadingCrossmode, setLoadingCrossmode] = useState(true);
  const [loadingConnections, setLoadingConnections] = useState(true);
  const [streamState, setStreamState] = useState<'connecting' | 'connected' | 'reconnecting'>('connecting');
  const [logError, setLogError] = useState<string | null>(null);

  const [serviceBusy, setServiceBusy] = useState(false);
  const [dgidEnabled, setDgidEnabled] = useState<boolean>(false);
  const [dgidBusy, setDgidBusy] = useState<boolean>(false);
  const [updateState, setUpdateState] = useState<SystemUpdateStatus | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const pushToast = useCallback((tone: 'success' | 'error', text: string) => {
    const id = Date.now();
    setToast({ id, tone, text });
    window.setTimeout(() => {
      setToast((prev) => (prev && prev.id === id ? null : prev));
    }, 3600);
  }, []);

  const fetchConfig = useCallback(async () => {
    setLoadingConfig(true);
    try {
      const res = await apiFetch('/api/config');
      if (!res.ok) throw new Error('Unable to load MMDVM.ini');
      const data: MmdvmConfig = await res.json();
      setConfig(data);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Failed to load MMDVM.ini');
    } finally {
      setLoadingConfig(false);
    }
  }, [pushToast]);

  const fetchCrossmode = useCallback(async () => {
    setLoadingCrossmode(true);
    try {
      const res = await apiFetch('/api/crossmode');
      if (!res.ok) throw new Error('Unable to load CrossMode.ini');
      const data: CrossModeConfig = await res.json();
      setCrossmode(data);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Failed to load CrossMode.ini');
    } finally {
      setLoadingCrossmode(false);
    }
  }, [pushToast]);

  const fetchConnections = useCallback(async () => {
    setLoadingConnections(true);
    try {
      const res = await apiFetch('/api/connections');
      if (!res.ok) throw new Error('Unable to load talkgroup connections');
      const data: ConnectionsResponse = await res.json();
      setConnections(data);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Failed to load talkgroup connections');
    } finally {
      setLoadingConnections(false);
    }
  }, [pushToast]);

  const fetchUpdateState = useCallback(async () => {
    try {
      const res = await apiFetch('/api/system/update');
      if (!res.ok) return;
      const data: SystemUpdateStatus = await res.json();
      setUpdateState(data);
      if (data.status === 'updating') {
        setUpdateBusy(true);
      }
    } catch {
      // Non-fatal on initial load
    }
  }, []);

  const fetchDgidMode = useCallback(async () => {
    try {
      const res = await apiFetch('/api/ysf-services');
      if (!res.ok) return;
      const data = await res.json();
      if (data?.routingMode === 'dgidgateway' || data?.routingMode === 'ysfgateway') {
        setDgidEnabled(data.routingMode === 'dgidgateway');
      }
    } catch {
      // Non-fatal on initial load
    }
  }, []);

  const fetchAuthStatus = useCallback(async () => {
    try {
      const res = await apiFetch('/api/auth/status');
      if (!res.ok) throw new Error('Unable to check login status');
      const data = await res.json();
      setAuthState({
        checking: false,
        authenticated: Boolean(data.authenticated),
        needsSetup: Boolean(data.needsSetup),
        envPasswordConfigured: Boolean(data.envPasswordConfigured),
        httpsActive: Boolean(data.httpsActive),
        username: data.username ? String(data.username) : null,
        defaultUsername: data.defaultUsername ? String(data.defaultUsername) : 'admin',
      });
    } catch {
      setAuthState((prev) => ({
        ...prev,
        checking: false,
        authenticated: false,
      }));
    }
  }, []);

  useEffect(() => {
    setOnUnauthorized(() => {
      setAuthState((prev) => ({
        ...prev,
        checking: false,
        authenticated: false,
        username: null,
      }));
    });
    void fetchAuthStatus();
    return () => setOnUnauthorized(null);
  }, [fetchAuthStatus]);

  const handleAuthenticated = useCallback((session: AuthSessionResult) => {
    setAuthToken(session.token);
    setAuthState((prev) => ({
      ...prev,
      checking: false,
      authenticated: true,
      needsSetup: false,
      username: session.username,
    }));
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore network error on sign out
    } finally {
      setAuthToken(null);
      setAuthState((prev) => ({
        ...prev,
        authenticated: false,
        username: null,
      }));
      void fetchAuthStatus();
    }
  }, [fetchAuthStatus]);

  const handleChangePassword = useCallback(
    async (payload: { currentPassword: string; newPassword: string; username?: string }) => {
      const res = await apiFetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || 'Unable to update password.');
      }
      if (data.token) {
        setAuthToken(String(data.token));
      }
      pushToast('success', data.message || 'Password updated successfully.');
    },
    [pushToast],
  );

  useEffect(() => {
    if (!authState.authenticated) return;
    void fetchConfig();
    void fetchCrossmode();
    void fetchConnections();
    void fetchUpdateState();
    void fetchDgidMode();
  }, [
    authState.authenticated,
    fetchConfig,
    fetchCrossmode,
    fetchConnections,
    fetchUpdateState,
    fetchDgidMode,
  ]);

  useEffect(() => {
    if (!updateBusy || !authState.authenticated) return;
    let cancelled = false;
    let sawServerRestart = false;

    const redirectOrReload = () => {
      if (window.location.port === '8000') {
        window.location.href = `https://${window.location.hostname}${window.location.pathname}`;
      } else {
        window.location.reload();
      }
    };

    const timer = window.setInterval(async () => {
      if (cancelled) return;
      try {
        const res = await apiFetch('/api/system/update');
        if (!res.ok) return;
        const data: SystemUpdateStatus = await res.json();
        if (cancelled) return;
        setUpdateState(data);

        if (sawServerRestart && data.status !== 'updating') {
          setUpdateBusy(false);
          redirectOrReload();
          return;
        }

        if (data.status === 'completed') {
          setUpdateBusy(false);
          pushToast('success', data.message || 'MultiStarConsole updated from GitHub.');
          if (!data.mockMode) {
            window.setTimeout(redirectOrReload, 2500);
          }
        } else if (data.status === 'error') {
          setUpdateBusy(false);
          pushToast('error', data.message || 'GitHub update failed.');
        }
      } catch {
        // Expected briefly while multistarconsole-web.service restarts after a real update
        sawServerRestart = true;
      }
    }, 1200);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [updateBusy, authState.authenticated, pushToast]);

  // Real-time Server-Sent Events connection to MMDVM log tail (authenticated Bearer stream)
  useEffect(() => {
    if (!authState.authenticated) return;
    let controller: AbortController | null = null;
    let reconnectTimer: number | null = null;
    let unmounted = false;

    const connect = () => {
      if (unmounted) return;
      controller = new AbortController();
      setStreamState((prev) => (prev === 'connected' ? 'connected' : 'connecting'));

      void streamSseWithAuth(
        '/api/logs/stream',
        {
          onOpen: () => {
            if (unmounted) return;
            setStreamState('connected');
            setLogError(null);
          },
          onMessage: (raw) => {
            if (unmounted) return;
            try {
              const msg = JSON.parse(raw);
              if (msg.type === 'snapshot') {
                setEntries(Array.isArray(msg.entries) ? msg.entries : []);
                setRawLines(Array.isArray(msg.rawLines) ? msg.rawLines : []);
                setActiveTransmission(msg.activeTransmission || null);
                if (msg.status) setStatus(msg.status);
                setLoadingLogs(false);
              } else if (msg.type === 'line') {
                if (typeof msg.rawLine === 'string') {
                  setRawLines((prev) => [...prev.slice(-249), msg.rawLine]);
                }
                setActiveTransmission(msg.activeTransmission || null);
                if (msg.entry && msg.entry.status === 'completed') {
                  const incoming: HeardEntry = msg.entry;
                  setEntries((prev) => {
                    if (prev.some((item) => item.id === incoming.id)) return prev;
                    return [incoming, ...prev].slice(0, 150);
                  });
                }
                if (msg.activeTransmission !== undefined) {
                  setStatus((prev) => (prev ? { ...prev, activeTransmission: msg.activeTransmission } : prev));
                }
              } else if (msg.type === 'heartbeat' && msg.status) {
                setStatus(msg.status);
                setActiveTransmission(msg.status.activeTransmission || null);
              }
            } catch {
              // Ignore malformed SSE frames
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
  }, [authState.authenticated]);

  const handleServiceAction = async (action: 'start' | 'stop' | 'restart') => {
    setServiceBusy(true);
    try {
      const res = await apiFetch(`/api/service/${action}`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `Failed to ${action} MMDVMHost`);
      if (data.status) {
        setStatus(data.status);
        setActiveTransmission(data.status.activeTransmission || null);
      }
      const pastTense = action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'restarted';
      pushToast('success', `MMDVMHost ${pastTense} via systemd.`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : `Failed to ${action} MMDVMHost`);
    } finally {
      setServiceBusy(false);
    }
  };

  const parseJsonResponse = async (res: Response, fallbackError: string) => {
    const rawText = await res.text();
    let data: Record<string, unknown> = {};
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object') {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        if (!res.ok) {
          throw new Error(`${fallbackError} (${res.status}: ${rawText.slice(0, 160).trim() || res.statusText})`);
        }
        throw new Error(`${fallbackError}: server returned a non-JSON response.`);
      }
    }
    if (!res.ok) {
      const detail = typeof data.detail === 'string' && data.detail.trim() ? data.detail : fallbackError;
      throw new Error(detail);
    }
    return data;
  };

  const handleSaveConfig = async (
    payload: MmdvmConfigSavePayload,
    restartAfter: boolean,
  ) => {
    const res = await apiFetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await parseJsonResponse(res, 'Unable to write MMDVM.ini');
    if (data.config) {
      setConfig(data.config as MmdvmConfig);
    }
    void fetchConnections();
    if (restartAfter) {
      await handleServiceAction('restart');
    } else {
      pushToast('success', 'Saved changes to MMDVM.ini.');
    }
  };

  const handleSaveCrossMode = async (payload: CrossModeSavePayload) => {
    const res = await apiFetch('/api/crossmode', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await parseJsonResponse(res, 'Unable to write CrossMode.ini');
    if (data.crossmode) {
      setCrossmode(data.crossmode as CrossModeConfig);
    }
    pushToast(
      'success',
      payload.syncServices
        ? 'Saved CrossMode.ini and synced bridge services.'
        : 'Saved changes to CrossMode.ini.',
    );
  };

  const handleBridgeAction = async (
    bridge: CrossModeBridgeId,
    action: 'start' | 'stop' | 'restart',
  ) => {
    try {
      const res = await apiFetch(`/api/crossmode/${bridge}/${action}`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `Failed to ${action} ${bridge}`);
      if (data.crossmode) {
        setCrossmode(data.crossmode);
      }
      const pastTense = action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'restarted';
      pushToast('success', `${bridge.toUpperCase()} ${pastTense} via systemd.`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : `Failed to ${action} ${bridge}`);
    }
  };

  const handleConnectMode = async (mode: DigitalModeId, target: string, slot?: 1 | 2) => {
    try {
      const res = await apiFetch(`/api/connections/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(slot ? { target, slot } : { target }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `Failed to connect ${mode.toUpperCase()}`);
      if (data.connections) {
        setConnections(data.connections);
      }
      pushToast('success', data.message || `Linked ${mode.toUpperCase()} to ${target}.`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : `Failed to link ${mode.toUpperCase()}`);
    }
  };

  const handleDisconnectMode = async (mode: DigitalModeId, slot?: 1 | 2) => {
    try {
      const res = await apiFetch(`/api/connections/${mode}/disconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(slot ? { slot } : {}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `Failed to unlink ${mode.toUpperCase()}`);
      if (data.connections) {
        setConnections(data.connections);
      }
      pushToast('success', data.message || `Unlinked ${mode.toUpperCase()}.`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : `Failed to unlink ${mode.toUpperCase()}`);
    }
  };

  const handleToggleDgid = async (enabled: boolean) => {
    setDgidBusy(true);
    const mode = enabled ? 'dgidgateway' : 'ysfgateway';
    try {
      const res = await apiFetch('/api/ysf-services/routing-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to toggle DG-ID routing mode.');
      const resolvedMode = data?.data?.routingMode || mode;
      setDgidEnabled(resolvedMode === 'dgidgateway');
      void fetchConnections();
      pushToast(
        'success',
        data.message ||
          (resolvedMode === 'dgidgateway'
            ? 'DG-ID routing enabled (DGIdGateway active).'
            : 'DG-ID routing disabled (YSFGateway active).'),
      );
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Failed to toggle DG-ID routing.');
    } finally {
      setDgidBusy(false);
    }
  };

  const handleGitHubUpdate = async () => {
    if (updateBusy) return;
    setUpdateBusy(true);
    try {
      const res = await apiFetch('/api/system/update', { method: 'POST' });
      const rawText = await res.text();
      let data: { detail?: string; state?: SystemUpdateStatus } = {};
      if (rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = { detail: rawText.slice(0, 200) };
        }
      }
      if (!res.ok) {
        throw new Error(data.detail || `HTTP ${res.status}: Unable to start GitHub update`);
      }
      if (data.state) {
        setUpdateState(data.state);
      }
      pushToast('success', 'Pulling latest MultiStarConsole from GitHub...');
    } catch (err) {
      setUpdateBusy(false);
      const msg = err instanceof Error ? err.message : 'GitHub update failed';
      setUpdateState((prev) =>
        prev
          ? { ...prev, status: 'error', message: msg }
          : {
              status: 'error',
              step: 'failed',
              message: msg,
              currentCommit: null,
              remoteCommit: null,
              updateAvailable: false,
              repoUrl: 'https://github.com/shawpbx/MultiStar-Console.git',
              updatedAt: new Date().toISOString(),
              mockMode: false,
            },
      );
      pushToast('error', msg);
    }
  };

  const isSetupView =
    activeTab === 'config' ||
    activeTab === 'network' ||
    activeTab === 'service' ||
    activeTab === 'logs' ||
    activeTab === 'install';

  if (authState.checking) {
    return (
      <div className="min-h-screen bg-[#090D14] text-slate-400 flex items-center justify-center text-sm">
        Checking session…
      </div>
    );
  }

  if (!authState.authenticated) {
    return (
      <LoginView
        needsSetup={authState.needsSetup}
        httpsActive={authState.httpsActive}
        defaultUsername={authState.defaultUsername}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  if (isStandaloneBeacon) {
    return <FleetStatusPage standalone onNotify={pushToast} />;
  }

  if (isKioskRoute) {
    return (
      <KioskModeView
        entries={entries}
        activeTransmission={activeTransmission}
        status={status}
        config={config}
        connections={connections}
        dgidEnabled={dgidEnabled}
        dgidBusy={dgidBusy}
        serviceBusy={serviceBusy}
        streamState={streamState}
        onConnectMode={handleConnectMode}
        onDisconnectMode={handleDisconnectMode}
        onToggleDgid={handleToggleDgid}
        onServiceAction={handleServiceAction}
        onExitKiosk={handleExitKiosk}
        onNotify={pushToast}
      />
    );
  }

  return (
    <div className="min-h-screen flex bg-[#090D14] text-[#E6EDF5]">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        status={status}
        config={config}
        crossmode={crossmode}
        serviceBusy={serviceBusy}
        onServiceAction={(action) => void handleServiceAction(action)}
        updateState={updateState}
        updateBusy={updateBusy}
        onGitHubUpdate={() => void handleGitHubUpdate()}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        <TopBar
          activeTab={activeTab}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onLaunchKiosk={handleLaunchKiosk}
          username={authState.username}
          envPasswordConfigured={authState.envPasswordConfigured}
          onLogout={() => void handleLogout()}
          onChangePassword={handleChangePassword}
        />

        <main className="flex-1 px-5 lg:px-8 py-6 max-w-[1440px] w-full">
          {toast && (
            <div
              role="status"
              className={`mb-5 px-4 py-2.5 text-xs font-medium rounded-md border flex items-center justify-between ${
                toast.tone === 'success'
                  ? 'bg-emerald-950/35 border-emerald-500/35 text-emerald-300'
                  : 'bg-rose-950/35 border-rose-500/35 text-rose-300'
              }`}
            >
              <span>{toast.text}</span>
              <button
                type="button"
                onClick={() => setToast(null)}
                className="ml-4 text-slate-400 hover:text-slate-100"
              >
                Dismiss
              </button>
            </div>
          )}

          {isSetupView && (
            <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-[#1F2A3C]">
              <div>
                <h2 className="text-base font-semibold text-slate-100">Setup</h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Configure MMDVMHost hardware &amp; modes, Wi-Fi &amp; Hotspot networking, systemd services &amp; host power, logs, and system files.
                </p>
              </div>
              <div
                role="tablist"
                aria-label="Setup sections"
                className="inline-flex items-center gap-1 p-1 bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-x-auto self-start sm:self-auto"
              >
                {SETUP_SUB_TABS.map((item) => {
                  const Icon = item.icon;
                  const active = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setActiveTab(item.id)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                        active
                          ? 'bg-[#1D283A] text-cyan-300'
                          : 'text-slate-400 hover:text-slate-100'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {activeTab === 'live' && (
            <LiveActivityView
              entries={entries}
              activeTransmission={activeTransmission}
              status={status}
              config={config}
              connections={connections}
              loadingConnections={loadingConnections}
              onConnectMode={handleConnectMode}
              onDisconnectMode={handleDisconnectMode}
              onOpenConfig={() => setActiveTab('config')}
              dgidEnabled={dgidEnabled}
              dgidBusy={dgidBusy}
              onToggleDgid={handleToggleDgid}
              onOpenDgid={() => setActiveTab('dgid')}
              streamState={streamState}
              loading={loadingLogs}
              error={logError}
            />
          )}

          {activeTab === 'config' && (
            <ConfigEditorView
              config={config}
              loading={loadingConfig}
              onSaveConfig={handleSaveConfig}
            />
          )}

          {activeTab === 'network' && <NetworkView onNotify={pushToast} />}

          {activeTab === 'service' && (
            <ServiceControlView
              onNotify={pushToast}
              onMmdvmStatusChange={(nextStatus) => {
                setStatus(nextStatus);
                setActiveTransmission(nextStatus.activeTransmission || null);
              }}
            />
          )}

          {activeTab === 'dgid' && (
            <DgidConfigView
              onNotify={pushToast}
              onRoutingModeChange={(mode) => {
                setDgidEnabled(mode === 'dgidgateway');
                void fetchConnections();
              }}
            />
          )}

          {activeTab === 'crossmode' && (
            <CrossModeView
              crossmode={crossmode}
              loading={loadingCrossmode}
              onSaveCrossMode={handleSaveCrossMode}
              onBridgeAction={handleBridgeAction}
            />
          )}

          {activeTab === 'beacon' && <FleetStatusPage onNotify={pushToast} />}

          {activeTab === 'fleet' && <FleetControlView onNotify={pushToast} />}

          {activeTab === 'logs' && (
            <RawLogView
              rawLines={rawLines}
              logFile={status?.logFile || './logs/MMDVM.log'}
            />
          )}

          {activeTab === 'install' && (
            <ArchitectureView
              updateState={updateState}
              updateBusy={updateBusy}
              onGitHubUpdate={handleGitHubUpdate}
              onCheckUpdate={fetchUpdateState}
            />
          )}
        </main>
      </div>
    </div>
  );
}
