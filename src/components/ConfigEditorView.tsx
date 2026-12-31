import { useCallback, useEffect, useState } from 'react';
import { Code2, Cpu, Database, Eye, EyeOff, Monitor, RefreshCw, RotateCw, Save, Usb } from 'lucide-react';
import type {
  DmrNetworkConfig,
  HostFilesStatus,
  HostFilesUpdateResponse,
  I2cBusDevice,
  MmdvmConfig,
  MmdvmConfigSavePayload,
  ModeToggles,
  ModemConfig,
  ModemProbeReport,
  OledConfig,
  UsbSerialDevice,
} from '../types';
import { apiFetch } from '../lib/authFetch';

interface ConfigEditorViewProps {
  config: MmdvmConfig | null;
  loading: boolean;
  onSaveConfig: (payload: MmdvmConfigSavePayload, restartAfter: boolean) => Promise<void>;
}

interface ModeDefinition {
  key: 'dmr' | 'ysf' | 'dstar' | 'nxdn' | 'p25';
  netKey: 'dmrNetwork' | 'ysfNetwork' | 'dstarNetwork' | 'nxdnNetwork' | 'p25Network';
  title: string;
  section: string;
  subtitle: string;
}

const MODE_DEFINITIONS: ModeDefinition[] = [
  {
    key: 'dmr',
    netKey: 'dmrNetwork',
    title: 'DMR',
    section: '[DMR]',
    subtitle: 'Digital Mobile Radio Tier II (Slots 1 & 2, BrandMeister / TGIF)',
  },
  {
    key: 'ysf',
    netKey: 'ysfNetwork',
    title: 'System Fusion (YSF)',
    section: '[System Fusion]',
    subtitle: 'Yaesu C4FM digital voice & YSFGateway reflector routing',
  },
  {
    key: 'dstar',
    netKey: 'dstarNetwork',
    title: 'D-Star',
    section: '[D-Star]',
    subtitle: 'Icom / Kenwood GMSK digital voice via ircDDBGateway',
  },
  {
    key: 'nxdn',
    netKey: 'nxdnNetwork',
    title: 'NXDN',
    section: '[NXDN]',
    subtitle: 'Kenwood / Icom narrowband 4FSK digital voice',
  },
  {
    key: 'p25',
    netKey: 'p25Network',
    title: 'P25',
    section: '[P25]',
    subtitle: 'APCO Project 25 Phase 1 C4FM digital voice',
  },
];

interface ModemPreset {
  id: string;
  label: string;
  description: string;
  duplex: boolean;
  slot1: boolean;
  slot2: boolean;
  matchPorts?: string[];
  settings: ModemConfig;
}

const MODEM_PRESETS: ModemPreset[] = [
  {
    id: 'zumspot-usb',
    label: 'ZUM Radio ZUMspot-USB (Simplex USB)',
    description:
      'ADF7021 USB hotspot on /dev/ttyACM0 · 115200 baud · Simplex (Duplex=0, DMR Slot 2)',
    duplex: false,
    slot1: false,
    slot2: true,
    settings: {
      protocol: 'uart',
      uartPort: '/dev/ttyACM0',
      uartSpeed: 115200,
      rxInvert: false,
      txInvert: false,
      pttInvert: false,
      txDelay: 100,
      rxOffset: 0,
      txOffset: 0,
      dmrDelay: 0,
      rxLevel: 50,
      txLevel: 50,
      rfLevel: 100,
    },
  },
  {
    id: 'generic-gpio-simplex',
    label: 'Generic MMDVM_HS Hat — Raspberry Pi GPIO (Simplex)',
    description:
      'Single ADF7021 GPIO hat (Generic MMDVM_HS / JumboSPOT / ZUMspot Hat) on Raspberry Pi 4/5 GPIO 14/15 (/dev/ttyAMA0) · 115200 baud · sets Simplex (Duplex=0) & DMR Slot 2',
    duplex: false,
    slot1: false,
    slot2: true,
    matchPorts: ['/dev/ttyAMA0', '/dev/serial0'],
    settings: {
      protocol: 'uart',
      uartPort: '/dev/ttyAMA0',
      uartSpeed: 115200,
      rxInvert: false,
      txInvert: false,
      pttInvert: false,
      txDelay: 100,
      rxOffset: 0,
      txOffset: 0,
      dmrDelay: 0,
      rxLevel: 50,
      txLevel: 50,
      rfLevel: 100,
    },
  },
  {
    id: 'generic-gpio-duplex',
    label: 'Generic MMDVM_HS Dual Hat — Raspberry Pi GPIO (Duplex)',
    description:
      'Dual ADF7021 GPIO hat (Generic MMDVM_HS_Dual_Hat) on Raspberry Pi 4/5 GPIO 14/15 (/dev/ttyAMA0) · 115200 baud · sets Full Duplex (Duplex=1) & DMR Slots 1+2 (configure split RX/TX frequencies)',
    duplex: true,
    slot1: true,
    slot2: true,
    matchPorts: ['/dev/ttyAMA0', '/dev/serial0'],
    settings: {
      protocol: 'uart',
      uartPort: '/dev/ttyAMA0',
      uartSpeed: 115200,
      rxInvert: false,
      txInvert: false,
      pttInvert: false,
      txDelay: 100,
      rxOffset: 0,
      txOffset: 0,
      dmrDelay: 0,
      rxLevel: 50,
      txLevel: 50,
      rfLevel: 100,
    },
  },
  {
    id: 'stm32-dvm-usb',
    label: 'STM32-DVM / Repeater Board (Duplex USB)',
    description:
      'Full-duplex repeater controller on /dev/ttyUSB0 · 115200 baud · TX inverted · sets Full Duplex (Duplex=1) & DMR Slots 1+2',
    duplex: true,
    slot1: true,
    slot2: true,
    settings: {
      protocol: 'uart',
      uartPort: '/dev/ttyUSB0',
      uartSpeed: 115200,
      rxInvert: false,
      txInvert: true,
      pttInvert: false,
      txDelay: 100,
      rxOffset: 0,
      txOffset: 0,
      dmrDelay: 0,
      rxLevel: 50,
      txLevel: 50,
      rfLevel: 100,
    },
  },
];

const BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800];
const COMMON_PORTS = ['/dev/ttyACM0', '/dev/ttyACM1', '/dev/ttyAMA0', '/dev/serial0', '/dev/ttyUSB0', '/dev/ttyS0'];
const LAST_HEARD_PRESETS = [5, 10, 20, 50, 100] as const;

const OLED_TYPES: Array<{ value: number; label: string }> = [
  { value: 3, label: 'Type 3 — 0.96" OLED (SSD1306 128×64 I2C · Most Common)' },
  { value: 6, label: 'Type 6 — 1.3" OLED (SH1106 128×64 I2C)' },
  { value: 2, label: 'Type 2 — 0.91" OLED (SSD1306 128×32 I2C)' },
  { value: 0, label: 'Type 0 — Adafruit 128×32 SPI' },
  { value: 1, label: 'Type 1 — Adafruit 128×64 SPI' },
  { value: 4, label: 'Type 4 — Seeed 96×96 I2C' },
  { value: 5, label: 'Type 5 — SH1106 128×64 SPI' },
];

