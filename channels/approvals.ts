import { execFileSync, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { ApprovalSourceVerifier, PreparedChange } from '../executor/change.ts';
import type { HubActivationApproval } from '../executor/hub-revision.ts';
import { canonical } from '../executor/seal.ts';
import { equal } from '../executor/server.ts';
import type { Classification } from '../executor/connectors/types.ts';

/**
 * Pluggable human approval verifier (Route B: vendor-neutral).
 * Implementations include Git discussion short-codes, HMAC-signed IM/external callbacks, and local CLI.
 */
export interface ApprovalVerifier extends ApprovalSourceVerifier {
  readonly kind: string;
}

/**
 * Pluggable `hub` repository revision verifier (Route B: vendor-neutral).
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

const signedInteractionPayload = z.strictObject({
  interactionId: z.string().min(1).max(256),
  changeId: z.string().regex(/^D-[A-F0-9]{8}$/),
  approverId: z.string().min(1).max(256),
  decision: z.enum(['approve', 'reject']),
  timestamp: z.string().min(1).max(64),
  nonce: z.string().min(1).max(128).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  signature: z.string().regex(/^sha256=[a-f0-9]{64}$/),
});

export type SignedInteractionEnvelope = z.infer<typeof signedInteractionPayload>;

export function signInteractionPayload(
  envelope: Omit<SignedInteractionEnvelope, 'signature'>,
  secret: string,
): SignedInteractionEnvelope {
  if (!secret || secret.length < 32) throw Error('INVALID_INTERACTION_SECRET');
  const sig = 'sha256=' + createHmac('sha256', secret).update(canonical(envelope)).digest('hex');
  return { ...envelope, signature: sig };
}

export interface SignedInteractionVerifierOptions {
  readonly signingSecret: string;
  readonly botId?: string;
  readonly maxSkewMs?: number;
  readonly identityPrefix?: string;
  /**
   * Independent sender authorization check (e.g. live directory/API callback or host-pinned approver list).
   * Always fail-closed when missing or returning false.
   */
  readonly verifyApprover: (params: {
    approverId: string;
    workspaceId: string;
    audience: Classification;
    change: PreparedChange;
  }) => Promise<boolean>;
}

/**
 * Verifies an HMAC-SHA256 signed interactive approval callback (e.g. from an IM bot gateway or external approval UI)
 * paired with an independent sender authorization check.
 */
export function signedInteractionApprovalVerifier(options: SignedInteractionVerifierOptions): ApprovalVerifier {
  if (!options.signingSecret || options.signingSecret.length < 32) {
    throw Error('INVALID_INTERACTION_SECRET');
  }
  const maxSkewMs = options.maxSkewMs ?? 5 * 60_000;
  const prefix = options.identityPrefix ?? 'im:';
  return {
    kind: 'signed-interaction',
    async verify({ change, thread, source, mode, challengeDigest }) {
      let parsed: SignedInteractionEnvelope;
      try {
        parsed = signedInteractionPayload.parse(JSON.parse(source));
      } catch {
        throw Error('UNVERIFIED_DECISION');
      }
      const { signature, ...unsigned } = parsed;
      const expected = 'sha256=' + createHmac('sha256', options.signingSecret).update(canonical(unsigned)).digest('hex');
      if (!equal(expected, signature)) throw Error('UNVERIFIED_DECISION');
      if (parsed.decision !== 'approve' || parsed.changeId !== change.id) throw Error('UNVERIFIED_DECISION');
      if (parsed.workspaceId !== undefined && parsed.workspaceId !== String(change.owner.projectId)) {
        throw Error('WRONG_TARGET');
      }
      if (options.botId && parsed.approverId === options.botId) throw Error('NOT_HUMAN');
      const ts = Date.parse(parsed.timestamp);
      if (!Number.isFinite(ts) || ts < thread.boundAt || ts > Date.now() + maxSkewMs) {
        throw Error('UNVERIFIED_DECISION');
      }
      if (mode !== 'redelivery' && ts > Date.parse(change.expiresAt)) {
        throw Error('UNVERIFIED_DECISION');
      }
      const allowed = await options.verifyApprover({
        approverId: parsed.approverId,
        workspaceId: String(change.owner.projectId),
        audience: change.owner.audience,
        change,
      }).catch(() => false);
      if (!allowed) throw Error('INELIGIBLE');
      const approverId = parsed.approverId.includes(':')
        ? (parsed.approverId.startsWith(prefix) ? parsed.approverId : (() => { throw Error('INELIGIBLE'); })())
        : prefix + parsed.approverId;
      return {
        challengeDigest,
        approverId,
        approved: true,
        assurance: 'signed-interaction',
      };
    },
  };
}

export interface GitSignatureRevisionVerifierOptions {
  /** Path to OpenSSH `allowed_signers` file (enables SSH signature verification). */
  readonly allowedSignersFile?: string;
  /** Path to isolated GPG keyring directory (enables GPG signature verification). */
  readonly gpgHome?: string;
  /** Map from signer principal / key fingerprint / key ID to canonical owner identity (e.g. `im:alice`). */
  readonly keyOwnerMap?: Readonly<Record<string, string>>;
  /** Optional fallback secret for verifying a signed VCS approval envelope alongside a revision. */
  readonly webhookSecret?: string;
}

const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// Read only the signature verifier's output. Author, committer and tagger headers are not identities.
function verifiedSigner(kind: 'commit' | 'tag', oid: string, args: string[], env: NodeJS.ProcessEnv) {
  if (!SHA_RE.test(oid)) return;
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
      if (!SHA_RE.test(revision) || !rootOwners.length) return undefined;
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
