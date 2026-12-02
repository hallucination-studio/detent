import { afterEach, expect, it, vi } from 'vitest';
import { parseNotifyConfig } from '@detent/notify';

afterEach(() => vi.restoreAllMocks());

it('expands server-side secret references and disables only a broken channel without logging credentials', () => {
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  const config = parseNotifyConfig(JSON.stringify({ channels: {
    chat: { type: 'stream', credentials: { client_secret: '$secret:CHAT' } },
    missing: { type: 'stream', client_secret: '$secret:MISSING' },
    typo: { type: 'stream', client_secret: '$secret:invalid' },
    unsafe: { type: 'stream', client_secret: 'raw-password' },
  } }), { CHAT: 'server-password' });
  expect(config.channels).toEqual({ chat: { type: 'stream', credentials: { client_secret: 'server-password' } } });
  expect(logs.mock.calls).toHaveLength(3);
  expect(JSON.stringify(logs.mock.calls)).not.toMatch(/raw-password|server-password/);
});

it('uses environment defaults only for a missing Hub file with complete credentials', () => {
  const env = { DINGTALK_CLIENT_ID: 'bot', DINGTALK_CLIENT_SECRET: 'key', DINGTALK_CARD_TEMPLATE_ID: 'template', DINGTALK_DEFAULT_GROUP: 'room' };
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(parseNotifyConfig(null, {}, env)).toMatchObject({
    channels: { dingtalk: { client_secret: 'key', card_template_id: 'template' } }, groups: { default: { dingtalk: 'room' } },
  });
  for (const raw of ['raw-password: [', '', '{"channels":{},"mr_policy":{"allow_prod_proxy_merge":"yes"}}']) {
    expect(parseNotifyConfig(raw, {}, env)).toMatchObject({ channels: {}, mr_policy: { allow_prod_proxy_merge: false } });
  }
  expect(logs.mock.calls).toHaveLength(3);
  expect(JSON.stringify(logs.mock.calls)).not.toContain('raw-password');
  expect(parseNotifyConfig(null, {}, { ...env, DINGTALK_CLIENT_SECRET: '' }).channels).toEqual({});
});
