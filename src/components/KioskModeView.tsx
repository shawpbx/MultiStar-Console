import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  Keyboard,
  Link2,
  Lock,
  Monitor,
  Moon,
  Power,
  Radio,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Settings,
  Sun,
  Unlink,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/authFetch';
import type {
  ConnectionsResponse,
  DigitalModeId,
  HeardEntry,
  MmdvmConfig,
  NetworkStatusResponse,
  ServiceStatus,
  ServicesOverviewResponse,
  WifiScanNetwork,
  YsfServicesResponse,
} from '../types';
import { TouchKeyboardModal } from './TouchKeyboardModal';

type KioskTab = 'status' | 'nodes' | 'wifi' | 'system';
type NightLevel = 'off' | 'dim' | 'night' | 'red';
type NodePanelMode = DigitalModeId | 'dgid';
type DisplayProfile = 'auto' | 'elecrow-1024x600' | 'official-800x480';

interface KioskModeViewProps {
  entries: HeardEntry[];
  activeTransmission: HeardEntry | null;
  status: ServiceStatus | null;
  config: MmdvmConfig | null;
  connections: ConnectionsResponse | null;
  dgidEnabled: boolean;
  dgidBusy: boolean;
  serviceBusy: boolean;
  streamState: 'connecting' | 'connected' | 'reconnecting';
  onConnectMode: (mode: DigitalModeId, target: string, slot?: 1 | 2) => Promise<void>;
  onDisconnectMode: (mode: DigitalModeId, slot?: 1 | 2) => Promise<void>;
  onToggleDgid: (enabled: boolean) => Promise<void>;
  onServiceAction: (action: 'start' | 'stop' | 'restart') => Promise<void>;
  onExitKiosk: () => void;
  onNotify: (tone: 'success' | 'error', text: string) => void;
}

const NIGHT_STORAGE_KEY = 'multistar_kiosk_night_level';
const DISPLAY_PROFILE_STORAGE_KEY = 'multistar_kiosk_display_profile';

const MODE_PRESETS: Record<
  DigitalModeId,
  {
    label: string;
    prefix: string;
    numeric: boolean;
    placeholder: string;
    presets: Array<{ value: string; label: string }>;
  }
> = {
  dmr: {
    label: 'DMR',
    prefix: 'TG ',
    numeric: true,
    placeholder: 'Talkgroup (e.g. 3100)',
    presets: [
      { value: '91', label: 'TG 91 · WW' },
      { value: '93', label: 'TG 93 · NA' },
      { value: '3100', label: 'TG 3100 · USA' },
      { value: '3166', label: 'TG 3166 · TAC' },
      { value: '9990', label: 'TG 9990 · Parrot' },
    ],
  },
  ysf: {
    label: 'YSF',
    prefix: '',
    numeric: false,
    placeholder: 'Room name or 5-digit ID',
    presets: [
      { value: 'US-AmericaLink', label: 'AmericaLink' },
      { value: 'US-CQ-US', label: 'US-CQ-US' },
      { value: 'US-FloridaLink', label: 'FloridaLink' },
      { value: 'Parrot', label: 'YSF Parrot' },
    ],
  },
  dstar: {
    label: 'D-Star',
    prefix: '',
    numeric: false,
    placeholder: 'Reflector (e.g. REF030C)',
    presets: [
      { value: 'REF001C', label: 'REF001C' },
      { value: 'REF030C', label: 'REF030C' },
      { value: 'XRF001C', label: 'XRF001C' },
      { value: 'DCS006A', label: 'DCS006A' },
    ],
  },
  p25: {
    label: 'P25',
    prefix: 'TG ',
    numeric: true,
    placeholder: 'P25 TG (e.g. 10200)',
    presets: [
      { value: '10200', label: 'TG 10200 · WW' },
      { value: '10310', label: 'TG 10310 · USA' },
      { value: '10100', label: 'TG 10100 · Parrot' },
    ],
  },
  nxdn: {
    label: 'NXDN',
    prefix: 'TG ',
    numeric: true,
    placeholder: 'NXDN TG (e.g. 65000)',
    presets: [
      { value: '65000', label: 'TG 65000 · WW' },
      { value: '3100', label: 'TG 3100 · USA' },
      { value: '10', label: 'TG 10 · Parrot' },
    ],
  },
};

function formatFreqMhz(hz?: number): string {
  if (!hz || !Number.isFinite(hz)) return '—';
  return `${(hz / 1_000_000).toFixed(4)} MHz`;
}

function formatTimeShort(timestamp: string): string {
  const parts = timestamp.split(' ');
  return parts[1] ? parts[1].slice(0, 8) : timestamp;
}

