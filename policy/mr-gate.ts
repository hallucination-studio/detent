import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync, cpSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { requireSop, readProtected, decodeYaml, verifySop } from '../constitution/verify-sop-dag.js';
import { compileSop, renderReplayCounts, renderSopMermaidDiff, runShadowReplay } from './compile-sop.js';
import { ProtectedGitLab, required } from './gitlab-client.js';
import { allowedProjectIds, loadPolicy, requireServiceBinding, servicesForProject, sha, sopTargetService } from './release.js';

const allowed = { skills: /^skills\/(?:[\w-]+\/)*[\w-]+\.md$/, sop: /^sop\/(?:[\w-]+\/)*[\w-]+\.sop\.yml$/ };
type Track = keyof typeof allowed;
export function verifyTrack(track: Track, paths: string[]) {
  if (!paths.length || !paths.every((p) => allowed[track].test(p)))
    throw Error('candidate changes exceed ' + track + ' path allowlist');
}
export function verifySkill(content: string) {
  const parts = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)$/.exec(content);
  if (!parts || Buffer.byteLength(content) > 32768) throw Error('invalid skill document');
  z.strictObject({
    name: z.string().regex(/^[a-z0-9-]+$/),
    description: z.string().trim().min(1).max(500),
  }).parse(decodeYaml(parts[1]!));
  const declarative = new Set(['yaml', 'yml', 'json', 'mermaid', 'text']);
  let fence: { delimiter: string; quoteDepth: number; indent: number } | undefined;
  for (const line of parts[2].split(/\r?\n/)) {
    const quotes = /^(?:[ \t]*>[ \t]?)*/.exec(line)![0];
    const quoteDepth = quotes.split('>').length - 1;
    const body = line.slice(quotes.length);
    if (fence) {
      if (quoteDepth < fence.quoteDepth || (body.trim() && body.search(/\S/) < fence.indent))
        throw Error('anti-script or secret check failed');
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(body);
      if (quoteDepth === fence.quoteDepth && close?.[1].startsWith(fence.delimiter)) fence = undefined;
      continue;
    }
    const marker = /^([ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$/.exec(body);
    if (!marker) continue;
    const [, prefix, delimiter, info] = marker;
    if (!declarative.has(info.trim().toLowerCase())) throw Error('anti-script or secret check failed');
    fence = { delimiter, quoteDepth, indent: prefix.trim() ? prefix.length : 0 };
  }
  if (fence) throw Error('anti-script or secret check failed');
  const forbidden = [
    /^\s*(?:第[一二三四五六七八九十\d]+步|步骤\s*\d+|step\s+\d+\b)/im,
    /(?:先调用|然后调用|再调用|\bcall\s+[a-z_]\w*\s*\()/i,
    /^\s*\d+[.)、]\s*(?:(?:run|call|invoke|execute|trigger|deploy)\b|调用|执行|运行|触发)/im,
    /\b(?:curl|wget|sudo|npm\s+exec|kubectl|ssh)\s+/i,
    /\b(?:glpat-|glrt-|gldt-|sk-)[\w-]+/i,
    /-----BEGIN [^-]*PRIVATE KEY-----/i,
    /\b(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b/,
  ];
  if (forbidden.some((pattern) => pattern.test(content))) throw Error('anti-script or secret check failed');
}

type Candidate = {
  sha: string;
  target_branch: string;
  source_branch?: string;
  author?: { id: number };
  source_project_id: number;
  state: string;
  description: string;
  diff_refs: { base_sha: string };
  web_url: string;
};

async function humanReview(gl: ProtectedGitLab, project: number, path: string, mr: Candidate) {
  const branch = await gl.api<{
    code_owner_approval_required?: boolean;
    allow_force_push?: boolean;
    merge_access_levels?: { access_level: number }[];
    push_access_levels?: { access_level: number; user_id?: number | null }[];
  }>(`/projects/${project}/protected_branches/${encodeURIComponent(mr.target_branch)}`);
  if (branch.code_owner_approval_required === true) {
    const approvals = await gl.api<{ rules: { rule_type: string; approvals_required: number }[] }>(
      path + '/approval_state',
    );
    const requiredOwner = approvals.rules?.some(
      (r) => r.rule_type === 'code_owner' && Number.isInteger(r.approvals_required) && r.approvals_required >= 1,
    );
    if (!requiredOwner) throw Error('CODEOWNERS approval required');
    return '等待 CODEOWNERS 审批';
  }

  const protectedMerge = z.object({
    code_owner_approval_required: z.literal(false).optional(),
    allow_force_push: z.literal(false),
    merge_access_levels: z.array(z.object({ access_level: z.int().min(40) })).nonempty(),
    push_access_levels: z.array(z.object({
      access_level: z.union([z.literal(0), z.int().min(40)]),
      user_id: z.int().positive().nullish(),
    })).nonempty().optional(),
  });
  const authorId = mr.author?.id;
  if (
    !protectedMerge.safeParse(branch).success ||
    !z.int().positive().safeParse(authorId).success ||
    typeof mr.source_branch !== 'string' || !mr.source_branch
  )
    throw Error('protected branch human merge required');

  const [member, author] = await Promise.all([
    gl.api<{ access_level: number }>(`/projects/${project}/members/all/${authorId}`),
    gl.api<{ bot?: boolean }>(`/users/${authorId}`),
  ]).catch((cause) => { throw Error('protected branch human merge required', { cause }); });
  if (
    !z.int().nonnegative().safeParse(member.access_level).success ||
    (member.access_level < 40 && branch.push_access_levels?.some((entry) => entry.user_id === authorId)) ||
    ((mr.source_branch.startsWith('detent/') || author.bot !== false) && member.access_level >= 40)
  )
    throw Error('protected branch human merge required');
  return '等待受保护分支 Maintainer 审批';
}

export async function runProtectedMrGate(root = process.cwd()) {
  if (
    required('CI_COMMIT_REF_PROTECTED') !== 'true' ||
    !['api', 'trigger', 'pipeline'].includes(required('CI_PIPELINE_SOURCE')) ||
    required('CI_COMMIT_REF_NAME') !== required('CI_DEFAULT_BRANCH')
  )
    throw Error('protected branch required');
  const track = z.enum(['skills', 'sop']).parse(required('DETENT_PURPOSE'));
  const iid = z.coerce.number().int().positive().parse(required('DETENT_MR_IID'));
  const head = sha.parse(required('DETENT_HEAD_SHA')),
    project = z.coerce.number().int().positive().parse(required('CI_PROJECT_ID'));
  const gl = new ProtectedGitLab(required('CI_API_V4_URL'), required('DETENT_REVIEW_TOKEN'));
  const path = `/projects/${project}/merge_requests/${iid}`;
  const mr = await gl.api<Candidate>(path);
  if (
    mr.sha !== head ||
    mr.target_branch !== required('CI_DEFAULT_BRANCH') ||
    mr.source_project_id !== project ||
    mr.state !== 'opened'
  )
    throw Error('MR head or target changed');
  const report = async (state: 'running' | 'success' | 'failed') =>
    gl.api(`/projects/${project}/statuses/${head}`, 'POST', {
      state,
      name: 'detent/protected-mr-gate',
      target_url: required('CI_JOB_URL'),
    });
  await report('running');
  try {
    await review(root, gl, project, iid, mr, track);
  } catch (error) {
    await report('failed').catch(() => {});
    throw error;
  }
  await report('success');
}

// Git hooks export repository paths that override discovery from the child process's cwd.
export function gitEnvironment() {
  const env = { ...process.env };
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_PREFIX',
  ]) delete env[key];
  return env;
}

