import { setTimeout as delay } from 'node:timers/promises';
import { logError } from '@detent/core';
import { z } from 'zod';
import type { ActionAck, NotifyAdapterFactory } from '../types.js';
import type { DingTalkClient } from './client.js';

const cardTopic = '/v1.0/card/instances/callback';
const botTopic = '/v1.0/im/bot/messages/get';
const subscriptions = [cardTopic, botTopic].map(topic => ({ type: 'CALLBACK', topic }));
const actionId = z.enum(['approve', 'reject', 'merge', 'waive_ocr', 'answer']);
const ticketKind = z.enum(['plan', 'tool_use', 'ask_user', 'mr_approval', 'mr_merge']);
const nonempty = z.string().trim().min(1);
const cardEvent = z.object({
  userId: nonempty.optional(), unionId: nonempty.optional(), userIdType: z.coerce.string().optional(), content: z.string(),
});
const button = z.object({ actionIds: z.array(z.string()).optional(), params: z.object({
  action: actionId.optional(), refKind: ticketKind, refKey: nonempty, input: z.enum(['none', 'required']),
  reason: z.string().nullish(), answer: z.string().nullish(),
}) });
const botEvent = z.object({
  senderStaffId: nonempty.optional(), senderUnionId: nonempty.optional(), unionId: nonempty.optional(),
  conversationType: z.string().optional(), sessionWebhook: z.string().optional(), text: z.object({ content: z.string() }).optional(),
});
const envelope = z.object({ type: z.string(), headers: z.object({ topic: z.string(), messageId: nonempty }).loose(), data: z.string() });

type Inbox = Parameters<NotifyAdapterFactory>[1];
type Socket = Pick<WebSocket, 'addEventListener' | 'removeEventListener' | 'send' | 'close' | 'readyState'>;

function actorIds(userId?: string, unionId?: string) {
  return { ...(userId && { user_id: userId }), ...(unionId && { union_id: unionId }) };
}

function cardReply(ack: ActionAck) {
  return { cardUpdateOptions: { updateCardDataByKey: true, updatePrivateDataByKey: true },
    userPrivateData: { cardParamMap: { feedback: ack.message } } };
}

export class DingTalkStream {
  private controller?: AbortController;
  private task?: Promise<void>;

  constructor(private readonly client: DingTalkClient, private readonly inbox: Inbox,
    private readonly socketFactory: (url: string) => Socket = url => new WebSocket(url)) {}

  start() {
    if (this.controller) return;
    this.controller = new AbortController();
    this.task = this.run(this.controller.signal);
  }

  async stop() {
    this.controller?.abort();
    await this.task;
    this.controller = undefined;
  }

  private async run(stop: AbortSignal) {
    let backoff = 1000;
    while (!stop.aborted) {
      let gatewayTicket: string | undefined;
      try {
        const { endpoint, ticket } = await this.client.openGatewayConnection(subscriptions, stop);
        if (stop.aborted) return;
        const url = new URL(endpoint);
        url.searchParams.set('ticket', ticket);
        gatewayTicket = ticket;
        const socket = this.socketFactory(url.href);
        const started = Date.now();
        await this.listen(socket, stop);
        if (Date.now() - started >= 60_000) backoff = 1000;
      } catch (error) {
        if (stop.aborted) return;
        logError('dingtalk-stream', error, gatewayTicket);
      }
      if (stop.aborted) return;
      try {
        await delay(backoff, undefined, { signal: stop });
      } catch (error) {
        if (stop.aborted) return;
        throw error;
      }
      backoff = Math.min(backoff * 2, 60_000);
    }
  }

  private listen(socket: Socket, stop: AbortSignal) {
    return new Promise<void>(done => {
      let idle: ReturnType<typeof setTimeout> | undefined;
      const touch = () => {
        clearTimeout(idle);
        idle = setTimeout(failed, 90_000);
      };
      const onMessage = (event: MessageEvent) => {
        touch();
        void this.handleFrame(socket, event.data).catch(error => { logError('dingtalk-frame', error); });
      };
      const finish = () => {
        clearTimeout(handshake);
        clearTimeout(idle);
        socket.removeEventListener('open', opened);
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('error', failed);
        socket.removeEventListener('close', finish);
        stop.removeEventListener('abort', finish);
        if (socket.readyState < 2) socket.close();
        done();
      };
      const failed = () => {
        logError('dingtalk-stream', 'WebSocket 连接失败或超时');
        finish();
      };
      const handshake = socket.readyState === 0 ? setTimeout(failed, 10_000) : undefined;
      const opened = () => {
        clearTimeout(handshake);
        touch();
      };
      socket.addEventListener('open', opened);
      socket.addEventListener('error', failed);
      socket.addEventListener('close', finish);
      socket.addEventListener('message', onMessage);
      stop.addEventListener('abort', finish, { once: true });
    });
  }

  private async handleFrame(socket: Socket, raw: string) {
    const { type, headers, data } = envelope.parse(JSON.parse(raw));
    if (type === 'SYSTEM') {
      if (headers.topic === 'ping' || headers.topic === 'disconnect') {
        socket.send(JSON.stringify({ code: 200, headers, message: 'OK', data }));
        if (headers.topic === 'disconnect') socket.close();
      }
      return;
    }
    if (type !== 'CALLBACK') return;
    let response: unknown = 'SUCCESS';
    let code = 200;
    try {
      if (headers.topic === cardTopic) response = cardReply(await this.onCard(JSON.parse(data)));
      if (headers.topic === botTopic) await this.onBot(JSON.parse(data));
    } catch (error) {
      logError('dingtalk-callback', error);
      code = 500;
      response = '回调处理失败';
    }
    // An in-flight callback belongs to the socket that delivered it.
    if (socket.readyState === 1) socket.send(JSON.stringify({ code, headers: { messageId: headers.messageId,
      contentType: 'application/json' }, message: code === 200 ? 'OK' : 'ERROR', data: JSON.stringify({ response }) }));
  }

  private async onCard(raw: unknown): Promise<ActionAck> {
    const event = cardEvent.parse(raw);
    const ids = event.userIdType === '2' ? actorIds(undefined, event.unionId ?? event.userId) : actorIds(event.userId, event.unionId);
    if (!Object.keys(ids).length) return { ok: false, message: '无法识别钉钉用户' };
    const { params, actionIds } = button.parse(JSON.parse(event.content).cardPrivateData);
    const action = actionId.parse(params.action ?? actionIds?.[0]);
    const reason = params.reason?.trim();
    if (params.input === 'required' && !reason) return { ok: false, message: '请先填写原因或回答' };
    const comment = (action === 'answer' && params.answer?.trim()) || reason || undefined;
    return this.inbox.onAction({ externalActorIds: ids, action, ticket: { kind: params.refKind, refKey: params.refKey }, comment });
  }

  private async onBot(raw: unknown) {
    const event = botEvent.parse(raw);
    if (event.conversationType === '2' || event.text?.content.trim() !== '/whoami' || !event.sessionWebhook) return;
    const ids = actorIds(event.senderStaffId, event.senderUnionId ?? event.unionId);
    const ack = await this.inbox.whoami(ids);
    await this.client.replySessionWebhook(event.sessionWebhook, ack.message);
  }
}
