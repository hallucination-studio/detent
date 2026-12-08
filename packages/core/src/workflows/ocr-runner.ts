import { runBoundedProcess } from './bounded-process.js';
import { mkdir, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { GitLabClient } from '../gitlab/client.js';
import { logError, redactGitUrl } from '../gitlab/redact.js';
import { isHubPathSegment } from '../workspace/hub-paths.js';

export const OcrSeveritySchema = z.enum(['critical', 'high', 'medium', 'low']);
type OcrSeverity = z.infer<typeof OcrSeveritySchema>;
const OcrRuleEntrySchema = z.object({
  path: z.string().min(1), rule: z.string(), merge_system_rule: z.boolean().optional(),
});
type OcrRuleEntry = z.infer<typeof OcrRuleEntrySchema>;

function hubProjectFile(directory: string, projectPath: string) {
  if (!projectPath.split('/').every(isHubPathSegment)) throw new Error('Invalid Hub project path');
  return directory + '/' + projectPath + '.json';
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

const globs = z.array(z.string().min(1));
export const OcrRuleFileSchema = z.object({
  rules: z.array(OcrRuleEntrySchema).optional(), include: globs.optional(), exclude: globs.optional(), excludes: globs.optional(),
});
type RuleFile = z.infer<typeof OcrRuleFileSchema>;
type Hub = Partial<Pick<GitLabClient, 'getRepositoryFile'>>;

async function loadHubRules(gitlab: Hub, project: number, ref: string, file: string) {
  try {
    const raw = await gitlab.getRepositoryFile?.(project, file, ref);
    return raw == null ? null : OcrRuleFileSchema.parse(JSON.parse(raw));
  } catch (cause) {
    throw new Error(file + ': ' + logError('ocr-hub-rules', cause), { cause });
  }
}

export function loadHubGlobalOcrRules(gitlab: Hub, hubProjectId: number, ref: string) {
  return loadHubRules(gitlab, hubProjectId, ref, 'workflows/ocr/global-rule.json');
}

export async function loadHubProjectOcrRules(gitlab: Hub, hubProjectId: number, ref: string, targetProjectPath: string,
  inline?: { rules: OcrRuleEntry[]; excludes: string[] }): Promise<RuleFile | null> {
  const file = hubProjectFile('workflows/ocr/projects', targetProjectPath);
  const rules = await loadHubRules(gitlab, hubProjectId, ref, file);
  if (!inline) return rules;
  return {
    rules: [...(rules?.rules ?? []), ...inline.rules],
    excludes: [...(rules?.exclude ?? []), ...(rules?.excludes ?? []), ...inline.excludes],
  };
}

function inside(parent: string, candidate: string) {
  const rel = path.relative(parent, candidate);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

type RepoRules = RuleFile | { error: string } | null;

export async function readRepoOcrRules(repoDir: string): Promise<RepoRules> {
  const file = '.opencodereview/rule.json';
  try {
    const repo = await realpath(repoDir);
    const rules = await realpath(path.join(repo, file));
    if (!inside(repo, rules)) throw new Error('Rule file resolves outside repository');
    return OcrRuleFileSchema.parse(JSON.parse(await readFile(rules, 'utf8')));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { error: file + ': ' + logError('ocr-repo-rules', cause) };
  }
}

export function composeOcrRules(input: {
  changedFiles: readonly string[]; repoRules?: RepoRules; hubProject?: RuleFile | null; hubGlobal?: RuleFile | null;
}) {
  if (input.repoRules && 'error' in input.repoRules) throw new Error(input.repoRules.error);
  const layers = [['Target Repo', input.repoRules], ['Hub Project', input.hubProject], ['Hub Global', input.hubGlobal]] as const;
  const include = [...new Set(layers.flatMap(([, layer]) => layer?.include ?? []))];
  const excludes = new Set(layers.flatMap(([, layer]) => [...(layer?.exclude ?? []), ...(layer?.excludes ?? [])]));
  const rules: OcrRuleEntry[] = [];
  for (const file of new Set(input.changedFiles)) {
    const sections: string[] = [];
    let mergeSystemRule = false;
    for (const [name, layer] of layers) {
      const matches = layer?.rules?.filter(entry => matchGlob(entry.path, file)) ?? [];
      const texts = matches.map(entry => entry.rule.trim()).filter(Boolean);
      if (texts.length) sections.push('[' + name + ']\n' + texts.join('\n\n'));
      if (matches.some(entry => entry.merge_system_rule !== false)) mergeSystemRule = true;
    }
    if (sections.length) rules.push({ path: file, rule: sections.join('\n\n'), merge_system_rule: mergeSystemRule });
  }
  return { rules, ...(include.length ? { include } : {}), excludes: [...excludes] };
}

const stdoutLimit = 4 * 1024 * 1024;
const stderrLimit = 64 * 1024;
type Exec = typeof runBoundedProcess;

const line = z.number().int().nonnegative().optional();
const field = z.string().optional();
const finding = z.object({
  file: field, path: field, line, end_line: line, start_line: line,
  severity: z.string().trim().toLowerCase().pipe(OcrSeveritySchema),
  title: field, message: field, comment: field, content: field, suggestion: field, suggestion_code: field,
}).transform((row, ctx) => {
  const message = row.message || row.comment || row.content || row.title;
  if (!message?.trim()) {
    ctx.addIssue({ code: 'custom', message: 'OCR finding has no message' });
    return z.NEVER;
  }
  return { file: row.file ?? row.path, line: row.line ?? row.end_line ?? row.start_line,
    severity: row.severity, title: row.title, message, suggestion: row.suggestion ?? row.suggestion_code };
});
const rows = z.array(finding);
const envelope = z.object({
  status: z.enum(['success', 'complete', 'skipped']).optional(),
  comments: rows.optional(), findings: rows.optional(), issues: rows.optional(),
}).transform((doc, ctx) => {
  if (!doc.comments && !doc.findings && !doc.issues) {
    ctx.addIssue({ code: 'custom', message: 'OCR output has no findings array' });
    return z.NEVER;
  }
  return [...(doc.comments ?? []), ...(doc.findings ?? []), ...(doc.issues ?? [])];
});

type ReviewParams = {
  changedFiles?: readonly string[]; scratchDir: string; repoDir: string; baseRef: string; headRef: string; rules: OcrRuleEntry[]; excludes?: string[];
  blockingSeverities?: readonly OcrSeverity[]; effort?: 'low' | 'medium' | 'high'; timeoutMinutes?: number;
  llmConfig?: { provider?: string; model?: string; apiKey?: string; baseUrl?: string };
  secrets?: readonly string[]; ocrCommand?: string; timeoutMs?: number; signal?: AbortSignal; exec?: Exec;
};

// Resolve existing symlink ancestors before creating even a missing scratch directory.
async function scratchPath(dir: string): Promise<string> {
  try {
    return await realpath(dir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    return path.join(await scratchPath(path.dirname(dir)), path.basename(dir));
  }
}

async function executeReview(params: ReviewParams, repoDir: string, home: string, ruleFile: string, signal: AbortSignal) {
  const args = ['review', '--from', params.baseRef, '--to', params.headRef, '--format', 'json', '--audience', 'agent',
    '--rule', ruleFile, '--repo', repoDir];
  if (params.excludes?.length) args.push('--exclude', params.excludes.join(','));
  if (params.effort) args.push('--effort', params.effort);
  if (params.timeoutMinutes) args.push('--timeout', String(params.timeoutMinutes));
  const env = { PATH: process.env.PATH ?? '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin', HOME: home, TMPDIR: home, OCR_NO_UPDATE: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const options = { cwd: path.dirname(home), env, signal };
  const command = params.ocrCommand ?? 'ocr';
  if (!params.exec) return runBoundedProcess(command, args, options);

  // Test executors can ignore cancellation. Bound their wait independently.
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([params.exec(command, args, options), cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function parseReview(result: Awaited<ReturnType<Exec>>, blocking: readonly OcrSeverity[], secrets: string[], params: ReviewParams) {
  const scrub = (text: string) => redactGitUrl(text, secrets);
  if (Buffer.byteLength(result.stdout) > stdoutLimit || Buffer.byteLength(result.stderr) > stderrLimit)
    throw new Error('OCR output exceeded byte limit');
  if (result.code !== 0) throw new Error('OCR exit ' + result.code + ': ' + (result.stderr || result.stdout));
  const output: unknown = JSON.parse(result.stdout);
  if (output && typeof output === 'object' && 'status' in output && output.status === 'skipped' &&
      !(params.changedFiles && params.changedFiles.every(file => params.excludes?.some(pattern => matchGlob(pattern, file)))))
    throw Error('OCR skipped files without explicit exclusions');
  const parsed = Array.isArray(output) ? rows.parse(output) : envelope.parse(output);
  const findings = parsed.map(row => ({ ...row, file: row.file && scrub(row.file), title: row.title && scrub(row.title),
    message: scrub(row.message), suggestion: row.suggestion && scrub(row.suggestion) }));
  const blockingFindings = findings.filter(row => blocking.includes(row.severity));
  return { status: blockingFindings.length ? 'BLOCKED' as const : 'PASSED' as const, findings, blockingFindings };
}

export async function runOcrReview(params: ReviewParams) {
  const { provider = 'anthropic', model, apiKey, baseUrl } = params.llmConfig ?? {};
  const secrets = [...new Set([apiKey, ...(params.secrets ?? [])].filter((s): s is string => !!s)
    .flatMap(s => [s, JSON.stringify(s).slice(1, -1), encodeURIComponent(s.replace(/[\uD800-\uDFFF]/gu, '�'))]))]
    .sort((a, b) => b.length - a.length);
  try {
    const deadline = AbortSignal.timeout(params.timeoutMs ?? 600_000);
    const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
    signal.throwIfAborted();
    const [repoDir, scratch] = await Promise.all([realpath(params.repoDir), scratchPath(path.resolve(params.scratchDir))]);
    if (inside(repoDir, scratch)) throw new Error('OCR scratch directory must be outside the repository');
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    const home = path.join(scratch, 'ocr-home');
    const ruleFile = path.join(scratch, 'ocr-rule.json');
    // Exclusive creation also prevents another run sharing this scratch directory from removing our files.
    await mkdir(home, { mode: 0o700 });
    let ownsRule = false;
    try {
      const configDir = path.join(home, '.opencodereview');
      await mkdir(configDir, { mode: 0o700 });
      await writeFile(path.join(configDir, 'config.json'), JSON.stringify({
        provider, model, providers: { [provider]: { api_key: apiKey, url: baseUrl } },
      }), { mode: 0o600, flag: 'wx' });
      const excludes = params.excludes ?? [];
      const handle = await open(ruleFile, 'wx', 0o600);
      ownsRule = true;
      try {
        // The native CLI interprets even a composed, exact file path as a glob.
        const rules = params.rules.map(entry => ({ ...entry, path: entry.path.replace(/[\\*?[{]/g, '\\$&') }));
        // A rule supplies review instructions. The CLI's independent include list admits
        // text formats outside its built-in extension list. Explicit exclusions still win.
        await handle.writeFile(JSON.stringify({ rules, include: rules.map(rule => rule.path), exclude: excludes }));
      } finally {
        await handle.close();
      }
      signal.throwIfAborted();
      const result = await executeReview(params, repoDir, home, ruleFile, signal);
      return parseReview(result, params.blockingSeverities ?? ['critical', 'high'], secrets, params);
    } finally {
      // Remove the rule before releasing ownership of the home directory.
      try {
        if (ownsRule) await rm(ruleFile, { force: true });
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  } catch (cause) {
    return { status: 'ERROR' as const, error: logError('ocr-review', cause, secrets), findings: [], blockingFindings: [] };
  }
}
