import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { labProxy, withLabRoute } from '../run-live-open-delivery.js';
import { expect, it } from 'vitest';
import { evaluateRunPass, parseScenarioSelector } from '../live-score.js';

it('selects either historical scenario or the ordered pair and never silently runs zero cases', () => {
  expect(parseScenarioSelector()).toEqual(['323', '324']);
  for (const id of ['323', '324']) expect(parseScenarioSelector(id)).toEqual([id]);
  for (const id of ['', 'all', '323,324', ' 323', '325'])
    expect(() => parseScenarioSelector(id)).toThrow('INVALID_DETENT_LIVE_ONLY');
});

const good = { issueRef: '#323', completed: true, verificationPassed: true, execution: { exact: true },
  agentArchived: true, archiveValid: true, invocationObserved: false, hostRecovered: false,
  lines: new Set(['independent line']), trace: [], precedentReferences: 0 };

it('treats invocation as diagnostic and refuses host substitution or invalid archives', () => {
  expect(evaluateRunPass(good).passed).toBe(true);
  for (const change of [{ agentArchived: false, hostRecovered: true }, { archiveValid: false },
    { completed: false }, { execution: { exact: false } }, { verificationPassed: false }])
    expect(evaluateRunPass({ ...good, invocationObserved: true, ...change }).passed).toBe(false);
});

it('reports unevaluated standalone reuse and verifies a compact predecessor index in paired runs', () => {
  const second = { ...good, issueRef: '#324' };
  expect(evaluateRunPass(second)).toEqual({ passed: true, reuse: { evaluated: false, reason: 'NO_PRIOR_RUN' } });
  const paired = { ...second, previous: good.lines };
  expect(evaluateRunPass(paired).passed).toBe(false);
  const context = (summary: string) => [{ tool: 'read_task_context', result: { precedent_indexes: [{ issueRef: '#323', summary }] } }];
  expect(evaluateRunPass({ ...paired, trace: context('short') })).toMatchObject({
    passed: true, reuse: { evaluated: true, compactIndexPassed: true, sharedDistinctLines: 1 } });
  expect(evaluateRunPass({ ...paired, trace: context('过长'.repeat(600)) }).passed).toBe(false);
});

it('requires both proxy settings and publishes a private route only during the turn', async () => {
  const dir = realpathSync(mkdtempSync('/tmp/detent-route-'));
  try {
    const proxy = 'http://proxy.test:8080';
    const env = { DETENT_LAB_PROXY_URL: proxy + '/', DETENT_LAB_TURNS_DIR: dir };
    expect(labProxy({})).toBeUndefined();
    for (const partial of [{ DETENT_LAB_PROXY_URL: proxy }, { DETENT_LAB_TURNS_DIR: dir }])
      expect(() => labProxy(partial)).toThrow('LAB_PROXY_PAIR_REQUIRED');
    expect(labProxy({ ...env, BOT_MODEL_COMPAT: 'dashscope' })?.env.BOT_MODEL_COMPAT).toBe('dashscope');
    expect(labProxy({ ...env, DEEPSEEK_BASE_URL: 'https://dashscope.aliyuncs.com.invalid' })?.env.BOT_MODEL_COMPAT)
      .toBeUndefined();
    const config = labProxy({ ...env, DEEPSEEK_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1' });
    const endpoint = { url: 'http://127.0.0.1:4567/mcp', token: randomUUID(), binding: { exp: 1234 } };
    await expect(withLabRoute(config, endpoint, async (url, model) => {
      expect(model).toMatchObject({ BOT_MODEL_COMPAT: 'dashscope', DEEPSEEK_BASE_URL: proxy + '/v1' });
      const [file] = readdirSync(dir);
      expect(url).toBe(proxy + '/turn/' + file.slice(0, -5) + '/mcp');
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(join(dir, file), 'utf8'))).toEqual({ port: 4567, exp: 1234, pid: process.pid,
        auth: createHash('sha256').update('Bearer ' + endpoint.token).digest('hex') });
      throw Error('TURN_FAILED');
    })).rejects.toThrow('TURN_FAILED');
    expect(readdirSync(dir)).toEqual([]);
    await withLabRoute(config, endpoint, async () => undefined);
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