function detectModemPreset(modem: ModemConfig, duplex: boolean): string {
  for (const preset of MODEM_PRESETS) {
    const s = preset.settings;
    const portMatches = preset.matchPorts
      ? preset.matchPorts.includes(modem.uartPort)
      : modem.uartPort === s.uartPort;
    if (
      duplex === preset.duplex &&
      modem.protocol === s.protocol &&
      portMatches &&
      modem.uartSpeed === s.uartSpeed &&
      modem.rxInvert === s.rxInvert &&
      modem.txInvert === s.txInvert &&
      modem.pttInvert === s.pttInvert
    ) {
      return preset.id;
    }
  }
  return 'custom';
}

interface BrandMeisterServer {
  id: string;
  label: string;
  region: string;
  address: string;
  port: number;
  type: 'Direct' | 'Gateway';
}

const BRANDMEISTER_SERVERS: BrandMeisterServer[] = [
  {
    id: 'bm-3102',
    label: 'BM_3102_United_States (Central · Dallas)',
    region: 'North America',
    address: '3102.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-3103',
    label: 'BM_3103_United_States (West · Silicon Valley)',
    region: 'North America',
    address: '3103.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-3104',
    label: 'BM_3104_United_States (East · Ashburn)',
    region: 'North America',
    address: '3104.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-3021',
    label: 'BM_3021_Canada',
    region: 'North America',
    address: '3021.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-2341',
    label: 'BM_2341_United_Kingdom',
    region: 'Europe',
    address: '2341.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-2621',
    label: 'BM_2621_Germany',
    region: 'Europe',
    address: '2621.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-2041',
    label: 'BM_2041_Netherlands',
    region: 'Europe',
    address: '2041.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-2081',
    label: 'BM_2081_France',
    region: 'Europe',
    address: '2081.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-2141',
    label: 'BM_2141_Spain',
    region: 'Europe',
    address: '2141.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-2222',
    label: 'BM_2222_Italy',
    region: 'Europe',
    address: '2222.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-5051',
    label: 'BM_5051_Australia',
    region: 'Asia-Pacific',
    address: '5051.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-4401',
    label: 'BM_4401_Japan',
    region: 'Asia-Pacific',
    address: '4401.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'bm-7241',
    label: 'BM_7241_Brazil',
    region: 'South America',
    address: '7241.master.brandmeister.network',
    port: 62031,
    type: 'Direct',
  },
  {
    id: 'local-gateway',
    label: 'Local DMRGateway (127.0.0.1)',
    region: 'Local',
    address: '127.0.0.1',
    port: 62031,
    type: 'Gateway',
  },
];

function detectBrandMeisterServer(dmrNet: DmrNetworkConfig): string {
  const normalizedAddr = dmrNet.remoteAddress.trim().toLowerCase();
  const match = BRANDMEISTER_SERVERS.find(
    (srv) => srv.address.toLowerCase() === normalizedAddr && srv.port === dmrNet.remotePort,
  );
  return match ? match.id : 'custom';
}

function formatMhz(hz: number): string {
  if (!Number.isFinite(hz) || hz <= 0) return '—';
  return `${(hz / 1_000_000).toFixed(6)} MHz`;
}

