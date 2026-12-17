import { z } from 'zod';
import { digest } from '../seal.ts';
import { condition, crossed } from './deploy.ts';
import { equal } from '../server.ts';

const name = z.string().min(1).max(256);
export const baseline = z.strictObject({
  contract: z.literal('detent-cas-v1'), version: name, stop: name, stopVerified: z.literal(true),
  state: z.unknown(), metrics: z.unknown().optional(),
});
export type Baseline = z.infer<typeof baseline>;
export type Plan = { payload: unknown; impact: string; units: number; condition?: z.infer<typeof condition> };
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const dispatch = z.strictObject({
  target: name, operation: name, resourceScope: name, expectedVersion: name, baselineDigest: sha,
  effectId: sha, fencingEpoch: z.int().positive(), protectionEpoch: z.int().nonnegative(),
  expiresAt: z.iso.datetime(), payload: z.unknown(), units: z.int().positive(),
  condition: condition.optional(), authorizedAt: z.int().positive(),
});
export type Dispatch = Readonly<z.infer<typeof dispatch>>;
export const evidence = z.strictObject({
  effectId: sha, requestDigest: sha, applied: z.int().nonnegative(),
  result: z.enum(['applied', 'rejected', 'stale']),
});
export type Evidence = z.infer<typeof evidence>;
export interface Target {
  read(): Promise<Baseline>;
  send(request: Dispatch): Promise<void>;
  lookup(effectId: string): Promise<Evidence | undefined>;
  healthy(effectId: string, since?: number): Promise<boolean>;
}

// Mount only on the target's authenticated ingress, never on an observe or model listener.
export function targetHandler(target: Target, readKey: string, writeKey: string) {
  if (!readKey || !writeKey || readKey === writeKey) throw Error('INVALID_CREDENTIALS');
  return async (request: Request) => {
    const url = new URL(request.url);
    const write = request.method === 'POST';
    const empty = (status: number) => new Response(null, { status });
    if (!equal(request.headers.get('authorization') ?? '', 'Bearer ' + (write ? writeKey : readKey))) return empty(403);
    if (url.search || url.hash) return empty(400);
    try {
      if (write && url.pathname === '/effects') {
        if (!request.body) return empty(400);
        const chunks = [];
        let size = 0;
        for await (const chunk of request.body) {
          if ((size += chunk.length) > 131072) return empty(413);
          chunks.push(chunk);
        }
        const parsed = dispatch.safeParse(JSON.parse(Buffer.concat(chunks).toString()));
        if (!parsed.success || parsed.data.effectId !== request.headers.get('idempotency-key')) return empty(400);
        await target.send(parsed.data);
        return empty(204);
      }
      if (request.method !== 'GET') return empty(405);
      if (url.pathname === '/baseline') return Response.json(await target.read());
      const match = /^\/(effects|acceptance)\/([a-f0-9]{64})$/.exec(url.pathname);
      if (!match) return empty(404);
      const effectId = match[2];
      const proof = await target.lookup(effectId);
      if (!proof) return empty(404);
      if (match[1] === 'effects') return Response.json(proof);
      const recovered = proof.result === 'applied' && await target.healthy(effectId);
      return Response.json({ effectId, recovered, observedAt: new Date().toISOString() });
    } catch { return empty(503); }
  };
}

export function snapshot(live: Baseline) {
  const { metrics, ...facts } = baseline.parse(live);
  return digest(facts);
}

// Live mutations require an atomic target-side guard. Candidate-only Git proposals check
// under the scope lock and pin their immutable parent, without changing the protected ref.
export function permits(request: Dispatch, live: Baseline, fence: number, protection: number, now = Date.now()) {
  return request.expectedVersion === live.version && request.baselineDigest === snapshot(live) &&
    Number.isSafeInteger(request.fencingEpoch) && request.fencingEpoch > fence &&
    protection === 0 && request.protectionEpoch === protection && Date.parse(request.expiresAt) > now &&
    (!request.condition || crossed(request.condition, live.metrics, request.authorizedAt, now));
}

// Pinned operator gateway. A normal API without atomic guards and a separate proof resource is incompatible.
export function gateway(root: string, readKey: string, writeKey: string): Target {
  const url = new URL(root);
  if (!readKey || !writeKey || readKey === writeKey || url.username || url.password || url.hash || url.search ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw Error('INVALID_GATEWAY');
  async function call(path: string, request?: Dispatch) {
    const response = await fetch(url.href.replace(/\/$/, '') + path, {
      method: request ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + (request ? writeKey : readKey),
        ...(request && { 'content-type': 'application/json', 'idempotency-key': request.effectId }) },
      body: request && JSON.stringify(request),
    });
    if (request) {
      await response.body?.cancel();
      // A conflict can have a durable negative receipt. Only the independent lookup may prove it.
      if (!response.ok && response.status !== 409) throw Error('SEND_UNCERTAIN');
      return;
    }
    if (response.status !== 200 || !response.body) throw Error('NO_PROOF');
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      if ((size += chunk.length) > 131072) throw Error('PROOF_LIMIT');
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString();
    if (body.includes(writeKey) || body.includes(readKey)) throw Error('UNSAFE_PROOF');
    return JSON.parse(body);
  }
  return {
    read: async () => baseline.parse(await call('/baseline')),
    send: async r => { await call('/effects', r); },
    lookup: async id => evidence.parse(await call('/effects/' + encodeURIComponent(id))),
    async healthy(id, since = 0) {
      const check = await call('/acceptance/' + encodeURIComponent(id));
      const sampled = Date.parse(check?.observedAt);
      const age = Date.now() - sampled;
      return check?.effectId === id && check.recovered === true && sampled >= since && age >= 0 && age <= 60000;
    },
  };
}
