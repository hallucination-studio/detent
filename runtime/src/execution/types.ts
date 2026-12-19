import type { Duplex } from 'node:stream';

export type IsolationLevel = 'strict-ephemeral' | 'strict-retiring-pool' | 'dedicated-domain-pool';

export type ExecutionBoundary = 'container' | 'vm' | 'seatbelt' | 'process';

export type HelperPreflightErrorCode =
  | 'HELPER_UNSUPPORTED_ABI'
  | 'HELPER_RUNTIME_INCOMPLETE'
  | 'HELPER_TMP_UNAVAILABLE'
  | 'HELPER_PROTOCOL_MISMATCH'
  | 'PTC_UNAVAILABLE';

export const HELPER_CHANNELS = ['stdin', 'stdout', 'stderr', 'control', 'terminal'] as const;
export type HelperChannel = (typeof HELPER_CHANNELS)[number];

const HELPER_CHANNEL_SET = new Set<string>(HELPER_CHANNELS);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidProcessId(value: string): boolean {
  return UUID_RE.test(value);
}

export function isValidHelperChannel(value: string): value is HelperChannel {
  return HELPER_CHANNEL_SET.has(value);
}

export interface ExecutionIsolation {
  boundary: ExecutionBoundary;
  exclusive: 'ephemeral' | 'retired' | 'domain' | 'dev-only';
  workspacePrivate: boolean;
  networkRestricted: boolean;
  destructionGuaranteed: boolean;
}

export interface ExecutionTransport {
  readonly stream: Duplex;
  readonly closed: Promise<void>;
  close(error?: Error): Promise<void>;
}

export interface HelperLaunchSpec {
  kind: 'node-script';
  node: string;
  helperPath: string;
  helperHash: string;
  bootstrapPath?: string;
  bootstrapHash?: string;
}

export interface ExecutionLeaseSpec {
  leaseId: string;
  level: IsolationLevel;
  workspace: string;
  tmpDir?: string;
  readonlyPaths?: string[];
  env?: Record<string, string>;
  helper: HelperLaunchSpec;
  signal?: AbortSignal;
}

export interface ExecutionLease {
  readonly leaseId: string;
  readonly level: IsolationLevel;
  readonly isolation: ExecutionIsolation;
  readonly transport: ExecutionTransport;
  readonly workspace: string;
  readonly diagnosticTail: () => string;
  destroy(): Promise<void>;
}

export interface MuxLimits {
  maxDataFrameBytes: number;
  initialStreamCredit: number;
  maxConnectionCredit: number;
  maxActiveStreams: number;
  maxRpcFrameBytes: number;
  maxPendingRpc: number;
  maxJsonDepth: number;
  maxRpcPerSecond: number;
  pingIntervalMs: number;
  pingTimeoutMs: number;
}

export const DEFAULT_MUX_LIMITS: MuxLimits = {
  maxDataFrameBytes: 64 * 1024,
  initialStreamCredit: 256 * 1024,
  maxConnectionCredit: 8 * 1024 * 1024,
  maxActiveStreams: 64,
  maxRpcFrameBytes: 16 * 1024 * 1024,
  maxPendingRpc: 16,
  maxJsonDepth: 64,
  maxRpcPerSecond: 512,
  pingIntervalMs: 10_000,
  pingTimeoutMs: 25_000,
};

export const MUX_FRAME_TYPE = {
  OPEN: 0x01,
  OPEN_OK: 0x02,
  OPEN_ERR: 0x03,
  DATA: 0x04,
  WINDOW_UPDATE: 0x05,
  FIN: 0x06,
  RESET: 0x07,
  PING: 0x08,
  PONG: 0x09,
  CLOSE: 0x0a,
  RPC: 0x0b,
} as const;

export type MuxFrameType = (typeof MUX_FRAME_TYPE)[keyof typeof MUX_FRAME_TYPE];

export const MUX_RESET_CODE = {
  INTERNAL: 1,
  PROTOCOL_ERROR: 2,
  REFUSED: 3,
  CREDIT_EXCEEDED: 4,
  STREAM_CLOSED: 5,
  LIMIT_EXCEEDED: 6,
  CANCELLED: 7,
} as const;

export class ExecutionError extends Error {
  constructor(readonly code: HelperPreflightErrorCode | string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExecutionError';
  }
}

/**
 * Inspect raw UTF-8 JSON bytes before JSON.parse to bound nesting depth and structural tokens.
 * Rejects malformed quotes/escapes or excessively nested payloads without allocating an AST.
 */
export function assertSafeJsonPayload(bytes: Buffer, maxDepth: number): void {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (byte === 0x5c) { // '\'
        escaped = true;
      } else if (byte === 0x22) { // '"'
        inString = false;
      }
      continue;
    }
    if (byte === 0x22) {
      inString = true;
    } else if (byte === 0x7b || byte === 0x5b) { // '{' or '['
      depth++;
      if (depth > maxDepth) {
        throw new ExecutionError('RPC_DEPTH_EXCEEDED', `RPC JSON nesting depth exceeded limit ${maxDepth}`);
      }
    } else if (byte === 0x7d || byte === 0x5d) { // '}' or ']'
      if (depth > 0) depth--;
    }
  }
  if (inString) {
    throw new ExecutionError('RPC_INVALID_JSON', 'RPC JSON payload has an unterminated string');
  }
}
