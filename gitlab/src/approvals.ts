import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { batchSchema, fingerprints, validateExactApproval, type EffectBatch, type RiskTier } from '../../effects/src/index.js';

const id = z.int().positive();
const text = z.string().trim().min(1).max(256);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const proposalSchema = z.strictObject({
  projectId: id, issueIid: id, unitId: text, discussionId: text.optional(), resourceScope: text.optional(),
  shortCode: z.string().regex(/^D-[A-F0-9]{8}$/),
  kind: z.enum(['code_mr_merge', 'job_trigger', 'side_effect_grant']),
  riskTier: z.enum(['T0', 'T1', 'T2', 'T3-A', 'T3-B', 'T4', 'P0'] satisfies RiskTier[]),
  changeDigest: hash, authorizedTargetsDigest: hash, baselineDigest: hash,
  requiredRoles: z.array(text).min(1), minApprovals: id, expiresAt: z.iso.datetime({ offset: true }),
  proposerId: id.optional(),
});
export type ApprovalProposal = z.infer<typeof proposalSchema>;
export type ApprovalKind = ApprovalProposal['kind'];
export interface ApprovalVote extends Pick<ApprovalProposal, 'projectId' | 'issueIid' | 'unitId' | 'discussionId' | 'kind' | 'shortCode'> {
  actorId: number;
  actorUsername: string;
  actorRoles: readonly string[];
  botUserId: number;
  currentBaselineDigest: string;
  nowIso: string;
  independent?: boolean;
  isBot?: boolean;
}

export function parseShortCodeReply(body: string) {
  const matches = [...body.matchAll(/(?:^|\n)[ \t]*(?:同意|approve)[ \t]+(D-[A-F0-9]{8})\b[ \t]*(?=\r?$|\n)/gi)];
  return matches.length === 1 ? matches[0][1].toUpperCase() : undefined;
}

function checkBatch(proposal: ApprovalProposal, input: EffectBatch) {
  const batch = batchSchema.parse(input);
  const frozen = fingerprints(batch);
  if (batch.issueRef !== '#' + proposal.issueIid || (proposal.resourceScope && proposal.resourceScope !== batch.resourceScope) ||
      proposal.changeDigest !== frozen.changeDigest || proposal.authorizedTargetsDigest !== frozen.authorizedTargetsDigest)
    throw Error('FROZEN_CHANGE_MISMATCH');
  return batch;
}

