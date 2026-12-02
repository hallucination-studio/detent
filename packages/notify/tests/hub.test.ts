import { createPool } from 'mysql2/promise';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig, type InteractionAction, type InteractionEvent } from '@detent/core';
import { createNotifyExtension, toNotifyCard, type NotifyAdapterFactory, type NotifyCardIR } from '@detent/notify';
import { MemoryStore } from './memory-store.js';

const alice = { id: 'alice', gitlab: { username: 'a.gitlab' }, roles: ['reviewer'],
  channels: { chat: [{ user_id: 'a-1', union_id: 'union-a' }, 'a-2'], mail: 'a@mail' } };
const bob = { id: 'bob', gitlab: { username: 'b.gitlab' }, roles: ['reviewer'], channels: { chat: 'b', mail: 'b@mail' } };
const settings = {
  channels: { chat: { type: 'stream' }, mail: { type: 'mail' } },
  routes: { approval: { cc_groups: true }, mr_approval: { cc_groups: true }, notification: { recipients: ['user:bob'] } },
  projects: { 'apps/*': ['app'] }, default_groups: ['ops'],
  groups: { app: { chat: 'app-room', mail: 'app@list' }, ops: { chat: 'ops-room' } },
  mr_policy: { allow_prod_proxy_merge: false },
};
const opened = { type: 'interaction.opened', refKey: '18/2/abc', occurredAt: '2026-02-01T00:00:00Z',
  ticket: { kind: 'mr_merge', projectId: 18, projectPath: 'apps/web', mrIid: 2, headSha: 'abc', isProd: true },
  spec: { title: '发布变更', summary: '发布版本', recipientRefs: ['role:reviewer'], actions: [{ action: 'merge', confirmText: '授权生产合并' }] },
} as const satisfies InteractionEvent;
const resolved = { type: 'interaction.resolved', refKey: opened.refKey, ticket: opened.ticket,
  occurredAt: opened.occurredAt, resolution: { status: 'merged', source: 'GitLab', actorUsername: 'a.gitlab' } } as const;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(stop => stop()));
  vi.restoreAllMocks();
});

async function setup(options: { settings?: object; users?: object[]; store?: MemoryStore;
  dispatch?: (action: InteractionAction) => Promise<{ ok: boolean; message: string }> } = {}) {
  const files = { 'notify.json': JSON.stringify(options.settings ?? settings),
    'users.json': JSON.stringify({ version: 1, users: options.users ?? [alice, bob] }) };
  const store = options.store ?? new MemoryStore();
  const inboxes = new Map<string, Parameters<NotifyAdapterFactory>[1]>();
  const messages = new Map<string, NotifyCardIR>();
  const attempts: string[] = [];
  const faults = new Set<string>();
  const actions: InteractionAction[] = [];
  let beforeReceipt: (() => Promise<void>) | undefined;
  const factory: NotifyAdapterFactory = (config, inbox) => {
    inboxes.set(config.type, inbox);
    return {
      interactive: config.type === 'stream',
      async send(target, card) {
        attempts.push(target.externalTarget);
        if (faults.has(target.externalTarget)) throw Error('HTTP 503 server-password');
        const address = 'conversation/' + target.externalTarget;
        const id = '#' + messages.size;
        messages.set(address + id, card);
        await beforeReceipt?.();
        return { externalTarget: address, externalMessageId: id };
      },
      async update(target, receipt, card) {
        const key = target.externalTarget + receipt.externalMessageId;
        if (!messages.has(key) || faults.has(target.externalTarget)) throw Error('cannot update ' + key);
        messages.set(key, card);
      },
    };
  };
  const hub = createNotifyExtension({ store, adapters: { stream: factory, mail: factory } });
  const pool = createPool({}); // Lazy pool. The injected store does not open a connection.
  const stop = await hub.onReady({ pool, config: loadConfig({ DETENT_SECRET_TEST: 'server-password' }), report: error => { throw error; },
    gitlab: { getRepositoryFile: async (_project, path) => files[path as keyof typeof files] ?? null },
    dispatchInteraction: async action => {
      actions.push(action);
      return options.dispatch ? options.dispatch(action) : { ok: true, message: '已处理' };
    },
  });
  cleanups.push(async () => { await stop(); await pool.end(); });
  return { hub, files, store, messages, attempts, faults, actions, inboxes,
    delayReceipt(wait: () => Promise<void>) { beforeReceipt = wait; } };
}

it('honors category and default DM preferences, project groups and notification fan-out', async () => {
  const t = await setup({ users: [
    { ...alice, notify_preferences: { default: ['mail'], mr_approval: ['chat'] } },
    { ...bob, notify_preferences: { default: ['mail'] } },
  ] });
  await t.hub.onEvent(opened);
  expect(t.attempts.sort()).toEqual(['a-1', 'a-2', 'app-room', 'b@mail']);
  t.attempts.length = 0;
  await t.hub.onEvent({ type: 'notification.published', category: 'notification', eventId: 'build/1',
    projectPath: 'apps/web', occurredAt: opened.occurredAt, spec: { title: '构建完成' } });
  expect(t.attempts.sort()).toEqual(['app-room', 'app@list', 'b@mail']);
  t.attempts.length = 0;
  await t.hub.onEvent({ type: 'notification.published', category: 'alert', eventId: 'build/2',
    projectPath: 'ops/db', occurredAt: opened.occurredAt, spec: { title: '部署失败' } });
  expect(t.attempts).toEqual(['ops-room']);
});

