import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { classificationSchema, enforceInfoFlow, type Classification, type EffectFamily } from '../../effects/src/index.js';
import { assertMaxBytes, decodeHexDigest, decodeUtf8, decodeUuid, encodeHexDigest, encodeUtf8, encodeUuid,
  toMysqlUtcDatetime, type MysqlClient } from '../../storage/src/index.js';
import { workspaceFile } from './paths.js';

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

export async function archiveLiquidArtifact(client: MysqlClient, input: LiquidArchiveInput) {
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
  const body = Buffer.from(script);
  const evidence = Buffer.from(JSON.stringify({ ...index, notes: input.notes }));
  assertMaxBytes(body, 524288);
  assertMaxBytes(evidence, 524288);
  await client.execute(`INSERT INTO liquid_artifacts (artifact_id, issue_ref, resource_scope, effect_family,
    classification, archived_at, script_name, script_sha256, receipt_digest, index_bytes, script, evidence)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [encodeUuid(index.artifactId), encodeUtf8(index.issueRef, 256),
    encodeUtf8(index.resourceScope, 1024), index.effectFamily, classificationSchema.options.indexOf(index.classification),
    toMysqlUtcDatetime(index.archivedAt), encodeUtf8(index.scriptName, 256), encodeHexDigest(index.scriptSha256),
    encodeHexDigest(index.receiptDigest), encodeUtf8(indexJson, limitBytes), body, evidence]);
  return { archived: true, artifactId: index.artifactId, indexBytes } as const;
}

type IndexRow = { artifact_id: Buffer; index_bytes: Buffer };

function readIndex(row: IndexRow) {
  assertMaxBytes(row.index_bytes, limitBytes);
  const index = LiquidPrecedentIndex.parse(JSON.parse(decodeUtf8(row.index_bytes)));
  if (index.artifactId !== decodeUuid(row.artifact_id)) throw Error('ARCHIVE_ID_MISMATCH');
  return index;
}

export async function listLiquidPrecedentIndexes(client: MysqlClient, options: {
  audienceMaxClassification: Classification; effectFamily?: EffectFamily; limit?: number;
  allowedArtifactIds?: readonly string[];
}) {
  const ceiling = classificationSchema.parse(options.audienceMaxClassification);
  const limit = z.int().nonnegative().parse(options.limit ?? 10);
  if (!limit || options.allowedArtifactIds?.length === 0) return [];
  let sql = 'SELECT artifact_id, index_bytes FROM liquid_artifacts WHERE classification <= ?';
  const params: unknown[] = [classificationSchema.options.indexOf(ceiling)];
  if (options.effectFamily) {
    sql += ' AND effect_family = ?';
    params.push(options.effectFamily);
  }
  if (options.allowedArtifactIds) {
    const ids = [...new Set(options.allowedArtifactIds)];
    sql += ' AND artifact_id IN (' + ids.map(() => '?').join(',') + ')';
    params.push(...ids.map(encodeUuid));
  }
  const indexes: LiquidPrecedentIndex[] = [];
  for (const row of await client.query<IndexRow>(sql, params)) {
    const index = readIndex(row);
    if (options.effectFamily && options.effectFamily !== index.effectFamily) continue;
    enforceInfoFlow({ dataClassification: index.classification,
      destinationMaxClassification: ceiling, issueAudienceMaxClassification: ceiling });
    indexes.push(index);
  }
  return indexes.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt)).slice(0, limit);
}

export async function readLiquidArtifact(client: MysqlClient, id: string) {
  const [row] = await client.query<IndexRow & {
    script_name: Buffer; script_sha256: Buffer; script: Buffer; evidence: Buffer;
  }>(`SELECT artifact_id, script_name, script_sha256, index_bytes, script, evidence
    FROM liquid_artifacts WHERE artifact_id = ?`, [encodeUuid(artifactId.parse(id))]);
  if (!row) throw Error('ARCHIVE_NOT_FOUND');
  const index = readIndex(row);
  const script = decodeUtf8(row.script);
  if (index.artifactId !== id || index.scriptName !== decodeUtf8(row.script_name) ||
      index.scriptSha256 !== decodeHexDigest(row.script_sha256) || hash(script) !== index.scriptSha256)
    throw Error('ARCHIVED_SCRIPT_MISMATCH');
  return { index, indexBytes: row.index_bytes.length, script, evidence: decodeUtf8(row.evidence) };
}

export async function materializePrecedentDir(client: MysqlClient, targetPrecedentsDir: string,
  allowedArtifactIds: readonly string[]) {
  const target = resolve(targetPrecedentsDir);
  if (realpathSync(join(target, '..')) !== join(target, '..')) throw Error('INVALID_PRECEDENT_PATH');
  const artifacts = [];
  for (const id of new Set(allowedArtifactIds)) artifacts.push(await readLiquidArtifact(client, id));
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
