import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { equal } from '../../executor/server.ts';
import { digest } from '../../executor/seal.ts';
import type { MysqlWebhookInbox } from '../../executor/relay/control-plane.ts';
import type { CaseRecord, RelayStore } from '../../executor/relay/store.ts';

const sourceName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const envName = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
const jsonPointer = z.string().startsWith('/');

const webhookSourceAuth = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('hmac-sha256'),
    secretEnv: envName,
    header: z.string().min(1).max(128).default('x-webhook-signature'),
    prefix: z.string().max(32).default('sha256='),
  }),
  z.strictObject({
    kind: z.literal('bearer'),
    tokenEnv: envName,
    header: z.string().min(1).max(128).default('authorization'),
  }),
]);

const webhookSourceSchema = z.strictObject({
  source: sourceName.refine(s => s !== 'gitlab' && s !== 'im', 'RESERVED_WEBHOOK_SOURCE'),
  auth: webhookSourceAuth,
  binding: z.string().min(1).max(128).optional(),
  adapterId: z.string().min(1).max(128).optional(),
  projectId: z.union([z.int().positive(), z.string().min(1).max(128)]).optional(),
  eventIdPath: jsonPointer.optional(),
  targetIdPath: jsonPointer.optional(),
  shaPath: jsonPointer.optional(),
  statusPath: jsonPointer.optional(),
  summaryPath: jsonPointer.optional(),
});

export type WebhookSourceConfig = z.infer<typeof webhookSourceSchema>;

export interface ResolvedWebhookSource extends WebhookSourceConfig {
  readonly secret: string;
}

export function loadWebhookSources(env: NodeJS.ProcessEnv = process.env): Map<string, ResolvedWebhookSource> {
  const raw = env.DETENT_WEBHOOK_SOURCES
    ? JSON.parse(env.DETENT_WEBHOOK_SOURCES)
    : env.DETENT_WEBHOOK_SOURCES_FILE
      ? parse(readFileSync(env.DETENT_WEBHOOK_SOURCES_FILE, 'utf8'), { maxAliasCount: 0 })
      : [];
  const map = new Map<string, ResolvedWebhookSource>();
  for (const spec of z.array(webhookSourceSchema).parse(raw)) {
    if (map.has(spec.source)) throw Error('DUPLICATE_WEBHOOK_SOURCE');
    const key = spec.auth.kind === 'hmac-sha256' ? spec.auth.secretEnv : spec.auth.tokenEnv;
    const secret = env[key]?.trim();
    if (!secret) throw Error('MISSING_WEBHOOK_SECRET_' + key);
    map.set(spec.source, { ...spec, secret });
  }
  return map;
}

function readPointer(doc: unknown, pointer?: string): unknown {
  if (!pointer) return undefined;
  let current: unknown = doc;
  for (const segment of pointer.slice(1).split('/')) {
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    if (current === null || typeof current !== 'object') return undefined;
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(key)) return undefined;
      current = current[Number(key)];
    } else if (Object.hasOwn(current, key)) {
      current = (current as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return current;
}

function verifyWebhookRequest(
  spec: ResolvedWebhookSource,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const headerValue = headers[spec.auth.header.toLowerCase()];
  const supplied = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!supplied) return false;
  if (spec.auth.kind === 'bearer') {
    const expected = spec.auth.header.toLowerCase() === 'authorization' ? 'Bearer ' + spec.secret : spec.secret;
    return equal(expected, supplied);
  }
  const digestHex = createHmac('sha256', spec.secret).update(rawBody).digest('hex');
  const expected = spec.auth.prefix + digestHex;
  return equal(expected, supplied.trim());
}

export interface GenericWebhookEnvelope {
  readonly source: string;
  readonly eventKey: string;
  readonly receivedAt: string;
  readonly payload: unknown;
}

function genericWebhookEventKey(source: string, payload: unknown, spec: WebhookSourceConfig): string {
  const idVal = readPointer(payload, spec.eventIdPath);
  const stableId = typeof idVal === 'string' || typeof idVal === 'number' ? String(idVal) : undefined;
  return digest(['webhook', source, stableId ?? payload]);
}

