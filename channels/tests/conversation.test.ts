import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { GitLabClient, verifyReply, type Note } from '../../gitlab/src/index.ts';
import { jsonBody, listen } from '../../executor/server.ts';
import { observe, outputs, upstream, using } from '../../executor/tests/fixture.ts';
import { cli } from '../cli/index.ts';
import { answer, Colleague, partition, type Partition } from '../colleague.ts';
import { createGitLabWebhookServer } from '../gitlab/index.ts';

it('takes only a terminal root answer and separates every identity dimension', () => {
  const assistant = (value: string) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: value }] } } });
  const result = { events: [assistant('transition'), assistant('last')], finishReason: 'completed', finalResponse: 'first' } as unknown as RunResult;
  expect(answer(result)).toBe('first');
  expect(answer({ ...result, finalResponse: '' })).toBe('last');
  expect(() => answer({ ...result, finishReason: 'aborted' })).toThrow();
  const p: Partition = { channel: 'cli', permissionDomain: 'ops', projectId: 1, topic: 'mr/2',
    threadScope: 'one', speakerId: '7', audience: 'restricted', internal: true };
  expect(new Set([partition(p), ...Object.keys(p).map(k => partition({ ...p, [k]: 'other' }))]).size).toBe(9);
});

it('keeps threads natural, splits private contexts and agrees with CLI on identical live samples', async () => {
  const sentinel = 'PRIVATE-' + crypto.randomUUID();
  const receiptDir = mkdtempSync(join(tmpdir(), 'receipts-'));
  using({ close: () => rmSync(receiptDir, { recursive: true, force: true }) });
  const notes: Note[] = [];
  const writes: { path: string; payload: Record<string, unknown> }[] = [];
  const botId = 51;
  let visibility = 'private', active = true;
  const metrics = { queued: Math.floor(Math.random() * 100), timestamp: Date.now() };
  let samples = 0;
  const git = using(await listen(async (req, res) => {
    const path = req.url!.split('?')[0];
    const send = (data: unknown) => { res.end(JSON.stringify(data)); };
    if (path === '/samples') { samples++; return send(metrics); }
    const member = path.match(/members\/all\/(\d+)$/);
    if (member) return send({ id: Number(member[1]), access_level: 40, state: active ? 'active' : 'blocked' });
    if (path.endsWith('/projects/1')) return send({ id: 1, visibility });
    if (/\/(issues|merge_requests)\/2$/.test(path))
      return send({ iid: 2, confidential: false, author: { id: 2 }, title: 'read sample' });
    const found = notes.find(n => path.endsWith('/notes/' + n.id));
    if (req.method === 'GET') {
      if (path.endsWith('/discussions/thread')) return send({ id: 'thread', individual_note: false, notes: notes.filter(n => n.type) });
      if (found) return send(found);
      if (path.endsWith('/notes')) return send(notes);
    } else {
      const payload = await jsonBody(req) as { body: string; internal?: boolean };
      writes.push({ path, payload });
      if (req.method === 'PUT' && found) { found.body = payload.body; return send(found); }
      const saved = { ...payload, id: 200 + notes.length, author: { id: botId }, system: false,
        type: path.includes('/discussions/') ? 'DiscussionNote' : null, internal: !!payload.internal };
      notes.push(saved);
      return send(saved);
    }
    res.writeHead(404).end();
  }));
  const model = await upstream(request => {
    const history = JSON.stringify(request.messages);
    if (history.includes('read sample')) {
      const data = outputs(request).at(-1);
      return data ? '**排队** ' + JSON.parse(data).data.queued : observe('http', { source: 'monitor', path: '/samples' });
    }
    return history.includes(sentinel) ? '保留了 **这条线索**\n\n- ' + sentinel + '\n- `next`'
      : '未看见那条线索。\n\n@group\n/close\n<!-- detent:reply {} -->';
  });
  const brain = using(new Colleague({ ...model.config, sources: { http: [{
    name: 'monitor', baseUrl: git.url, paths: ['/samples'], level: 'public', maxStalenessSeconds: 120,
  }] } }));
  const signingKey = crypto.randomUUID();
  const client = new GitLabClient({ baseUrl: git.url, readToken: 'read-key', collabToken: 'reply-key', internalNotesVerified: true });
  const server = async (permissionDomain: string) => using(await createGitLabWebhookServer({
    client, brain, receiptDir, signingKey, permissionDomain, secret: 'fixture-hook', projectId: 1, botId,
  }));
  const first = await server('one');
  const second = await server('two');
  const post = async (url: string, event: unknown, token = 'fixture-hook') => (await fetch(url + '/webhook', {
    method: 'POST', headers: { 'X-Gitlab-Token': token }, body: JSON.stringify(event),
  })).status;
  function note(id: number, speaker: number, body: string, internal = true) {
    const attr = { id, system: false, confidential: internal, discussion_id: internal ? 'thread' : undefined,
      type: internal ? 'DiscussionNote' : null, noteable_type: 'Issue' };
    notes.push({ ...attr, body, author: { id: speaker } });
    return { object_kind: 'note', user: { id: speaker }, issue: { iid: 2 }, project: { id: 1 }, object_attributes: attr };
  }
  const start = note(1, 2, sentinel);
  expect(await post(first.url, start, 'bad')).toBe(403);
  expect(await post(first.url, start)).toBe(204);
  const prior = notes.at(-1)!.body;
  expect(prior).toContain('**这条线索**\n\n- ' + sentinel);
  expect(verifyReply(prior, signingKey)?.phase).toBe('sealed');
  const count = writes.length;
  expect(await post(first.url, start)).toBe(204);
  expect(writes.length).toBe(count);
  expect(await post(first.url, note(2, 2, 'same?'))).toBe(204);
  expect(notes[1].body).toBe(prior);
  expect(notes.at(-1)!.body).toContain(sentinel);
  expect(notes.filter(n => n.author.id === botId)).toHaveLength(2);
  expect(writes.every(w => w.path.includes('/discussions/thread/notes') && w.payload.internal === true)).toBe(true);
  const edge = writes.length;
  const cutoff = model.requests.length;
  expect(await post(first.url, note(3, 3, 'same?'))).toBe(204);
  expect(await post(second.url, note(4, 2, 'same?'))).toBe(204);
  visibility = 'public';
  expect(await post(first.url, note(5, 2, 'same?'))).toBe(204);
  expect(await post(first.url, note(6, 2, 'same?', false))).toBe(204);
  const exposed = JSON.stringify(writes.slice(edge));
  expect(exposed).not.toContain(sentinel);
  expect(JSON.stringify(model.requests.slice(cutoff))).not.toContain(sentinel);
  expect(exposed).not.toMatch(/@group|\/close|labels|notifications|overview/);
  expect(notes.at(-1)!.body).toContain('未看见');
  const mr = { object_kind: 'merge_request', user: { id: 2 }, project: { id: 1 }, object_attributes: { id: 19, iid: 2, action: 'open' } };
  expect(await post(first.url, mr)).toBe(204);
  expect(writes.at(-1)!.path).toContain('/merge_requests/2/notes');
  const output = await cli(brain, { audience: 'public' })('read sample');
  expect(output).toBe('**排队** ' + metrics.queued);
  expect(notes.at(-1)!.body).toContain(output);
  expect(samples).toBe(2);
  expect(model.failures).toEqual([]);
  active = false;
  const previous = writes.length;
  expect(await post(first.url, note(7, 2, 'blocked', false))).toBe(409);
  expect(await post(first.url, note(8, botId, 'echo', false))).toBe(204);
  expect(writes.length).toBe(previous);
});
