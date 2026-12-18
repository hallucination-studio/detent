import { plan } from '../connectors/registry.ts';
import { snapshot } from '../connectors/target.ts';
import type { Dispatch, Policy, Target } from '../index.ts';
import { digest } from '../seal.ts';
import { scratch } from './delivery-fixture.ts';
import { policy as base } from './hub-fixture.ts';

export function native(action: Policy['action'], send: typeof fetch) {
  const policy: Policy = { ...base, action };
  const options = { policy, fetch: send, stateDir: scratch(), signingKey: crypto.randomUUID(),
    baseUrl: 'https://api.example', readToken: 'reader-key', writeToken: 'writer-key' };
  async function request(t: Target, input: object = {}, fencingEpoch = 1): Promise<Dispatch> {
    const live = await t.read();
    const { target, resourceScope, operation } = policy;
    const { payload, units } = t.plan ? await t.plan(input, live) : plan(policy, input, live);
    return { target, resourceScope, operation, payload, units, authorizedAt: Date.now(), fencingEpoch,
      protectionEpoch: 0, expiresAt: new Date(Date.now() + 60000).toISOString(), expectedVersion: live.version,
      baselineDigest: snapshot(live), effectId: digest([resourceScope, target, operation, live.version, digest(payload)]) };
  }
  return { options, request };
}
