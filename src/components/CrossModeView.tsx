import { useEffect, useState } from 'react';
import { Code2, Eye, EyeOff, Play, RotateCw, Save, Square } from 'lucide-react';
import type {
  CrossModeBridgeId,
  CrossModeConfig,
  CrossModeSavePayload,
} from '../types';

interface CrossModeViewProps {
  crossmode: CrossModeConfig | null;
  loading: boolean;
  onSaveCrossMode: (payload: CrossModeSavePayload) => Promise<void>;
  onBridgeAction: (bridge: CrossModeBridgeId, action: 'start' | 'stop' | 'restart') => Promise<void>;
}

interface BridgeMeta {
  id: CrossModeBridgeId;
  name: string;
  route: string;
  section: string;
  description: string;
}

const BRIDGES: BridgeMeta[] = [
  {
    id: 'ysf2dmr',
    name: 'YSF2DMR',
    route: 'YSF → DMR',
    section: '[YSF2DMR]',
    description: 'Transmit from a Yaesu System Fusion (C4FM) radio onto BrandMeister or DMR talkgroups.',
  },
  {
    id: 'dmr2ysf',
    name: 'DMR2YSF',
    route: 'DMR → YSF',
    section: '[DMR2YSF]',
    description: 'Route a DMR talkgroup from your DMR radio into a Yaesu System Fusion reflector.',
  },
  {
    id: 'ysf2p25',
    name: 'YSF2P25',
    route: 'YSF → P25',
    section: '[YSF2P25]',
    description: 'Bridge a System Fusion (C4FM) transceiver onto APCO Project 25 talkgroups.',
  },
  {
    id: 'ysf2nxdn',
    name: 'YSF2NXDN',
    route: 'YSF → NXDN',
    section: '[YSF2NXDN]',
    description: 'Bridge a System Fusion (C4FM) transceiver onto NXDN reflectors and talkgroups.',
  },
  {
    id: 'dmr2nxdn',
    name: 'DMR2NXDN',
    route: 'DMR → NXDN',
    section: '[DMR2NXDN]',
    description: 'Route a DMR radio talkgroup into an NXDN digital voice talkgroup.',
  },
];

const BM_SERVERS = [
  { label: 'BM_3102_United_States (Central · Dallas)', address: '3102.master.brandmeister.network', port: 62031 },
  { label: 'BM_3103_United_States (West · Silicon Valley)', address: '3103.master.brandmeister.network', port: 62031 },
  { label: 'BM_3104_United_States (East · Ashburn)', address: '3104.master.brandmeister.network', port: 62031 },
  { label: 'BM_3021_Canada', address: '3021.master.brandmeister.network', port: 62031 },
  { label: 'BM_2341_United_Kingdom', address: '2341.master.brandmeister.network', port: 62031 },
  { label: 'BM_2621_Germany', address: '2621.master.brandmeister.network', port: 62031 },
  { label: 'BM_5051_Australia', address: '5051.master.brandmeister.network', port: 62031 },
  { label: 'BM_4401_Japan', address: '4401.master.brandmeister.network', port: 62031 },
];

const YSF_REFLECTORS = [
  { name: 'US-AmericaLink', address: 'americalink.ysfreflector.de', port: 42000 },
  { name: 'YSF-USA-Link', address: 'ysf-usa.ysfreflector.de', port: 42000 },
  { name: 'CQ-UK', address: 'cquk.ysfreflector.de', port: 42000 },
  { name: 'YSF-Germany', address: 'ysf-de.ysfreflector.de', port: 42000 },
  { name: 'JP-TokyoLink', address: 'tokyolink.ysfreflector.de', port: 42000 },
];

