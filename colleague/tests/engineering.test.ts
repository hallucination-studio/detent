import { existsSync, mkdirSync, readFileSync, realpathSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { expect, it, vi, type TestContext } from 'vitest';
import { parseDocument } from 'yaml';
import { assertProfileExcludesForbiddenPlugins, installProfile } from '../profile.ts';
import { isSafeSkillRelPath, stageHubSkills } from '../../executor/lab/skills.ts';

it('selects only the PTC registry while keeping forbidden plugins disabled', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assertProfileExcludesForbiddenPlugins(patch);
  const overrides: { id?: string; disabled?: boolean }[] = parseDocument(patch).toJS();
  expect(overrides).toEqual(expect.arrayContaining([
    { id: 'fs-observation-policy', disabled: false },
    { id: 'agent-team', disabled: true },
    { id: 'tool-agent-team', disabled: true },
    { id: 'spill-policy', config: { maxInlineTokens: 12500 } },
    { id: 'session-query-sqlite', config: { path: ':memory:', openAt: 'first-search' } },
    { id: 'session-persistence-jsonl', config: expect.objectContaining({ compression: 'none' }) },
  ]));
  expect(patch).not.toContain('tool-ask-user');
  expect(overrides.filter(row => row.id?.startsWith('tool-registry-'))).toEqual([
    { id: 'tool-registry-native', disabled: true },
    { id: 'tool-registry-ptc', disabled: false },
  ]);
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
    expect(JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')).dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base']);
    expect(patch).not.toContain('DEEPSEEK_API_KEY');
    expect(patch).toMatch(/^- id: permission\n  disabled: true$/m);
    expect([...patch.matchAll(/- id: (colleague-[\w-]+)/g)].map(match => match[1])).toEqual([
      'colleague-soul', 'colleague-context',
    ]);
    await harness.start();
  } finally { await harness.close(); rmSync(home, { recursive: true, force: true }); }
});

it('stages nested hub skill files', () => {
  const root = mkdtempSync(join(tmpdir(), 'detent-skills-'));
  try {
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

