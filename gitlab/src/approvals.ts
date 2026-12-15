import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { batchSchema, fingerprints, validateExactApproval, type EffectBatch, type RiskTier } from '../../effects/src/index.js';
import { decodeUtf8, encodeHexDigest, encodeJsonBlob, encodeUtf8, isDuplicateKey, safeNumber, toMysqlUtcDatetime,
  type MysqlClient, type MysqlExecutor } from '../../storage/src/index.js';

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

async function readProposal(tx: MysqlExecutor, code: Buffer, lock = false) {
  const [row] = await tx.query('SELECT proposal, status, revision FROM approval_proposals WHERE code=?' +
    (lock ? ' FOR UPDATE' : ''), [code]);
  if (!row) throw Error('UNKNOWN_PROPOSAL');
  if (row.status === 'superseded') throw Error('PROPOSAL_SUPERSEDED');
  if (row.status === 'drifted') throw Error('BASELINE_DRIFTED');
  return { proposal: proposalSchema.parse(JSON.parse(decodeUtf8(row.proposal))), revision: safeNumber(row.revision) };
}

async function readVoters(tx: MysqlExecutor, code: Buffer, lock = false) {
  const rows = await tx.query('SELECT actor_id FROM approval_votes WHERE code=? ORDER BY actor_id' +
    (lock ? ' FOR UPDATE' : ''), [code]);
  return rows.map(row => safeNumber(row.actor_id));
}

export class ApprovalRegistry {
  readonly #client: MysqlClient;
  readonly #ownsClient: boolean;
  constructor(client: MysqlClient, private readonly resolveBatch?: (proposal: ApprovalProposal) => EffectBatch | Promise<EffectBatch>,
    options: { ownsClient?: boolean } = {}) {
    this.#client = client;
    this.#ownsClient = options.ownsClient ?? false;
  }
  async close() { if (this.#ownsClient) await this.#client.close(); }

  async registerProposal(input: ApprovalProposal, options: { allocateOnCollision?: boolean } = {}): Promise<ApprovalProposal> {
    const p = proposalSchema.parse(input);
    if (p.unitId.startsWith('chat-')) throw Error('CONVERSATION_UNIT_FORBIDDEN');
    if (p.riskTier === 'T4') p.minApprovals = Math.max(p.minApprovals, 2);
    if (p.kind === 'side_effect_grant') {
      if (p.riskTier !== 'T3-B' && p.riskTier !== 'T4') throw Error('EXACT_TIER_REQUIRED');
      if (this.resolveBatch) p.resourceScope = checkBatch(p, await this.resolveBatch({ ...p })).resourceScope;
    }
    const identity = [p.projectId, p.issueIid, encodeUtf8(p.unitId, 1024), p.kind];
    const scope = p.resourceScope ? encodeUtf8(p.resourceScope, 1024) : null;
    const baseline = encodeHexDigest(p.baselineDigest);
    return this.#client.transaction(async tx => {
      await tx.execute(`UPDATE approval_proposals SET status='superseded', revision=revision+1
        WHERE project_id=? AND issue_iid=? AND unit_id=? AND kind=? AND status='active'`, identity);
      let proposal = p;
      for (let attempt = 1; ; attempt++) {
        const code = encodeUtf8(proposal.shortCode, 10);
        try {
          await tx.execute(`INSERT INTO approval_proposals
            (code, project_id, issue_iid, unit_id, kind, resource_scope, baseline, proposal, status)
            VALUES (?,?,?,?,?,?,?,?,'active')`, [code, ...identity, scope, baseline, encodeJsonBlob(proposal, 16384)]);
          return proposal;
        } catch (error) {
          if (!options.allocateOnCollision || attempt >= 16 || !isDuplicateKey(error)) throw error;
          // Only a persisted locator collision permits reallocation. Never mask a one_active conflict.
          const [existing] = await tx.query('SELECT code FROM approval_proposals WHERE code=?', [code]);
          if (!existing) throw error;
          proposal = { ...p, shortCode: 'D-' + randomBytes(4).toString('hex').toUpperCase() };
        }
      }
    }, { retries: 5 });
  }