async function review(
  root: string,
  gl: ProtectedGitLab,
  project: number,
  iid: number,
  mr: Candidate,
  track: Track,
) {
  const head = mr.sha;
  const path = `/projects/${project}/merge_requests/${iid}`;
  function git(...args: string[]) {
    return execFileSync('git', args, {
      cwd: root,
      env: gitEnvironment(),
      encoding: 'utf8',
      maxBuffer: 2_000_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  // Only Git objects are fetched. No candidate hooks, files, package scripts or includes execute.
  git('fetch', '--no-tags', 'origin', 'refs/merge-requests/' + iid + '/head');
  if (git('rev-parse', 'FETCH_HEAD').trim() !== head) throw Error('MR head changed');
  const base = sha.parse(mr.diff_refs.base_sha);
  const changed = git('diff', '--no-renames', '--name-only', '-z', base, head, '--')
    .split('\0')
    .filter(Boolean);
  verifyTrack(track, changed);
  const candidateRoot = mkdtempSync(join(tmpdir(), 'detent-mr-'));
  const bodies: string[] = [];
  try {
    for (const dir of ['constitution', 'policy', 'sop'])
      cpSync(join(root, dir), join(candidateRoot, dir), { recursive: true });
    const policy = loadPolicy(candidateRoot);
    const linked = /https?:\/\/[^\s<>]+\/-\/issues\/[0-9]+/.exec(mr.description)?.[0];
    if (!linked) throw Error('missing source issue');
    const source = new URL(linked);
    if (source.origin !== new URL(required('CI_SERVER_URL')).origin) throw Error('invalid source issue');
    const [group, number] = source.pathname.slice(1).split('/-/issues/');
    if (!group || !/^\d+$/.test(number ?? '')) throw Error('invalid source issue');
    const originProject = await gl.api<{ id: number; path_with_namespace?: string }>(
      '/projects/' + encodeURIComponent(group),
    );
    const origin = { projectId: originProject.id, pathWithNamespace: originProject.path_with_namespace ?? group };
    if (!allowedProjectIds().includes(origin.projectId) || !servicesForProject(policy, origin).length)
      throw Error('unapproved source project');
    const frozen = z
      .record(z.string(), z.array(z.object({ scenario: z.string(), criteria: z.array(z.string()) })))
      .parse(JSON.parse(readProtected(root, 'policy/fixtures/skill-contracts.json')));
    for (const file of changed) {
      if (!git('ls-tree', head, '--', file).startsWith('100644 blob '))
        throw Error('candidate must contain a regular file');
      const content = git('show', head + ':' + file);
      if (track === 'skills') {
        verifySkill(content);
        const before = existsSync(join(root, file)) ? readProtected(root, file) : '';
        for (const test of frozen[file] ?? []) {
          for (const criterion of test.criteria) {
            const pattern = new RegExp(criterion, 'iu');
            if (!pattern.test(content))
              throw Error(
                test.scenario + ': knowledge contract ' + (pattern.test(before) ? 'regressed' : 'missing'),
              );
          }
        }
        continue;
      }
      mkdirSync(dirname(join(candidateRoot, file)), { recursive: true });
      writeFileSync(join(candidateRoot, file), content);
    }
    for (const file of track === 'sop' ? changed : []) {
      const content = readProtected(candidateRoot, file);
      const before = existsSync(join(root, file)) ? requireSop(file, { root }) : null;
      const after = requireSop(file, { content, root: candidateRoot });
      const service = sopTargetService(file, after);
      const targets = new Set([service, ...(after.scope ?? [])].filter((s): s is string => !!s));
      for (const target of targets) requireServiceBinding(policy, origin, target);
      const replay = runShadowReplay(after, undefined, candidateRoot, { service });
      const yaml = compileSop(file, { content, root: candidateRoot, service, policy });
      const lint = await gl.api<{ valid: boolean }>('/projects/' + project + '/ci/lint', 'POST', {
        content: yaml,
        ref: mr.target_branch,
      });
      if (!lint.valid || !replay.passed) throw Error('CI Lint or Shadow Replay rejected ' + file);
      bodies.push(
        file +
          '\n\n' +
          renderSopMermaidDiff(before ?? { ...after, stages: [] }, after) +
          '\n\nL0 通过。历史回放通过 ' +
          renderReplayCounts(replay) +
          '。生效模式 ' +
          (after.mode ?? 'default') +
          ' · ' +
          (after.scope ?? [after.service ?? 'blueprint']).join(', ') +
          '。',
      );
    }
    if (track === 'skills') {
      // Frozen examples are loaded from this job's protected checkout.
      const corpus = z
        .array(z.object({ content: z.string(), accept: z.boolean() }))
        .parse(JSON.parse(readProtected(root, 'policy/fixtures/skills.json')));
      for (const test of corpus) {
        let accepted = true;
        try {
          verifySkill(test.content);
        } catch {
          accepted = false;
        }
        if (accepted !== test.accept) throw Error('skill regression');
      }
    } else {
      for (const entry of readdirSync(join(candidateRoot, 'sop'), { recursive: true, encoding: 'utf8' })) {
        if (!entry.endsWith('.sop.yml')) continue;
        const path = 'sop/' + entry;
        const result = verifySop(path, { root: candidateRoot });
        if (!result.ok) throw Error('affected SOP failed: ' + path);
        const service = sopTargetService(path, result.sop);
        if (!runShadowReplay(result.sop, undefined, candidateRoot, { service }).passed)
          throw Error('affected SOP failed: ' + path);
        compileSop(path, { root: candidateRoot, service, policy });
      }
      const reviewer = await humanReview(gl, project, path, mr);
      const endpoint = '/projects/' + originProject.id + '/issues/' + number + '/notes';
      const marker = '<!-- detent-sop-review:' + project + ':' + iid + ':' + head + ' -->';
      const me = await gl.api<{ id: number }>('/user');
      const notes = await gl.list<{ id: number; body: string; author: { id: number } }>(endpoint);
      const existing = notes.find((n) => n.author.id === me.id && n.body.endsWith(marker));
      const body =
        '### SOP 变更审查\n\n' +
        bodies.join('\n\n') +
        '\n\n[候选 MR](' +
        mr.web_url +
        ') · ' + reviewer + '\n\n' +
        marker;
      await gl.api(existing ? endpoint + '/' + existing.id : endpoint, existing ? 'PUT' : 'POST', { body });
    }
    if ((await gl.api<{ sha: string }>(path)).sha !== head) throw Error('MR head changed');
  } finally {
    rmSync(candidateRoot, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await runProtectedMrGate();
