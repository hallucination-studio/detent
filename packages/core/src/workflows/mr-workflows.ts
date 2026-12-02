import { z } from 'zod';
import type { GitLabClient } from '../gitlab/client.js';
import { logError } from '../gitlab/redact.js';
import { isHubPathSegment } from '../workspace/hub-paths.js';

export const OcrSeveritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export type OcrSeverity = z.infer<typeof OcrSeveritySchema>;
export const OcrRuleEntrySchema = z.object({
  path: z.string().min(1), rule: z.string(), merge_system_rule: z.boolean().optional(),
});
export type OcrRuleEntry = z.infer<typeof OcrRuleEntrySchema>;

const nonEmpty = z.string().trim().min(1);
const step = z.discriminatedUnion('type', [
  z.object({ name: nonEmpty, type: z.literal('command'), command: nonEmpty, timeout_ms: z.number().int().positive().optional() }).strict(),
  z.object({ name: nonEmpty, type: z.literal('agent'), prompt: nonEmpty }).strict(),
]);
export type MrWorkflowStep = z.infer<typeof step>;
const userRefs = z.array(z.string().toLowerCase().regex(/^(user|group|role):[a-z0-9][a-z0-9._-]{0,63}$/));
const ocr = z.object({
  enabled: z.boolean().default(true),
  blocking_severities: z.array(OcrSeveritySchema).default(['critical', 'high']),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  timeout_minutes: z.number().int().positive().optional(),
  rules: z.array(OcrRuleEntrySchema).default([]),
  excludes: z.array(nonEmpty).default([]),
}).strict();
const merge = z.object({
  squash: z.boolean().default(true), remove_source_branch: z.boolean().default(true), rewrite_description: z.boolean().default(true),
}).strict();
const workflow = z.object({
  version: z.literal(1).optional(),
  enabled: z.boolean().default(true),
  environment: nonEmpty.optional(),
  target_branches: z.array(nonEmpty).default(['main']),
  exclude_source_branches: z.array(nonEmpty).default(['release/*']),
  gitlab_ci: z.enum(['required', 'if_present', 'skip']).default('required'),
  approval_mode: z.enum(['auto', 'manual_approval']).default('auto'),
  approvers: userRefs.default([]), notify_users: userRefs.default([]),
  ocr: ocr.prefault({}), merge: merge.prefault({}), steps: z.array(step).max(10).default([]),
}).strict();
const resolved = workflow.transform(w => ({
  enabled: w.enabled, environment: w.environment, targetBranches: w.target_branches, excludeSourceBranches: w.exclude_source_branches,
  gitlabCi: w.gitlab_ci, approvalMode: w.approval_mode, approvers: w.approvers, notifyUsers: w.notify_users,
  ocr: {
    enabled: w.ocr.enabled, blockingSeverities: w.ocr.blocking_severities,
    ...(w.ocr.effort && { effort: w.ocr.effort }),
    ...(w.ocr.timeout_minutes !== undefined && { timeoutMinutes: w.ocr.timeout_minutes }),
    projectRules: w.ocr.rules, projectExcludes: w.ocr.excludes,
  },
  merge: { squash: w.merge.squash, removeSourceBranch: w.merge.remove_source_branch, rewriteDescription: w.merge.rewrite_description },
  steps: w.steps,
}));
export type MrWorkflowConfig = z.infer<typeof resolved>;
export const DEFAULT_MR_WORKFLOW = resolved.parse({});

export function hasUnsafeMergePaths(diffs: readonly { old_path: string; new_path: string }[]) {
  const productionPath = /(^|[/._-])prod(uction)?([/._-]|$)/i;
  return !diffs.length || diffs.some(({ old_path, new_path }) =>
    [old_path, new_path].some(path => !path || productionPath.test(path)));
}

export function hubProjectFile(directory: string, projectPath: string) {
  if (!projectPath.split('/').every(isHubPathSegment)) throw new Error('Invalid Hub project path');
  return directory + '/' + projectPath + '.json';
}

