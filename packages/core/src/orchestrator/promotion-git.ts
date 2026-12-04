import { EphemeralSandbox, git, type TurnSandbox } from '../workspace/ephemeral-sandbox.js';
import { logError } from '../gitlab/redact.js';
import type { Original, Promotion } from './promotion-model.js';

export class PromotionGit {
  constructor(readonly host: EphemeralSandbox, readonly sandbox: TurnSandbox, readonly dir: string,
    readonly url: string, private signal: AbortSignal) {}

  async local(...args: string[]) {
    return (await this.host.remote(this.sandbox, this.dir, this.url, args, this.signal)).trimEnd();
  }
  async clone() {
    await this.host.remote(this.sandbox, this.sandbox.workspaceRoot, this.url,
      ['clone', '--filter=blob:none', '--no-checkout', '--no-tags', '--', this.url, this.dir], this.signal);
  }
  async head(branch: string) {
    await this.local('check-ref-format', 'refs/heads/' + branch);
    return this.local('rev-parse', '--verify', 'refs/remotes/origin/' + branch);
  }
  async remoteHead(branch: string) {
    return (await this.local('ls-remote', '--heads', 'origin', 'refs/heads/' + branch)).split(/\s/)[0];
  }
  async refresh(branch: string) {
    await this.local('fetch', '--no-tags', 'origin', 'refs/heads/' + branch + ':refs/remotes/origin/' + branch);
    return this.head(branch);
  }
  async push(branch: string, expected: string) {
    if (await this.remoteHead(branch) !== expected) throw Error('远端分支已更新，请重新核对基线');
    await this.local('push', 'origin', 'HEAD:refs/heads/' + branch);
  }
  async originals(base: string, tip: string, covered: Set<string>, anchor?: string, includeDiff = true) {
    const log = await this.local('log', '--reverse', '--topo-order', '--root', '--diff-merges=first-parent',
      '--name-only', '-z', '--no-renames', '--format=%x00%H%x00%an%x00%ae%x00%B%x00%P', base + '..' + tip, ...(anchor ? ['^' + anchor] : []));
    const fields = log.split('\0');
    const bySha = new Map<string, Original>();
    const merges = new Map<string, string[]>();
    for (let i = 1; i < fields.length - 1;) {
      const [sha, name, email, body, parents] = fields.slice(i, i + 5);
      i += 5;
      const paths: string[] = [];
      while (fields[i]) paths.push(fields[i++]);
      if (paths.length) paths[0] = paths[0].replace(/^\n/, '');
      i++;
      if (covered.has(sha)) continue;
      if (parents.includes(' ')) merges.set(sha, parents.split(' '));
      bySha.set(sha, { sha, name, email, message: body.trim(), paths, diff: '' });
    }
    // Clean two-parent merges contribute only topology. A manual resolution or octopus merge must
    // retain its first-parent delta and all newly introduced authors as one inseparable unit.
    for (const [sha, parents] of merges) {
      if (parents.length === 2 && !await this.local('show', '--format=', '--remerge-diff', '--name-only', '-z', sha)) {
        bySha.delete(sha);
        continue;
      }
      const introduced = await this.local('rev-list', parents[0] + '..' + sha, '^' + base, ...(anchor ? ['^' + anchor] : []));
      for (const id of introduced.split('\n')) {
        const c = bySha.get(id);
        if (c && id !== sha) c.integratedBy = sha;
      }
    }
    const intake = [...bySha.values()];
    if (!includeDiff) return intake;
    for (let i = 0; i < intake.length; i += 6) {
      await Promise.all(intake.slice(i, i + 6).map(async c => {
        c.diff = (await this.local('show', '--format=', '--diff-merges=first-parent', '--stat', '--patch', '--no-ext-diff', '--unified=1', c.sha)).slice(0, 2500);
      }));
    }
    return intake;
  }
  async pick(start: string, shas: string[]) {
    await this.local('checkout', '--detach', start);
    await this.local('cherry-pick', '-x', '--allow-empty', '-m', '1', ...shas);
    return this.local('rev-parse', 'HEAD');
  }
  async includes(tip: string, ancestor: string) {
    try { await this.local('merge-base', '--is-ancestor', ancestor, tip); return true; }
    catch (error) {
      if ((error as { exitCode?: number }).exitCode === 1) return false;
      throw error;
    }
  }
  async hasAncestor(tip: string, sha: string) {
    // A prepared but unpublished commit (or a rewritten branch) can be absent in a fresh clone.
    const type = await git(['cat-file', '--batch-check=%(objecttype)'], this.dir, this.sandbox.agentHome, sha + '\n', undefined, this.signal);
    if (type.trim() !== 'commit') return false;
    return this.includes(tip, sha);
  }
  async reconcile(state: 'merged' | 'closed', meta: Promotion, iid: number, target: string, accepted: string,
    remember: (sha: string) => Promise<void>) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const tip = await this.refresh(meta.source);
      const base = state === 'merged' ? await this.refresh(target) : undefined;
      if (base && await this.includes(tip, base)) return;
      if (!base && meta.state.phase === 'SETTLED' && meta.state.maintenanceSha && await this.hasAncestor(tip, meta.state.maintenanceSha)) return;
      await this.local('checkout', '--detach', tip);
      if (base) {
        const message = '[detent:sync] Merge ' + target + ' after !' + iid;
        try {
          await this.local('merge', '--no-ff', '-m', message, base);
        } catch (error) {
          const conflicts = (await this.local('diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean);
          if (!conflicts.length) throw error;
          logError('promotion-sync-conflict', error);
          const changed = await Promise.all([[tip, meta.initialHead], [base, accepted]].map(([from, to]) =>
            this.local('--literal-pathspecs', 'diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', from, to, '--', ...conflicts)));
          const mismatch = changed.find(Boolean);
          if (mismatch) {
            await this.local('merge', '--abort');
            return '回流冲突，开发分支或目标分支上的文件已发生其他修改：' + mismatch.split('\0')[0];
          }
          await this.local('--literal-pathspecs', 'restore', '--source=' + base, '--staged', '--worktree', '--', ...conflicts);
          await this.local('commit', '-m', message);
        }
      } else {
        const shas = meta.originals.filter(c => !c.integratedBy).map(c => c.sha).reverse();
        try {
          const missing = await this.local('rev-list', '-1', ...shas, '^' + tip);
          if (missing) throw Error('开发分支缺少原提交 ' + missing);
          await this.local('revert', '--no-commit', '-m', '1', ...shas);
        } catch (error) {
          if (!(await this.local('ls-files', '-u'))) throw error;
          logError('promotion-revert-conflict', error);
          await this.local('revert', '--abort');
          return '回退存在冲突，请原提交者核对开发分支的后续修改。';
        }
        if (!await this.local('diff', '--cached', '--name-only')) return;
        await this.local('commit', '-m', '[detent:revert] Revert !' + iid + ' (' + meta.originals.map(c => c.sha.slice(0, 8)).join(', ') + ')');
      }
      const sha = await this.local('rev-parse', 'HEAD');
      await remember(sha);
      try {
        await this.push(meta.source, tip);
        return;
      } catch (error) {
        logError('promotion-push', error);
        if (attempt === 2 || await this.remoteHead(meta.source) === tip) throw error;
      }
    }
  }
}
