import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { EphemeralSecretStore } from '../exchange/secrets.ts';
import { isPermittedKeyringOrigin, listServiceSummaries, loadKeyringFromEnv,
  mintEphemeralSshCredential, resolveKeyring } from '../keyring/index.ts';

const env = { READ_TOKEN: 'read-credential', WRITE_TOKEN: 'write-credential', EXTRA_KEY: 'another-secret' };
const http = { kind: 'http', id: 'api', origin: 'https://api.example.org', description: 'catalog',
  read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' }, write: { kind: 'header', headerName: 'X-Auth', valueEnv: 'WRITE_TOKEN' },
  secrets: { extra: 'EXTRA_KEY' } };
const git = { kind: 'git', id: 'git', origin: http.origin, level: 'restricted',
  readTokenEnv: 'READ_TOKEN', writeTokenEnv: 'WRITE_TOKEN' };

it('supports an empty host, inline JSON and an audience-filtered projection without credential metadata', () => {
  expect(loadKeyringFromEnv({}).size).toBe(0);
  const keyring = loadKeyringFromEnv({ ...env, DETENT_KEYRING: JSON.stringify({ services: [http, git] }) });
  expect(keyring.get('api')?.allSecrets).toEqual(expect.arrayContaining(Object.values(env)));
  expect(listServiceSummaries(keyring, 'public')).toEqual([]);
  expect(listServiceSummaries(keyring, 'internal')).toEqual([
    { id: 'api', origin: http.origin, description: 'catalog', kind: 'http', level: 'internal', canWrite: true },
  ]);
  const all = listServiceSummaries(keyring, 'restricted');
  expect(all).toHaveLength(2);
  for (const field of [...Object.keys(env), ...Object.values(env)]) expect(JSON.stringify(all)).not.toContain(field);
});

it('resolves PEM files and inline values from YAML without projecting paths', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-ring-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.yml'), ca = join(dir, 'ca.pem');
  writeFileSync(ca, 'certificate');
  writeFileSync(path, 'services:\n  - kind: http\n    id: api\n    origin: https://api.example.org\n    caEnv: CA_FILE\n' +
    '    tls: { certEnv: PUBLIC_CERT, keyEnv: CLIENT_KEY }\n');
  const registry = loadKeyringFromEnv({ DETENT_KEYRING_FILE: path, CA_FILE: ca, PUBLIC_CERT: 'cert', CLIENT_KEY: 'private' });
  expect(registry.get('api')).toMatchObject({ ca: 'certificate', tls: { key: 'private' }, allSecrets: ['private'] });
  expect(JSON.stringify(listServiceSummaries(registry, 'restricted'))).not.toContain(dir);
});

it('rejects invalid service boundaries, duplicate names and shared write credentials', () => {
  for (const services of [[http, http], [{ ...git, origin: 'https://alice@example.org' }],
    [{ kind: 'cli', id: 'cli', binary: 'relative' }], [{ ...http, level: 'unknown' }]]) {
    expect(() => resolveKeyring({ services }, env)).toThrow();
  }
  for (const service of [http, git]) {
    expect(() => resolveKeyring({ services: [service] }, { ...env, WRITE_TOKEN: env.READ_TOKEN })).toThrow('CREDENTIAL_REUSE');
    expect(() => resolveKeyring({ services: [service] }, {})).toThrow('MISSING_SECRET');
  }
  expect(isPermittedKeyringOrigin('http://example.org')).toBe(false);
  expect(isPermittedKeyringOrigin('http://example.org', { allowInsecureHttp: true })).toBe(true);
  expect(isPermittedKeyringOrigin('http://issuer.svc', { allowInsecureHttp: true })).toBe(true);
  expect(isPermittedKeyringOrigin('https://example.org/?key=value')).toBe(false);
});

it('defaults SSH requireHostKey to false and exposes access for SSH and CLI', () => {
  const sshKey = { SSH_KEY: 'private-key' };
  const registry = resolveKeyring({
    services: [
      { id: 'ssh-ro', kind: 'ssh', host: 'jump.local', access: 'read',
        auth: { kind: 'static-key', privateKeyEnv: 'SSH_KEY' } },
      { id: 'cli-rw', kind: 'cli', binary: '/usr/bin/echo' },
    ],
  }, sshKey);
  expect(registry.get('ssh-ro')?.canWrite).toBe(false);
  expect(registry.get('cli-rw')?.canWrite).toBe(true);
  expect(listServiceSummaries(registry, 'confidential')).toEqual([
    { id: 'ssh-ro', kind: 'ssh', level: 'confidential', canWrite: false, access: 'read', host: 'jump.local' },
    { id: 'cli-rw', kind: 'cli', level: 'internal', canWrite: true, access: 'write' },
  ]);
  expect(() => resolveKeyring({
    services: [{ id: 'ssh-strict', kind: 'ssh', host: 'jump.local', requireHostKey: true,
      auth: { kind: 'static-key', privateKeyEnv: 'SSH_KEY' } }],
  }, sshKey)).toThrow('HOST_KEY_REQUIRED');
});

it('mints a host-only credential for exactly one SSH consumer and one use', async () => {
  const services = [http, { id: 'jump', kind: 'ssh', host: 'jump.local', hostKey: 'ssh-ed25519 test',
    auth: { kind: 'http-minted-ephemeral', issuerServiceId: 'api', mintPath: '/tokens',
      bodyTemplate: { asset: '{assetId}', protocol: 'ssh' }, usernamePath: '/data/id',
      usernamePrefix: 'tmp-', passwordPaths: ['/missing', '/data/value'] } }];
  const registry = resolveKeyring({ services }, env, {
    fetch: async (url, init) => {
      expect(String(url)).toBe(http.origin + '/tokens');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ asset: '42', protocol: 'ssh' });
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + env.READ_TOKEN);
      return Response.json({ data: { id: 'abc', value: 'one-time-password' } });
    },
  });
  expect(listServiceSummaries(registry, 'confidential').find(s => s.id === 'jump'))
    .toMatchObject({ id: 'jump', requiredMintParams: ['assetId'] });
  expect(JSON.stringify(listServiceSummaries(registry, 'confidential'))).not.toContain('protocol');
  const store = new EphemeralSecretStore();
  const service = registry.get('jump')!;
  const handle = await mintEphemeralSshCredential(service, registry.get('api')!, { assetId: '42', protocol: 'other' }, store, 5000);
  expect(JSON.stringify(handle)).not.toContain('one-time-password');
  expect(service.allSecrets).not.toContain('one-time-password');
  expect(() => store.consume(handle, { ...handle, targetId: 'elsewhere' })).toThrow('SECRET_BINDING_MISMATCH');
  expect(store.consume(handle, handle)).toEqual({ username: 'tmp-abc', password: 'one-time-password' });
  expect(() => store.consume(handle, handle)).toThrow('SECRET_BINDING_MISMATCH');
});