  async invalidateByDrift(resourceScopeOrUnit: string, newBaselineDigest: string,
    context?: { projectId: number; issueIid: number }): Promise<number> {
    const baseline = encodeHexDigest(hash.parse(newBaselineDigest));
    const key = encodeUtf8(resourceScopeOrUnit, 1024);
    const result = await this.#client.transaction(tx => tx.execute(`UPDATE approval_proposals
      SET status='drifted', revision=revision+1 WHERE status='active' AND baseline<>?
      AND (resource_scope=? OR (unit_id=? AND (? IS NULL OR (project_id=? AND issue_iid=?))))`,
    [baseline, key, key, context?.projectId ?? null, context?.projectId ?? null, context?.issueIid ?? null]), { retries: 5 });
    return result.affectedRows;
  }

  async listActiveProposals(ctx: { projectId: number; issueIid: number }, nowIso = new Date().toISOString()): Promise<ApprovalProposal[]> {
    const rows = await this.#client.query(
      "SELECT proposal FROM approval_proposals WHERE project_id=? AND issue_iid=? AND status='active' ORDER BY code",
      [id.parse(ctx.projectId), id.parse(ctx.issueIid)]);
    const now = Date.parse(nowIso);
    return rows.map(row => proposalSchema.parse(JSON.parse(decodeUtf8(row.proposal))))
      .filter(p => Date.parse(p.expiresAt) > now);
  }

  async getProposal(shortCode: string): Promise<ApprovalProposal> {
    const state = await this.#client.transaction(tx => readProposal(tx, encodeUtf8(shortCode, 10)), { readOnly: true });
    return state.proposal;
  }

  async getProposalState(shortCode: string) {
    const code = encodeUtf8(shortCode, 10);
    return this.#client.transaction(async tx => ({
      ...await readProposal(tx, code), voters: await readVoters(tx, code),
    }), { readOnly: true });
  }

  async voters(shortCode: string): Promise<number[]> {
    return readVoters(this.#client, encodeUtf8(shortCode, 10));
  }

  async recordApproval(vote: ApprovalVote & { expectedRevision?: number; expectedVoters?: readonly number[] }) {
    if (id.parse(vote.actorId) === id.parse(vote.botUserId) || vote.isBot) throw Error('BOT_SELF_APPROVAL_DENIED');
    if (vote.independent === false) throw Error('INDEPENDENT_APPROVER_REQUIRED');
    if (!Array.isArray(vote.actorRoles)) throw Error('INSUFFICIENT_APPROVER_ROLE');
    const code = encodeUtf8(vote.shortCode, 10);
    const username = encodeUtf8(text.parse(vote.actorUsername), 1024);
    const roles = encodeJsonBlob(vote.actorRoles, 4096);
    const now = Date.parse(vote.nowIso);
    const result = await this.#client.transaction(async tx => {
      const { proposal: p, revision } = await readProposal(tx, code, true);
      if (vote.kind !== p.kind) throw Error('APPROVAL_KIND_MISMATCH');
      if (vote.actorId === p.proposerId) throw Error('INDEPENDENT_APPROVER_REQUIRED');
      if (vote.projectId !== p.projectId || vote.issueIid !== p.issueIid || vote.unitId !== p.unitId ||
          vote.discussionId !== p.discussionId) throw Error('DISCUSSION_CONTEXT_MISMATCH');
      if (!(now < Date.parse(p.expiresAt))) throw Error('PROPOSAL_EXPIRED');
      if (!p.requiredRoles.every(role => vote.actorRoles.includes(role))) throw Error('INSUFFICIENT_APPROVER_ROLE');
      const voters = await readVoters(tx, code, true);
      const { expectedRevision, expectedVoters } = vote;
      if (expectedRevision !== undefined && revision !== expectedRevision) throw Error('APPROVAL_STATE_CHANGED');
      if (expectedVoters && (voters.length !== expectedVoters.length || voters.some((v, i) => v !== expectedVoters[i])))
        throw Error('APPROVAL_STATE_CHANGED');
      if (vote.currentBaselineDigest !== p.baselineDigest) {
        await tx.execute("UPDATE approval_proposals SET status='drifted', revision=revision+1 WHERE code=?", [code]);
        return { drifted: true as const }; // Commit invalidation before reporting the rejection.
      }
      if (!voters.includes(vote.actorId)) {
        await tx.execute('INSERT INTO approval_votes (code, actor_id, username, actor_roles, voted_at) VALUES (?,?,?,?,?)',
          [code, vote.actorId, username, roles, toMysqlUtcDatetime(vote.nowIso)]);
        await tx.execute('UPDATE approval_proposals SET revision=revision+1 WHERE code=?', [code]);
        voters.push(vote.actorId);
        voters.sort((a, b) => a - b);
      }
      const remainingApprovals = Math.max(0, p.minApprovals - voters.length);
      if (!remainingApprovals && p.kind === 'side_effect_grant') {
        if (!this.resolveBatch) throw Error('FROZEN_BATCH_REQUIRED');
        const batch = checkBatch(p, await this.resolveBatch({ ...p }));
        validateExactApproval({
          tier: p.riskTier === 'T4' ? 'T4' : 'T3-B', expiresAt: p.expiresAt,
          changeDigest: p.changeDigest, authorizedTargetsDigest: p.authorizedTargetsDigest,
          approvers: voters.map(actor => ({ id: String(actor), independent: true, isBot: actor === vote.botUserId })),
        }, batch, now);
      }
      return { drifted: false as const, approved: remainingApprovals === 0, remainingApprovals, proposal: p };
    }, { retries: 5 });
    if (result.drifted) throw Error('BASELINE_DRIFTED');
    const { approved, remainingApprovals, proposal } = result;
    return { approved, remainingApprovals, proposal };
  }
}
