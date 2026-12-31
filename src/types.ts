export type ModeGroup = 'DMR' | 'YSF' | 'D-Star' | 'P25' | 'NXDN';

export type DigitalModeId = 'dmr' | 'ysf' | 'dstar' | 'p25' | 'nxdn';

export type SetupSubTab = 'config' | 'service' | 'network' | 'logs' | 'install';

export type NavTab = 'live' | 'dgid' | 'crossmode' | 'beacon' | 'fleet' | SetupSubTab;

export interface ModeConnectionState {
  mode: DigitalModeId;
  label: string;
  target: string;
  connected: boolean;
  slot?: 1 | 2;
  service: string;
  serviceRunning: boolean;
  configFile: string;
  updatedAt?: string | null;
}

export interface ConnectionsResponse {
  modes: Record<DigitalModeId, ModeConnectionState>;
  mockMode: boolean;
}

export interface HeardEntry {
  id: string;
  timestamp: string;
  mode: string;
  modeGroup: ModeGroup;
  source: 'RF' | 'Net';
  callsign: string;
  dmrId: string | null;
  target: string;
  duration: number | null;
  ber: number | null;
  packetLoss: number | null;
  status: 'completed' | 'transmitting';
  rawLine: string;
}

export interface ServiceStatus {
  program: string;
  state: 'RUNNING' | 'STOPPED' | 'UNKNOWN' | 'UNAVAILABLE';
  running: boolean;
  uptimeSeconds?: number;
  rawStatus?: string;
  mockMode: boolean;
  logFile: string;
  iniPath: string;
  activeTransmission: HeardEntry | null;
}

export interface SystemUpdateStatus {
  status: 'idle' | 'updating' | 'completed' | 'error';
  step: string;
  message: string;
  currentCommit: string | null;
  remoteCommit: string | null;
  updateAvailable: boolean;
  repoUrl: string;
  updatedAt: string | null;
  mockMode: boolean;
}

export interface HostFileInfo {
  key: 'ysfJson' | 'ysfTxt' | 'p25' | 'nxdn' | 'fcs';
  filename: string;
  label: string;
  path: string;
  exists: boolean;
  sizeBytes: number;
  entryCount: number;
  updatedAt: string | null;
  simulated?: boolean;
}

export interface HostFilesStatus {
  configDir: string;
  files: HostFileInfo[];
  mockMode: boolean;
}

export interface HostFileUpdateItem {
  mode: 'ysf' | 'p25' | 'nxdn';
  ok: boolean;
  entries: number;
  source: string | null;
  files: string[];
  error: string | null;
}

export interface HostFilesUpdateResponse {
  ok: boolean;
  simulated?: boolean;
  results: HostFileUpdateItem[];
  status: HostFilesStatus;
}

export interface ModeToggles {
  dmr: boolean;
  ysf: boolean;
  dstar: boolean;
  nxdn: boolean;
  p25: boolean;
  dmrNetwork: boolean;
  ysfNetwork: boolean;
  dstarNetwork: boolean;
  nxdnNetwork: boolean;
  p25Network: boolean;
}

export interface ModemConfig {
  protocol: 'uart' | 'i2c';
  uartPort: string;
  uartSpeed: number;
  rxInvert: boolean;
  txInvert: boolean;
  pttInvert: boolean;
  txDelay: number;
  rxOffset: number;
  txOffset: number;
  dmrDelay: number;
  rxLevel: number;
  txLevel: number;
  rfLevel: number;
}

export interface UsbSerialDevice {
  path: string;
  byIdPath: string | null;
  label: string;
  manufacturer: string | null;
  product: string | null;
  accessible: boolean;
  simulated?: boolean;
}

export interface I2cBusDevice {
  path: string;
  accessible: boolean;
  simulated?: boolean;
}

export interface ModemProbeDetected {
  port: string;
  baudRate: number;
  protocolVersion: number;
  firmware: string;
}

export interface ModemProbePortResult {
  port: string;
  opened: boolean;
  responded: boolean;
  baudRate: number | null;
  protocolVersion: number | null;
  firmware: string | null;
  rawBytesHex: string | null;
  error: string | null;
}

export interface ModemProbeReport {
  ok: boolean;
  simulated?: boolean;
  detected: ModemProbeDetected | null;
  ports: ModemProbePortResult[];
  diagnostics: {
    piModel: string | null;
    serial0Target: string | null;
    gpioPins: {
      tool: string | null;
      lines: string[];
      uartMuxOk: boolean | null;
    };
    conflictingServices: string[];
    configUart: {
      path: string | null;
      lines: string[];
    };
    mmdvmWasPaused: boolean;
  };
  hints: string[];
}

