import { isSocketReset } from '../socket-reset.js';
import { z } from 'zod';
import { configuredSecrets, formatHttpError, logError, redactGitUrl, scrubJson } from '../gitlab/redact.js';
import type { AppConfig } from '../config.js';

export type JevProvider = AppConfig['jevProvider'];
type Provider = Exclude<JevProvider, 'off'>;

export type DecisionQuestion =
  | { type: 'choice'; instructions?: string; criteria: Record<string, string> }
  | { type: 'noul'; instructions?: string; criteria?: { true: string; false: string } }
  | { type: 'score'; instructions?: string; criteria: string[] };

const probability = z.number().finite().min(0).max(1);
const confidence = { confidence: probability.optional(), probabilities: z.record(z.string(), probability).optional() };
const response = z.object({
  answers: z.record(z.string(), z.discriminatedUnion('type', [
    z.object({ type: z.literal('choice'), choice: z.string().trim().min(1), ...confidence }),
    z.object({ type: z.literal('noul'), noul: probability }),
    z.object({ type: z.literal('score'), score: z.number().finite().nonnegative(), ...confidence }),
  ])),
});
export type DecisionAnswer = z.infer<typeof response>['answers'][string];
export interface DecisionClient {
  readonly provider: Provider;
  decide(state: string | Record<string, unknown>, questions: Record<string, DecisionQuestion>, signal?: AbortSignal): Promise<Record<string, DecisionAnswer>>;
}

export function resolveJevEndpoint(provider: Provider, baseUrl: string) {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, '');
  let suffix = '/v1/systemone';
  if (path.endsWith('/systemone')) suffix = '';
  else if (path.endsWith('/v1')) suffix = '/systemone';
  else if (provider === 'bailian' && !path.endsWith('/compatible-mode')) suffix = '/compatible-mode/v1/systemone';
  url.pathname = path + suffix;
  return url.href;
}

class HttpJevDecisionClient implements DecisionClient {
  readonly #secrets: string[];
  private readonly endpoint: string;
  readonly #apiKey?: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  constructor(readonly provider: Provider, config: AppConfig, private http: typeof fetch) {
    if (!config.jevBaseUrl || !config.jevModel) throw Error('Missing System One endpoint or model');
    this.#secrets = configuredSecrets(config);
    this.#apiKey = config.jevApiKey;
    this.model = config.jevModel;
    this.timeoutMs = config.jevTimeoutMs;
    this.endpoint = resolveJevEndpoint(provider, config.jevBaseUrl);
  }

  async decide(state: string | Record<string, unknown>, questions: Record<string, DecisionQuestion>, caller?: AbortSignal) {
    const start = Date.now();
    const count = Object.keys(questions).length;
    const body = JSON.stringify(scrubJson({ model: this.model, state, questions }, value => redactGitUrl(value, this.#secrets)));
    for (let attempt = 1; ; attempt++) {
      const attemptStart = Date.now();
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
      let res: Response | undefined;
      let detail: string;
      try {
        signal.throwIfAborted();
        res = await this.http(this.endpoint, {
          method: 'POST', redirect: 'error', signal, body,
          headers: { 'Content-Type': 'application/json', ...(this.#apiKey && { Authorization: 'Bearer ' + this.#apiKey }) },
        });
        if (res.ok) {
          const { answers } = response.parse(await res.json());
          for (const [id, question] of Object.entries(questions)) {
            const answer = answers[id];
            if (answer?.type !== question.type) throw Error('Missing or invalid answer type for ' + id);
            if (answer.type === 'choice' && question.type === 'choice' && !Object.hasOwn(question.criteria, answer.choice))
              throw Error('Unexpected choice for ' + id);
          }
          signal.throwIfAborted();
          console.info('[detent:jev] ' + redactGitUrl(JSON.stringify({ event: 'success', questions: count, attempts: attempt,
            elapsedMs: Date.now() - start, attemptMs: Date.now() - attemptStart }), this.#secrets));
          return answers;
        }
        const errorBody = await res.text().catch(error => logError('jev', error, this.#secrets));
        logError('jev', 'Jev HTTP ' + res.status, this.#secrets, errorBody);
        detail = formatHttpError('Jev', res.status, errorBody, this.#secrets);
      } catch (error) {
        const timedOut = timeout.aborted || error instanceof Error && error.name === 'TimeoutError';
        if (!caller?.aborted && attempt === 1 && (timedOut || !res && isSocketReset(error))) {
          logError('jev', JSON.stringify({ event: 'retry', reason: timedOut ? 'timeout' : 'socket_reset',
            questions: count, attempt, elapsedMs: Date.now() - attemptStart }), this.#secrets);
          continue;
        }
        detail = logError('jev', caller?.aborted ? 'Caller aborted' : error, this.#secrets);
      }
      throw Error('System One decision unavailable or invalid: ' + detail);
    }
  }
}

export function createDecisionClient(config: AppConfig, http: typeof fetch = fetch): DecisionClient | undefined {
  if (config.jevProvider === 'off') return undefined;
  return new HttpJevDecisionClient(config.jevProvider, config, http);
}
