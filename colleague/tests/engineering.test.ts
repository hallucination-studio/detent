import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { expect, it } from 'vitest';
import { evidenceCommands, invokesDetentCli, Review } from '../engineering/completion.ts';
import { Experiences, tokenizeExperienceText } from '../engineering/learning.ts';
import { installProfile } from '../profile.ts';
import { isSafeSkillRelPath, stageHubSkills } from '../../executor/lab/skills.ts';

it('uses shell syntax to separate assertions from browsing, redirect bodies and arguments', () => {
  for (const command of ["cat <<'EOF'\nnpm test\nEOF", '(cd sub && git status)', 'git diff', '/bin/git "branch"',
    'grep test README', 'rg PASS out.log', "echo 'npm test; detent status'", 'mkdir sub && sleep 1', 'npm test && ('])
    expect(evidenceCommands(command), command).toEqual([]);
  for (const command of ['(cd sub && npm test)', 'diff expected actual', 'git diff --exit-code', 'git diff --check',
    "git diff '--quiet'", 'rg -q PASS out.log', 'grep --count PASS out.log', 'cat a | grep b',
    'if true; then { npm test; }; fi', 'for f in a; do diff a "$f"; done'])
    expect(evidenceCommands(command), command).not.toHaveLength(0);
  expect(invokesDetentCli(undefined)).toBe(true);
  expect(invokesDetentCli("cat <<'EOF'\ndetent status\nEOF")).toBe(false);
  expect(invokesDetentCli("echo 'detent status'")).toBe(false);
  expect(invokesDetentCli("(cd dir && '/bin/detent' status) | jq .")).toBe(true);
});

it('recognizes wrapped executables without treating lookups, option values or browsing as verification', () => {
  for (const command of ['env detent status D-1234ABCD', 'command -p detent http svc GET /',
    'env -i -u VAR KEY=VAL /bin/detent status', 'nice -n 5 nohup env -- KEY=VAL detent status',
    'time detent status', '/usr/bin/time -f "%e" detent status'])
    expect(invokesDetentCli(command), command).toBe(true);
  for (const command of ['command -v detent', 'env -u detent cat receipt.json', 'env PATH=detent git status',
    'nice -n 5 nohup echo detent', 'command -p git diff']) {
    expect(invokesDetentCli(command), command).toBe(false);
    expect(evidenceCommands(command), command).toEqual([]);
  }
  expect(evidenceCommands('env -i nice -n 1 git diff --check')).toHaveLength(1);
});

it('segments non-ASCII words beyond CJK', () => {
  expect(tokenizeExperienceText('Ошибка café Δοκιμή مشكلة')).toEqual(
    expect.arrayContaining(['ошибка', 'café', 'δοκιμή', 'مشكلة']));
});

