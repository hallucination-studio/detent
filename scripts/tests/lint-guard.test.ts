import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { checkArchitecture, inspectKnipConfig, inspectSource } from '../lint-guard.js';

const ledger = 'clearinghouse/src/ledger.ts';
const gateway = 'executor/gateway/classifier.ts';
const colleague = 'colleague/engineering/context.ts';
const sharedChannels = ['channels/engine.ts', 'channels/approvals.ts'];

it('keeps the ledger passive, including aliased imports and computed access', () => {
  for (const code of [
    'setTimeout(fn, 5)', 'globalThis.setInterval(fn)', 'globalThis["setImmediate"](fn)',
    "import { setTimeout as delay } from 'node:timers/promises'",
  ]) expect(inspectSource(ledger, code)).toContain(ledger + ':1 active scheduling');
  for (const code of [
    "import http from 'node:http'", "await import('node:https')", "require('node:net')",
    "export { spawn } from 'node:child_process'", 'fetch (url)', 'globalThis.fetch(url)',
  ]) expect(inspectSource(ledger, code).join()).toContain('network or process access');
  for (const name of ['GitLab', 'GitHub', 'JumpServer', 'KoKo', 'ArgoCD', 'helm', 'ansible', 'order_api']) {
    expect(inspectSource(ledger, 'const ' + name + 'Client = null').join()).toContain('vendor coupling');
    expect(inspectSource('clearinghouse/migrations/001_init.sql', 'CREATE TABLE ' + name + '_jobs (id INT)'))
      .toHaveLength(1);
  }
  expect(inspectSource(ledger, 'const fetchCount = 1; const query = "SELECT * FROM orders ORDER BY id"')).toEqual([]);
  expect(inspectSource('clearinghouse/migrations/001_init.sql', 'CREATE TABLE workflow (id INT)')).toEqual([]);
});

it('keeps shared channels vendor neutral and permits Git providers in the gateway', () => {
  for (const path of [gateway, ...sharedChannels]) {
    for (const code of [
      'const project = "order_api"', 'class JumpServerClient {}', 'const argoCD = 1', 'let JenkinsRunner',
      'const repo = `harbor`', 'import { read } from "./helm.ts"', 'if (/ansible/.test(s)) run()',
    ]) expect(inspectSource(path, code).join()).toContain('vendor coupling');
    expect(inspectSource(path, 'const helmet = true; // JumpServer and GitLab are examples')).toEqual([]);
  }
  for (const code of ['const provider = "gitlab"', 'class GitHubClient {}', 'const kind = "gitlab_pipeline"']) {
    for (const path of sharedChannels) expect(inspectSource(path, code).join()).toContain('shared channel');
    expect(inspectSource(gateway, code)).toEqual([]);
  }
  expect(inspectSource('channels/gitlab/main.ts', "const provider = 'gitlab'")).toEqual([]);
  expect(inspectSource('executor/keyring/auth.ts', 'class JumpServerClient {}')).toEqual([]);
});

it('allows ordinary prose, YAML keys, engineering vocabulary and data validation', () => {
  const code = [
    '// workflow, steps, rules, variables, container, deployment, intent, email, canary, 发布',
    'const workflow = { rules: [], variables: {}, steps: ["deploy", "release", "rollback"] };',
    'const yaml = `rules:\\nvariables:\\nsteps:\\n  - deploy`;',
    'if (message.includes("deploy") || intent === "restart") run()',
    'const token = text.match(/release|deploy/); new RegExp("deploy").test(prompt)',
    'const nextStep = $input; const $read = $fromStep; const scheduler = "rooms/todo.json"',
  ].join('\n');
  for (const path of [ledger, gateway, ...sharedChannels, colleague, 'runtime/src/runtime/main.ts'])
    expect(inspectSource(path, code)).toEqual([]);
});

it('rejects fail-open bindings in production, leaving test doubles and comments alone', () => {
  for (const path of ['gitlab/src/client.ts', 'channels/im/main.ts', 'executor/service.ts', 'executor/lab/detent-cli.mjs']) {
    for (const code of ['client.resolveAudience()', 'class Client { resolveAudience() {} }', 'client["resolveAudience"]()'])
      expect(inspectSource(path, code)).toContain(path + ':1 fail-open resolveAudience forbidden');
    for (const code of ['env.DETENT_HUB_ALLOW_UNVERIFIED_RELOAD', 'env["ALLOW_UNVERIFIED_RELOAD"]',
      'const key = `${prefix}_ALLOW_UNVERIFIED_RELOAD`'])
      expect(inspectSource(path, code).join()).toContain('ALLOW_UNVERIFIED_RELOAD');
    expect(inspectSource(path, 'class InMemoryStore {}').join()).toContain('InMemory');
    expect(inspectSource(path, 'client.resolveWriteAudience(); // resolveAudience ALLOW_UNVERIFIED_RELOAD')).toEqual([]);
  }
  for (const path of ['executor/tests/fake.ts', 'channels/a.test.ts', 'gitlab/src/a.spec.js', 'scripts/demo.ts'])
    expect(inspectSource(path, 'new InMemoryStore().resolveAudience(env.ALLOW_UNVERIFIED_RELOAD)')).toEqual([]);
});

