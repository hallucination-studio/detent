import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync,
  rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { classificationSchema, enforceInfoFlow, type Classification, type EffectFamily } from '../../effects/src/index.js';
import { storageRoot, workspaceFile } from './paths.js';

const limitBytes = 2048;
const text = z.string().trim().min(1);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const artifactId = z.uuid();
const scriptName = z.string().regex(/^[\w-][\w.-]{0,254}$/)
  .refine(name => !['index.json', 'evidence.json'].includes(name.toLowerCase()));
export const LiquidPrecedentIndex = z.strictObject({
  version: z.literal(1), artifactId, issueRef: text, resourceScope: text,
  effectFamily: z.enum(['git.propose', 'artifact.publish', 'pointer.switch', 'data.patch',
    'infra.apply', 'job.run_bounded', 'external.invoke'] satisfies EffectFamily[]),
  classification: classificationSchema, archivedAt: z.iso.datetime(), summary: text,
  schemaSignature: text, keyInvariants: z.array(text), scriptName, scriptSha256: sha, receiptDigest: sha,
});
export type LiquidPrecedentIndex = z.infer<typeof LiquidPrecedentIndex>;
export interface LiquidArchiveInput extends Pick<LiquidPrecedentIndex,
  'issueRef' | 'resourceScope' | 'effectFamily' | 'classification' | 'summary' | 'receiptDigest'> {
  workspace: string;
  archiveRoot: string;
  scriptPath: string;
  notes: string;
  schemaSignature?: string;
  keyInvariants?: readonly string[];
  secrets?: readonly string[];
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const credential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:Bearer\s+\S+|sk-[\w-]{8,}|glpat-[\w-]+|gh[pousr]_\w+|AKIA[A-Z0-9]{16}|eyJ[\w-]{10,}\.[\w.-]+)|(?:password|secret|api[_-]?key|token)["']?\s*[:=]\s*["']?[^\s"']+/i;

function compact(index: LiquidPrecedentIndex) {
  const json = JSON.stringify(index);
  if (Buffer.byteLength(json) <= limitBytes) return json;
  // Count JSON escaping as well as multi-byte code points.
  let room = limitBytes - Buffer.byteLength(JSON.stringify({ ...index, summary: '…' }));
  if (room < 0) throw Error('LIQUID_INDEX_TOO_LARGE');
  let prefix = '';
  for (const char of index.summary) {
    room -= Buffer.byteLength(JSON.stringify(char)) - 2;
    if (room < 0) break;
    prefix += char;
  }
  return JSON.stringify({ ...index, summary: prefix + '…' });
}

