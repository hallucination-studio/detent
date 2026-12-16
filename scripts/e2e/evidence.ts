import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { storageRoot, workspaceFile } from '../../runtime/src/paths.js';

export const modes = z.enum(['contract', 'fast', 'live']);
export const names = z.enum(['recovery', 'release', 'bounded-authority', 'parallel-units', 'open-delivery']);
const result = z.strictObject({
  scenario: names, passed: z.boolean(), skippedResumed: z.boolean().optional(),
  elapsedMs: z.int().nonnegative(), queryCount: z.int().min(0).max(30), metrics: z.record(z.string(), z.json()),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]+$/).optional(),
});
export type ScenarioResult = z.infer<typeof result>;
const state = z.strictObject({
  headSha: z.string().regex(/^[a-f0-9]{40}$/), mode: modes,
  startedAt: z.iso.datetime(), updatedAt: z.iso.datetime(), scenarios: z.partialRecord(names, result),
});

export class E2eError extends Error {}
export function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new E2eError(code);
}

const sensitive = /token|secret|password|passwd|(?:api|access|private|signing)[_-]?key|(?:^|[_-])key$|auth(?:orization)?$|cookie|signature|credential/i;
export function evidenceSecrets(env: NodeJS.ProcessEnv) {
  return Object.entries(env).flatMap(([key, value]) => value && sensitive.test(key) && !key.endsWith('_TOKENS') ? [value] : []);
}

export function redactEvidence(value: unknown, secrets: readonly string[] = []): unknown {
  const known = secrets.filter(Boolean).toSorted((a, b) => b.length - a.length);
  function scrub(text: string) {
    for (const secret of known) text = text.replaceAll(secret, '[redacted]');
    return text
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[redacted]')
      .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+|\b(?:glpat-|sk-|gh[pousr]_)[\w.-]+|\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?/gi, '[redacted]')
      .replace(/\b[\w.-]*(?:token|key|password|passwd|secret|signature|credential|auth)[\w.-]*["']?\s*[:=]\s*["']?[^\s"'&,;]+/gi, '[redacted]')
      .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
      .replace(/\b(?:0x)?[a-f0-9]{32,}\b/gi, '[redacted]')
      .replace(/\b(?:(?:10|127)\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)(?:\.\d+){2}\b|::1\b|\b(?:f[cd]\w{2}|fe80):[\da-f:]+/gi, '[private]')
      .replace(/\/(?:private\/)?(?:Users|home|tmp|var\/folders|workspace|workspaces|builds|app|opt)\/[^\s"'<>)]*/gi, '[workspace]');
  }
  function visit(input: unknown): unknown {
    if (typeof input === 'string') return scrub(input);
    if (Array.isArray(input)) return input.map(visit);
    if (input && typeof input === 'object') return Object.fromEntries(Object.entries(input).map(([k, v]) =>
      [scrub(k), sensitive.test(k) && !(typeof v === 'number' && /tokens$/i.test(k)) ? '[redacted]' : visit(v)]));
    return input;
  }
  return visit(value);
}

// Check both the requested path and existing ancestors before storageRoot creates any directories.
export function evidencePath(input: string) {
  const file = resolve(input);
  const allowed = (path: string) => !path.split(sep).some(part => part.toLowerCase() === 'downloads');
  check(input && allowed(file) && basename(file) !== '.git', 'INVALID_EVIDENCE_PATH');
  let parent = dirname(file);
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
  check(allowed(realpathSync(parent)), 'INVALID_EVIDENCE_PATH');
  const path = join(storageRoot(dirname(file)), basename(file));
  const stat = lstatSync(path, { throwIfNoEntry: false });
  check(!stat || (stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 &&
    (stat.mode & 0o777) === 0o600), 'UNSAFE_EVIDENCE_FILE');
  return path;
}

export function writePrivateJson(file: string, payload: unknown) {
  const path = evidencePath(file);
  const temp = join(dirname(path), '.detent-' + randomUUID());
  try {
    writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function readPrivateJson(file: string): unknown {
  const path = evidencePath(file);
  return JSON.parse(workspaceFile(dirname(path), basename(path), 16 * 1024 * 1024));
}

export class E2eStateStore {
  readonly #state: z.infer<typeof state>;
  readonly #path: string;
  readonly #report: string;
  readonly #secrets: readonly string[];

  constructor(options: Pick<z.infer<typeof state>, 'headSha' | 'mode'> & {
    state?: string; report?: string; resume?: boolean; secrets?: readonly string[];
  }) {
    this.#path = evidencePath(options.state ?? '/tmp/detent-e2e-state.json');
    this.#report = evidencePath(options.report ?? '/tmp/detent-e2e-report.json');
    check(this.#path !== this.#report, 'DISTINCT_EVIDENCE_PATHS_REQUIRED');
    this.#secrets = options.secrets ?? [];
    const { headSha, mode } = options;
    const now = new Date().toISOString();
    const previous = options.resume && lstatSync(this.#path, { throwIfNoEntry: false })
      ? state.parse(readPrivateJson(this.#path)) : undefined;
    this.#state = previous?.headSha === headSha && previous.mode === mode ? previous
      : state.parse({ headSha, mode, startedAt: now, updatedAt: now, scenarios: {} });
    this.#save();
  }

  #save() {
    this.#state.updatedAt = new Date().toISOString();
    const scenarios = redactEvidence(this.#state.scenarios, this.#secrets);
    writePrivateJson(this.#path, { ...this.#state, scenarios });
  }

  resumed(scenario: ScenarioResult['scenario']) {
    const prior = this.#state.scenarios[scenario];
    return prior?.passed && prior.scenario === scenario
      ? { ...prior, skippedResumed: true, elapsedMs: 0, queryCount: 0 } : undefined;
  }

  record(entry: ScenarioResult) {
    this.#state.scenarios[entry.scenario] = result.parse(entry);
    this.#save();
  }

  report(summary: unknown) {
    const clean = redactEvidence(summary, this.#secrets);
    writePrivateJson(this.#report, clean);
    return clean;
  }
}
