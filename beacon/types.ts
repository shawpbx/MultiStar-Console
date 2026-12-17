/**
 * Shared TypeScript contracts for the Ham Radio Node Discovery Beacon
 * & Local Fleet Status module (UDP Multicast 239.255.42.99:49888).
 */

export type BeaconSoftware = 'ASL3' | 'MMDVMHost' | 'DVSwitch' | 'DockStar' | 'Analog_Bridge' | string;

export type BeaconMode = 'DMR' | 'YSF' | 'P25' | 'NXDN' | 'D-Star' | 'ASL3' | 'FM' | 'USRP' | string;

export interface BeaconRfConfig {
  rxFreqMhz: number | null;
  txFreqMhz: number | null;
  toneOrCc: string | null;
}

export interface NodeBeacon {
  instanceId: string;
  nodeId: string;
  callsign: string;
  hostname: string;
  ipAddress: string;
  software: BeaconSoftware[];
  rf: BeaconRfConfig;
  activeModes: BeaconMode[];
  ports: Record<string, number>;
  webUiUrl: string;
  uptimeSec: number;
  lastSeen: number; // Unix epoch ms
  siteNote?: string;
  containerName?: string;
  isLocal?: boolean;
  simulated?: boolean;
  status?: 'active' | 'delayed' | 'stale';
}

export type ConflictSeverity = 'critical' | 'warning';

export type ConflictCategory =
  | 'host_port_collision'
  | 'lan_gateway_port_overlap'
  | 'rf_frequency_proximity'
  | 'duplicate_node_id';

export interface ConflictAlert {
  id: string;
  severity: ConflictSeverity;
  category: ConflictCategory;
  title: string;
  message: string;
  fixHint: string;
  nodes: Array<{
    instanceId: string;
    callsign: string;
    nodeId: string;
    hostname: string;
    ipAddress: string;
  }>;
  metadata?: {
    port?: number;
    portLabel?: string;
    freqDeltaKhz?: number;
    freqMhz?: number;
  };
}

export interface BeaconOverrideConfig {
  callsign?: string;
  nodeId?: string;
  rxFreqMhz?: number | null;
  txFreqMhz?: number | null;
  toneOrCc?: string | null;
  activeModes?: string[];
  webUiUrl?: string;
  siteNote?: string;
  extraPorts?: Record<string, number>;
}

export interface FleetBeaconSnapshot {
  multicastGroup: string;
  multicastPort: number;
  transportMode: 'multicast' | 'broadcast' | 'local-only';
  localInstanceId: string;
  localNode: NodeBeacon;
  peers: NodeBeacon[];
  allNodes: NodeBeacon[];
  conflicts: ConflictAlert[];
  overrideConfig: BeaconOverrideConfig;
  configPath: string;
  scrapedSources: string[];
  mockMode: boolean;
  timestamp: number;
}

export interface SimulatePeerPayload {
  callsign: string;
  nodeId: string;
  hostname?: string;
  ipAddress: string;
  software?: string[];
  rxFreqMhz?: number | null;
  txFreqMhz?: number | null;
  toneOrCc?: string | null;
  activeModes?: string[];
  ports?: Record<string, number>;
  webUiUrl?: string;
  siteNote?: string;
}