export async function dispatchGenericWebhook(
  spec: WebhookSourceConfig,
  envelope: GenericWebhookEnvelope,
  deps: {
    relay?: RelayStore;
    permissionDomain: string;
    onEvent?: (spec: WebhookSourceConfig, envelope: GenericWebhookEnvelope, matched: number) => Promise<void> | void;
  },
): Promise<number> {
  let matched = 0;
  if (deps.relay) {
    const binding = spec.binding ?? spec.source;
    const rawTarget = readPointer(envelope.payload, spec.targetIdPath);
    const targetId = typeof rawTarget === 'string' || typeof rawTarget === 'number' ? String(rawTarget) : undefined;
    const rawSha = readPointer(envelope.payload, spec.shaPath);
    const sha = typeof rawSha === 'string' ? rawSha : undefined;
    const rawStatus = readPointer(envelope.payload, spec.statusPath);
    const status = typeof rawStatus === 'string' ? rawStatus : 'updated';
    const rawSummary = readPointer(envelope.payload, spec.summaryPath);
    const summary = typeof rawSummary === 'string' && rawSummary.trim()
      ? rawSummary.trim().slice(0, 1000)
      : `收到 ${spec.source} 事件（状态：${status}${targetId ? `，目标：${targetId}` : ''}）。`;

    const hits = new Map<string, CaseRecord>();
    const found = await deps.relay.findCasesByWatch({
      kind: 'adapter',
      binding,
      ...(spec.adapterId ? { adapterId: spec.adapterId } : {}),
      ...(spec.projectId !== undefined ? { projectId: spec.projectId } : {}),
      ...(targetId ? { targetId } : {}),
      ...(sha ? { sha } : {}),
    });
    for (const c of found) hits.set(c.caseId, c);

    for (const c of hits.values()) {
      if (c.permissionDomain !== deps.permissionDomain) continue;
      const matching = c.watches.filter(w =>
        w.kind === 'adapter' &&
        (w.binding === binding || (!w.binding && w.adapterId === spec.adapterId)) &&
        (!spec.adapterId || w.adapterId === spec.adapterId) &&
        (!w.targetSha || !sha || w.targetSha === sha) &&
        (!targetId || w.targetId === targetId || w.targetSha === sha),
      );
      const [first, ...others] = matching;
      if (!first) continue;
      await deps.relay.satisfyWatch(
        c.caseId,
        first.watchId,
        {
          dedupKey: digest(['generic', spec.source, c.caseId, first.watchId, envelope.eventKey]),
          kind: 'WATCH_MATCH',
          payload: {
            source: spec.source,
            summary,
            status,
            eventKey: envelope.eventKey,
            targetId,
            sha,
            data: envelope.payload,
            sourceNoteId: first.metadata?.sourceNoteId,
          },
        },
        others.map(item => item.watchId),
      );
      matched++;
    }
  }
  await deps.onEvent?.(spec, envelope, matched);
  return matched;
}

export async function ingestGenericWebhook(
  source: string,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  sources: ReadonlyMap<string, ResolvedWebhookSource>,
  deps: {
    inbox?: MysqlWebhookInbox;
    relay?: RelayStore;
    permissionDomain: string;
    onEvent?: (spec: WebhookSourceConfig, envelope: GenericWebhookEnvelope, matched: number) => Promise<void> | void;
  },
): Promise<{ status: 202 | 204 | 400 | 403 | 404 | 409 }> {
  if (!sourceName.safeParse(source).success) return { status: 404 };
  const spec = sources.get(source);
  if (!spec) return { status: 404 };
  if (!verifyWebhookRequest(spec, rawBody, headers)) return { status: 403 };
  let payload: unknown;
  try { payload = JSON.parse(rawBody.toString('utf8')); }
  catch { return { status: 400 }; }
  if (payload === null || typeof payload !== 'object') return { status: 400 };
  const eventKey = genericWebhookEventKey(source, payload, spec);
  const envelope: GenericWebhookEnvelope = {
    source,
    eventKey,
    receivedAt: new Date().toISOString(),
    payload,
  };
  if (deps.inbox) {
    const res = await deps.inbox.submit(eventKey, { kind: 'generic', source, envelope }, undefined, source);
    if (res.status === 'conflict') return { status: 409 };
    return { status: 202 };
  }
  await dispatchGenericWebhook(spec, envelope, deps);
  return { status: 204 };
}
