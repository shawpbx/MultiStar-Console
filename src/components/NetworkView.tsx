import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Cable,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe,
  Lock,
  Radio,
  RefreshCw,
  Router,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  NetworkInterfaceItem,
  NetworkStatusResponse,
  WifiScanNetwork,
} from '../types';

interface NetworkViewProps {
  onNotify: (tone: 'success' | 'error', message: string) => void;
}

const BAND_CHANNELS: Record<'bg' | 'a', number[]> = {
  bg: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  a: [36, 40, 44, 48, 149, 153, 157, 161, 165],
};

function signalBarsClass(signal: number | null): string {
  if (signal === null) return 'text-slate-500';
  if (signal >= 70) return 'text-emerald-400';
  if (signal >= 45) return 'text-amber-400';
  return 'text-rose-400';
}

export function NetworkView({ onNotify }: NetworkViewProps) {
  const [data, setData] = useState<NetworkStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Interface IPv4 inline editor
  const [editingIface, setEditingIface] = useState<string | null>(null);
  const [ipv4Method, setIpv4Method] = useState<'dhcp' | 'static'>('dhcp');
  const [ipv4Cidr, setIpv4Cidr] = useState('');
  const [ipv4Gateway, setIpv4Gateway] = useState('');
  const [ipv4Dns, setIpv4Dns] = useState('');

  // Wi-Fi scan & connect state
  const [scanResults, setScanResults] = useState<WifiScanNetwork[]>([]);
  const [scanning, setScanning] = useState(false);
  const [connectSsid, setConnectSsid] = useState('');
  const [connectPassword, setConnectPassword] = useState('');
  const [showWifiPass, setShowWifiPass] = useState(false);
  const [forgetConfirm, setForgetConfirm] = useState<string | null>(null);
  const [editingPriorityName, setEditingPriorityName] = useState<string | null>(null);
  const [editingPriorityValue, setEditingPriorityValue] = useState<string>('');

  // Wi-Fi Hotspot AP form state
  const [apSsid, setApSsid] = useState('MultiStar-Hotspot');
  const [apPassword, setApPassword] = useState('');
  const [showApPass, setShowApPass] = useState(false);
  const [apBand, setApBand] = useState<'bg' | 'a'>('bg');
  const [apChannel, setApChannel] = useState<number>(6);
  const [apCidr, setApCidr] = useState('10.42.0.1/24');
  const [apAutoFallback, setApAutoFallback] = useState(true);
  const [apDirty, setApDirty] = useState(false);

  // NAT Internet Sharing form state
  const [ethShareCidr, setEthShareCidr] = useState('10.42.1.1/24');
  const [natCidrDirty, setNatCidrDirty] = useState(false);
  const wifiClientSectionRef = useRef<HTMLElement | null>(null);

  const syncFromResponse = useCallback((payload: NetworkStatusResponse, forceHotspotForm = false) => {
    setData(payload);
    if (forceHotspotForm || !apDirty) {
      setApSsid(payload.hotspot.ssid || 'MultiStar-Hotspot');
      setApBand(payload.hotspot.band === 'a' ? 'a' : 'bg');
      setApChannel(payload.hotspot.channel || (payload.hotspot.band === 'a' ? 36 : 6));
      setApCidr(payload.hotspot.cidr || '10.42.0.1/24');
      setApAutoFallback(Boolean(payload.hotspot.autoFallbackOnBoot));
      if (forceHotspotForm) {
        setApPassword('');
        setApDirty(false);
      }
    }
    if (forceHotspotForm || !natCidrDirty) {
      setEthShareCidr(payload.nat?.ethShareCidr || '10.42.1.1/24');
      if (forceHotspotForm) {
        setNatCidrDirty(false);
      }
    }
  }, [apDirty, natCidrDirty]);

  const fetchNetwork = useCallback(
    async (forceHotspotForm = false) => {
      setLoading(true);
      try {
        const res = await fetch('/api/network');
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || 'Unable to read network status.');
        syncFromResponse(json as NetworkStatusResponse, forceHotspotForm);
      } catch (err) {
        onNotify('error', err instanceof Error ? err.message : 'Unable to read network status.');
      } finally {
        setLoading(false);
      }
    },
    [onNotify, syncFromResponse],
  );

  useEffect(() => {
    void fetchNetwork(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startEditInterface = (iface: NetworkInterfaceItem) => {
    if (editingIface === iface.name) {
      setEditingIface(null);
      return;
    }
    setEditingIface(iface.name);
    setIpv4Method(iface.method === 'static' ? 'static' : 'dhcp');
    setIpv4Cidr(iface.cidr || (iface.ipv4 ? `${iface.ipv4}/24` : ''));
    setIpv4Gateway(iface.gateway || '');
    setIpv4Dns((iface.dns || []).join(', '));
  };

  const handleSaveIpv4 = async (ifaceName: string) => {
    setBusyKey(`ipv4:${ifaceName}`);
    try {
      const dnsList = ipv4Dns
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await fetch('/api/network/interface/ipv4', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          iface: ifaceName,
          method: ipv4Method,
          cidr: ipv4Method === 'static' ? ipv4Cidr.trim() : undefined,
          gateway: ipv4Method === 'static' ? ipv4Gateway.trim() : undefined,
          dns: ipv4Method === 'static' ? dnsList : [],
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `Failed to update ${ifaceName} IPv4 settings.`);
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse);
      setEditingIface(null);
      onNotify('success', json.message || `Updated IPv4 configuration for ${ifaceName}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update interface IPv4.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleWifiScan = async () => {
    setScanning(true);
    try {
      const res = await fetch('/api/network/wifi/scan', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Wi-Fi scan failed.');
      setScanResults(Array.isArray(json.networks) ? (json.networks as WifiScanNetwork[]) : []);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Wi-Fi scan failed.');
    } finally {
      setScanning(false);
    }
  };

  const handleWifiConnect = async () => {
    const ssid = connectSsid.trim();
    if (!ssid) {
      onNotify('error', 'Enter or select a Wi-Fi SSID to connect.');
      return;
    }
    setBusyKey('wifi:connect');
    try {
      const res = await fetch('/api/network/wifi/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ssid,
          password: connectPassword,
          iface: data?.wifiInterface || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `Failed to connect to ${ssid}.`);
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse);
      setConnectPassword('');
      onNotify('success', json.message || `Connected to ${ssid}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : `Failed to connect to ${ssid}.`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleWifiActivate = async (name: string) => {
    setBusyKey(`wifi:activate:${name}`);
    try {
      const res = await fetch('/api/network/wifi/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `Failed to activate ${name}.`);
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse);
      onNotify('success', json.message || `Activated Wi-Fi profile ${name}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to activate profile.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleWifiForget = async (name: string) => {
    setBusyKey(`wifi:forget:${name}`);
    try {
      const res = await fetch('/api/network/wifi/forget', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `Failed to forget ${name}.`);
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse);
      setForgetConfirm(null);
      onNotify('success', json.message || `Removed saved Wi-Fi profile ${name}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to forget Wi-Fi profile.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleWifiReorder = async (index: number, direction: 'up' | 'down') => {
    const list = data?.savedWifiProfiles || [];
    const targetIdx = direction === 'up' ? index - 1 : index + 1;
    if (targetIdx < 0 || targetIdx >= list.length) return;
    const reordered = list.map((p) => p.name);
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIdx, 0, moved);

    setBusyKey(`wifi:priority:${moved}`);
    try {
      const res = await fetch('/api/network/wifi/priority', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: reordered }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Failed to update Wi-Fi priority order.');
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse);
      setEditingPriorityName(null);
      onNotify('success', json.message || 'Updated Wi-Fi connection priority order.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update Wi-Fi priority order.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleWifiSetPriority = async (name: string) => {
    const parsed = Number.parseInt(editingPriorityValue.trim(), 10);
    if (!Number.isInteger(parsed) || parsed < -999 || parsed > 999) {
      onNotify('error', 'Priority must be a whole number between -999 and 999.');
      return;
    }
    setBusyKey(`wifi:priority:${name}`);
    try {
      const res = await fetch('/api/network/wifi/priority', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, priority: parsed }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `Failed to set priority for ${name}.`);
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse);
      setEditingPriorityName(null);
      onNotify('success', json.message || `Updated priority for ${name} to ${parsed}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update Wi-Fi priority.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleHotspotAction = async (action: 'config' | 'start' | 'stop') => {
    if (action !== 'stop') {
      if (!apSsid.trim()) {
        onNotify('error', 'Hotspot SSID cannot be empty.');
        return;
      }
      if (apPassword && (apPassword.length < 8 || apPassword.length > 63)) {
        onNotify('error', 'Hotspot WPA2 passphrase must be 8–63 characters.');
        return;
      }
    }
    setBusyKey(`hotspot:${action}`);
    try {
      const payload =
        action === 'stop'
          ? { iface: data?.wifiInterface || data?.hotspot.iface || 'wlan0' }
          : {
              iface: data?.wifiInterface || data?.hotspot.iface || 'wlan0',
              ssid: apSsid.trim(),
              password: apPassword,
              band: apBand,
              channel: apChannel,
              cidr: apCidr.trim() || '10.42.0.1/24',
              autoFallbackOnBoot: apAutoFallback,
            };
      const res = await fetch(`/api/network/hotspot/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `Hotspot ${action} failed.`);
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse, true);
      onNotify('success', json.message || `Hotspot ${action} complete.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : `Hotspot ${action} failed.`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleNatUpdate = async (patch: {
    wifiToEthEnabled?: boolean;
    ethToWifiEnabled?: boolean;
    ethShareCidr?: string;
    autoFallbackOnBoot?: boolean;
  }) => {
    setBusyKey('nat:update');
    try {
      const res = await fetch('/api/network/nat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          wifiToEthEnabled: patch.wifiToEthEnabled,
          ethToWifiEnabled: patch.ethToWifiEnabled,
          ethShareCidr: (patch.ethShareCidr ?? ethShareCidr).trim() || '10.42.1.1/24',
          autoFallbackOnBoot: patch.autoFallbackOnBoot,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Failed to update NAT settings.');
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse, true);
      onNotify('success', json.message || 'Updated NAT internet sharing settings.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update NAT settings.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleEthSetupAction = async (
    mode: 'start' | 'stop' | 'config',
    enabled?: boolean,
  ) => {
    setBusyKey(`ethsetup:${mode}`);
    try {
      const res = await fetch('/api/network/eth-setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          enabled,
          cidr: ethShareCidr.trim() || '10.42.1.1/24',
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Failed to update direct eth0 setup mode.');
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse, true);
      onNotify('success', json.message || 'Updated direct eth0 setup mode.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update direct eth0 setup mode.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSwitchToWifiClient = async (scrollToClient = false) => {
    setBusyKey('wifi:client-mode');
    setScanning(true);
    try {
      const res = await fetch('/api/network/wifi/client-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ iface: data?.wifiInterface || undefined }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || 'Failed to switch Wi-Fi to client mode.');
      if (Array.isArray(json.networks)) {
        setScanResults(json.networks as WifiScanNetwork[]);
      }
      if (json.network) syncFromResponse(json.network as NetworkStatusResponse, true);
      onNotify('success', json.message || 'Wi-Fi switched to client mode and scanned nearby networks.');
      if (scrollToClient) {
        wifiClientSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to switch Wi-Fi to client mode.');
    } finally {
      setScanning(false);
      setBusyKey(null);
    }
  };

  const ethIface = useMemo(
    () => data?.interfaces.find((i) => i.type === 'ethernet') || null,
    [data],
  );
  const wifiIface = useMemo(
    () => data?.interfaces.find((i) => i.type === 'wifi') || null,
    [data],
  );

  if (loading && !data) {
    return (
      <div className="bg-[#111722] border border-[#1F2A3C] rounded-lg p-6 text-sm text-slate-400 flex items-center gap-3">
        <RefreshCw className="h-4 w-4 animate-spin text-cyan-400" />
        <span>Loading network interfaces and Wi-Fi Hotspot status...</span>
      </div>
    );
  }

  const hotspotActive = Boolean(data?.hotspot.active);
  const apDashboardPort = typeof window !== 'undefined' && window.location.port ? window.location.port : '8000';

  return (
    <div className="space-y-6">
      {/* Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        <div className="bg-[#111722] border border-[#1F2A3C] rounded-lg px-4 py-3.5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Host / Manager</span>
            <Globe className="h-3.5 w-3.5 text-cyan-400" />
          </div>
          <div className="mt-1.5 text-sm font-mono font-semibold text-slate-100 truncate">
            {data?.hostname || 'localhost'}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            {data?.mockMode
              ? 'Simulated NetworkManager'
              : data?.nmcliAvailable
                ? 'NetworkManager active'
                : 'nmcli unavailable'}
          </div>
        </div>

        <div className="bg-[#111722] border border-[#1F2A3C] rounded-lg px-4 py-3.5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Ethernet ({ethIface?.name || 'eth0'})</span>
            <Cable className="h-3.5 w-3.5 text-slate-400" />
          </div>
          <div className="mt-1.5 text-sm font-mono font-semibold text-slate-100 tabular-nums">
            {ethIface?.ipv4 || 'Disconnected'}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            {ethIface?.connected ? `${ethIface.method.toUpperCase()} · ${ethIface.cidr || ''}` : 'No cable link'}
          </div>
        </div>

        <div className="bg-[#111722] border border-[#1F2A3C] rounded-lg px-4 py-3.5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Wi-Fi ({wifiIface?.name || data?.wifiInterface || 'wlan0'})</span>
            {wifiIface?.connected ? (
              <Wifi className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <WifiOff className="h-3.5 w-3.5 text-slate-500" />
            )}
          </div>
          <div className="mt-1.5 text-sm font-mono font-semibold text-slate-100 truncate">
            {hotspotActive
              ? `${data?.hotspot.ssid} (AP)`
              : wifiIface?.ssid || (wifiIface?.connected ? wifiIface.ipv4 : 'Not connected')}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 tabular-nums">
            {hotspotActive
              ? `${data?.hotspot.ipAddress} · AP Mode`
              : wifiIface?.ipv4
                ? `${wifiIface.ipv4}${wifiIface.signal !== null ? ` · ${wifiIface.signal}%` : ''}`
                : 'Client idle'}
          </div>
        </div>

        <div className="bg-[#111722] border border-[#1F2A3C] rounded-lg px-4 py-3.5 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Wi-Fi Hotspot AP</span>
            <Router className={`h-3.5 w-3.5 ${hotspotActive ? 'text-amber-400' : 'text-slate-500'}`} />
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <span className={`text-sm font-semibold ${hotspotActive ? 'text-amber-300' : 'text-slate-300'}`}>
              {hotspotActive ? 'Broadcasting' : 'Standby'}
            </span>
            <button
              type="button"
              onClick={() => void fetchNetwork(false)}
              disabled={loading}
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-[#243247] bg-[#0D121B] text-slate-300 hover:text-slate-100 hover:border-cyan-500/40"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            {data?.hotspot.autoFallbackOnBoot ? 'Auto-fallback on boot enabled' : 'Manual AP toggle'}
          </div>
        </div>
      </div>

      {!data?.nmcliAvailable && !data?.mockMode && (
        <div className="px-4 py-3 rounded-lg border border-amber-500/35 bg-amber-950/25 text-xs text-amber-200 flex items-start gap-2.5">
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            NetworkManager (<code className="font-mono">nmcli</code>) was not detected on this host. Install{' '}
            <code className="font-mono">network-manager</code>, <code className="font-mono">dnsmasq-base</code>, and{' '}
            <code className="font-mono">iptables</code> or run <code className="font-mono">install.sh</code> to enable live Wi-Fi, NAT, and Hotspot control.
          </div>
        </div>
      )}

      {/* Offline Recovery Banner: Connect via eth0 and configure Wi-Fi as Client */}
      {data && ((!data.nat?.ethInternet && !data.nat?.wifiInternet) || data.ethSetup?.active) && (
        <div className="px-4 py-3.5 rounded-lg border border-cyan-500/40 bg-cyan-950/25 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs text-cyan-100">
            <Cable className="h-4 w-4 text-cyan-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="font-semibold text-cyan-200">
                {data.ethSetup?.active
                  ? `Direct eth0 Setup Mode Active (${data.ethSetup.ipAddress})`
                  : 'No Internet Detected — Direct eth0 Setup & Wi-Fi Client Provisioning'}
              </div>
              <p className="text-cyan-100/80 leading-relaxed">
                Plug a computer directly into <code className="font-mono">eth0</code> and open{' '}
                <code className="font-mono text-cyan-200">
                  http://{ethIface?.ipv4 || data.ethSetup?.ipAddress || '10.42.1.1'}:{apDashboardPort}
                </code>{' '}
                to configure Wi-Fi as a client without needing an internet router.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {!data.ethSetup?.active ? (
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleEthSetupAction('start', true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-cyan-500/40 bg-[#0D121B] text-cyan-200 hover:bg-cyan-950/50 disabled:opacity-50"
              >
                <Cable className="h-3.5 w-3.5" />
                <span>{busyKey === 'ethsetup:start' ? 'Enabling...' : 'Enable Direct eth0 Setup'}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleEthSetupAction('stop')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0D121B] text-slate-200 hover:border-rose-500/40 disabled:opacity-50"
              >
                <Cable className="h-3.5 w-3.5 text-slate-400" />
                <span>{busyKey === 'ethsetup:stop' ? 'Restoring...' : 'Return eth0 to DHCP'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={busyKey !== null || (!data.wifiInterface && !data.mockMode)}
              onClick={() => void handleSwitchToWifiClient(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-cyan-500/20 border border-cyan-400/50 text-cyan-100 hover:bg-cyan-500/30 disabled:opacity-50"
            >
              <Wifi className="h-3.5 w-3.5" />
              <span>
                {busyKey === 'wifi:client-mode'
                  ? 'Switching...'
                  : hotspotActive
                    ? 'Switch Wi-Fi to Client & Scan'
                    : 'Configure Wi-Fi Client'}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* NAT Internet Sharing & Default Offline AP Fallback */}
      <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-[#1F2A3C] flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <ArrowLeftRight
                className={`h-4 w-4 ${
                  data?.nat?.activeDirection && data.nat.activeDirection !== 'none'
                    ? 'text-emerald-400'
                    : 'text-cyan-400'
                }`}
              />
              <h2 className="text-sm font-semibold text-slate-100">NAT Internet Sharing &amp; Offline AP Fallback</h2>
              <span
                className={`px-2 py-0.5 text-[10px] font-mono uppercase rounded border ${
                  data?.nat?.activeDirection && data.nat.activeDirection !== 'none'
                    ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                    : 'bg-[#0D121B] border-[#243247] text-slate-400'
                }`}
              >
                {data?.nat?.activeDirection === 'wifi_to_eth'
                  ? 'NAT: Wi-Fi -> eth0'
                  : data?.nat?.activeDirection === 'eth_to_wifi'
                    ? 'NAT: eth0 -> Wi-Fi AP'
                    : 'NAT Idle'}
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1">
              Share internet via NAT when Wi-Fi or <code className="font-mono">eth0</code> is online. When neither connection is available, the node defaults to Wi-Fi AP mode.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border ${
                data?.nat?.wifiInternet
                  ? 'bg-emerald-950/40 border-emerald-500/35 text-emerald-300'
                  : 'bg-[#0D121B] border-[#243247] text-slate-400'
              }`}
            >
              <Wifi className="h-3 w-3" />
              <span>Wi-Fi Internet: {data?.nat?.wifiInternet ? 'Online' : 'Offline'}</span>
            </span>
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border ${
                data?.nat?.ethInternet
                  ? 'bg-emerald-950/40 border-emerald-500/35 text-emerald-300'
                  : 'bg-[#0D121B] border-[#243247] text-slate-400'
              }`}
            >
              <Cable className="h-3 w-3" />
              <span>eth0 Internet: {data?.nat?.ethInternet ? 'Online' : 'Offline'}</span>
            </span>
          </div>
        </div>

        <div className="p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
            {/* Switch 1: Wi-Fi Internet -> eth0 NAT */}
            <div className="p-4 rounded-md bg-[#0B1019] border border-[#1F2A3C] flex flex-col justify-between gap-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold text-slate-100">NAT: Wi-Fi &rarr; Ethernet (eth0)</div>
                  <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                    When Wi-Fi has internet, share it out <code className="font-mono">eth0</code> with DHCP &amp; NAT masquerade.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Enable NAT from Wi-Fi to eth0"
                  aria-checked={Boolean(data?.nat?.wifiToEthEnabled)}
                  disabled={busyKey !== null}
                  onClick={() =>
                    void handleNatUpdate({ wifiToEthEnabled: !data?.nat?.wifiToEthEnabled })
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 disabled:opacity-50 ${
                    data?.nat?.wifiToEthEnabled
                      ? 'bg-emerald-500/25 border-emerald-500/50'
                      : 'bg-[#111722] border-[#2A3950]'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full transition-transform ${
                      data?.nat?.wifiToEthEnabled
                        ? 'translate-x-5 bg-emerald-400'
                        : 'translate-x-1 bg-slate-500'
                    }`}
                  />
                </button>
              </div>
              <div className="text-[11px] font-mono text-slate-400 flex items-center justify-between pt-2 border-t border-[#1A2434]">
                <span>Status</span>
                <span
                  className={
                    data?.nat?.activeDirection === 'wifi_to_eth'
                      ? 'text-emerald-400'
                      : data?.nat?.wifiToEthEnabled
                        ? 'text-cyan-300'
                        : 'text-slate-500'
                  }
                >
                  {data?.nat?.activeDirection === 'wifi_to_eth'
                    ? 'Active'
                    : data?.nat?.wifiToEthEnabled
                      ? 'Armed (waiting for Wi-Fi)'
                      : 'Off'}
                </span>
              </div>
            </div>

            {/* Switch 2: eth0 Internet -> Wi-Fi AP NAT */}
            <div className="p-4 rounded-md bg-[#0B1019] border border-[#1F2A3C] flex flex-col justify-between gap-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold text-slate-100">NAT: Ethernet (eth0) &rarr; Wi-Fi AP</div>
                  <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                    When <code className="font-mono">eth0</code> has internet, share it over the Wi-Fi Hotspot AP via NAT.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Enable NAT from eth0 to Wi-Fi AP"
                  aria-checked={Boolean(data?.nat?.ethToWifiEnabled)}
                  disabled={busyKey !== null}
                  onClick={() =>
                    void handleNatUpdate({ ethToWifiEnabled: !data?.nat?.ethToWifiEnabled })
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 disabled:opacity-50 ${
                    data?.nat?.ethToWifiEnabled
                      ? 'bg-emerald-500/25 border-emerald-500/50'
                      : 'bg-[#111722] border-[#2A3950]'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full transition-transform ${
                      data?.nat?.ethToWifiEnabled
                        ? 'translate-x-5 bg-emerald-400'
                        : 'translate-x-1 bg-slate-500'
                    }`}
                  />
                </button>
              </div>
              <div className="text-[11px] font-mono text-slate-400 flex items-center justify-between pt-2 border-t border-[#1A2434]">
                <span>Status</span>
                <span
                  className={
                    data?.nat?.activeDirection === 'eth_to_wifi'
                      ? 'text-emerald-400'
                      : data?.nat?.ethToWifiEnabled
                        ? 'text-cyan-300'
                        : 'text-slate-500'
                  }
                >
                  {data?.nat?.activeDirection === 'eth_to_wifi'
                    ? 'Active'
                    : data?.nat?.ethToWifiEnabled
                      ? 'Armed (waiting for eth0)'
                      : 'Off'}
                </span>
              </div>
            </div>

            {/* Switch 3: Default No-Connection Wi-Fi AP Fallback */}
            <div className="p-4 rounded-md bg-[#0B1019] border border-[#1F2A3C] flex flex-col justify-between gap-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold text-slate-100">Default Offline Wi-Fi AP Mode</div>
                  <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                    When neither <code className="font-mono">eth0</code> nor Wi-Fi is connected, automatically turn on Wi-Fi AP mode.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Default to Wi-Fi AP mode when offline"
                  aria-checked={Boolean(data?.hotspot?.autoFallbackOnBoot)}
                  disabled={busyKey !== null}
                  onClick={() =>
                    void handleNatUpdate({
                      autoFallbackOnBoot: !data?.hotspot?.autoFallbackOnBoot,
                    })
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 disabled:opacity-50 ${
                    data?.hotspot?.autoFallbackOnBoot
                      ? 'bg-amber-500/25 border-amber-500/50'
                      : 'bg-[#111722] border-[#2A3950]'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full transition-transform ${
                      data?.hotspot?.autoFallbackOnBoot
                        ? 'translate-x-5 bg-amber-400'
                        : 'translate-x-1 bg-slate-500'
                    }`}
                  />
                </button>
              </div>
              <div className="text-[11px] font-mono text-slate-400 flex items-center justify-between pt-2 border-t border-[#1A2434]">
                <span>No-Link Fallback</span>
                <span className={data?.hotspot?.autoFallbackOnBoot ? 'text-amber-300' : 'text-slate-500'}>
                  {data?.hotspot?.autoFallbackOnBoot ? 'Enabled (Default)' : 'Disabled'}
                </span>
              </div>
            </div>

            {/* Switch 4: Direct eth0 Offline Setup Access */}
            <div className="p-4 rounded-md bg-[#0B1019] border border-[#1F2A3C] flex flex-col justify-between gap-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold text-slate-100">Direct eth0 Offline Setup</div>
                  <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                    When no internet is found, serve setup DHCP on <code className="font-mono">eth0</code> so you can plug in and configure Wi-Fi as a client.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Allow direct eth0 setup when offline"
                  aria-checked={Boolean(data?.ethSetup?.enabledOnOffline)}
                  disabled={busyKey !== null}
                  onClick={() =>
                    void handleEthSetupAction('config', !data?.ethSetup?.enabledOnOffline)
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 disabled:opacity-50 ${
                    data?.ethSetup?.enabledOnOffline
                      ? 'bg-cyan-500/25 border-cyan-500/50'
                      : 'bg-[#111722] border-[#2A3950]'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full transition-transform ${
                      data?.ethSetup?.enabledOnOffline
                        ? 'translate-x-5 bg-cyan-400'
                        : 'translate-x-1 bg-slate-500'
                    }`}
                  />
                </button>
              </div>
              <div className="text-[11px] font-mono text-slate-400 flex items-center justify-between gap-2 pt-2 border-t border-[#1A2434]">
                <span className={data?.ethSetup?.active ? 'text-cyan-300' : 'text-slate-400'}>
                  {data?.ethSetup?.active
                    ? `Active (${data.ethSetup.ipAddress})`
                    : data?.ethSetup?.enabledOnOffline
                      ? 'Ready (Fallback)'
                      : 'Disabled'}
                </span>
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() =>
                    void handleEthSetupAction(data?.ethSetup?.active ? 'stop' : 'start', true)
                  }
                  className="px-2 py-0.5 text-[10px] font-sans font-medium rounded border border-[#243247] bg-[#111722] text-slate-200 hover:border-cyan-500/40 disabled:opacity-50"
                >
                  {data?.ethSetup?.active ? 'Stop' : 'Activate Now'}
                </button>
              </div>
            </div>
          </div>

          {/* Ethernet NAT Shared Subnet configuration */}
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 pt-2 border-t border-[#1F2A3C]">
            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
              <label htmlFor="eth-nat-cidr" className="text-xs text-slate-300 whitespace-nowrap">
                Ethernet NAT Shared Subnet (<code className="font-mono">eth0</code>)
              </label>
              <input
                id="eth-nat-cidr"
                type="text"
                value={ethShareCidr}
                onChange={(e) => {
                  setEthShareCidr(e.target.value);
                  setNatCidrDirty(true);
                }}
                placeholder="10.42.1.1/24"
                className="w-44 px-3 py-1.5 text-xs font-mono rounded-md bg-[#0A0F18] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-mono text-slate-500">
                IPv4 Forward: {data?.nat?.ipForwarding ? 'ON' : 'OFF'}
              </span>
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleNatUpdate({ ethShareCidr })}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0D121B] text-slate-200 hover:bg-[#172131] hover:border-cyan-500/40 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5 text-cyan-400" />
                <span>{busyKey === 'nat:update' ? 'Applying...' : 'Apply NAT Settings'}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Wi-Fi Hotspot (Access Point) Card */}
      <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-[#1F2A3C] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Radio className={`h-4 w-4 ${hotspotActive ? 'text-amber-400' : 'text-cyan-400'}`} />
              <h2 className="text-sm font-semibold text-slate-100">Wi-Fi Hotspot (Access Point)</h2>
              <span
                className={`px-2 py-0.5 text-[10px] font-mono uppercase rounded border ${
                  hotspotActive
                    ? 'bg-amber-950/50 border-amber-500/40 text-amber-300'
                    : 'bg-[#0D121B] border-[#243247] text-slate-400'
                }`}
              >
                {hotspotActive ? 'AP Active' : 'AP Off'}
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1">
              Broadcast a local WPA2 Wi-Fi network from the node for mobile/field configuration when away from shack Wi-Fi.
            </p>
          </div>

          <div className="flex items-center gap-2.5 self-start sm:self-auto">
            <span className="text-[11px] font-medium text-slate-400 whitespace-nowrap">Hotspot</span>
            <button
              type="button"
              role="switch"
              aria-checked={hotspotActive}
              disabled={busyKey !== null || (!data?.wifiInterface && !data?.mockMode)}
              onClick={() => void handleHotspotAction(hotspotActive ? 'stop' : 'start')}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 disabled:opacity-50 ${
                hotspotActive
                  ? 'bg-amber-500/25 border-amber-500/50'
                  : 'bg-[#0D121B] border-[#2A3950]'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 rounded-full transition-transform ${
                  hotspotActive ? 'translate-x-5 bg-amber-400' : 'translate-x-1 bg-slate-500'
                }`}
              />
            </button>
            <span
              className={`text-xs font-mono font-semibold w-8 ${
                hotspotActive ? 'text-amber-300' : 'text-slate-500'
              }`}
            >
              {hotspotActive ? 'ON' : 'OFF'}
            </span>
          </div>
        </div>

        {hotspotActive && data && (
          <div className="px-5 py-3 bg-amber-950/20 border-b border-amber-500/25 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 text-amber-200">
              <CheckCircle2 className="h-4 w-4 text-amber-400 shrink-0" />
              <span>
                Broadcasting SSID <strong className="font-mono text-amber-100">{data.hotspot.ssid}</strong> on{' '}
                <span className="font-mono">{data.hotspot.iface}</span> — dashboard reachable at{' '}
                <code className="font-mono text-cyan-300">
                  http://{data.hotspot.ipAddress}:{apDashboardPort}
                </code>
              </span>
            </div>
            <span className="font-mono text-[11px] text-amber-300 tabular-nums">
              {data.hotspot.clientCount} {data.hotspot.clientCount === 1 ? 'client' : 'clients'} connected
            </span>
          </div>
        )}

        <div className="p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Hotspot SSID</label>
              <input
                type="text"
                maxLength={32}
                value={apSsid}
                onChange={(e) => {
                  setApSsid(e.target.value);
                  setApDirty(true);
                }}
                placeholder="MultiStar-Hotspot"
                className="w-full px-3 py-2 text-xs font-mono rounded-md bg-[#0A0F18] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                WPA2 Passphrase
                {data?.hotspot.hasPassword && !apPassword && (
                  <span className="ml-2 text-[10px] font-normal text-emerald-400">Saved</span>
                )}
              </label>
              <div className="relative">
                <input
                  type={showApPass ? 'text' : 'password'}
                  maxLength={63}
                  value={apPassword}
                  onChange={(e) => {
                    setApPassword(e.target.value);
                    setApDirty(true);
                  }}
                  placeholder={data?.hotspot.hasPassword ? '•••••••• (unchanged)' : '8–63 characters'}
                  className="w-full pl-3 pr-9 py-2 text-xs font-mono rounded-md bg-[#0A0F18] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                />
                <button
                  type="button"
                  onClick={() => setShowApPass((v) => !v)}
                  aria-label={showApPass ? 'Hide hotspot passphrase' : 'Show hotspot passphrase'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                >
                  {showApPass ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">RF Band &amp; Channel</label>
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={apBand}
                  onChange={(e) => {
                    const nextBand = e.target.value === 'a' ? 'a' : 'bg';
                    setApBand(nextBand);
                    setApChannel(nextBand === 'a' ? 36 : 6);
                    setApDirty(true);
                  }}
                  className="px-2.5 py-2 text-xs rounded-md bg-[#0A0F18] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                >
                  <option value="bg">2.4 GHz</option>
                  <option value="a">5 GHz</option>
                </select>
                <select
                  value={apChannel}
                  onChange={(e) => {
                    setApChannel(Number(e.target.value));
                    setApDirty(true);
                  }}
                  className="px-2.5 py-2 text-xs font-mono rounded-md bg-[#0A0F18] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                >
                  {BAND_CHANNELS[apBand].map((ch) => (
                    <option key={ch} value={ch}>
                      Ch {ch}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Gateway IPv4 / CIDR</label>
              <input
                type="text"
                value={apCidr}
                onChange={(e) => {
                  setApCidr(e.target.value);
                  setApDirty(true);
                }}
                placeholder="10.42.0.1/24"
                className="w-full px-3 py-2 text-xs font-mono rounded-md bg-[#0A0F18] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-2 border-t border-[#1F2A3C]">
            <label className="inline-flex items-center gap-2.5 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={apAutoFallback}
                onChange={(e) => {
                  setApAutoFallback(e.target.checked);
                  setApDirty(true);
                }}
                className="h-4 w-4 rounded border-[#2A3950] bg-[#0A0F18] text-cyan-500 focus:ring-cyan-500"
              />
              <span>
                Default to Wi-Fi AP mode on boot when neither Ethernet (<code className="font-mono">eth0</code>) nor Wi-Fi is connected
              </span>
            </label>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleHotspotAction('config')}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#0D121B] text-slate-200 hover:bg-[#172131] hover:border-cyan-500/40 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5 text-cyan-400" />
                <span>{busyKey === 'hotspot:config' ? 'Saving...' : 'Save Settings'}</span>
              </button>
              {hotspotActive ? (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void handleHotspotAction('stop')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-rose-500/40 bg-rose-950/40 text-rose-200 hover:bg-rose-900/50 disabled:opacity-50"
                >
                  <WifiOff className="h-3.5 w-3.5" />
                  <span>{busyKey === 'hotspot:stop' ? 'Stopping...' : 'Stop Hotspot'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busyKey !== null || (!data?.wifiInterface && !data?.mockMode)}
                  onClick={() => void handleHotspotAction('start')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-amber-500/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
                >
                  <Radio className="h-3.5 w-3.5" />
                  <span>{busyKey === 'hotspot:start' ? 'Starting...' : 'Start Hotspot'}</span>
                </button>
              )}
            </div>
          </div>

          <p className="text-[11px] text-slate-500">
            Note: Starting the Wi-Fi Hotspot on a single-radio Raspberry Pi switches <code className="font-mono">wlan0</code> from Wi-Fi client mode to Access Point mode. Ethernet (<code className="font-mono">eth0</code>) remains active.
          </p>
        </div>
      </section>

      {/* Two-Column Grid: Interfaces & Wi-Fi Client */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        {/* Interfaces & IPv4 */}
        <section className="xl:col-span-5 bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-[#1F2A3C]">
            <h2 className="text-sm font-semibold text-slate-100">Network Interfaces &amp; IPv4</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Inspect active Ethernet and Wi-Fi links or switch between DHCP and Static IPv4.
            </p>
          </div>

          <div className="divide-y divide-[#1F2A3C]">
            {(data?.interfaces || []).length === 0 ? (
              <div className="p-5 text-xs text-slate-500">No Ethernet or Wi-Fi interfaces reported.</div>
            ) : (
              data?.interfaces.map((iface) => {
                const isEditing = editingIface === iface.name;
                return (
                  <div key={iface.name} className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          {iface.type === 'wifi' ? (
                            <Wifi className={`h-4 w-4 ${iface.connected ? 'text-cyan-400' : 'text-slate-500'}`} />
                          ) : (
                            <Cable className={`h-4 w-4 ${iface.connected ? 'text-emerald-400' : 'text-slate-500'}`} />
                          )}
                          <span className="font-mono text-sm font-semibold text-slate-100">{iface.name}</span>
                          <span
                            className={`px-1.5 py-0.5 text-[10px] font-mono uppercase rounded ${
                              iface.connected
                                ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-500/30'
                                : 'bg-[#0D121B] text-slate-400 border border-[#243247]'
                            }`}
                          >
                            {iface.mode === 'ap' ? 'AP Mode' : iface.state}
                          </span>
                        </div>
                        <div className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                          <div>
                            <span className="text-slate-500">IPv4: </span>
                            <span className="font-mono text-slate-200 tabular-nums">
                              {iface.cidr || iface.ipv4 || '—'}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500">Method: </span>
                            <span className="font-mono uppercase text-slate-300">{iface.method}</span>
                          </div>
                          <div>
                            <span className="text-slate-500">Gateway: </span>
                            <span className="font-mono text-slate-300 tabular-nums">{iface.gateway || '—'}</span>
                          </div>
                          <div>
                            <span className="text-slate-500">MAC: </span>
                            <span className="font-mono text-slate-400 tabular-nums">{iface.mac || '—'}</span>
                          </div>
                        </div>
                        {iface.dns.length > 0 && (
                          <div className="mt-1 text-[11px] text-slate-400">
                            <span className="text-slate-500">DNS: </span>
                            <span className="font-mono">{iface.dns.join(', ')}</span>
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={iface.mode === 'ap'}
                        onClick={() => startEditInterface(iface)}
                        className="px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0D121B] text-slate-200 hover:border-cyan-500/40 disabled:opacity-40 whitespace-nowrap"
                      >
                        {isEditing ? 'Cancel' : 'Configure IP'}
                      </button>
                    </div>

                    {isEditing && (
                      <div className="p-3.5 rounded-md bg-[#0B1019] border border-[#243247] space-y-3">
                        <div className="flex items-center gap-2">
                          {(['dhcp', 'static'] as const).map((m) => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setIpv4Method(m)}
                              className={`px-3 py-1.5 text-xs font-medium rounded border transition-colors ${
                                ipv4Method === m
                                  ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-200'
                                  : 'bg-[#111722] border-[#243247] text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {m === 'dhcp' ? 'DHCP (Automatic)' : 'Static IPv4'}
                            </button>
                          ))}
                        </div>

                        {ipv4Method === 'static' && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <label className="block text-[11px] text-slate-400 mb-1">IPv4 / CIDR</label>
                              <input
                                type="text"
                                value={ipv4Cidr}
                                onChange={(e) => setIpv4Cidr(e.target.value)}
                                placeholder="192.168.1.50/24"
                                className="w-full px-2.5 py-1.5 text-xs font-mono rounded bg-[#090D14] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                              />
                            </div>
                            <div>
                              <label className="block text-[11px] text-slate-400 mb-1">Gateway</label>
                              <input
                                type="text"
                                value={ipv4Gateway}
                                onChange={(e) => setIpv4Gateway(e.target.value)}
                                placeholder="192.168.1.1"
                                className="w-full px-2.5 py-1.5 text-xs font-mono rounded bg-[#090D14] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label className="block text-[11px] text-slate-400 mb-1">DNS Servers (comma-separated)</label>
                              <input
                                type="text"
                                value={ipv4Dns}
                                onChange={(e) => setIpv4Dns(e.target.value)}
                                placeholder="1.1.1.1, 8.8.8.8"
                                className="w-full px-2.5 py-1.5 text-xs font-mono rounded bg-[#090D14] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                              />
                            </div>
                          </div>
                        )}

                        <div className="flex justify-end">
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => void handleSaveIpv4(iface.name)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-cyan-600/20 border border-cyan-500/40 text-cyan-200 hover:bg-cyan-600/30 disabled:opacity-50"
                          >
                            <Save className="h-3.5 w-3.5" />
                            <span>{busyKey === `ipv4:${iface.name}` ? 'Applying...' : 'Apply IPv4'}</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Wi-Fi Client & Saved Networks */}
        <section
          ref={wifiClientSectionRef}
          className="xl:col-span-7 bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-[#1F2A3C] flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Wi-Fi Client &amp; Saved Networks</h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Scan nearby access points, join a shack or phone hotspot, or manage saved profiles.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {hotspotActive && (
                <button
                  type="button"
                  disabled={busyKey !== null || (!data?.wifiInterface && !data?.mockMode)}
                  onClick={() => void handleSwitchToWifiClient(false)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-cyan-500/40 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-50 whitespace-nowrap"
                >
                  <Wifi className="h-3.5 w-3.5" />
                  <span>{busyKey === 'wifi:client-mode' ? 'Switching...' : 'Switch to Client & Scan'}</span>
                </button>
              )}
              <button
                type="button"
                disabled={scanning || (!data?.wifiInterface && !data?.mockMode)}
                onClick={() => void handleWifiScan()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0D121B] text-slate-200 hover:border-cyan-500/40 disabled:opacity-50 whitespace-nowrap"
              >
                <Search className={`h-3.5 w-3.5 text-cyan-400 ${scanning ? 'animate-pulse' : ''}`} />
                <span>{scanning ? 'Scanning...' : 'Scan Wi-Fi'}</span>
              </button>
            </div>
          </div>

          {hotspotActive && (
            <div className="px-5 py-2.5 bg-cyan-950/20 border-b border-cyan-500/25 text-[11px] text-cyan-200 flex items-center justify-between gap-2">
              <span>
                Wi-Fi is currently in Hotspot AP mode. Connected over <code className="font-mono">eth0</code>? Click{' '}
                <strong>Switch to Client &amp; Scan</strong> to configure Wi-Fi as a client without interrupting Ethernet.
              </span>
            </div>
          )}

          <div className="p-5 space-y-5">
            {/* Nearby scan results */}
            {scanResults.length > 0 && (
              <div className="space-y-2">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Nearby Networks ({scanResults.length})
                </div>
                <div className="max-h-52 overflow-y-auto divide-y divide-[#1F2A3C] border border-[#1F2A3C] rounded-md bg-[#0B1019]">
                  {scanResults.map((net) => {
                    const selected = connectSsid === net.ssid;
                    return (
                      <button
                        key={`${net.ssid}-${net.freqMhz}`}
                        type="button"
                        onClick={() => setConnectSsid(net.ssid)}
                        className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left text-xs transition-colors ${
                          selected ? 'bg-cyan-500/15' : 'hover:bg-[#131B29]'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Wifi className={`h-3.5 w-3.5 shrink-0 ${signalBarsClass(net.signal)}`} />
                          <span className="font-mono text-slate-100 truncate">{net.ssid}</span>
                          {net.inUse && (
                            <span className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-emerald-950/60 text-emerald-300 border border-emerald-500/30">
                              Connected
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-3 shrink-0 text-[11px] text-slate-400 font-mono tabular-nums">
                          <span>{net.band}</span>
                          <span className="inline-flex items-center gap-1">
                            {net.security !== 'Open' && <Lock className="h-3 w-3 text-slate-500" />}
                            {net.security}
                          </span>
                          <span className={signalBarsClass(net.signal)}>{net.signal}%</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Join Wi-Fi Network Form */}
            <div className="p-4 rounded-md bg-[#0B1019] border border-[#1F2A3C] space-y-3">
              <div className="text-xs font-medium text-slate-200">Join Wi-Fi Network</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Network Name (SSID)</label>
                  <input
                    type="text"
                    maxLength={32}
                    value={connectSsid}
                    onChange={(e) => setConnectSsid(e.target.value)}
                    placeholder="Select from scan or type SSID"
                    className="w-full px-3 py-2 text-xs font-mono rounded-md bg-[#090D14] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Passphrase (blank for Open)</label>
                  <div className="relative">
                    <input
                      type={showWifiPass ? 'text' : 'password'}
                      maxLength={63}
                      value={connectPassword}
                      onChange={(e) => setConnectPassword(e.target.value)}
                      placeholder="WPA2 / WPA3 passphrase"
                      className="w-full pl-3 pr-9 py-2 text-xs font-mono rounded-md bg-[#090D14] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowWifiPass((v) => !v)}
                      aria-label={showWifiPass ? 'Hide Wi-Fi password' : 'Show Wi-Fi password'}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                    >
                      {showWifiPass ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-between gap-3 pt-1">
                <span className="text-[11px] text-slate-500 flex items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                  Credentials are stored securely by NetworkManager, never exposed in logs or APIs.
                </span>
                <button
                  type="button"
                  disabled={busyKey !== null || !connectSsid.trim()}
                  onClick={() => void handleWifiConnect()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-cyan-600/20 border border-cyan-500/40 text-cyan-200 hover:bg-cyan-600/30 disabled:opacity-50 whitespace-nowrap"
                >
                  <Wifi className="h-3.5 w-3.5" />
                  <span>{busyKey === 'wifi:connect' ? 'Connecting...' : 'Connect'}</span>
                </button>
              </div>
            </div>

            {/* Saved Wi-Fi Profiles */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Saved Wi-Fi Profiles ({data?.savedWifiProfiles.length || 0})
                </div>
                {(data?.savedWifiProfiles || []).length > 1 && (
                  <span className="text-[11px] text-slate-500">
                    Higher priority (#1 first) connects automatically when multiple networks are in range.
                  </span>
                )}
              </div>
              {(data?.savedWifiProfiles || []).length === 0 ? (
                <div className="p-3.5 rounded-md border border-[#1F2A3C] bg-[#0B1019] text-xs text-slate-500">
                  No saved Wi-Fi client profiles yet.
                </div>
              ) : (
                <div className="divide-y divide-[#1F2A3C] border border-[#1F2A3C] rounded-md bg-[#0B1019]">
                  {(data?.savedWifiProfiles || []).map((prof, idx, arr) => {
                    const isEditingPrio = editingPriorityName === prof.name;
                    const prioVal = typeof prof.priority === 'number' ? prof.priority : 0;
                    return (
                      <div
                        key={prof.name}
                        className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0 flex items-center gap-2">
                          <span
                            title={`Auto-connect rank #${idx + 1} (NetworkManager priority ${prioVal})`}
                            className={`px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded border tabular-nums shrink-0 ${
                              idx === 0
                                ? 'bg-cyan-950/60 text-cyan-300 border-cyan-500/35'
                                : 'bg-[#111722] text-slate-400 border-[#243247]'
                            }`}
                          >
                            #{idx + 1}
                          </span>
                          <Wifi className={`h-3.5 w-3.5 shrink-0 ${prof.active ? 'text-emerald-400' : 'text-slate-500'}`} />
                          <span className="font-mono text-slate-100 truncate">{prof.ssid}</span>
                          {prof.active && (
                            <span className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-emerald-950/60 text-emerald-300 border border-emerald-500/30">
                              Active
                            </span>
                          )}
                          {isEditingPrio ? (
                            <div className="inline-flex items-center gap-1 ml-1">
                              <input
                                type="number"
                                min={-999}
                                max={999}
                                value={editingPriorityValue}
                                onChange={(e) => setEditingPriorityValue(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') void handleWifiSetPriority(prof.name);
                                  if (e.key === 'Escape') setEditingPriorityName(null);
                                }}
                                aria-label={`Priority value for ${prof.name}`}
                                className="w-16 px-1.5 py-0.5 text-[11px] font-mono tabular-nums rounded bg-[#090D14] border border-cyan-500/50 text-slate-100 focus:outline-none"
                              />
                              <button
                                type="button"
                                disabled={busyKey !== null}
                                onClick={() => void handleWifiSetPriority(prof.name)}
                                aria-label={`Save priority for ${prof.name}`}
                                className="p-1 rounded border border-emerald-500/40 bg-emerald-950/50 text-emerald-300 hover:bg-emerald-900/50 disabled:opacity-50"
                              >
                                <Check className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingPriorityName(null)}
                                aria-label="Cancel priority edit"
                                className="p-1 rounded border border-[#243247] text-slate-400 hover:text-slate-200"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => {
                                setEditingPriorityName(prof.name);
                                setEditingPriorityValue(String(prioVal));
                              }}
                              title="Click to edit numeric NetworkManager priority (-999 to 999)"
                              className="px-1.5 py-0.5 text-[10px] font-mono tabular-nums rounded border border-[#1F2A3C] bg-[#0D121B] text-slate-400 hover:text-cyan-300 hover:border-cyan-500/40 disabled:opacity-50 shrink-0"
                            >
                              Pri {prioVal}
                            </button>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {arr.length > 1 && (
                            <div className="inline-flex items-center rounded border border-[#243247] bg-[#111722] overflow-hidden">
                              <button
                                type="button"
                                disabled={busyKey !== null || idx === 0}
                                onClick={() => void handleWifiReorder(idx, 'up')}
                                title={`Increase priority for ${prof.ssid}`}
                                aria-label={`Move ${prof.name} up in priority`}
                                className="p-1 text-slate-300 hover:text-cyan-300 hover:bg-[#192334] disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-slate-300"
                              >
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={busyKey !== null || idx === arr.length - 1}
                                onClick={() => void handleWifiReorder(idx, 'down')}
                                title={`Decrease priority for ${prof.ssid}`}
                                aria-label={`Move ${prof.name} down in priority`}
                                className="p-1 border-l border-[#243247] text-slate-300 hover:text-cyan-300 hover:bg-[#192334] disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-slate-300"
                              >
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                          {!prof.active && (
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => void handleWifiActivate(prof.name)}
                              className="px-2.5 py-1 text-[11px] font-medium rounded border border-[#243247] bg-[#111722] text-slate-200 hover:border-cyan-500/40 disabled:opacity-50"
                            >
                              {busyKey === `wifi:activate:${prof.name}` ? 'Joining...' : 'Connect'}
                            </button>
                          )}
                          {forgetConfirm === prof.name ? (
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                disabled={busyKey !== null}
                                onClick={() => void handleWifiForget(prof.name)}
                                className="px-2 py-1 text-[11px] font-medium rounded bg-rose-950/60 border border-rose-500/40 text-rose-200 hover:bg-rose-900/60"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setForgetConfirm(null)}
                                className="px-2 py-1 text-[11px] rounded border border-[#243247] text-slate-400 hover:text-slate-200"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => setForgetConfirm(prof.name)}
                              aria-label={`Forget ${prof.name}`}
                              className="p-1.5 text-slate-400 hover:text-rose-400 rounded border border-transparent hover:border-rose-500/30"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
