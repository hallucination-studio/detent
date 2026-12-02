import { logError, resolveSecretRef } from '@detent/core';
import { z } from 'zod';

const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
const names = z.array(name);
const categories = z.enum(['approval', 'mr_approval', 'ask_user', 'notification', 'alert']);
const route = z.strictObject({
  channels: names.optional(),
  cc_groups: z.union([z.boolean(), names]).optional(),
  recipients: z.array(z.string().min(1)).optional(),
  fallback: names.optional(),
});
const channel = z.object({ type: name }).catchall(z.json());
const document = z.strictObject({
  version: z.literal(1).optional(),
  channels: z.record(name, z.unknown()),
  routes: z.partialRecord(categories, route).default({}),
  // A logical group can have a different conversation ID on each channel.
  groups: z.record(name, z.record(name, z.string().min(1))).default({}),
  projects: z.record(z.string().min(1), names).default({}),
  default_groups: names.default([]),
  mr_policy: z.strictObject({ allow_prod_proxy_merge: z.boolean().optional() }).default({}),
});

export type NotifyCategory = z.infer<typeof categories>;
export type NotifyChannelConfig = z.infer<typeof channel>;
export type NotifyConfig = Omit<z.infer<typeof document>, 'channels'> & { channels: Record<string, NotifyChannelConfig> };

function expand(value: z.core.util.JSONType, secrets: Record<string, string>): z.core.util.JSONType {
  if (Array.isArray(value)) return value.map(item => expand(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (/(?:secret|password|token|webhook_url)$/i.test(key) && !(typeof item === 'string' && item.startsWith('$secret:'))) {
        throw Error('渠道凭据需要引用服务端密钥');
      }
      return [key, expand(item, secrets)];
    }));
  }
  if (typeof value !== 'string' || !value.startsWith('$secret:')) return value;
  const result = resolveSecretRef(value, secrets);
  if (!result.ok || !/^\$secret:[A-Z0-9_]+$/.test(value)) throw Error('渠道密钥引用无效或未配置');
  return result.value;
}

export function parseNotifyConfig(raw: string | null, secrets: Record<string, string>, env: NodeJS.ProcessEnv = process.env): NotifyConfig {
  const disabled: NotifyConfig = { channels: {}, groups: {}, routes: {}, projects: {}, default_groups: [], mr_policy: { allow_prod_proxy_merge: false } };
  if (raw === null) {
    const client_id = env.DINGTALK_CLIENT_ID?.trim(), client_secret = env.DINGTALK_CLIENT_SECRET?.trim();
    const card_template_id = env.DINGTALK_CARD_TEMPLATE_ID?.trim();
    if (!client_id || !client_secret || !card_template_id) return disabled;
    const group = env.DINGTALK_DEFAULT_GROUP?.trim();
    return { ...disabled, channels: { dingtalk: { type: 'dingtalk', client_id, client_secret, card_template_id } },
      groups: group ? { default: { dingtalk: group } } : {}, default_groups: group ? ['default'] : [], mr_policy: {} };
  }
  // Parser diagnostics can echo fragments of credentials, even for malformed JSON.
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    logError('notify-config', 'notify.json 不是有效 JSON，通知配置已禁用');
    return disabled;
  }
  const parsed = document.safeParse(input);
  if (!parsed.success) {
    logError('notify-config', 'notify.json 配置结构无效，通知配置已禁用');
    return disabled;
  }
  const channels: Record<string, NotifyChannelConfig> = Object.create(null);
  for (const [instance, options] of Object.entries(parsed.data.channels)) {
    const entry = channel.safeParse(options);
    if (!entry.success) {
      logError('notify-config', '渠道配置结构无效，已禁用 ' + instance, Object.values(secrets));
      continue;
    }
    try {
      channels[instance] = expand(entry.data, secrets) as NotifyChannelConfig;
    } catch (error) {
      logError('notify-config', error, Object.values(secrets), '已禁用 ' + instance);
    }
  }
  return { ...parsed.data, channels };
}