it('keeps raw credentials out of colleague while allowing session relay variables', () => {
  for (const name of ['GITLAB_WRITE_TOKEN', 'GITLAB_READ_TOKEN', 'MYSQL_PASSWORD', 'DETENT_CONTROL_MYSQL_USER',
    'DETENT_KEYRING', 'DETENT_KEYRING_FILE', 'JMS_SECRET', 'API_KEY', 'DEEPSEEK_API_KEY']) {
    for (const code of ['process.env.' + name, 'process["env"]?.["' + name + '"]',
      'const { ' + name + ': secret } = process.env', '({ ' + name + ' } = (process.env))']) {
      expect(inspectSource(colleague, code).join()).toContain('raw credential');
      expect(inspectSource('executor/keyring/host.ts', code)).toEqual([]);
    }
  }
  expect(inspectSource(colleague, '(process.env as NodeJS.ProcessEnv)!.API_KEY').join()).toContain('raw credential');
  expect(inspectSource(colleague, 'process.env.DETENT_GATEWAY_TOKEN; process.env.DETENT_GATEWAY_URL; ' +
    'const label = "process.env.MYSQL_HOST"; obj.API_KEY')).toEqual([]);
});

it('checks syntax, catch bodies and line numbers for JS and TS, including tests', () => {
  for (const path of ['scripts/cli.ts', 'sample.js', 'sample.mjs', 'executor/tests/demo.test.ts']) {
    expect(inspectSource(path, 'const = ;').join()).toContain('syntax');
    for (const code of ['try { run() } catch { }', 'try { run() } catch (e) { /* skip */ ; }',
      'p.catch(() => {})', "p['catch'](function () {})"])
      expect(inspectSource(path, '// first line\n' + code)).toContain(path + ':2 empty catch');
    expect(inspectSource(path, 'try { run() } catch (err) { throw err }')).toEqual([]);
  }
});

it('distinguishes unfinished code markers from upstream limitations and ordinary template prose', () => {
  const markers = [/TODO/.source, /FIXME/.source, /placeholder/.source, /not implemented/.source];
  for (const marker of markers) {
    for (const code of ['// ' + marker, '/* ' + marker + ' */', 'throw Error("' + marker + '")', 'const msg = `' + marker + '`'])
      expect(inspectSource(colleague, code).join()).toContain('stub marker');
  }
  expect(inspectSource(colleague, '// Not implemented by X, but ' + markers[3]).join()).toContain('stub marker');
  for (const code of ['// Pagination is not implemented by the upstream API.',
    "const text = 'Not implemented by the server.';", '// Replace the template placeholder token.',
    'const placeholderText = "Replace placeholder {{name}}"'])
    expect(inspectSource(colleague, code)).toEqual([]);
});

it('accepts only process, Lab and dynamic Cordis entries in knip', () => {
  const entry = ['channels/*/main.ts', 'channels/im/main.ts', 'executor/main.ts', 'effects/src/kill-switch-server.ts',
    'runtime/src/runtime/main.ts', 'scripts/*.ts', 'scripts/preflight.ts', 'colleague/soul.ts',
    'colleague/engineering/*.ts', 'executor/lab/detent-cli.mjs'];
  expect(inspectKnipConfig(JSON.stringify({ entry, ignoreDependencies: ['@deepseek-ai/dsh-base'] }))).toEqual([]);
  for (const raw of ['{bad', 'null', '[]', '{}', '{"entry":[1]}', '{"entry":[],"ignoreDependencies":false}'])
    expect(inspectKnipConfig(raw)).toHaveLength(1);
  for (const path of ['scripts/index.ts', 'executor/index.ts', 'colleague/engineering/index.ts'])
    expect(inspectKnipConfig(JSON.stringify({ entry: [path] })).join()).toContain('library barrel');
  for (const path of ['executor/lab/other.mjs', 'runtime/src/helper/main.ts', 'executor/service.ts'])
    expect(inspectKnipConfig(JSON.stringify({ entry: [path] })).join()).toContain('not an allowed');
  expect(inspectKnipConfig(JSON.stringify({ entry, ignoreDependencies: ['cron-parser'] })).join()).toContain('cron-parser');
});

it('checks required docs, knip, all source extensions and MySQL test separation', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-'));
  function put(path: string, content: string) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  try {
    expect(checkArchitecture(root)).toHaveLength(5);
    for (const file of ['design.md', 'docs/CORE.md', 'docs/DESIGN_SYSTEM.md', 'AGENTS.md']) put(file, '# Detent');
    put('knip.json', JSON.stringify({ entry: ['executor/main.ts'] }));
    put('executor/tests/fake.test.ts', 'class InMemoryStore {}');
    const harness = "import '../../storage/tests/mysql-harness.js';";
    put('executor/tests/ok.integration.test.ts', harness);
    put('node_modules/sample/index.js', 'invalid syntax');
    expect(checkArchitecture(root)).toEqual([]);
    for (const file of ['executor/lab/detent-cli.mjs', 'channels/example.js', 'scripts/run.cts', 'vitest.config.ts'])
      put(file, 'try { run() } catch { }');
    put('executor/tests/rogue.test.ts', harness);
    const errors = checkArchitecture(root);
    expect(errors.filter(msg => msg.includes('empty catch'))).toHaveLength(4);
    expect(errors).toContain('executor/tests/rogue.test.ts imports mysql-harness but is not named *.integration.test.ts');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
