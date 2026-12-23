import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactSecretsOnly } from '../connectors/types.ts';
import type { GatewayActionRequest } from '../contracts.ts';
import type { Service } from '../keyring/index.ts';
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
      command.includes('\0')) throw Error('INVALID_SSH_TARGET');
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
        child.stdin.on('error', () => reject(Error('SSH_UNCERTAIN')));
        child.stdin.end(stdin);
      }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

type SshRequest = Extract<GatewayActionRequest, { carrier: 'ssh' }>;

export function validateSshRequest(s: Service<'ssh'>, req: SshRequest) {
  const host = req.targetHost ?? s.host;
  if (host !== s.host && !s.allowedHosts?.includes(host) || !/^[\w.:][\w.:-]*$/.test(host))
    throw Error('HOST_DENIED');
  if (s.requireHostKey && !s.hostKey || /[\r\n\0]/.test(s.hostKey ?? '')) throw Error('HOST_KEY_REQUIRED');
  if (!req.command.trim() || req.command.includes('\0')) throw Error('INVALID_COMMAND');
  return host;
}

export async function executeSsh(s: Service<'ssh'>, req: SshRequest, secrets: EphemeralSecretStore,
  handle?: EphemeralSecretHandle, beforeSend?: () => Promise<void>) {
  const host = validateSshRequest(s, req);
  let username = s.username ?? req.account;
  let password: string | undefined;
  if (s.auth.kind === 'http-minted-ephemeral') {
    if (!handle || handle.issuerBinding !== s.auth.issuerServiceId) throw Error('INVALID_ISSUER');
    ({ username, password } = secrets.consume(handle, { consumerBinding: s.id, targetId: host,
      purpose: 'ssh-auth', operationId: 'ssh' }));
  }
  const validUser = s.usernamePattern ? new RegExp(s.usernamePattern) : /^[\w.][\w.=-]{0,255}$/;
  if (!username || /[\s\0]/.test(username) || !validUser.test(username) || (!s.privateKey && !password))
    throw Error('INVALID_IDENTITY');
  await beforeSend?.();
  const result = await (s.sshRunner ?? execSsh)({ host, port: s.port, username, password, privateKey: s.privateKey,
    passphrase: s.passphrase, hostKey: s.hostKey, requireHostKey: s.requireHostKey, usernamePattern: s.usernamePattern,
    command: req.command, stdin: req.stdin, timeoutMs: s.defaultTimeoutMs ?? 30000 });
  if (!Number.isInteger(result.exitCode) || result.exitCode === 255) throw Error('SSH_UNCERTAIN');
  return { exitCode: result.exitCode, output: redactSecretsOnly(result.output, s.allSecrets) };
}
