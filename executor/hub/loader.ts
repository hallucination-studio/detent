import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseDocument } from 'yaml';
import { COMMIT_SHA_RE, EMPTY_REPO_REVISION, hubGovernanceSchema, type HubSnapshot } from '../contracts.ts';
import { git, gitAsync, isValidRepoPath, materializeReadOnlySnapshot, materializeReadOnlySnapshotAsync,
  resolveRepoRevision, resolveRepoRevisionAsync } from '../connectors/git.ts';
import { isSafeSkillRelPath, validateApprovedHubSkill, type ApprovedHubSkill } from '../lab/skills.ts';

const governanceNames = new Set(['governance.yaml', 'governance.yml', 'governance.json']);
const maxGovernanceBytes = 256 * 1024;
const maxBlobBytes = 10 * 1024 * 1024;
const credential = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:glpat-|sk-)[\w.-]+/i;

function checkContent(text: string, secrets: readonly string[]) {
  if (credential.test(text) || secrets.some(secret => secret && text.includes(secret)))
    throw Error('HUB_SECRET_MATERIAL_FORBIDDEN');
}

function isGovernanceFilePath(path: string): boolean {
  return governanceNames.has(path);
}

function parseGovernance(raw: string, json: boolean, secrets: readonly string[]) {
  try {
    if (Buffer.byteLength(raw, 'utf8') > maxGovernanceBytes) throw Error('INVALID_HUB_GOVERNANCE');
    if (json) JSON.parse(raw);
    const doc = parseDocument(raw, { uniqueKeys: true, prettyErrors: false });
    if (doc.errors.length) throw Error('INVALID_YAML');
    const data = doc.toJS({ maxAliasCount: 0 });
    checkContent(JSON.stringify(data), secrets);
    // Harmless metadata stays on disk and never enters HubGovernance or grants authority.
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, 'metadata')) {
      const { metadata: _metadata, ...policy } = data;
      return hubGovernanceSchema.parse(policy);
    }
    return hubGovernanceSchema.parse(data);
  } catch {
    // Parser diagnostics may contain fragments of the input.
    throw Error('INVALID_HUB_GOVERNANCE');
  }
}

function checkRevision(repo: string, sha: string) {
  if (!COMMIT_SHA_RE.test(sha) || resolveRepoRevision(repo, sha) !== sha) throw Error('INVALID_HUB_REVISION');
}

async function checkRevisionAsync(repo: string, sha: string) {
  if (!COMMIT_SHA_RE.test(sha) || await resolveRepoRevisionAsync(repo, sha) !== sha) throw Error('INVALID_HUB_REVISION');
}

