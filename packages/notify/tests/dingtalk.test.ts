import { createPool } from 'mysql2/promise';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig, type InteractionAction } from '@detent/core';
import { createNotifyExtension, type DeliveryTarget } from '@detent/notify';
import template from '../templates/dingtalk-card.json' with { type: 'json' };
import { DingTalkAdapter } from '../src/adapters/dingtalk/adapter.js';
import { DingTalkClient } from '../src/adapters/dingtalk/client.js';
import { DingTalkWebhookAdapter } from '../src/adapters/dingtalk/webhook.js';
import { MemoryStore } from './memory-store.js';

const group: DeliveryTarget = { kind: 'group', channelType: 'dingtalk', channelInstance: 'chat', externalTarget: 'cid-7' };
const cardTopic = '/v1.0/card/instances/callback';
const botTopic = '/v1.0/im/bot/messages/get';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shares refreshes, renews five minutes early and retries a rejected token just once', async () => {
  vi.useFakeTimers();
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  let issued = 0;
  let reject = false;
  const attempts: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(init.signal).toBeInstanceOf(AbortSignal);
    if (url.endsWith('/oauth2/accessToken')) {
      expect(JSON.parse(String(init.body))).toEqual({ appKey: 'app', appSecret: 'app-secret' });
      return Response.json({ accessToken: 'access-' + ++issued, expireIn: 3600 });
    }
    const token = new Headers(init.headers).get('x-acs-dingtalk-access-token')!;
    attempts.push(token);
    return reject || token === 'access-2' ? new Response('expired ' + token + ' app-secret', { status: 401 }) : Response.json({ success: true });
  });
  const client = new DingTalkClient('app', 'app-secret');
  expect(await Promise.all([client.getAccessToken(), client.getAccessToken()])).toEqual(['access-1', 'access-1']);
  vi.advanceTimersByTime(3_299_999);
  expect(await client.getAccessToken()).toBe('access-1');
  vi.advanceTimersByTime(1);
  await Promise.all([client.updateCard('a', {}), client.updateCard('b', {})]);
  expect(issued).toBe(3);
  expect(attempts).toEqual(['access-2', 'access-2', 'access-3', 'access-3']);
  reject = true;
  await expect(client.updateCard('c', {})).rejects.toThrow('401: expired *** ***');
  expect(attempts.slice(4)).toEqual(['access-3', 'access-4']);
  expect(logs.mock.calls.flat().join()).not.toMatch(/access-\d|app-secret/);
});

class Socket extends EventTarget {
  static instances: Socket[] = [];
  readyState: WebSocket['readyState'] = 0;
  replies: { code: number; headers: { messageId: string }; data: string }[] = [];
  constructor(readonly url: string) {
    super();
    Socket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }
  send(frame: string) { this.replies.push(JSON.parse(frame)); }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  frame(topic: string, data: object, messageId: string, type = 'CALLBACK') {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, headers: { topic, messageId }, data: JSON.stringify(data) }) }));
  }
}

