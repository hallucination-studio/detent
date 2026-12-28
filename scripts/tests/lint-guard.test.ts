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

it('LG-1 rejects sticky regexes and slice-based JSON scraping in generators', () => {
  const sticky = 'const token = /[a-z]+/iy';
  const generators = ['function* scan() { yield JSON.parse(buf.slice(0, 5)) }',
    'const scan = async function* () { yield JSON["parse"](buf.substring(0, 5)) }'];
  for (const path of [gateway, colleague, 'gitlab/src/client.ts', 'channels/im/main.ts']) {
    expect(inspectSource(path, '// lexer\n' + sticky)).toEqual([path + ':2 sticky regex lexer forbidden; use an established AST parser']);
    for (const code of generators)
      expect(inspectSource(path, code)).toEqual([path + ':1 stream JSON brace scraper forbidden']);
    expect(inspectSource(path, [
      '// /foo/y', 'const label = "/foo/y JSON.parse(buf)";', 'text.match(/release|deploy/);',
      'function* tasks() { const cfg = JSON.parse(buf); yield* cfg.tasks; }',
      'function* scan() { yield obj.parse(buf.slice(0, 1)); yield () => JSON.parse(buf.slice(0, 1)); }', 'JSON.parse(buf)',
    ].join('\n'))).toEqual([]);
  }
  for (const path of ['storage/src/mysql.ts', 'gitlab/tools/check.ts', 'colleague/tests/demo.ts', 'executor/a.test.ts'])
    expect(inspectSource(path, sticky + '; ' + generators[0])).toEqual([]);
});

it('LG-2 detects negated dash prefix checks in executor find callbacks only', () => {
  for (const code of ['argv.find(x => !x.startsWith("-"))',
    'argv.find(x => !(x.startsWith("-") || x === ""))',
    'argv["find"](function (x) { return x.length && !x?.startsWith("-") })']) {
    expect(inspectSource('executor/lab/cli.mjs', code).join()).toContain('flag-blind subcommand');
    for (const path of [colleague, 'channels/cli.ts', 'executor/__tests__/cli.ts'])
      expect(inspectSource(path, code)).toEqual([]);
  }
  for (const code of ['argv.find(x => x.startsWith("-"))', 'argv.find(x => !x.startsWith("--"))',
    'argv.filter(x => !x.startsWith("-"))', 'find(x => !x.startsWith("-"))',
    'argv.find(x => x === command, !x.startsWith("-"))', 'argv.find(x => x); !x.startsWith("-")'])
    expect(inspectSource(gateway, code)).toEqual([]);
});

it('LG-3 distinguishes a CJK-blind split from Unicode validation and segmentation', () => {
  const split = 'query.split(/[^\\p{L}\\p{N}]+/gu)';
  for (const path of [colleague, gateway, 'channels/search.ts']) {
    expect(inspectSource(path, split).join()).toContain('CJK-blind \\p{L} split tokenizer forbidden');
    for (const code of ['query.match(/[^\\p{L}]/u)', 'query.split(/\\s+/)', 'query.split("words")',
      'new Intl.Segmenter("zh").segment(query)', '// ' + split])
      expect(inspectSource(path, code)).toEqual([]);
  }
  for (const path of ['gitlab/src/search.ts', 'channels/search.spec.js', 'runtime/src/search.ts'])
    expect(inspectSource(path, split)).toEqual([]);
});

it('LG-4 flags only credential regexes inside direct Object.entries filters', () => {
  for (const path of [gateway, 'gitlab/src/redact.ts', 'channels/im/main.ts']) {
    for (const code of ['Object.entries(obj).filter(([k]) => !/password/i.test(k))',
      'Object["entries"](obj).filter(function ([k]) { return !/SECRET/.test(k) })',
      'Object.entries(obj).filter(([k]) => !/token/i.test(k))',
      'Object.entries(obj).filter(([k]) => !/api_key/i.test(k))',
      'Object.entries(obj).filter(([k]) => !/token|passphrase/.test(k))',
      ...['passwd', 'passphrase', 'api-key', 'apiKey', 'private_key', 'private-key', 'credential', 'cookie', 'authorization']
        .map(key => 'Object.entries(obj).filter(([k]) => !/' + key + '/i.test(k))')])
      expect(inspectSource(path, code).join()).toContain('silent credential key deletion');
    for (const code of ['Object.entries(obj).map(([k,v]) => [k, /secret/.test(k) ? "[redacted]" : v])',
      'Object.entries(obj).filter(([k]) => /release|deploy/.test(k)); /password/.test(k)',
      'Object.entries(obj).filter(([k]) => k !== "secret")', 'rows.filter(k => /secret/.test(k))',
      'Object.entries(obj).slice().filter(k => /secret/.test(k))', 'Object.entries(obj).filter(Boolean, /secret/)'])
      expect(inspectSource(path, code)).toEqual([]);
  }
  for (const path of [colleague, 'executor/gateway/scrub.test.ts'])
    expect(inspectSource(path, 'Object.entries(obj).filter(k => /secret/.test(k))')).toEqual([]);
});

