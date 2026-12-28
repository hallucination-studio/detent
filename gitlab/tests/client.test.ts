import { expect, it, vi } from 'vitest';
import { GitLabClient, isGitLabTransientError, NotSent, redactOutbound, redactSecretsOnly, type GitLabOptions, type Topic } from '../src/index.js';

const options = { baseUrl: 'https://git.example/api/v4/', readToken: 'read-secret', collabToken: 'post-secret' };
const issue = { kind: 'issue', iid: 7 } as const;
it('requires explicit note visibility before writing', async () => {
  const { client, send } = fixture({ internalNotesVerified: true });
  async function check(flags: object, internal: boolean) {
    send.mockResolvedValueOnce(Response.json({ id: 4, visibility: 'public' }))
      .mockResolvedValueOnce(Response.json({ iid: 7, confidential: false }))
      .mockResolvedValueOnce(Response.json({ id: 1, system: false, author: { id: 2 }, ...flags }));
    return (await client.resolveWriteAudience(4, issue, { sourceNoteId: 1, speakerId: 2, internal })).verified;
  }
  expect(await check({}, false)).toBe(false);
  expect(await check({ internal: false }, false)).toBe(true);
  expect(await check({ system: true }, false)).toBe(false);
  expect(await check({}, true)).toBe(false);
  expect(await check({ confidential: true }, true)).toBe(true);
  expect(await check({ internal: true }, false)).toBe(false);
});

function fixture(overrides: Partial<GitLabOptions> = {}) {
  const send = vi.fn<typeof fetch>(async () => Response.json({ iid: 7 }));
  return { send, client: new GitLabClient({ ...options, ...overrides, fetch: send }) };
}

it('distinguishes recognized transport failures from access, validation and generic errors', () => {
  for (const error of [{ code: 'GITLAB_TRANSIENT' }, Error('GITLAB_TRANSIENT'), Error('GITLAB_CONNECT_FAILED'), Error('GITLAB_HTTP_429'),
    Error('GITLAB_HTTP_599'), new DOMException('stopped', 'AbortError'), { code: 'ECONNRESET' },
    new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } })])
    expect(isGitLabTransientError(error)).toBe(true);
  for (const code of ['GITLAB_HTTP_401', 'GITLAB_HTTP_403', 'GITLAB_HTTP_404', 'GITLAB_HTTP_600',
    'UNKNOWN_TOPIC', 'SOURCE_MISMATCH', 'THREAD_MISMATCH', 'offline'])
    expect(isGitLabTransientError(Error(code))).toBe(false);
});

const transient = ['503', '429', 'TimeoutError', 'ECONNRESET'] as const;
async function fail(kind: typeof transient[number]) {
  if (kind === 'TimeoutError') throw new DOMException('timed out', kind);
  if (kind === 'ECONNRESET') throw new TypeError('fetch failed', { cause: { code: kind } });
  return new Response('temporary', { status: Number(kind) });
}

it.each(transient)('retries GETs after %s with the read token and a fresh deadline', async kind => {
  const { client, send } = fixture({ readRetryDelaysMs: [1, 1] });
  const member = { id: 3, state: 'active', access_level: 40 };
  const item = { iid: 7, confidential: false };
  const project = { id: 4, visibility: 'private' };
  const cancel = vi.fn();
  send.mockImplementationOnce(() => fail(kind)).mockResolvedValueOnce(Response.json(item))
    .mockImplementationOnce(() => fail(kind)).mockResolvedValueOnce(Response.json(member))
    .mockResolvedValueOnce(Response.json(project)).mockImplementationOnce(() => fail(kind)).mockResolvedValueOnce(Response.json(item))
    .mockResolvedValueOnce(Response.json(member))
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ...member, bot: false }));
  expect(await client.getIssue(4, 7)).toEqual(item);
  expect(await client.checkSpeakerAccess(4, 3)).toBe(true);
  expect(await client.resolveWriteAudience(4, issue)).toEqual({ verified: true, level: 'confidential', internal: false });
  expect(await client.humanMember(4, 3)).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledTimes(10);
  expect(send.mock.calls[9][0]).toBe('https://git.example/api/v4/users/3');
  expect(new Set(send.mock.calls.map(([, init]) => init?.signal)).size).toBe(10);
  for (const [, init] of send.mock.calls)
    expect(init).toMatchObject({ method: 'GET', headers: { 'PRIVATE-TOKEN': options.readToken } });
});