export function CrossModeView({
  crossmode,
  loading,
  onSaveCrossMode,
  onBridgeAction,
}: CrossModeViewProps) {
  const [selectedBridge, setSelectedBridge] = useState<CrossModeBridgeId>('ysf2dmr');
  const [form, setForm] = useState<CrossModeConfig | null>(null);
  const [ysf2dmrPassword, setYsf2dmrPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [saving, setSaving] = useState(false);
  const [bridgeBusy, setBridgeBusy] = useState<CrossModeBridgeId | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (crossmode) {
      setForm(crossmode);
      setYsf2dmrPassword('');
      setClearPassword(false);
    }
  }, [crossmode]);

  if (loading || !form || !crossmode) {
    return (
      <div className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-6 space-y-4">
        <div className="h-5 w-44 rounded bg-[#1B2536]" />
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="h-10 rounded bg-[#1B2536]" />
          <div className="h-10 rounded bg-[#1B2536]" />
          <div className="h-10 rounded bg-[#1B2536]" />
        </div>
      </div>
    );
  }

  const activeMeta = BRIDGES.find((b) => b.id === selectedBridge) || BRIDGES[0];
  const activeProcess = crossmode.processes[selectedBridge];
  const isSelectedEnabled = form[selectedBridge].enable;

  const updateBridge = <K extends CrossModeBridgeId>(
    bridge: K,
    patch: Partial<CrossModeConfig[K]>,
  ) => {
    setError(null);
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [bridge]: {
          ...prev[bridge],
          ...patch,
        },
      };
    });
  };

  const handleSave = async (syncServices: boolean) => {
    setError(null);
    setSaving(true);
    try {
      const { hasPassword: _hp, ...ysf2dmrFields } = form.ysf2dmr;
      const payload: CrossModeSavePayload = {
        ysf2dmr: {
          ...ysf2dmrFields,
          ...(ysf2dmrPassword.length > 0 ? { dmrPassword: ysf2dmrPassword } : {}),
          ...(clearPassword ? { clearPassword: true } : {}),
        },
        dmr2ysf: form.dmr2ysf,
        ysf2p25: form.ysf2p25,
        ysf2nxdn: form.ysf2nxdn,
        dmr2nxdn: form.dmr2nxdn,
        syncServices,
      };
      await onSaveCrossMode(payload);
      setYsf2dmrPassword('');
      setClearPassword(false);
      setShowPassword(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save CrossMode.ini');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    setForm(crossmode);
    setYsf2dmrPassword('');
    setClearPassword(false);
    setShowPassword(false);
    setError(null);
  };

  const handleServiceClick = async (bridge: CrossModeBridgeId, action: 'start' | 'stop' | 'restart') => {
    setBridgeBusy(bridge);
    try {
      await onBridgeAction(bridge, action);
    } finally {
      setBridgeBusy(null);
    }
  };

  const bmMatchedServer = BM_SERVERS.find(
    (s) =>
      s.address.toLowerCase() === form.ysf2dmr.dmrNetworkAddress.trim().toLowerCase() &&
      s.port === form.ysf2dmr.dmrNetworkPort,
  );

  const ysfMatchedReflector = YSF_REFLECTORS.find(
    (r) => r.address.toLowerCase() === form.dmr2ysf.ysfNetworkAddress.trim().toLowerCase(),
  );

  return (
    <div className="space-y-6">
      {/* Header row */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-100">Cross-Mode Bridges</h2>
          <p className="mt-0.5 text-xs text-slate-400 font-mono truncate">
            Target file: {crossmode.iniPath} · managed via systemd
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#111722] text-slate-200 hover:bg-[#192232] transition-colors whitespace-nowrap"
          >
            <Code2 className="h-3.5 w-3.5 text-cyan-400" />
            <span>{showRaw ? 'Hide Raw INI' : 'View Raw INI'}</span>
          </button>
          <button
            type="button"
            onClick={handleReset}
            disabled={saving}
            className="px-3 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#111722] text-slate-300 hover:text-slate-100 hover:bg-[#192232] disabled:opacity-40 transition-colors whitespace-nowrap"
          >
            Reset
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="px-4 py-3 text-sm text-rose-300 bg-rose-950/30 border border-rose-500/30 rounded-lg"
        >
          {error}
        </div>
      )}

      {showRaw && (
        <section className="border border-[#1F2A3C] bg-[#0D131D] rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-[#1F2A3C] flex items-center justify-between text-xs">
            <span className="font-mono text-slate-300">{crossmode.iniPath}</span>
            <span className="text-slate-500">Passwords masked in preview</span>
          </div>
          <pre className="p-5 font-mono text-xs text-slate-300 overflow-x-auto max-h-72 leading-relaxed">
            {crossmode.rawIni}
          </pre>
        </section>
      )}

      {/* Bridge Selector Strip (5 equal columns, hairline divided) */}
      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-[#1F2A3C]">
          {BRIDGES.map((b) => {
            const active = b.id === selectedBridge;
            const proc = crossmode.processes[b.id];
            const enabledInForm = form[b.id].enable;
            return (
              <button
                key={b.id}
                type="button"
                onClick={() => setSelectedBridge(b.id)}
                className={`px-4 py-3.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-500 ${
                  active ? 'bg-[#172131]' : 'hover:bg-[#141C29]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={`font-mono text-xs font-semibold ${active ? 'text-cyan-300' : 'text-slate-200'}`}>
                    {b.name}
                  </span>
                  <span
                    className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                      proc?.running ? 'bg-emerald-400' : 'bg-slate-600'
                    }`}
                    aria-hidden="true"
                  />
                </div>
                <div className="mt-1 text-xs text-slate-400 font-mono">{b.route}</div>
                <div className="mt-1.5 text-[11px] text-slate-500">
                  {proc?.running ? 'Running' : enabledInForm ? 'Enabled · Stopped' : 'Disabled'}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Active Bridge Configuration Panel */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave(false);
        }}
        className="border border-[#1F2A3C] bg-[#111722] rounded-lg divide-y divide-[#1F2A3C]"
      >
        {/* Bridge Header + Enable Switch + Direct systemd controls */}
        <div className="p-6 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-3">
              <h3 className="text-sm font-semibold text-slate-100">
                {activeMeta.name} ({activeMeta.route})
              </h3>
              <span className="font-mono text-xs text-slate-500">{activeMeta.section}</span>
              <span className="text-slate-600" aria-hidden="true">
                ·
              </span>
              <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                <span
                  className={`h-2 w-2 rounded-full ${activeProcess?.running ? 'bg-emerald-500' : 'bg-slate-500'}`}
                  aria-hidden="true"
                />
                <span className={activeProcess?.running ? 'text-emerald-400' : 'text-slate-400'}>
                  {activeProcess?.running ? 'Service Running' : 'Service Stopped'}
                </span>
              </span>
            </div>
            <p className="text-xs text-slate-400">{activeMeta.description}</p>
          </div>

          <div className="flex flex-wrap items-center gap-4 shrink-0">
            <button
              type="button"
              role="switch"
              aria-checked={isSelectedEnabled}
              onClick={() => updateBridge(selectedBridge, { enable: !isSelectedEnabled })}
              className="inline-flex items-center gap-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
            >
              <span className="text-slate-300 font-medium">Bridge Enabled</span>
              <span
                className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                  isSelectedEnabled ? 'bg-cyan-500' : 'bg-[#243247]'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                    isSelectedEnabled ? 'translate-x-4.5' : 'translate-x-1'
                  }`}
                />
              </span>
              <span className={`w-7 text-left font-mono ${isSelectedEnabled ? 'text-emerald-400' : 'text-slate-500'}`}>
                {isSelectedEnabled ? 'On' : 'Off'}
              </span>
            </button>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={bridgeBusy === selectedBridge || Boolean(activeProcess?.running)}
                onClick={() => void handleServiceClick(selectedBridge, 'start')}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0D131D] text-slate-200 hover:bg-[#192232] disabled:opacity-40 transition-colors whitespace-nowrap"
              >
                <Play className="h-3 w-3 text-emerald-400" />
                <span>Start</span>
              </button>
              <button
                type="button"
                disabled={bridgeBusy === selectedBridge || !activeProcess?.running}
                onClick={() => void handleServiceClick(selectedBridge, 'stop')}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0D131D] text-slate-200 hover:bg-[#192232] disabled:opacity-40 transition-colors whitespace-nowrap"
              >
                <Square className="h-3 w-3 text-rose-400" />
                <span>Stop</span>
              </button>
              <button
                type="button"
                disabled={bridgeBusy === selectedBridge}
                onClick={() => void handleServiceClick(selectedBridge, 'restart')}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0D131D] text-slate-200 hover:bg-[#192232] disabled:opacity-40 transition-colors whitespace-nowrap"
              >
                <RotateCw className={`h-3 w-3 text-cyan-400 ${bridgeBusy === selectedBridge ? 'animate-spin' : ''}`} />
                <span>Restart</span>
              </button>
            </div>
          </div>
        </div>

        {/* Bridge-Specific Parameters */}
        <div className="p-6 space-y-5">
          {selectedBridge === 'ysf2dmr' && (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-300">BrandMeister Master Server</span>
                  <select
                    value={bmMatchedServer ? bmMatchedServer.address : 'custom'}
                    onChange={(e) => {
                      const found = BM_SERVERS.find((s) => s.address === e.target.value);
                      if (found) {
                        updateBridge('ysf2dmr', {
                          dmrNetworkAddress: found.address,
                          dmrNetworkPort: found.port,
                        });
                      }
                    }}
                    className="w-full h-10 px-3 text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                  >
                    {BM_SERVERS.map((s) => (
                      <option key={s.address} value={s.address}>
                        {s.label}
                      </option>
                    ))}
                    {!bmMatchedServer && <option value="custom">Custom DMR Server</option>}
                  </select>
                </label>

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-300">DMR Network Host / IP</span>
                  <input
                    type="text"
                    value={form.ysf2dmr.dmrNetworkAddress}
                    onChange={(e) => updateBridge('ysf2dmr', { dmrNetworkAddress: e.target.value })}
                    required
                    className="w-full h-10 px-3 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-300">Startup DMR Talkgroup</span>
                  <input
                    type="number"
                    value={form.ysf2dmr.startupDstId}
                    onChange={(e) =>
                      updateBridge('ysf2dmr', { startupDstId: Number.parseInt(e.target.value, 10) || 91 })
                    }
                    min={1}
                    max={16777215}
                    className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                </label>

                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-slate-300">Startup Call Type</span>
                  <div className="grid grid-cols-2 gap-1 p-1 h-10 bg-[#0B1018] border border-[#243247] rounded-md">
                    <button
                      type="button"
                      onClick={() => updateBridge('ysf2dmr', { startupPC: false })}
                      className={`text-xs font-medium rounded transition-colors ${
                        !form.ysf2dmr.startupPC ? 'bg-[#1D283A] text-cyan-300' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Group
                    </button>
                    <button
                      type="button"
                      onClick={() => updateBridge('ysf2dmr', { startupPC: true })}
                      className={`text-xs font-medium rounded transition-colors ${
                        form.ysf2dmr.startupPC ? 'bg-[#1D283A] text-cyan-300' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Private
                    </button>
                  </div>
                </div>

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-300">Remote Port</span>
                  <input
                    type="number"
                    value={form.ysf2dmr.dmrNetworkPort}
                    onChange={(e) =>
                      updateBridge('ysf2dmr', { dmrNetworkPort: Number.parseInt(e.target.value, 10) || 62031 })
                    }
                    min={1}
                    max={65535}
                    className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                </label>

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-300">Local UDP Port</span>
                  <input
                    type="number"
                    value={form.ysf2dmr.dmrNetworkLocal}
                    onChange={(e) =>
                      updateBridge('ysf2dmr', { dmrNetworkLocal: Number.parseInt(e.target.value, 10) || 62036 })
                    }
                    min={1}
                    max={65535}
                    className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                </label>
              </div>

              {/* BrandMeister Password for YSF2DMR */}
              <div className="max-w-xl space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <label htmlFor="ysf2dmr-password" className="font-medium text-slate-300">
                    BrandMeister Hotspot Password (YSF2DMR)
                  </label>
                  {form.ysf2dmr.hasPassword && !clearPassword ? (
                    <div className="flex items-center gap-2.5">
                      <span className="text-emerald-400">Saved in CrossMode.ini</span>
                      <button
                        type="button"
                        onClick={() => {
                          setClearPassword(true);
                          setYsf2dmrPassword('');
                        }}
                        className="text-slate-400 hover:text-rose-300 underline underline-offset-2"
                      >
                        Clear
                      </button>
                    </div>
                  ) : clearPassword ? (
                    <div className="flex items-center gap-2.5">
                      <span className="text-amber-400">Will clear on save</span>
                      <button
                        type="button"
                        onClick={() => setClearPassword(false)}
                        className="text-slate-400 hover:text-slate-200 underline underline-offset-2"
                      >
                        Undo
                      </button>
                    </div>
                  ) : (
                    <span className="text-slate-500">Not set</span>
                  )}
                </div>
                <div className="relative">
                  <input
                    id="ysf2dmr-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={ysf2dmrPassword}
                    onChange={(e) => {
                      setYsf2dmrPassword(e.target.value);
                      if (e.target.value.length > 0 && clearPassword) setClearPassword(false);
                    }}
                    placeholder={
                      form.ysf2dmr.hasPassword && !clearPassword
                        ? 'Leave blank to keep saved password'
                        : 'Enter BrandMeister Hotspot Security password'
                    }
                    className="w-full h-10 pl-3 pr-10 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 placeholder:font-sans focus:outline-none focus:border-cyan-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-200 rounded"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-8 gap-y-3 pt-1">
                {(
                  [
                    ['enableWiresX', 'Wires-X Passthrough'],
                    ['dropDynamicGroups', 'Drop Dynamic Groups on TG Change'],
                  ] as const
                ).map(([key, label]) => {
                  const enabled = form.ysf2dmr[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      role="switch"
                      aria-checked={enabled}
                      onClick={() => updateBridge('ysf2dmr', { [key]: !enabled })}
                      className="inline-flex items-center gap-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
                    >
                      <span className="text-slate-300 font-medium">{label}</span>
                      <span
                        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                          enabled ? 'bg-cyan-500' : 'bg-[#243247]'
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                            enabled ? 'translate-x-4.5' : 'translate-x-1'
                          }`}
                        />
                      </span>
                      <span className={`w-7 text-left font-mono ${enabled ? 'text-emerald-400' : 'text-slate-500'}`}>
                        {enabled ? 'On' : 'Off'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {selectedBridge === 'dmr2ysf' && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Default YSF Reflector</span>
                <select
                  value={ysfMatchedReflector ? ysfMatchedReflector.address : 'custom'}
                  onChange={(e) => {
                    const found = YSF_REFLECTORS.find((r) => r.address === e.target.value);
                    if (found) {
                      updateBridge('dmr2ysf', {
                        ysfStartupHost: found.name,
                        ysfNetworkAddress: found.address,
                        ysfNetworkPort: found.port,
                      });
                    }
                  }}
                  className="w-full h-10 px-3 text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                >
                  {YSF_REFLECTORS.map((r) => (
                    <option key={r.address} value={r.address}>
                      {r.name} ({r.address})
                    </option>
                  ))}
                  {!ysfMatchedReflector && <option value="custom">Custom YSF Reflector</option>}
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Reflector Host / IP</span>
                <input
                  type="text"
                  value={form.dmr2ysf.ysfNetworkAddress}
                  onChange={(e) => updateBridge('dmr2ysf', { ysfNetworkAddress: e.target.value })}
                  required
                  className="w-full h-10 px-3 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Trigger DMR Talkgroup</span>
                <input
                  type="number"
                  value={form.dmr2ysf.defaultTG}
                  onChange={(e) => updateBridge('dmr2ysf', { defaultTG: Number.parseInt(e.target.value, 10) || 70001 })}
                  min={1}
                  max={16777215}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Startup Room Name</span>
                <input
                  type="text"
                  value={form.dmr2ysf.ysfStartupHost}
                  onChange={(e) => updateBridge('dmr2ysf', { ysfStartupHost: e.target.value })}
                  maxLength={64}
                  className="w-full h-10 px-3 text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Reflector Port</span>
                <input
                  type="number"
                  value={form.dmr2ysf.ysfNetworkPort}
                  onChange={(e) =>
                    updateBridge('dmr2ysf', { ysfNetworkPort: Number.parseInt(e.target.value, 10) || 42000 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Local UDP Port</span>
                <input
                  type="number"
                  value={form.dmr2ysf.ysfLocalPort}
                  onChange={(e) =>
                    updateBridge('dmr2ysf', { ysfLocalPort: Number.parseInt(e.target.value, 10) || 42013 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>
            </div>
          )}

          {selectedBridge === 'ysf2p25' && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Startup P25 Talkgroup</span>
                <input
                  type="number"
                  value={form.ysf2p25.startupDstId}
                  onChange={(e) =>
                    updateBridge('ysf2p25', { startupDstId: Number.parseInt(e.target.value, 10) || 10200 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">P25 Gateway Address</span>
                <input
                  type="text"
                  value={form.ysf2p25.p25NetworkAddress}
                  onChange={(e) => updateBridge('ysf2p25', { p25NetworkAddress: e.target.value })}
                  required
                  className="w-full h-10 px-3 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Remote Port</span>
                <input
                  type="number"
                  value={form.ysf2p25.p25NetworkPort}
                  onChange={(e) =>
                    updateBridge('ysf2p25', { p25NetworkPort: Number.parseInt(e.target.value, 10) || 42020 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Local UDP Port</span>
                <input
                  type="number"
                  value={form.ysf2p25.p25LocalPort}
                  onChange={(e) =>
                    updateBridge('ysf2p25', { p25LocalPort: Number.parseInt(e.target.value, 10) || 42014 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>
            </div>
          )}

          {selectedBridge === 'ysf2nxdn' && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Startup NXDN Talkgroup</span>
                <input
                  type="number"
                  value={form.ysf2nxdn.startupDstId}
                  onChange={(e) =>
                    updateBridge('ysf2nxdn', { startupDstId: Number.parseInt(e.target.value, 10) || 65000 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">NXDN Gateway Address</span>
                <input
                  type="text"
                  value={form.ysf2nxdn.nxdnNetworkAddress}
                  onChange={(e) => updateBridge('ysf2nxdn', { nxdnNetworkAddress: e.target.value })}
                  required
                  className="w-full h-10 px-3 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Remote Port</span>
                <input
                  type="number"
                  value={form.ysf2nxdn.nxdnNetworkPort}
                  onChange={(e) =>
                    updateBridge('ysf2nxdn', { nxdnNetworkPort: Number.parseInt(e.target.value, 10) || 14021 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Local UDP Port</span>
                <input
                  type="number"
                  value={form.ysf2nxdn.nxdnLocalPort}
                  onChange={(e) =>
                    updateBridge('ysf2nxdn', { nxdnLocalPort: Number.parseInt(e.target.value, 10) || 42015 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>
            </div>
          )}

          {selectedBridge === 'dmr2nxdn' && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-5">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Trigger DMR TG</span>
                <input
                  type="number"
                  value={form.dmr2nxdn.defaultTG}
                  onChange={(e) =>
                    updateBridge('dmr2nxdn', { defaultTG: Number.parseInt(e.target.value, 10) || 65000 })
                  }
                  min={1}
                  max={16777215}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Target NXDN TG</span>
                <input
                  type="number"
                  value={form.dmr2nxdn.startupDstId}
                  onChange={(e) =>
                    updateBridge('dmr2nxdn', { startupDstId: Number.parseInt(e.target.value, 10) || 65000 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">NXDN Gateway Address</span>
                <input
                  type="text"
                  value={form.dmr2nxdn.nxdnNetworkAddress}
                  onChange={(e) => updateBridge('dmr2nxdn', { nxdnNetworkAddress: e.target.value })}
                  required
                  className="w-full h-10 px-3 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Remote Port</span>
                <input
                  type="number"
                  value={form.dmr2nxdn.nxdnNetworkPort}
                  onChange={(e) =>
                    updateBridge('dmr2nxdn', { nxdnNetworkPort: Number.parseInt(e.target.value, 10) || 14021 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Local UDP Port</span>
                <input
                  type="number"
                  value={form.dmr2nxdn.nxdnLocalPort}
                  onChange={(e) =>
                    updateBridge('dmr2nxdn', { nxdnLocalPort: Number.parseInt(e.target.value, 10) || 14022 })
                  }
                  min={1}
                  max={65535}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 bg-[#0D131D] flex flex-wrap items-center justify-between gap-3 rounded-b-lg">
          <p className="text-xs text-slate-400">
            Save &amp; Sync starts enabled bridge daemons and stops disabled ones via <span className="font-mono text-slate-300">systemd</span>.
          </p>
          <div className="flex items-center gap-2.5">
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#161E2C] text-slate-100 hover:bg-[#1E293B] disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              <Save className="h-3.5 w-3.5 text-cyan-400" />
              <span>{saving ? 'Saving...' : 'Save CrossMode.ini'}</span>
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave(true)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              <RotateCw className={`h-3.5 w-3.5 ${saving ? 'animate-spin' : ''}`} />
              <span>Save &amp; Sync Bridges</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
