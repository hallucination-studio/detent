import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { equal } from '../../executor/server.ts';
import { digest } from '../../executor/seal.ts';
import { visible, type HubGovernance } from '../../executor/contracts.ts';
import { redactOutbound } from '../../gitlab/src/redact.ts';
import type { MysqlWebhookInbox } from '../../executor/relay/control-plane.ts';
import type { RelayStore } from '../../executor/relay/store.ts';
import type { UnattendedWakeLimiter } from '../engine.ts';

const sourceName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const envName = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
const jsonPointer = z.string().startsWith('/');

const webhookSourceAuth = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('hmac-sha256'),
    secretEnv: envName,
    header: z.string().min(1).max(128).default('x-webhook-signature'),
    prefix: z.string().max(32).default('sha256='),
    timestampHeader: z.string().min(1).max(128).optional(),
    maxSkewSeconds: z.int().nonnegative().max(3600).optional(),
    signatureFormat: z.enum(['hex', 'timestamp-v1']).optional(),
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
  eventIdPath: jsonPointer.optional(),
  targetIdPath: jsonPointer.optional(),
  shaPath: jsonPointer.optional(),
  statusPath: jsonPointer.optional(),
  terminalStatuses: z.array(z.string().min(1)).nonempty().optional(),
  ignoreStatuses: z.array(z.string().min(1)).optional(),
  summaryPath: jsonPointer.optional(),
  maxUnattendedWakeups: z.int().positive().max(200).optional(),
  windowMs: z.int().positive().max(3_600_000).optional(),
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

export function readPointer(doc: unknown, pointer?: string): unknown {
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
  const supplied = typeof headerValue === 'string' ? headerValue : undefined;
  if (!supplied) return false;
  if (spec.auth.kind === 'bearer') {
    const expected = spec.auth.header.toLowerCase() === 'authorization' ? 'Bearer ' + spec.secret : spec.secret;
    return equal(expected, supplied);
  }
  const { signatureFormat, timestampHeader, maxSkewSeconds = 300 } = spec.auth;
  const hmac = createHmac('sha256', spec.secret);
  const timestamp = timestampHeader ? headers[timestampHeader.toLowerCase()] : undefined;
  const fresh = (t: string) => /^(0|[1-9]\d{0,11})$/.test(t) &&
    Math.abs(Math.floor(Date.now() / 1000) - Number(t)) <= maxSkewSeconds;
  if (signatureFormat === 'timestamp-v1') {
    const fields = supplied.split(',').map(s => s.trim());
    const times = fields.filter(f => f.startsWith('t='));
    const t = times[0]?.slice(2);
    if (times.length !== 1 || !fresh(t) || timestampHeader && timestamp !== t) return false;
    const expected = hmac.update(t + '.').update(rawBody).digest('hex');
    let matched = false;
    for (const field of fields) {
      if (/^v1=[a-fA-F0-9]{64}$/.test(field)) matched = equal(expected, field.slice(3).toLowerCase()) || matched;
    }
    return matched;
  }
  if (timestampHeader) {
    if (typeof timestamp !== 'string' || !fresh(timestamp)) return false;
    hmac.update(timestamp + '.');
  }
  return equal(spec.auth.prefix + hmac.update(rawBody).digest('hex'), supplied.trim());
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

function filteredStatus(spec: WebhookSourceConfig, payload: unknown) {
  const status = readPointer(payload, spec.statusPath);
  if (typeof status !== 'string') return Boolean(spec.terminalStatuses?.length);
  return spec.ignoreStatuses?.includes(status) || spec.terminalStatuses && !spec.terminalStatuses.includes(status);
}

function payloadSnapshot(payload: unknown, secret: string) {
  const sensitive = /^(?:authorization|proxy-authorization|(?:set-)?cookie|(?:private|access|refresh)[-_]?token|password|(?:x-)?api[-_]?key|private[-_]?key|secret|token)$/i;
  const clean = (value: string) => redactOutbound(value, [secret], true);
  function sanitize(value: unknown, depth: number): unknown {
    if (depth > 64) throw Error('PAYLOAD_DEPTH');
    if (typeof value === 'string') return clean(value);
    if (Array.isArray(value)) return value.map(item => sanitize(item, depth + 1));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [clean(key), sensitive.test(key) ? '[redacted]' : sanitize(item, depth + 1)]));
  }
  try {
    const body = sanitize(payload, 0);
    if (Buffer.byteLength(JSON.stringify(body)) <= 8192) return { body };
  } catch {
    return { bodyTruncated: true };
  }
  return { bodyTruncated: true };
}