export interface OledConfig {
  type: number;
  brightness: number;
  invert: boolean;
  scroll: boolean;
  rotate: boolean;
  logoScreensaver: boolean;
}

export interface DmrNetworkConfig {
  type: 'Direct' | 'Gateway';
  remoteAddress: string;
  remotePort: number;
  localPort: number;
  jitter: number;
  slot1: boolean;
  slot2: boolean;
  hasPassword: boolean;
}

export interface DmrNetworkSavePayload {
  type: 'Direct' | 'Gateway';
  remoteAddress: string;
  remotePort: number;
  localPort: number;
  jitter: number;
  slot1: boolean;
  slot2: boolean;
  password?: string;
  clearPassword?: boolean;
}

export interface MmdvmConfig {
  iniPath: string;
  callsign: string;
  ysfSuffix: string;
  dmrId: number;
  dmrIdSuffix: string;
  duplex: boolean;
  display: 'None' | 'OLED';
  timeout: number;
  rfModeHang: number;
  rxFrequency: number;
  txFrequency: number;
  power: number;
  latitude: number;
  longitude: number;
  height: number;
  location: string;
  description: string;
  dmrColorCode: number;
  modes: ModeToggles;
  modem: ModemConfig;
  oled: OledConfig;
  dmrNetwork: DmrNetworkConfig;
  lastHeardLimit: number;
  rawIni: string;
}

export type MmdvmConfigSavePayload = Omit<MmdvmConfig, 'iniPath' | 'rawIni' | 'dmrNetwork'> & {
  dmrNetwork: DmrNetworkSavePayload;
};

export type CrossModeBridgeId = 'ysf2dmr' | 'dmr2ysf' | 'ysf2p25' | 'ysf2nxdn' | 'dmr2nxdn';

export interface BridgeProcessStatus {
  program: CrossModeBridgeId;
  running: boolean;
  state: 'RUNNING' | 'STOPPED' | 'UNKNOWN' | 'UNAVAILABLE';
}

export interface Ysf2DmrConfig {
  enable: boolean;
  startupDstId: number;
  startupPC: boolean;
  dmrNetworkAddress: string;
  dmrNetworkPort: number;
  dmrNetworkLocal: number;
  enableWiresX: boolean;
  dropDynamicGroups: boolean;
  hasPassword: boolean;
}

export interface Dmr2YsfConfig {
  enable: boolean;
  defaultTG: number;
  ysfStartupHost: string;
  ysfNetworkAddress: string;
  ysfNetworkPort: number;
  ysfLocalPort: number;
}

export interface Ysf2P25Config {
  enable: boolean;
  startupDstId: number;
  p25NetworkAddress: string;
  p25NetworkPort: number;
  p25LocalPort: number;
}

export interface Ysf2NxdnConfig {
  enable: boolean;
  startupDstId: number;
  nxdnNetworkAddress: string;
  nxdnNetworkPort: number;
  nxdnLocalPort: number;
}

export interface Dmr2NxdnConfig {
  enable: boolean;
  defaultTG: number;
  startupDstId: number;
  nxdnNetworkAddress: string;
  nxdnNetworkPort: number;
  nxdnLocalPort: number;
}

export interface CrossModeConfig {
  iniPath: string;
  ysf2dmr: Ysf2DmrConfig;
  dmr2ysf: Dmr2YsfConfig;
  ysf2p25: Ysf2P25Config;
  ysf2nxdn: Ysf2NxdnConfig;
  dmr2nxdn: Dmr2NxdnConfig;
  processes: Record<CrossModeBridgeId, BridgeProcessStatus>;
  rawIni: string;
}

export interface CrossModeSavePayload {
  ysf2dmr: Omit<Ysf2DmrConfig, 'hasPassword'> & {
    dmrPassword?: string;
    clearPassword?: boolean;
  };
  dmr2ysf: Dmr2YsfConfig;
  ysf2p25: Ysf2P25Config;
  ysf2nxdn: Ysf2NxdnConfig;
  dmr2nxdn: Dmr2NxdnConfig;
  syncServices?: boolean;
}

export interface ProjectFileItem {
  key: string;
  label: string;
  language: string;
  content: string;
}

// ---------------------------------------------------------------------------
// Controller-Agent (Push/Pull) Fleet Architecture Types
// ---------------------------------------------------------------------------
export type FleetRole = 'standalone' | 'controller' | 'agent';