export function ConfigEditorView({ config, loading, onSaveConfig }: ConfigEditorViewProps) {
  const [form, setForm] = useState<Omit<MmdvmConfig, 'iniPath' | 'rawIni'> | null>(null);
  const [bmPassword, setBmPassword] = useState('');
  const [clearBmPassword, setClearBmPassword] = useState(false);
  const [showBmPassword, setShowBmPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [usbDevices, setUsbDevices] = useState<UsbSerialDevice[]>([]);
  const [i2cDevices, setI2cDevices] = useState<I2cBusDevice[]>([]);
  const [usbBusMounted, setUsbBusMounted] = useState(false);
  const [scanningUsb, setScanningUsb] = useState(false);
  const [usbScanError, setUsbScanError] = useState<string | null>(null);
  const [probingModem, setProbingModem] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeReport, setProbeReport] = useState<ModemProbeReport | null>(null);
  const [hostFiles, setHostFiles] = useState<HostFilesStatus | null>(null);
  const [loadingHostFiles, setLoadingHostFiles] = useState(false);
  const [updatingHostTarget, setUpdatingHostTarget] = useState<string | null>(null);
  const [hostUpdateMessage, setHostUpdateMessage] = useState<string | null>(null);
  const [hostUpdateError, setHostUpdateError] = useState<string | null>(null);

  const fetchHostFiles = useCallback(async () => {
    setLoadingHostFiles(true);
    try {
      const res = await apiFetch('/api/hostfiles');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: HostFilesStatus = await res.json();
      setHostFiles(data);
    } catch {
      // Non-fatal: keep last status visible if available.
    } finally {
      setLoadingHostFiles(false);
    }
  }, []);

  const handleUpdateHostFiles = useCallback(async (targets?: Array<'ysf' | 'p25' | 'nxdn'>) => {
    const label = targets && targets.length === 1 ? targets[0] : 'all';
    setUpdatingHostTarget(label);
    setHostUpdateError(null);
    setHostUpdateMessage(null);
    try {
      const res = await apiFetch('/api/hostfiles/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(targets ? { targets } : {}),
      });
      const data: HostFilesUpdateResponse & { detail?: string } = await res.json().catch(() => ({
        ok: false,
        results: [],
        status: { configDir: '', files: [], mockMode: false },
      }));
      if (!res.ok) {
        throw new Error(data.detail || `HTTP ${res.status}`);
      }
      if (data.status && Array.isArray(data.status.files)) {
        setHostFiles(data.status);
      } else {
        await fetchHostFiles();
      }
      const okParts = (data.results || [])
        .filter((r) => r.ok)
        .map((r) => `${r.mode.toUpperCase()} (${r.entries.toLocaleString()})`);
      const errParts = (data.results || [])
        .filter((r) => !r.ok)
        .map((r) => `${r.mode.toUpperCase()}: ${r.error || 'download failed'}`);
      if (data.ok) {
        setHostUpdateMessage(
          okParts.length > 0
            ? `Updated ${okParts.join(' · ')}${data.simulated ? ' (Simulated)' : ''}.`
            : 'Reflector host files updated.',
        );
      } else {
        setHostUpdateError(
          errParts.length > 0
            ? `Host file update incomplete — ${errParts.join('; ')}`
            : 'One or more host files failed to update.',
        );
      }
    } catch (err) {
      setHostUpdateError(err instanceof Error ? err.message : 'Unable to update host files.');
    } finally {
      setUpdatingHostTarget(null);
    }
  }, [fetchHostFiles]);

  const scanUsbDevices = useCallback(async () => {
    setScanningUsb(true);
    setUsbScanError(null);
    try {
      const res = await apiFetch('/api/modem/devices');
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      setUsbDevices(Array.isArray(data.devices) ? data.devices : []);
      setI2cDevices(Array.isArray(data.i2cDevices) ? data.i2cDevices : []);
      setUsbBusMounted(Boolean(data.usbBusMounted));
    } catch {
      setUsbScanError('Unable to scan USB / GPIO serial ports.');
    } finally {
      setScanningUsb(false);
    }
  }, []);

  const probeModemFirmware = useCallback(async (preferredPort?: string, preferredBaud?: number) => {
    setProbingModem(true);
    setProbeError(null);
    try {
      const res = await apiFetch('/api/modem/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preferredPort: preferredPort || undefined,
          preferredBaud: preferredBaud || undefined,
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.detail || `HTTP ${res.status}`);
      }
      const report: ModemProbeReport = await res.json();
      setProbeReport(report);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : 'Unable to probe modem firmware.');
    } finally {
      setProbingModem(false);
    }
  }, []);

  useEffect(() => {
    void scanUsbDevices();
    void fetchHostFiles();
  }, [scanUsbDevices, fetchHostFiles]);

  useEffect(() => {
    if (config) {
      const { iniPath: _p, rawIni: _r, ...editable } = config;
      setForm(editable);
      setBmPassword('');
      setClearBmPassword(false);
    }
  }, [config]);

  if (loading || !form || !config) {
    return (
      <div className="border border-[#1F2A3C] bg-[#111722] rounded-lg p-6 space-y-4">
        <div className="h-5 w-48 rounded bg-[#1B2536]" />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="h-10 rounded bg-[#1B2536]" />
          <div className="h-10 rounded bg-[#1B2536]" />
          <div className="h-10 rounded bg-[#1B2536]" />
          <div className="h-10 rounded bg-[#1B2536]" />
        </div>
      </div>
    );
  }

  const updateField = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => {
    setValidationError(null);
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const toggleMode = (key: keyof ModeToggles) => {
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        modes: {
          ...prev.modes,
          [key]: !prev.modes[key],
        },
      };
    });
  };

  const updateModem = <K extends keyof ModemConfig>(key: K, value: ModemConfig[K]) => {
    setValidationError(null);
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        modem: {
          ...prev.modem,
          [key]: value,
        },
      };
    });
  };

  const updateOled = <K extends keyof OledConfig>(key: K, value: OledConfig[K]) => {
    setValidationError(null);
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        oled: {
          ...prev.oled,
          [key]: value,
        },
      };
    });
  };

  const updateDmrNetwork = <K extends keyof DmrNetworkConfig>(key: K, value: DmrNetworkConfig[K]) => {
    setValidationError(null);
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        dmrNetwork: {
          ...prev.dmrNetwork,
          [key]: value,
        },
      };
    });
  };

  const applyBrandMeisterServer = (serverId: string) => {
    const srv = BRANDMEISTER_SERVERS.find((s) => s.id === serverId);
    if (!srv) return;
    setValidationError(null);
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        dmrNetwork: {
          ...prev.dmrNetwork,
          type: srv.type,
          remoteAddress: srv.address,
          remotePort: srv.port,
        },
      };
    });
  };

  const applyModemPreset = (presetId: string) => {
    const preset = MODEM_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setValidationError(null);
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        duplex: preset.duplex,
        modem: { ...preset.settings },
        dmrNetwork: {
          ...prev.dmrNetwork,
          slot1: preset.slot1,
          slot2: preset.slot2,
        },
      };
    });
  };

  const activePresetId = detectModemPreset(form.modem, form.duplex);
  const activePresetMeta = MODEM_PRESETS.find((p) => p.id === activePresetId);
  const activeBmServerId = detectBrandMeisterServer(form.dmrNetwork);

  const handleSubmit = async (restartAfter: boolean) => {
    setValidationError(null);
    const cleanedCallsign = form.callsign.trim().toUpperCase();
    if (!/^[A-Z0-9/-]{3,12}$/.test(cleanedCallsign)) {
      setValidationError('Callsign must be 3 to 12 characters (letters, numbers, / or -).');
      return;
    }
    const cleanedYsfSuffix = (form.ysfSuffix ?? '').trim().toUpperCase();
    if (cleanedYsfSuffix && !/^[A-Z0-9]{1,4}$/.test(cleanedYsfSuffix)) {
      setValidationError('YSF Suffix must be blank or 1 to 4 letters/numbers (e.g. RPT, ND, HS).');
      return;
    }
    if (!Number.isInteger(form.dmrId) || form.dmrId < 1 || form.dmrId > 16777215) {
      setValidationError('DMR ID must be an integer between 1 and 16777215.');
      return;
    }
    const cleanedDmrIdSuffix = (form.dmrIdSuffix ?? '').trim();
    if (cleanedDmrIdSuffix && !/^[0-9]{2}$/.test(cleanedDmrIdSuffix)) {
      setValidationError('DMR ID Suffix (ESSID) must be None or two digits (00–99).');
      return;
    }
    if (form.rxFrequency < 50_000_000 || form.rxFrequency > 1_300_000_000) {
      setValidationError('RX Frequency must be in Hz between 50,000,000 and 1,300,000,000.');
      return;
    }
    if (form.txFrequency < 50_000_000 || form.txFrequency > 1_300_000_000) {
      setValidationError('TX Frequency must be in Hz between 50,000,000 and 1,300,000,000.');
      return;
    }
    if (form.latitude < -90 || form.latitude > 90 || form.longitude < -180 || form.longitude > 180) {
      setValidationError('Latitude must be within [-90, 90] and Longitude within [-180, 180].');
      return;
    }
    const cleanedPort = form.modem.uartPort.trim();
    if (!/^\/dev\/[a-zA-Z0-9._:/+-]{1,180}$/.test(cleanedPort) || cleanedPort.includes('..')) {
      setValidationError('Modem UART Port must be a valid Linux device path under /dev/ (e.g. /dev/ttyACM0).');
      return;
    }
    const cleanedMaster = form.dmrNetwork.remoteAddress.trim();
    if (!/^[a-zA-Z0-9.-]{1,128}$/.test(cleanedMaster)) {
      setValidationError('BrandMeister Master address must be a valid hostname or IPv4 address.');
      return;
    }
    const lastHeardLimit = Number(form.lastHeardLimit ?? 20);
    if (!Number.isInteger(lastHeardLimit) || lastHeardLimit < 1 || lastHeardLimit > 150) {
      setValidationError('Last Heard Activity rows must be a whole number between 1 and 150.');
      return;
    }

    setSaving(true);
    try {
      const { hasPassword: _hp, ...dmrNetFields } = form.dmrNetwork;
      await onSaveConfig(
        {
          ...form,
          callsign: cleanedCallsign,
          ysfSuffix: cleanedYsfSuffix,
          dmrIdSuffix: cleanedDmrIdSuffix,
          modem: { ...form.modem, uartPort: cleanedPort },
          dmrNetwork: {
            ...dmrNetFields,
            remoteAddress: cleanedMaster,
            ...(bmPassword.length > 0 ? { password: bmPassword } : {}),
            ...(clearBmPassword ? { clearPassword: true } : {}),
          },
        },
        restartAfter,
      );
      setBmPassword('');
      setClearBmPassword(false);
      setShowBmPassword(false);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : 'Failed to save MMDVM.ini');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    const { iniPath: _p, rawIni: _r, ...editable } = config;
    setForm(editable);
    setBmPassword('');
    setClearBmPassword(false);
    setShowBmPassword(false);
    setValidationError(null);
  };

  return (
    <div className="space-y-6">
      {/* Header bar for MMDVM.ini target file */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-100">MMDVM.ini Editor</h2>
          <p className="mt-0.5 text-xs text-slate-400 font-mono truncate">
            Target file: {config.iniPath}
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

      {validationError && (
        <div
          role="alert"
          className="px-4 py-3 text-sm text-rose-300 bg-rose-950/30 border border-rose-500/30 rounded-lg"
        >
          {validationError}
        </div>
      )}

      {showRaw && (
        <section className="border border-[#1F2A3C] bg-[#0D131D] rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-[#1F2A3C] flex items-center justify-between text-xs">
            <span className="font-mono text-slate-300">{config.iniPath}</span>
            <span className="text-slate-500">Comments and unrelated sections preserved on save</span>
          </div>
          <pre className="p-5 font-mono text-xs text-slate-300 overflow-x-auto max-h-80 leading-relaxed">
            {config.rawIni}
          </pre>
        </section>
      )}

      {/* Single flat container divided by crisp hairlines */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit(false);
        }}
        className="border border-[#1F2A3C] bg-[#111722] rounded-lg divide-y divide-[#1F2A3C]"
      >
        {/* Section 1: General & Station Identity */}
        <div className="p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-1">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Station Identity</h3>
              <p className="mt-0.5 text-xs text-slate-400">
                Writes to the <span className="font-mono text-slate-300">[General]</span> section of MMDVM.ini and{' '}
                <span className="font-mono text-slate-300">Suffix=</span> in YSFGateway.ini.
              </p>
            </div>
            {form.dmrId > 0 && (
              <span className="font-mono text-[11px] text-slate-400 tabular-nums whitespace-nowrap">
                Active Id:{' '}
                <span className="text-cyan-300">
                  {form.dmrIdSuffix ? `${form.dmrId}${form.dmrIdSuffix}` : form.dmrId}
                </span>
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-6 gap-5">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Callsign</span>
              <input
                type="text"
                value={form.callsign}
                onChange={(e) => updateField('callsign', e.target.value.toUpperCase())}
                maxLength={12}
                required
                className="w-full h-10 px-3 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">YSF Suffix</span>
              <input
                type="text"
                value={form.ysfSuffix ?? ''}
                onChange={(e) => updateField('ysfSuffix', e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                maxLength={4}
                placeholder="RPT"
                className="w-full h-10 px-3 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">DMR ID</span>
              <input
                type="number"
                value={form.dmrId}
                onChange={(e) => updateField('dmrId', Number.parseInt(e.target.value, 10) || 0)}
                min={1}
                max={16777215}
                required
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">DMR ID Suffix</span>
              <select
                value={form.dmrIdSuffix ?? ''}
                onChange={(e) => updateField('dmrIdSuffix', e.target.value)}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              >
                <option value="">None</option>
                {Array.from({ length: 100 }, (_, i) => {
                  const code = String(i).padStart(2, '0');
                  return (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">TX Timeout (s)</span>
              <input
                type="number"
                value={form.timeout}
                onChange={(e) => updateField('timeout', Number.parseInt(e.target.value, 10) || 0)}
                min={0}
                max={3600}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-slate-300">Radio Mode</span>
              <div className="grid grid-cols-2 gap-1 p-1 h-10 bg-[#0B1018] border border-[#243247] rounded-md">
                <button
                  type="button"
                  onClick={() => updateField('duplex', false)}
                  className={`text-xs font-medium rounded transition-colors ${
                    !form.duplex ? 'bg-[#1D283A] text-cyan-300' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Simplex
                </button>
                <button
                  type="button"
                  onClick={() => updateField('duplex', true)}
                  className={`text-xs font-medium rounded transition-colors ${
                    form.duplex ? 'bg-[#1D283A] text-cyan-300' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Duplex
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Dashboard Display Preferences */}
        <div className="p-6 space-y-4">
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Dashboard Display</h3>
              <p className="mt-0.5 text-xs text-slate-400">
                Choose how many recent transmissions appear in <span className="text-slate-200">Last Heard Activity</span> on the Live Activity page (saved separately from MMDVM.ini).
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <div
                role="group"
                aria-label="Last Heard Activity row count presets"
                className="inline-flex items-center gap-1 p-1 h-10 bg-[#0B1018] border border-[#243247] rounded-md"
              >
                {LAST_HEARD_PRESETS.map((count) => {
                  const active = (form.lastHeardLimit ?? 20) === count;
                  return (
                    <button
                      key={count}
                      type="button"
                      onClick={() => updateField('lastHeardLimit', count)}
                      className={`px-3 h-8 font-mono text-xs font-medium rounded tabular-nums transition-colors ${
                        active
                          ? 'bg-[#1D283A] text-cyan-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {count}
                    </button>
                  );
                })}
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-slate-400">
                <span>Custom</span>
                <input
                  type="number"
                  min={1}
                  max={150}
                  value={form.lastHeardLimit ?? 20}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    updateField('lastHeardLimit', Number.isFinite(parsed) ? parsed : 1);
                  }}
                  aria-label="Custom Last Heard Activity row count"
                  className="w-20 h-10 px-3 font-mono text-sm text-center tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </label>
            </div>
          </div>
        </div>

        {/* Section 2: RF Frequencies & Location */}
        <div className="p-6 space-y-5">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">RF Frequencies & Location</h3>
            <p className="mt-0.5 text-xs text-slate-400">
              Writes to the <span className="font-mono text-slate-300">[Info]</span> section in Hertz and WGS84 decimal degrees.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            <label className="block space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-300">RX Frequency (Hz)</span>
                <span className="font-mono text-cyan-400 tabular-nums">{formatMhz(form.rxFrequency)}</span>
              </div>
              <input
                type="number"
                step={1250}
                value={form.rxFrequency}
                onChange={(e) => updateField('rxFrequency', Number.parseInt(e.target.value, 10) || 0)}
                required
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-300">TX Frequency (Hz)</span>
                <span className="font-mono text-cyan-400 tabular-nums">{formatMhz(form.txFrequency)}</span>
              </div>
              <input
                type="number"
                step={1250}
                value={form.txFrequency}
                onChange={(e) => updateField('txFrequency', Number.parseInt(e.target.value, 10) || 0)}
                required
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">RF Power (W)</span>
              <input
                type="number"
                value={form.power}
                onChange={(e) => updateField('power', Number.parseInt(e.target.value, 10) || 0)}
                min={0}
                max={100}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Latitude</span>
              <input
                type="number"
                step="0.0001"
                value={form.latitude}
                onChange={(e) => updateField('latitude', Number.parseFloat(e.target.value) || 0)}
                min={-90}
                max={90}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Longitude</span>
              <input
                type="number"
                step="0.0001"
                value={form.longitude}
                onChange={(e) => updateField('longitude', Number.parseFloat(e.target.value) || 0)}
                min={-180}
                max={180}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Location</span>
              <input
                type="text"
                value={form.location}
                onChange={(e) => updateField('location', e.target.value)}
                maxLength={64}
                className="w-full h-10 px-3 text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>
          </div>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-300">Station Description</span>
            <input
              type="text"
              value={form.description}
              onChange={(e) => updateField('description', e.target.value)}
              maxLength={80}
              className="w-full h-10 px-3 text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
            />
          </label>
        </div>

        {/* Section 3: MMDVM Modem Hardware */}
        <div className="p-6 space-y-5">
          <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">MMDVM Modem Hardware</h3>
              <p className="mt-0.5 text-xs text-slate-400">
                Writes to <span className="font-mono text-slate-300">[Modem]</span>,{' '}
                <span className="font-mono text-slate-300">[General] Duplex</span>, and DMR TimeSlots. Supports USB and
                Raspberry Pi 4/5 GPIO Simplex &amp; Duplex hats.
              </p>
            </div>

            <div className="w-full md:w-96 space-y-1.5">
              <label htmlFor="modem-preset" className="block text-xs font-medium text-slate-300">
                Hardware Profile
              </label>
              <select
                id="modem-preset"
                value={activePresetId}
                onChange={(e) => {
                  if (e.target.value !== 'custom') {
                    applyModemPreset(e.target.value);
                  }
                }}
                className="w-full h-10 px-3 text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              >
                {MODEM_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
                {activePresetId === 'custom' && <option value="custom">Custom Modem Parameters</option>}
              </select>
            </div>
          </div>

          {activePresetMeta && (
            <p className="text-xs text-slate-400">
              {activePresetMeta.description}
            </p>
          )}

          {form.duplex && form.rxFrequency === form.txFrequency && (
            <div className="px-4 py-2.5 text-xs text-amber-300 bg-amber-950/30 border border-amber-500/30 rounded-md">
              Duplex mode is enabled, but RX and TX frequencies are currently identical (
              <span className="font-mono">{(form.rxFrequency / 1_000_000).toFixed(4)} MHz</span>). Set a split
              frequency pair above (e.g., 5 MHz offset on 70cm) before transmitting on a Duplex GPIO hat.
            </div>
          )}

          {/* Serial Interface Row */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-slate-300">Protocol</span>
              <div className="grid grid-cols-2 gap-1 p-1 h-10 bg-[#0B1018] border border-[#243247] rounded-md">
                <button
                  type="button"
                  onClick={() => updateModem('protocol', 'uart')}
                  className={`text-xs font-mono font-medium rounded transition-colors ${
                    form.modem.protocol === 'uart'
                      ? 'bg-[#1D283A] text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  UART
                </button>
                <button
                  type="button"
                  onClick={() => updateModem('protocol', 'i2c')}
                  className={`text-xs font-mono font-medium rounded transition-colors ${
                    form.modem.protocol === 'i2c'
                      ? 'bg-[#1D283A] text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  I2C
                </button>
              </div>
            </div>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">UART Port</span>
              <input
                type="text"
                list="mmdvm-uart-ports"
                value={form.modem.uartPort}
                onChange={(e) => updateModem('uartPort', e.target.value)}
                placeholder="/dev/ttyACM0"
                required
                className="w-full h-10 px-3 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
              <datalist id="mmdvm-uart-ports">
                {Array.from(
                  new Set([
                    ...usbDevices.map((d) => d.path),
                    ...usbDevices.flatMap((d) => (d.byIdPath ? [d.byIdPath] : [])),
                    ...COMMON_PORTS,
                  ]),
                ).map((port) => (
                  <option key={port} value={port} />
                ))}
              </datalist>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">UART Speed (baud)</span>
              <select
                value={form.modem.uartSpeed}
                onChange={(e) => updateModem('uartSpeed', Number.parseInt(e.target.value, 10) || 115200)}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              >
                {BAUD_RATES.map((rate) => (
                  <option key={rate} value={rate}>
                    {rate}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {/* Attached Host USB / Serial Modem Scanner */}
          <div className="border border-[#1F2A3C] bg-[#0B1018] rounded-md overflow-hidden">
            <div className="px-4 py-2.5 border-b border-[#1F2A3C] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Usb className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                <span className="text-xs font-medium text-slate-200">Detected USB &amp; GPIO Serial Devices</span>
                <span className="text-xs text-slate-500 font-mono">
                  {usbBusMounted ? '/dev/bus/usb + UART scan' : 'host /dev scan'}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void probeModemFirmware(form.modem.uartPort, form.modem.uartSpeed)}
                  disabled={probingModem}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded border border-cyan-500/40 bg-cyan-500/10 text-cyan-300 hover:bg-cyan-500/20 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <Cpu className={`h-3 w-3 text-cyan-400 ${probingModem ? 'animate-pulse' : ''}`} />
                  <span>{probingModem ? 'Probing UART...' : 'Probe Firmware'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void scanUsbDevices()}
                  disabled={scanningUsb}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded border border-[#243247] bg-[#111722] text-slate-200 hover:bg-[#192232] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`h-3 w-3 text-cyan-400 ${scanningUsb ? 'animate-spin' : ''}`} />
                  <span>{scanningUsb ? 'Scanning...' : 'Scan Ports'}</span>
                </button>
              </div>
            </div>

            {usbScanError ? (
              <div className="px-4 py-3 text-xs text-rose-300">{usbScanError}</div>
            ) : usbDevices.length === 0 ? (
              <div className="px-4 py-3 text-xs text-slate-400 leading-relaxed">
                No USB or GPIO serial modems detected under <span className="font-mono text-slate-300">/dev/ttyACM*</span>,{' '}
                <span className="font-mono text-slate-300">/dev/ttyUSB*</span>, or{' '}
                <span className="font-mono text-slate-300">/dev/ttyAMA*</span>. Connect a USB modem or enable the
                Raspberry Pi 4/5 GPIO UART (<span className="font-mono text-slate-300">/dev/ttyAMA0</span> via{' '}
                <span className="font-mono text-slate-300">install.sh</span> + reboot) and ensure{' '}
                <span className="font-mono text-slate-300">mmdvm</span> belongs to the{' '}
                <span className="font-mono text-slate-300">dialout</span> group.
              </div>
            ) : (
              <div className="divide-y divide-[#1F2A3C]">
                {usbDevices.map((device) => {
                  const usingPath = form.modem.uartPort === device.path;
                  const usingById = Boolean(device.byIdPath && form.modem.uartPort === device.byIdPath);
                  return (
                    <div
                      key={device.path}
                      className="px-4 py-2.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                          <span className="text-xs font-medium text-slate-100">{device.label}</span>
                          <span
                            className={`text-xs font-mono ${
                              device.accessible ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {device.accessible ? 'Read/Write OK' : 'Permission Denied'}
                          </span>
                          {device.simulated && (
                            <span className="text-xs text-amber-400">Mock Mode</span>
                          )}
                        </div>
                        <div className="font-mono text-xs text-slate-400 truncate">
                          {device.path}
                          {device.byIdPath ? ` · ${device.byIdPath}` : ''}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => updateModem('uartPort', device.path)}
                          className={`px-2.5 py-1 text-xs font-mono rounded border transition-colors whitespace-nowrap ${
                            usingPath
                              ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300'
                              : 'border-[#243247] bg-[#111722] text-slate-200 hover:bg-[#192232]'
                          }`}
                        >
                          {usingPath ? 'Selected' : `Use ${device.path}`}
                        </button>
                        {device.byIdPath && (
                          <button
                            type="button"
                            onClick={() => updateModem('uartPort', device.byIdPath!)}
                            className={`px-2.5 py-1 text-xs font-mono rounded border transition-colors whitespace-nowrap ${
                              usingById
                                ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300'
                                : 'border-[#243247] bg-[#111722] text-slate-300 hover:text-slate-100 hover:bg-[#192232]'
                            }`}
                          >
                            {usingById ? 'Using by-id' : 'Use by-id'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {(probeError || probeReport) && (
              <div className="border-t border-[#1F2A3C] bg-[#080C12] px-4 py-3 space-y-2.5">
                {probeError ? (
                  <p className="text-xs text-rose-300">{probeError}</p>
                ) : probeReport ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                          <span
                            className={`text-xs font-semibold ${
                              probeReport.ok ? 'text-emerald-400' : 'text-amber-400'
                            }`}
                          >
                            {probeReport.ok
                              ? 'MMDVM Firmware Detected'
                              : 'No MMDVM Firmware Reply (GET_VERSION Timeout)'}
                          </span>
                          {probeReport.diagnostics.piModel && (
                            <span className="text-xs text-slate-400 font-mono">
                              {probeReport.diagnostics.piModel}
                            </span>
                          )}
                        </div>
                        {probeReport.detected && (
                          <div className="text-xs font-mono text-slate-200 break-all">
                            {probeReport.detected.port} @ {probeReport.detected.baudRate} baud · Proto v
                            {probeReport.detected.protocolVersion} · {probeReport.detected.firmware}
                          </div>
                        )}
                      </div>

                      {probeReport.detected &&
                        (form.modem.uartPort !== probeReport.detected.port ||
                          form.modem.uartSpeed !== probeReport.detected.baudRate) && (
                          <button
                            type="button"
                            onClick={() => {
                              if (!probeReport.detected) return;
                              const det = probeReport.detected;
                              setForm((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      modem: {
                                        ...prev.modem,
                                        uartPort: det.port,
                                        uartSpeed: det.baudRate,
                                      },
                                    }
                                  : prev,
                              );
                            }}
                            className="px-2.5 py-1 text-xs font-medium rounded border border-emerald-500/50 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 transition-colors whitespace-nowrap shrink-0"
                          >
                            Apply {probeReport.detected.port} @ {probeReport.detected.baudRate}
                          </button>
                        )}
                    </div>

                    {probeReport.ports.length > 0 && !probeReport.ok && (
                      <div className="space-y-1 text-xs font-mono">
                        {probeReport.ports.map((p) => (
                          <div key={p.port} className="text-slate-400">
                            <span className="text-slate-200">{p.port}</span>:{' '}
                            <span className={p.opened ? 'text-amber-300' : 'text-rose-400'}>
                              {p.opened ? 'opened, no reply' : 'cannot open'}
                            </span>{' '}
                            — {p.error}
                            {p.rawBytesHex ? ` (rx: ${p.rawBytesHex})` : ''}
                          </div>
                        ))}
                      </div>
                    )}

                    {probeReport.diagnostics.gpioPins.lines.length > 0 && (
                      <div className="text-xs font-mono text-slate-400 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="text-slate-300">
                            GPIO 14/15 ({probeReport.diagnostics.gpioPins.tool}):
                          </span>
                          {probeReport.diagnostics.gpioPins.uartMuxOk === true && (
                            <span className="text-emerald-400">UART TXD/RXD Active</span>
                          )}
                          {probeReport.diagnostics.gpioPins.uartMuxOk === false && (
                            <span className="text-rose-400">NOT muxed to UART</span>
                          )}
                        </div>
                        {probeReport.diagnostics.gpioPins.lines.map((line, i) => (
                          <div key={i} className="text-slate-500 pl-2">
                            {line}
                          </div>
                        ))}
                      </div>
                    )}

                    {probeReport.hints.length > 0 && (
                      <div className="space-y-1">
                        {probeReport.hints.map((hint, idx) => (
                          <p key={idx} className="text-xs text-slate-300 leading-relaxed">
                            • {hint}
                          </p>
                        ))}
                      </div>
                    )}
                  </>
                ) : null}
              </div>
            )}
          </div>

          {/* Timing, Frequency Offsets & Audio/RF Levels */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">RX Offset (Hz)</span>
              <input
                type="number"
                value={form.modem.rxOffset}
                onChange={(e) => updateModem('rxOffset', Number.parseInt(e.target.value, 10) || 0)}
                min={-2000}
                max={2000}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">TX Offset (Hz)</span>
              <input
                type="number"
                value={form.modem.txOffset}
                onChange={(e) => updateModem('txOffset', Number.parseInt(e.target.value, 10) || 0)}
                min={-2000}
                max={2000}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">TX Delay (ms)</span>
              <input
                type="number"
                value={form.modem.txDelay}
                onChange={(e) => updateModem('txDelay', Number.parseInt(e.target.value, 10) || 0)}
                min={0}
                max={1000}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">DMR Delay</span>
              <input
                type="number"
                value={form.modem.dmrDelay}
                onChange={(e) => updateModem('dmrDelay', Number.parseInt(e.target.value, 10) || 0)}
                min={0}
                max={200}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">RX Level (%)</span>
              <input
                type="number"
                value={form.modem.rxLevel}
                onChange={(e) => updateModem('rxLevel', Number.parseInt(e.target.value, 10) || 0)}
                min={0}
                max={100}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">TX Level (%)</span>
              <input
                type="number"
                value={form.modem.txLevel}
                onChange={(e) => updateModem('txLevel', Number.parseInt(e.target.value, 10) || 0)}
                min={0}
                max={100}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">RF Level (%)</span>
              <input
                type="number"
                value={form.modem.rfLevel}
                onChange={(e) => updateModem('rfLevel', Number.parseInt(e.target.value, 10) || 0)}
                min={0}
                max={100}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>
          </div>

          {/* Signal Inversion Polarity Toggles */}
          <div className="flex flex-wrap items-center gap-x-8 gap-y-3 pt-1">
            {(
              [
                ['rxInvert', 'RX Invert'],
                ['txInvert', 'TX Invert'],
                ['pttInvert', 'PTT Invert'],
              ] as const
            ).map(([key, label]) => {
              const enabled = form.modem[key];
              return (
                <button
                  key={key}
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  onClick={() => updateModem(key, !enabled)}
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
                  <span className={`w-7 text-left font-mono ${enabled ? 'text-cyan-300' : 'text-slate-500'}`}>
                    {enabled ? 'On' : 'Off'}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Section 3b: OLED Hardware Display */}
        <div className="p-6 space-y-5">
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <Monitor className="h-4 w-4 text-cyan-400 shrink-0" />
                <h3 className="text-sm font-semibold text-slate-100">OLED Display</h3>
              </div>
              <p className="mt-0.5 text-xs text-slate-400">
                Writes <span className="font-mono text-slate-300">Display=OLED</span> in{' '}
                <span className="font-mono text-slate-300">[General]</span> and pairs with the{' '}
                <span className="font-mono text-slate-300">[OLED]</span> block (Type 3 for 0.96&quot;, Type 6 for
                1.3&quot;).
              </p>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={form.display === 'OLED'}
              onClick={() => updateField('display', form.display === 'OLED' ? 'None' : 'OLED')}
              className="inline-flex items-center gap-3 self-start md:self-auto text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
            >
              <span className="text-slate-300 font-medium">Enable OLED Display</span>
              <span
                className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                  form.display === 'OLED' ? 'bg-cyan-500' : 'bg-[#243247]'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                    form.display === 'OLED' ? 'translate-x-4.5' : 'translate-x-1'
                  }`}
                />
              </span>
              <span
                className={`w-12 text-left font-mono ${
                  form.display === 'OLED' ? 'text-cyan-300' : 'text-slate-500'
                }`}
              >
                {form.display}
              </span>
            </button>
          </div>

          <div
            className={`space-y-5 transition-opacity ${
              form.display === 'OLED' ? 'opacity-100' : 'opacity-50'
            }`}
          >
            <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
              <label className="block space-y-1.5 md:col-span-2">
                <span className="text-xs font-medium text-slate-300">OLED Panel Type ([OLED] Type)</span>
                <select
                  value={form.oled.type}
                  onChange={(e) => updateOled('type', Number.parseInt(e.target.value, 10))}
                  disabled={form.display !== 'OLED'}
                  className="w-full h-10 px-3 text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 disabled:cursor-not-allowed focus:outline-none focus:border-cyan-500"
                >
                  {OLED_TYPES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Brightness (0–255, 0 = default)</span>
                <input
                  type="number"
                  value={form.oled.brightness}
                  onChange={(e) =>
                    updateOled('brightness', Math.max(0, Math.min(255, Number.parseInt(e.target.value, 10) || 0)))
                  }
                  min={0}
                  max={255}
                  disabled={form.display !== 'OLED'}
                  className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 disabled:cursor-not-allowed focus:outline-none focus:border-cyan-500"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
              {(
                [
                  ['scroll', 'Scroll (Burn-in Protection)'],
                  ['logoScreensaver', 'Logo Screensaver'],
                  ['rotate', 'Rotate 180°'],
                  ['invert', 'Invert Colors'],
                ] as const
              ).map(([key, label]) => {
                const enabled = form.oled[key];
                return (
                  <button
                    key={key}
                    type="button"
                    role="switch"
                    aria-checked={enabled}
                    disabled={form.display !== 'OLED'}
                    onClick={() => updateOled(key, !enabled)}
                    className="inline-flex items-center gap-2.5 text-xs disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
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
                    <span className={`w-7 text-left font-mono ${enabled ? 'text-cyan-300' : 'text-slate-500'}`}>
                      {enabled ? 'On' : 'Off'}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Detected I2C Bus Status */}
            <div className="px-4 py-2.5 border border-[#1F2A3C] bg-[#0B1018] rounded-md flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-slate-400">Host I2C Bus:</span>
                {i2cDevices.length > 0 ? (
                  i2cDevices.map((bus) => (
                    <span key={bus.path} className="font-mono text-slate-200">
                      {bus.path}{' '}
                      <span className={bus.accessible ? 'text-emerald-400' : 'text-rose-400'}>
                        ({bus.accessible ? 'Ready' : 'No Permission'})
                      </span>
                      {bus.simulated && <span className="text-amber-400"> · Mock</span>}
                    </span>
                  ))
                ) : (
                  <span className="text-slate-400">
                    No <span className="font-mono text-slate-300">/dev/i2c-*</span> detected — run{' '}
                    <span className="font-mono text-slate-300">install.sh</span> and reboot to enable I2C.
                  </span>
                )}
              </div>
              <span className="font-mono text-slate-500">Verify OLED: sudo i2cdetect -y 1</span>
            </div>
          </div>
        </div>

        {/* Section 4: BrandMeister & DMR Network */}
        <div className="p-6 space-y-5">
          <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">BrandMeister DMR Master</h3>
              <p className="mt-0.5 text-xs text-slate-400">
                Writes to the <span className="font-mono text-slate-300">[DMR Network]</span> section. Set your
                BrandMeister SelfCare Hotspot Security password below.
              </p>
            </div>

            <div className="w-full md:w-96 space-y-1.5">
              <label htmlFor="bm-master-server" className="block text-xs font-medium text-slate-300">
                BrandMeister Master Server
              </label>
              <select
                id="bm-master-server"
                value={activeBmServerId}
                onChange={(e) => {
                  if (e.target.value !== 'custom') {
                    applyBrandMeisterServer(e.target.value);
                  }
                }}
                className="w-full h-10 px-3 text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              >
                {(['North America', 'Europe', 'Asia-Pacific', 'South America', 'Local'] as const).map((region) => (
                  <optgroup key={region} label={region}>
                    {BRANDMEISTER_SERVERS.filter((s) => s.region === region).map((srv) => (
                      <option key={srv.id} value={srv.id}>
                        {srv.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
                {activeBmServerId === 'custom' && <option value="custom">Custom DMR Master Server</option>}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Master Host / Address</span>
              <input
                type="text"
                value={form.dmrNetwork.remoteAddress}
                onChange={(e) => updateDmrNetwork('remoteAddress', e.target.value)}
                placeholder="3102.master.brandmeister.network"
                required
                className="w-full h-10 px-3 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <label htmlFor="bm-hotspot-password" className="font-medium text-slate-300">
                  BrandMeister Hotspot Password
                </label>
                {form.dmrNetwork.hasPassword && !clearBmPassword ? (
                  <div className="flex items-center gap-2.5">
                    <span className="text-emerald-400">Saved in MMDVM.ini</span>
                    <button
                      type="button"
                      onClick={() => {
                        setClearBmPassword(true);
                        setBmPassword('');
                      }}
                      className="text-slate-400 hover:text-rose-300 underline underline-offset-2 transition-colors"
                    >
                      Clear
                    </button>
                  </div>
                ) : clearBmPassword ? (
                  <div className="flex items-center gap-2.5">
                    <span className="text-amber-400">Will clear on save</span>
                    <button
                      type="button"
                      onClick={() => setClearBmPassword(false)}
                      className="text-slate-400 hover:text-slate-200 underline underline-offset-2 transition-colors"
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
                  id="bm-hotspot-password"
                  type={showBmPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={bmPassword}
                  onChange={(e) => {
                    setBmPassword(e.target.value);
                    if (e.target.value.length > 0 && clearBmPassword) {
                      setClearBmPassword(false);
                    }
                  }}
                  placeholder={
                    form.dmrNetwork.hasPassword && !clearBmPassword
                      ? 'Leave blank to keep saved password'
                      : 'Enter BrandMeister Hotspot Security password'
                  }
                  className="w-full h-10 pl-3 pr-10 font-mono text-sm bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 placeholder:text-slate-500 placeholder:font-sans focus:outline-none focus:border-cyan-500"
                />
                <button
                  type="button"
                  onClick={() => setShowBmPassword((v) => !v)}
                  aria-label={showBmPassword ? 'Hide hotspot password' : 'Show hotspot password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
                >
                  {showBmPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-5">
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-slate-300">Connection Type</span>
              <div className="grid grid-cols-2 gap-1 p-1 h-10 bg-[#0B1018] border border-[#243247] rounded-md">
                <button
                  type="button"
                  onClick={() => updateDmrNetwork('type', 'Direct')}
                  className={`text-xs font-medium rounded transition-colors ${
                    form.dmrNetwork.type === 'Direct'
                      ? 'bg-[#1D283A] text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Direct
                </button>
                <button
                  type="button"
                  onClick={() => updateDmrNetwork('type', 'Gateway')}
                  className={`text-xs font-medium rounded transition-colors ${
                    form.dmrNetwork.type === 'Gateway'
                      ? 'bg-[#1D283A] text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Gateway
                </button>
              </div>
            </div>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Remote Port</span>
              <input
                type="number"
                value={form.dmrNetwork.remotePort}
                onChange={(e) => updateDmrNetwork('remotePort', Number.parseInt(e.target.value, 10) || 62031)}
                min={1}
                max={65535}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Local Port</span>
              <input
                type="number"
                value={form.dmrNetwork.localPort}
                onChange={(e) => updateDmrNetwork('localPort', Number.parseInt(e.target.value, 10) || 62032)}
                min={1}
                max={65535}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Jitter Buffer (ms)</span>
              <input
                type="number"
                value={form.dmrNetwork.jitter}
                onChange={(e) => updateDmrNetwork('jitter', Number.parseInt(e.target.value, 10) || 0)}
                min={0}
                max={2000}
                className="w-full h-10 px-3 font-mono text-sm tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-x-8 gap-y-3 pt-1">
            {(
              [
                ['slot1', 'DMR Slot 1'],
                ['slot2', 'DMR Slot 2'],
              ] as const
            ).map(([key, label]) => {
              const enabled = form.dmrNetwork[key];
              return (
                <button
                  key={key}
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  onClick={() => updateDmrNetwork(key, !enabled)}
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
        </div>

        {/* Section 5: Digital Voice Modes */}
        <div className="p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Digital Voice Modes</h3>
              <p className="mt-0.5 text-xs text-slate-400">
                Enable or disable RF demodulators and gateway network links in MMDVM.ini.
              </p>
            </div>
            <label className="flex items-center gap-2.5 text-xs text-slate-300">
              <span>DMR Color Code</span>
              <input
                type="number"
                value={form.dmrColorCode}
                onChange={(e) => updateField('dmrColorCode', Number.parseInt(e.target.value, 10) || 1)}
                min={0}
                max={15}
                className="w-16 h-8 px-2 font-mono text-xs text-center tabular-nums bg-[#0B1018] border border-[#243247] rounded-md text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>
          </div>

          <div className="divide-y divide-[#1A2434] border border-[#1F2A3C] rounded-md bg-[#0D131D]">
            {MODE_DEFINITIONS.map((m) => {
              const modeOn = form.modes[m.key];
              const netOn = form.modes[m.netKey];
              return (
                <div
                  key={m.key}
                  className="px-4 py-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2.5">
                      <span className="text-sm font-medium text-slate-100">{m.title}</span>
                      <span className="font-mono text-xs text-slate-500">{m.section}</span>
                    </div>
                    <p className="text-xs text-slate-400 mt-0.5">{m.subtitle}</p>
                  </div>

                  <div className="flex items-center gap-5 shrink-0">
                    {/* RF Mode toggle */}
                    <button
                      type="button"
                      role="switch"
                      aria-checked={modeOn}
                      onClick={() => toggleMode(m.key)}
                      className="inline-flex items-center gap-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
                    >
                      <span className="text-slate-400">Mode</span>
                      <span
                        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                          modeOn ? 'bg-cyan-500' : 'bg-[#243247]'
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                            modeOn ? 'translate-x-4.5' : 'translate-x-1'
                          }`}
                        />
                      </span>
                      <span className={`w-7 text-left font-mono ${modeOn ? 'text-emerald-400' : 'text-slate-500'}`}>
                        {modeOn ? 'On' : 'Off'}
                      </span>
                    </button>

                    {/* Network toggle */}
                    <button
                      type="button"
                      role="switch"
                      aria-checked={netOn}
                      onClick={() => toggleMode(m.netKey)}
                      className="inline-flex items-center gap-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
                    >
                      <span className="text-slate-400">Net</span>
                      <span
                        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                          netOn ? 'bg-cyan-500' : 'bg-[#243247]'
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                            netOn ? 'translate-x-4.5' : 'translate-x-1'
                          }`}
                        />
                      </span>
                      <span className={`w-7 text-left font-mono ${netOn ? 'text-emerald-400' : 'text-slate-500'}`}>
                        {netOn ? 'On' : 'Off'}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Section 6: Reflector Host Files (YSF, P25, NXDN) */}
        <div className="p-6 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                <Database className="h-4 w-4 text-cyan-400" />
                <span>Reflector Host Files (YSF · P25 · NXDN)</span>
              </h3>
              <p className="mt-0.5 text-xs text-slate-400">
                Downloads live <span className="font-mono text-slate-300">YSFHosts.json</span>,{' '}
                <span className="font-mono text-slate-300">YSFHosts.txt</span>,{' '}
                <span className="font-mono text-slate-300">P25Hosts.txt</span>, and{' '}
                <span className="font-mono text-slate-300">NXDNHosts.txt</span> directories and restarts active gateways.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {(['ysf', 'p25', 'nxdn'] as const).map((target) => {
                const isTargetBusy = updatingHostTarget === target;
                return (
                  <button
                    key={target}
                    type="button"
                    disabled={updatingHostTarget !== null}
                    onClick={() => void handleUpdateHostFiles([target])}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0B1018] text-slate-300 hover:text-slate-100 hover:border-cyan-500/50 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className={`h-3 w-3 ${isTargetBusy ? 'animate-spin text-cyan-400' : 'text-slate-400'}`} />
                    <span>{target.toUpperCase()}</span>
                  </button>
                );
              })}
              <button
                type="button"
                disabled={updatingHostTarget !== null}
                onClick={() => void handleUpdateHostFiles()}
                className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-md border border-cyan-500/40 bg-cyan-500/10 text-cyan-300 hover:bg-cyan-500/20 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${updatingHostTarget === 'all' ? 'animate-spin' : ''}`} />
                <span>{updatingHostTarget ? 'Updating Host Files…' : 'Update All Host Files'}</span>
              </button>
            </div>
          </div>

          {hostUpdateMessage && (
            <div className="px-3.5 py-2.5 rounded-md border border-emerald-500/30 bg-emerald-950/25 text-xs text-emerald-300">
              {hostUpdateMessage}
            </div>
          )}

          {hostUpdateError && (
            <div className="px-3.5 py-2.5 rounded-md border border-rose-500/40 bg-rose-950/30 text-xs text-rose-300">
              {hostUpdateError}
            </div>
          )}

          <div className="border border-[#1F2A3C] rounded-md bg-[#0B1018] divide-y divide-[#1A2434]">
            {loadingHostFiles && !hostFiles ? (
              <div className="px-4 py-3 text-xs text-slate-400">Checking host files…</div>
            ) : hostFiles && hostFiles.files.length > 0 ? (
              hostFiles.files.map((item) => {
                const isEmpty = !item.exists || item.entryCount === 0;
                const formattedDate = item.updatedAt
                  ? new Date(item.updatedAt).toLocaleString(undefined, {
                      month: 'short',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : 'Never';
                return (
                  <div
                    key={item.key}
                    className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-slate-100">{item.filename}</span>
                        <span className="text-slate-500">·</span>
                        <span className="text-slate-400">{item.label}</span>
                      </div>
                      <div className="text-[11px] font-mono text-slate-500 truncate mt-0.5">{item.path}</div>
                    </div>
                    <div className="flex items-center gap-4 font-mono tabular-nums shrink-0">
                      <span className={isEmpty ? 'text-amber-400' : 'text-emerald-400'}>
                        {isEmpty ? '0 entries (update required)' : `${item.entryCount.toLocaleString()} entries`}
                      </span>
                      <span className="text-[11px] text-slate-500">{formattedDate}</span>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="px-4 py-3 text-xs text-slate-400">
                Click <span className="text-slate-200 font-medium">Update All Host Files</span> to download live YSF, P25, and NXDN reflector lists.
              </div>
            )}
          </div>
        </div>

        {/* Footer Action Row */}
        <div className="px-6 py-4 bg-[#0D131D] flex flex-wrap items-center justify-between gap-3 rounded-b-lg">
          <p className="text-xs text-slate-400">
            Changes write directly to <span className="font-mono text-slate-300">MMDVM.ini</span>. Restart MMDVMHost to apply live RF parameters.
          </p>
          <div className="flex items-center gap-2.5">
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md border border-[#243247] bg-[#161E2C] text-slate-100 hover:bg-[#1E293B] disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              <Save className="h-3.5 w-3.5 text-cyan-400" />
              <span>{saving ? 'Saving...' : 'Save MMDVM.ini'}</span>
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSubmit(true)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              <RotateCw className={`h-3.5 w-3.5 ${saving ? 'animate-spin' : ''}`} />
              <span>Save & Restart Host</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
