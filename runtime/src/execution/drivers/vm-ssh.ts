import { ExecutionError, type ExecutionIsolation } from '../types.js';

export interface VmSshTargetSpec {
  host: string;
  user: string;
  knownHostFingerprint: string;
  identityFile: string;
  helperPath: string;
  helperHash: string;
}

/**
 * Builds strict OpenSSH argv for ephemeral VM Zone 3 connections.
 * Enforces StrictHostKeyChecking=yes, BatchMode=yes, ForwardAgent=no, ClearAllForwardings=yes.
 */
export function buildVmSshArgs(spec: VmSshTargetSpec): string[] {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(spec.host) || !/^[a-zA-Z0-9_.-]+$/.test(spec.user)) {
    throw new ExecutionError('INVALID_VM_HOST', 'Invalid VM SSH host or user');
  }
  if (!/^SHA256:[A-Za-z0-9+/=]{43,}$/.test(spec.knownHostFingerprint)) {
    throw new ExecutionError('UNVERIFIED_HOST_KEY', 'VM SSH requires a pinned SHA256 host key fingerprint');
  }
  if (!/^[0-9a-f]{64}$/.test(spec.helperHash)) {
    throw new ExecutionError('HELPER_PROTOCOL_MISMATCH', 'VM SSH requires a 64-char hex helperHash');
  }
  return [
    '-T',
    '-i', spec.identityFile,
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ServerAliveInterval=10',
    '-o', 'ServerAliveCountMax=3',
    `${spec.user}@${spec.host}`,
    spec.helperPath,
  ];
}

export function vmSshIsolation(): ExecutionIsolation {
  return {
    boundary: 'vm',
    exclusive: 'ephemeral',
    workspacePrivate: true,
    networkRestricted: true,
    destructionGuaranteed: true,
  };
}