export interface AgentPermissions {
  allowServiceControl: boolean;
  allowTgControl: boolean;
  allowConfigPush: boolean;
}

export type FleetCommandType =
  | 'ping'
  | 'service_action'
  | 'tg_connect'
  | 'tg_disconnect'
  | 'config_sync';

export type FleetCommandStatus = 'queued' | 'dispatched' | 'completed' | 'failed' | 'rejected';

export interface FleetCommandRecord {
  id: string;
  agentId: string;
  agentName: string;
  type: FleetCommandType;
  payload: Record<string, unknown>;
  status: FleetCommandStatus;
  result: string | null;
  createdAt: string;
  dispatchedAt: string | null;
  completedAt: string | null;
}

export interface AgentConnectionSummary {
  target: string;
  connected: boolean;
  slot?: 1 | 2;
}

export interface AgentTelemetrySnapshot {
  hostname: string;
  platform: string;
  callsign: string;
  dmrId: number;
  rxFrequency: number;
  txFrequency: number;
  duplex: boolean;
  uartPort: string;
  display: 'None' | 'OLED';
  serviceRunning: boolean;
  serviceState: string;
  uptimeSeconds: number;
  activeModes: string[];
  connections: Record<DigitalModeId, AgentConnectionSummary>;
  activeTransmission: HeardEntry | null;
  recentHeard: HeardEntry[];
  permissions: AgentPermissions;
  capturedAt: string;
}

export interface RegisteredAgent {
  id: string;
  name: string;
  notes: string;
  tokenPrefix: string;
  createdAt: string;
  lastSeenAt: string | null;
  pollIntervalSec: number;
  online: boolean;
  queuedCommandCount: number;
  telemetry: AgentTelemetrySnapshot | null;
}

export interface AgentClientState {
  controllerUrl: string;
  agentName: string;
  hasToken: boolean;
  tokenPrefix: string;
  pollIntervalSec: number;
  permissions: AgentPermissions;
  syncState: 'idle' | 'syncing' | 'connected' | 'error';
  lastSyncAt: string | null;
  lastError: string | null;
  controllerTime: string | null;
  commandsExecuted: number;
}

export interface FleetAuditEntry {
  id: string;
  timestamp: string;
  actor: 'controller' | 'agent';
  agentName: string;
  summary: string;
  outcome: 'ok' | 'warn' | 'error';
}

export interface FleetStatusResponse {
  role: FleetRole;
  hostname: string;
  mockMode: boolean;
  controller: {
    agents: RegisteredAgent[];
    commands: FleetCommandRecord[];
  };
  agent: AgentClientState;
  auditLog: FleetAuditEntry[];
}

// ---------------------------------------------------------------------------
// YSFParrot, DGIdGateway & Central UDP Port Broker Types
// ---------------------------------------------------------------------------
export type YsfRoutingMode = 'ysfgateway' | 'dgidgateway';

export type DgidRouteType =
  | 'Gateway'
  | 'Parrot'
  | 'YSF'
  | 'FCS'
  | 'IMRS'
  | 'YSF2DMR'
  | 'YSF2P25'
  | 'YSF2NXDN';

export interface DgidBridgeConfig {
  dgId: number;
  type: 'YSF2DMR' | 'YSF2P25' | 'YSF2NXDN';
  targetTg: number;
  startupPc: number;
  slot: number;
  dmrIdWithSsid: number;
  divergentFreqHz: number;
  remoteAddress: string;
  remotePort: number;
  outboundLocalPort: number;
  hasPassword: boolean;
  enableWiresX: boolean;
  tgUnlink: number;
  iniPath: string;
  serviceUnit: string;
  serviceRunning: boolean;
  serviceState: string;
  generatedIni: string;
  /** Client-only transient fields for password updates (never returned by backend) */
  password?: string;
  clearPassword?: boolean;
}

export interface DgidRoute {
  dgId: number;
  type: DgidRouteType;
  static: boolean;
  address: string;
  port: number;
  local: number;
  rfHangTime: number;
  netHangTime: number;
  debug: boolean;
  comment: string;
  bridgeConfig?: DgidBridgeConfig | null;
}

export interface PortLedgerEntry {
  port: number;
  protocol: 'UDP';
  service: string;
  category: string;
  key: string;
  direction: 'bind' | 'peer';
  dgId: number | null;
  pairWith: number | null;
  detail: string;
  active: boolean;
}

export interface PortBrokerCollision {
  id: string;
  severity: 'critical' | 'warning';
  kind: string;
  port?: number | null;
  dgIds: number[];
  services: string[];
  message: string;
  fixHint: string;
}

