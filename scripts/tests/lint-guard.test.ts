import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { checkArchitecture, inspectKnipConfig, inspectSource } from '../lint-guard.js';

const ledger = 'clearinghouse/src/ledger.ts';
const agent = 'colleague/engineering/context.ts';

it('blocks the old audience API in the client, channels and executor', () => {
  for (const path of ['gitlab/src/client.ts', 'channels/im/main.ts', 'executor/observe.ts']) {
    for (const code of ['client.resolveAudience(1, topic)', 'class Client { resolveAudience() {} }',
      'const resolveAudience = () => "public"'])
      expect(inspectSource(path, code)).toContain(path + ':1 fail-open resolveAudience forbidden');
    expect(inspectSource(path, 'client.resolveWriteAudience(1, topic); // resolveAudience')).toEqual([]);
  }
});

it('requires an explicit artifact store on backend seals throughout production channels', () => {
  for (const path of ['channels/gitlab/delivery.ts', 'channels/im/main.ts', 'channels/executor.ts']) {
    for (const code of ['new Seals(undefined, key, { backend: store })', 'new Seals(dir, key, { backend })',
      'new api.Seals(dir, key, { "backend": db, nested: { artifactStore } } as const)',
      "new Seals(dir, key, { ['backend']: db, ...other })"])
      expect(inspectSource(path, code)).toContain(path + ':1 Seals with backend in channels requires artifactStore');
    for (const code of ['new Seals(dir, key)', 'new Seals(dir, key, { backend, artifactStore })',
      'new Seals(dir, key, { backend: store, "artifactStore": s.artifactStore })'])
      expect(inspectSource(path, code)).toEqual([]);
  }
  for (const path of ['channels/tests/fake.ts', 'channels/a.test.ts', 'executor/main.ts'])
    expect(inspectSource(path, 'new Seals(dir, key, { backend })')).toEqual([]);
});

it('keeps scheduling, network calls and domain vocabulary out of the ledger', () => {
  for (const code of ['setTimeout(fn, 5)', 'globalThis.setInterval(fn)', 'globalThis["setImmediate"](fn)',
    "import { setTimeout as delay } from 'node:timers/promises'", 'type DagEdge = {};', 'const nextStep = 1', 'fetch(url)'])
    expect(inspectSource(ledger, code)).toContain(ledger + ':1 active scheduling');
  for (const word of ['order', 'notification', 'membership', 'email', 'container', 'canary', 'jumpserver', 'Kafka'])
    expect(inspectSource(ledger, '// ' + word)).toContain(ledger + ':1 domain word');
  expect(inspectSource('clearinghouse/migrations/a.sql', 'CREATE TABLE orders (id INT)')).toHaveLength(1);
  expect(inspectSource(ledger, 'const query = "SELECT id FROM receipts ORDER BY id"')).toEqual([]);
});

it('distinguishes intent shortcuts from data validation', () => {
  for (const code of ['if (/发布|上线/.test(s)) run()', "new RegExp('deploy|restart')", 'router.test(userIntent)',
    'prompt.match(/foo/)', 'if (message.includes("回滚")) run()', 'if (text === "deploy") run()'])
    expect(inspectSource(agent, code).join()).toContain('intent routing');
  expect(inspectSource(agent, 'const digest = /^[a-f0-9]{64}$/.test(value); // deploy')).toEqual([]);
  expect(inspectSource(agent, 'const allowed = allowedOps.includes("rollback")')).toEqual([]);
});

it('rejects production fakes, empty handlers and unparseable code', () => {
  expect(inspectSource(agent, 'class InMemoryStore {}').join()).toContain('InMemory');
  for (const code of ['try {} catch {}', 'try {} catch (err) { /* skip */ ; }', 'p.catch(() => {})'])
    expect(inspectSource(agent, code).join()).toContain('empty catch');
  expect(inspectSource(agent, 'const = ;').join()).toContain('syntax');
  expect(inspectSource(agent, 'try { run() } catch (err) { throw err }')).toEqual([]);
});

