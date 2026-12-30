import { execFileSync, spawnSync } from 'node:child_process';
import { COMMIT_SHA_RE } from '../executor/contracts.ts';
export interface HubActivationApproval {
  authorId: string;
  approverIds: string[];
  mrIid?: number;
  sourceSha: string;
  botId?: string;
}

/**
 * Pluggable `hub` repository revision verifier.
 * Implementations verify independently approved PR/MR merges or trusted signed Git commits.
 */
export interface HubRevisionVerifier {
  readonly kind: string;
  verify(params: {
    repoPath: string;
    revision: string;
    rootOwners: readonly string[];
    botId?: string;
  }): Promise<HubActivationApproval | undefined>;
}

export interface GitSignatureRevisionVerifierOptions {
  /** Path to OpenSSH `allowed_signers` file (enables SSH signature verification). */
  readonly allowedSignersFile?: string;
  /** Path to isolated GPG keyring directory (enables GPG signature verification). */
  readonly gpgHome?: string;
  /** Map from signer principal / key fingerprint / key ID to canonical owner identity (e.g. `im:alice`). */
  readonly keyOwnerMap?: Readonly<Record<string, string>>;
}

function verifiedSigner(kind: 'commit' | 'tag', oid: string, args: string[], env: NodeJS.ProcessEnv) {
  if (!COMMIT_SHA_RE.test(oid)) return;
  const result = spawnSync('git', [...args, 'verify-' + kind, '--raw', oid],
    { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0 || result.error) return;
  const raw = result.stderr.trim();
  if (!env.GNUPGHOME) {
    const ssh = /^Good "git" signature for (\S+) with \S+ key (SHA256:\S+)$/.exec(raw);
    if (ssh) return [ssh[2], ssh[1]];
    return;
  }
  // Require a good, trusted signature just as for Git's %G? = G.
  const good = /^\[GNUPG:\] GOODSIG (\S+) (.+)$/m.exec(raw);
  const valid = /^\[GNUPG:\] VALIDSIG (\S+) /m.exec(raw);
  if (good && valid && /^\[GNUPG:\] TRUST_(?:FULLY|ULTIMATE)\b/m.test(raw))
    return [valid[1], good[1], good[2]];
}

/** Require an independently signed merge parent or a countersignature on this exact commit. */
export function createGitSignatureRevisionVerifier(options: GitSignatureRevisionVerifierOptions): HubRevisionVerifier {
  if (!options.allowedSignersFile && !options.gpgHome) {
    throw Error('MISSING_GIT_SIGNATURE_TRUST_STORE');
  }
  const keyMap = options.keyOwnerMap ?? {};
  return {
    kind: 'git-signature',
    async verify({ repoPath, revision, rootOwners, botId }) {
      if (!COMMIT_SHA_RE.test(revision) || !rootOwners.length) return undefined;
      const args = ['--no-replace-objects', '-C', repoPath];
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      };
      if (options.allowedSignersFile) {
        args.push('-c', 'gpg.format=ssh', '-c', `gpg.ssh.allowedSignersFile=${options.allowedSignersFile}`);
      } else if (options.gpgHome) {
        env.GNUPGHOME = options.gpgHome;
        args.push('-c', 'gpg.format=openpgp');
      }
      const git = (...command: string[]) => execFileSync('git', [...args, ...command],
        { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      function owner(kind: 'commit' | 'tag', oid: string) {
        for (const candidate of verifiedSigner(kind, oid, args, env) ?? []) {
          if (Object.hasOwn(keyMap, candidate)) {
            const mapped = keyMap[candidate];
            return rootOwners.includes(mapped) ? mapped : undefined;
          }
          if (rootOwners.includes(candidate)) return candidate;
        }
      }
      try {
        const signerOwnerId = owner('commit', revision);
        if (!signerOwnerId) return;
        let authorId = signerOwnerId;
        const approvers = new Set<string>();
        const parents = git('show', '-s', '--format=%P', revision).split(' ');
        for (const parent of parents.slice(1)) {
          const id = owner('commit', parent);
          if (id && id !== signerOwnerId) {
            authorId = id;
            if (signerOwnerId !== botId) approvers.add(signerOwnerId);
            break;
          }
        }
        // Pin the tag object before verification. --points-at also lists lightweight and nested tags.
        const tags = git('tag', '--points-at', revision, '--format=%(objectname)%00%(type)%00%(object)');
        for (const tag of tags.split('\n')) {
          const [oid, type, target] = tag.split('\0');
          if (type !== 'commit' || target !== revision) continue;
          const id = owner('tag', oid);
          if (id && id !== authorId && id !== botId) approvers.add(id);
        }
        if (!approvers.size) return;
        return { authorId, approverIds: [...approvers], sourceSha: revision, ...(botId ? { botId } : {}) };
      } catch { return undefined; }
    },
  };
}
