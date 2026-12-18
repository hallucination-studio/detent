import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectWorkspaceProposal } from '../engineering/proposal.ts';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@detent.local', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

describe('collectWorkspaceProposal', () => {
  it('collects Git working-tree additions, modifications, dotfiles, and deletions without inline file recitation', () => {
    const repo = makeDir('detent-proposal-git-');
    git(repo, ['init', '-q', '--initial-branch=main']);
    writeFileSync(join(repo, 'README.md'), '# empty hub\n');
    writeFileSync(join(repo, 'obsolete.txt'), 'remove me\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'init']);
    const headSha = git(repo, ['rev-parse', 'HEAD']).trim();

    // Simulate colleague editing and copying 30+ files on disk inside Lab workspace
    writeFileSync(join(repo, 'README.md'), '# onboarded hub\n');
    unlinkSync(join(repo, 'obsolete.txt'));
    mkdirSync(join(repo, 'projects'), { recursive: true });
    mkdirSync(join(repo, 'adapters', 'gitlab'), { recursive: true });
    writeFileSync(join(repo, 'projects', 'sample.yaml'), 'id: sample\n');
    writeFileSync(join(repo, 'adapters', 'gitlab', 'project.yaml'), 'id: gitlab.project\n');
    writeFileSync(join(repo, '.gitlab-ci.yml'), 'stages:\n  - test\n');

    const candidate = collectWorkspaceProposal(
      { operation: 'hub.propose', fromWorkspace: true },
      {
        cwd: repo,
        allowedRoots: [repo],
        operations: [{ operation: 'hub.propose', kind: 'git' }],
      },
    );

    expect(candidate).toEqual({
      base: headSha,
      files: {
        '.gitlab-ci.yml': 'stages:\n  - test\n',
        'README.md': '# onboarded hub\n',
        'adapters/gitlab/project.yaml': 'id: gitlab.project\n',
        'projects/sample.yaml': 'id: sample\n',
      },
      deleteFiles: ['obsolete.txt'],
    });
  });

  it('supports sourceDir and filesFromDisk for adapter commit operations without injecting disallowed base field', () => {
    const labTmp = makeDir('detent-proposal-tmp-');
    const stageDir = join(labTmp, 'infra-init');
    mkdirSync(join(stageDir, 'playbooks'), { recursive: true });
    mkdirSync(join(stageDir, '.git'), { recursive: true });
    writeFileSync(join(stageDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(stageDir, 'playbooks', 'site.yml'), '---\n- hosts: all\n');
    writeFileSync(join(stageDir, 'README.md'), '# infra\n');

    const initCandidate = collectWorkspaceProposal(
      {
        operation: 'sample.repo.init',
        sourceDir: stageDir,
        commitMessage: 'chore: bootstrap empty repo',
      },
      {
        cwd: labTmp,
        allowedRoots: [labTmp],
        operations: [{ operation: 'sample.repo.init', kind: 'adapter' }],
      },
    );

    expect(initCandidate).toEqual({
      files: {
        'README.md': '# infra\n',
        'playbooks/site.yml': '---\n- hosts: all\n',
      },
      commitMessage: 'chore: bootstrap empty repo',
    });

    const sha = 'a'.repeat(40);
    const appendCandidate = collectWorkspaceProposal(
      {
        operation: 'sample.self_repair.append',
        filesFromDisk: { 'playbooks/site.yml': join(stageDir, 'playbooks', 'site.yml') },
        mrIid: 3,
        expectedSourceSha: sha,
      },
      {
        cwd: labTmp,
        allowedRoots: [labTmp],
        operations: [{ operation: 'sample.self_repair.append', kind: 'adapter' }],
      },
    );

    expect(appendCandidate).toEqual({
      files: { 'playbooks/site.yml': '---\n- hosts: all\n' },
      mrIid: 3,
      expectedSourceSha: sha,
    });
  });

  it('blocks symlinks, outside-Lab paths, and NUL-containing binary files', () => {
    const allowed = makeDir('detent-proposal-allowed-');
    const outside = makeDir('detent-proposal-outside-');
    const secretFile = join(outside, 'secret.txt');
    writeFileSync(secretFile, 'top-secret\n');
    symlinkSync(secretFile, join(allowed, 'leak.txt'));
    writeFileSync(join(allowed, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]));

    expect(() =>
      collectWorkspaceProposal(
        { operation: 'sample.init', filesFromDisk: { 'leak.txt': join(allowed, 'leak.txt') } },
        { cwd: allowed, allowedRoots: [allowed], operations: [{ operation: 'sample.init', kind: 'adapter' }] },
      ),
    ).toThrow(/SYMLINK_FORBIDDEN/);

    expect(() =>
      collectWorkspaceProposal(
        { operation: 'sample.init', filesFromDisk: { 'secret.txt': secretFile } },
        { cwd: allowed, allowedRoots: [allowed], operations: [{ operation: 'sample.init', kind: 'adapter' }] },
      ),
    ).toThrow(/OUTSIDE_LAB_ROOT/);

    expect(() =>
      collectWorkspaceProposal(
        { operation: 'sample.init', filesFromDisk: { 'bin.dat': join(allowed, 'bin.dat') } },
        { cwd: allowed, allowedRoots: [allowed], operations: [{ operation: 'sample.init', kind: 'adapter' }] },
      ),
    ).toThrow(/BINARY_OR_INVALID_UTF8/);
  });
});
