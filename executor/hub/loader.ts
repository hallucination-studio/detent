import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isNode, parseDocument, visit } from 'yaml';
import { COMMIT_SHA_RE, EMPTY_REPO_REVISION, hubGovernanceSchema, type HubSnapshot } from '../contracts.ts';
import { git, gitAsync, isValidRepoPath, materializeReadOnlySnapshot, materializeReadOnlySnapshotAsync,
  resolveRepoRevision, resolveRepoRevisionAsync } from '../connectors/git.ts';
import { isSafeSkillRelPath, validateApprovedHubSkill, type ApprovedHubSkill } from '../lab/skills.ts';

const governanceNames = new Set(['governance.yaml', 'governance.yml', 'governance.json']);
const maxGovernanceBytes = 256 * 1024;
const maxBlobBytes = 10 * 1024 * 1024;
const credential = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:glpat-|sk-)[\w.-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|https?:\/\/[^/\s@]+@|\bBearer[ \t]+[\w.~+/-]+/i;

function checkContent(text: string, secrets: readonly string[]) {
  if (credential.test(text) || secrets.some(secret => secret && text.includes(secret)))
    throw Error('HUB_SECRET_MATERIAL_FORBIDDEN');
}

// Keep large text files subject to the same checks without buffering the blob in the host process.
function blobScanner(secrets: readonly string[]) {
  const overlap = secrets.reduce((n, secret) => Math.max(n, secret.length), 8192);
  const decoder = new TextDecoder();
  let tail = '', position = 0;
  return (chunk: Buffer) => {
    if (position < 8192 && chunk.subarray(0, 8192 - position).includes(0)) return false;
    const text = tail + decoder.decode(chunk, { stream: true });
    checkContent(text, secrets);
    tail = text.slice(-overlap);
    position += chunk.length;
    return true;
  };
}

const blobEnv = { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' };

async function checkLargeBlobAsync(repo: string, oid: string, secrets: readonly string[]) {
  const child = spawn('git', ['--no-optional-locks', '--no-replace-objects', 'cat-file', 'blob', oid], {
    cwd: repo, stdio: ['ignore', 'pipe', 'ignore'], env: blobEnv, timeout: 60_000,
  });
  const scan = blobScanner(secrets);
  const read = async () => {
    let binary = false;
    for await (const chunk of child.stdout) {
      if (!binary) binary = !scan(chunk);
    }
  };
  try {
    const [[code]] = await Promise.all([once(child, 'close'), read()]);
    if (code !== 0) throw Error('HUB_BLOB_READ_FAILED');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

function checkLargeBlob(repo: string, oid: string, secrets: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-blob-'));
  try {
    const fd = openSync(join(dir, 'blob'), 'wx+', 0o600);
    try {
      execFileSync('git', ['--no-replace-objects', 'cat-file', 'blob', oid], {
        cwd: repo, stdio: ['ignore', fd, 'ignore'], timeout: 60_000,
        env: blobEnv,
      });
      const chunk = Buffer.allocUnsafe(256 * 1024);
      const scan = blobScanner(secrets);
      let position = 0;
      for (;;) {
        const n = readSync(fd, chunk, 0, chunk.length, position);
        if (!n || !scan(chunk.subarray(0, n))) break;
        position += n;
      }
    } finally { closeSync(fd); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function isGovernanceFilePath(path: string): boolean {
  return governanceNames.has(path);
}

export function parseGovernance(raw: string, json: boolean, secrets: readonly string[]) {
  try {
    if (Buffer.byteLength(raw, 'utf8') > maxGovernanceBytes) throw Error('INVALID_HUB_GOVERNANCE');
    if (json) JSON.parse(raw);
    const doc = parseDocument(raw, { uniqueKeys: true, prettyErrors: false });
    if (doc.errors.length || doc.warnings.length) throw Error('INVALID_YAML');
    visit(doc, (_, node) => {
      if (isNode(node) && node.tag) throw Error('YAML_TAG_FORBIDDEN');
    });
    const data = doc.toJS({ maxAliasCount: 0 });
    checkContent(JSON.stringify(data), secrets);
    // File metadata stays in the read-only checkout. It grants no authority and never enters HubGovernance.
    if (data && typeof data === 'object' && Object.hasOwn(data, 'metadata')) {
      const { metadata, ...policy } = data;
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw Error('INVALID_METADATA');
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
    if (large) { checkLargeBlob(repoPath, oid, extraSecrets); continue; }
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
    if (large) { await checkLargeBlobAsync(repoPath, oid, extraSecrets); continue; }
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
    const file = join(dir, 'SKILL.md');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxBlobBytes) continue;
    const markdown = readFileSync(file, 'utf8');
    const files: Record<string, string> = Object.create(null);
    const skill = { name: entry.name, markdown, files };
    if (!validateApprovedHubSkill(skill)) continue;
    function collect(folder: string, prefix: string): boolean {
      for (const item of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, item.name);
        const rel = prefix + item.name;
        if (item.isSymbolicLink()) return false;
        if (!isSafeSkillRelPath(rel)) continue;
        if (item.isDirectory()) {
          if (!collect(path, rel + '/')) return false;
        } else if (item.isFile() && lstatSync(path).size <= maxBlobBytes) {
          const content = readFileSync(path);
          if (!content.includes(0)) files[rel] = content.toString('utf8');
        }
      }
      return true;
    }
    if (collect(dir, '')) skills.push(skill);
  }
  return skills;
}