function formatUptime(seconds?: number | null): string {
  if (seconds === null || seconds === undefined || seconds < 0) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function stripCidr(cidr?: string | null): string | null {
  if (!cidr) return null;
  return cidr.split('/')[0] || cidr;
}

export function KioskModeView({
  entries,
  activeTransmission,
  status,
  config,
  connections,
  dgidEnabled,
  dgidBusy,
  serviceBusy,
  streamState,
  onConnectMode,
  onDisconnectMode,
  onToggleDgid,
  onServiceAction,
  onExitKiosk,
  onNotify,
}: KioskModeViewProps) {
  const [activeTab, setActiveTab] = useState<KioskTab>('status');
  const [toast, setToast] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  // Night / Dim screen overlay state
  const [nightLevel, setNightLevel] = useState<NightLevel>(() => {
    try {
      const saved = window.localStorage.getItem(NIGHT_STORAGE_KEY);
      if (saved === 'off' || saved === 'dim' || saved === 'night' || saved === 'red') {
        return saved;
      }
    } catch {
      // ignore storage failure
    }
    return 'off';
  });

  // Touchscreen Display Profile (Auto / ELECROW 7" 1024x600 IPS HD / Official 7" 800x480)
  const [displayProfile, setDisplayProfile] = useState<DisplayProfile>(() => {
    try {
      const saved = window.localStorage.getItem(DISPLAY_PROFILE_STORAGE_KEY);
      if (saved === 'auto' || saved === 'elecrow-1024x600' || saved === 'official-800x480') {
        return saved;
      }
    } catch {
      // ignore storage failure
    }
    return 'auto';
  });
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1024,
    height: typeof window !== 'undefined' ? window.innerHeight : 600,
  }));

  useEffect(() => {
    const onResize = () => {
      setViewportSize({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const updateDisplayProfile = (profile: DisplayProfile) => {
    setDisplayProfile(profile);
    try {
      window.localStorage.setItem(DISPLAY_PROFILE_STORAGE_KEY, profile);
    } catch {
      // ignore storage failure
    }
  };

  const isHd1024 =
    displayProfile === 'elecrow-1024x600' ||
    (displayProfile === 'auto' && viewportSize.width >= 960 && viewportSize.height >= 540);

  // When previewing an explicit 7" hardware profile on a large desktop monitor, frame to exact native pixels
  const isLargeDesktop = viewportSize.width > 1140 && viewportSize.height > 680;
  const previewFrameClass =
    isLargeDesktop && displayProfile === 'elecrow-1024x600'
      ? 'w-[1024px] h-[600px] rounded-2xl border border-[#243247] shadow-2xl shadow-black/70'
      : isLargeDesktop && displayProfile === 'official-800x480'
        ? 'w-[800px] h-[480px] rounded-2xl border border-[#243247] shadow-2xl shadow-black/70'
        : 'w-full h-dvh';

  // Nodes tab state
  const [nodeMode, setNodeMode] = useState<NodePanelMode>('dmr');
  const [dmrSlot, setDmrSlot] = useState<1 | 2>(2);
  const [nodeActionBusy, setNodeActionBusy] = useState<string | null>(null);
  const [ysfServices, setYsfServices] = useState<YsfServicesResponse | null>(null);

  // Wi-Fi / Travel tab state
  const [network, setNetwork] = useState<NetworkStatusResponse | null>(null);
  const [loadingNetwork, setLoadingNetwork] = useState(false);
  const [scanningWifi, setScanningWifi] = useState(false);
  const [scanResults, setScanResults] = useState<WifiScanNetwork[]>([]);
  const [wifiSsid, setWifiSsid] = useState('');
  const [wifiPassword, setWifiPassword] = useState('');
  const [showWifiPassword, setShowWifiPassword] = useState(false);
  const [wifiBusy, setWifiBusy] = useState<string | null>(null);

  // System tab state
  const [servicesOverview, setServicesOverview] = useState<ServicesOverviewResponse | null>(null);
  const [allStarBusy, setAllStarBusy] = useState(false);
  const [confirmPower, setConfirmPower] = useState<'reboot' | 'shutdown' | null>(null);
  const [powerBusy, setPowerBusy] = useState(false);

  // Built-in on-screen virtual keyboard modal state
  const [keyboardState, setKeyboardState] = useState<{
    open: boolean;
    field: 'wifi-ssid' | 'wifi-password' | 'custom-target';
    title: string;
    initialValue: string;
    placeholder: string;
    isPassword: boolean;
    initialMode: 'letters' | 'symbols' | 'numeric';
    confirmLabel: string;
  }>({
    open: false,
    field: 'wifi-password',
    title: 'Wi-Fi Password',
    initialValue: '',
    placeholder: 'Enter password…',
    isPassword: true,
    initialMode: 'letters',
    confirmLabel: 'Done',
  });

  const flashBanner = useCallback(
    (tone: 'success' | 'error', text: string) => {
      setToast({ tone, text });
      onNotify(tone, text);
    },
    [onNotify],
  );

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const updateNightLevel = (level: NightLevel) => {
    setNightLevel(level);
    try {
      window.localStorage.setItem(NIGHT_STORAGE_KEY, level);
    } catch {
      // ignore storage error
    }
  };

  const cycleNightQuick = () => {
    const order: NightLevel[] = ['off', 'dim', 'night', 'red'];
    const next = order[(order.indexOf(nightLevel) + 1) % order.length];
    updateNightLevel(next);
  };

  // Sync DMR slot from active connections
  useEffect(() => {
    if (connections?.modes.dmr.slot) {
      setDmrSlot(connections.modes.dmr.slot);
    }
  }, [connections]);

  const fetchNetworkStatus = useCallback(async (silent = false) => {
    if (!silent) setLoadingNetwork(true);
    try {
      const res = await apiFetch('/api/network');
      if (!res.ok) return;
      const data = (await res.json()) as NetworkStatusResponse;
      setNetwork(data);
    } catch {
      // ignore transient network poll error
    } finally {
      setLoadingNetwork(false);
    }
  }, []);

  const fetchServicesOverview = useCallback(async () => {
    try {
      const res = await apiFetch('/api/services');
      if (!res.ok) return;
      const data = (await res.json()) as ServicesOverviewResponse;
      setServicesOverview(data);
    } catch {
      // ignore
    }
  }, []);

  const fetchYsfServices = useCallback(async () => {
    try {
      const res = await apiFetch('/api/ysf-services');
      if (!res.ok) return;
      const data = (await res.json()) as YsfServicesResponse;
      setYsfServices(data);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void fetchNetworkStatus(true);
    void fetchServicesOverview();
    void fetchYsfServices();
    const timer = window.setInterval(() => {
      void fetchNetworkStatus(true);
      void fetchServicesOverview();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [fetchNetworkStatus, fetchServicesOverview, fetchYsfServices]);

  // Derived active link & telemetry summaries
  const connectedModes = useMemo(() => {
    if (!connections) return [];
    const order: DigitalModeId[] = ['dmr', 'ysf', 'dstar', 'p25', 'nxdn'];
    return order
      .map((id) => connections.modes[id])
      .filter((item) => item && item.connected && item.target);
  }, [connections]);

  const primaryLink = connectedModes[0] || null;
  const lastHeardLimit = Math.max(5, Math.min(50, config?.lastHeardLimit ?? 20));
  const visibleHeard = useMemo(() => entries.slice(0, lastHeardLimit), [entries, lastHeardLimit]);

  const wlanIface = useMemo(
    () =>
      network?.interfaces.find((i) => i.name === (network.wifiInterface || 'wlan0')) ||
      network?.interfaces.find((i) => i.type === 'wifi') ||
      null,
    [network],
  );
  const ethIface = useMemo(
    () =>
      network?.interfaces.find((i) => i.name === 'eth0') ||
      network?.interfaces.find((i) => i.type === 'ethernet') ||
      null,
    [network],
  );

  const ethNatIp =
    ethIface?.ipv4 ||
    stripCidr(network?.nat.ethShareCidr) ||
    network?.ethSetup.ipAddress ||
    '192.168.50.1';

  // Radio actions
  const handleUnlinkActive = async () => {
    if (connectedModes.length === 0) {
      flashBanner('error', 'No active talkgroup or reflector is currently linked.');
      return;
    }
    setNodeActionBusy('unlink-all');
    try {
      for (const link of connectedModes) {
        await onDisconnectMode(link.mode, link.mode === 'dmr' ? link.slot || dmrSlot : undefined);
      }
    } finally {
      setNodeActionBusy(null);
    }
  };

  const handleQuickConnect = async (mode: DigitalModeId, target: string) => {
    const clean = target.trim();
    if (!clean) return;
    setNodeActionBusy(`connect:${mode}:${clean}`);
    try {
      await onConnectMode(mode, clean, mode === 'dmr' ? dmrSlot : undefined);
    } finally {
      setNodeActionBusy(null);
    }
  };

  const handleQuickDisconnect = async (mode: DigitalModeId) => {
    setNodeActionBusy(`disconnect:${mode}`);
    try {
      await onDisconnectMode(mode, mode === 'dmr' ? dmrSlot : undefined);
    } finally {
      setNodeActionBusy(null);
    }
  };

  const handleRestartAllStar = async () => {
    setAllStarBusy(true);
    try {
      const res = await apiFetch('/api/services/asterisk.service/restart', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || 'Unable to restart AllStar (asterisk.service).');
      }
      if (data.overview) {
        setServicesOverview(data.overview as ServicesOverviewResponse);
      }
      flashBanner('success', 'AllStar (asterisk.service) restarted.');
    } catch (err) {
      flashBanner(
        'error',
        err instanceof Error ? err.message : 'AllStar service is not installed or unavailable.',
      );
    } finally {
      setAllStarBusy(false);
    }
  };

  // Wi-Fi actions
  const handleWifiScan = async () => {
    setScanningWifi(true);
    try {
      const res = await apiFetch('/api/network/wifi/scan', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.detail || 'Wi-Fi scan failed.');
      const list = Array.isArray(json.networks) ? (json.networks as WifiScanNetwork[]) : [];
      setScanResults(list);
      flashBanner('success', `Found ${list.length} nearby Wi-Fi network${list.length === 1 ? '' : 's'}.`);
    } catch (err) {
      flashBanner('error', err instanceof Error ? err.message : 'Wi-Fi scan failed.');
    } finally {
      setScanningWifi(false);
    }
  };

  const handleWifiConnect = async () => {
    const cleanSsid = wifiSsid.trim();
    if (!cleanSsid) {
      flashBanner('error', 'Select or enter a Wi-Fi SSID first.');
      return;
    }
    setWifiBusy('connect');
    try {
      const res = await apiFetch('/api/network/wifi/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ssid: cleanSsid,
          password: wifiPassword,
          iface: network?.wifiInterface || undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.detail || `Failed to join ${cleanSsid}.`);
      if (json.network) setNetwork(json.network as NetworkStatusResponse);
      setWifiPassword('');
      flashBanner('success', json.message || `Joined ${cleanSsid}.`);
    } catch (err) {
      flashBanner('error', err instanceof Error ? err.message : `Failed to join ${cleanSsid}.`);
    } finally {
      setWifiBusy(null);
    }
  };

  const handleActivateSavedProfile = async (profileName: string, ssid: string) => {
    setWifiBusy(`activate:${profileName}`);
    try {
      const res = await apiFetch('/api/network/wifi/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: profileName }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.detail || `Failed to connect to ${ssid}.`);
      if (json.network) setNetwork(json.network as NetworkStatusResponse);
      flashBanner('success', json.message || `Connected to ${ssid}.`);
    } catch (err) {
      flashBanner('error', err instanceof Error ? err.message : `Failed to connect to ${ssid}.`);
    } finally {
      setWifiBusy(null);
    }
  };

  const handleToggleApOrClient = async () => {
    const apActive = Boolean(network?.hotspot.active);
    setWifiBusy('ap-toggle');
    try {
      if (apActive) {
        const res = await apiFetch('/api/network/wifi/client-mode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ iface: network?.wifiInterface || undefined }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.detail || 'Unable to switch to Wi-Fi Client mode.');
        if (Array.isArray(json.networks)) setScanResults(json.networks as WifiScanNetwork[]);
        if (json.network) setNetwork(json.network as NetworkStatusResponse);
        flashBanner('success', json.message || 'Switched to Wi-Fi Client mode.');
      } else {
        const res = await apiFetch('/api/network/hotspot/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            iface: network?.wifiInterface || network?.hotspot.iface || 'wlan0',
            ssid: network?.hotspot.ssid || 'MultiStar-Hotspot',
            band: network?.hotspot.band || 'bg',
            channel: network?.hotspot.channel || 6,
            cidr: network?.hotspot.cidr || '10.42.0.1/24',
            autoFallbackOnBoot: network?.hotspot.autoFallbackOnBoot ?? true,
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.detail || 'Unable to start MultiStar-AP.');
        if (json.network) setNetwork(json.network as NetworkStatusResponse);
        flashBanner('success', json.message || 'MultiStar-AP hotspot started.');
      }
    } catch (err) {
      flashBanner('error', err instanceof Error ? err.message : 'Unable to switch Wi-Fi mode.');
    } finally {
      setWifiBusy(null);
    }
  };

  // Host power confirmation action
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
      if (!res.ok) throw new Error(data.detail || `Failed to ${action} Raspberry Pi.`);
      flashBanner(
        'success',
        data.message || (action === 'reboot' ? 'Rebooting Raspberry Pi…' : 'Shutting down Raspberry Pi…'),
      );
      setConfirmPower(null);
    } catch (err) {
      flashBanner('error', err instanceof Error ? err.message : `Unable to ${action} Raspberry Pi.`);
    } finally {
      setPowerBusy(false);
    }
  };

  // Keyboard modal opener helpers
  const openWifiSsidKeyboard = () => {
    setKeyboardState({
      open: true,
      field: 'wifi-ssid',
      title: 'Wi-Fi Network Name (SSID)',
      initialValue: wifiSsid,
      placeholder: 'Enter hotel or travel SSID…',
      isPassword: false,
      initialMode: 'letters',
      confirmLabel: 'Use SSID',
    });
  };

  const openWifiPasswordKeyboard = () => {
    setKeyboardState({
      open: true,
      field: 'wifi-password',
      title: wifiSsid ? `Wi-Fi Password · ${wifiSsid}` : 'Wi-Fi Password',
      initialValue: wifiPassword,
      placeholder: 'Enter Wi-Fi passphrase…',
      isPassword: true,
      initialMode: 'letters',
      confirmLabel: 'Set Password',
    });
  };

  const openCustomTargetKeyboard = (mode: DigitalModeId) => {
    const spec = MODE_PRESETS[mode];
    setKeyboardState({
      open: true,
      field: 'custom-target',
      title: `Link ${spec.label} Target`,
      initialValue: connections?.modes[mode]?.target || '',
      placeholder: spec.placeholder,
      isPassword: false,
      initialMode: spec.numeric ? 'numeric' : 'letters',
      confirmLabel: 'Link Now',
    });
  };

  const handleKeyboardConfirm = (val: string) => {
    const targetField = keyboardState.field;
    setKeyboardState((prev) => ({ ...prev, open: false }));
    if (targetField === 'wifi-ssid') {
      setWifiSsid(val.trim());
    } else if (targetField === 'wifi-password') {
      setWifiPassword(val);
    } else if (targetField === 'custom-target' && nodeMode !== 'dgid') {
      const cleaned = val.trim();
      if (cleaned) {
        void handleQuickConnect(nodeMode, cleaned);
      }
    }
  };

  // Live TX / RX hero presentation
  const isLiveTx = Boolean(activeTransmission && activeTransmission.source === 'Net');
  const isLiveRx = Boolean(activeTransmission && activeTransmission.source === 'RF');
  const isRunning = Boolean(status?.running);

  const heroTone = isLiveTx
    ? {
        border: 'border-rose-500/70',
        bg: 'bg-rose-950/25',
        label: 'TX ACTIVE · NETWORK TO RF',
        badgeText: 'text-rose-300',
        callsignText: 'text-rose-100',
      }
    : isLiveRx
      ? {
          border: 'border-emerald-500/70',
          bg: 'bg-emerald-950/25',
          label: 'RX ACTIVE · LOCAL RF',
          badgeText: 'text-emerald-300',
          callsignText: 'text-emerald-100',
        }
      : {
          border: 'border-[#1E293B]',
          bg: 'bg-[#11161D]',
          label: isRunning ? 'STANDBY · MONITORING' : 'MMDVMHOST STOPPED',
          badgeText: isRunning ? 'text-[#38BDF8]' : 'text-amber-300',
          callsignText: 'text-slate-100',
        };

  const displayCallsign = activeTransmission
    ? activeTransmission.callsign
    : config?.callsign || 'N0CALL';

  const displayTargetLine = activeTransmission
    ? `${activeTransmission.mode} · ${activeTransmission.target}`
    : primaryLink
      ? `${primaryLink.label} · ${primaryLink.mode === 'dmr' ? `TG ${primaryLink.target} · TS${primaryLink.slot || 2}` : primaryLink.target}`
      : dgidEnabled
        ? 'YSF DG-ID Routing Active'
        : 'Ready · No Static Link';

  const allStarService = useMemo(
    () => servicesOverview?.services.find((s) => s.unit === 'asterisk.service') || null,
    [servicesOverview],
  );

  return (
    <div
      className={
        isLargeDesktop && displayProfile !== 'auto'
          ? 'min-h-dvh w-full bg-[#06090D] flex flex-col items-center justify-center p-4 gap-2 select-none'
          : 'w-full h-dvh overflow-hidden bg-[#0B0F14]'
      }
    >
      {isLargeDesktop && displayProfile !== 'auto' && (
        <div className="w-full max-w-[1024px] flex items-center justify-between text-xs text-slate-400 px-1">
          <span className="font-mono">
            {displayProfile === 'elecrow-1024x600'
              ? 'ELECROW 7" IPS HD Capacitive Preview · 1024×600'
              : 'Official Raspberry Pi 7" Preview · 800×480'}
          </span>
          <button
            type="button"
            onClick={() => updateDisplayProfile('auto')}
            className="text-[#38BDF8] hover:underline font-medium"
          >
            Fill Full Window (Auto)
          </button>
        </div>
      )}
      <div
        className={`relative overflow-hidden bg-[#0B0F14] text-[#E6EDF5] flex flex-col select-none ${previewFrameClass}`}
      >
      {/* Top Compact Status Bar (48px on 800x480, 56px on ELECROW 1024x600 IPS HD) */}
      <header
        className={`${
          isHd1024 ? 'h-14 px-4' : 'h-12 px-3'
        } shrink-0 bg-[#11161D] border-b border-[#1E293B] flex items-center justify-between gap-2 overflow-hidden`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className={`h-2.5 w-2.5 rounded-full shrink-0 ${
              streamState === 'connected'
                ? 'bg-emerald-400'
                : streamState === 'reconnecting'
                  ? 'bg-amber-400'
                  : 'bg-slate-500'
            }`}
            aria-label={`Live stream ${streamState}`}
          />
          <span className="font-mono text-base font-bold text-slate-100 tracking-tight whitespace-nowrap shrink-0">
            {config?.callsign || 'MultiStar'}
          </span>
          <span className="text-slate-600 shrink-0" aria-hidden="true">
            ·
          </span>
          <span className="font-mono text-xs text-[#38BDF8] tabular-nums whitespace-nowrap truncate">
            {formatFreqMhz(config?.rxFrequency)}
          </span>
          {wlanIface?.ipv4 && (
            <>
              <span className="text-slate-600 hidden sm:inline shrink-0" aria-hidden="true">
                ·
              </span>
              <span className="font-mono text-xs text-slate-400 tabular-nums hidden sm:inline whitespace-nowrap shrink-0">
                {wlanIface.ipv4}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0 relative z-[45]">
          <button
            type="button"
            onClick={cycleNightQuick}
            aria-label="Toggle screen dim or night mode"
            className={`min-h-[40px] px-2.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 active:scale-[0.97] transition-colors ${
              nightLevel !== 'off'
                ? 'border-[#38BDF8] bg-[#38BDF8]/20 text-[#38BDF8]'
                : 'border-[#243247] bg-[#0B0F14] text-slate-300'
            }`}
          >
            {nightLevel === 'off' ? (
              <Sun className="h-4 w-4 text-amber-300 shrink-0" />
            ) : (
              <Moon className="h-4 w-4 text-[#38BDF8] shrink-0" />
            )}
            <span>
              {nightLevel === 'off'
                ? 'Bright'
                : nightLevel === 'dim'
                  ? 'Dim 60%'
                  : nightLevel === 'night'
                    ? 'Night 30%'
                    : 'Red Night'}
            </span>
          </button>

          <button
            type="button"
            onClick={onExitKiosk}
            className="min-h-[40px] px-3 rounded-lg border border-[#243247] bg-[#0B0F14] text-xs font-semibold text-slate-200 flex items-center gap-1.5 whitespace-nowrap shrink-0 active:bg-[#1E293B]"
          >
            <ArrowLeft className="h-4 w-4 text-[#38BDF8] shrink-0" />
            <span>Desktop</span>
          </button>
        </div>
      </header>

      {/* Inline Toast Feedback (Overlay so layout never shifts on 800x480) */}
      {toast && (
        <div
          role="status"
          className={`absolute top-13 left-3 right-3 z-30 px-3.5 py-2 rounded-lg border text-xs font-medium flex items-center justify-between gap-2 shadow-lg ${
            toast.tone === 'success'
              ? 'bg-[#0D211B]/95 border-emerald-500/60 text-emerald-200'
              : 'bg-[#251018]/95 border-rose-500/60 text-rose-200'
          }`}
        >
          <span className="truncate">{toast.text}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="text-slate-300 px-2 py-0.5 shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Main Content Area (368px tall at 800x480) */}
      <main className="flex-1 min-h-0 overflow-hidden">
        {/* TAB 1: STATUS */}
        {activeTab === 'status' && (
          <div className="h-full p-2.5 grid grid-cols-12 gap-2.5 overflow-hidden">
            {/* Left: Live TX/RX Indicator + Big Quick Controls */}
            <div className="col-span-5 h-full min-h-0 flex flex-col gap-2">
              <section
                className={`flex-1 min-h-0 rounded-xl border p-3 flex flex-col justify-between overflow-hidden transition-colors ${heroTone.bg} ${heroTone.border}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={`text-xs font-bold tracking-wider truncate ${heroTone.badgeText}`}>
                    {heroTone.label}
                  </span>
                  {activeTransmission?.ber !== null && activeTransmission?.ber !== undefined && (
                    <span className="font-mono text-xs text-slate-300 tabular-nums shrink-0">
                      BER {activeTransmission.ber.toFixed(1)}%
                    </span>
                  )}
                </div>

                <div className="my-auto py-1">
                  <div
                    className={`font-mono ${
                      isHd1024 ? 'text-4xl' : 'text-3xl'
                    } font-bold tracking-tight truncate tabular-nums ${heroTone.callsignText}`}
                  >
                    {displayCallsign}
                  </div>
                  <div
                    className={`mt-1 ${
                      isHd1024 ? 'text-base' : 'text-sm'
                    } font-medium text-[#38BDF8] truncate`}
                  >
                    {displayTargetLine}
                  </div>
                  <div className={`mt-1 ${isHd1024 ? 'text-sm' : 'text-xs'} text-slate-400 truncate`}>
                    {activeTransmission
                      ? `${activeTransmission.source === 'RF' ? 'RF Input' : 'Network Stream'} · ${formatTimeShort(activeTransmission.timestamp)}`
                      : connectedModes.length > 1
                        ? connectedModes.map((m) => `${m.label} ${m.target}`).join(' · ')
                        : `DMR ID ${config?.dmrId || '—'}${config?.dmrIdSuffix || ''} · ${config?.duplex ? 'Duplex' : 'Simplex'}`}
                  </div>
                </div>

                <div className="flex items-center justify-between text-xs text-slate-400 pt-1.5 border-t border-white/10">
                  <span className="truncate">
                    {isRunning ? 'MMDVMHost Running' : 'MMDVMHost Stopped'}
                  </span>
                  <span className="font-mono tabular-nums shrink-0">
                    {entries.length} heard
                  </span>
                </div>
              </section>

              {/* Big One-Tap Action Buttons (min 48px tall) */}
              <div className="grid grid-cols-2 gap-2 shrink-0">
                <button
                  type="button"
                  disabled={nodeActionBusy !== null || connectedModes.length === 0}
                  onClick={() => void handleUnlinkActive()}
                  className="min-h-[50px] px-2.5 rounded-xl border border-rose-500/50 bg-rose-950/35 text-rose-100 font-semibold text-sm flex items-center justify-center gap-1.5 disabled:opacity-45 active:scale-[0.97] transition-transform whitespace-nowrap"
                >
                  <Unlink className="h-4 w-4 shrink-0" />
                  <span>{nodeActionBusy === 'unlink-all' ? 'Unlinking…' : 'Unlink'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveTab('nodes')}
                  className="min-h-[50px] px-2.5 rounded-xl bg-[#38BDF8] text-[#0B0F14] font-bold text-sm flex items-center justify-center gap-1.5 active:scale-[0.97] transition-transform whitespace-nowrap"
                >
                  <Link2 className="h-4 w-4 shrink-0" />
                  <span>Switch TG</span>
                </button>
              </div>

              <button
                type="button"
                disabled={serviceBusy}
                onClick={() => void onServiceAction('restart')}
                className="min-h-[48px] w-full px-3 rounded-xl border border-[#243247] bg-[#11161D] text-slate-100 font-semibold text-sm flex items-center justify-center gap-2 disabled:opacity-50 active:bg-[#1E293B] active:scale-[0.98] transition-all shrink-0 whitespace-nowrap"
              >
                <RotateCw className={`h-4 w-4 text-[#38BDF8] shrink-0 ${serviceBusy ? 'animate-spin' : ''}`} />
                <span>{serviceBusy ? 'Restarting MMDVMHost…' : 'Restart MMDVMHost'}</span>
              </button>
            </div>

            {/* Right: Scrolling Last Heard Feed with Large Readable Text */}
            <section className="col-span-7 h-full min-h-0 rounded-xl border border-[#1E293B] bg-[#11161D] flex flex-col overflow-hidden">
              <div className="px-3 py-2 border-b border-[#1E293B] flex items-center justify-between shrink-0">
                <h2 className="text-sm font-semibold text-slate-100">Last Heard</h2>
                <span className="text-xs text-slate-400 font-mono tabular-nums">
                  {visibleHeard.length} recent
                </span>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#1A2434]">
                {visibleHeard.length === 0 ? (
                  <div className="h-full flex items-center justify-center px-4 text-center text-sm text-slate-400">
                    Listening for DMR / YSF / digital voice traffic…
                  </div>
                ) : (
                  visibleHeard.map((item) => (
                    <div
                      key={item.id}
                      className={`${
                        isHd1024 ? 'min-h-[58px] px-3.5 py-2.5' : 'min-h-[54px] px-3 py-2'
                      } flex items-center justify-between gap-2`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline gap-2">
                          <span
                            className={`font-mono ${
                              isHd1024 ? 'text-lg' : 'text-base'
                            } font-bold text-slate-100 truncate`}
                          >
                            {item.callsign}
                          </span>
                          <span
                            className={`${
                              isHd1024 ? 'text-sm' : 'text-xs'
                            } font-medium text-[#38BDF8] truncate`}
                          >
                            {item.target}
                          </span>
                        </div>
                        <div className="text-xs text-slate-400 flex items-center gap-1.5 truncate">
                          <span>{item.mode}</span>
                          <span aria-hidden="true">·</span>
                          <span>{item.source}</span>
                          {item.duration !== null && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono tabular-nums">{item.duration.toFixed(1)}s</span>
                            </>
                          )}
                          {item.ber !== null && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono tabular-nums">BER {item.ber.toFixed(1)}%</span>
                            </>
                          )}
                        </div>
                      </div>
                      <span className="font-mono text-xs text-slate-400 tabular-nums shrink-0">
                        {formatTimeShort(item.timestamp)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        )}

        {/* TAB 2: NODES (Talkgroups, Reflectors, DG-ID, Quick Restarts) */}
        {activeTab === 'nodes' && (
          <div className="h-full p-2.5 flex flex-col gap-2 overflow-hidden">
            {/* Mode Selector Row (48px touch tabs) */}
            <div className="grid grid-cols-6 gap-1.5 shrink-0">
              {(
                [
                  { id: 'dmr', label: 'DMR' },
                  { id: 'ysf', label: 'YSF' },
                  { id: 'dgid', label: 'DG-ID' },
                  { id: 'dstar', label: 'D-Star' },
                  { id: 'p25', label: 'P25' },
                  { id: 'nxdn', label: 'NXDN' },
                ] as Array<{ id: NodePanelMode; label: string }>
              ).map((item) => {
                const active = nodeMode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setNodeMode(item.id)}
                    className={`min-h-[48px] rounded-xl border text-sm font-bold transition-colors whitespace-nowrap active:scale-[0.97] ${
                      active
                        ? 'bg-[#38BDF8] border-[#38BDF8] text-[#0B0F14]'
                        : 'bg-[#11161D] border-[#243247] text-slate-200'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            {/* Active Mode Panel */}
            {nodeMode === 'dgid' ? (
              <div className="flex-1 min-h-0 rounded-xl border border-[#1E293B] bg-[#11161D] p-3 flex flex-col gap-2.5 overflow-hidden">
                <div className="flex items-center justify-between gap-2 shrink-0">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-100">
                      YSF DG-ID Routing Mode
                    </div>
                    <div className="text-xs text-slate-400 truncate">
                      {dgidEnabled
                        ? 'DGIdGateway active — switch rooms from your radio DG-ID'
                        : 'YSFGateway active — standard reflector linking'}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={dgidBusy}
                    onClick={() => void onToggleDgid(!dgidEnabled)}
                    className={`min-h-[48px] px-4 rounded-xl font-bold text-sm shrink-0 active:scale-[0.97] transition-all ${
                      dgidEnabled
                        ? 'bg-emerald-500/20 border border-emerald-500/60 text-emerald-200'
                        : 'bg-[#38BDF8] text-[#0B0F14]'
                    }`}
                  >
                    {dgidBusy
                      ? 'Switching…'
                      : dgidEnabled
                        ? 'DG-ID Enabled (Tap to Disable)'
                        : 'Enable DG-ID Gateway'}
                  </button>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 gap-2 content-start">
                  {(ysfServices?.dgIdGateway.routes || []).length > 0 ? (
                    ysfServices!.dgIdGateway.routes.map((route) => (
                      <div
                        key={`${route.dgId}-${route.type}`}
                        className="min-h-[54px] px-3 py-2 rounded-xl border border-[#243247] bg-[#0B0F14] flex flex-col justify-center"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-mono text-sm font-bold text-[#38BDF8]">
                            DG-ID {route.dgId}
                          </span>
                          <span className="text-xs text-slate-400">{route.type}</span>
                        </div>
                        <div className="text-xs text-slate-300 truncate">
                          {route.comment || route.address || 'Local route'}
                        </div>
                      </div>
                    ))
                  ) : (
                    <div className="col-span-full py-6 text-center text-sm text-slate-400">
                      No DG-ID routes configured yet. Use YSF presets or enable DG-ID Gateway above.
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex-1 min-h-0 rounded-xl border border-[#1E293B] bg-[#11161D] p-3 flex flex-col gap-2.5 overflow-hidden">
                {/* Current Mode Status & Controls */}
                <div className="flex items-center justify-between gap-2 shrink-0">
                  <div className="min-w-0">
                    <div className="text-xs text-slate-400">
                      Current {MODE_PRESETS[nodeMode].label} Link
                    </div>
                    <div className="font-mono text-base font-bold text-slate-100 truncate">
                      {connections?.modes[nodeMode]?.connected && connections.modes[nodeMode].target
                        ? `${MODE_PRESETS[nodeMode].prefix}${connections.modes[nodeMode].target}${
                            nodeMode === 'dmr' ? ` · TS${connections.modes.dmr.slot || dmrSlot}` : ''
                          }`
                        : 'Not Linked'}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {nodeMode === 'dmr' && (
                      <div className="inline-flex rounded-xl border border-[#243247] bg-[#0B0F14] p-0.5">
                        {([1, 2] as const).map((slot) => (
                          <button
                            key={slot}
                            type="button"
                            onClick={() => setDmrSlot(slot)}
                            className={`min-h-[44px] px-3 rounded-lg text-xs font-bold transition-colors ${
                              dmrSlot === slot
                                ? 'bg-[#38BDF8] text-[#0B0F14]'
                                : 'text-slate-300'
                            }`}
                          >
                            TS{slot}
                          </button>
                        ))}
                      </div>
                    )}

                    <button
                      type="button"
                      disabled={nodeActionBusy !== null}
                      onClick={() => void handleQuickDisconnect(nodeMode)}
                      className="min-h-[48px] px-3.5 rounded-xl border border-rose-500/50 bg-rose-950/35 text-rose-100 font-semibold text-sm flex items-center gap-1.5 disabled:opacity-50 active:scale-[0.97]"
                    >
                      <Unlink className="h-4 w-4 shrink-0" />
                      <span>Unlink</span>
                    </button>
                  </div>
                </div>

                {/* Preset Touch Buttons + Custom Keyboard Button */}
                <div
                  className={`flex-1 min-h-0 overflow-y-auto grid ${
                    isHd1024 ? 'grid-cols-4 gap-2.5' : 'grid-cols-3 gap-2'
                  } content-start`}
                >
                  {MODE_PRESETS[nodeMode].presets.map((preset) => {
                    const isActive =
                      connections?.modes[nodeMode]?.connected &&
                      connections.modes[nodeMode]?.target.toLowerCase() ===
                        preset.value.toLowerCase();
                    const busy = nodeActionBusy === `connect:${nodeMode}:${preset.value}`;
                    return (
                      <button
                        key={preset.value}
                        type="button"
                        disabled={nodeActionBusy !== null}
                        onClick={() => void handleQuickConnect(nodeMode, preset.value)}
                        className={`min-h-[52px] px-3 rounded-xl border text-sm font-semibold flex items-center justify-center text-center transition-all active:scale-[0.97] disabled:opacity-50 ${
                          isActive
                            ? 'bg-[#38BDF8]/20 border-[#38BDF8] text-[#38BDF8]'
                            : 'bg-[#0B0F14] border-[#243247] text-slate-100 active:bg-[#1E293B]'
                        }`}
                      >
                        <span className="truncate">{busy ? 'Linking…' : preset.label}</span>
                      </button>
                    );
                  })}

                  <button
                    type="button"
                    disabled={nodeActionBusy !== null}
                    onClick={() => openCustomTargetKeyboard(nodeMode)}
                    className="min-h-[52px] px-3 rounded-xl border border-[#38BDF8]/50 bg-[#0B0F14] text-[#38BDF8] font-semibold text-sm flex items-center justify-center gap-1.5 active:bg-[#38BDF8]/15 active:scale-[0.97]"
                  >
                    <Keyboard className="h-4 w-4 shrink-0" />
                    <span>Custom…</span>
                  </button>
                </div>
              </div>
            )}

            {/* Bottom Quick Service Actions Row (min 48px) */}
            <div className="grid grid-cols-3 gap-2 shrink-0">
              <button
                type="button"
                disabled={nodeActionBusy !== null || connectedModes.length === 0}
                onClick={() => void handleUnlinkActive()}
                className="min-h-[48px] px-2.5 rounded-xl border border-rose-500/45 bg-rose-950/30 text-rose-100 font-semibold text-sm flex items-center justify-center gap-1.5 disabled:opacity-45 active:scale-[0.97] whitespace-nowrap"
              >
                <Unlink className="h-4 w-4 shrink-0" />
                <span>Unlink All</span>
              </button>

              <button
                type="button"
                disabled={serviceBusy}
                onClick={() => void onServiceAction('restart')}
                className="min-h-[48px] px-2.5 rounded-xl border border-[#243247] bg-[#11161D] text-slate-100 font-semibold text-sm flex items-center justify-center gap-1.5 disabled:opacity-50 active:bg-[#1E293B] whitespace-nowrap"
              >
                <RotateCw className={`h-4 w-4 text-[#38BDF8] shrink-0 ${serviceBusy ? 'animate-spin' : ''}`} />
                <span>Restart MMDVM</span>
              </button>

              <button
                type="button"
                disabled={allStarBusy}
                onClick={() => void handleRestartAllStar()}
                className="min-h-[48px] px-2.5 rounded-xl border border-[#243247] bg-[#11161D] text-slate-100 font-semibold text-sm flex items-center justify-center gap-1.5 disabled:opacity-50 active:bg-[#1E293B] whitespace-nowrap"
              >
                <RotateCcw className={`h-4 w-4 text-amber-300 shrink-0 ${allStarBusy ? 'animate-spin' : ''}`} />
                <span>{allStarBusy ? 'Restarting…' : 'Restart AllStar'}</span>
              </button>
            </div>
          </div>
        )}

        {/* TAB 3: WI-FI / TRAVEL */}
        {activeTab === 'wifi' && (
          <div className="h-full p-2.5 flex flex-col gap-2 overflow-hidden">
            {/* Top Network IP & AP Fallback Strip */}
            <div className="grid grid-cols-3 gap-2 shrink-0">
              <div className="px-3 py-2 rounded-xl border border-[#1E293B] bg-[#11161D] min-w-0">
                <div className="text-[11px] font-medium text-slate-400 truncate">
                  wlan0 · {wlanIface?.mode === 'ap' ? 'AP Mode' : wlanIface?.ssid || 'Wi-Fi Client'}
                </div>
                <div className="font-mono text-sm font-bold text-[#38BDF8] tabular-nums truncate">
                  {wlanIface?.ipv4 || 'Not connected'}
                </div>
              </div>

              <div className="px-3 py-2 rounded-xl border border-[#1E293B] bg-[#11161D] min-w-0">
                <div className="text-[11px] font-medium text-slate-400 truncate">
                  eth0 NAT · {network?.nat.wifiToEthEnabled ? 'Sharing Active' : 'Direct / NAT'}
                </div>
                <div className="font-mono text-sm font-bold text-slate-100 tabular-nums truncate">
                  {ethNatIp}
                </div>
              </div>

              <div className="px-3 py-2 rounded-xl border border-[#1E293B] bg-[#11161D] min-w-0">
                <div className="text-[11px] font-medium text-slate-400 truncate">
                  MultiStar-AP Fallback
                </div>
                <div
                  className={`font-mono text-sm font-bold truncate ${
                    network?.hotspot.active
                      ? 'text-amber-300'
                      : network?.hotspot.autoFallbackOnBoot
                        ? 'text-emerald-300'
                        : 'text-slate-400'
                  }`}
                >
                  {network?.hotspot.active
                    ? `Active · ${network.hotspot.ipAddress}`
                    : network?.hotspot.autoFallbackOnBoot
                      ? `Armed · ${network.hotspot.ssid}`
                      : 'Disabled'}
                </div>
              </div>
            </div>

            {/* Split Body: Left Scan/Saved List · Right Join Panel with Touch Keyboard */}
            <div className="flex-1 min-h-0 grid grid-cols-12 gap-2.5 overflow-hidden">
              {/* Left: Nearby Scan + Saved Networks */}
              <section className="col-span-7 h-full min-h-0 rounded-xl border border-[#1E293B] bg-[#11161D] flex flex-col overflow-hidden">
                <div className="p-2 border-b border-[#1E293B] flex items-center justify-between gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={scanningWifi}
                    onClick={() => void handleWifiScan()}
                    className="min-h-[48px] flex-1 px-3 rounded-lg bg-[#38BDF8] text-[#0B0F14] font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-60 active:scale-[0.98]"
                  >
                    <RefreshCw className={`h-4 w-4 shrink-0 ${scanningWifi ? 'animate-spin' : ''}`} />
                    <span>{scanningWifi ? 'Scanning Wi-Fi…' : 'Scan Hotel / Nearby Wi-Fi'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={loadingNetwork}
                    onClick={() => void fetchNetworkStatus(false)}
                    aria-label="Refresh network status"
                    className="min-h-[48px] min-w-[48px] rounded-lg border border-[#243247] bg-[#0B0F14] text-slate-200 flex items-center justify-center active:bg-[#1E293B]"
                  >
                    <RefreshCw className={`h-4 w-4 ${loadingNetwork ? 'animate-spin' : ''}`} />
                  </button>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#1A2434]">
                  {scanResults.length > 0 &&
                    scanResults.map((net) => {
                      const selected = wifiSsid === net.ssid;
                      return (
                        <button
                          key={`scan-${net.ssid}-${net.freqMhz}`}
                          type="button"
                          onClick={() => {
                            setWifiSsid(net.ssid);
                            setWifiPassword('');
                          }}
                          className={`w-full min-h-[54px] px-3 py-2 flex items-center justify-between gap-2 text-left transition-colors ${
                            selected ? 'bg-[#38BDF8]/15' : 'active:bg-[#192231]'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="text-sm font-semibold text-slate-100 truncate">
                                {net.ssid}
                              </span>
                              {net.inUse && (
                                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                              )}
                            </div>
                            <div className="text-xs text-slate-400 flex items-center gap-1.5">
                              <span>{net.band}</span>
                              <span aria-hidden="true">·</span>
                              <span>{net.security || 'Open'}</span>
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {net.security && net.security.toLowerCase() !== 'open' && (
                              <Lock className="h-3.5 w-3.5 text-slate-400" />
                            )}
                            <span className="font-mono text-xs font-semibold text-[#38BDF8] tabular-nums">
                              {net.signal}%
                            </span>
                          </div>
                        </button>
                      );
                    })}

                  {/* Saved Profiles */}
                  {(network?.savedWifiProfiles || []).length > 0 && (
                    <>
                      <div className="px-3 py-1.5 bg-[#0B0F14]/70 text-[11px] font-semibold text-slate-400">
                        Saved Wi-Fi Profiles (Tap to Connect)
                      </div>
                      {network!.savedWifiProfiles.map((prof) => {
                        const busy = wifiBusy === `activate:${prof.name}`;
                        return (
                          <button
                            key={`saved-${prof.name}`}
                            type="button"
                            disabled={wifiBusy !== null}
                            onClick={() => void handleActivateSavedProfile(prof.name, prof.ssid)}
                            className="w-full min-h-[54px] px-3 py-2 flex items-center justify-between gap-2 text-left active:bg-[#192231] disabled:opacity-50"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="text-sm font-semibold text-slate-100 truncate">
                                {prof.ssid}
                              </div>
                              <div className="text-xs text-slate-400">
                                Priority {prof.priority} · {prof.active ? 'Connected' : 'Saved'}
                              </div>
                            </div>
                            <span
                              className={`text-xs font-semibold shrink-0 ${
                                prof.active ? 'text-emerald-400' : 'text-[#38BDF8]'
                              }`}
                            >
                              {busy ? 'Joining…' : prof.active ? 'Active' : 'Connect'}
                            </span>
                          </button>
                        );
                      })}
                    </>
                  )}

                  {scanResults.length === 0 && (network?.savedWifiProfiles || []).length === 0 && (
                    <div className="h-full flex items-center justify-center p-4 text-center text-sm text-slate-400">
                      Tap “Scan Hotel / Nearby Wi-Fi” above to find networks.
                    </div>
                  )}
                </div>
              </section>

              {/* Right: Join Selected Wi-Fi (Tap Input -> On-Screen Keyboard Modal) */}
              <section className="col-span-5 h-full min-h-0 rounded-xl border border-[#1E293B] bg-[#11161D] p-3 flex flex-col justify-between gap-2 overflow-y-auto">
                <div className="space-y-2">
                  <div>
                    <div className="text-xs font-medium text-slate-400 mb-1">
                      Network Name (SSID)
                    </div>
                    <button
                      type="button"
                      onClick={openWifiSsidKeyboard}
                      className="w-full min-h-[48px] px-3 rounded-lg border border-[#243247] bg-[#0B0F14] flex items-center justify-between gap-2 text-left active:border-[#38BDF8]"
                    >
                      <span
                        className={`text-sm font-mono truncate ${
                          wifiSsid ? 'text-slate-100' : 'text-slate-500'
                        }`}
                      >
                        {wifiSsid || 'Tap to type SSID…'}
                      </span>
                      <Keyboard className="h-4 w-4 text-[#38BDF8] shrink-0" />
                    </button>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-xs font-medium text-slate-400">
                        Wi-Fi Password
                      </span>
                      {wifiPassword.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowWifiPassword((prev) => !prev)}
                          className="text-xs text-[#38BDF8] flex items-center gap-1"
                        >
                          {showWifiPassword ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                          <span>{showWifiPassword ? 'Hide' : 'Show'}</span>
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={openWifiPasswordKeyboard}
                      className="w-full min-h-[48px] px-3 rounded-lg border border-[#243247] bg-[#0B0F14] flex items-center justify-between gap-2 text-left active:border-[#38BDF8]"
                    >
                      <span
                        className={`text-sm font-mono truncate ${
                          wifiPassword ? 'text-slate-100' : 'text-slate-500'
                        }`}
                      >
                        {wifiPassword
                          ? showWifiPassword
                            ? wifiPassword
                            : '•'.repeat(wifiPassword.length)
                          : 'Tap for Keyboard…'}
                      </span>
                      <Keyboard className="h-4 w-4 text-[#38BDF8] shrink-0" />
                    </button>
                  </div>
                </div>

                <div className="space-y-2 pt-1">
                  <button
                    type="button"
                    disabled={wifiBusy !== null || !wifiSsid.trim()}
                    onClick={() => void handleWifiConnect()}
                    className="w-full min-h-[50px] px-3 rounded-xl bg-[#38BDF8] text-[#0B0F14] font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-45 active:scale-[0.98]"
                  >
                    <Wifi className="h-4 w-4 shrink-0" />
                    <span>{wifiBusy === 'connect' ? 'Connecting…' : 'Connect Wi-Fi'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={wifiBusy !== null}
                    onClick={() => void handleToggleApOrClient()}
                    className="w-full min-h-[48px] px-3 rounded-xl border border-[#243247] bg-[#0B0F14] text-slate-200 font-semibold text-xs flex items-center justify-center gap-1.5 disabled:opacity-50 active:bg-[#1E293B]"
                  >
                    {network?.hotspot.active ? (
                      <>
                        <Wifi className="h-4 w-4 text-emerald-400 shrink-0" />
                        <span>
                          {wifiBusy === 'ap-toggle' ? 'Switching…' : 'Switch to Wi-Fi Client'}
                        </span>
                      </>
                    ) : (
                      <>
                        <WifiOff className="h-4 w-4 text-amber-300 shrink-0" />
                        <span>
                          {wifiBusy === 'ap-toggle' ? 'Starting…' : 'Start MultiStar-AP'}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              </section>
            </div>
          </div>
        )}

        {/* TAB 4: SYSTEM (Display Profile, Screen Dim / Night Mode, Reboot Pi, Shutdown Pi) */}
        {activeTab === 'system' && (
          <div className={`h-full ${isHd1024 ? 'p-3 gap-3' : 'p-2.5 gap-2.5'} grid grid-cols-12 overflow-hidden`}>
            {/* Left: Display Hardware Profile & Screen Dim / Night Mode */}
            <div className="col-span-6 h-full min-h-0 flex flex-col gap-2 overflow-y-auto">
              {/* Touchscreen Display Profile (ELECROW 7" 1024x600 IPS HD / Official 7" 800x480) */}
              <section className="rounded-xl border border-[#1E293B] bg-[#11161D] p-2.5 flex flex-col gap-2 shrink-0">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Monitor className="h-4 w-4 text-[#38BDF8] shrink-0" />
                    <h2 className="text-xs font-semibold text-slate-100 truncate">
                      7&quot; Touchscreen Profile
                    </h2>
                  </div>
                  <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                    {viewportSize.width}×{viewportSize.height}
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'auto', label: 'Auto' },
                      { id: 'elecrow-1024x600', label: 'ELECROW 1024×600' },
                      { id: 'official-800x480', label: 'Pi 7" 800×480' },
                    ] as Array<{ id: DisplayProfile; label: string }>
                  ).map((prof) => {
                    const active = displayProfile === prof.id;
                    return (
                      <button
                        key={prof.id}
                        type="button"
                        onClick={() => updateDisplayProfile(prof.id)}
                        className={`min-h-[48px] px-2 rounded-lg border text-xs font-semibold flex items-center justify-center text-center leading-tight active:scale-[0.97] transition-all ${
                          active
                            ? 'bg-[#38BDF8] border-[#38BDF8] text-[#0B0F14]'
                            : 'bg-[#0B0F14] border-[#243247] text-slate-200'
                        }`}
                      >
                        {prof.label}
                      </button>
                    );
                  })}
                </div>
                <div className="font-mono text-[11px] text-slate-400 truncate">
                  Pi 5/4/3 HDMI setup: sudo multistarconsole-touchscreen --profile elecrow-7-1024x600
                </div>
              </section>

              {/* Screen Dim / Night Mode */}
              <section className="flex-1 min-h-0 rounded-xl border border-[#1E293B] bg-[#11161D] p-2.5 flex flex-col justify-between gap-2">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold text-slate-100">
                    Screen Dim &amp; Night Mode
                  </h2>
                  <span className="text-[11px] text-slate-400">Dark-room overlay</span>
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      { id: 'off', label: 'Bright · 100%', icon: Sun },
                      { id: 'dim', label: 'Dim · 60%', icon: Moon },
                      { id: 'night', label: 'Night · 30%', icon: Moon },
                      { id: 'red', label: 'Red Night', icon: Moon },
                    ] as Array<{ id: NightLevel; label: string; icon: typeof Sun }>
                  ).map((opt) => {
                    const Icon = opt.icon;
                    const active = nightLevel === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => updateNightLevel(opt.id)}
                        className={`min-h-[48px] px-2.5 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition-all active:scale-[0.97] ${
                          active
                            ? 'bg-[#38BDF8] border-[#38BDF8] text-[#0B0F14]'
                            : 'bg-[#0B0F14] border-[#243247] text-slate-200'
                        }`}
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        <span className="truncate">{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>

            {/* Right: Raspberry Pi Power, Services & Host Telemetry */}
            <div className="col-span-6 h-full min-h-0 rounded-xl border border-[#1E293B] bg-[#11161D] p-3 flex flex-col justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Host Power &amp; Radio Daemons
                </h2>
                <div className="mt-1 text-xs text-slate-400 font-mono flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                  <span>{servicesOverview?.hostname || network?.hostname || 'multistar-pi'}</span>
                  <span aria-hidden="true">·</span>
                  <span>Up {formatUptime(servicesOverview?.hostUptimeSeconds)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{servicesOverview?.platform || 'Linux'}</span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={serviceBusy}
                  onClick={() => void onServiceAction('restart')}
                  className="min-h-[48px] px-2.5 rounded-xl border border-[#243247] bg-[#0B0F14] text-slate-100 font-semibold text-xs flex items-center justify-center gap-1.5 disabled:opacity-50 active:bg-[#1E293B]"
                >
                  <RotateCw className={`h-4 w-4 text-[#38BDF8] shrink-0 ${serviceBusy ? 'animate-spin' : ''}`} />
                  <span className="truncate">Restart MMDVM</span>
                </button>

                <button
                  type="button"
                  disabled={allStarBusy}
                  onClick={() => void handleRestartAllStar()}
                  className="min-h-[48px] px-2.5 rounded-xl border border-[#243247] bg-[#0B0F14] text-slate-100 font-semibold text-xs flex items-center justify-center gap-1.5 disabled:opacity-50 active:bg-[#1E293B]"
                >
                  <RotateCcw className={`h-4 w-4 text-amber-300 shrink-0 ${allStarBusy ? 'animate-spin' : ''}`} />
                  <span className="truncate">
                    {allStarBusy
                      ? 'Restarting…'
                      : allStarService?.installed === false
                        ? 'AllStar N/A'
                        : 'Restart AllStar'}
                  </span>
                </button>
              </div>

              <div className="space-y-2">
                <button
                  type="button"
                  disabled={powerBusy}
                  onClick={() => setConfirmPower('reboot')}
                  className="w-full min-h-[52px] px-4 rounded-xl border border-amber-500/55 bg-amber-950/30 text-amber-100 font-bold text-sm flex items-center justify-center gap-2 active:scale-[0.98]"
                >
                  <RotateCcw className="h-5 w-5 text-amber-300 shrink-0" />
                  <span>Reboot Raspberry Pi</span>
                </button>

                <button
                  type="button"
                  disabled={powerBusy}
                  onClick={() => setConfirmPower('shutdown')}
                  className="w-full min-h-[52px] px-4 rounded-xl border border-rose-500/55 bg-rose-950/30 text-rose-100 font-bold text-sm flex items-center justify-center gap-2 active:scale-[0.98]"
                >
                  <Power className="h-5 w-5 text-rose-300 shrink-0" />
                  <span>Shutdown Raspberry Pi</span>
                </button>
              </div>

              <button
                type="button"
                onClick={onExitKiosk}
                className="w-full min-h-[48px] px-4 rounded-xl border border-[#243247] bg-[#0B0F14] text-slate-200 font-semibold text-xs flex items-center justify-center gap-2 active:bg-[#1E293B]"
              >
                <ArrowLeft className="h-4 w-4 text-[#38BDF8] shrink-0" />
                <span>Exit Kiosk to Full Dashboard</span>
              </button>
            </div>
          </div>
        )}
      </main>

      {/* Bottom 4-Tab Touch Navigation Bar (64px on 800x480, 68px on 1024x600 HD) */}
      <nav
        aria-label="Kiosk navigation"
        className={`${
          isHd1024 ? 'h-[68px]' : 'h-16'
        } shrink-0 grid grid-cols-4 bg-[#11161D] border-t border-[#1E293B]`}
      >
        {(
          [
            { id: 'status', label: 'Status', icon: Radio },
            { id: 'nodes', label: 'Nodes', icon: Link2 },
            { id: 'wifi', label: 'Wi-Fi / Travel', icon: Wifi },
            { id: 'system', label: 'System', icon: Settings },
          ] as Array<{ id: KioskTab; label: string; icon: typeof Radio }>
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              aria-current={active ? 'page' : undefined}
              className={`min-h-[56px] flex flex-col items-center justify-center gap-1 transition-colors relative active:bg-[#192231] ${
                active ? 'text-[#38BDF8] bg-[#38BDF8]/10' : 'text-slate-400'
              }`}
            >
              {active && (
                <span
                  className="absolute top-0 left-3 right-3 h-0.5 bg-[#38BDF8] rounded-b-full"
                  aria-hidden="true"
                />
              )}
              <Icon className="h-5 w-5 shrink-0" />
              <span className="text-xs font-semibold whitespace-nowrap">{tab.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Safe Power Confirmation Modal */}
      {confirmPower && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={confirmPower === 'reboot' ? 'Confirm Reboot' : 'Confirm Shutdown'}
          className="absolute inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md rounded-2xl border border-[#243247] bg-[#11161D] p-5 space-y-4">
            <div className="flex items-start gap-3">
              <div
                className={`h-11 w-11 rounded-xl flex items-center justify-center shrink-0 ${
                  confirmPower === 'reboot'
                    ? 'bg-amber-950/50 border border-amber-500/45 text-amber-300'
                    : 'bg-rose-950/50 border border-rose-500/45 text-rose-300'
                }`}
              >
                <AlertTriangle className="h-6 w-6" />
              </div>
              <div>
                <h3 className="text-lg font-bold text-slate-100">
                  {confirmPower === 'reboot'
                    ? 'Reboot Raspberry Pi?'
                    : 'Shutdown Raspberry Pi?'}
                </h3>
                <p className="mt-1 text-sm text-slate-300">
                  {confirmPower === 'reboot'
                    ? 'Active RF links and the web dashboard will pause briefly while the Pi restarts.'
                    : 'This powers off the Pi cleanly. You will need to cycle power to turn it back on.'}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 pt-1">
              <button
                type="button"
                disabled={powerBusy}
                onClick={() => setConfirmPower(null)}
                className="min-h-[54px] rounded-xl border border-[#243247] bg-[#0B0F14] text-slate-200 font-semibold text-base active:bg-[#1E293B]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={powerBusy}
                onClick={() => void handleConfirmPower()}
                className={`min-h-[54px] rounded-xl font-bold text-base active:scale-[0.98] ${
                  confirmPower === 'reboot'
                    ? 'bg-amber-400 text-[#0B0F14]'
                    : 'bg-rose-500 text-white'
                }`}
              >
                {powerBusy
                  ? confirmPower === 'reboot'
                    ? 'Rebooting…'
                    : 'Shutting down…'
                  : confirmPower === 'reboot'
                    ? 'Confirm Reboot'
                    : 'Confirm Shutdown'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Built-in On-Screen Virtual QWERTY / Symbol Keyboard Modal */}
      <TouchKeyboardModal
        open={keyboardState.open}
        title={keyboardState.title}
        initialValue={keyboardState.initialValue}
        placeholder={keyboardState.placeholder}
        isPassword={keyboardState.isPassword}
        initialMode={keyboardState.initialMode}
        confirmLabel={keyboardState.confirmLabel}
        hdLayout={isHd1024}
        onConfirm={handleKeyboardConfirm}
        onClose={() => setKeyboardState((prev) => ({ ...prev, open: false }))}
      />

      {/* Dim / Night Mode Non-Blocking Overlay (Leaves top-bar Bright button above z-40) */}
      {nightLevel !== 'off' && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-40 transition-opacity duration-200 ${
            nightLevel === 'dim'
              ? 'bg-black/40'
              : nightLevel === 'night'
                ? 'bg-black/70'
                : 'bg-[#2a0404]/72'
          }`}
        />
      )}
      </div>
    </div>
  );
}