it.each(transient)('fails closed on persistent %s and surfaces retryable verification failures', async kind => {
  const { client, send } = fixture({ readRetryDelaysMs: [1, 1] });
  send.mockImplementation(() => fail(kind));
  await expect(client.checkSpeakerAccess(4, 3, 20, { throwOnTransient: true })).rejects.toMatchObject({
    code: 'GITLAB_TRANSIENT', message: 'GITLAB_TRANSIENT',
  });
  expect(send).toHaveBeenCalledTimes(3);
  expect(await client.checkSpeakerAccess(4, 3)).toBe(false);
  send.mockResolvedValueOnce(Response.json({ id: 4, visibility: 'public' }));
  expect(await client.resolveWriteAudience(4, issue)).toEqual({ verified: false, reason: 'GITLAB_TRANSIENT' });
  send.mockResolvedValueOnce(Response.json({ id: 3, state: 'active', access_level: 40 }));
  await expect(client.humanMember(4, 3)).rejects.toMatchObject({
    code: 'GITLAB_TRANSIENT', message: 'GITLAB_TRANSIENT',
  });
  expect(send).toHaveBeenCalledTimes(14);
});

it.each([401, 403, 404])('never retries HTTP %i or grants access after a permanent failure', async status => {
  const { client, send } = fixture({ readRetryDelaysMs: [1] });
  send.mockImplementation(async () => new Response(null, { status }));
  expect(await client.checkSpeakerAccess(4, 3, 20, { throwOnTransient: true })).toBe(false);
  expect(await client.resolveWriteAudience(4, issue)).toEqual({ verified: false, reason: 'AUDIENCE_UNKNOWN' });
  send.mockResolvedValueOnce(Response.json({ id: 3, state: 'active', access_level: 40 }));
  expect(await client.humanMember(4, 3)).toBe(false);
  expect(send).toHaveBeenCalledTimes(5);
});

it.each(transient)('never retries POST or PUT after %s', async kind => {
  const { client, send } = fixture({ readRetryDelaysMs: [1, 1] });
  send.mockImplementation(() => fail(kind));
  await expect(client.createNote(4, issue, 'answer')).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
  await expect(client.updateNote(4, issue, 2, 'answer')).rejects.toThrow();
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'PUT']);
});

it('marks a pre-connect write failure as not sent without retrying', async () => {
  const { client, send } = fixture();
  send.mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }));
  await expect(client.createNote(4, issue, 'answer')).rejects.toEqual(new NotSent('GITLAB_CONNECT_FAILED'));
  expect(send).toHaveBeenCalledOnce();
});

it('reads issues and MRs with only the read credential and refuses redirects', async () => {
  const { client, send } = fixture({ baseUrl: 'https://git.example' });
  await client.getIssue(4, 7);
  await client.getMergeRequest(4, 8);
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    'https://git.example/api/v4/projects/4/issues/7', 'https://git.example/api/v4/projects/4/merge_requests/8',
  ]);
  for (const [, init] of send.mock.calls)
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { 'PRIVATE-TOKEN': options.readToken } });
});

it.each([['issue', 'issues'], ['mr', 'merge_requests']] as const)('keeps %s replies in place and cleans every write',
  async (kind, resource) => {
    const { client, send } = fixture();
    const topic: Topic = { kind, iid: 7 };
    const body = '复现了\n\nread-secret post-secret\r\n  /close';
    await expect(client.createNote(4, topic, body)).rejects.toThrow('UNSAFE_REPLY');
    const safe = redactOutbound(body, [options.readToken, options.collabToken], true);
    await client.createNote(4, topic, safe);
    await client.createDiscussion(4, topic, safe);
    await client.replyDiscussion(4, topic, 'a-2', safe);
    const base = 'https://git.example/api/v4/projects/4/' + resource + '/7';
    expect(send.mock.calls.map(([url]) => url)).toEqual([base + '/notes', base + '/discussions', base + '/discussions/a-2/notes']);
    for (const [, init] of send.mock.calls) {
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'PRIVATE-TOKEN': options.collabToken } });
      expect(JSON.parse(String(init?.body))).toEqual({ body: '复现了\n\n[redacted] [redacted]\r\n  &#47;close' });
    }
  });

