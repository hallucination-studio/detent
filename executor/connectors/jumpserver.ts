import { observation, readEndpoint, type Limits } from './types.ts';
import { z } from 'zod';
import { fields, parameters } from './http.ts';
import type { Plan } from './target.ts';

export interface JumpServerConfig {
  baseUrl?: string;
  readToken?: string;
  readonlyAccount?: string;
  allowedAssets?: string[];
  blockedAssets?: string[];
  commands?: string[];
}

export class JumpServer {
  constructor(private readonly config: JumpServerConfig, private readonly limits: Limits) {}

  listAssets() { return this.read(); }
  inspectAsset(asset: string, command: string) { return this.read({ asset, command }); }

  private allowed(asset: string) {
    return /^[\w-]+$/.test(asset) && !!this.config.allowedAssets?.includes(asset) && !this.config.blockedAssets?.includes(asset);
  }

  private async read(input?: { asset: string; command: string }) {
    const { baseUrl, readToken, readonlyAccount, commands } = this.config;
    const source = input?.asset ?? 'assets';
    const missingLayers = Object.entries({ JUMPSERVER_BASE_URL: baseUrl, JUMPSERVER_READ_TOKEN: readToken,
      JUMPSERVER_READONLY_ACCOUNT: readonlyAccount }).filter(([, v]) => !v?.trim()).map(([k]) => k);
    if (missingLayers.length || !baseUrl || !readToken || !readonlyAccount)
      return observation('jumpserver', source, 'unconfigured', '只读入口尚未配齐', { missingLayers });
    if (input && (!this.allowed(input.asset) || !commands?.includes(input.command)))
      return observation('jumpserver', source, 'unauthorized', '资产或只读操作不在授权范围', { missingLayers: ['asset_rule'] });
    // The read-only gateway resolves exact operation names, never a shell interpolated here.
    const route = '/accounts/' + encodeURIComponent(readonlyAccount) + '/assets' +
      (input ? '/' + input.asset + '/read/' + encodeURIComponent(input.command) : '');
    try {
      const { data, truncated, status } = await readEndpoint(baseUrl, route, readToken, this.limits);
      if (status === 401 || status === 403) return observation('jumpserver', source, 'unauthorized', '只读身份被拒绝',
        { missingLayers: [status === 401 ? 'JUMPSERVER_READ_TOKEN' : 'JUMPSERVER_READONLY_ACCOUNT'] });
      if (status !== 200) throw Error('UPSTREAM');
      if (input) return observation('jumpserver', source, 'ok', '资产只读采样', { data, truncated, coverage: input.command });
      const assets = Array.isArray(data) ? data : (data as { results?: unknown })?.results;
      if (!Array.isArray(assets)) throw Error('INVALID_ASSETS');
      const ids = assets.map(item => typeof item === 'string' ? item : item?.id)
        .filter((id): id is string => typeof id === 'string' && this.allowed(id));
      return observation('jumpserver', source, 'ok', '当前可读资产', { data: { assets: ids, commands: commands ?? [] }, truncated });
    } catch { return observation('jumpserver', source, 'unavailable', '未能取得只读样本'); }
  }
}

export const template = z.strictObject({
  asset: z.string().regex(/^[\w-]{1,80}$/), action: z.string().regex(/^[\w-]{1,80}$/), fields,
});

export function assetPlan(policy: z.infer<typeof template>, input: unknown): Plan {
  const { asset, action } = policy;
  return { payload: { asset, action, parameters: parameters(policy.fields, input) }, units: 1,
    impact: '只在资产 ' + asset + ' 上执行一次登记动作 ' + action + '。' };
}