function* hubEntries(tree: string) {
  let hasGovernance = false;
  for (const entry of tree.split('\0')) {
    if (!entry) continue;
    const match = /^(100644|100755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/s.exec(entry);
    if (!match) throw Error('UNSAFE_HUB_ENTRY');
    const [, , oid, bytes, path] = match;
    if (!isValidRepoPath(path) || basename(path).toLowerCase() === 'cordis.patch.yml') throw Error('UNSAFE_HUB_PATH');
    const config = isGovernanceFilePath(path);
    if (config && (hasGovernance || Number(bytes) > maxGovernanceBytes)) throw Error('INVALID_HUB_GOVERNANCE');
    hasGovernance ||= config;
    yield { oid, large: Number(bytes) > maxBlobBytes, config, path };
  }
}

function hubSnapshot(repoPath: string, revision: string, bootstrapOwners: readonly string[], fileCount: number,
  governance?: HubSnapshot['governance']): HubSnapshot {
  return { revision, isBootstrap: !governance, rootOwners: governance?.rootOwners ?? [...bootstrapOwners],
    governance: governance ?? hubGovernanceSchema.parse({}), repoPath, fileCount };
}

export function loadHubSnapshot(repoPath: string, sha: string, bootstrapOwners: readonly string[],
  extraSecrets: readonly string[] = []): HubSnapshot {
  if (sha === EMPTY_REPO_REVISION) return hubSnapshot(repoPath, sha, bootstrapOwners, 0);
  checkRevision(repoPath, sha);
  const tree = git(repoPath, ['ls-tree', '-r', '-l', '-z', sha], 60_000, 128 << 20);
  let governance: HubSnapshot['governance'] | undefined;
  let fileCount = 0;
  for (const { oid, large, config, path } of hubEntries(tree)) {
    fileCount++;
    if (large) continue;
    const raw = git(repoPath, ['cat-file', 'blob', oid], 15_000, maxBlobBytes);
    checkContent(raw, extraSecrets);
    if (config) governance = parseGovernance(raw, path.endsWith('.json'), extraSecrets);
  }
  return hubSnapshot(repoPath, sha, bootstrapOwners, fileCount, governance);
}

export async function loadHubSnapshotAsync(repoPath: string, sha: string, bootstrapOwners: readonly string[],
  extraSecrets: readonly string[] = []): Promise<HubSnapshot> {
  if (sha === EMPTY_REPO_REVISION) return hubSnapshot(repoPath, sha, bootstrapOwners, 0);
  await checkRevisionAsync(repoPath, sha);
  const tree = await gitAsync(repoPath, ['ls-tree', '-r', '-l', '-z', sha], 60_000, 128 << 20);
  let governance: HubSnapshot['governance'] | undefined;
  let fileCount = 0;
  for (const { oid, large, config, path } of hubEntries(tree)) {
    fileCount++;
    if (large) continue;
    const raw = await gitAsync(repoPath, ['cat-file', 'blob', oid], 15_000, maxBlobBytes);
    checkContent(raw, extraSecrets);
    if (config) governance = parseGovernance(raw, path.endsWith('.json'), extraSecrets);
  }
  return hubSnapshot(repoPath, sha, bootstrapOwners, fileCount, governance);
}

function prepareHubDirectory(targetDir: string) {
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  if (!lstatSync(targetDir).isDirectory() || readdirSync(targetDir).length) throw Error('INVALID_WORKSPACE');
}

export function materializeHubSnapshot(repoPath: string, sha: string, targetDir: string) {
  prepareHubDirectory(targetDir);
  if (sha === EMPTY_REPO_REVISION) return;
  checkRevision(repoPath, sha);
  materializeReadOnlySnapshot(repoPath, targetDir, sha);
}

export async function materializeHubSnapshotAsync(repoPath: string, sha: string, targetDir: string) {
  prepareHubDirectory(targetDir);
  if (sha === EMPTY_REPO_REVISION) return;
  await checkRevisionAsync(repoPath, sha);
  await materializeReadOnlySnapshotAsync(repoPath, targetDir, sha);
}

// Only inspect an immutable materialized tree. Never follow links into the host filesystem.
export function discoverHubSkills(hubDir: string): ApprovedHubSkill[] {
  const root = join(hubDir, 'skills');
  if (![hubDir, root].every(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory())) return [];
  const skills: ApprovedHubSkill[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    const stat = lstatSync(join(dir, 'SKILL.md'), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxBlobBytes) continue;
    const skill = { name: entry.name, markdown: readFileSync(join(dir, 'SKILL.md'), 'utf8'), files: Object.create(null) as Record<string, string> };
    if (!validateApprovedHubSkill(skill)) continue;
    function collect(folder: string, prefix: string): boolean {
      for (const item of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, item.name);
        const rel = prefix + item.name;
        if (item.isSymbolicLink()) return false;
        if (!isSafeSkillRelPath(rel)) continue;
        if (item.isDirectory()) { if (!collect(path, rel + '/')) return false; }
        else if (item.isFile() && lstatSync(path).size <= maxBlobBytes) {
          const content = readFileSync(path);
          if (!content.includes(0)) skill.files[rel] = content.toString('utf8');
        }
      }
      return true;
    }
    if (collect(dir, '')) skills.push(skill);
  }
  return skills;
}