export async function loadMrWorkflow(gitlab: Partial<Pick<GitLabClient, 'getRepositoryFile'>>, hubProjectId: number,
  ref: string, targetProjectPath: string): Promise<{ present: boolean; invalid: boolean; error?: string; config: MrWorkflowConfig }> {
  async function read(file: string) {
    try {
      const raw = await gitlab.getRepositoryFile?.(hubProjectId, file, ref);
      if (raw == null) return null;
      const layer: z.input<typeof workflow> = JSON.parse(raw);
      workflow.parse(layer);
      // Merge only explicit settings. Defaults apply to the combined workflow.
      return layer;
    } catch (cause) {
      throw new Error(file, { cause });
    }
  }
  try {
    const projectFile = hubProjectFile('workflows/mr/projects', targetProjectPath);
    const [global, project] = await Promise.all([read('workflows/mr/global.json'), read(projectFile)]);
    const config = resolved.parse({ ...global, ...project, ocr: { ...global?.ocr, ...project?.ocr },
      merge: { ...global?.merge, ...project?.merge } });
    return { present: global !== null || project !== null, invalid: false, config };
  } catch (cause) {
    const error = cause instanceof Error && cause.cause !== undefined
      ? logError('mr-workflow', cause.cause, undefined, '(' + cause.message + ')')
      : logError('mr-workflow', cause);
    return { present: true, invalid: true, error, config: resolved.parse({ enabled: false }) };
  }
}

function consumeStar(offsets: Set<number>, end: number) {
  for (let i = 0; i < end; i++) if (offsets.has(i)) offsets.add(i + 1);
}

// Track reachable offsets instead of backtracking. A star consumes the rest of a segment
// from any reachable offset. Literal brace alternatives cover patterns like *.{test,spec}.ts.
function matchSegment(pattern: string, value: string) {
  if (!pattern.includes('*') && !pattern.includes('{')) return pattern === value;
  let offsets = new Set([0]);
  for (const [token] of pattern.matchAll(/\*+|\{[^{}*]+\}|[^*{]+|\{/g)) {
    if (token.startsWith('*')) {
      consumeStar(offsets, value.length);
    } else {
      const choices = token.startsWith('{') && token.endsWith('}') && token.includes(',')
        ? token.slice(1, -1).split(',') : [token];
      const next = new Set<number>();
      for (const offset of offsets) for (const literal of choices) {
        if (value.startsWith(literal, offset)) next.add(offset + literal.length);
      }
      if (!next.size) return false;
      offsets = next;
    }
  }
  return offsets.has(value.length);
}

export function matchGlob(pattern: string, value: string): boolean {
  const parts = value.split('/');
  let reachable = new Set([0]);
  for (const segment of pattern.split('/')) {
    if (segment === '**') {
      consumeStar(reachable, parts.length);
    } else {
      const next = new Set<number>();
      for (const i of reachable) if (i < parts.length && matchSegment(segment, parts[i])) next.add(i + 1);
      if (!next.size) return false;
      reachable = next;
    }
  }
  return reachable.has(parts.length);
}

export function shouldRunMrWorkflow(input: {
  present: boolean; invalid?: boolean; config: MrWorkflowConfig; sourceBranch: string; targetBranch: string;
  draft: boolean; labels: readonly string[]; override?: 'enabled' | 'disabled' | null;
}): { run: boolean; autoMerge: boolean; reason?: string } {
  const { config, labels, override } = input;
  const skip = (reason: string) => ({ run: false, autoMerge: false, reason });
  if (input.draft) return skip('draft');
  if (override === 'disabled' || labels.includes('detent::no-auto-merge')) return skip('disabled');
  if (input.invalid) return skip('invalid');
  if (override === 'enabled' || labels.includes('detent::auto-merge')) return { run: true, autoMerge: true };
  if (!input.present || !config.enabled) return skip('disabled');
  if (config.excludeSourceBranches.some(pattern => matchGlob(pattern, input.sourceBranch))) return skip('excluded-source');
  if (!config.targetBranches.some(pattern => matchGlob(pattern, input.targetBranch))) return skip('target-branch');
  return { run: true, autoMerge: true };
}
