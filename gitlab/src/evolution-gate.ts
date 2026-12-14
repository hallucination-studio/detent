import { parseSync } from 'oxc-parser';
import { parse } from 'yaml';
import { z } from 'zod';
import type { StandingGrantRule } from '../../effects/src/index.js';

export type EvolutionTrack = 'skills' | 'solutions' | 'evaluations' | 'knowledge';
type Content = string | Uint8Array;
// Raw Git blobs may carry their tree mode. Plain text input is for already verified regular files.
type FileContents = Readonly<Record<string, Content | { mode: string; content: Content }>>;

const text = z.string().trim().min(1);
const instant = z.iso.datetime({ offset: true });
const day = 86_400_000;
const solution = z.object({
  id: text, maturity: z.enum(['gel', 'crystal']), owner: text, ttlDays: z.int().positive(),
  lastVerifiedAt: instant, grantsProductionAuthority: z.literal(false),
  evaluations: z.array(text).nonempty(),
  longTermValueRationale: text.optional(), metadata: z.object({ longTermValueRationale: text }).optional(),
}).refine(m => !!(m.longTermValueRationale ?? m.metadata?.longTermValueRationale));
const constraint = z.strictObject({
  id: text, constraint: text, resourceScope: text, owner: text, evidenceUrls: z.array(z.httpUrl()).nonempty(),
  reviewDate: z.iso.date(), status: z.enum(['confirmed', 'proposed', 'retired']),
});
const constraints = z.array(constraint).nonempty().refine(rows => new Set(rows.map(r => r.id)).size === rows.length);
const knowledge = z.union([constraint, constraints, z.strictObject({ constraints })]);

function track(path: string): EvolutionTrack | undefined {
  if (/[\\%\x00-\x1f\x7f]/.test(path)) return;
  const parts = path.split('/');
  if (parts.length < 2 || parts.some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) return;
  const root = parts[0];
  if (root === 'skills' && path.endsWith('.md')) return root;
  if ((root === 'solutions' && parts.length >= 3) || root === 'evaluations' || root === 'knowledge') return root;
}

const credentials = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:Bearer\s+\S+|glpat-[\w.-]+|sk-[\w-]{8,}|gh[pousr]_\w+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w.-]+)|(?:password|secret|api[_-]?key|token)["']?\s*(?::|=(?![=>]))\s*["']?[^\s"']+|https?:\/\/[^/\s@]+@/i;
const privateAddress = /\b(?:(?:10|127)\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)(?:\.\d{1,3}){2}\b|\b(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):[\da-f:]+|(?:^|[\s[\/])::1\b/i;
const scripted = /(?:第[一二三四五六七八九十\d]+步|步骤\s*\d+|\bstep\s+\d+)\s*[:：.、)-]?\s*(?:先|再|然后|最后|first\s+)?(?:调用|运行|执行|打开|使用|请求|读取|检查|点击|提交|call\b|invoke\b|run\b|execute\b|use\b|fetch\b|open\b|check\b|send\b)/i;
const numberedCommand = /^\s*(?:[-*+]\s+|\d+[.)、]\s*)(?:(?:先|再|然后|最后)(?:调用|运行|执行)|(?:调用|运行|执行)\s*(?:[a-z]|工具|命令|脚本)|(?:call|run|invoke|execute)\s+)/im;
const shell = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:[\w/.-]*\/)?(?:sh|bash|zsh)\b|^\s*(?:```|~~~)(?:ba|z)?sh(?:ell)?\b|^\s*\$\s+\w+/im;

const sensitive = (source: string) => credentials.test(source) || privateAddress.test(source);

function skillError(source: string) {
  const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!header) return 'INVALID_FRONTMATTER';
  try {
    const meta = z.object({ name: text, description: text }).parse(parse(header[1], { maxAliasCount: 0 }));
    if (sensitive(JSON.stringify(meta))) return 'SENSITIVE_CONTENT';
  } catch { return 'INVALID_FRONTMATTER'; }
  const plain = source.replace(/[*_`]/g, '').replace(/\\\r?\n/g, ' ');
  if (scripted.test(plain) || numberedCommand.test(source) || numberedCommand.test(plain) || shell.test(source) || shell.test(plain))
    return 'SCRIPTED_SKILL';
}

// The independent gate parses fixtures as data. It never imports candidate modules or executes their tests.
function fixtureValid(path: string, source: string) {
  if (path.endsWith('.md')) return true;
  if (path.endsWith('.ts')) {
    const { program, errors } = parseSync(path, source);
    return !errors.length && program.body.length > 0;
  }
  if (!path.endsWith('.json')) return false;
  try {
    const fixture = JSON.parse(source);
    return fixture !== null && typeof fixture === 'object' && Object.keys(fixture).length > 0 &&
      !sensitive(JSON.stringify(fixture));
  } catch { return false; }
}

