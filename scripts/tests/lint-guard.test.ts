import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { checkArchitecture, inspectSource } from '../lint-guard.js';

const ledger = 'clearinghouse/src/ledger.ts';
const agent = 'colleague/engineering/context.ts';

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

it('requires all four documents and scans production code across the three boundaries', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-'));
  function put(path: string, content: string) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  try {
    const docs = ['design.md', 'docs/CORE.md', 'docs/DESIGN_SYSTEM.md', 'AGENTS.md'];
    expect(checkArchitecture(root)).toHaveLength(4);
    for (const file of docs) put(file, '  \n');
    expect(checkArchitecture(root)).toHaveLength(4);
    for (const file of docs) put(file, '# Detent');
    put('executor/tests/fake.test.ts', 'class InMemoryStore {}');
    expect(checkArchitecture(root)).toEqual([]);
    for (const file of [agent, 'channels/gitlab/client.ts', 'executor/observe.ts', ledger])
      put(file, 'try {} catch {}');
    expect(checkArchitecture(root)).toHaveLength(4);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('keeps vendor vocabulary outside the executor and its protocol modules', () => {
  const file = 'executor/connectors/custom.ts';
  for (const word of ['JumpServer', 'jumpserver_v4', 'JMS', 'Helm', 'Ansible', 'KoKo', 'argo_cd', 'GitlabOps', 'gitlab_ops', 'Jenkins', 'Harbor', 'Feishu', 'Lark'])
    expect(inspectSource(file, '// ' + word)).toContain(file + ':1 vendor coupling in kernel');
  for (const path of ['exchange/http', 'adapters/schema', 'relay/store', 'connectors/registry', 'hub', 'plan', 'observe',
    'execution', 'proposals', 'service', 'change', 'seal', 'policy-eval']) {
    const file = 'executor/' + path + '.ts';
    expect(inspectSource(file, "const kind = 'GitHub'")).toContain(file + ':1 vendor coupling in pure kernel');
    expect(inspectSource(file, 'class GitLabObserver {}')).toContain(file + ':1 vendor coupling in pure kernel');
    expect(inspectSource(file, "const kind = 'adapter'; const helmet = true;")).toEqual([]);
  }
  expect(inspectSource('channels/gitlab/target.ts', "const kind = 'gitlab'")).toEqual([]);
});
