import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { expect, it } from 'vitest';
import { Review } from '../engineering/completion.ts';
import { Experiences } from '../engineering/learning.ts';
import { installProfile } from '../profile.ts';
import { isSafeSkillRelPath, stageHubSkills } from '../../executor/lab/skills.ts';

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