export class ApprovalRegistry {
  readonly #db: DatabaseSync;
  constructor(file: string, private readonly resolveBatch?: (proposal: ApprovalProposal) => EffectBatch) {
    this.#db = new DatabaseSync(file);
    this.#db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS approval_proposals (
        code TEXT PRIMARY KEY, project INTEGER NOT NULL, issue INTEGER NOT NULL, unit TEXT NOT NULL,
        kind TEXT NOT NULL, scope TEXT, baseline TEXT NOT NULL, proposal TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','drifted','superseded'))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_active ON approval_proposals(project,issue,unit,kind) WHERE status='active';
      CREATE TABLE IF NOT EXISTS approval_votes (
        code TEXT NOT NULL REFERENCES approval_proposals(code), actor INTEGER NOT NULL,
        username TEXT NOT NULL, roles TEXT NOT NULL, voted_at TEXT NOT NULL,
        PRIMARY KEY(code,actor)
      ) STRICT;`);
  }
  close() { this.#db.close(); }
  #transaction<T>(fn: () => T) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  registerProposal(input: ApprovalProposal) {
    const p = proposalSchema.parse(input);
    if (p.riskTier === 'T4') p.minApprovals = Math.max(p.minApprovals, 2);
    if (p.kind === 'side_effect_grant') {
      if (p.riskTier !== 'T3-B' && p.riskTier !== 'T4') throw Error('EXACT_TIER_REQUIRED');
      if (this.resolveBatch) p.resourceScope = checkBatch(p, this.resolveBatch({ ...p })).resourceScope;
    }
    return this.#transaction(() => {
      this.#db.prepare(`UPDATE approval_proposals SET status='superseded'
        WHERE project=? AND issue=? AND unit=? AND kind=? AND status='active'`)
        .run(p.projectId, p.issueIid, p.unitId, p.kind);
      // Never recycle a locator, including after expiry or supersession.
      this.#db.prepare("INSERT INTO approval_proposals VALUES (?,?,?,?,?,?,?,?,'active')")
        .run(p.shortCode, p.projectId, p.issueIid, p.unitId, p.kind, p.resourceScope ?? null, p.baselineDigest, JSON.stringify(p));
      return p;
    });
  }

  invalidateByDrift(resourceScopeOrUnit: string, newBaselineDigest: string, context?: { projectId: number; issueIid: number }) {
    return this.#transaction(() => this.#db.prepare(`UPDATE approval_proposals SET status='drifted'
      WHERE status='active' AND baseline<>? AND (scope=? OR (unit=? AND (? IS NULL OR (project=? AND issue=?))))`)
      .run(hash.parse(newBaselineDigest), resourceScopeOrUnit, resourceScopeOrUnit,
        context?.projectId ?? null, context?.projectId ?? null, context?.issueIid ?? null).changes);
  }

  getProposal(shortCode: string) {
    const row = this.#db.prepare('SELECT proposal,status FROM approval_proposals WHERE code=?').get(shortCode);
    if (!row) throw Error('UNKNOWN_PROPOSAL');
    if (row.status === 'superseded') throw Error('PROPOSAL_SUPERSEDED');
    if (row.status === 'drifted') throw Error('BASELINE_DRIFTED');
    return proposalSchema.parse(JSON.parse(String(row.proposal)));
  }

  voters(shortCode: string) {
    return this.#db.prepare('SELECT actor FROM approval_votes WHERE code=? ORDER BY actor').all(shortCode)
      .map(row => Number(row.actor));
  }

  recordApproval(vote: ApprovalVote) {
    const result = this.#transaction(() => {
      const p = this.getProposal(vote.shortCode);
      if (vote.kind !== p.kind) throw Error('APPROVAL_KIND_MISMATCH');
      if (id.parse(vote.actorId) === id.parse(vote.botUserId) || vote.isBot) throw Error('BOT_SELF_APPROVAL_DENIED');
      if (vote.actorId === p.proposerId || vote.independent === false) throw Error('INDEPENDENT_APPROVER_REQUIRED');
      if (vote.projectId !== p.projectId || vote.issueIid !== p.issueIid || vote.unitId !== p.unitId ||
          vote.discussionId !== p.discussionId) throw Error('DISCUSSION_CONTEXT_MISMATCH');
      const now = Date.parse(vote.nowIso);
      if (!(now < Date.parse(p.expiresAt))) throw Error('PROPOSAL_EXPIRED');
      if (!Array.isArray(vote.actorRoles) || !p.requiredRoles.every(role => vote.actorRoles.includes(role)))
        throw Error('INSUFFICIENT_APPROVER_ROLE');
      if (vote.currentBaselineDigest !== p.baselineDigest) {
        this.#db.prepare("UPDATE approval_proposals SET status='drifted' WHERE code=?").run(p.shortCode);
        return; // Commit invalidation before reporting the rejection.
      }
      this.#db.prepare('INSERT INTO approval_votes VALUES (?,?,?,?,?) ON CONFLICT(code,actor) DO NOTHING')
        .run(p.shortCode, vote.actorId, text.parse(vote.actorUsername), JSON.stringify(vote.actorRoles), vote.nowIso);
      const votes = this.voters(p.shortCode);
      const remainingApprovals = Math.max(0, p.minApprovals - votes.length);
      if (!remainingApprovals && p.kind === 'side_effect_grant') {
        if (!this.resolveBatch) throw Error('FROZEN_BATCH_REQUIRED');
        const batch = checkBatch(p, this.resolveBatch({ ...p }));
        validateExactApproval({
          tier: p.riskTier === 'T4' ? 'T4' : 'T3-B', expiresAt: p.expiresAt,
          changeDigest: p.changeDigest, authorizedTargetsDigest: p.authorizedTargetsDigest,
          approvers: votes.map(actor => ({ id: String(actor), independent: true, isBot: actor === vote.botUserId })),
        }, batch, now);
      }
      return { approved: remainingApprovals === 0, remainingApprovals, proposal: p };
    });
    if (!result) throw Error('BASELINE_DRIFTED');
    return result;
  }
}