export function evaluateEvolutionMr(input: {
  changedFiles: readonly string[]; fileContents: FileContents; nowIso: string;
}) {
  const { changedFiles, fileContents } = input;
  const tracks = new Set<EvolutionTrack>();
  const reasons = new Set<string>();
  const failures: { path: string; reason: string }[] = [];
  const fail = (path: string, reason: string) => {
    reasons.add(reason);
    failures.push({ path, reason });
  };
  const result = () => ({ allowed: !reasons.size, reasons: [...reasons], failures, tracks: [...tracks],
    grantsProductionAuthority: false as const });
  for (const path of changedFiles) {
    const kind = track(path);
    if (!kind) {
      fail(path, 'PROTECTED_PATH_DENIED');
      return result();
    }
    tracks.add(kind);
  }
  if (!changedFiles.length) fail('', 'EMPTY_CHANGE');
  if (!instant.safeParse(input.nowIso).success) fail('', 'INVALID_CLOCK');

  const checked = new Set<string>();
  const roots = new Set<string>();
  function read(path: string) {
    if (!Object.hasOwn(fileContents, path)) return fail(path, 'MISSING_FILE');
    const file = fileContents[path];
    let content: Content;
    if (typeof file === 'string' || file instanceof Uint8Array) content = file;
    else if (file && ['100644', '100755'].includes(file.mode)) content = file.content;
    else return fail(path, 'REGULAR_FILE_REQUIRED');
    if (path.startsWith('skills/') && Buffer.byteLength(content) > 32 * 1024) return fail(path, 'SKILL_TOO_LARGE');
    let source: string;
    try {
      source = typeof content === 'string' ? content : new TextDecoder('utf-8', { fatal: true }).decode(content);
    } catch { return fail(path, 'INVALID_UTF8'); }
    if (!source.isWellFormed() || /[\0\uFFFD]/.test(source)) return fail(path, 'INVALID_UTF8');
    if (!source.trim()) return fail(path, 'EMPTY_FILE');
    if (sensitive(source)) return fail(path, 'SENSITIVE_CONTENT');
    return source;
  }
  function check(path: string) {
    if (checked.has(path)) return;
    checked.add(path);
    const kind = track(path);
    if (kind === 'solutions') {
      const root = path.split('/').slice(0, 2).join('/');
      roots.add(root);
      if (path === root + '/manifest.json') return;
    }
    const source = read(path);
    if (!source) return;
    switch (kind) {
      case 'skills': {
        const reason = skillError(source);
        if (reason) fail(path, reason);
        break;
      }
      case 'knowledge': {
        try {
          const data = knowledge.parse(parse(source, { maxAliasCount: 0 }));
          if (!/\.ya?ml$/.test(path)) fail(path, 'INVALID_KNOWLEDGE');
          if (sensitive(JSON.stringify(data))) fail(path, 'SENSITIVE_CONTENT');
        } catch { fail(path, 'INVALID_KNOWLEDGE'); }
        break;
      }
      case 'evaluations':
        if (!fixtureValid(path, source)) fail(path, 'INVALID_EVALUATION');
        break;
    }
  }
  for (const path of changedFiles) check(path);
  for (const root of roots) {
    const path = root + '/manifest.json';
    const source = read(path);
    if (!source) continue;
    let parsed;
    try { parsed = JSON.parse(source); }
    catch { fail(path, 'INVALID_MANIFEST'); continue; }
    if (parsed?.grantsProductionAuthority !== false) { fail(path, 'MATURITY_AUTHORITY_VIOLATION'); continue; }
    if (sensitive(JSON.stringify(parsed))) { fail(path, 'SENSITIVE_CONTENT'); continue; }
    const manifest = solution.safeParse(parsed).data;
    if (!manifest || manifest.id !== root || Date.parse(manifest.lastVerifiedAt) > Date.parse(input.nowIso)) {
      fail(path, 'INVALID_MANIFEST');
      continue;
    }
    for (const evaluation of manifest.evaluations) {
      if (track(evaluation) !== 'evaluations') fail(path, 'INVALID_EVALUATION_PATH');
      else check(evaluation);
    }
  }
  return result();
}

export function auditAssetLifecycle(input: {
  solutions: readonly { id: string; lastVerifiedAt: string; ttlDays: number }[];
  standingGrants: readonly Pick<StandingGrantRule, 'ruleId' | 'issuedAt' | 'expiresAt' | 'revoked'>[];
  nowIso: string; driftedIds: readonly string[];
}) {
  const now = Date.parse(instant.parse(input.nowIso));
  const drift = new Set(input.driftedIds);
  type Entry = { id: string; kind: 'solution' | 'standing_grant'; reason: 'TTL_EXPIRED' | 'CONTRACT_DRIFT' | 'REVOKED' };
  const revokeAutoRecommend: Entry[] = [];
  function audit(id: string, kind: Entry['kind'], valid: boolean, revoked = false) {
    if (drift.has(id)) revokeAutoRecommend.push({ id, kind, reason: 'CONTRACT_DRIFT' });
    else if (revoked) revokeAutoRecommend.push({ id, kind, reason: 'REVOKED' });
    else if (!valid) revokeAutoRecommend.push({ id, kind, reason: 'TTL_EXPIRED' });
  }
  for (const s of input.solutions) {
    const start = Date.parse(s.lastVerifiedAt);
    audit(s.id, 'solution', Number.isSafeInteger(s.ttlDays) && start <= now && now < start + s.ttlDays * day);
  }
  for (const g of input.standingGrants) {
    const start = Date.parse(g.issuedAt), end = Date.parse(g.expiresAt);
    audit(g.ruleId, 'standing_grant', start <= now && now < end && end - start <= 30 * day, g.revoked !== false);
  }
  return { revokeAutoRecommend, preserveAuditRecords: true as const };
}
