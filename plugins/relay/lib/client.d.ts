export interface RelayStatus {
  connected: boolean;
  tunnelId: string;
  publicUrl: string;
  relayEndpoint: string;
  lastErrorCode?: string;
}

export interface RelayClientOptions {
  WebSocketImpl: unknown;
  relayUrl?: string;
  publicBaseUrl?: string;
  tunnelId: string;
  secret: string;
  token?: string;
  localHost?: string;
  localPort: number;
  localTls?: boolean;
  logger?: Partial<Pick<Console, 'info' | 'warn' | 'error'>>;
  onStatusChange?: (status: RelayStatus) => void;
  localHttpTimeoutMs?: number;
  registerTimeoutMs?: number;
  heartbeatWatchdogMs?: number;
  reconnectDelaysMs?: number[];
}

export class RelayClient {
  constructor(options: RelayClientOptions);
  start(): void;
  stop(): Promise<void>;
}
