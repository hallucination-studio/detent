import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_FILES = 512;

export type RepoFileMode = '100644' | '100755';

export interface ArtifactOffloader {
  put(bytes: Buffer, contentType?: string): Promise<{ id: string; sha256: string }> | { id: string; sha256: string };
}

export interface BinaryProposalEntry {
  readonly encoding: 'base64' | 'artifact';
  readonly mode: RepoFileMode;
  readonly size: number;
  readonly sha256: string;
  readonly content?: string;
  readonly artifactId?: string;
}

export interface WorkspaceProposalInput {
  operation: string;
  fromWorkspace?: boolean;
  worktreeDir?: string;
  includePaths?: string[];
  sourceDir?: string;
  targetPrefix?: string;
  filesFromDisk?: Record<string, string>;
  files?: Record<string, string>;
  deleteFiles?: string[];
  allowBinary?: boolean;
  base?: string;
  branchName?: string;
  title?: string;
  summary?: string;
  mrIid?: number;
  expectedSourceSha?: string;
  commitMessage?: string;
  defaultBranch?: string;
  extraFields?: Record<string, unknown>;
}

interface OperationShape {
  operation: string;
  kind?: string;
  input?: { fields?: unknown };
}

interface VerifiedFile {
  readonly binary: boolean;
  readonly mode: RepoFileMode;
  readonly size: number;
  readonly sha256: string;
  readonly bytes: Buffer;
  readonly text?: string;
}

function validRepoPath(repoPath: string): boolean {
  return !!repoPath && repoPath.isWellFormed() && !/[\\\u0000-\u001f\u007f]/.test(repoPath) &&
    repoPath.split('/').every(seg => !!seg && seg !== '.' && seg !== '..' && seg.toLowerCase() !== '.git');
}

function containsHardSecret(content: string): boolean {
  return /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----|\bglpat-[A-Za-z0-9_-]{16,}|\bsk-[A-Za-z0-9_-]{20,}/.test(content);
}

function matchesFilter(repoPath: string, filters?: readonly string[]): boolean {
  if (!filters?.length) return true;
  return filters.some(rule => {
    const clean = rule.replace(/\/\*\*$/, '/');
    return clean === '*' || clean === '**' || repoPath === clean ||
      (clean.endsWith('/') && repoPath.startsWith(clean));
  });
}

function resolveAllowedRoots(roots: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const candidate of roots) {
    if (!candidate?.trim() || !existsSync(candidate)) continue;
    const real = realpathSync(candidate);
    if (!out.includes(real)) out.push(real);
  }
  return out;
}

function assertInsideAllowedRoots(localTarget: string, allowedRoots: readonly string[], cwd: string): string {
  const abs = isAbsolute(localTarget) ? resolve(localTarget) : resolve(cwd, localTarget);
  const root = allowedRoots.find(r => abs === r || abs.startsWith(r + sep));
  if (!root) {
    if (!existsSync(abs)) throw Error('SOURCE_FILE_NOT_FOUND:' + localTarget);
    const firstStat = lstatSync(abs);
    if (firstStat.isSymbolicLink()) throw Error('SYMLINK_FORBIDDEN:' + localTarget);
    const realAbs = realpathSync(abs);
    const realRoot = allowedRoots.find(r => realAbs === r || realAbs.startsWith(r + sep));
    if (!realRoot) throw Error('OUTSIDE_LAB_ROOT:' + localTarget);
    verifyNoSymlinkChain(realRoot, relative(realRoot, realAbs));
    return realAbs;
  }
  verifyNoSymlinkChain(root, relative(root, abs));
  return abs;
}

function verifyNoSymlinkChain(root: string, rel: string) {
  if (!rel) {
    if (lstatSync(root).isSymbolicLink()) throw Error('SYMLINK_FORBIDDEN');
    return;
  }
  let cur = root;
  for (const part of rel.split(sep)) {
    if (!part || part === '.') continue;
    if (part === '..') throw Error('PATH_TRAVERSAL');
    cur = join(cur, part);
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) throw Error('SYMLINK_FORBIDDEN:' + part);
  }
}

