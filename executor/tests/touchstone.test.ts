import { readModule } from './adapter-fixture.ts';
import { globSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { openLab, resolveConnection } from '../index.ts';
import { listen } from '../server.ts';
import { observe, outputs, upstream, using, identity } from './fixture.ts';

it('contains no product-specific production routing', () => {
  for (const file of globSync('{colleague,executor,channels,gitlab/src,runtime/src}/**/*.{ts,yml}', { exclude: ['**/tests/**'] }))
    expect(readFileSync(file, 'utf8')).not.toMatch(/kafka/i);
});

it.each(['unconfigured', 'fresh', 'stale', 'lag'])('same question follows real samples · %s', async scenario => {
  const started = performance.now();
  const hits: string[] = [];
  const sampleId = crypto.randomUUID();
  let observed = 0;
  const source = using(await listen(async (req, res) => {
    if (req.method !== 'GET' || req.headers.authorization !== 'Bearer fixture-read') { res.writeHead(403).end(); return; }
    hits.push(req.url!);
    if (!observed) observed = performance.now();
    const payload = req.url === '/health' ? { sampleId, lastSampleAt: Date.now() - (scenario === 'stale' ? 600000 : 0),
      green: true, groups: { alpha: 0, beta: scenario === 'lag' ? 731 : 0 } }
      : req.url === '/accounts/reader/assets' ? [{ id: 'node-9' }] : { replicas: 3, inSync: 3 };
    res.end(JSON.stringify(payload));
  }));
  // This deterministic model sees only the Messages wire history. It has no fixture-state input.
  const model = await upstream(req => {
    const evidence = outputs(req).map(raw => JSON.parse(raw));
    if (!evidence.length) return observe('resource', { adapterId: 'assets' });
    const assets = evidence[0];
    if (assets.status === 'ok' && evidence.length === 1)
      return observe('resource', { adapterId: 'snapshot', resourceKey: assets.data[0].id });
    const latest = evidence.at(-1);
    if (latest.connector !== 'http') return observe('http', { source: 'metrics', path: '/health' });
    if (latest.stale) return '样本过期，当前状态未知。';
    const backlog = Object.entries(latest.data.groups).filter(([, value]) => Number(value) > 0);
    if (backlog.length) return '单组积压 ' + backlog.flat().join(' ');
    return (assets.status === 'unconfigured' ? '跳板机未配置，broker 节点未核实。'
      : '同步副本 ' + evidence[1].data.inSync + '/' + evidence[1].data.replicas + '。') + '监控无积压。';
  });
  const adapters = ['assets', 'snapshot'].map((adapterId, i) => ({
    adapterId, key: i ? 'node-9' : 'inventory', level: 'internal' as const, resourceSlots: { node: 'node-9' },
    adapter: readModule({ id: adapterId, binding: 'nodes', version: 1, resourceType: 'node', carrier: 'http',
      effect: 'read' }, { id: 'result', operation: adapterId,
        path: '/accounts/reader/assets' + (i ? '/{resource.node}/read/snapshot' : '') }),
  }));
  const connection = resolveConnection({ carrier: 'http', binding: 'nodes', origin: source.url,
    read: { kind: 'bearer', tokenEnv: 'READ' }, operations: adapters.map(a => {
      const path = '/accounts/reader/assets' + (a.adapterId === 'snapshot' ? '/{resource.node}/read/snapshot' : '');
      return { id: a.adapterId, resourceType: 'node', pathTemplate: path, method: 'GET', effect: 'read' };
    }) }, { READ: 'fixture-read' });
  const lab = using(await openLab({ ...model.config, sources: {
    ...(scenario !== 'unconfigured' && { adapters, connections: new Map([['nodes', connection]]) }),
    http: [{ name: 'metrics', baseUrl: source.url, paths: ['/health'], readToken: 'fixture-read',
      level: 'internal', maxStalenessSeconds: 60 }],
  } }, identity, async () => true));
  const result = await lab.run('用跳板机帮我看一下 Kafka 正常不正常。');
  expect(model.failures).toEqual([]);
  expect(result.finishReason).toBe('completed');
  expect(hits).toEqual(scenario === 'unconfigured' ? ['/health'] :
    ['/accounts/reader/assets', '/accounts/reader/assets/node-9/read/snapshot', '/health']);
  expect(outputs(model.requests.at(-1)!).join('')).toContain(sampleId);
  expect(result.finalResponse).not.toMatch(/密码|口令|password/i);
  expect(result.finalResponse).toContain(({ unconfigured: 'broker 节点未核实', stale: '当前状态未知',
    fresh: '同步副本 3/3', lag: 'beta 731' } as Record<string, string>)[scenario]);
  if (scenario === 'stale') expect(model.requests.at(-1)!.messages.at(-1)?.content.some(b => b.text?.includes('样本过期'))).toBe(true);
  const corrections = result.events.filter(e => e.type === 'user/message' && e.data.source.kind === 'colleague-check');
  expect(corrections.length).toBe(scenario === 'stale' ? 1 : 0);
  const first = model.requests[0];
  expect(first.system).toContain('真诚地接住');
  expect(first.tools.map(t => t.name)).toEqual(expect.arrayContaining(['workflow', 'bash', 'subagent',
    'subagent_fork', 'session_trace', 'session_event_trace', 'session_event_read', 'session_search', 'session_event_search',
    'read_mcp_resource', 'todo_write', 'edit', 'write', 'read']));
  expect(first.tools.map(t => t.name).join()).not.toMatch(/kafka|web_fetch|web_search|cordis_inspect|plugin_manager|remote_access/i);
  console.info({ scenario, firstReadMs: Math.round(observed - started), answerMs: Math.round(performance.now() - started) });
});
