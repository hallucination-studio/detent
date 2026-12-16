import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { digest, type EffectEnvelope, type ExecutionContext } from '../../../effects/src/index.js';
import type { CanaryObservation } from './canary.js';
import { JumpServerExecutionReceipt, type JumpServerReality, type JumpServerTransport } from './jumpserver.js';
import { gitSha } from './provenance.js';

const imageDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const DEFAULT_JMS_ORG = '00000000-0000-0000-0000-000000000002';

export interface JumpServerSigningInput {
  accessKeyId: string;
  signingKey: string;
  method: string;
  path: string;
  date?: string;
  orgId?: string;
}

export function signJumpServerHeaders(input: JumpServerSigningInput): Record<string, string> {
  const keyId = z.string().trim().min(1).parse(input.accessKeyId);
  const hmacKey = z.string().min(1).parse(input.signingKey);
  const method = z.string().trim().min(1).parse(input.method).toLowerCase();
  const path = z.string().startsWith('/').parse(input.path);
  const date = input.date ?? new Date().toUTCString();
  const accept = 'application/json';
  const orgId = input.orgId ?? DEFAULT_JMS_ORG;
  const signingString = `(request-target): ${method} ${path}\naccept: ${accept}\ndate: ${date}`;
  const signature = createHmac('sha256', hmacKey).update(signingString).digest('base64');
  return {
    Accept: accept,
    Date: date,
    'X-JMS-ORG': orgId,
    Authorization: `Signature keyId="${keyId}",algorithm="hmac-sha256",headers="(request-target) accept date",signature="${signature}"`,
  };
}

const probeResponseSchema = z.object({
  ready: z.boolean(),
  restarts: z.int().nonnegative(),
  error_rate: z.number().min(0).max(1).optional(),
  errorRate: z.number().min(0).max(1).optional(),
  p99_ms: z.number().nonnegative().optional(),
  p99Ms: z.number().nonnegative().optional(),
  step_percent: z.int().min(0).max(100).optional(),
  stepPercent: z.int().min(0).max(100).optional(),
  git_sha: gitSha.optional(),
  gitSha: gitSha.optional(),
  sha: gitSha.optional(),
  image_digest: imageDigest.optional(),
  imageDigest: imageDigest.optional(),
  published_digests: z.array(imageDigest).optional(),
});

export interface LiveProbeSnapshot extends CanaryObservation {
  gitSha?: string;
  stepPercent?: number;
  imageDigest?: string;
  publishedDigests?: readonly string[];
}

