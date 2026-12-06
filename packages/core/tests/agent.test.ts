import { hubGovernancePaths } from '../src/index.js';
import { shellApprovalReason } from '../src/agent/shell-permissions.js';
import { it, expect, vi } from 'vitest';
import { mkdtemp, realpath, appendFile, readFile, rm, symlink, link, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { InMemoryDetentRepository } from './memory-repository.js';
import { PermissionGate, ColdHold } from '../src/agent/permission-gate.js';
import { bareProjects } from './bare-projects.js';
import { EphemeralSandbox } from '../src/workspace/ephemeral-sandbox.js';
import { createWorkspaceTools } from '../src/workspace/mcp-tools.js';
import { TranscriptHydrator, transcriptPath } from '../src/agent/transcript-hydrator.js';

async function setup() {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'test');
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'detent-agent-')));
  const gitlab = { createIssueNote: vi.fn(async () => ({ id: 20 })), syncIssueStatusLabel: vi.fn() };
  const ctx = {
    config: loadConfig({}),
    repo,
    session,
    workspaceRoot: root,
    gitlab,
    controller: new AbortController(),
    checkpoint: vi.fn(),
  };
  return { root, repo, session, ctx, gate: new PermissionGate(ctx) };
}
it('hydrates exact lines and appends only new sequences, including repeated checkpoints', async () => {
  const { repo, root, session } = await setup();
  try {
    session.lockedByPod = 'writer';
    await repo.acquireSessionLease(session.id, 'writer', 60);
    session.agentSessionId = 'session-1';
    session.lastMessageSeq = 3;
    const raw = (n: number) => JSON.stringify({ uuid: 'u' + n, type: 'assistant', n });
    await repo.appendIncrementalMessages(
      session.id,
      [1, 2, 3].map((n) => ({ seq: n, messageType: 'assistant', messageUuid: 'u' + n, rawJsonLine: raw(n) })), session.lockedByPod,
    );
    const spy = vi.spyOn(repo, 'appendIncrementalMessages');
    const hydrator = new TranscriptHydrator(repo);
    await hydrator.hydrateTranscriptToTmp(session, root, root);
    const file = transcriptPath(root, root, session.agentSessionId);
    expect(await readFile(file, 'utf8')).toBe([1, 2, 3].map(raw).join('\n') + '\n');
    await appendFile(file, [4, 5].map(raw).join('\n') + '\n');
    for (let i = 0; i < 2; i++)
      await hydrator.flushIncrementalTranscriptToMySql(session, root, root, session.agentSessionId);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1].map((m) => m.seq)).toEqual([4, 5]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it('scrubs credentials from nested transcript values before checkpoint and resume', async () => {
  const { repo, root, session } = await setup();
  try {
    session.lockedByPod = 'writer';
    await repo.acquireSessionLease(session.id, 'writer', 60);
    session.agentSessionId = 'session-2';
    const hydrator = new TranscriptHydrator(repo, ['value"with-quotes', 'extension-token', '12345']);
    const file = transcriptPath(root, root, session.agentSessionId);
    await mkdir(path.dirname(file), { recursive: true });
    const line = { uuid: 'u1', message: { 'value"with-quotes': 12345, content: [{ text: 'value"with-quotes extension-token https://oauth2:private@host/repo' }] } };
    await writeFile(file, JSON.stringify(line) + '\n');
    await hydrator.flushIncrementalTranscriptToMySql(session, root, root, session.agentSessionId);
    const [record] = await repo.getSessionMessages(session.id);
    expect(JSON.parse(record.rawJsonLine)).toEqual({ uuid: 'u1', message: { '***': '***', content: [{ text: '*** *** https://oauth2:***@host/repo' }] } });
    const escaped = '{"type":"assistant","message":"extension-\\u0074oken"}';
    await repo.appendIncrementalMessages(session.id, [{ seq: 2, messageUuid: null, messageType: 'assistant', rawJsonLine: escaped }], session.lockedByPod);
    await hydrator.hydrateTranscriptToTmp(session, root, root);
    expect(await readFile(file, 'utf8')).toBe(record.rawJsonLine + '\n{"type":"assistant","message":"***"}\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});
it('allows coding Bash and applies role, mode and credential checks before applying a native grant', async () => {
  const { root, session, ctx } = await setup();
  try {
    const input = { command: 'npm test' };
    session.permissionMode = 'default';
    expect(await new PermissionGate(ctx).canUseTool('Bash', input)).toMatchObject({ behavior: 'allow' });
    for (const invalid of [{ command: 'pwd', dangerouslyDisableSandbox: true }, { command: 7 }])
      expect(await new PermissionGate(ctx).preflight('Bash', invalid)).toMatchObject({ behavior: 'deny' });
    const nativeGrant = { name: 'Bash', input };
    for (const profile of [{ readonly: true }, { disableBash: true }, { enabledNativeTools: ['Read'] }])
      expect(await new PermissionGate({ ...ctx, nativeGrant, profile }).canUseTool('Bash', input)).toMatchObject({ behavior: 'deny' });
    expect(await new PermissionGate(ctx).canUseTool('Bash', { command: 'echo ' + ctx.config.gitlabToken })).toMatchObject({ behavior: 'deny' });
    session.permissionMode = 'plan';
    expect(await new PermissionGate({ ...ctx, nativeGrant }).canUseTool('Bash', input)).toMatchObject({ behavior: 'deny' });
    expect(ctx.checkpoint).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('checks the existing path prefix and protects workspace metadata on writes', async () => {
  const { ctx, repo, root, session } = await setup();
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'detent-scratch-')));
  const gate = new PermissionGate({ ...ctx, scratchDirectory: scratch });
  try {
    const tree = path.join(root, 'projects/app');
    await mkdir(path.join(tree, '.git'), { recursive: true });
    await mkdir(path.join(tree, 'src'));
    await writeFile(path.join(tree, 'src/file'), 'data');
    await symlink('src', path.join(tree, 'inside'));
    await symlink('.git', path.join(tree, 'metadata'));
    await symlink(root, path.join(tree, 'outside'));
    await symlink('absent', path.join(tree, 'dangling'));
    await writeFile(path.join(root, 'policy'), 'original');
    await link(path.join(root, 'policy'), path.join(tree, 'hardlink'));
    const file = 'projects/app/src/file';
    session.permissionMode = 'default';
    expect(await gate.preflight('Write', { file_path: file })).toMatchObject({ behavior: 'deny' });
    const row = await repo.upsertWorktree({ sessionId: session.id, directoryName: 'app', targetProjectId: 2,
      targetProjectPath: 'team/app', repoHttpUrl: 'https://example.test/app', branchName: 'main', baseBranch: 'main',
      status: 'ACTIVE', lastCommitSha: null, uncommittedDiff: null });
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      for (const file_path of [file, 'projects/app/inside/new/file', path.join(scratch, 'result')])
        expect(await gate.preflight(tool, { file_path }), file_path).toMatchObject({ behavior: 'allow' });
      for (const file_path of ['config', ...hubGovernancePaths, 'projects/other/new', '../secret', '~/.agent/settings.json',
        ...['hardlink', 'outside/new', 'dangling/file', 'metadata/config', '.agent/settings.json', 'src/.mcp.json', '.claude/x'].map(f => 'projects/app/' + f)])
        expect(await gate.preflight(tool, { file_path }), file_path).toMatchObject({ behavior: 'deny' });
    }
    expect(await gate.preflight('Read', { file_path: 'AGENTS.md' })).toMatchObject({ behavior: 'allow' });
    expect(await gate.preflight('Read', { file_path: 'projects/app/hardlink' })).toMatchObject({ behavior: 'allow' });
    for (const file_path of ['../secret', '~/.agent/settings.json', 'projects/app/dangling/file'])
      expect(await gate.preflight('Read', { file_path })).toMatchObject({ behavior: 'deny' });
    session.permissionMode = 'plan';
    expect(await gate.preflight('Write', { file_path: file })).toMatchObject({ behavior: 'deny' });
    session.permissionMode = 'default';
    await repo.archiveWorktree(row.id);
    expect(await gate.preflight('Write', { file_path: file })).toMatchObject({ behavior: 'deny' });
  } finally {
    await rm(scratch, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
it.each(['auto', 'turbo'] as const)('charges workspace writes in %s after the hard gates without a Jev decision or automatic card', async mode => {
  const { session, ctx, root } = await setup();
  try {
    const host = new EphemeralSandbox(ctx.config, ctx.repo, await bareProjects(root));
    const sandbox = { workspaceRoot: root, agentHome: root, rootDir: root };
    await mkdir(path.join(root, 'projects'));
    const { directoryName } = await host.checkout(sandbox, session.id, 2, 'topic', 'main', false);
    const extensionTools = createWorkspaceTools(host, sandbox, session.id);
    const gate = new PermissionGate({ ...ctx, extensionTools });
    const writes = [
      ['detent_commit_and_push', { directory_name: directoryName, commit_message: 'Update app' }],
      ['detent_create_mr', { project: 2, source_branch: 'topic', target_branch: 'main', title: 'Review app', description: 'Feature change' }],
      ['detent_git_integrate', { directory_name: directoryName, mode: 'merge', refs: ['topic'] }],
      ['detent_close_worktree', { directory_name: directoryName }],
    ] as const;
    session.approvalMode = mode;
    session.permissionMode = 'plan';
    for (const [name, args] of writes) expect(await gate.preflight('mcp__detent__' + name, args)).toMatchObject({ behavior: 'deny' });

    for (const name of ['detent_list_projects', 'detent_checkout_worktree', 'detent_get_pipeline_status', 'detent_get_pipeline_job_log'])
      expect(await gate.preflight('mcp__detent__' + name, {})).toMatchObject({ behavior: 'allow' });
    session.permissionMode = 'default';
    ctx.config.autoWriteLimit = writes.length;
    const decide = vi.fn();
    const authorized = new PermissionGate({ ...ctx, extensionTools, speakerAuthorized: true, decisionClient: { provider: 'custom', threshold: 0.9, decide } });
    for (const [name, args] of writes) {
      const tool = 'mcp__detent__' + name;
      expect(await gate.preflight(tool, args)).toBe('manual');
      expect(await authorized.canUseTool(tool, args)).toEqual({ behavior: 'allow', updatedInput: args });
    }
    expect(await authorized.preflight('mcp__detent__detent_commit_and_push', writes[0][1])).toBe('manual');
    expect(decide).not.toHaveBeenCalled();
    expect(await ctx.repo.getLatestApproval(session.id)).toBeNull();
    expect(await gate.preflight('detent_unknown', {})).toMatchObject({ behavior: 'deny' });
    expect(ctx.gitlab.createIssueNote).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it('consumes a Bash approval only once for the exact command and execution options', async () => {
  const { ctx, root } = await setup();
  try {
    ctx.session.approvalMode = 'ask';
    const input = { command: 'npm run build', description: 'build' };
    const fresh = () => new PermissionGate({ ...ctx, controller: new AbortController(), nativeGrant: { name: 'Bash', input } });
    for (const change of [{ command: 'npm test' }, { run_in_background: true }])
      await expect(fresh().canUseTool('Bash', { ...input, ...change })).rejects.toBeInstanceOf(ColdHold);
    const resumed = fresh();
    expect(await resumed.canUseTool('Bash', { ...input, description: 'compile' })).toMatchObject({ behavior: 'allow' });
    await expect(resumed.canUseTool('Bash', input)).rejects.toBeInstanceOf(ColdHold);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('suspends immediately and retains the pending question for another pod', async () => {
  const { repo, session, ctx, gate, root } = await setup();
  try {
    await expect(
      gate.canUseTool('AskUserQuestion', { questions: [{ question: 'Which branch?' }] }),
    ).rejects.toBeInstanceOf(ColdHold);
    expect(ctx.controller.signal.aborted).toBe(true);
    const pending = (await repo.getLatestPendingApproval(session.id))!;
    expect(pending).toMatchObject({ approvalType: 'ASK_USER' });
    expect(pending.toolInput.questions).toEqual([{ question: 'Which branch?' }]);
    const resume = () => new PermissionGate({ ...ctx, controller: new AbortController(),
      nativeGrant: { name: pending.toolName, input: pending.toolInput, answer: 'main' } });
    const changed = { questions: [{ question: 'Which tag?' }] };
    await expect(resume().canUseTool(pending.toolName, changed)).rejects.toBeInstanceOf(ColdHold);
    const resumed = resume();
    expect(await resumed.canUseTool(pending.toolName, pending.toolInput)).toEqual({
      behavior: 'allow', updatedInput: { ...pending.toolInput, answers: { 'Which branch?': 'main' } },
    });
    await expect(resumed.canUseTool(pending.toolName, pending.toolInput)).rejects.toBeInstanceOf(ColdHold);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['ls 2>&1 | wc -l', false],
  ['echo ok 1> result', false],
  ['echo ok 2>$(pwd)', true],
  ['env "PATH=.:/usr/bin" git status', true],
  ['export PATH=.:/usr/bin; ls', true],
  ['git -C projects/example rm example.txt', true],
  ['git log --grep=rm', false],
  ['docker volume prune', true],
  ['for item in *.md; do wc -l "$item"; done', false],
  ['for values in *.yaml; do helm template demo . -f "$values"; done', false],
  ['for chart in projects/*; do helm lint "$chart"; done', false],
  ['for chart in projects/*; do helm upgrade demo "$chart"; done', true],
  ['for item in one two; do rm "$item"; done', true],
  ['for PATH in .; do ls; done', true],
  ['echo "--post-renderer" "--exec-path"', false],
  ['echo "delete drop rm"', false],
  ["printf '%s' '$(pwd) ; rm *'", false],
  ['echo hello\\ world && echo restart', false],
  ['kubectl get deploy -n ns -o custom-columns=NAME:.metadata.name,IMAGE:.spec.containers[0].image', false],
  ["kubectl -n ns get deployments -o jsonpath='{.items[0].metadata.name}'", false],
  ['kubectl get deployment delete', false],
  ['kubectl -n prod exec api -- true', true],
  ['kubectl apply -f app.yaml', true],
  ['helm upgrade app .', true],
  ['env command nohup timeout 5 /bin/rm file', true],
  ['echo "$(pwd)"', true],
  ['echo `pwd`', true],
  ['cat <(pwd)', true],
  ['echo test >(/bin/cat)', true],
  ['sh -c true', true],
  ['python3 -c "print(1)"', true],
  ['find . -exec ls {} +', true],
  ['echo ok\n/bin/rm file', true],
  ['echo "unfinished', true],
  ['REPO=projects/service; helm lint "$REPO"', false],
  ['PATH=/usr/local/bin:$PATH git status', false],
  ['PATH=$PWD/tools:$PATH git status', true],
  ['PATH=.:/usr/bin git status', true],
  ['helm template chart ./app --post-renderer "$RENDERER"', true],
  ['cd "$PWD" && git diff --check; echo "$?"', false],
  ['kubectl rollout status deployment/api', false],
  ['kubectl get deployments -o custom-columns=IMAGE:.spec.template.spec.containers[0].image', false],
  ['kubectl -n staging get pods -o custom-columns=READY:.status.containerStatuses[0].ready', false],
  ['kubectl --namespace=staging get pods -o custom-columns=IMAGE:.spec.containers[0].image', false],
  ['kubectl -n staging patch deployment/api -p payload', true],
  ['kubectl get deployments -o custom-columns=IMAGE:.spec.template.spec.containers[0].image; sh ./post', true],
  ['kubectl rollout restart deployment/api', true],
  ['sh ./validate.sh', true],
  ['"$COMMAND" --version', true],
  ['git "$ACTION" "$REPO"', true],
  ['rm -r "$DIR"', true],
] as const)('classifies shell approval for %s', (command, manual) => {
  expect(Boolean(shellApprovalReason(command))).toBe(manual);
});

it('treats quoted dollar signs as data and restricts actual remote expansions and writes', () => {
  expect(shellApprovalReason("echo '$HOME'", true)).toBeUndefined();
  expect(shellApprovalReason('echo "$HOME"', true)).toBeTruthy();
  expect(shellApprovalReason('ls 2>/dev/null', true)).toBeUndefined();
  expect(shellApprovalReason('ls > result', true)).toBeTruthy();
});
