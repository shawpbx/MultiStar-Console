import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Code2,
  Play,
  Plus,
  RotateCw,
  Save,
  Square,
  Trash2,
} from 'lucide-react';
import type { DgidRoute, DgidRouteType, YsfRoutingMode, YsfServicesResponse } from '../types';

interface YsfServicesViewProps {
  onNotify: (tone: 'success' | 'error', text: string) => void;
}

const DGID_TYPES: DgidRouteType[] = ['Gateway', 'Parrot', 'YSF', 'FCS', 'IMRS'];

function findNextFreeLocalPort(routes: DgidRoute[], start = 42014): number {
  const used = new Set(routes.map((r) => r.local));
  let port = start;
  while (used.has(port) && port < 65000) {
    port += 1;
  }
  return port;
}

function findNextFreeDgId(routes: DgidRoute[], preferred = 10): number {
  const used = new Set(routes.map((r) => r.dgId));
  if (!used.has(preferred)) return preferred;
  for (let id = 2; id <= 99; id += 1) {
    if (!used.has(id)) return id;
  }
  return 0;
}

export function YsfServicesView({ onNotify }: YsfServicesViewProps) {
  const [data, setData] = useState<YsfServicesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [parrotPort, setParrotPort] = useState<number>(42012);
  const [rfHangTime, setRfHangTime] = useState<number>(120);
  const [netHangTime, setNetHangTime] = useState<number>(120);
  const [bleep, setBleep] = useState<boolean>(true);
  const [debug, setDebug] = useState<boolean>(false);
  const [routes, setRoutes] = useState<DgidRoute[]>([]);

  const [showRaw, setShowRaw] = useState(false);
  const [saving, setSaving] = useState(false);
  const [switchingMode, setSwitchingMode] = useState<YsfRoutingMode | null>(null);
  const [busyService, setBusyService] = useState<string | null>(null);

  const hydrate = useCallback((payload: YsfServicesResponse) => {
    setData(payload);
    setParrotPort(payload.ysfParrot.port);
    setRfHangTime(payload.dgIdGateway.rfHangTime);
    setNetHangTime(payload.dgIdGateway.netHangTime);
    setBleep(payload.dgIdGateway.bleep);
    setDebug(payload.dgIdGateway.debug);
    setRoutes(payload.dgIdGateway.routes);
  }, []);

  const loadServices = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/ysf-services');
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || 'Failed to load YSFParrot and DGIdGateway state');
      }
      hydrate(body as YsfServicesResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach YSF services API');
    } finally {
      setLoading(false);
    }
  }, [hydrate]);

  useEffect(() => {
    void loadServices();
  }, [loadServices]);

  const handleSwitchRoutingMode = async (mode: YsfRoutingMode) => {
    if (!data || switchingMode) return;
    setSwitchingMode(mode);
    setError(null);
    try {
      const res = await fetch('/api/ysf-services/routing-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || 'Failed to switch YSF routing mode');
      }
      if (body.data) hydrate(body.data as YsfServicesResponse);
      onNotify('success', body.message || 'YSF routing mode updated.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to switch YSF routing mode';
      setError(msg);
      onNotify('error', msg);
    } finally {
      setSwitchingMode(null);
    }
  };

  const handleServiceAction = async (
    service: 'ysfparrot' | 'dgidgateway' | 'ysfgateway',
    action: 'start' | 'stop' | 'restart',
  ) => {
    setBusyService(`${service}:${action}`);
    setError(null);
    try {
      const res = await fetch(`/api/ysf-services/${service}/${action}`, { method: 'POST' });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || `Failed to ${action} ${service}`);
      }
      if (body.data) hydrate(body.data as YsfServicesResponse);
      onNotify('success', body.message || `${service} ${action} completed.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Failed to ${action} ${service}`;
      setError(msg);
      onNotify('error', msg);
    } finally {
      setBusyService(null);
    }
  };

  const handleSave = async (restartServices: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/ysf-services/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parrotPort,
          restartServices,
          dgIdGateway: {
            rfHangTime,
            netHangTime,
            bleep,
            debug,
            routes,
          },
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || 'Failed to save YSFParrot and DGIdGateway settings');
      }
      if (body.data) hydrate(body.data as YsfServicesResponse);
      onNotify('success', body.message || 'Saved YSFParrot and DGIdGateway settings.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save settings';
      setError(msg);
      onNotify('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const updateRoute = <K extends keyof DgidRoute>(index: number, field: K, value: DgidRoute[K]) => {
    setRoutes((prev) => prev.map((r, i) => (i === index ? { ...r, [field]: value } : r)));
  };

  const removeRoute = (index: number) => {
    setRoutes((prev) => prev.filter((_, i) => i !== index));
  };

  const addPresetRoute = (preset: 'custom' | 'gateway0' | 'parrot1' | 'americalink') => {
    setRoutes((prev): DgidRoute[] => {
      if (preset === 'gateway0') {
        if (prev.some((r) => r.dgId === 0)) {
          onNotify('error', 'DG-ID 0 already exists in the routing table.');
          return prev;
        }
        const gwRoute: DgidRoute = {
          dgId: 0,
          type: 'Gateway',
          static: true,
          address: '127.0.0.1',
          port: 42025,
          local: findNextFreeLocalPort(prev, 42026),
          rfHangTime: 120,
          netHangTime: 60,
          debug: false,
          comment: 'Local YSFGateway (Wires-X & unmapped DG-IDs)',
        };
        return [gwRoute, ...prev];
      }
      if (preset === 'parrot1') {
        if (prev.some((r) => r.dgId === 1)) {
          onNotify('error', 'DG-ID 1 already exists in the routing table.');
          return prev;
        }
        const parrotRoute: DgidRoute = {
          dgId: 1,
          type: 'Parrot',
          static: false,
          address: '127.0.0.1',
          port: parrotPort,
          local: findNextFreeLocalPort(prev, 42013),
          rfHangTime: 30,
          netHangTime: 30,
          debug: false,
          comment: 'Local YSFParrot audio echo test server',
        };
        return [...prev, parrotRoute].sort((a, b) => a.dgId - b.dgId);
      }
      if (preset === 'americalink') {
        const dgId = findNextFreeDgId(prev, 10);
        const ysfRoute: DgidRoute = {
          dgId,
          type: 'YSF',
          static: false,
          address: 'americalink.ysfreflector.de',
          port: 42000,
          local: findNextFreeLocalPort(prev, 42014),
          rfHangTime: 120,
          netHangTime: 60,
          debug: false,
          comment: 'US-AmericaLink YSF Reflector',
        };
        return [...prev, ysfRoute].sort((a, b) => a.dgId - b.dgId);
      }
      const dgId = findNextFreeDgId(prev, 20);
      const customRoute: DgidRoute = {
        dgId,
        type: 'YSF',
        static: false,
        address: '127.0.0.1',
        port: 42000,
        local: findNextFreeLocalPort(prev, 42014),
        rfHangTime: 120,
        netHangTime: 60,
        debug: false,
        comment: 'Custom DG-ID route',
      };
      return [...prev, customRoute].sort((a, b) => a.dgId - b.dgId);
    });
  };

  if (loading && !data) {
    return (
      <div className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-6 space-y-4">
        <div className="h-5 w-52 rounded bg-[#1B2536]" />
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="h-24 rounded bg-[#1B2536]" />
          <div className="h-24 rounded bg-[#1B2536]" />
          <div className="h-24 rounded bg-[#1B2536]" />
        </div>
      </div>
    );
  }

  const missingBinaries =
    data && (!data.ysfParrot.binaryInstalled || !data.dgIdGateway.binaryInstalled);

  return (
    <div className="space-y-6">
      {error && (
        <div className="px-4 py-3 rounded-md border border-rose-500/40 bg-rose-950/30 text-xs text-rose-300">
          {error}
        </div>
      )}

      {missingBinaries && (
        <div className="px-4 py-3 rounded-md border border-amber-500/40 bg-amber-950/25 text-xs text-amber-200 flex items-start gap-2.5">
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <p className="font-medium text-amber-100">YSFParrot / DGIdGateway binaries not yet compiled</p>
            <p className="mt-0.5 text-amber-200/80">
              Click <span className="font-medium text-amber-100">GitHub Update</span> in the left panel (or re-run{' '}
              <span className="font-mono">sudo bash install.sh</span>) to compile{' '}
              <span className="font-mono">/usr/local/bin/YSFParrot</span> and{' '}
              <span className="font-mono">/usr/local/bin/DGIdGateway</span> from{' '}
              <span className="font-mono">g4klx/YSFClients</span>.
            </p>
          </div>
        </div>
      )}

      {/* 1. YSF Routing Mode Selector */}
      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1F2A3C] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">System Fusion (YSF) Routing Architecture</h3>
            <p className="mt-0.5 text-xs text-slate-400">
              Switch cleanly between direct YSFGateway and DGIdGateway DG-ID routing without UDP 4200 port collisions.
            </p>
          </div>
          <div className="text-xs text-slate-400 font-mono tabular-nums">
            Active: <span className="text-cyan-300 font-medium">{data?.routingMode === 'dgidgateway' ? 'DGIdGateway Front-End' : 'Direct YSFGateway'}</span>
          </div>
        </div>

        <div className="p-6 grid grid-cols-1 md:grid-cols-2 gap-4">
          <button
            type="button"
            disabled={switchingMode !== null}
            onClick={() => void handleSwitchRoutingMode('ysfgateway')}
            className={`text-left p-4 rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
              data?.routingMode === 'ysfgateway'
                ? 'border-cyan-500/60 bg-[#131E2E]'
                : 'border-[#1F2A3C] bg-[#0B1018] hover:border-[#2C3C54]'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold text-slate-100">Direct YSFGateway</span>
              <span className={`text-xs font-mono ${data?.routingMode === 'ysfgateway' ? 'text-cyan-300' : 'text-slate-500'}`}>
                {switchingMode === 'ysfgateway'
                  ? 'Switching…'
                  : data?.routingMode === 'ysfgateway'
                    ? 'Active'
                    : 'Select'}
              </span>
            </div>
            <p className="mt-1.5 text-xs text-slate-400 leading-relaxed">
              Standard Wires-X &amp; dashboard reflector linking. MMDVMHost connects straight to YSFGateway, which forwards Parrot requests to local YSFParrot.
            </p>
            <p className="mt-2.5 text-[11px] font-mono text-slate-500 tabular-nums">
              MMDVMHost (:3200/4200) → YSFGateway → YSFParrot (:{parrotPort})
            </p>
          </button>

          <button
            type="button"
            disabled={switchingMode !== null}
            onClick={() => void handleSwitchRoutingMode('dgidgateway')}
            className={`text-left p-4 rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
              data?.routingMode === 'dgidgateway'
                ? 'border-cyan-500/60 bg-[#131E2E]'
                : 'border-[#1F2A3C] bg-[#0B1018] hover:border-[#2C3C54]'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold text-slate-100">DGIdGateway Front-End</span>
              <span className={`text-xs font-mono ${data?.routingMode === 'dgidgateway' ? 'text-cyan-300' : 'text-slate-500'}`}>
                {switchingMode === 'dgidgateway'
                  ? 'Switching…'
                  : data?.routingMode === 'dgidgateway'
                    ? 'Active'
                    : 'Select'}
              </span>
            </div>
            <p className="mt-1.5 text-xs text-slate-400 leading-relaxed">
              Route transmissions using your Yaesu radio&apos;s DG-ID setting (00 = YSFGateway/Wires-X, 01 = local YSFParrot, 02–99 = custom reflectors). Automatically moves YSFGateway to chained ports.
            </p>
            <p className="mt-2.5 text-[11px] font-mono text-slate-500 tabular-nums">
              MMDVMHost (:3200/4200) → DGIdGateway → DG-ID 00 (YSFGateway) · DG-ID 01 (Parrot :{parrotPort})
            </p>
          </button>
        </div>
      </section>

      {/* 2. Live Service Controls (YSFParrot · DGIdGateway · YSFGateway) */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* YSFParrot Card */}
        <div className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-5 flex flex-col justify-between gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-100">YSFParrot</h3>
              <span
                className={`text-xs font-mono ${
                  data?.ysfParrot.running ? 'text-emerald-400' : 'text-slate-400'
                }`}
              >
                {data?.ysfParrot.state || 'STOPPED'}
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Local C4FM audio echo test server (<span className="font-mono text-slate-300">ysfparrot.service</span>). Works with both YSFGateway &quot;Parrot&quot; and DGIdGateway DG-ID 01.
            </p>
            <label className="block pt-1 space-y-1">
              <span className="text-[11px] text-slate-400">Listening UDP Port</span>
              <input
                type="number"
                min={1024}
                max={65535}
                value={parrotPort}
                onChange={(e) => setParrotPort(Number.parseInt(e.target.value, 10) || 42012)}
                className="w-full h-9 px-3 font-mono text-xs tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>
          </div>
          <div className="grid grid-cols-3 gap-1.5 pt-2 border-t border-[#1A2434]">
            {(['start', 'stop', 'restart'] as const).map((act) => (
              <button
                key={act}
                type="button"
                disabled={busyService !== null}
                onClick={() => void handleServiceAction('ysfparrot', act)}
                className="inline-flex items-center justify-center gap-1.5 py-1.5 px-2 text-xs font-medium rounded-md border border-[#243247] bg-[#0B1018] text-slate-200 hover:bg-[#162030] disabled:opacity-40 transition-colors whitespace-nowrap"
              >
                {act === 'start' && <Play className="h-3 w-3 text-emerald-400" />}
                {act === 'stop' && <Square className="h-3 w-3 text-rose-400" />}
                {act === 'restart' && (
                  <RotateCw className={`h-3 w-3 text-cyan-400 ${busyService === 'ysfparrot:restart' ? 'animate-spin' : ''}`} />
                )}
                <span className="capitalize">{act}</span>
              </button>
            ))}
          </div>
        </div>

        {/* DGIdGateway Card */}
        <div className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-5 flex flex-col justify-between gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-100">DGIdGateway</h3>
              <span
                className={`text-xs font-mono ${
                  data?.dgIdGateway.running ? 'text-emerald-400' : 'text-slate-400'
                }`}
              >
                {data?.dgIdGateway.state || 'STOPPED'}
              </span>
            </div>
            <p className="text-xs text-slate-400">
              DG-ID routing gateway (<span className="font-mono text-slate-300">dgidgateway.service</span>). Maps radio DG-IDs 00–99 to YSF, FCS, Parrot, or YSFGateway.
            </p>
            <div className="pt-1 text-xs font-mono tabular-nums text-slate-400 space-y-1">
              <div>
                RptPort / LocalPort:{' '}
                <span className="text-slate-200">
                  {data?.dgIdGateway.rptPort} / {data?.dgIdGateway.localPort}
                </span>
              </div>
              <div>
                Configured Routes: <span className="text-slate-200">{routes.length}</span>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-1.5 pt-2 border-t border-[#1A2434]">
            {(['start', 'stop', 'restart'] as const).map((act) => (
              <button
                key={act}
                type="button"
                disabled={busyService !== null}
                onClick={() => void handleServiceAction('dgidgateway', act)}
                className="inline-flex items-center justify-center gap-1.5 py-1.5 px-2 text-xs font-medium rounded-md border border-[#243247] bg-[#0B1018] text-slate-200 hover:bg-[#162030] disabled:opacity-40 transition-colors whitespace-nowrap"
              >
                {act === 'start' && <Play className="h-3 w-3 text-emerald-400" />}
                {act === 'stop' && <Square className="h-3 w-3 text-rose-400" />}
                {act === 'restart' && (
                  <RotateCw className={`h-3 w-3 text-cyan-400 ${busyService === 'dgidgateway:restart' ? 'animate-spin' : ''}`} />
                )}
                <span className="capitalize">{act}</span>
              </button>
            ))}
          </div>
        </div>

        {/* YSFGateway Card */}
        <div className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-5 flex flex-col justify-between gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-100">YSFGateway</h3>
              <span
                className={`text-xs font-mono ${
                  data?.ysfGateway.running ? 'text-emerald-400' : 'text-slate-400'
                }`}
              >
                {data?.ysfGateway.state || 'STOPPED'}
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Wires-X &amp; YSF reflector gateway (<span className="font-mono text-slate-300">ysfgateway.service</span>). Automatically chains behind DG-ID 00 when DGIdGateway mode is active.
            </p>
            <div className="pt-1 text-xs font-mono tabular-nums text-slate-400 space-y-1">
              <div>
                RptPort / LocalPort:{' '}
                <span className="text-slate-200">
                  {data?.ysfGateway.rptPort} / {data?.ysfGateway.localPort}
                </span>
              </div>
              <div>
                Parrot Target: <span className="text-slate-200">127.0.0.1:{data?.ysfGateway.parrotPort}</span>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-1.5 pt-2 border-t border-[#1A2434]">
            {(['start', 'stop', 'restart'] as const).map((act) => (
              <button
                key={act}
                type="button"
                disabled={busyService !== null}
                onClick={() => void handleServiceAction('ysfgateway', act)}
                className="inline-flex items-center justify-center gap-1.5 py-1.5 px-2 text-xs font-medium rounded-md border border-[#243247] bg-[#0B1018] text-slate-200 hover:bg-[#162030] disabled:opacity-40 transition-colors whitespace-nowrap"
              >
                {act === 'start' && <Play className="h-3 w-3 text-emerald-400" />}
                {act === 'stop' && <Square className="h-3 w-3 text-rose-400" />}
                {act === 'restart' && (
                  <RotateCw className={`h-3 w-3 text-cyan-400 ${busyService === 'ysfgateway:restart' ? 'animate-spin' : ''}`} />
                )}
                <span className="capitalize">{act}</span>
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* 3. DGIdGateway.ini Settings & DG-ID Routing Table */}
      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1F2A3C] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">DGIdGateway Routing Table (DGIdGateway.ini)</h3>
            <p className="mt-0.5 text-xs text-slate-400">
              Station Callsign, Suffix, DMR ID, and RF coordinates sync automatically from MMDVM.ini.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowRaw((prev) => !prev)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0B1018] text-slate-300 hover:text-slate-100 hover:border-cyan-500/40 transition-colors whitespace-nowrap shrink-0"
          >
            <Code2 className="h-3.5 w-3.5 text-cyan-400" />
            <span>{showRaw ? 'Hide Raw INI' : 'View Raw INI'}</span>
          </button>
        </div>

        {/* General DGIdGateway Timing Options */}
        <div className="px-6 py-4 border-b border-[#1A2434] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-end">
          <label className="space-y-1.5">
            <span className="text-xs text-slate-400">Default RF Hang Time (sec)</span>
            <input
              type="number"
              min={0}
              max={3600}
              value={rfHangTime}
              onChange={(e) => setRfHangTime(Number.parseInt(e.target.value, 10) || 0)}
              className="w-full h-9 px-3 font-mono text-xs tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
            />
          </label>
          <label className="space-y-1.5">
            <span className="text-xs text-slate-400">Default Net Hang Time (sec)</span>
            <input
              type="number"
              min={0}
              max={3600}
              value={netHangTime}
              onChange={(e) => setNetHangTime(Number.parseInt(e.target.value, 10) || 0)}
              className="w-full h-9 px-3 font-mono text-xs tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
            />
          </label>
          <div className="flex items-center gap-5 h-9">
            <button
              type="button"
              role="switch"
              aria-checked={bleep}
              onClick={() => setBleep((v) => !v)}
              className="inline-flex items-center gap-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
            >
              <span className="text-slate-300">Bleep Tone</span>
              <span className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${bleep ? 'bg-cyan-500' : 'bg-[#243247]'}`}>
                <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${bleep ? 'translate-x-4.5' : 'translate-x-1'}`} />
              </span>
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={debug}
              onClick={() => setDebug((v) => !v)}
              className="inline-flex items-center gap-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
            >
              <span className="text-slate-300">Debug</span>
              <span className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${debug ? 'bg-cyan-500' : 'bg-[#243247]'}`}>
                <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${debug ? 'translate-x-4.5' : 'translate-x-1'}`} />
              </span>
            </button>
          </div>
          <div className="text-xs font-mono text-slate-500 truncate text-right">
            {data?.dgIdGateway.callsign}-{data?.dgIdGateway.suffix} · ID {data?.dgIdGateway.id}
          </div>
        </div>

        {/* Preset Add Toolbar */}
        <div className="px-6 py-3 border-b border-[#1A2434] bg-[#0D131D] flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-slate-400">
            DG-ID Sections ({routes.length}) · Each route requires a unique DG-ID (0–99) and unique Local UDP port.
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => addPresetRoute('gateway0')}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-300 hover:text-slate-100 hover:border-cyan-500/40 whitespace-nowrap"
            >
              <Plus className="h-3 w-3 text-cyan-400" />
              <span>DG-ID 0 Gateway</span>
            </button>
            <button
              type="button"
              onClick={() => addPresetRoute('parrot1')}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-300 hover:text-slate-100 hover:border-cyan-500/40 whitespace-nowrap"
            >
              <Plus className="h-3 w-3 text-cyan-400" />
              <span>DG-ID 1 Parrot</span>
            </button>
            <button
              type="button"
              onClick={() => addPresetRoute('americalink')}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-300 hover:text-slate-100 hover:border-cyan-500/40 whitespace-nowrap"
            >
              <Plus className="h-3 w-3 text-cyan-400" />
              <span>AmericaLink (YSF)</span>
            </button>
            <button
              type="button"
              onClick={() => addPresetRoute('custom')}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-cyan-500/40 bg-cyan-500/10 text-cyan-300 hover:bg-cyan-500/20 whitespace-nowrap"
            >
              <Plus className="h-3 w-3" />
              <span>Add Route</span>
            </button>
          </div>
        </div>

        {/* Routes Table */}
        <div className="overflow-x-auto">
          {routes.length === 0 ? (
            <div className="px-6 py-8 text-center text-xs text-slate-400">
              No DG-ID routes defined. Click <span className="text-slate-200 font-medium">DG-ID 0 Gateway</span> or{' '}
              <span className="text-slate-200 font-medium">DG-ID 1 Parrot</span> above to seed defaults.
            </div>
          ) : (
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#1F2A3C] bg-[#0B1018] text-slate-400 font-medium">
                  <th className="py-2.5 px-3 w-20">DG-ID</th>
                  <th className="py-2.5 px-3 w-28">Type</th>
                  <th className="py-2.5 px-3">Address</th>
                  <th className="py-2.5 px-3 w-24">Port</th>
                  <th className="py-2.5 px-3 w-24">Local</th>
                  <th className="py-2.5 px-3 w-20">Static</th>
                  <th className="py-2.5 px-3 w-24">RF / Net (s)</th>
                  <th className="py-2.5 px-3">Note</th>
                  <th className="py-2.5 px-3 w-12 text-right">Del</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1A2434]">
                {routes.map((route, idx) => (
                  <tr key={`${route.dgId}-${idx}`} className="hover:bg-[#131B28]/60">
                    <td className="py-2.5 px-3">
                      <input
                        type="number"
                        min={0}
                        max={99}
                        value={route.dgId}
                        onChange={(e) => updateRoute(idx, 'dgId', Math.max(0, Math.min(99, Number.parseInt(e.target.value, 10) || 0)))}
                        className="w-16 h-8 px-2 font-mono tabular-nums bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <select
                        value={route.type}
                        onChange={(e) => updateRoute(idx, 'type', e.target.value as DgidRouteType)}
                        className="w-24 h-8 px-2 bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                      >
                        {DGID_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-2.5 px-3">
                      <input
                        type="text"
                        value={route.address}
                        onChange={(e) => updateRoute(idx, 'address', e.target.value)}
                        placeholder="127.0.0.1"
                        className="w-full min-w-[160px] h-8 px-2 font-mono bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={route.port}
                        onChange={(e) => updateRoute(idx, 'port', Number.parseInt(e.target.value, 10) || 42000)}
                        className="w-20 h-8 px-2 font-mono tabular-nums bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <input
                        type="number"
                        min={1024}
                        max={65535}
                        value={route.local}
                        onChange={(e) => updateRoute(idx, 'local', Number.parseInt(e.target.value, 10) || 42014)}
                        className="w-20 h-8 px-2 font-mono tabular-nums bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <input
                        type="checkbox"
                        checked={route.static}
                        onChange={(e) => updateRoute(idx, 'static', e.target.checked)}
                        className="h-4 w-4 rounded border-[#243247] bg-[#0B1018] accent-cyan-500"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={0}
                          max={3600}
                          value={route.rfHangTime}
                          title="RFHangTime"
                          onChange={(e) => updateRoute(idx, 'rfHangTime', Number.parseInt(e.target.value, 10) || 0)}
                          className="w-12 h-8 px-1.5 font-mono tabular-nums bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                        <span className="text-slate-600">/</span>
                        <input
                          type="number"
                          min={0}
                          max={3600}
                          value={route.netHangTime}
                          title="NetHangTime"
                          onChange={(e) => updateRoute(idx, 'netHangTime', Number.parseInt(e.target.value, 10) || 0)}
                          className="w-12 h-8 px-1.5 font-mono tabular-nums bg-[#0B1018] border border-[#243247] rounded text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                      </div>
                    </td>
                    <td className="py-2.5 px-3">
                      <input
                        type="text"
                        value={route.comment}
                        onChange={(e) => updateRoute(idx, 'comment', e.target.value)}
                        placeholder="Optional label"
                        className="w-full min-w-[140px] h-8 px-2 bg-[#0B1018] border border-[#243247] rounded text-slate-200 focus:outline-none focus:border-cyan-500"
                      />
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => removeRoute(idx)}
                        aria-label={`Remove DG-ID ${route.dgId}`}
                        className="p-1.5 text-slate-500 hover:text-rose-400 rounded transition-colors"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {showRaw && data && (
          <div className="border-t border-[#1F2A3C] bg-[#0B1018] p-4">
            <div className="text-[11px] font-mono text-slate-500 mb-2">{data.dgIdGateway.iniPath}</div>
            <pre className="font-mono text-xs text-slate-300 overflow-x-auto leading-relaxed whitespace-pre max-h-72">
              {data.dgIdGateway.rawIni}
            </pre>
          </div>
        )}

        {/* Footer Save Bar */}
        <div className="px-6 py-4 bg-[#0D131D] border-t border-[#1F2A3C] flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-slate-400">
            Saves <span className="font-mono text-slate-300">ysfparrot.env</span>,{' '}
            <span className="font-mono text-slate-300">YSFGateway.ini</span> (ParrotPort), and{' '}
            <span className="font-mono text-slate-300">DGIdGateway.ini</span>.
          </p>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave(false)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#161E2C] text-slate-100 hover:bg-[#1E293B] disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              <Save className="h-3.5 w-3.5 text-cyan-400" />
              <span>{saving ? 'Saving…' : 'Save Config'}</span>
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave(true)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              <RotateCw className={`h-3.5 w-3.5 ${saving ? 'animate-spin' : ''}`} />
              <span>Save &amp; Restart Active YSF Services</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