it('retrieves CJK compounds without falling back to unrelated recent notes', () => {
  const root = mkdtempSync(join(tmpdir(), 'detent-cjk-'));
  try {
    const store = new Experiences(root);
    const basis = { session: 's', source: 'bash', callId: 'c', at: new Date().toISOString() };
    const fields = { scope: 'ops', discriminatingChecks: ['检查'], counterexamples: ['对照'] };
    store.record({ ...fields, id: 'download', title: '大文件下载超时与网关缓冲检查', pattern: '排查代理限制' }, basis);
    store.record({ ...fields, id: 'dns', title: '域名解析异常', pattern: '检查缓存' }, basis);
    store.record({ ...fields, id: 'connection', title: 'Ошибка соединения', pattern: 'таймаут' }, basis);
    expect(store.search('ошибка', () => true).map(n => n.id)).toEqual(['connection']);
    const query = '昨晚发版后大文件又下载不了了';
    expect(store.search(query, () => true).map(n => n.id)).toEqual(['download']);
    const text = store.context(Date.now(), query, { fallbackRecent: false });
    expect(text).toContain('大文件下载超时与网关缓冲检查');
    expect(text).not.toContain('域名解析异常');
    expect(tokenizeExperienceText('Order_API order_api')).toEqual(['order_api', 'order', 'api']);
    expect(tokenizeExperienceText('停采和发版账本')).toEqual(expect.arrayContaining(['停采', '发版', '账本']));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('ignores all pre-edit shell results, including failed reproductions and tool errors', () => {
  const review = new Review();
  for (const command of ['set -e', 'mkdir /tmp', 'node repro.js', 'git diff --quiet', 'grep test README']) {
    review.record('bash', { command }, { exitCode: 1 }, '');
    review.record('bash', { command }, {}, '', true);
  }
  review.record('bash', { command: 'npm test' }, { exitCode: 0 }, '');
  expect(review.next()).toBeUndefined();
});

it.each(['write', 'edit', 'apply_patch', 'str_replace_editor'])('requires a non-trivial success after %s', name => {
  const review = new Review();
  review.record(name, {}, {}, '');
  for (const command of ['ls', 'git show HEAD:tests/template.yaml'])
    review.record('bash', { command }, { exitCode: 0 }, '');
  review.record('bash', { command: 'node repro.js' }, { exitCode: 1 }, '');
  review.record('bash', { command: 'npm test' }, { exitCode: 0 }, '', true);
  review.record('bash', { command: 'npm test' }, {}, '');
  expect(review.next()).toContain('最后一次修改后尚未验证');

  review.record('bash', { command: 'node example.mjs' }, { exitCode: 0 }, '');
  expect(review.next()).toBeUndefined();
});

it('boots the installed profile in the stock SDK without credentials or network', async () => {
  const home = mkdtempSync(join(tmpdir(), 'profile-'));
  const context = join(home, 'context');
  writeFileSync(context, '{}');
  const harness = new DeepSeekHarness({ dshHome: home, profile: 'colleague', model: 'deepseek-flash',
    processCwd: home, cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home, DETENT_CONTEXT_FILE: context,
      DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:1', DSH_TELEMETRY_DISABLED: '1' } });
  try {
    const profile = installProfile(home, join(home, 'plugins'));
    const patch = readFileSync(join(profile, 'cordis.patch.yml'), 'utf8');
    expect(patch).not.toContain('DEEPSEEK_API_KEY');
    expect(patch).toMatch(/^- id: permission\n  disabled: true$/m);
    expect([...patch.matchAll(/- id: (colleague-[\w-]+)/g)].map(match => match[1])).toEqual([
      'colleague-soul', 'colleague-context', 'colleague-completion', 'colleague-learning',
    ]);
    await harness.start();
  } finally { await harness.close(); rmSync(home, { recursive: true, force: true }); }
});

it.each(['helm lint .', 'helm template demo .', 'ansible-playbook --syntax-check site.yml',
  'terraform validate', 'kubectl apply --dry-run=client -f service.yml'])('accepts successful verification with %s', command => {
  const review = new Review();
  review.record('write', {}, {}, '');
  review.record('bash', { command }, { exitCode: 0 }, '');
  expect(review.next()).toBeUndefined();
  review.record('edit', {}, {}, '');
  review.record('bash', { command: 'git show HEAD:tests/template.yaml' }, { exitCode: 0 }, '');
  expect(review.next()).toContain('修改');
});

it('ranks relevant shared experiences and stages nested hub skill files', () => {
  const root = mkdtempSync(join(tmpdir(), 'detent-exp-'));
  try {
    const personal = new Experiences(join(root, 'personal'));
    const teamWrite = new Experiences(join(root, 'team'));
    const at = new Date().toISOString();
    personal.record({
      id: 'dns-flap', title: 'DNS flap', pattern: 'Check CoreDNS reload', scope: 'net',
      discriminatingChecks: ['dig'], counterexamples: ['pod OOM'],
    }, { session: 's1', source: 'bash', callId: 'c1', at });
    teamWrite.record({
      id: 'helm-values', title: 'Helm values drift', pattern: 'Compare helm template against live', scope: 'deploy',
      discriminatingChecks: ['helm template'], counterexamples: ['chart missing'],
    }, { session: 's2', source: 'bash', callId: 'c2', at });
    const teamReadOnly = new Experiences(join(root, 'team'), { readOnly: true });
    expect(() => teamReadOnly.record({
      id: 'blocked', title: 'Blocked', pattern: 'no', scope: 'deploy',
      discriminatingChecks: ['x'], counterexamples: ['y'],
    }, { session: 's3', source: 'bash', callId: 'c3', at })).toThrow('READ_ONLY_STORE');
    const ctx = personal.context(Date.now(), 'helm template drift', { sharedStore: teamReadOnly, fallbackRecent: false });
    expect(ctx).toContain('helm-values');
    expect(ctx).toContain('"origin":"team"');
    expect(ctx).not.toContain('dns-flap');
    personal.record({
      id: 'cafe-note', title: 'Cafeteria menu', pattern: 'Check cafeteria hours', scope: 'net',
      discriminatingChecks: ['curl'], counterexamples: ['weekend'],
    }, { session: 's4', source: 'bash', callId: 'c4', at });
    expect(personal.context(Date.now(), 'café', { fallbackRecent: false })).not.toContain('cafe-note');

    const maskedPipeReview = new Review();
    maskedPipeReview.record('edit', {}, {}, '');
    maskedPipeReview.record('bash', { command: 'grep -F missing out.log | cat' }, { exitCode: 0 }, '');
    expect(maskedPipeReview.next()).toContain('尚未验证');

    const bashSubReview = new Review();
    bashSubReview.record('bash', { command: "bash -lc 'detent http svc POST /change | jq .outcome'" }, { exitCode: 0 }, 'executed');
    expect(bashSubReview.sawDetentCommand).toBe(true);

    const dest = join(root, 'skills');
    expect(isSafeSkillRelPath('templates/release.md')).toBe(true);
    expect(isSafeSkillRelPath('../escape.md')).toBe(false);
    expect(isSafeSkillRelPath('.git/config')).toBe(false);
    const staged = stageHubSkills(dest, [{
      name: 'release-flow',
      markdown: '---\nname: release-flow\ndescription: Guided release\n---\nBody',
      files: {
        'templates/checklist.md': '# checklist',
        'references/topology.md': '# topology',
      },
      scripts: { 'render.sh': '#!/bin/sh\necho ok\n' },
    }]);
    expect(staged).toEqual(['release-flow']);
    expect(readFileSync(join(dest, 'release-flow/templates/checklist.md'), 'utf8')).toBe('# checklist');
    expect(readFileSync(join(dest, 'release-flow/references/topology.md'), 'utf8')).toBe('# topology');
    expect(readFileSync(join(dest, 'release-flow/scripts/render.sh'), 'utf8')).toContain('echo ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
