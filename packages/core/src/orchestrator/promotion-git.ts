import { EphemeralSandbox, git, type TurnSandbox } from '../workspace/ephemeral-sandbox.js';
import type { Original, Promotion } from './promotion-model.js';

export class PromotionGit {
  constructor(readonly host: EphemeralSandbox, readonly sandbox: TurnSandbox, readonly dir: string,
    readonly url: string, private signal: AbortSignal) {}

  async local(...args: string[]) {
    return (await git(args, this.dir, this.sandbox.agentHome, '', undefined, this.signal)).trimEnd();
  }
  async clone() {
    await this.host.remote(this.sandbox, this.sandbox.workspaceRoot, this.url,
      ['clone', '--no-checkout', '--no-tags', '--', this.url, this.dir], this.signal);
  }
  async head(branch: string) {
    await this.local('check-ref-format', 'refs/heads/' + branch);
    return this.local('rev-parse', '--verify', 'refs/remotes/origin/' + branch);
  }
  async remoteHead(branch: string) {
    return (await this.host.remote(this.sandbox, this.dir, this.url,
      ['ls-remote', '--heads', '--', this.url, 'refs/heads/' + branch], this.signal)).split(/\s/)[0];
  }
  async refresh(branch: string) {
    await this.host.remote(this.sandbox, this.dir, this.url, ['fetch', '--no-tags', 'origin',
      'refs/heads/' + branch + ':refs/remotes/origin/' + branch], this.signal);
    return this.head(branch);
  }
  async push(branch: string, expected: string) {
    if (await this.remoteHead(branch) !== expected) throw Error('远端分支已更新，请重新核对基线');
    await this.host.remote(this.sandbox, this.dir, this.url, ['push', 'origin', 'HEAD:refs/heads/' + branch], this.signal);
  }
  async fetchMrHead(iid: number) {
    await this.host.remote(this.sandbox, this.dir, this.url,
      ['fetch', '--no-tags', 'origin', 'refs/merge-requests/' + iid + '/head'], this.signal);
    return this.local('rev-parse', 'FETCH_HEAD');
  }
  async recoverOriginals(iid: number, base: string, head: string, source: string) {
    if (await this.fetchMrHead(iid) !== head) throw Error('历史 MR 头已改变');
    const lines = await this.local('log', '--first-parent', '--reverse', '--format=%H%x00%B%x00', base + '..' + head);
    const records = lines.split('\0');
    const originals: Promotion['originals'] = [];
    let initialHead: string | undefined;
    for (let i = 0; i + 1 < records.length; i += 2) {
      const picked = records[i].trim();
      const sha = /\(cherry picked from commit ([a-f0-9]{40,64})\)\s*$/.exec(records[i + 1])?.[1];
      if (!sha) continue;
      if (!await this.hasAncestor(source, sha)) throw Error('历史 MR 的来源提交不在开发分支上');
      // The trailer is untrusted. Reapply the referenced change to the actual parent and compare the entire tree.
      await this.local('checkout', '--detach', '--force', picked + '^1');
      const parents = await this.local('show', '-s', '--format=%P', sha);
      const merge = parents.includes(' ');
      await this.local('cherry-pick', '--no-commit', ...(merge ? ['-m', '1'] : []), sha);
      if (await this.local('write-tree') !== await this.local('rev-parse', picked + '^{tree}')) throw Error('历史 MR 的拣选来源与实际文件树不一致');
      const [name, email, message] = (await this.local('show', '-s', '--format=%an%x00%ae%x00%B', sha)).split('\0');
      const author = await this.local('show', '-s', '--format=%an%x00%ae', picked);
      if (author !== name + '\0' + email || originals.some(c => c.sha === sha)) throw Error('历史 MR 的提交署名或顺序无法核验');
      const paths = (merge ? await this.local('diff', '--name-only', '-z', '--no-renames', sha + '^1', sha) :
        await this.local('diff-tree', '--root', '--no-commit-id', '-r', '--name-only', '-z', '--no-renames', sha)).split('\0').filter(Boolean);
      originals.push({ sha, name, email, message: message.trim(), paths });
      initialHead = picked;
    }
    if (!initialHead) throw Error('历史 MR 缺少可核验的原始拣选提交');
    await this.local('checkout', '--detach', '--force', head);
    return { originals, initialHead };
  }
  async originals(base: string, tip: string, covered: Set<string>, anchor?: string) {
    const log = await this.local('log', '--reverse', '--topo-order', '--format=%H%x00%an%x00%ae%x00%B%x00%P%x00', base + '..' + tip, ...(anchor ? ['^' + anchor] : []));
    const records = log.split('\0');
    const commits: Original[] = [];
    const merges = new Map<string, string[]>();
    for (let i = 0; i + 4 < records.length; i += 5) {
      const sha = records[i].trim();
      if (covered.has(sha)) continue;
      const parents = records[i+4].split(' ');
      if (parents.length > 1) merges.set(sha, parents);
      commits.push({ sha, name: records[i+1], email: records[i+2], message: records[i+3].trim(), paths: [], diff: '' });
    }
    // Clean two-parent merges contribute only topology. A manual resolution or octopus merge must
    // retain its first-parent delta and all newly introduced authors as one inseparable unit.
    const bySha = new Map(commits.map(c => [c.sha, c]));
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
    for (let i = 0; i < intake.length; i += 6) {
      await Promise.all(intake.slice(i, i + 6).map(async c => {
        const [paths, diff] = await Promise.all([
          merges.has(c.sha) ? this.local('diff', '--name-only', '-z', '--no-renames', c.sha + '^1', c.sha) :
            this.local('diff-tree', '--root', '--no-commit-id', '-r', '--name-only', '-z', '--no-renames', c.sha),
          this.local('show', '--format=', '--stat', '--patch', '--no-ext-diff', '--unified=1', c.sha),
        ]);
        c.paths = paths.split('\0').filter(Boolean);
        c.diff = diff.slice(0, 2500);
      }));
    }
    return intake;
  }
  async pick(start: string, shas: string[]) {
    await this.local('checkout', '--detach', start);
    for (const sha of shas) {
      const parents = await this.local('show', '-s', '--format=%P', sha);
      await this.local('cherry-pick', '-x', '--allow-empty', ...(parents.includes(' ') ? ['-m', '1'] : []), sha);
    }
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
      if (!base && meta.maintenanceSha && await this.hasAncestor(tip, meta.maintenanceSha)) return;
      await this.local('checkout', '--detach', tip);
      if (base) {
        const message = '[detent:sync] Merge ' + target + ' after !' + iid;
        try {
          await this.local('merge', '--no-ff', '-m', message, base);
        } catch (error) {
          const conflicts = (await this.local('diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean);
          if (!conflicts.length) throw error;
          for (const file of conflicts) {
            const [left, initial, right, merged] = await Promise.all([tip, meta.initialHead, base, accepted].map(
              ref => this.local('--literal-pathspecs', 'ls-tree', '-z', ref, '--', file)));
            if (left !== initial || right !== merged) {
              await this.local('merge', '--abort');
              return '回流冲突，开发分支或目标分支上的文件已发生其他修改：' + file;
            }
            await this.local('--literal-pathspecs', 'restore', '--source=' + base, '--staged', '--worktree', '--', file);
          }
          await this.local('commit', '-m', message);
        }
      } else {
        const shas = meta.originals.filter(c => !c.integratedBy).map(c => c.sha).reverse();
        try {
          for (const sha of shas) {
            if (!await this.includes(tip, sha)) throw Error('开发分支缺少原提交 ' + sha);
            const parents = await this.local('show', '-s', '--format=%P', sha);
            await this.local('revert', '--no-commit', ...(parents.includes(' ') ? ['-m', '1'] : []), sha);
          }
        } catch (error) {
          if (!(await this.local('ls-files', '-u'))) throw error;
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
        if (attempt === 2 || await this.remoteHead(meta.source) === tip) throw error;
      }
    }
  }
}