function readVerifiedFile(fullPath: string, allowBinary: boolean): VerifiedFile {
  const st = lstatSync(fullPath);
  if (st.isSymbolicLink() || !st.isFile()) throw Error('NOT_REGULAR_FILE');
  if (st.size > MAX_FILE_BYTES) throw Error('FILE_TOO_LARGE');
  const bytes = readFileSync(fullPath);
  if (bytes.byteLength > MAX_FILE_BYTES) throw Error('FILE_TOO_LARGE');
  const mode: RepoFileMode = (st.mode & 0o111) !== 0 ? '100755' : '100644';
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const text = bytes.toString('utf8');
  const isBinary = bytes.includes(0) || !text.isWellFormed();
  if (isBinary) {
    if (!allowBinary) throw Error('BINARY_OR_INVALID_UTF8');
    return { binary: true, mode, size: bytes.byteLength, sha256, bytes };
  }
  if (containsHardSecret(text)) throw Error('SECRET_MATERIAL_FORBIDDEN');
  return { binary: false, mode, size: bytes.byteLength, sha256, bytes, text };
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    {
      cwd,
      timeout: 15000,
      maxBuffer: 16 << 20,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    },
  );
}

function walkDirectoryFiles(dir: string, relPrefix: string, files: Map<string, VerifiedFile>, allowBinary: boolean) {
  for (const entry of readdirSync(dir).sort()) {
    if (entry === '.git' || entry === '.DS_Store') continue;
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) throw Error('SYMLINK_FORBIDDEN:' + entry);
    const rel = relPrefix ? relPrefix + '/' + entry : entry;
    if (st.isDirectory()) {
      walkDirectoryFiles(full, rel, files, allowBinary);
    } else if (st.isFile()) {
      if (!validRepoPath(rel)) throw Error('INVALID_REPO_PATH:' + rel);
      files.set(rel, readVerifiedFile(full, allowBinary));
      if (files.size > MAX_TOTAL_FILES) throw Error('TOO_MANY_FILES');
    }
  }
}