it('delivers DM and group cards, verifies a Stream actor, replies privately and updates both original receipts', async () => {
  Socket.instances = [];
  vi.stubGlobal('WebSocket', Socket);
  const cards = new Map<string, { address: string; params: Record<string, string> }>();
  const replies: string[] = [];
  let tickets = 0;
  vi.stubGlobal('fetch', async (url: string, req: RequestInit) => {
    const body = JSON.parse(String(req.body));
    expect(req.signal).toBeInstanceOf(AbortSignal);
    switch (new URL(url).pathname) {
      case '/v1.0/gateway/connections/open':
        expect(body.subscriptions.map((s: { topic: string }) => s.topic).sort()).toEqual([cardTopic, botTopic]);
        return Response.json({ endpoint: 'wss://gateway.test/connect?region=cn', ticket: 'ticket+' + ++tickets });
      case '/v1.0/oauth2/accessToken': return Response.json({ accessToken: 'access', expireIn: 7200 });
      case '/v1.0/card/instances/createAndDeliver': {
        const outTrackId = body.outTrackId;
        expect(body).toMatchObject({ cardTemplateId: 't.schema', callbackType: 'STREAM' });
        if (body.openSpaceId.includes('IM_GROUP')) expect(body.imGroupOpenDeliverModel.robotCode).toBe('app');
        else expect(body.imRobotOpenDeliverModel).toMatchObject({ spaceType: 'IM_ROBOT', robotCode: 'app' });
        cards.set(outTrackId, { address: body.openSpaceId, params: body.cardData.cardParamMap });
        return Response.json({ success: true, result: { outTrackId, deliverResults: [{ success: true }] } });
      }
      case '/v1.0/card/instances':
        expect(req.method).toBe('PUT');
        cards.get(body.outTrackId)!.params = body.cardData.cardParamMap;
        return Response.json({ success: true });
      case '/session':
        replies.push(body.text.content);
        return Response.json({ errcode: 0 });
      default: throw Error('Unexpected DingTalk endpoint');
    }
  });

  const store = new MemoryStore();
  const hub = createNotifyExtension({ store });
  const pool = createPool({});
  const settings = { channels: { chat: { type: 'dingtalk', client_id: 'app', client_secret: '$secret:APP', card_template_id: 't.schema' } },
    groups: { ops: { chat: 'cid-7' } }, default_groups: ['ops'], routes: { approval: { cc_groups: true } } };
  const people = { version: 1, users: [{ id: 'alice', gitlab: { username: 'alice' }, channels: { chat: { user_id: 'staff', union_id: 'union' } } }] };
  const received: InteractionAction[] = [];
  const ticket = { kind: 'plan', sessionId: 's', approvalId: 'p' } as const;
  const occurredAt = '2026-01-02T03:04:05Z';
  const stop = await hub.onReady({ pool, config: loadConfig({ DETENT_SECRET_APP: 'test-secret' }), report: e => { throw e; },
    gitlab: { getRepositoryFile: async (_id, path) => JSON.stringify(path === 'notify.json' ? settings : people) },
    dispatchInteraction: async action => {
      received.push(action);
      await hub.onEvent({ type: 'interaction.resolved', ticket, refKey: 'p', occurredAt,
        resolution: { status: 'rejected', source: action.source, actorUsername: action.actorUsername, comment: action.comment } });
      return { ok: true, message: '已处理' };
    },
  });
  try {
    await hub.onEvent({ type: 'interaction.opened', ticket, refKey: 'p', occurredAt, spec: {
      title: '变更', severity: 'warning', summary: '部署验证', facts: [['项目', 'web']], recipientRefs: ['user:alice'],
      url: { label: 'GitLab', href: 'https://git.test/issue' }, actions: [{ action: 'reject', input: 'required' }],
    } });
    expect([...cards.values()].map(c => c.address).sort()).toEqual(['dtv1.card//IM_GROUP.cid-7', 'dtv1.card//IM_ROBOT.staff']);
    const { params } = [...cards.values()][0];
    expect(params).toMatchObject({ facts: expect.stringContaining('web'), showReason: 'true', gitlabLink: expect.stringContaining('git.test') });
    const socket = Socket.instances[0];
    expect(new URL(socket.url).searchParams.get('ticket')).toBe('ticket+1');
    const button = JSON.parse(params.actions)[0];
    const click = async (id: string, reason: string, userId?: string) => {
      socket.frame(cardTopic, { userId, content: JSON.stringify({ cardPrivateData: { actionIds: [button.action],
        params: { refKey: params.refKey, refKind: params.refKind, input: button.input, reason, userId: 'staff' } } }) }, id);
      await vi.waitFor(() => expect(socket.replies.at(-1)?.headers.messageId).toBe(id));
      return JSON.parse(socket.replies.at(-1)!.data).response.userPrivateData.cardParamMap.feedback;
    };
    expect(await click('empty', '  ', 'staff')).toBe('请先填写原因或回答');
    expect(await click('forged', '理由')).toContain('无法识别');
    expect(received).toHaveLength(0);
    expect(await click('reject', ' 请补充验证 ', 'staff')).toBe('已处理');
    expect(received).toMatchObject([{ action: 'reject', actorUsername: 'alice', ticket: { kind: 'plan', refKey: 'p' }, comment: '请补充验证' }]);
    expect(cards.size).toBe(2);
    for (const { params: updated } of cards.values()) {
      expect(updated).toMatchObject({ actions: '[]', showReason: 'false', finalBanner: '已拒绝 · alice · chat · 请补充验证' });
    }
    socket.frame(botTopic, { senderStaffId: 'staff', senderUnionId: 'union', text: { content: ' /whoami ' }, sessionWebhook: 'https://robot.test/session' }, 'who');
    await vi.waitFor(() => expect(replies).toEqual(['user_id=staff，union_id=union · 已绑定 @alice']));
    socket.frame('ping', { opaque: 17 }, 'ping', 'SYSTEM');
    expect(socket.replies.at(-1)).toMatchObject({ code: 200, headers: { messageId: 'ping' }, data: '{"opaque":17}' });
    socket.frame('disconnect', {}, 'down', 'SYSTEM');
    expect(socket.readyState).toBe(3);
    await vi.waitFor(() => expect(Socket.instances).toHaveLength(2), { timeout: 3000 });
    const second = Socket.instances[1];
    expect(new URL(second.url).searchParams.get('ticket')).toBe('ticket+2');
    second.close();
    await new Promise<void>(resolve => setImmediate(resolve)); // Let the reconnect loop enter backoff.
  } finally {
    const beforeStop = performance.now();
    await stop();
    await pool.end();
    expect(performance.now() - beforeStop).toBeLessThan(1000);
  }
  expect(Socket.instances.every(s => s.readyState === 3)).toBe(true);
  expect(tickets).toBe(2);
});

