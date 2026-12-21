import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactSecretsOnly } from '../connectors/types.ts';
import { admitSshRequest, type ResolvedConnection } from './envelope.ts';
import type { EphemeralSecretHandle, EphemeralSecretStore } from './secrets.ts';

const MAX_SSH_STDIN_BYTES = 2 * 1024 * 1024;

export type SshRunner = (args: {
  host: string; port: number; username: string; password?: string;
  privateKey?: string; passphrase?: string;
  command: string; stdin?: string | Uint8Array; timeoutMs: number;
  hostKey?: string; requireHostKey?: boolean; usernamePattern?: string;
}) => Promise<{ exitCode: number; output: string }>;

const execSsh: SshRunner = async args => {
  const { host, port, username, password, privateKey, passphrase, command, stdin, timeoutMs, hostKey, usernamePattern } = args;
  if (args.requireHostKey && !hostKey) throw Error('HOST_KEY_REQUIRED');
  const validUser = usernamePattern ? new RegExp(usernamePattern) : /^[\w.][\w.=-]{0,255}$/;
  const useKey = Boolean(privateKey);
  if (stdin !== undefined) {
    const stdinBytes = typeof stdin === 'string' ? Buffer.byteLength(stdin) : stdin.byteLength;
    if (stdinBytes > MAX_SSH_STDIN_BYTES) throw Error('INVALID_SSH_INPUT');
  }
  if (!/^[\w.:][\w.:-]*$/.test(host) || !username || /[\s\0]/.test(username) || !validUser.test(username) ||
      (!useKey && (!password || /[\r\n\0]/.test(password))) ||
      (useKey && (privateKey!.includes('\0') || Boolean(passphrase && /[\r\n\0]/.test(passphrase)))) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || /[\r\n\0]/.test(hostKey ?? '') ||
      /[;&|\x60$><\r\n\0]/.test(command)) throw Error('INVALID_SSH_TARGET');
  const dir = mkdtempSync(join(tmpdir(), 'detent-ssh-'));
  try {
    chmodSync(dir, 0o700);
    const known = join(dir, 'known_hosts');
    if (hostKey) writeFileSync(known, (port === 22 ? host : '[' + host + ']:' + port) + ' ' + hostKey + '\n', { mode: 0o600 });
    const baseOptions = ['ForwardAgent=no', 'ClearAllForwardings=yes', 'KbdInteractiveAuthentication=no',
      'ConnectTimeout=10', 'GlobalKnownHostsFile=/dev/null', 'UserKnownHostsFile=' + (hostKey ? known : '/dev/null'),
      'StrictHostKeyChecking=' + (hostKey ? 'yes' : 'no')];
    const sshArgs = ['-F', '/dev/null', ...(stdin !== undefined ? [] : ['-n'])];
    const env: NodeJS.ProcessEnv = {};
    if (useKey) {
      const keyFile = join(dir, 'id_key');
      writeFileSync(keyFile, privateKey!.endsWith('\n') ? privateKey! : privateKey! + '\n', { mode: 0o600 });
      const keyOptions = [...baseOptions, 'PreferredAuthentications=publickey', 'PubkeyAuthentication=yes',
        'PasswordAuthentication=no', 'IdentitiesOnly=yes'];
      if (passphrase) {
        const ask = join(dir, 'askpass.sh');
        writeFileSync(ask, '#!/bin/sh\nprintf "%s\\n" "$TEMP_CREDENTIAL"\n', { mode: 0o700 });
        Object.assign(env, { DISPLAY: 'detent:0', SSH_ASKPASS: ask, SSH_ASKPASS_REQUIRE: 'force', TEMP_CREDENTIAL: passphrase });
      } else {
        keyOptions.push('BatchMode=yes');
      }
      sshArgs.push('-i', keyFile, ...keyOptions.flatMap(o => ['-o', o]));
    } else {
      const ask = join(dir, 'askpass.sh');
      writeFileSync(ask, '#!/bin/sh\nprintf "%s\\n" "$TEMP_CREDENTIAL"\n', { mode: 0o700 });
      Object.assign(env, { DISPLAY: 'detent:0', SSH_ASKPASS: ask, SSH_ASKPASS_REQUIRE: 'force', TEMP_CREDENTIAL: password! });
      sshArgs.push(...[...baseOptions, 'PreferredAuthentications=password', 'PubkeyAuthentication=no',
        'NumberOfPasswordPrompts=1'].flatMap(o => ['-o', o]));
    }
    sshArgs.push('-p', String(port), '-l', username, host, command);
    const redactList = [password ?? '', privateKey ?? '', passphrase ?? ''];
    return await new Promise<{ exitCode: number; output: string }>((resolve, reject) => {
      const child = execFile('/usr/bin/ssh', sshArgs, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 20, env },
        (error, stdout, stderr) => {
          if (error && (typeof error.code !== 'number' || error.code === 255 || error.killed)) return reject(Error('SSH_UNCERTAIN'));
          resolve({ exitCode: Number(error?.code ?? 0), output: redactSecretsOnly(stdout + stderr, redactList) });
        });
      if (stdin !== undefined && child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(stdin);
      }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

export class SshExchangeCarrier {
  constructor(private readonly connection: ResolvedConnection, private readonly secrets: EphemeralSecretStore) {}
  async execute(req: {
    handle?: EphemeralSecretHandle; username?: string; targetHost?: string; targetId: string; operationId: string;
    effect: 'read' | 'write'; resourceType: string; command: string; stdin?: string | Uint8Array; timeoutMs: number;
  }) {
    const { envelope, sshRunner = execSsh } = this.connection;
    if (envelope.carrier !== 'ssh') throw Error('WRONG_CARRIER');
    const host = req.targetHost ?? envelope.host;
    const isStaticKey = envelope.auth?.kind === 'static-key';
    if (isStaticKey) {
      admitSshRequest(envelope, { ...req });
      const auth = this.connection.readAuth;
      const privateKey = auth?.privateKey;
      const username = auth?.username ?? req.username;
      const passphrase = auth?.passphrase;
      if (!privateKey || !username) throw Error('MISSING_SECRET');
      const result = await sshRunner({ ...envelope, host, username, privateKey, passphrase, command: req.command, stdin: req.stdin, timeoutMs: req.timeoutMs });
      if (!Number.isInteger(result.exitCode) || result.exitCode === 255) throw Error('SSH_UNCERTAIN');
      return { exitCode: result.exitCode, output: redactSecretsOnly(result.output,
        [username, privateKey, passphrase ?? '', ...this.connection.allSecrets]) };
    }
    if (!req.handle) throw Error('MISSING_SECRET');
    admitSshRequest(envelope, { ...req, issuerBinding: req.handle.issuerBinding });
    const { username, password, token } = this.secrets.consume(req.handle, { consumerBinding: envelope.binding,
      targetId: req.targetId, purpose: 'ssh-auth', operationId: req.operationId });
    if (!username || !password) throw Error('MISSING_SECRET');
    const result = await sshRunner({ ...envelope, host, username, password, command: req.command, stdin: req.stdin, timeoutMs: req.timeoutMs });
    if (!Number.isInteger(result.exitCode) || result.exitCode === 255) throw Error('SSH_UNCERTAIN');
    return { exitCode: result.exitCode, output: redactSecretsOnly(result.output,
      [username, password, token ?? '', ...this.connection.allSecrets]) };
  }
}