export function archiveLiquidArtifact(input: LiquidArchiveInput) {
  const script = workspaceFile(input.workspace, input.scriptPath);
  const index = LiquidPrecedentIndex.parse({
    version: 1, artifactId: randomUUID(), archivedAt: new Date().toISOString(),
    issueRef: input.issueRef, resourceScope: input.resourceScope, effectFamily: input.effectFamily,
    classification: input.classification, summary: input.summary, receiptDigest: input.receiptDigest,
    schemaSignature: input.schemaSignature ?? 'unknown', keyInvariants: input.keyInvariants ?? [],
    scriptName: basename(input.scriptPath), scriptSha256: hash(script),
  });
  const secrets = [...input.secrets ?? [], process.env.BOT_TURN_TOKEN, process.env.DEEPSEEK_API_KEY];
  const fields = [script, input.notes, index.scriptName, index.summary, index.schemaSignature,
    index.issueRef, index.resourceScope, ...index.keyInvariants];
  if (!script.trim() || fields.some(s => s.includes('\0') || credential.test(s) ||
    secrets.some(secret => secret && s.includes(secret)))) throw Error('UNSAFE_LIQUID_ARTIFACT');
  const indexJson = compact(index);
  const indexBytes = Buffer.byteLength(indexJson, 'utf8');
  if (indexBytes > limitBytes) throw Error('LIQUID_INDEX_TOO_LARGE');
  const root = storageRoot(input.archiveRoot);
  const dir = join(root, '.' + index.artifactId);
  mkdirSync(dir, { mode: 0o700 });
  try {
    const save = (name: string, body: string) => writeFileSync(join(dir, name), body, { flag: 'wx', mode: 0o400 });
    save(index.scriptName, script);
    save('evidence.json', JSON.stringify({ ...index, notes: input.notes }));
    save('index.json', indexJson);
    renameSync(dir, join(root, index.artifactId));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return { archived: true, artifactId: index.artifactId, indexBytes } as const;
}

function readIndex(root: string, id: string) {
  const json = workspaceFile(root, join(artifactId.parse(id), 'index.json'), limitBytes);
  const index = LiquidPrecedentIndex.parse(JSON.parse(json));
  if (index.artifactId !== id) throw Error('ARCHIVE_ID_MISMATCH');
  return index;
}

export function listLiquidPrecedentIndexes(archiveRoot: string, options: {
  audienceMaxClassification: Classification; effectFamily?: EffectFamily; limit?: number;
  allowedArtifactIds?: readonly string[];
}) {
  const ceiling = classificationSchema.parse(options.audienceMaxClassification);
  const limit = z.int().nonnegative().parse(options.limit ?? 10);
  if (!existsSync(archiveRoot)) return [];
  const root = storageRoot(archiveRoot);
  const indexes: LiquidPrecedentIndex[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !artifactId.safeParse(entry.name).success) continue;
    if (options.allowedArtifactIds && !options.allowedArtifactIds.includes(entry.name)) continue;
    const index = readIndex(root, entry.name);
    if (options.effectFamily && options.effectFamily !== index.effectFamily) continue;
    try {
      enforceInfoFlow({ dataClassification: index.classification,
        destinationMaxClassification: ceiling, issueAudienceMaxClassification: ceiling });
    } catch { continue; }
    indexes.push(index);
  }
  return indexes.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt)).slice(0, limit);
}

export function materializePrecedentDir(archiveRoot: string, targetPrecedentsDir: string,
  allowedArtifactIds: readonly string[]) {
  const root = storageRoot(archiveRoot);
  const target = resolve(targetPrecedentsDir);
  if (realpathSync(join(target, '..')) !== join(target, '..')) throw Error('INVALID_PRECEDENT_PATH');
  const artifacts = [...new Set(allowedArtifactIds)].map(id => {
    const index = readIndex(root, id);
    const script = workspaceFile(root, join(id, index.scriptName));
    if (hash(script) !== index.scriptSha256) throw Error('ARCHIVED_SCRIPT_MISMATCH');
    const evidence = workspaceFile(root, join(id, 'evidence.json'));
    return { index, script, evidence };
  });
  mkdirSync(target, { mode: 0o700 });
  for (const { index, script, evidence } of artifacts) {
    const dir = join(target, index.artifactId);
    mkdirSync(dir, { mode: 0o700 });
    for (const [name, contents] of [[index.scriptName, script], ['index.json', JSON.stringify(index)],
      ['evidence.json', evidence]]) {
      const path = join(dir, name);
      writeFileSync(path, contents, { flag: 'wx', mode: 0o444 });
      chmodSync(path, 0o444);
    }
    chmodSync(dir, 0o555);
  }
  chmodSync(target, 0o555);
  return target;
}

// Release only the files this turn placed in the reserved directory. Never follow worker links.
export function releasePrecedents(target: string, indexes: readonly LiquidPrecedentIndex[]) {
  if (realpathSync(target) !== target) throw Error('INVALID_PRECEDENT_PATH');
  chmodSync(target, 0o700);
  for (const index of indexes) {
    const dir = join(target, index.artifactId);
    if (!lstatSync(dir).isDirectory()) throw Error('INVALID_PRECEDENT_PATH');
    chmodSync(dir, 0o700);
    for (const name of [index.scriptName, 'index.json', 'evidence.json']) unlinkSync(join(dir, name));
    rmdirSync(dir);
  }
  rmdirSync(target);
}
