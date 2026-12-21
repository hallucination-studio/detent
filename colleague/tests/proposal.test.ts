import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_FILE_BYTES, MAX_TOTAL_FILES, collectWorkspaceProposal, collectWorkspaceProposalAsync } from '../engineering/proposal.ts';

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
    writeFileSync(join(repo, 'adapters', 'gitlab', 'project.mjs'), 'export const meta = { id: \'gitlab.project\' }\n');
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
        'adapters/gitlab/project.mjs': 'export const meta = { id: \'gitlab.project\' }\n',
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

  it('supports raised limits (2 MiB / 512 files), preserves 100755 executable mode, supports opt-in binary/artifact offload, and blocks hard secrets', async () => {
    expect(MAX_FILE_BYTES).toBe(2 * 1024 * 1024);
    expect(MAX_TOTAL_FILES).toBe(512);
    const allowed = makeDir('detent-proposal-rich-');
    const scriptPath = join(allowed, 'deploy.sh');
    writeFileSync(scriptPath, '#!/bin/sh\necho hi\n');
    chmodSync(scriptPath, 0o755);
    const largePath = join(allowed, 'big.txt');
    writeFileSync(largePath, 'x'.repeat(512 * 1024));
    const binPath = join(allowed, 'asset.bin');
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0xff]);
    writeFileSync(binPath, binBytes);
    const keyPath = join(allowed, 'leak.pem');
    writeFileSync(keyPath, '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n');

    const base64Candidate = collectWorkspaceProposal(
      {
        operation: 'sample.rich',
        allowBinary: true,
        filesFromDisk: { 'bin/deploy.sh': scriptPath, 'data/big.txt': largePath, 'assets/asset.bin': binPath },
      },
      { cwd: allowed, allowedRoots: [allowed], operations: [{ operation: 'sample.rich', kind: 'adapter' }] },
    );
    expect(base64Candidate.fileModes).toEqual({ 'bin/deploy.sh': '100755' });
    expect((base64Candidate.files as Record<string, string>)['data/big.txt']).toHaveLength(512 * 1024);
    expect((base64Candidate.binaryFiles as Record<string, { encoding: string; content: string }>)['assets/asset.bin']).toMatchObject({
      encoding: 'base64',
      content: binBytes.toString('base64'),
    });

    const offloaded = await collectWorkspaceProposalAsync(
      {
        operation: 'sample.rich',
        allowBinary: true,
        filesFromDisk: { 'assets/asset.bin': binPath },
      },
      {
        cwd: allowed,
        allowedRoots: [allowed],
        operations: [{ operation: 'sample.rich', kind: 'adapter' }],
        artifactOffloader: { put: bytes => ({ id: 'art-1', sha256: `len-${bytes.length}` }) },
      },
    );
    expect((offloaded.binaryFiles as Record<string, { encoding: string; artifactId: string }>)['assets/asset.bin']).toMatchObject({
      encoding: 'artifact',
      artifactId: 'art-1',
    });

    expect(() => collectWorkspaceProposal(
      { operation: 'sample.rich', filesFromDisk: { 'leak.pem': keyPath } },
      { cwd: allowed, allowedRoots: [allowed], operations: [{ operation: 'sample.rich', kind: 'adapter' }] },
    )).toThrow(/SECRET_MATERIAL_FORBIDDEN/);
  });
});