it('rejects invalid paths and missing credentials before transport', async () => {
  const { client, send } = fixture({ collabToken: '' });
  expect(() => client.replyDiscussion(4, issue, '../x', 'ok')).toThrow();
  expect(() => client.getMergeRequest(4, 0)).toThrow();
  await expect(client.getIssue(-1, 1)).rejects.toThrow();
  await expect(client.createNote(4, issue, 'ok')).rejects.toThrow('MISSING_GITLAB_CREDENTIAL');
  expect(send).not.toHaveBeenCalled();
});

it('requires the active, unexpired member and fails closed on transport errors', async () => {
  const { client, send } = fixture();
  const member = { id: 3, access_level: 30, state: 'active', expires_at: null };
  send.mockResolvedValueOnce(Response.json(member));
  expect(await client.checkSpeakerAccess(4, 3)).toBe(true);
  expect(send.mock.calls[0][0]).toMatch(/\/projects\/4\/members\/all\/3$/);
  for (const patch of [{ id: 4 }, { access_level: 10 }, { state: 'blocked' }, { expires_at: '2001-01-01' }, { expires_at: 'bad' }]) {
    send.mockResolvedValueOnce(Response.json({ ...member, ...patch }));
    expect(await client.checkSpeakerAccess(4, 3)).toBe(false);
  }
  send.mockRejectedValueOnce(Error('offline'));
  expect(await client.checkSpeakerAccess(4, 3)).toBe(false);
});

