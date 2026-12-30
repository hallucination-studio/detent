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
  hostKey?: string; requireHostKey?: boolean;
}) => Promise<{ exitCode: number; output: string; timedOut?: boolean }>;

const validHost = (host: string) => /^[\w.:][\w.:-]*$/.test(host);
const validUsername = (username: string | undefined): username is string =>
  typeof username === 'string' && username.length > 0 && !/[\s\0]/.test(username);

const execSsh: SshRunner = async args => {
  const { host, port, username, password, privateKey, passphrase, command, stdin, timeoutMs, hostKey } = args;
  if (args.requireHostKey && !hostKey) throw Error('HOST_KEY_REQUIRED');
  const useKey = Boolean(privateKey);
  if (stdin !== undefined) {
    const stdinBytes = typeof stdin === 'string' ? Buffer.byteLength(stdin) : stdin.byteLength;
    if (stdinBytes > MAX_SSH_STDIN_BYTES) throw Error('INVALID_SSH_INPUT');
  }
  if (!validHost(host) || !validUsername(username) ||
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
    return await new Promise<{ exitCode: number; output: string; timedOut?: boolean }>((resolve, reject) => {
      const child = execFile('/usr/bin/ssh', sshArgs, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 20, env },
        (error, stdout, stderr) => {
          if (error && child.pid === undefined) {
            return reject(Error(redactSecretsOnly(error.message, redactList)));
          }
          const timedOut = Boolean(error?.killed);
          const exitCode = !error ? 0 : !timedOut && !error.signal && typeof error.code === 'number' ? error.code : -1;
          const raw = (stdout ?? '') + (stderr ?? '') + (timedOut ? '\n[timed out]' : '');
          resolve({ exitCode, output: redactSecretsOnly(raw, redactList), ...(timedOut && { timedOut: true }) });
        });
      if (stdin !== undefined && child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(stdin);
      }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

type SshRequest = Extract<GatewayActionRequest, { carrier: 'ssh' }>;

export function validateSshRequest(s: Service<'ssh'>, req: SshRequest) {
  const host = s.auth.kind === 'http-minted-ephemeral' ? s.host : (req.targetHost ?? s.host);
  if (!validHost(host)) throw Error('HOST_DENIED');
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
  if (!validUsername(username) || (!s.privateKey && !password))
    throw Error('INVALID_IDENTITY');
  await beforeSend?.();
  let result: Awaited<ReturnType<SshRunner>>;
  try {
    result = await (s.sshRunner ?? execSsh)({ host, port: s.port, username, password, privateKey: s.privateKey,
      passphrase: s.passphrase, hostKey: s.hostKey, requireHostKey: s.requireHostKey,
      command: req.command, stdin: req.stdin, timeoutMs: s.defaultTimeoutMs ?? 30000 });
  } catch (error) {
    throw Error(redactSecretsOnly(error instanceof Error ? error.message : 'SSH_FAILED', s.allSecrets));
  }
  const exitCode = Number.isInteger(result.exitCode) ? result.exitCode : -1;
  return { exitCode, output: redactSecretsOnly(result.output ?? '', s.allSecrets),
    ...(result.timedOut !== undefined && { timedOut: result.timedOut }) };
}