export async function dispatchGenericWebhook(
  spec: ResolvedWebhookSource,
  envelope: GenericWebhookEnvelope,
  deps: {
    relay?: RelayStore;
    permissionDomain: string;
    governance?: HubGovernance;
    limiter?: UnattendedWakeLimiter;
    onEvent?: (spec: WebhookSourceConfig, envelope: GenericWebhookEnvelope, matched: number) => Promise<void> | void;
  },
): Promise<number> {
  if (spec.source !== envelope.source || filteredStatus(spec, envelope.payload)) return 0;
  const { relay, governance, permissionDomain } = deps;
  if (!relay || !governance) return 0;
  const clean = (value: string) => redactOutbound(value, [spec.secret], true).slice(0, 1000).toWellFormed();
  const rawSummary = readPointer(envelope.payload, spec.summaryPath);
  const summary = typeof rawSummary === 'string' && rawSummary.trim() ? clean(rawSummary) : '收到 ' + spec.source + ' 事件。';
  const target = readPointer(envelope.payload, spec.targetIdPath);
  const targetId = typeof target === 'string' || typeof target === 'number' ? clean(String(target)) : undefined;
  const status = readPointer(envelope.payload, spec.statusPath);
  const sha = readPointer(envelope.payload, spec.shaPath);
  const snapshot = payloadSnapshot(envelope.payload, spec.secret);
  let matched = 0;
  for (const rule of governance.wakeups.filter(w => w.kind === 'webhook')) {
    if (rule.source !== spec.source) continue;
    const projectId = rule.project ?? 'hub';
    if (rule.project && (!Object.hasOwn(governance.projects, rule.project) ||
        !visible(rule.audience, governance.projects[rule.project].audience))) continue;
    const key = [permissionDomain, spec.source, projectId, rule.id];
    if (deps.limiter && !deps.limiter.allow(digest(key), {
      maxPerWindow: spec.maxUnattendedWakeups, windowMs: spec.windowMs,
    })) continue;
    const c = await relay.ensureCase({
      permissionDomain, originChannel: 'webhook', originProjectId: projectId,
      originTopic: 'webhook/' + spec.source + '/' + rule.id + '/' + digest(targetId ?? 'default'),
      threadScope: rule.id, speakerId: 'system:webhook:' + spec.source,
      audience: rule.audience, internal: false, sessionId: 'session-' + digest([...key, rule.audience, targetId]),
    });
    const saved = await relay.enqueueWakeup({
      caseId: c.caseId, kind: 'WEBHOOK', dedupKey: digest([rule.id, envelope.eventKey]),
      payload: { source: spec.source, eventKind: rule.kind, projectId,
        summary: [rule.prompt, summary].filter(Boolean).join('\n'), sha: typeof sha === 'string' ? clean(sha) : undefined,
        data: { targetId, status: typeof status === 'string' ? clean(status) : undefined, receivedAt: envelope.receivedAt, ...snapshot } },
    });
    if (saved.inserted) matched++;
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
    governance?: HubGovernance;
    limiter?: UnattendedWakeLimiter;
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
  // Do not consume a stable event ID before a matching terminal event arrives.
  if (filteredStatus(spec, payload)) return { status: 204 };
  const eventKey = digest([deps.permissionDomain, genericWebhookEventKey(source, payload, spec)]);
  const envelope = { source, eventKey, payload };
  if (deps.inbox) {
    const res = await deps.inbox.submit(eventKey, { kind: 'generic', source, envelope }, undefined, source);
    if (res.status === 'conflict') return { status: 409 };
    return { status: 202 };
  }
  await dispatchGenericWebhook(spec, { ...envelope, receivedAt: new Date().toISOString() }, deps);
  return { status: 204 };
}
