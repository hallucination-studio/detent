import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  exportPinnedGitPack,
  type WorkspaceTransferBegin,
  type WorkspaceTransferEnd,
} from '../src/execution/workspace-transfer.js';
import { importPinnedGitPack } from '../src/helper/bulk.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  }).trim();
}

describe('bounded Git Pack workspace transfer', () => {
  it('transfers only the pinned commit/tree/blobs, excludes parent history and hooks, and restores detached HEAD', async () => {
    const work = tempDir('detent-gp-work-');
    const bare = tempDir('detent-gp-bare-');
    const dest = tempDir('detent-gp-dest-');

    git(work, ['init', '-b', 'main']);
    writeFileSync(join(work, 'secret.txt'), 'TOP_SECRET_OLD_COMMIT');
    git(work, ['add', '.']);
    git(work, ['commit', '-m', 'secret parent']);
    const parentSha = git(work, ['rev-parse', 'HEAD']);

    rmSync(join(work, 'secret.txt'));
    mkdirSync(join(work, 'src'), { recursive: true });
    writeFileSync(join(work, 'src/app.ts'), 'export const ok = true;\n');
    writeFileSync(join(work, 'data.bin'), Buffer.from([0, 1, 2, 255, 254, 42]));
    git(work, ['add', '-A']);
    git(work, ['commit', '-m', 'pinned release']);
    const pinnedSha = git(work, ['rev-parse', 'HEAD']);

    git(bare, ['init', '--bare', '-b', 'main']);
    git(work, ['push', bare, 'main']);

    let begin!: WorkspaceTransferBegin;
    let end!: WorkspaceTransferEnd;
    const stream = new PassThrough();
    const endPromise = new Promise<WorkspaceTransferEnd>(resolve => {
      const run = exportPinnedGitPack({
        mirrorDir: bare,
        leaseId: 'lease-1',
        repositoryId: 'repo-1',
        baseSha: pinnedSha,
        onBegin: frame => { begin = frame; },
        onChunk: chunk => { stream.write(chunk); },
        onEnd: frame => {
          end = frame;
          stream.end();
          resolve(frame);
        },
      });
      void run.catch(err => stream.destroy(err));
    });

    // Wait for begin frame to be populated before starting importer.
    await new Promise<void>(r => {
      const check = () => (begin ? r() : setTimeout(check, 5));
      check();
    });

    const restored = await importPinnedGitPack({ targetDir: dest, begin, stream, endPromise });
    expect(restored.head).toBe(pinnedSha);
    expect(restored.digest).toBe(end.digest);
    expect(git(dest, ['rev-parse', '--verify', 'HEAD^{commit}'])).toBe(pinnedSha);
    expect(readFileSync(join(dest, 'src/app.ts'), 'utf8')).toBe('export const ok = true;\n');
    expect(readFileSync(join(dest, 'data.bin'))).toEqual(Buffer.from([0, 1, 2, 255, 254, 42]));
    expect(existsSync(join(dest, 'secret.txt'))).toBe(false);
    // Unauthorized parent commit object must NOT exist in the imported repo.
    expect(() => git(dest, ['cat-file', '-t', parentSha])).toThrow();
    expect(git(dest, ['config', 'core.hooksPath'])).toBe('/dev/null');
  });

  it('rejects tampered END digests and file/size budget overflows', async () => {
    const work = tempDir('detent-gp-bad-work-');
    const dest = tempDir('detent-gp-bad-dest-');
    git(work, ['init', '-b', 'main']);
    writeFileSync(join(work, 'a.txt'), 'alpha');
    writeFileSync(join(work, 'b.txt'), 'beta');
    git(work, ['add', '.']);
    git(work, ['commit', '-m', 'two files']);
    const sha = git(work, ['rev-parse', 'HEAD']);

    await expect(
      exportPinnedGitPack({
        mirrorDir: work,
        leaseId: 'l',
        repositoryId: 'r',
        baseSha: sha,
        budgets: { maxFiles: 1 },
        onBegin: () => undefined,
        onChunk: () => undefined,
        onEnd: () => undefined,
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'TRANSFER_FILE_LIMIT' }));

    let begin!: WorkspaceTransferBegin;
    const chunks: Buffer[] = [];
    const res = await exportPinnedGitPack({
      mirrorDir: work,
      leaseId: 'l',
      repositoryId: 'r',
      baseSha: sha,
      onBegin: f => { begin = f; },
      onChunk: c => { chunks.push(c); },
      onEnd: () => undefined,
    });
    const stream = new PassThrough();
    stream.end(Buffer.concat(chunks));
    await expect(
      importPinnedGitPack({
        targetDir: dest,
        begin,
        stream,
        endPromise: Promise.resolve({ ...res.end, digest: '0'.repeat(64) }),
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'TRANSFER_DIGEST_MISMATCH' }));
  });
});
