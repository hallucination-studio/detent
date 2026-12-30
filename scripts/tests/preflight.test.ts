import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runPreflight } from '../preflight.js';

it('passes with supported Node when keyring and DB are not configured', async () => {
  const report = await runPreflight({}, { env: {}, nodeVersion: '24.22.3' });
  expect(report.ok).toBe(true);
  expect(report.checks).toMatchObject([
    { name: 'node', status: 'ok', code: 'SUPPORTED' },
    { name: 'keyring', status: 'ok', code: 'NOT_CONFIGURED' },
    { name: 'mysql.control', status: 'ok', code: 'NOT_CONFIGURED' },
    { name: 'mysql.clearinghouse', status: 'ok', code: 'NOT_CONFIGURED' },
    { name: 'mysql.kill_switch', status: 'ok', code: 'NOT_CONFIGURED' },
  ]);
});

it('rejects unsupported Node versions', async () => {
  for (const version of ['20.18.0', '22.12.0', '24.22.2', '25.0.0', '26.13.0', 'invalid']) {
    const report = await runPreflight({}, { env: {}, nodeVersion: version });
    expect(report.ok).toBe(false);
    expect(report.checks[0]).toMatchObject({ name: 'node', status: 'fail', code: 'UNSUPPORTED_NODE_VERSION' });
  }
  for (const version of ['24.22.3', '24.23.0', '26.13.1', '27.0.0']) {
    const report = await runPreflight({}, { env: {}, nodeVersion: version });
    expect(report.checks[0]).toMatchObject({ name: 'node', status: 'ok', code: 'SUPPORTED' });
  }
});

it('validates inline JSON and YAML file keyrings without leaking raw input', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-'));
  try {
    const file = join(dir, 'services.yaml');
    writeFileSync(file, 'services:\n  - {kind: http, id: ci, origin: https://ci.example}\n');
    expect((await runPreflight({}, { env: { DETENT_KEYRING_FILE: file }, nodeVersion: '24.22.3' })).ok).toBe(true);

    const valid = JSON.stringify({ services: [{ kind: 'git', id: 'code', origin: 'https://code.example' }] });
    const inlineOk = await runPreflight({}, { env: { DETENT_KEYRING: valid }, nodeVersion: '24.22.3' });
    expect(inlineOk.ok).toBe(true);
    expect(inlineOk.checks.find(c => c.name === 'keyring')).toMatchObject({ status: 'ok', code: 'KEYRING_VALID' });

    const service = { id: 's', kind: 'http', origin: 'https://service.example' };
    for (const env of [
      { DETENT_KEYRING: 'private-malformed' },
      { DETENT_KEYRING_FILE: '/missing/private-file' },
      { DETENT_KEYRING: valid, DETENT_KEYRING_FILE: file },
      { DETENT_KEYRING: '{"services":[{"token":"private-value"}]}' },
      { DETENT_KEYRING: JSON.stringify({ services: [service, service] }) },
    ]) {
      const report = await runPreflight({}, { env, nodeVersion: '24.22.3' });
      expect(report.ok).toBe(false);
      expect(report.checks.find(c => c.name === 'keyring')).toMatchObject({ status: 'fail', code: 'INVALID_KEYRING' });
      expect(JSON.stringify(report)).not.toContain('private-');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('validates configured DB host/user/database without TLS, password or legacy env veto', async () => {
  const baseEnv: NodeJS.ProcessEnv = {
    MYSQL_HOST: 'localhost',
    MYSQL_USER: 'tester',
    MYSQL_DATABASE: 'detent_test',
    DETENT_CARD_KEY: 'legacy-ignored',
    DETENT_CHANGE_KEY: 'legacy-ignored',
    DETENT_TARGETS: 'legacy-ignored',
  };
  const ok = await runPreflight({}, { env: baseEnv, nodeVersion: '24.22.3' });
  expect(ok.ok).toBe(true);
  expect(ok.checks.filter(c => c.name.startsWith('mysql.')).every(c => c.status === 'ok' && c.code === 'CONFIGURED')).toBe(true);

  const partial = await runPreflight({}, {
    env: { MYSQL_HOST: 'localhost', MYSQL_USER: 'tester' },
    nodeVersion: '24.22.3',
  });
  expect(partial.ok).toBe(false);
  expect(partial.checks.filter(c => c.status === 'fail').map(c => c.name))
    .toEqual(['mysql.control', 'mysql.clearinghouse', 'mysql.kill_switch']);

  const roleOverride = await runPreflight({}, {
    env: {
      DETENT_CONTROL_MYSQL_HOST: 'db.internal',
      DETENT_CONTROL_MYSQL_USER: 'ctl',
      DETENT_CONTROL_MYSQL_DATABASE: '',
    },
    nodeVersion: '24.22.3',
  });
  expect(roleOverride.ok).toBe(false);
  expect(roleOverride.checks.filter(c => c.status === 'fail').map(c => c.name)).toEqual(['mysql.control']);
});