it('requires all four documents, valid knip.json, and scans production code across the three boundaries', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-'));
  function put(path: string, content: string) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  try {
    const docs = ['design.md', 'docs/CORE.md', 'docs/DESIGN_SYSTEM.md', 'AGENTS.md'];
    expect(checkArchitecture(root)).toHaveLength(5);
    for (const file of docs) put(file, '  \n');
    expect(checkArchitecture(root)).toHaveLength(5);
    for (const file of docs) put(file, '# Detent');
    put('knip.json', JSON.stringify({ entry: ['executor/main.ts', 'channels/*/main.ts'] }));
    put('executor/tests/fake.test.ts', 'class InMemoryStore {}');
    expect(checkArchitecture(root)).toEqual([]);
    for (const file of [agent, 'channels/gitlab/client.ts', 'executor/observe.ts', ledger])
      put(file, 'try {} catch {}');
    expect(checkArchitecture(root)).toHaveLength(4);
    put('executor/tests/rogue.test.ts', "import { createTestDatabase } from '../../storage/tests/mysql-harness.js';");
    expect(checkArchitecture(root)).toContain('executor/tests/rogue.test.ts imports mysql-harness but is not named *.integration.test.ts');
    put('executor/tests/ok.integration.test.ts', "import { createTestDatabase } from '../../storage/tests/mysql-harness.js';");
    expect(checkArchitecture(root).filter(f => f.includes('ok.integration.test.ts'))).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('rejects library-barrel knip entries and cron-parser ignoreDependencies', () => {
  const valid = JSON.stringify({
    entry: [
      'channels/*/main.ts',
      'channels/im/main.ts',
      'executor/main.ts',
      'effects/src/kill-switch-server.ts',
      'runtime/src/runtime/main.ts',
      'scripts/*.ts',
      'scripts/apply-migrations.ts',
      'colleague/soul.ts',
      'colleague/engineering/*.ts',
    ],
    ignoreDependencies: ['@deepseek-ai/dsh-base'],
  });
  expect(inspectKnipConfig(valid)).toEqual([]);
  expect(inspectKnipConfig('{bad')).toEqual([expect.stringContaining('invalid JSON')]);
  expect(inspectKnipConfig(JSON.stringify({ entry: ['{clearinghouse,effects}/src/index.ts'] }))[0])
    .toContain('library barrel');
  expect(inspectKnipConfig(JSON.stringify({ entry: ['executor/index.ts'] }))[0])
    .toContain('library barrel');
  expect(inspectKnipConfig(JSON.stringify({ entry: ['channels/gitlab/index.ts'] }))[0])
    .toContain('library barrel');
  expect(inspectKnipConfig(JSON.stringify({ entry: ['runtime/src/helper/main.ts'] }))[0])
    .toContain('not an allowed process or dynamic Cordis entry');
  expect(inspectKnipConfig(JSON.stringify({ entry: ['executor/hub.ts'] }))[0])
    .toContain('not an allowed process or dynamic Cordis entry');
  expect(inspectKnipConfig(JSON.stringify({ entry: ['executor/main.ts'], ignoreDependencies: ['cron-parser'] }))[0])
    .toContain('cron-parser');
});

it('blocks detent-cas-v1 gateway coupling in channels and ALLOW_UNVERIFIED_RELOAD everywhere', () => {
  for (const code of [
    "import { gateway } from '../executor/connectors/target.ts';",
    "import { gateway as gw } from '../executor/connectors/target.ts';",
    "import * as target from '../executor/connectors/target.ts';",
    "const m = await import('../executor/connectors/target.ts');",
    "export { gateway } from '../executor/connectors/target.ts';",
    "const proto = 'detent-cas-v1';",
    "const bad = { contract: 'detent-cas-v1' };",
    'const msg = `mode: detent-cas-v1`;',
  ]) {
    expect(inspectSource('channels/executor.ts', code).join()).toContain('detent-cas-v1 gateway coupling');
  }
  expect(inspectSource('channels/gitlab/target.ts',
    "import { evidence, type Baseline } from '../../executor/connectors/target.ts';\n" +
    "export const b: Baseline = { contract: 'detent-cas-v1', version: '1', state: {}, stop: 's', stopVerified: true };")).toEqual([]);
  expect(inspectSource('executor/main.ts', "import { gateway } from './connectors/target.ts';").join())
    .toContain('detent-cas-v1 gateway coupling');
  for (const code of [
    'if (env.DETENT_HUB_ALLOW_UNVERIFIED_RELOAD !== "1") throw Error("pinned");',
    "if (env['ALLOW_UNVERIFIED_RELOAD']) run();",
    'const key = `${prefix}_ALLOW_UNVERIFIED_RELOAD`;',
  ]) {
    expect(inspectSource('channels/executor.ts', code).join()).toContain('ALLOW_UNVERIFIED_RELOAD');
    expect(inspectSource(agent, code).join()).toContain('ALLOW_UNVERIFIED_RELOAD');
  }
  expect(inspectSource('channels/executor.ts', '// Do not re-add ALLOW_UNVERIFIED_RELOAD or detent-cas-v1 gateway.')).toEqual([]);
});

it('rejects placeholder and stub markers without flagging legitimate prose', () => {
  for (const code of [
    '// TODO: wire real auth',
    '/* FIXME handle retry */',
    '// not implemented yet',
    '// placeholder implementation',
    '// placeholder: replace later',
    "throw new Error('Not implemented');",
    "export const status = 'placeholder';",
    "export const note = 'placeholder for future provider';",
    "export const msg = `TODO: finish`;",
  ]) {
    expect(inspectSource(agent, code).join()).toContain('placeholder/stub marker');
  }
  for (const code of [
    '// Pagination is not implemented by the upstream API.',
    '// Replace the template placeholder token with the escaped value.',
    "const text = 'This field is not implemented by the server.';",
    "const tmpl = 'Replace placeholder {{name}}';",
    '// placeholder text in UI inputs',
  ]) {
    expect(inspectSource(agent, code)).toEqual([]);
  }
});

it('keeps vendor vocabulary outside the executor and its protocol modules', () => {
  const file = 'executor/connectors/custom.ts';
  for (const word of ['JumpServer', 'jumpserver_v4', 'JMS', 'Helm', 'Ansible', 'KoKo', 'argo_cd', 'GitlabOps', 'gitlab_ops', 'Jenkins', 'Harbor', 'Feishu', 'Lark'])
    expect(inspectSource(file, '// ' + word)).toContain(file + ':1 vendor coupling in kernel');
  for (const path of ['exchange/http', 'adapters/schema', 'relay/store', 'connectors/registry', 'hub', 'adapters/runner', 'observe',
    'execution', 'proposals', 'service', 'change', 'seal', 'policy-eval']) {
    const file = 'executor/' + path + '.ts';
    expect(inspectSource(file, "const kind = 'GitHub'")).toContain(file + ':1 vendor coupling in pure kernel');
    expect(inspectSource(file, 'class GitLabObserver {}')).toContain(file + ':1 vendor coupling in pure kernel');
    expect(inspectSource(file, "const kind = 'adapter'; const helmet = true;")).toEqual([]);
  }
  for (const path of ['channels/engine.ts', 'channels/approvals.ts']) {
    expect(inspectSource(path, "const kind = 'gitlab'")).toContain(path + ':1 vendor coupling in shared channel layer');
    expect(inspectSource(path, "const kind = 'jumpserver'")).toContain(path + ':1 vendor coupling in shared channel layer');
    expect(inspectSource(path, "const kind = 'adapter'")).toEqual([]);
  }
  expect(inspectSource('channels/gitlab/target.ts', "const kind = 'gitlab'")).toEqual([]);
});

it('prevents removed DSLs from returning in source or preset files', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsl-guard-'));
  try {
    const paths = ['executor/a.ts', 'channels/b.js', 'colleague/a.mjs', 'runtime/c.ts', 'examples/hub-presets/adapters/a.mjs'];
    for (const id of ['evaluateExpr', '$fromStep', '$runtimeFact', '$concat', '$read', '$step', 'prepareComposite', 'evaluateDeclarativePolicy',
      'DeclarativePolicyRule', 'hubPlans', 'hubPolicies', 'prepare_plan', 'observe_plan'])
      for (const file of paths) expect(inspectSource(file, '// ' + id).join()).toContain('forbidden DSL');
    for (const file of ['x/hub/plans/p.json', 'adapters/api/read.yml', 'x/hub/policies/team/r.yaml',
      'adapters/cli/connections.example.json', 'x/hub/projects/app.yaml', 'adapters/api/test.mjs']) {
      const path = join(root, 'examples/hub-presets', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, file.endsWith('.mjs') ? 'evaluateExpr()' : '{}');
    }
    expect(checkArchitecture(root).filter(s => s.includes('forbidden DSL'))).toHaveLength(4);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
