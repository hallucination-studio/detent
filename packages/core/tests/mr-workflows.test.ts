import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MR_WORKFLOW, loadMrWorkflow, matchGlob, shouldRunMrWorkflow, type MrWorkflowStep,
} from '../src/workflows/mr-workflows.js';

function hub(global?: object, project?: object) {
  const files: Record<string, object | undefined> = {
    'workflows/mr/global.json': global, 'workflows/mr/projects/org/sub/repo.json': project,
  };
  return { async getRepositoryFile(id: number, path: string, ref: string) {
    if (id !== 7 || ref !== 'hub-main') throw new Error('Unexpected Hub revision');
    return files[path] ? JSON.stringify(files[path]) : null;
  } };
}

const mr = { sourceBranch: 'feature/new', targetBranch: 'main', draft: false, labels: [] };
describe('Hub MR workflows', () => {
  it('overrides whole arrays while retaining independent nested gates from the global file', async () => {
    const steps: MrWorkflowStep[] = [{ type: 'command', name: 'check', command: 'npm test', timeout_ms: 3000 }];
    const doc = await loadMrWorkflow(hub({
      version: 1, target_branches: ['main', 'stable'], exclude_source_branches: ['release/*'],
      gitlab_ci: 'if_present', approvers: ['group:reviewers'], steps: [{ type: 'agent', name: 'review', prompt: 'Review changes' }],
      ocr: { blocking_severities: ['medium'], rules: [{ path: '**', rule: 'old rule' }] },
      merge: { squash: false, rewrite_description: false },
    }, {
      target_branches: ['product/**'], exclude_source_branches: [], approval_mode: 'manual_approval',
      notify_users: ['user:alice', 'role:lead'], steps, ocr: { rules: [], excludes: ['vendor/**'], timeout_minutes: 5 },
      merge: { rewrite_description: true },
    }), 7, 'hub-main', 'org/sub/repo');
    expect(doc).toMatchObject({ present: true, invalid: false, config: {
      targetBranches: ['product/**'], excludeSourceBranches: [], gitlabCi: 'if_present', approvalMode: 'manual_approval',
      approvers: ['group:reviewers'], notifyUsers: ['user:alice', 'role:lead'], steps,
      merge: { squash: false, removeSourceBranch: true, rewriteDescription: true },
      ocr: { enabled: true, blockingSeverities: ['medium'], projectRules: [], projectExcludes: ['vendor/**'], timeoutMinutes: 5 },
    } });
    expect(shouldRunMrWorkflow({ ...doc, ...mr, targetBranch: 'product/board/v2', sourceBranch: 'release/v2' }).run).toBe(true);
  });

  it('distinguishes an absent policy from a project opting into defaults', async () => {
    const absent = await loadMrWorkflow({}, 7, 'hub-main', 'org/sub/repo');
    expect(absent).toEqual({ present: false, invalid: false, config: DEFAULT_MR_WORKFLOW });
    expect(shouldRunMrWorkflow({ ...absent, ...mr }).run).toBe(false);
    expect(shouldRunMrWorkflow({ ...absent, ...mr, labels: ['detent::auto-merge'] })).toEqual({ run: true, autoMerge: true });
    const configured = await loadMrWorkflow(hub(undefined, {}), 7, 'hub-main', 'org/sub/repo');
    expect(shouldRunMrWorkflow({ ...configured, ...mr })).toEqual({ run: true, autoMerge: true });
  });

  it.each([
    { approvers: ['bot'] }, { notify_users: ['@alice'] }, { approvers: ['group:'] },
    { steps: Array(11).fill({ type: 'agent', name: 'read', prompt: 'review' }) },
    { steps: [{ name: 'check', type: 'command', prompt: 'wrong field' }] },
    { ocr: { blocking_severities: ['unknown'] } },
  ])('keeps invalid policies closed even with MR opt-in (%j)', async config => {
    const doc = await loadMrWorkflow(hub({}, config), 7, 'hub-main', 'org/sub/repo');
    expect(doc.invalid).toBe(true);
    expect(doc.error).toContain('workflows/mr/projects/org/sub/repo.json');
    expect(shouldRunMrWorkflow({ ...doc, ...mr, override: 'enabled' }).run).toBe(false);
  });

  it('preserves Hub read errors and rejects unsafe lookup paths before any fetch', async () => {
    const getRepositoryFile = vi.fn(async () => { throw new Error('HTTP 403 forbidden'); });
    for (const path of ['../repo', '/absolute', 'org//repo', 'org/%2e%2e/repo', 'org\\other']) {
      expect((await loadMrWorkflow({ getRepositoryFile }, 7, 'hub-main', path)).invalid).toBe(true);
    }
    expect(getRepositoryFile).not.toHaveBeenCalled();
    expect((await loadMrWorkflow({ getRepositoryFile }, 7, 'hub-main', 'org/repo')).error).toContain('HTTP 403');
  });

  it('gives draft and disable precedence over opt-in, and applies branch filters to automatic runs', () => {
    const base = { ...mr, present: true, config: DEFAULT_MR_WORKFLOW };
    expect(shouldRunMrWorkflow({ ...base, draft: true, override: 'enabled' }).reason).toBe('draft');
    expect(shouldRunMrWorkflow({ ...base, labels: ['detent::no-auto-merge'], override: 'enabled' }).reason).toBe('disabled');
    expect(shouldRunMrWorkflow({ ...base, labels: ['detent::auto-merge'], override: 'disabled' }).reason).toBe('disabled');
    expect(shouldRunMrWorkflow({ ...base, sourceBranch: 'release/1' }).run).toBe(false);
    expect(shouldRunMrWorkflow({ ...base, targetBranch: 'topic' }).run).toBe(false);
    const disabled = { ...base, config: { ...base.config, enabled: false }, targetBranch: 'topic', sourceBranch: 'release/1' };
    expect(shouldRunMrWorkflow(disabled).run).toBe(false);
    expect(shouldRunMrWorkflow({ ...disabled, override: 'enabled' })).toEqual({ run: true, autoMerge: true });
  });

  it('matches whole paths with segment stars, recursive directories and literal regexp punctuation', () => {
    expect(matchGlob('release/*', 'release/1/patch')).toBe(false);
    expect(matchGlob('v1.0+/*', 'v1X00/x')).toBe(false);
    expect(matchGlob('**/*.{test,spec}.ts', 'test/a.spec.ts')).toBe(true);
    expect(matchGlob('src/**/a.ts', 'src/a.ts')).toBe(true);
    expect(matchGlob('src/**/a.ts', 'src/b/c/a.ts')).toBe(true);
    expect(matchGlob('a*'.repeat(100) + 'z', 'a'.repeat(200))).toBe(false);
  });
});