it('submits a recommended answer through the imported template bindings and closes a live socket on stop', async () => {
  let sent: Record<string, string> = {};
  vi.stubGlobal('fetch', async (url: string, req: RequestInit) => {
    if (url.endsWith('/open')) return Response.json({ endpoint: 'wss://test.invalid/stream', ticket: 'ticket' });
    if (url.endsWith('/accessToken')) return Response.json({ accessToken: 'access', expireIn: 7200 });
    sent = JSON.parse(String(req.body)).cardData.cardParamMap;
    return Response.json({ result: { outTrackId: 'ask' } });
  });
  const answers: { comment?: string; externalActorIds: Readonly<Record<string, string>> }[] = [];
  let socket!: Socket;
  const adapter = new DingTalkAdapter({ type: 'dingtalk', client_id: 'bot', client_secret: 'secret', card_template_id: 't' }, {
    async onAction(action) { answers.push(action); return { ok: true, message: '已回答' }; },
    async whoami() { throw Error('Unexpected bot message'); },
  }, url => socket = new Socket(url));
  await adapter.start();
  try {
    await adapter.send(group, { title: '选择环境', ticket: { kind: 'ask_user', refKey: 'ask' },
      actions: [{ action: 'answer', input: 'required' }], options: [{ index: 2, label: '预发', recommended: true }] }, 'ask');
    const editor = JSON.parse(template.editorData);
    const loop = editor.schema.componentsTree[0].children.find((n: { componentName: string }) => n.componentName === 'Loop');
    const chosen = JSON.parse(sent[loop.props.listData.variable]).find((b: { label: string }) => b.label.includes('预发'));
    const bindings = loop.children[0].props.params as { name: string; variableType: string; variable: string }[];
    const params = Object.fromEntries(bindings.map(b => [b.name, b.variableType === 'loop' ? chosen[b.variable.split('.').at(-1)!]
      : b.variable === 'reason' ? '旧输入' : sent[b.variable]]));
    socket.frame(cardTopic, { userIdType: 2, userId: 'union-A', content: JSON.stringify({ cardPrivateData: { params } }) }, 'answer');
    await vi.waitFor(() => expect(socket.replies.at(-1)?.code).toBe(200));
    expect(answers).toMatchObject([{ ticket: { kind: 'ask_user', refKey: 'ask' }, action: 'answer',
      externalActorIds: { union_id: 'union-A' }, comment: '2' }]);
  } finally {
    await adapter.stop();
  }
  expect(socket.readyState).toBe(3);
});

it('signs a group Markdown post and redacts both the webhook and echoed credentials on HTTP errors', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  const webhook = 'https://robot.test/send?access_token=group-password';
  const secret = 'signing-key';
  const signed = new DingTalkWebhookAdapter({ type: 'dingtalk-webhook', webhook_url: webhook, secret });
  const statuses = [200, 403, 502];
  vi.stubGlobal('fetch', async (address: string, req: RequestInit) => {
    const url = new URL(address);
    expect(url.searchParams.get('timestamp')).toBe('1700000000000');
    expect(url.searchParams.get('sign')).toBe('afjNzF64bO6kLLrhdvSj4J9yjweDw8WP/z9f6Q3ihR4=');
    expect(req.signal).toBeInstanceOf(AbortSignal);
    const { markdown } = JSON.parse(String(req.body));
    expect(markdown.text).toBe('### 服务告警\n\n节点下线\n\n- **节点**：web\n\n[日志](https://git.test/job)');
    const status = statuses.shift()!;
    return status === 200 ? Response.json({ errcode: 0 }) : new Response('denied ' + [address, secret, 'group-password'].join(' '), { status });
  });
  const card = { title: '服务告警', summary: '节点下线', facts: [['节点', 'web']], primaryUrl: { label: '日志', href: 'https://git.test/job' }, actions: [] } as const;
  expect(await signed.send(group, card, 'd')).toEqual({ externalMessageId: 'd' });
  for (const status of [403, 502]) await expect(signed.send(group, card, 'd')).rejects.toThrow(status + ': denied *** *** ***');
  const report = logs.mock.calls.flat().join();
  expect(report).toMatch(/403.*502/);
  expect(report).not.toMatch(/group-password|signing-key|robot\.test|afjNzF/);
  await expect(new DingTalkClient('app', secret).replySessionWebhook('http://robot.test/session', 'who')).rejects.toThrow('HTTPS');
});