export interface PortBrokerPool {
  name: string;
  start: number;
  end: number;
  used: number;
  total: number;
}

export interface PortBrokerSummary {
  ledger: PortLedgerEntry[];
  collisions: PortBrokerCollision[];
  collisionCount: number;
  criticalCount: number;
  ycsOptions: string;
  globalCrossModeConflicts: Array<{
    section: string;
    localPort: number;
    reason: string;
  }>;
  pools: PortBrokerPool[];
}

export interface YsfServicesResponse {
  routingMode: YsfRoutingMode;
  ysfParrot: {
    service: string;
    port: number;
    running: boolean;
    state: string;
    binaryInstalled: boolean;
  };
  ysfGateway: {
    service: string;
    rptPort: number;
    localPort: number;
    parrotPort: number;
    running: boolean;
    state: string;
  };
  dgIdGateway: {
    service: string;
    running: boolean;
    state: string;
    binaryInstalled: boolean;
    iniPath: string;
    callsign: string;
    suffix: string;
    id: number;
    rptAddress: string;
    rptPort: number;
    localAddress: string;
    localPort: number;
    rfHangTime: number;
    netHangTime: number;
    bleep: boolean;
    debug: boolean;
    routes: DgidRoute[];
    rawIni: string;
  };
  binaries: {
    ysfParrot: boolean;
    dgIdGateway: boolean;
    ysf2dmr: boolean;
    ysf2p25: boolean;
    ysf2nxdn: boolean;
  };
  portBroker: PortBrokerSummary;
  mockMode: boolean;
}

// ---------------------------------------------------------------------------
// Service Manager & Host Power Types (Setup -> Service)
// ---------------------------------------------------------------------------
export interface ManagedServiceItem {
  unit: string;
  name: string;
  category: 'core' | 'gateway' | 'bridge' | 'display';
  description: string;
  running: boolean;
  state: 'RUNNING' | 'STOPPED' | 'UNKNOWN' | 'UNAVAILABLE';
  subState: string | null;
  enabledOnBoot: boolean | null;
  uptimeSeconds: number | null;
  installed: boolean;
}

export interface ServicesOverviewResponse {
  hostname: string;
  platform: string;
  hostUptimeSeconds: number;
  mockMode: boolean;
  services: ManagedServiceItem[];
}

// ---------------------------------------------------------------------------
// Networking & Wi-Fi Hotspot Types (Setup -> Networking)
// ---------------------------------------------------------------------------
export interface NetworkInterfaceItem {
  name: string;
  type: 'ethernet' | 'wifi';
  state: string;
  connected: boolean;
  connectionName: string | null;
  method: 'dhcp' | 'static' | 'shared';
  ipv4: string | null;
  cidr: string | null;
  gateway: string | null;
  dns: string[];
  mac: string | null;
  ssid: string | null;
  signal: number | null;
  mode: 'client' | 'ap';
}

export interface SavedWifiProfile {
  name: string;
  ssid: string;
  autoconnect: boolean;
  priority: number;
  active: boolean;
  iface: string;
}

export interface WifiScanNetwork {
  ssid: string;
  signal: number;
  security: string;
  inUse: boolean;
  band: '2.4 GHz' | '5 GHz';
  freqMhz: number;
}

export interface HotspotStatus {
  active: boolean;
  profileName: string;
  iface: string;
  ssid: string;
  band: 'bg' | 'a';
  channel: number;
  cidr: string;
  ipAddress: string;
  autoFallbackOnBoot: boolean;
  hasPassword: boolean;
  clientCount: number;
}

export interface NatStatus {
  wifiToEthEnabled: boolean;
  ethToWifiEnabled: boolean;
  ethShareCidr: string;
  activeDirection: 'none' | 'wifi_to_eth' | 'eth_to_wifi';
  ipForwarding: boolean;
  ethInternet: boolean;
  wifiInternet: boolean;
}

export interface EthDirectSetupStatus {
  enabledOnOffline: boolean;
  active: boolean;
  iface: string;
  cidr: string;
  ipAddress: string;
}

export interface NetworkStatusResponse {
  hostname: string;
  nmcliAvailable: boolean;
  mockMode: boolean;
  wifiInterface: string | null;
  interfaces: NetworkInterfaceItem[];
  savedWifiProfiles: SavedWifiProfile[];
  hotspot: HotspotStatus;
  nat: NatStatus;
  ethSetup: EthDirectSetupStatus;
}



