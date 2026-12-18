import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactSecretsOnly } from '../connectors/types.ts';
import { admitSshRequest, type ResolvedConnection } from './envelope.ts';
import type { EphemeralSecretHandle, EphemeralSecretStore } from './secrets.ts';

export type SshRunner = (args: {
  host: string; port: number; username: string; password: string; command: string; timeoutMs: number;
  hostKey?: string; requireHostKey?: boolean; usernamePattern?: string;
}) => Promise<{ exitCode: number; output: string }>;

export const execSsh: SshRunner = async args => {
  const { host, port, username, password, command, timeoutMs, hostKey, usernamePattern } = args;
  if (args.requireHostKey && !hostKey) throw Error('HOST_KEY_REQUIRED');
  const validUser = usernamePattern ? new RegExp(usernamePattern) : /^[\w.][\w.=-]{0,255}$/;
  if (!/^[\w.:][\w.:-]*$/.test(host) || !username || /[\s\0]/.test(username) || !validUser.test(username) || !password || /[\r\n\0]/.test(password) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || /[\r\n\0]/.test(hostKey ?? '') ||
      /[;&|\x60$><\r\n\0]/.test(command)) throw Error('INVALID_SSH_TARGET');
  const dir = mkdtempSync(join(tmpdir(), 'detent-ssh-'));
  try {
    const ask = join(dir, 'askpass.sh'), known = join(dir, 'known_hosts');
    writeFileSync(ask, '#!/bin/sh\nprintf "%s\\n" "$TEMP_CREDENTIAL"\n', { mode: 0o700 });
    if (hostKey) writeFileSync(known, (port === 22 ? host : '[' + host + ']:' + port) + ' ' + hostKey + '\n', { mode: 0o600 });
    const options = ['ForwardAgent=no', 'ClearAllForwardings=yes', 'PreferredAuthentications=password',
      'PubkeyAuthentication=no', 'KbdInteractiveAuthentication=no', 'NumberOfPasswordPrompts=1',
      'ConnectTimeout=10', 'GlobalKnownHostsFile=/dev/null', 'UserKnownHostsFile=' + (hostKey ? known : '/dev/null'),
      'StrictHostKeyChecking=' + (hostKey ? 'yes' : 'no')];
    return await new Promise<{ exitCode: number; output: string }>((resolve, reject) => {
      execFile('/usr/bin/ssh', ['-F', '/dev/null', '-n', ...options.flatMap(o => ['-o', o]), '-p', String(port),
        '-l', username, host, command], { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 20,
        env: { DISPLAY: 'detent:0', SSH_ASKPASS: ask, SSH_ASKPASS_REQUIRE: 'force', TEMP_CREDENTIAL: password } },
      (error, stdout, stderr) => {
        if (error && (typeof error.code !== 'number' || error.code === 255 || error.killed)) return reject(Error('SSH_UNCERTAIN'));
        resolve({ exitCode: Number(error?.code ?? 0), output: redactSecretsOnly(stdout + stderr, [password]) });
      });
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

export class SshExchangeCarrier {
  constructor(private readonly connection: ResolvedConnection, private readonly secrets: EphemeralSecretStore) {}
  async execute(req: {
    handle: EphemeralSecretHandle; targetId: string; operationId: string; effect: 'read' | 'write';
    resourceType: string; command: string; timeoutMs: number;
  }) {
    const { envelope, sshRunner = execSsh } = this.connection;
    if (envelope.carrier !== 'ssh') throw Error('WRONG_CARRIER');
    admitSshRequest(envelope, { ...req, issuerBinding: req.handle.issuerBinding });
    const { username, password, token } = this.secrets.consume(req.handle, { consumerBinding: envelope.binding,
      targetId: req.targetId, purpose: 'ssh-auth', operationId: req.operationId });
    if (!username || !password) throw Error('MISSING_SECRET');
    const result = await sshRunner({ ...envelope, username, password, command: req.command, timeoutMs: req.timeoutMs });
    if (!Number.isInteger(result.exitCode) || result.exitCode === 255) throw Error('SSH_UNCERTAIN');
    return { exitCode: result.exitCode, output: redactSecretsOnly(result.output,
      [username, password, token ?? '', ...this.connection.allSecrets]) };
  }
}