it('keeps human approval at Maintainer unless a valid minimum is configured', async () => {
  const { client, send } = fixture();
  const member = { id: 3, state: 'active', bot: false, access_level: 30 };
  send.mockResolvedValueOnce(Response.json(member)).mockResolvedValueOnce(Response.json(member))
    .mockResolvedValueOnce(Response.json({ ...member, access_level: 20 }))
    .mockResolvedValueOnce(Response.json({ ...member, bot: true }));
  expect(await client.humanMember(4, 3)).toBe(false);
  expect(await client.humanMember(4, 3, 30)).toBe(true);
  expect(await client.humanMember(4, 3, 30)).toBe(false);
  expect(await client.humanMember(4, 3, 30)).toBe(false);
  for (const invalid of [29, 51, 30.5, NaN]) await expect(client.humanMember(4, 3, invalid)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(4);
});

it('caps the verified write audience by project and topic and refuses uncertain evidence', async () => {
  const { client, send } = fixture({ projectClassifications: { 5: 'internal' } });
  const project = { id: 4, visibility: 'private' };
  const item = { iid: 7, confidential: true };
  function respond(p: object, t: object) {
    send.mockResolvedValueOnce(Response.json(p)).mockResolvedValueOnce(Response.json(t));
  }
  respond(project, item);
  expect(await client.resolveWriteAudience(4, issue)).toEqual({ verified: true, level: 'restricted', internal: false });
  respond(project, item);
  expect(await client.resolveWriteAudience(4, { kind: 'mr', iid: 7 })).toEqual({
    verified: true, level: 'confidential', internal: false,
  });
  respond({ ...project, id: 5 }, item);
  expect(await client.resolveWriteAudience(5, issue)).toEqual({ verified: true, level: 'internal', internal: false });
  const unknown = { verified: false, reason: 'AUDIENCE_UNKNOWN' };
  for (const [p, t] of [[project, {}], [project, { ...item, iid: 8 }], [{ ...project, id: 5 }, item], [{}, item]]) {
    respond(p, t);
    expect(await client.resolveWriteAudience(4, issue)).toEqual(unknown);
  }
  send.mockResolvedValueOnce(new Response('sensitive', { status: 403 })).mockResolvedValueOnce(Response.json(item));
  expect(await client.resolveWriteAudience(4, issue)).toEqual(unknown);
});

it('removes common credentials, internal addresses and local paths', () => {
  const text = 'glpat-foo sk-foo Bearer foo https://user:foo@example.org/?key=foo 10.1.2.3 /Users/dev/file';
  expect(redactOutbound(text)).toBe('[redacted] [redacted] [redacted] https://[redacted]@example.org/?key=[redacted] [private] [workspace]');
});

it('scrubs credentials without hiding host, network or filesystem context', () => {
  const context = '/etc/order-api/runtime.conf 192.168.242.116 app.internal /Users/dev/x ::1';
  const secrets = ['custom-value', 'glpat-example', 'sk-example', 'Bearer example', 'DB_PASSWORD="example with spaces"',
    'API_KEY=example', 'BOT_TURN_TOKEN: example', 'eyJabc.example.example',
    '-----BEGIN RSA PRIVATE KEY-----\nexample\n-----END RSA PRIVATE KEY-----'];
  const clean = redactSecretsOnly([context, ...secrets, 'https://user:example@host/?signature=example'].join('\n'), ['custom-value']);
  expect(clean).toBe([context, ...secrets.map(() => '[redacted]'), 'https://[redacted]@host/?signature=[redacted]'].join('\n'));
});

it('uses the normalized base URL and collaboration token to resolve or reopen one discussion', async () => {
  const { client, send } = fixture();
  expect(client.baseUrl).toBe('https://git.example');
  await client.resolveDiscussion(4, issue, 'a/b');
  await client.resolveDiscussion(4, issue, 'a/b', false);
  for (const [i, [url, init]] of send.mock.calls.entries()) {
    expect(url).toBe('https://git.example/api/v4/projects/4/issues/7/discussions/a%2Fb');
    expect(init).toMatchObject({ method: 'PUT', redirect: 'error', headers: { 'PRIVATE-TOKEN': options.collabToken } });
    expect(JSON.parse(String(init?.body))).toEqual({ resolved: i === 0 });
  }
  expect(send).toHaveBeenCalledTimes(2);
});

it('supports label updates, and MR approval lookups', async () => {
  const { client, send } = fixture();
  const sha = 'a'.repeat(40);
  send.mockResolvedValueOnce(Response.json({ iid: 7, labels: ['bot::done'] }))
    .mockResolvedValueOnce(Response.json([{ iid: 9, state: 'merged', author: { id: 1 } }]))
    .mockResolvedValueOnce(Response.json({ approved: true, approved_by: [{ user: { id: 2, bot: false } }] }));
  await client.updateIssueLabels(4, 7, ['env::prod', 'bot::done']);
  const mrs = await client.listMergedMergeRequestsForCommit(4, sha);
  const approvals = await client.getMergeRequestApprovals(4, 9);
  expect(mrs[0].iid).toBe(9);
  expect(approvals.approved_by?.[0].user.id).toBe(2);
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    'https://git.example/api/v4/projects/4/issues/7',
    `https://git.example/api/v4/projects/4/repository/commits/${sha}/merge_requests`,
    'https://git.example/api/v4/projects/4/merge_requests/9/approvals',
  ]);
  expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({ labels: 'env::prod,bot::done' });
  expect(send.mock.calls[0][1]?.method).toBe('PUT');
  expect(send.mock.calls[1][1]?.headers).toMatchObject({ 'PRIVATE-TOKEN': options.readToken });
  expect(send.mock.calls[2][1]?.headers).toMatchObject({ 'PRIVATE-TOKEN': options.readToken });
  send.mockResolvedValueOnce(Response.json([{ iid: 11, state: 'merged', author: { id: 3 } }]));
  const slugMrs = await client.listMergedMergeRequestsForCommit('group/hub', sha);
  expect(slugMrs[0].iid).toBe(11);
  expect(send.mock.calls[3][0]).toBe(`https://git.example/api/v4/projects/group%2Fhub/repository/commits/${sha}/merge_requests`);
  await expect(client.updateIssueLabels(4, 7, ['bad,label'])).rejects.toThrow('INVALID_LABEL');
});

it('resolves project paths using the read credential and checks the returned project identity', async () => {
  const { client, send } = fixture();
  const project = { id: 42, path_with_namespace: 'group/app' };
  send.mockResolvedValueOnce(Response.json(project)).mockResolvedValueOnce(Response.json(project));
  expect(await client.getProject('group/app')).toEqual(project);
  expect(send.mock.calls[0]).toMatchObject(['https://git.example/api/v4/projects/group%2Fapp',
    { method: 'GET', headers: { 'PRIVATE-TOKEN': options.readToken } }]);
  await expect(client.getProject(43)).rejects.toThrow('PROJECT_CHANGED');
});