function buildProposalPayload(
  spec: WorkspaceProposalInput,
  textFiles: Map<string, string>,
  fileModes: Map<string, RepoFileMode>,
  binaryEntries: Map<string, BinaryProposalEntry>,
  deleted: Set<string>,
  detectedHeadSha: string | undefined,
  operations?: readonly OperationShape[],
): Record<string, unknown> {
  const totalCount = textFiles.size + binaryEntries.size + deleted.size;
  if (totalCount === 0) throw Error('NO_WORKSPACE_CHANGES');
  if (totalCount > MAX_TOTAL_FILES) throw Error('TOO_MANY_FILES');

  const opShape = operations?.find(o => o.operation === spec.operation);
  const isGitMr = opShape ? opShape.kind === 'git' : !spec.mrIid && (!!spec.base || !!detectedHeadSha);
  const fileObj = Object.fromEntries([...textFiles.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const execModes = [...fileModes.entries()].filter(([, mode]) => mode === '100755').sort(([a], [b]) => a.localeCompare(b));
  const binaryObj = Object.fromEntries([...binaryEntries.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const deleteArr = [...deleted].sort();

  const extras: Record<string, unknown> = {
    ...(execModes.length > 0 && { fileModes: Object.fromEntries(execModes) }),
    ...(binaryEntries.size > 0 && { binaryFiles: binaryObj }),
    ...(deleteArr.length > 0 && { deleteFiles: deleteArr }),
  };

  if (isGitMr) {
    const baseSha = spec.base ?? detectedHeadSha;
    if (!baseSha || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseSha)) throw Error('MISSING_BASE_SHA');
    return {
      base: baseSha,
      files: fileObj,
      ...extras,
      ...(spec.branchName && { branchName: spec.branchName }),
      ...(spec.title?.trim() && { title: spec.title.trim() }),
      ...(spec.summary?.trim() && { summary: spec.summary.trim() }),
    };
  }

  return {
    ...(spec.extraFields ?? {}),
    files: fileObj,
    ...extras,
    ...(spec.mrIid !== undefined && { mrIid: spec.mrIid }),
    ...(spec.expectedSourceSha && { expectedSourceSha: spec.expectedSourceSha }),
    ...(spec.commitMessage && { commitMessage: spec.commitMessage }),
    ...(spec.defaultBranch && { defaultBranch: spec.defaultBranch }),
  };
}

function collectVerifiedEntries(
  spec: WorkspaceProposalInput,
  options: { cwd?: string; allowedRoots?: readonly string[]; allowBinary?: boolean },
): {
  textFiles: Map<string, string>;
  fileModes: Map<string, RepoFileMode>;
  rawBinaries: Map<string, VerifiedFile>;
  deleted: Set<string>;
  detectedHeadSha?: string;
} {
  const allowBinary = spec.allowBinary ?? options.allowBinary ?? false;
  const cwd = realpathSync(options.cwd ?? process.cwd());
  const sessionRoot = /^detent-(?:worker|lab|session)-/.test(basename(dirname(cwd))) ? dirname(cwd) : undefined;
  const allowedRoots = options.allowedRoots?.length
    ? [...options.allowedRoots]
    : resolveAllowedRoots([
      cwd,
      sessionRoot,
      process.env.HOME,
      process.env.TMPDIR,
      process.env.DETENT_ROOM_SKILLS,
      process.env.DETENT_SKILLS_DIR,
    ]);

  const textFiles = new Map<string, string>();
  const fileModes = new Map<string, RepoFileMode>();
  const rawBinaries = new Map<string, VerifiedFile>();
  const deleted = new Set<string>();
  let detectedHeadSha: string | undefined;

  const store = (repoPath: string, item: VerifiedFile) => {
    deleted.delete(repoPath);
    fileModes.set(repoPath, item.mode);
    if (item.binary) {
      textFiles.delete(repoPath);
      rawBinaries.set(repoPath, item);
    } else {
      rawBinaries.delete(repoPath);
      textFiles.set(repoPath, item.text!);
    }
  };

  if (spec.fromWorkspace) {
    const worktree = spec.worktreeDir
      ? assertInsideAllowedRoots(spec.worktreeDir, allowedRoots, cwd)
      : cwd;
    if (!lstatSync(worktree).isDirectory()) throw Error('INVALID_WORKTREE');
    detectedHeadSha = runGit(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    const statusRaw = runGit(worktree, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames']);
    const paths = new Map<string, string>();
    const added = new Set<string>();
    if (spec.base !== undefined) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(spec.base)) throw Error('MISSING_BASE_SHA');
      const diff = runGit(worktree, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff',
        '--no-textconv', spec.base + '..HEAD', '--']).split('\0');
      for (let i = 0; i < diff.length - 1; i += 2) {
        const path = diff[i + 1];
        if (diff[i] === 'A') added.add(path);
        paths.set(path, diff[i]);
      }
    }
    // The working tree wins over the committed snapshot, including a re-created deletion.
    for (const record of statusRaw.split('\0')) {
      if (record) paths.set(record.slice(3), record.slice(0, 2));
    }
    for (const [repoPath, xy] of paths) {
      if (repoPath.endsWith('.DS_Store')) continue;
      if (!matchesFilter(repoPath, spec.includePaths)) continue;
      if (!validRepoPath(repoPath)) throw Error('INVALID_REPO_PATH:' + repoPath);
      const full = join(worktree, ...repoPath.split('/'));
      try {
        verifyNoSymlinkChain(worktree, relative(worktree, full));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || !xy.includes('D')) throw err;
        if (!added.has(repoPath)) deleted.add(repoPath);
        continue;
      }
      if (xy.includes('D')) deleted.add(repoPath);
      else store(repoPath, readVerifiedFile(full, allowBinary));
    }
  }

  if (spec.sourceDir) {
    const srcDir = assertInsideAllowedRoots(spec.sourceDir, allowedRoots, cwd);
    if (!lstatSync(srcDir).isDirectory()) throw Error('INVALID_SOURCE_DIR');
    const prefix = spec.targetPrefix?.replace(/^\/+|\/+$/g, '') ?? '';
    if (prefix && !validRepoPath(prefix)) throw Error('INVALID_TARGET_PREFIX');
    const walked = new Map<string, VerifiedFile>();
    walkDirectoryFiles(srcDir, prefix, walked, allowBinary);
    for (const [repoPath, item] of walked) {
      if (!matchesFilter(repoPath, spec.includePaths)) continue;
      store(repoPath, item);
    }
  }

  if (spec.filesFromDisk) {
    for (const [repoPath, localTarget] of Object.entries(spec.filesFromDisk)) {
      if (typeof localTarget !== 'string' || !localTarget.trim()) throw Error('INVALID_LOCAL_PATH:' + repoPath);
      if (!validRepoPath(repoPath)) throw Error('INVALID_REPO_PATH:' + repoPath);
      const full = assertInsideAllowedRoots(localTarget, allowedRoots, cwd);
      store(repoPath, readVerifiedFile(full, allowBinary));
    }
  }

  if (spec.files) {
    for (const [repoPath, content] of Object.entries(spec.files)) {
      if (!validRepoPath(repoPath)) throw Error('INVALID_REPO_PATH:' + repoPath);
      if (Buffer.byteLength(content) > MAX_FILE_BYTES || content.includes('\0') || !content.isWellFormed())
        throw Error('INVALID_INLINE_FILE:' + repoPath);
      if (containsHardSecret(content)) throw Error('SECRET_MATERIAL_FORBIDDEN');
      deleted.delete(repoPath);
      rawBinaries.delete(repoPath);
      textFiles.set(repoPath, content);
      fileModes.set(repoPath, '100644');
    }
  }

  for (const repoPath of spec.deleteFiles ?? []) {
    if (!validRepoPath(repoPath)) throw Error('INVALID_REPO_PATH:' + repoPath);
    textFiles.delete(repoPath);
    rawBinaries.delete(repoPath);
    fileModes.delete(repoPath);
    deleted.add(repoPath);
  }

  return { textFiles, fileModes, rawBinaries, deleted, detectedHeadSha };
}

export function collectWorkspaceProposal(
  spec: WorkspaceProposalInput,
  options: {
    cwd?: string;
    allowedRoots?: readonly string[];
    operations?: readonly OperationShape[];
    allowBinary?: boolean;
  } = {},
): Record<string, unknown> {
  const { textFiles, fileModes, rawBinaries, deleted, detectedHeadSha } = collectVerifiedEntries(spec, options);
  const binaryEntries = new Map<string, BinaryProposalEntry>();
  for (const [repoPath, item] of rawBinaries) {
    binaryEntries.set(repoPath, {
      encoding: 'base64',
      mode: item.mode,
      size: item.size,
      sha256: item.sha256,
      content: item.bytes.toString('base64'),
    });
  }
  return buildProposalPayload(spec, textFiles, fileModes, binaryEntries, deleted, detectedHeadSha, options.operations);
}

/**
 * Async variant that offloads binary blobs to an optional `ArtifactOffloader`
 * (e.g. `ArtifactStore`) instead of embedding base64 payloads inline.
 */
export async function collectWorkspaceProposalAsync(
  spec: WorkspaceProposalInput,
  options: {
    cwd?: string;
    allowedRoots?: readonly string[];
    operations?: readonly OperationShape[];
    allowBinary?: boolean;
    artifactOffloader?: ArtifactOffloader;
  } = {},
): Promise<Record<string, unknown>> {
  const { textFiles, fileModes, rawBinaries, deleted, detectedHeadSha } = collectVerifiedEntries(spec, options);
  const binaryEntries = new Map<string, BinaryProposalEntry>();
  for (const [repoPath, item] of rawBinaries) {
    if (options.artifactOffloader) {
      const ref = await options.artifactOffloader.put(item.bytes, 'application/octet-stream');
      binaryEntries.set(repoPath, {
        encoding: 'artifact',
        mode: item.mode,
        size: item.size,
        sha256: ref.sha256,
        artifactId: ref.id,
      });
    } else {
      binaryEntries.set(repoPath, {
        encoding: 'base64',
        mode: item.mode,
        size: item.size,
        sha256: item.sha256,
        content: item.bytes.toString('base64'),
      });
    }
  }
  return buildProposalPayload(spec, textFiles, fileModes, binaryEntries, deleted, detectedHeadSha, options.operations);
}

function loadContextOperations(): OperationShape[] {
  try {
    const ctxPath = process.env.DETENT_CONTEXT_FILE;
    if (!ctxPath || !existsSync(ctxPath)) return [];
    const parsed = JSON.parse(readFileSync(ctxPath, 'utf8')) as {
      capabilities?: { operations?: OperationShape[] };
    };
    return Array.isArray(parsed.capabilities?.operations) ? parsed.capabilities.operations : [];
  } catch {
    return [];
  }
}

export const inject = ['tools'];

export function apply(ctx: Context) {
  const observeUrl = process.env.DETENT_OBSERVE_URL;
  const observeToken = process.env.DETENT_OBSERVE_TOKEN;
  if (!observeUrl || !observeToken) return;

  const output = {
    schema: { type: 'string' as const },
    render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
  };

  ctx.tools.register(defineTool({
    name: 'prepare_workspace',
    host: 'independent',
    output,
    description:
      '从当前私人 Lab 磁盘直接打包已测试通过的文件并提交变更预览（零文件背写）。' +
      '支持三种磁盘采集方式：1) fromWorkspace=true 自动读取当前 Git 工作区 HEAD 作为 base 并采集全部新增/修改/删除文件；' +
      '2) sourceDir 递归打包指定本地验证目录（自动忽略 .git）；3) filesFromDisk 传入 {"仓库目标路径":"Lab本地文件路径"} 精确打包。' +
      '单文件上限 2 MiB，最多 512 个文件，保留可执行位 100755。仅生成候选卡片，不直接执行。',
    parameters: {
      operation: { type: 'string', required: true, description: '已授权的操作名，如 hub.propose_mr、*.propose_mr、*.gitlab.init-empty-repo、*.gitlab.append-commit' },
      fromWorkspace: { type: 'boolean', description: '从当前 Git 工作区（或 worktreeDir）自动提取 HEAD base 与相对 HEAD 的新增/修改/删除文件' },
      worktreeDir: { type: 'string', description: '可选，Git 工作区本地目录，默认为当前工作目录' },
      includePaths: { type: 'array', items: { type: 'string' }, description: '可选，仅采集匹配这些前缀或精确路径的文件' },
      sourceDir: { type: 'string', description: '可选，递归采集该 Lab 本地目录下的全部普通文件（适合 init-empty-repo 或在 $TMPDIR 验证后的目录）' },
      targetPrefix: { type: 'string', description: '可选，给 sourceDir 采集出的相对路径统一加上仓库目录前缀' },
      filesFromDisk: { type: 'object', additionalProperties: true, description: '可选，{"仓库相对路径": "Lab本地文件路径"} 映射，直接从磁盘读取已验证文件字节' },
      deleteFiles: { type: 'array', items: { type: 'string' }, description: '可选，要在目标仓删除的文件相对路径列表' },
      allowBinary: { type: 'boolean', description: '可选，目标操作支持时允许打包二进制文件（base64）' },
      base: { type: 'string', description: '可选，40 位基准 commit SHA（fromWorkspace=true 时自动从 HEAD 读取，跨仓 propose_mr 时显式传入）' },
      branchName: { type: 'string', description: '可选，自定义候选分支名（须符合 allowedBranchPrefixes）' },
      title: { type: 'string', description: '可选，合并请求标题和提交首行，简述变更目的，最多 120 个字符' },
      summary: { type: 'string', description: '可选，合并请求说明，概述变更、影响和验证结果，最多 2000 个字符' },
      mrIid: { type: 'integer', description: 'append-commit 必填：目标合并请求 IID' },
      expectedSourceSha: { type: 'string', description: 'append-commit 必填：MR 源分支当前 40 位 HEAD SHA' },
      commitMessage: { type: 'string', description: '可选，init-empty-repo 或 append-commit 的提交说明' },
      defaultBranch: { type: 'string', description: '可选，init-empty-repo 的默认分支名' },
    },
    async execute(rawArgs, exec) {
      const spec = rawArgs as unknown as WorkspaceProposalInput;
      const candidate = collectWorkspaceProposal(spec, {
        operations: loadContextOperations(),
      });
      const res = await fetch(observeUrl, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([exec.signal, AbortSignal.timeout(20000)]),
        headers: {
          authorization: 'Bearer ' + observeToken,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'prepare',
            arguments: { operation: spec.operation, candidate },
          },
        }),
      });
      if (!res.ok) throw Error('PREPARE_HTTP_' + res.status);
      const body = await res.json() as {
        result?: { content?: { type?: string; text?: string }[]; isError?: boolean };
        error?: { message?: string };
      };
      if (body.error) throw Error(body.error.message || 'PREPARE_RPC_ERROR');
      const item = body.result?.content?.find(c => typeof c.text === 'string')?.text;
      if (!item) throw Error('EMPTY_PREPARE_RESPONSE');
      return item;
    },
  }));
}
