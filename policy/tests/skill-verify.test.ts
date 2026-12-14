import {
  chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { publish } from '../publish-rules.js';
import {
  checkSkillContracts, evaluateSkillProposal, loadSkillContracts, MAX_SKILL_BYTES, SKILL_PATH_PATTERN,
  summarizeSkillDiff, verifySkill, verifySkillCorpus,
} from '../skill-verify.js';

const root = process.cwd();
const header = '---\nname: release\ndescription: 发布约束\n---\n';
const path = 'skills/release/SKILL.md';
const valid = header + 'Protected evidence, rollback, permission and lesson.';
const fresh = 'skills/new-contract/SKILL.md';

it('accepts declarative numbered criteria, data fences and exactly 32 KiB of UTF-8', () => {
  const body = header + '1. 数据库约束须兼容新旧版本。\n```yaml\nrequired: true\n```\n' +
    '```mermaid\nflowchart LR\nA --> B\n```\n~~~json\n{}\n~~~\n';
  const full = body + 'x'.repeat(MAX_SKILL_BYTES - Buffer.byteLength(body));
  expect(Buffer.byteLength(full)).toBe(32768);
  expect(() => verifySkill(full)).not.toThrow();
  expect(() => verifySkill(full + 'x')).toThrow('invalid skill document');
  expect(() => verifySkill('plain text')).toThrow('invalid skill document');
  expect(() => verifySkill(valid.replace('name:', 'invalid:'))).toThrow();
  expect(() => verifySkill(valid.replace('release', 'Not valid'))).toThrow();
});

it.each(['Step 1. Test', '1. 执行命令', '```sh\necho hi\n```', 'glpat-sample', '10.1.1.1', '172.31.0.1',
  '192.168.4.1', 'curl https://example.invalid'])('rejects unsafe body %s', (body) => {
  expect(() => verifySkill(header + body)).toThrow('anti-script or secret check failed');
});

it('counts every frozen criterion and distinguishes lost knowledge from pre-existing gaps', () => {
  const contracts = loadSkillContracts(root);
  expect(checkSkillContracts(path, valid, null, contracts)).toEqual({
    ok: true, passed: 5, total: 5, contract_coverage: 'covered', failures: [],
  });
  const result = checkSkillContracts(path, 'lesson rollback permission', 'protected', contracts);
  expect(result).toMatchObject({
    ok: false, passed: 3, total: 5, contract_coverage: 'covered',
    failures: [
      { criterion: '实证|证据|evidence', status: 'missing', message: '#320 release proposal: knowledge contract missing' },
      { criterion: '受保护|protected', status: 'regressed', message: '#320 release proposal: knowledge contract regressed' },
    ],
  });
  const empty: Array<typeof contracts> = [{}, { [fresh]: [] }];
  for (const frozen of empty)
    expect(checkSkillContracts(fresh, valid, null, frozen)).toEqual({
      ok: true, contract_coverage: 'new_unfrozen', passed: 0, total: 0, failures: [],
    });
});

it('uses line hunks and retains the deleted body outside frontmatter even when the diff is truncated', () => {
  expect(summarizeSkillDiff(null, 'a\nb')).toMatchObject({
    is_new_file: true, added: 2, removed: 0, removed_clauses: [],
    unified_diff: '--- before\n+++ after\n@@ -0,0 +1,2 @@\n+a\n+b',
  });
  expect(summarizeSkillDiff('a\r\nb', 'a\nc\nb')).toMatchObject({ added: 1, removed: 0 });
  const before = header + 'keep\nold constraint\n\nkeep';
  const after = header.replace('发布约束', '约束') + 'keep\nnew constraint\nkeep';
  const diff = summarizeSkillDiff(before, after);
  expect(diff).toMatchObject({ is_new_file: false, added: 2, removed: 3, removed_clauses: ['old constraint'] });
  expect(diff.unified_diff).toContain('-old constraint');
  expect(diff.unified_diff).toContain('+new constraint');
  const long = summarizeSkillDiff('x'.repeat(16000) + '\nimportant', 'other');
  expect(long.unified_diff.length).toBeLessThan(12100);
  expect(long.removed_clauses).toContain('important');
  expect(long.unified_diff).toContain('截断');
});

it('evaluates preflight against protected fixtures and rejects paths outside the skill track', () => {
  for (const file of ['skills/../other.md', 'skills/x.yml', 'policy/SKILL.md', '/skills/x.md']) {
    expect(SKILL_PATH_PATTERN.test(file)).toBe(false);
    expect(evaluateSkillProposal(root, file, valid, null)).toMatchObject({ ok: false, reason: 'invalid_skill_path' });
  }
  expect(evaluateSkillProposal(root, path, valid, header)).toMatchObject({ ok: true, contract_coverage: 'covered' });
  expect(evaluateSkillProposal(root, fresh, valid, null)).toMatchObject({ ok: true, contract_coverage: 'new_unfrozen' });
  expect(evaluateSkillProposal(root, path, header + 'other', valid)).toMatchObject({
    ok: false, reason: 'contract_regression', message: '#320 release proposal: knowledge contract regressed',
  });
  expect(evaluateSkillProposal(root, path, 'bad', valid)).toMatchObject({ ok: false, reason: 'invalid_skill_document' });
  expect(evaluateSkillProposal(root, path, header + '1. Run it', valid)).toMatchObject({
    ok: false, reason: 'anti_script_or_secret',
  });
});

it('verifies the protected corpus and fails when an expected outcome changes', () => {
  verifySkillCorpus(root);
  const dir = mkdtempSync(join(tmpdir(), 'detent-corpus-'));
  try {
    mkdirSync(join(dir, 'policy/fixtures'), { recursive: true });
    writeFileSync(join(dir, 'policy/fixtures/skills.json'), JSON.stringify([{ content: valid, accept: false }]));
    expect(() => verifySkillCorpus(dir)).toThrow('skill regression');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps the published revision intact when raw or JSON-escaped skill content would be redacted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-skill-publish-'));
  const source = join(dir, 'source');
  const link = join(dir, 'current');
  const store = join(dir, '.detent-rules');
  const first = 'a'.repeat(40), next = 'b'.repeat(40);
  try {
    mkdirSync(join(source, 'skills/release'), { recursive: true });
    for (const name of ['constitution', 'policy', 'sop', 'dsh'])
      cpSync(join(root, name), join(source, name), { recursive: true });
    writeFileSync(join(source, path), valid);
    publish(source, link, first);
    expect(readlinkSync(link)).toBe(join(store, first));
    for (const body of ['password=example', '/home/example/private', 'Probe C:\ntext']) {
      const candidate = header + body;
      expect(() => verifySkill(candidate)).not.toThrow();
      writeFileSync(join(source, path), candidate);
      expect(() => publish(source, link, next)).toThrow('anti-script or secret check failed');
      expect(readdirSync(store)).toEqual([first]);
      expect(readlinkSync(link)).toBe(join(store, first));
      expect(readFileSync(join(link, path), 'utf8')).toBe(valid);
    }
    const safe = valid + '\nAdditional criterion.';
    writeFileSync(join(source, path), safe);
    publish(source, link, next);
    expect(readlinkSync(link)).toBe(join(store, next));
    expect(readFileSync(join(link, path), 'utf8')).toBe(safe);
  } finally {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }))
      if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