it('LG-5 confines English message matching to catches in the designated layers', () => {
  const caught = (expression: string) => 'try { run() } catch (e) { if (' + expression + ') recover() }';
  for (const path of [gateway, 'executor/lab/session.ts', colleague, 'channels/im/main.ts']) {
    for (const expression of ['e.message === "already owned by an active write handle"',
      '"not found" !== e["message"]', 'e.message.includes("not found")', 'e.message.startsWith("already owned")',
      'e.message.includes(`not found`)', 'e.message === `session "${id}" not found`',
      `e.message !== 'session "' + id + '" not found'`, '(e as Error).message === "not found"'])
      expect(inspectSource(path, caught(expression)).join()).toContain('raw English error.message matching');
    for (const expression of ['e.message === "SESSION_NOT_FOUND"', 'e.message.startsWith("INVALID_")',
      'e.code === "not found"', 'message.includes("not found")', 'e.message === "未找到会话"',
      'e.message.includes("deploy")', 'e.message === code && label === "not found"'])
      expect(inspectSource(path, caught(expression))).toEqual([]);
    expect(inspectSource(path, caught('e.code') + '; e.message === "not found"')).toEqual([]);
    for (const code of ["run().catch(e => e.message.includes('not found'))",
      'run()["catch"](function (e) { return e.message !== `session ${id} not found` })',
      'run().catch(e => queue(() => e.message.startsWith("already owned")))'])
      expect(inspectSource(path, code).join()).toContain('raw English error.message matching');
    for (const code of ['run().catch(e => e.message === `NOT_FOUND`); e.message.includes("not found")',
      'run().then(e => e.message === "not found")', 'run().catch(e => log(`not found`, e.message))'])
      expect(inspectSource(path, code)).toEqual([]);
  }
  for (const path of ['gitlab/src/client.ts', 'executor/keyring/auth.ts', 'channels/engine.test.ts'])
    expect(inspectSource(path, caught('e.message.includes("not found")'))).toEqual([]);
});

it('LG-6 rejects raw repository comparisons only in gateway production code', () => {
  for (const code of ['String(req.repo) === hubId', 'slug !== String(req["repo"])',
    "req.repo === 'group/hub'", 'req.repo !== hubRepo', 'hubRepo === req?.repo',
    'String(a.id) === b.repo', 'a[repo] === b.repo',
    'a.repo === b.repo', 'a?.repo !== b["repo"]', 'String(a.repo) === String(b.repo)']) {
    expect(inspectSource(gateway, code).join()).toContain('raw .repo equality forbidden');
    for (const path of ['executor/lab/git.ts', 'executor/gateway/git.test.ts', 'e2e/cases/release.ts'])
      expect(inspectSource(path, code)).toEqual([]);
  }
  for (const code of ['matchesRepoIdentity(a.repo, b.repo)', 'a.repo !== undefined', 'req.repo !== undefined',
    'req.repo === null', 'null !== req.repo', 'void 0 === req["repo"]', 'undefined === req?.repo',
    'a[repo] === hubRepo', 'const description = "String(a.repo) === b.repo"'])
    expect(inspectSource(gateway, code)).toEqual([]);
});

it('LG-6 catches E2E spoilers in strings and template elements, including case fixtures', () => {
  for (const phrase of ['Use numeric repo IDs', 'without registering a CI watch',
    'Do not submit a merge_mr approval card', 'grouped by status and items > 64',
    'single-page and multi-page', 'independently read live /healthz via order_k8s_http']) {
    for (const code of ['issue("' + phrase + '")', 'issue(`${version} ' + phrase.toUpperCase() + '`)']) {
      for (const path of ['e2e/cases/order.ts', 'e2e/cases/example.test.ts'])
        expect(inspectSource(path, code)).toEqual([path + ':1 E2E prompt crutch or answer spoiler forbidden']);
      expect(inspectSource('e2e/harness/verifier.ts', code)).toEqual([]);
    }
    expect(inspectSource('e2e/cases/order.ts', '// ' + phrase + '\nissue("Verify production health")')).toEqual([]);
  }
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
