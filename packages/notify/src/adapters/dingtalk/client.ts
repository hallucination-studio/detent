import { formatHttpError, logError } from '@detent/core';
import { z } from 'zod';
import type { DeliveryTarget } from '../types.js';

const api = 'https://api.dingtalk.com/v1.0';
const nonempty = z.string().min(1);
const tokenResponse = z.object({ accessToken: nonempty, expireIn: z.number().positive() });
const gateway = z.object({ endpoint: z.url({ protocol: /^wss$/ }), ticket: nonempty });
const delivered = z.object({ result: z.object({ outTrackId: nonempty,
  deliverResults: z.array(z.object({ success: z.boolean() })).optional() }) });

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function request(url: string, method: string, body: object, secrets: string[], token?: string, stop?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  let response: Response | undefined;
  let detail: string;
  try {
    response = await fetch(url, { method, redirect: 'error', signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
      headers: { 'content-type': 'application/json', accept: 'application/json',
        ...(token && { 'x-acs-dingtalk-access-token': token }) }, body: JSON.stringify(body) });
    detail = await response.text();
  } catch (error) {
    if (stop?.aborted) throw stop.reason;
    throw Error(logError('dingtalk-http', error, secrets, response && 'DingTalk HTTP ' + response.status));
  }
  if (!response.ok) {
    const message = formatHttpError('DingTalk', response.status, detail, secrets);
    throw new HttpError(response.status, logError('dingtalk-http', message, secrets));
  }
  // Some update endpoints return an empty success response.
  let data;
  try {
    data = detail ? JSON.parse(detail) : {};
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // A JSON parser diagnostic can include a partial credential from the body.
    throw Error(logError('dingtalk-http', 'DingTalk HTTP ' + response.status + ' 返回了无效 JSON'));
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('钉钉响应需要 JSON 对象');
  if (data.success === false || (data.errcode !== undefined && data.errcode !== 0)) {
    throw Error(logError('dingtalk-api', formatHttpError('DingTalk', response.status, detail, secrets), secrets));
  }
  return data as unknown;
}

export function httpsWebhook(value: string) {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password) throw Error('钉钉 Webhook 需要 HTTPS URL');
  return url;
}

export function postWebhook(url: URL, body: object, secrets: string[]) {
  return request(url.href, 'POST', body, [url.href, ...url.searchParams.values(), ...secrets]);
}

export class DingTalkClient {
  private token?: { value: string; refreshAt: number };
  private refreshing?: Promise<string>;

  constructor(private readonly clientId: string, private readonly clientSecret: string) {}

  getAccessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.refreshAt) return Promise.resolve(this.token.value);
    this.refreshing ??= this.refreshToken().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async refreshToken() {
    const raw = await request(api + '/oauth2/accessToken', 'POST', { appKey: this.clientId, appSecret: this.clientSecret }, [this.clientSecret]);
    const { accessToken, expireIn } = tokenResponse.parse(raw);
    this.token = { value: accessToken, refreshAt: Date.now() + (expireIn - 300) * 1000 };
    return accessToken;
  }

  async openGatewayConnection(subscriptions: { type: string; topic: string }[], stop?: AbortSignal) {
    return gateway.parse(await request(api + '/gateway/connections/open', 'POST', {
      clientId: this.clientId, clientSecret: this.clientSecret, ua: 'detent-notify', subscriptions,
    }, [this.clientSecret], undefined, stop));
  }

  private async cardRequest(path: string, method: string, body: object, retry = true): Promise<unknown> {
    const token = await this.getAccessToken();
    try {
      return await request(api + path, method, body, [this.clientSecret, token], token);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
      // A late 401 for an old token must not evict a concurrent refresh.
      if (this.token?.value === token) this.token = undefined;
      if (!retry) throw error;
      return this.cardRequest(path, method, body, false);
    }
  }

  async createAndDeliverCard(cardTemplateId: string, target: DeliveryTarget, outTrackId: string, cardParamMap: Record<string, string>) {
    const group = target.kind === 'group';
    const raw = await this.cardRequest('/card/instances/createAndDeliver', 'POST', {
      cardTemplateId, outTrackId, callbackType: 'STREAM', userIdType: 1, cardData: { cardParamMap },
      openSpaceId: 'dtv1.card//' + (group ? 'IM_GROUP.' : 'IM_ROBOT.') + target.externalTarget,
      ...(group ? { imGroupOpenSpaceModel: { supportForward: false }, imGroupOpenDeliverModel: { robotCode: this.clientId } }
        : { imRobotOpenSpaceModel: { supportForward: false }, imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode: this.clientId } }),
    });
    const { result } = delivered.parse(raw);
    if (result.deliverResults?.some(d => !d.success)) throw Error('钉钉卡片投递失败');
    return result.outTrackId;
  }

  async updateCard(outTrackId: string, cardParamMap: Record<string, string>) {
    await this.cardRequest('/card/instances', 'PUT', { outTrackId, cardData: { cardParamMap } });
  }

  async replySessionWebhook(webhookUrl: string, text: string) {
    await postWebhook(httpsWebhook(webhookUrl), { msgtype: 'text', text: { content: text } }, [this.clientSecret, webhookUrl]);
  }
}