it('prefers interactive targets and sends one read-only fallback per failed destination with a GitLab link', async () => {
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  const t = await setup({ settings: { ...settings, routes: { mr_approval: { channels: ['mail', 'chat'], fallback: ['mail'], cc_groups: true } } } });
  for (const address of ['a-1', 'a-2', 'app-room']) t.faults.add(address);
  await t.hub.onEvent(opened);
  expect(t.attempts.sort()).toEqual(['a-1', 'a-2', 'a@mail', 'app-room', 'app@list', 'b']);
  expect([...t.messages.values()].filter(card => card.plainText).map(card => card.plainText)).toEqual(Array(2).fill(
    '发布变更\n发布版本\nhttp://localhost:8080/apps/web/-/merge_requests/2'));
  expect(JSON.stringify(logs.mock.calls)).not.toContain('server-password');
});

it('reads identity and merge policy again on each callback and rejects inactive, missing, ambiguous and disabled bindings', async () => {
  const t = await setup();
  const inbox = t.inboxes.get('stream')!;
  const ids = { user_id: 'a-1', union_id: 'union-a' };
  const action = { ticket: { kind: 'mr_merge' as const, refKey: opened.refKey }, action: 'merge' as const, externalActorIds: ids };
  expect(await inbox.whoami(ids)).toMatchObject({ ok: true, message: expect.stringContaining('union_id=union-a') });
  expect((await inbox.onAction(action)).ok).toBe(true);
  expect(t.actions[0]).toMatchObject({ actorUsername: 'a.gitlab', source: 'chat', policy: { allowProdProxyMerge: false } });
  t.files['notify.json'] = JSON.stringify({ ...settings, mr_policy: { allow_prod_proxy_merge: true } });
  await inbox.onAction(action);
  expect(t.actions[1].policy?.allowProdProxyMerge).toBe(true);
  for (const [users, reason] of [
    [[], '未绑定'], [[{ ...alice, active: false }], '未绑定'], [[alice, { ...bob, channels: { chat: { union_id: 'union-a' } } }], '重复绑定'],
  ] as const) {
    t.files['users.json'] = JSON.stringify({ version: 1, users });
    expect(await inbox.onAction(action)).toMatchObject({ ok: false, message: expect.stringContaining(reason) });
  }
  t.files['users.json'] = JSON.stringify({ version: 1, users: [alice] });
  t.files['notify.json'] = JSON.stringify({ channels: {} });
  expect((await inbox.onAction(action)).ok).toBe(false);
  expect(t.actions).toHaveLength(2);
});

it('preserves action input and confirmation, suppressing only the production merge and preserving its link', () => {
  const spec = { ...opened.spec, url: { label: 'MR', href: 'https://git.example/apps/web/-/merge_requests/2' },
    actions: [{ action: 'reject', input: 'required' }, ...opened.spec.actions] } as const;
  const event = { ...opened, spec };
  const blocked = toNotifyCard(event, false, 'https://git.example');
  expect(blocked.actions).toEqual([{ action: 'reject', input: 'required' }]);
  expect(blocked.primaryUrl).toEqual(spec.url);
  expect(toNotifyCard(event, true, '').actions).toEqual(spec.actions);
  expect(toNotifyCard({ ...event, ticket: { ...opened.ticket, isProd: false } }, false, '').actions).toEqual(spec.actions);
});

it('updates every active DM and group receipt in place, retrying a failed update and isolating siblings with the same key', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const t = await setup();
  await t.hub.onEvent(opened);
  const original = [...t.messages.keys()];
  expect(original).toHaveLength(4);
  await t.hub.onEvent(opened);
  expect(t.messages.size).toBe(original.length);
  await t.hub.onEvent({ ...opened, ticket: { ...opened.ticket, kind: 'mr_approval' }, spec: { ...opened.spec, actions: [{ action: 'approve' }] } });
  t.faults.add('conversation/b');
  await t.hub.onEvent(resolved);
  expect([...t.store.cards.values()].filter(c => c.active)).toHaveLength(5);
  t.faults.clear();
  await t.hub.onEvent(resolved);
  expect(original.map(id => t.messages.get(id)?.finalState)).toEqual(Array(4).fill(resolved.resolution));
  expect([...t.messages.values()].filter(c => c.actions.length)).toHaveLength(4);
  expect(t.messages.size).toBe(8);
  expect([...t.store.cards.values()].filter(c => c.active).every(c => c.delivery.refKind === 'mr_approval')).toBe(true);
});

it('applies a callback decision from another pod to receipts that arrive after resolution', async () => {
  const enabled = { ...settings, mr_policy: { allow_prod_proxy_merge: true } };
  const sender = await setup({ settings: enabled });
  const receiver = await setup({ store: sender.store, settings: enabled, dispatch: async action => {
    await receiver.hub.onEvent({ ...resolved, resolution: { ...resolved.resolution, actorUsername: action.actorUsername, source: action.source } });
    return { ok: true, message: '已合并' };
  } });
  let release!: () => void;
  const wait = new Promise<void>(done => { release = done; });
  let entered!: () => void;
  const sending = new Promise<void>(done => { entered = done; });
  sender.delayReceipt(async () => { entered(); await wait; });
  const opening = sender.hub.onEvent(opened);
  await sending;
  const ack = await receiver.inboxes.get('stream')!.onAction({ action: 'merge', ticket: { kind: 'mr_merge', refKey: opened.refKey },
    externalActorIds: { user_id: 'a-1' } });
  release();
  await opening;
  expect(ack.ok).toBe(true);
  expect(sender.messages.size).toBe(4);
  expect([...sender.messages.values()].every(c => c.actions.length === 0 && c.finalState?.source === 'chat')).toBe(true);
  expect([...sender.store.cards.values()].some(c => c.active)).toBe(false);
});
