import { readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildComposedRuleFile, collectPromptSurfaceFiles, parsePreviewPaths } from '../../../scripts/review-rules.js';
import { composeOcrRules, loadHubGlobalOcrRules, loadHubProjectOcrRules, matchGlob, OcrRuleFileSchema, readRepoOcrRules, runOcrReview } from '../src/workflows/ocr-runner.js';

let root: string, repoDir: string, scratchDir: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'detent-ocr-')));
  repoDir = path.join(root, 'repo');
  scratchDir = path.join(root, 'scratch');
  await mkdir(repoDir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function review() {
  return { repoDir, scratchDir, baseRef: 'base', headRef: 'head', rules: [] };
}

describe('OCR rules', () => {
  it('matches whole paths with segment stars, recursive directories and literal regexp punctuation', () => {
    expect(matchGlob('release/*', 'release/1/patch')).toBe(false);
    expect(matchGlob('v1.0+/*', 'v1X00/x')).toBe(false);
    expect(matchGlob('**/*.{test,spec}.ts', 'test/a.spec.ts')).toBe(true);
    expect(matchGlob('src/**/a.ts', 'src/a.ts')).toBe(true);
    expect(matchGlob('src/**/a.ts', 'src/b/c/a.ts')).toBe(true);
    expect(matchGlob('a*'.repeat(100) + 'z', 'a'.repeat(200))).toBe(false);
  });

  it('combines every matching rule in layer order and takes the union of both exclusion spellings', async () => {
    const files: Record<string, object> = {
      'workflows/ocr/global-rule.json': { rules: [{ path: '**/*.ts', rule: 'Global' }], exclude: ['build/**'] },
      'workflows/ocr/projects/org/sub/repo.json': {
        rules: [{ path: 'src/**', rule: 'Project', merge_system_rule: false }], excludes: ['vendor/**'],
      },
    };
    const hub = { async getRepositoryFile(id: number, file: string, ref: string) {
      return id === 3 && ref === 'main' && files[file] ? JSON.stringify(files[file]) : null;
    } };
    await mkdir(path.join(repoDir, '.opencodereview'));
    await writeFile(path.join(repoDir, '.opencodereview/rule.json'), JSON.stringify({
      rules: [{ path: 'src/main.ts', rule: 'Repository' }, { path: 'src/**/*.ts', rule: 'Second' }],
      exclude: ['build/**'], excludes: ['out/**'],
    }));
    const doc = composeOcrRules({
      changedFiles: ['src/main.ts', 'src/docs.md', 'README', 'src/main.ts'], repoRules: await readRepoOcrRules(repoDir),
      hubGlobal: await loadHubGlobalOcrRules(hub, 3, 'main'),
      hubProject: await loadHubProjectOcrRules(hub, 3, 'main', 'org/sub/repo', {
        rules: [{ path: 'src/*.ts', rule: 'Inline' }], excludes: ['generated/**'],
      }),
    });
    expect(doc).toEqual({ excludes: ['build/**', 'out/**', 'vendor/**', 'generated/**'], rules: [
      { path: 'src/main.ts', rule: '[Target Repo]\nRepository\n\nSecond\n\n[Hub Project]\nProject\n\nInline\n\n[Hub Global]\nGlobal', merge_system_rule: true },
      { path: 'src/docs.md', rule: '[Hub Project]\nProject', merge_system_rule: false },
    ] });
  });

  it('allows missing rules, reports unreadable or invalid inputs and refuses escaping paths', async () => {
    expect(await readRepoOcrRules(repoDir)).toBeNull();
    expect(await loadHubProjectOcrRules({}, 1, 'main', 'org/repo')).toBeNull();
    await expect(loadHubProjectOcrRules({}, 1, 'main', '../repo')).rejects.toThrow('Invalid Hub project path');
    await expect(loadHubGlobalOcrRules({ async getRepositoryFile() { return '{"exclude":false}'; } }, 1, 'main'))
      .rejects.toThrow('workflows/ocr/global-rule.json');
    const dir = path.join(repoDir, '.opencodereview');
    await mkdir(dir);
    const file = path.join(dir, 'rule.json');
    await writeFile(file, '{');
    const invalid = await readRepoOcrRules(repoDir);
    expect(invalid).toMatchObject({ error: expect.stringContaining('.opencodereview/rule.json') });
    expect(() => composeOcrRules({ changedFiles: [], repoRules: invalid })).toThrow('.opencodereview/rule.json');
    await rm(file);
    await writeFile(path.join(root, 'outside'), '{}');
    await symlink(path.join(root, 'outside'), file);
    expect(await readRepoOcrRules(repoDir)).toMatchObject({ error: expect.stringContaining('outside repository') });
  });
});

describe('repository OCR prompt & tool rule coverage', () => {
  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const repoRules = OcrRuleFileSchema.parse(JSON.parse(readFileSync(path.join(repoRoot, '.opencodereview/rule.json'), 'utf8')));
  const surface = collectPromptSurfaceFiles(repoRoot);
  const composed = buildComposedRuleFile(surface, repoRules);
  const hub = 'examples/hub-workspace/';
  const future = [hub + 'CLAUDE.md', hub + 'skills/demo/AGENTS.md'];

  it('deduplicates both delegate lists and selects scan entries unless explicitly skipped', () => {
    const a = { path: 'a.ts' }, b = { path: 'b.md' };
    expect(parsePreviewPaths(JSON.stringify({ reviewable_files: [a], excluded_files: [b, a] }))).toEqual(['a.ts', 'b.md']);
    expect(parsePreviewPaths(JSON.stringify({ reviewable_files: [a] }))).toEqual(['a.ts']);
    expect(parsePreviewPaths(JSON.stringify({ files: [
      { ...a, will_review: true }, { ...b, will_review: false }, a, { path: 'c.md' },
    ] }))).toEqual(['a.ts', 'c.md']);
  });

  it('rejects malformed previews and invalid paths even in skipped entries', () => {
    expect(() => parsePreviewPaths('{')).toThrow(SyntaxError);
    for (const doc of [null, {}, { files: {} }])
      expect(() => parsePreviewPaths(JSON.stringify(doc))).toThrow(/reviewable_files or files/);
    for (const doc of [{ reviewable_files: [null] }, { reviewable_files: [], excluded_files: [{ path: ' ' }] },
      { files: [{ path: 42, will_review: false }] }])
      expect(() => parsePreviewPaths(JSON.stringify(doc))).toThrow(/non-empty path/);
    expect(() => parsePreviewPaths('{"reviewable_files":[],"excluded_files":{}}')).toThrow(/array.*excluded_files/);
  });

  it('discovers Hub Markdown and composes both the autonomy and live-document rules', () => {
    const markdown = surface.filter(file => file.endsWith('.md'));
    expect(markdown).toEqual(expect.arrayContaining([
      hub + 'AGENTS.md',
      ...['audit', 'bug-fixer', 'code-delivery', 'code-reviewer', 'promote-splitter', 'triage']
        .map(role => hub + '.claude/agents/' + role + '.md'),
      ...['ansible-conventions', 'env-topology', 'gitlab-mr-conventions', 'helm-conventions', 'image-sync', 'mirror-to-harbor', 'triage']
        .map(skill => hub + 'skills/' + skill + '/SKILL.md'),
    ]));
    const files = [...markdown, ...future];
    const { rules } = buildComposedRuleFile(files, repoRules);
    for (const file of files) {
      expect(repoRules.include?.some(glob => matchGlob(glob, file)), file).toBe(true);
      const rule = rules.find(entry => entry.path === file)?.rule;
      expect(rule, file).toContain('高自主性铁律');
      expect(rule, file).toContain('活文档');
    }
  });

  it('picks up new Hub instruction files and leaves unrelated files outside the Markdown includes', async () => {
    const unrelated = ['capabilities.json', 'users.json', 'README.md', '.gitlab/issue_templates/env-ops.md'].map(file => hub + file);
    for (const file of [...future, ...unrelated]) {
      const target = path.join(repoDir, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, '');
    }
    expect(collectPromptSurfaceFiles(repoDir).filter(file => file.startsWith(hub))).toEqual(future);
    for (const file of unrelated) expect(repoRules.include?.some(glob => matchGlob(glob, file)), file).toBe(false);
  });

  it('emits one included exact-path rule for each file in the sorted preset', () => {
    expect(surface).toEqual([...new Set(surface)].sort());
    expect(composed.rules.map(rule => rule.path)).toEqual(surface);
    expect(composed.include).toEqual(expect.arrayContaining(surface));
    for (const file of surface) expect(statSync(path.join(repoRoot, file)).isFile(), file).toBe(true);
  });

  it.each([
    ['packages/core/src/agent/prompts.ts', '权限与轮次'],
    ['packages/delivery/src/agents/profiles.ts', 'prod_approver'],
    ['packages/core/src/workspace/mcp-tools.ts', 'verifyAndMergeMr'],
    ['packages/core/src/workspace/mr-tools.ts', 'verifyAndMergeMr'],
    ['packages/core/src/workspace/release-tools.ts', 'verifyAndMergeMr'],
    ['packages/core/src/workspace/relay-tools.ts', 'verifyAndMergeMr'],
    ['packages/core/src/workspace/gitlab-api-tool.ts', 'verifyAndMergeMr'],
    ['packages/core/src/orchestrator/watch-engine.ts', 'SessionOrchestrator'],
    ['packages/core/src/orchestrator/close-issue.ts', 'SessionOrchestrator'],
    ['packages/core/src/orchestrator/turn-runtime.ts', 'SessionOrchestrator'],
    ['packages/core/src/router/triage-dispatcher.ts', 'triage'],
    ['packages/claude-code-bridge/src/runner.ts', 'PreToolUse'],
    ['packages/delivery/src/jumpserver/tools.ts', 'pure_readonly'],
  ])('keeps the domain rule and autonomy rule together for %s', (file, marker) => {
    const rule = composed.rules.find(entry => entry.path === file)?.rule;
    expect(rule).toContain(marker);
    expect(rule).toContain('高自主性铁律');
  });

  it('escapes exact paths in both CLI lists and preserves include and exclude globs', () => {
    const file = 'src/[group]*?{x}\\file.ts';
    const escaped = 'src/\\[group]\\*\\?\\{x}\\\\file.ts';
    const doc = buildComposedRuleFile([file, file], {
      rules: [{ path: 'src/**', rule: 'domain' }], include: ['docs/**', escaped], exclude: ['build/**'], excludes: ['vendor/**'],
    });
    expect(doc).toEqual({
      rules: [{ path: escaped, rule: '[Target Repo]\ndomain', merge_system_rule: true }],
      include: ['docs/**', escaped], exclude: ['build/**', 'vendor/**'],
    });
    expect(buildComposedRuleFile([], {})).toEqual({ rules: [] });
  });
});

describe('native OCR review', () => {
  it('runs in an isolated home and reports redacted, normalized findings without modifying the checkout', async () => {
    vi.stubEnv('OCR_UNRELATED_CREDENTIAL', 'host-only');
    const stub = path.join(root, 'ocr');
    // Echo observable configuration through a real child process, without contacting an LLM.
    await writeFile(stub, '#!' + process.execPath + '\n' + `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const flag = name => args[args.indexOf(name) + 1];
      const file = process.env.HOME + '/.opencodereview/config.json';
      const config = JSON.parse(fs.readFileSync(file));
      const rules = JSON.parse(fs.readFileSync(flag('--rule')));
      const { HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, OCR_UNRELATED_CREDENTIAL } = process.env;
      const env = { HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, OCR_UNRELATED_CREDENTIAL };
      const audit = { args, config, mode: fs.statSync(file).mode & 0o777, rules, env };
      console.log(JSON.stringify({ status: 'complete', comments: [
        { path: 'src/a.ts', end_line: 23, severity: 'HIGH', content: JSON.stringify(audit), suggestion_code: config.providers.openai.api_key },
        { file: 'README', line: 2, severity: 'Low', title: 'https://oauth2:git-secret@host/org/repo' }
      ] }));
    `, { mode: 0o700 });
    const config = { provider: 'openai', model: 'example', apiKey: 'model-secret', baseUrl: 'https://llm.example/v1' };
    const rules = [{ path: 'src/a.ts', rule: '[Target Repo]\nCheck inputs', merge_system_rule: true }];
    const result = await runOcrReview({ ...review(), ocrCommand: stub, llmConfig: config,
      rules, excludes: ['vendor/**', 'out/**'], effort: 'high', timeoutMinutes: 3 });
    expect(result.status).toBe('BLOCKED');
    expect(result.blockingFindings).toEqual([result.findings[0]]);
    const [high, low] = result.findings;
    expect(high).toMatchObject({ file: 'src/a.ts', line: 23, severity: 'high', suggestion: '***' });
    expect(low.message).toContain('oauth2:***@');
    const audit = JSON.parse(high.message);
    expect(audit.rules.include).toEqual(['src/a.ts']);
    expect(OcrRuleFileSchema.parse(audit.rules)).toEqual({ rules, include: ['src/a.ts'], exclude: ['vendor/**', 'out/**'] });
    expect(audit).toMatchObject({ mode: 0o600,
      config: { provider: 'openai', model: 'example', providers: { openai: { api_key: '***', url: config.baseUrl } } },
      args: ['review', '--from', 'base', '--to', 'head', '--format', 'json', '--audience', 'agent',
        '--rule', path.join(scratchDir, 'ocr-rule.json'), '--repo', repoDir, '--exclude', 'vendor/**,out/**', '--effort', 'high', '--timeout', '3'],
      env: { HOME: path.join(scratchDir, 'ocr-home'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    expect(audit.env).not.toHaveProperty('OCR_UNRELATED_CREDENTIAL');
    expect(JSON.stringify(result)).not.toMatch(/model-secret|git-secret|host-only/);
    expect(await readdir(repoDir)).toEqual([]);
    expect(await readdir(scratchDir)).toEqual([]);
  });

  it('applies the configured severity threshold across output formats', async () => {
    for (const key of ['issues', 'findings']) {
      const doc = { [key]: [{ file: 'x', severity: ' Medium ', message: 'Check bounds' }] };
      const exec = async () => ({ code: 0, stdout: JSON.stringify(doc), stderr: '' });
      expect((await runOcrReview({ ...review(), exec })).status).toBe('PASSED');
      expect((await runOcrReview({ ...review(), exec, blockingSeverities: ['medium'] })).status).toBe('BLOCKED');
    }
  });

  it('accepts a verified empty or fully excluded range and refuses unexplained skips', async () => {
    const exec = async () => ({ code: 0, stdout: JSON.stringify({ status: 'skipped', comments: [] }), stderr: '' });
    const run = (changedFiles?: string[]) => runOcrReview({ ...review(), exec, changedFiles, excludes: ['docs/**'] });
    expect((await run([])).status).toBe('PASSED');
    expect((await run(['docs/menu.md'])).status).toBe('PASSED');
    expect((await run(['src/index.ts'])).status).toBe('ERROR');
    expect((await run()).status).toBe('ERROR');
  });

  it.each(['{', '{}', '{"status":"partial","comments":[]}', '{"issues":[{"message":"Unknown risk","severity":"new"}]}'])(
    'fails closed on incomplete or malformed output (%s)', async stdout => {
      const result = await runOcrReview({ ...review(), exec: async () => ({ code: 0, stdout, stderr: '' }) });
      expect(result).toEqual({ status: 'ERROR', error: expect.any(String), findings: [], blockingFindings: [] });
      expect(await readdir(scratchDir)).toEqual([]);
    });

  it('keeps exit diagnostics while removing credentials from the result and logs', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await runOcrReview({ ...review(), llmConfig: { apiKey: 'key/secret' }, secrets: ['host-token'],
      exec: async () => ({ code: 9, stdout: '{"comments":[]}', stderr: 'key%2Fsecret host-token https://oauth2:git-token@host refused' }) });
    expect(result).toEqual({ status: 'ERROR', findings: [], blockingFindings: [], error: expect.stringMatching(/exit 9.*refused/) });
    expect(JSON.stringify([result, logged.mock.calls])).not.toMatch(/secret|host-token|git-token/);
    expect(await readdir(scratchDir)).toEqual([]);
  });

  it.each([
    ['timeout', 'setInterval(() => {}, 1000)', /timeout|timed out/i],
    ['stdout', "process.stdout.write('x'.repeat(5 * 1024 * 1024))", /stdout.*limit/],
    ['stderr', "process.stderr.write('x'.repeat(70 * 1024))", /stderr.*limit/],
  ] as const)('stops the native executable on %s and cleans up', async (kind, body, reason) => {
    const stub = path.join(root, 'stub');
    await writeFile(stub, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
    const result = await runOcrReview({ ...review(), ocrCommand: stub, timeoutMs: kind === 'timeout' ? 150 : 3000 });
    expect(result).toEqual({ status: 'ERROR', error: expect.stringMatching(reason), findings: [], blockingFindings: [] });
    expect(await readdir(scratchDir)).toEqual([]);
  });

  it('honors cancellation during execution and rejects scratch paths that resolve inside the worktree', async () => {
    const controller = new AbortController();
    const result = await runOcrReview({ ...review(), signal: controller.signal, exec: async () => {
      controller.abort(new Error('superseded head'));
      return new Promise<never>(() => {});
    } });
    expect(result).toMatchObject({ status: 'ERROR', error: 'superseded head' });
    expect(await readdir(scratchDir)).toEqual([]);
    const alias = path.join(root, 'alias');
    await symlink(repoDir, alias);
    const invalid = await runOcrReview({ ...review(), scratchDir: path.join(alias, 'scratch') });
    expect(invalid).toMatchObject({ status: 'ERROR', error: expect.stringContaining('outside') });
    expect(await readdir(repoDir)).toEqual([]);
  });

  it('leaves pre-existing scratch files intact on collision', async () => {
    await mkdir(scratchDir);
    const ruleFile = path.join(scratchDir, 'ocr-rule.json');
    await writeFile(ruleFile, 'other run');
    expect((await runOcrReview(review())).status).toBe('ERROR');
    expect(await readdir(scratchDir)).toEqual(['ocr-rule.json']);
    expect(await readFile(ruleFile, 'utf8')).toBe('other run');
  });
});
