import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';

const MAX_FILE_BYTES = 262144;
const MAX_TOTAL_FILES = 128;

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

function validRepoPath(repoPath: string): boolean {
  return !!repoPath && repoPath.isWellFormed() && !/[\\\u0000-\u001f\u007f]/.test(repoPath) &&
    repoPath.split('/').every(seg => !!seg && seg !== '.' && seg !== '..' && seg.toLowerCase() !== '.git');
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
    // Also check after resolving parent in case cwd/tmpdir has /var -> /private/var alias on macOS
    const parentExists = existsSync(abs);
    if (!parentExists) throw Error('SOURCE_FILE_NOT_FOUND:' + localTarget);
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

function readVerifiedFile(fullPath: string): string {
  const st = lstatSync(fullPath);
  if (st.isSymbolicLink() || !st.isFile()) throw Error('NOT_REGULAR_FILE');
  if (st.size > MAX_FILE_BYTES) throw Error('FILE_TOO_LARGE');
  const buf = readFileSync(fullPath);
  if (buf.byteLength > MAX_FILE_BYTES) throw Error('FILE_TOO_LARGE');
  const content = buf.toString('utf8');
  if (content.includes('\0') || !content.isWellFormed()) throw Error('BINARY_OR_INVALID_UTF8');
  return content;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    {
      cwd,
      timeout: 10000,
      maxBuffer: 4 << 20,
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

function walkDirectoryFiles(dir: string, relPrefix: string, files: Map<string, string>) {
  for (const entry of readdirSync(dir).sort()) {
    if (entry === '.git' || entry === '.DS_Store') continue;
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) throw Error('SYMLINK_FORBIDDEN:' + entry);
    const rel = relPrefix ? relPrefix + '/' + entry : entry;
    if (st.isDirectory()) {
      walkDirectoryFiles(full, rel, files);
    } else if (st.isFile()) {
      if (!validRepoPath(rel)) throw Error('INVALID_REPO_PATH:' + rel);
      files.set(rel, readVerifiedFile(full));
      if (files.size > MAX_TOTAL_FILES) throw Error('TOO_MANY_FILES');
    }
  }
}

export function collectWorkspaceProposal(
  spec: WorkspaceProposalInput,
  options: {
    cwd?: string;
    allowedRoots?: readonly string[];
    operations?: readonly OperationShape[];
  } = {},
): Record<string, unknown> {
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

  const files = new Map<string, string>();
  const deleted = new Set<string>();
  let detectedHeadSha: string | undefined;

  if (spec.fromWorkspace) {
    const worktree = spec.worktreeDir
      ? assertInsideAllowedRoots(spec.worktreeDir, allowedRoots, cwd)
      : cwd;
    if (!lstatSync(worktree).isDirectory()) throw Error('INVALID_WORKTREE');
    detectedHeadSha = runGit(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    const statusRaw = runGit(worktree, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames']);
    for (const record of statusRaw.split('\0')) {
      if (!record || record.length < 4) continue;
      const xy = record.slice(0, 2);
      const repoPath = record.slice(3);
      if (repoPath.endsWith('.DS_Store')) continue;
      if (!matchesFilter(repoPath, spec.includePaths)) continue;
      if (!validRepoPath(repoPath)) throw Error('INVALID_REPO_PATH:' + repoPath);
      const full = join(worktree, ...repoPath.split('/'));
      if (xy.includes('D') || !existsSync(full)) {
        if (xy !== '??') deleted.add(repoPath);
      } else {
        verifyNoSymlinkChain(worktree, relative(worktree, full));
        files.set(repoPath, readVerifiedFile(full));
      }
    }
  }

  if (spec.sourceDir) {
    const srcDir = assertInsideAllowedRoots(spec.sourceDir, allowedRoots, cwd);
    if (!lstatSync(srcDir).isDirectory()) throw Error('INVALID_SOURCE_DIR');
    const prefix = spec.targetPrefix?.replace(/^\/+|\/+$/g, '') ?? '';
    if (prefix && !validRepoPath(prefix)) throw Error('INVALID_TARGET_PREFIX');
    const walked = new Map<string, string>();
    walkDirectoryFiles(srcDir, prefix, walked);
    for (const [repoPath, content] of walked) {
      if (!matchesFilter(repoPath, spec.includePaths)) continue;
      deleted.delete(repoPath);
      files.set(repoPath, content);
    }
  }

  if (spec.filesFromDisk) {
    for (const [repoPath, localTarget] of Object.entries(spec.filesFromDisk)) {
      if (typeof localTarget !== 'string' || !localTarget.trim()) throw Error('INVALID_LOCAL_PATH:' + repoPath);
      if (!validRepoPath(repoPath)) throw Error('INVALID_REPO_PATH:' + repoPath);
      const full = assertInsideAllowedRoots(localTarget, allowedRoots, cwd);
      deleted.delete(repoPath);
      files.set(repoPath, readVerifiedFile(full));
    }
  }

  if (spec.files) {
    for (const [repoPath, content] of Object.entries(spec.files)) {
      if (!validRepoPath(repoPath)) throw Error('INVALID_REPO_PATH:' + repoPath);
      if (Buffer.byteLength(content) > MAX_FILE_BYTES || content.includes('\0') || !content.isWellFormed())
        throw Error('INVALID_INLINE_FILE:' + repoPath);
      deleted.delete(repoPath);
      files.set(repoPath, content);
    }
  }

  for (const repoPath of spec.deleteFiles ?? []) {
    if (!validRepoPath(repoPath)) throw Error('INVALID_REPO_PATH:' + repoPath);
    files.delete(repoPath);
    deleted.add(repoPath);
  }

  const totalCount = files.size + deleted.size;
  if (totalCount === 0) throw Error('NO_WORKSPACE_CHANGES');
  if (totalCount > MAX_TOTAL_FILES) throw Error('TOO_MANY_FILES');

  const opShape = options.operations?.find(o => o.operation === spec.operation);
  const isGitMr = opShape ? opShape.kind === 'git' : !spec.mrIid && (!!spec.base || !!detectedHeadSha);

  const fileObj = Object.fromEntries([...files.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const deleteArr = [...deleted].sort();

  if (isGitMr) {
    const baseSha = spec.base ?? detectedHeadSha;
    if (!baseSha || !/^[0-9a-f]{40,64}$/.test(baseSha)) throw Error('MISSING_BASE_SHA');
    return {
      base: baseSha,
      files: fileObj,
      ...(deleteArr.length > 0 && { deleteFiles: deleteArr }),
      ...(spec.branchName && { branchName: spec.branchName }),
      ...(spec.title?.trim() && { title: spec.title.trim() }),
      ...(spec.summary?.trim() && { summary: spec.summary.trim() }),
    };
  }

  return {
    ...(spec.extraFields ?? {}),
    files: fileObj,
    ...(deleteArr.length > 0 && { deleteFiles: deleteArr }),
    ...(spec.mrIid !== undefined && { mrIid: spec.mrIid }),
    ...(spec.expectedSourceSha && { expectedSourceSha: spec.expectedSourceSha }),
    ...(spec.commitMessage && { commitMessage: spec.commitMessage }),
    ...(spec.defaultBranch && { defaultBranch: spec.defaultBranch }),
  };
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
    environment: 'independent',
    output,
    description:
      '从当前私人 Lab 磁盘直接打包已测试通过的文件并提交变更预览（零文件背写）。' +
      '支持三种磁盘采集方式：1) fromWorkspace=true 自动读取当前 Git 工作区 HEAD 作为 base 并采集全部新增/修改/删除文件；' +
      '2) sourceDir 递归打包指定本地验证目录（自动忽略 .git）；3) filesFromDisk 传入 {"仓库目标路径":"Lab本地文件路径"} 精确打包。' +
      '仅生成候选卡片，不直接执行。',
    parameters: {
      operation: { type: 'string', required: true, description: '已授权的操作名，如 hub.propose、*.propose_mr、*.gitlab.init-empty-repo、*.gitlab.append-commit' },
      fromWorkspace: { type: 'boolean', description: '从当前 Git 工作区（或 worktreeDir）自动提取 HEAD base 与相对 HEAD 的新增/修改/删除文件' },
      worktreeDir: { type: 'string', description: '可选，Git 工作区本地目录，默认为当前工作目录' },
      includePaths: { type: 'array', items: { type: 'string' }, description: '可选，仅采集匹配这些前缀或精确路径的文件' },
      sourceDir: { type: 'string', description: '可选，递归采集该 Lab 本地目录下的全部普通文件（适合 init-empty-repo 或在 $TMPDIR 验证后的目录）' },
      targetPrefix: { type: 'string', description: '可选，给 sourceDir 采集出的相对路径统一加上仓库目录前缀' },
      filesFromDisk: { type: 'object', additionalProperties: true, description: '可选，{"仓库相对路径": "Lab本地文件路径"} 映射，直接从磁盘读取已验证文件字节' },
      deleteFiles: { type: 'array', items: { type: 'string' }, description: '可选，要在目标仓删除的文件相对路径列表' },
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