export async function probeCanary(
  url: string,
  options: { auth?: string; timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<LiveProbeSnapshot> {
  const endpoint = z.url().parse(url);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.auth) {
    headers.Authorization = ['Bearer', options.auth].join(' ');
    headers['X-Probe-Token'] = options.auth;
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const res = await fetchImpl(endpoint, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
  });
  if (!res.ok) throw Error('PROBE_HTTP_' + res.status);
  const parsed = probeResponseSchema.parse(await res.json());
  const errorRate = parsed.errorRate ?? parsed.error_rate;
  const p99Ms = parsed.p99Ms ?? parsed.p99_ms;
  if (errorRate === undefined || p99Ms === undefined ||
      (parsed.stepPercent !== undefined && parsed.step_percent !== undefined && parsed.stepPercent !== parsed.step_percent))
    throw Error('INVALID_PROBE_PAYLOAD');
  return {
    ready: parsed.ready,
    restarts: parsed.restarts,
    errorRate,
    p99Ms,
    stepPercent: parsed.stepPercent ?? parsed.step_percent,
    gitSha: parsed.gitSha ?? parsed.git_sha ?? parsed.sha,
    imageDigest: parsed.imageDigest ?? parsed.image_digest,
    publishedDigests: parsed.published_digests,
  };
}

const executionEntrySchema = z.object({
  id: z.string().min(1),
  job: z.union([z.string(), z.object({ id: z.string() })]).optional(),
  is_finished: z.boolean().optional(),
  is_success: z.boolean().optional(),
  status: z.union([z.string(), z.object({ value: z.string() })]).optional(),
  parameters: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
});

function parseExecutionParameters(raw: string | Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function executionStatusValue(entry: z.infer<typeof executionEntrySchema>) {
  if (typeof entry.status === 'string') return entry.status.toLowerCase();
  if (entry.status && typeof entry.status === 'object') return entry.status.value.toLowerCase();
  if (entry.is_finished === false) return 'running';
  if (entry.is_finished === true) return entry.is_success ? 'success' : 'failed';
  return 'unknown';
}

export interface HttpJumpServerConfig {
  baseUrl: string;
  accessKeyId: string;
  signingKey: string;
  orgId?: string;
  jobId: string;
  service?: string;
  environment?: string;
  action?: string;
  rollbackSha?: string;
  probeUrl: string;
  probeAuth?: string;
  targetDigests?: ReadonlyMap<string, string> | Record<string, string>;
  expectedArtifacts?: ReadonlyMap<string, string> | Record<string, string>;
  timeoutMs?: number;
  settleWaitMs?: number;
  pollIntervalMs?: number;
  fetch?: typeof fetch;
}

function mapLookup(source: ReadonlyMap<string, string> | Record<string, string> | undefined, key: string): string | undefined {
  if (!source) return undefined;
  if (source instanceof Map) return source.get(key);
  return Object.hasOwn(source, key) ? (source as Record<string, string>)[key] : undefined;
}

export class HttpJumpServerTransport implements JumpServerTransport {
  readonly #taskIds = new Map<string, string>();
  readonly #baseUrl: string;
  readonly #accessKeyId: string;
  readonly #signingKey: string;
  readonly #orgId: string;
  readonly #jobId: string;
  readonly #service: string;
  readonly #environment: string;
  readonly #action: string;
  readonly #rollbackSha?: string;
  readonly #probeUrl: string;
  readonly #probeAuth?: string;
  readonly #targetDigests?: ReadonlyMap<string, string> | Record<string, string>;
  readonly #expectedArtifacts?: ReadonlyMap<string, string> | Record<string, string>;
  readonly #timeoutMs: number;
  readonly #settleWaitMs: number;
  readonly #pollIntervalMs: number;
  readonly #fetch: typeof fetch;

  constructor(config: HttpJumpServerConfig) {
    this.#baseUrl = z.url().parse(config.baseUrl).replace(/\/+$/, '');
    this.#accessKeyId = z.string().trim().min(1).parse(config.accessKeyId);
    this.#signingKey = z.string().min(1).parse(config.signingKey);
    this.#orgId = config.orgId ?? DEFAULT_JMS_ORG;
    this.#jobId = z.uuid().parse(config.jobId);
    this.#service = config.service ?? 'orders';
    this.#environment = config.environment ?? 'prod';
    this.#action = config.action ?? 'wave-100';
    this.#rollbackSha = config.rollbackSha ? gitSha.parse(config.rollbackSha) : undefined;
    this.#probeUrl = z.url().parse(config.probeUrl);
    this.#probeAuth = config.probeAuth;
    this.#targetDigests = config.targetDigests;
    this.#expectedArtifacts = config.expectedArtifacts;
    this.#timeoutMs = z.int().positive().max(60_000).parse(config.timeoutMs ?? 15_000);
    this.#settleWaitMs = z.int().min(0).max(120_000).default(0).parse(config.settleWaitMs);
    this.#pollIntervalMs = z.int().min(100).max(10_000).default(1000).parse(config.pollIntervalMs);
    this.#fetch = config.fetch ?? globalThis.fetch;
  }

  async #jmsRequest(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = this.#timeoutMs) {
    const headers = signJumpServerHeaders({
      accessKeyId: this.#accessKeyId,
      signingKey: this.#signingKey,
      method,
      path,
      orgId: this.#orgId,
    });
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.#fetch(this.#baseUrl + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw Error('JUMPSERVER_HTTP_' + res.status);
    return res.json() as Promise<unknown>;
  }

  async execute(input: {
    externalKey: string;
    item: EffectEnvelope;
    context: ExecutionContext;
    gitSha: string;
    imageDigest: string;
  }) {
    const sha = gitSha.parse(input.gitSha);
    const digestRef = imageDigest.parse(input.imageDigest);
    const step = input.item.family === 'pointer.switch' && 'stepPercent' in input.item.payload
      ? `wave-${input.item.payload.stepPercent}` : this.#action;
    const rollback = input.item.family === 'pointer.switch'
      ? gitSha.parse(input.item.payload.recoveryAnchor) : this.#rollbackSha ?? sha;
    if (this.#rollbackSha && this.#rollbackSha !== rollback) throw Error('ROLLBACK_ANCHOR_MISMATCH');
    const payload = {
      job: this.#jobId,
      parameters: {
        jms_external_key: input.externalKey,
        jms_action: step,
        jms_fencing_epoch: String(input.context.fencingEpoch),
        jms_protection_epoch: String(input.context.protectionEpoch),
        jms_service: this.#service,
        jms_environment: this.#environment,
        jms_git_sha: sha,
        jms_image_digest: digestRef,
        jms_rollback_sha: rollback,
      },
    };
    const response = await this.#jmsRequest('POST', '/api/v1/ops/job-executions/', payload);
    const receipt = JumpServerExecutionReceipt.parse(response);
    if (receipt.taskId) this.#taskIds.set(input.externalKey, receipt.taskId);
    if (this.#settleWaitMs > 0) {
      const deadlineAt = Date.now() + this.#settleWaitMs;
      while (Date.now() < deadlineAt) {
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(this.#pollIntervalMs, deadlineAt - Date.now())));
        try {
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0) break;
          const reality = await this.readReality({ externalKey: input.externalKey, taskId: receipt.taskId,
            timeoutMs: Math.min(remaining, this.#timeoutMs),
            resourceScope: input.context.resourceScope, targetId: input.item.targetId });
          if (reality.state !== 'running' && reality.state !== 'absent') break;
        } catch {
          // The gateway independently checks reality after submission, including uncertain outcomes.
          break;
        }
      }
    }
    return receipt;
  }

  async rollback(input: { externalKey: string; gitSha: string; imageDigest: string; rollbackSha: string }) {
    const payload = {
      job: this.#jobId,
      parameters: {
        jms_external_key: input.externalKey,
        jms_action: 'rollback',
        jms_service: this.#service,
        jms_environment: this.#environment,
        jms_git_sha: gitSha.parse(input.gitSha),
        jms_image_digest: imageDigest.parse(input.imageDigest),
        jms_rollback_sha: gitSha.parse(input.rollbackSha),
      },
    };
    const response = await this.#jmsRequest('POST', '/api/v1/ops/job-executions/', payload);
    return JumpServerExecutionReceipt.parse(response);
  }

  async readReality(input: { externalKey: string; resourceScope: string; targetId: string;
    taskId?: string; timeoutMs?: number }): Promise<JumpServerReality> {
    const deadlineAt = Date.now() + (input.timeoutMs ?? this.#timeoutMs);
    const remaining = () => {
      const ms = Math.min(this.#timeoutMs, deadlineAt - Date.now());
      if (ms <= 0) throw Error('JUMPSERVER_TIMEOUT');
      return ms;
    };
    const path = '/api/v1/ops/job-executions/';
    const knownTaskId = input.taskId ?? this.#taskIds.get(input.externalKey);
    type Entry = z.infer<typeof executionEntrySchema>;
    const matches = (entry: Entry) => {
      const params = parseExecutionParameters(entry.parameters);
      return (params?.jms_external_key ?? params?.external_key) === input.externalKey;
    };
    let match: Entry | undefined;
    if (knownTaskId) {
      const exact = path + encodeURIComponent(z.uuid().parse(knownTaskId)) + '/';
      try {
        const entry = executionEntrySchema.parse(await this.#jmsRequest('GET', exact, undefined, remaining()));
        if (entry.id === knownTaskId && (entry.parameters === undefined || matches(entry))) match = entry;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'JUMPSERVER_HTTP_404') throw error;
      }
    }
    const limit = 50, maxPages = 5;
    for (let page = 0; !match && page < maxPages; page++) {
      const url = path + `?job=${encodeURIComponent(this.#jobId)}&limit=${limit}&offset=${page * limit}`;
      const raw = await this.#jmsRequest('GET', url, undefined, remaining());
      const list = z.union([z.array(executionEntrySchema),
        z.object({ results: z.array(executionEntrySchema), next: z.string().nullable().optional() })]).parse(raw);
      const entries = Array.isArray(list) ? list : list.results;
      match = entries.find(matches);
      if (entries.length < limit || (!Array.isArray(list) && list.next === null)) break;
    }
    const probe = await probeCanary(this.#probeUrl, {
      auth: this.#probeAuth, timeoutMs: Math.min(remaining(), 5000), fetch: this.#fetch,
    });
    remaining();
    const targetDigest = mapLookup(this.#targetDigests, input.externalKey);
    const expectedArtifact = mapLookup(this.#expectedArtifacts, input.externalKey);
    const artifactPresent = expectedArtifact !== undefined
      ? (probe.imageDigest === expectedArtifact ||
        (input.targetId.startsWith('artifact/') && probe.publishedDigests?.includes(expectedArtifact) === true))
      : probe.imageDigest !== undefined;
    const observedArtifact = artifactPresent ? (expectedArtifact ?? probe.imageDigest) : undefined;

    const observed = { externalKey: input.externalKey, gitSha: probe.gitSha, imageDigest: observedArtifact,
      ...(probe.stepPercent === undefined ? {} : { stepPercent: probe.stepPercent }) };
    if (!match) return { ...observed, state: 'absent' };

    const status = executionStatusValue(match);
    if (status === 'pending' || status === 'running' || match.is_finished === false)
      return { ...observed, state: 'running', targetDigest };

    if (status === 'success' || match.is_success === true) {
      if (!probe.ready || !observedArtifact) return { ...observed, state: 'running', targetDigest };
      return {
        ...observed, state: 'succeeded', targetDigest,
        evidenceDigest: digest({
          externalKey: input.externalKey,
          executionId: match.id,
          gitSha: probe.gitSha,
          stepPercent: probe.stepPercent,
          imageDigest: observedArtifact,
        }),
      };
    }

    return { ...observed, state: 'failed', targetDigest };
  }
}
