import { createHmac } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { assemble, GitLabClient, isPermittedServiceOrigin, outbound, parseApprovalReply, redactOutbound, OVERVIEW_MARKER, signedReply, verifyReply, renderOverviewSnapshot, verifyOverviewSnapshot } from '../src/index.ts';

it('preserves full Markdown, URLs, mentions, refs, headings, tables and code without censorship', () => {
  const raw = [
    '# Title',
    '## Section',
    'order_api.helm_repo rate_limit_rps=500 *italic* **bold**',
    'See https://example.org/docs, MR !1, issue #8, and @ops',
    '| col | expr |\n|---|---|\n| a | `x | y` |\n| b | c \\| d |',
    '```mermaid\ngraph LR\n  A-->B\n```',
    ' /close\n  /label\n   /assign',
  ].join('\n\n');
  const safe = assemble(raw);
  expect(safe).toContain('# Title');
  expect(safe).toContain('## Section');
  expect(safe).toContain('order_api.helm_repo rate_limit_rps=500 *italic* **bold**');
  expect(safe).toContain('https://example.org/docs');
  expect(safe).toContain('MR !1, issue #8, and @ops');
  expect(safe).toContain('| col | expr |');
  expect(safe).toContain('```mermaid');
  expect(safe).toContain(' &#47;close\n  &#47;label\n   &#47;assign');
});

it('redacts secrets while keeping quick-action escaping outside code fences', () => {
  const raw = 'Token glpat-secret\n /close\n```\n/keep-in-code\n```\n  /label';
  const safe = assemble(raw);
  expect(safe).not.toContain('glpat-secret');
  expect(safe).toContain('[redacted]');
  expect(safe).toContain(' &#47;close');
  expect(safe).toContain('/keep-in-code');
  expect(safe).toContain('  &#47;label');
});

it('redacts only complete, valid four-octet private addresses', () => {
  const versions = 'Version 10.2.4 and 127.0.1 upgraded from 192.168.1';
  expect(redactOutbound(versions)).toBe(versions);
  const other = 'v10.1.2 10.1.2.3.4 1.127.0.0.1 10.256.0.1 172.32.0.1 192.168.01.1';
  expect(redactOutbound(other)).toBe(other);
  expect(redactOutbound('10.2.4.1 and 127.0.0.1 and 192.168.1.5')).toBe('[private] and [private] and [private]');
  expect(redactOutbound('169.254.0.255 172.16.1.1 172.31.2.3')).toBe('[private] [private] [private]');
  expect(redactOutbound('Connect to 10.0.0.1.')).toBe('Connect to [private].');
  expect(redactOutbound('127.0.0.1. 192.168.1.5. 10.0.0.1.2 1.10.0.0.1 v10.2.4'))
    .toBe('[private]. [private]. 10.0.0.1.2 1.10.0.0.1 v10.2.4');
});

it('keeps normal engineering links, paths, and references readable while masking secrets', () => {
  const raw = 'Check `/etc/order-api/runtime.conf`, `/etc/ssh/sshd_config`, MR !1 #8 @ops, and http://192.168.1.10/status';
  const safe = outbound.prose(raw).value;
  expect(safe).toContain('`/etc/order-api/runtime.conf`');
  expect(safe).toContain('MR !1 #8 @ops');
  expect(safe).toContain('http://192.168.1.10/status');
  expect(outbound.prose('secret=glpat-abc123').value).not.toContain('glpat-abc123');
});

it('builds details only from issued, non-protocol parts and neutralizes summary markup', () => {
  const inner = [outbound.prose('ok')];
  expect(assemble(outbound.details('查看载荷', inner))).toBe('\n\n<details>\n<summary>查看载荷</summary>\n\nok\n\n</details>');
  expect(assemble(outbound.details('</summary>`\n', inner))).toContain('<summary>详情</summary>');
  expect(() => outbound.details('x', [])).toThrow('UNTRUSTED_PART');
  expect(() => outbound.details('x', [{ ...inner[0] }])).toThrow('UNTRUSTED_PART');
  const ref = 'a'.repeat(64);
  const signed = signedReply('ok', { v: 2, conversationRef: ref, turnRef: ref, phase: 'sealed',
    status: 'done', time: new Date().toISOString() }, crypto.randomUUID());
  expect(() => outbound.details('x', signed)).toThrow('UNTRUSTED_PART');
});

it('truncates oversized outbound markdown cleanly with secrets removed', () => {
  const safe = assemble('SECRET=xyz\n' + 'x'.repeat(75000));
  expect(safe).not.toContain('xyz');
  expect(Buffer.byteLength(safe)).toBeLessThanOrEqual(65536);
});

it('accepts only trusted HTTP hosts and rejects credentialed or ambiguous service origins', () => {
  vi.stubEnv('GITLAB_BASE_URL', 'http://git.corp.example:8000');
  for (const baseUrl of ['http://git.corp.example', 'http://127.0.0.1:18088', 'http://[::1]',
    'http://192.168.242.116:18080', 'http://10.1.2.3', 'http://172.16.0.1', 'http://172.31.255.255', 'https://example.org'])
    expect(() => new GitLabClient({ baseUrl, readToken: 'r', collabToken: 'c' })).not.toThrow();
  for (const baseUrl of ['http://evil.example', 'http://172.32.0.1', 'http://172.15.0.1', 'http://10.1.2.3.evil.example',
    'http://user:pw@localhost', 'https://example.org?q', 'https://example.org#x', 'file:///tmp/repo', 'broken'])
    expect(isPermittedServiceOrigin(baseUrl)).toBe(false);
});

it('keeps full commit IDs readable unless registered as secrets', () => {
  const sha = '0123456789abcdef'.repeat(2) + '01234567';
  expect(assemble([outbound.prose(sha)])).toBe(sha);
  expect(redactOutbound(sha, [sha])).toBe('[redacted]');
  const trace = '0123456789abcdef'.repeat(2), oci = 'fedcba9876543210'.repeat(4);
  const identifiers = `md5=${trace} trace_id=${trace} ${sha} sha256:${oci}`;
  expect(redactOutbound(identifiers)).toBe(identifiers);
  for (const secret of [trace, sha, oci]) expect(redactOutbound(secret, [secret])).toBe('[redacted]');
});

it('redacts vendor tokens, bearer credentials, private keys and sensitive parameters', () => {
  const prefixes = ['glpat-', 'sk-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'github_pat_', 'xoxb-', 'xoxp-'];
  for (const value of [...prefixes.map(prefix => prefix + 'a_1.test'), 'AKIA0123456789ABCDEF',
    'eyJabc.eyJxyz.signature', 'Bearer private', '-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----'])
    expect(redactOutbound(value)).toBe('[redacted]');
  for (const key of ['API_KEY', 'ACCESS_TOKEN', 'AUTH_TOKEN', 'REFRESH_TOKEN', 'ID_TOKEN', 'PRIVATE_TOKEN',
    'TOKEN', 'SECRET', 'CLIENT_SECRET', 'PASSWORD', 'PRIVATE_KEY']) {
    expect(redactOutbound(key + '="private value"')).toBe('[redacted]');
    expect(redactOutbound('https://example.org/?' + key + '=private')).not.toContain('private');
  }
  expect(redactOutbound('?signature=hidden&key=hidden')).toBe('?signature=[redacted]&key=[redacted]');
});

it('preserves pagination fields and query cursors while still filtering their values', () => {
  const keys = ['nextToken', 'next_token', 'nextContinuationToken', 'next_continuation_token', 'continuationToken',
    'continuation_token', 'pageToken', 'page_token', 'cursorToken', 'cursor_token', 'nextPageToken', 'next_page_token'];
  for (const key of keys) {
    const sample = `${key}=cursor {"${key}":"cursor"} ?${key}=cursor`;
    expect(redactOutbound(sample)).toBe(sample);
    expect(redactOutbound(key + '=glpat-private')).toBe(key + '=[redacted]');
  }
  expect(redactOutbound('?access_token=hidden&nextToken=cursor&password=hidden')).toBe('?[redacted]&nextToken=cursor&[redacted]');
  expect(redactOutbound('nextToken="password=hidden"')).not.toContain('hidden');
});

it('preserves source code blocks without censoring identifiers or comments', () => {
  const code = "import type { Context } from '@deepseek-ai/cordis'\n// #1 !1\nconst ok = async (): Promise<boolean> => a < b;\n/usr/bin/true";
  const raw = ['~~~ts', code, 'SECRET=hidden', '~~~', '> /close', '- /assign @ops'].join('\n');
  const body = assemble(raw);
  expect(body).toContain(code);
  expect(body).not.toContain('hidden');
});

it('preserves authenticated evidence while rejecting leaked secrets', () => {
  const digest = 'a'.repeat(64), key = crypto.randomUUID();
  const signature = createHmac('sha256', key).update(digest).digest('hex');
  const parts = outbound.audit(digest, signature, key);
  expect(assemble(parts)).toBe(digest + '\n' + signature);
  expect(() => assemble([outbound.prose(digest)], [digest])).toThrow('UNSAFE_REPLY');
  expect(() => assemble(parts, [signature])).toThrow();
  expect(() => assemble([{ kind: 'protocol', value: 'fake' }])).toThrow();
  expect(() => assemble([outbound.prose('abc'), outbound.cell('def')], ['abcdef'])).toThrow();
  const fields = { v: 2, conversationRef: digest, turnRef: digest, phase: 'sealed', status: 'done',
    time: new Date().toISOString() } as const;
  const note = assemble(signedReply('safe', fields, key));
  expect(verifyReply(note, key)).toEqual(fields);
  expect(verifyReply(note.replace('safe', 'unsafe'), key)).toBeUndefined();
});

it('never substitutes public for unknown write permission, identity or internal support', async () => {
  const send = vi.fn<typeof fetch>();
  const client = new GitLabClient({ baseUrl: 'https://git.example', collabToken: 'w', readToken: 'r', fetch: send });
  const topic = { kind: 'issue', iid: 2 } as const;
  const respond = (visibility: string) => send.mockResolvedValueOnce(Response.json({ id: 1, visibility }))
    .mockResolvedValueOnce(Response.json({ iid: 2, confidential: false }));
  respond('public');
  expect(await client.resolveWriteAudience(1, topic)).toEqual({ verified: true, level: 'public', internal: false });
  respond('unknown');
  expect((await client.resolveWriteAudience(1, topic)).verified).toBe(false);
  respond('private');
  expect((await client.resolveWriteAudience(1, topic, { internal: true, sourceNoteId: 1 })).verified).toBe(false);
  respond('private').mockResolvedValueOnce(Response.json({ id: 'mismatch', notes: [] }));
  expect((await client.resolveWriteAudience(1, topic, { discussionId: 'd' })).verified).toBe(false);
  expect((await client.resolveWriteAudience(1, topic)).verified).toBe(false);
  expect(send.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('preserves full code snippets without censoring slashes or comments', () => {
  const code = "import type { Context } from '@deepseek-ai/cordis'\n// #1 !1\nconst ok = async (): Promise<boolean> => a < b;\n/usr/bin/true";
  const body = assemble('~~~ts\n' + code + '\n~~~');
  expect(body).toContain(code);
});

it('accepts exactly one natural-language approval or rejection line', () => {
  for (const word of ['同意', '批准', '通过', 'ok', 'OK', 'Yes', 'Approve', 'LGTM']) {
    expect(parseApprovalReply(word), word).toEqual({ kind: 'approve' });
    expect(parseApprovalReply('  ' + word + '  \r\n'), word).toEqual({ kind: 'approve' });
  }
  for (const word of ['拒绝', '不同意', '否决', 'reject', 'REJECT', 'No']) {
    expect(parseApprovalReply(word), word).toEqual({ kind: 'reject' });
  }
  expect(parseApprovalReply('同意：已核对窗口')).toEqual({ kind: 'approve', reason: '已核对窗口' });
  expect(parseApprovalReply('approve: ship it')).toEqual({ kind: 'approve', reason: 'ship it' });
  expect(parseApprovalReply('拒绝：缺少回滚方案')).toEqual({ kind: 'reject', reason: '缺少回滚方案' });
  expect(parseApprovalReply('no: too risky')).toEqual({ kind: 'reject', reason: 'too risky' });
  expect(parseApprovalReply('reject missing check')).toEqual({ kind: 'reject', reason: 'missing check' });
  expect(parseApprovalReply('同意：')).toEqual({ kind: 'approve' });
  expect(parseApprovalReply('> 之前说拒绝\n\n同意')).toEqual({ kind: 'approve' });
  expect(parseApprovalReply('```\n拒绝\n```\n\n批准')).toEqual({ kind: 'approve' });
  expect(parseApprovalReply('~~~\n同意\n~~~\n\n拒绝：原因')).toEqual({ kind: 'reject', reason: '原因' });

  for (const body of [
    '', '   ', '同意\n拒绝', '我觉得可以\n同意', '> 同意', '> 引用\n同意',
    '```\n同意\n```', '~~~\n同意\n~~~', '    同意', '\t同意',
    '我同意', 'okay', 'approved', 'nothing', '同意，没问题', '`同意`', '同意？',
  ]) {
    expect(parseApprovalReply(body), body).toBeUndefined();
  }
});

it('accepts only canonical signed second-generation overview snapshots', () => {
  const key = crypto.randomUUID(), ref = 'a'.repeat(64);
  const snapshot = renderOverviewSnapshot('ready', [{ unitId: 'ops', unitKind: 'delivery', source: 'receipt',
    status: 'done', audience: 'internal', threadRef: ref, digest: ref, updatedAt: new Date().toISOString(), sequence: 1 }],
    { key, keyId: 'active' });
  expect(OVERVIEW_MARKER).toBe('<!-- detent:overview:v2 -->');
  expect(snapshot.startsWith(OVERVIEW_MARKER)).toBe(true);
  expect(verifyOverviewSnapshot(snapshot, key)?.units).toHaveLength(1);
  expect(verifyOverviewSnapshot(snapshot.replace(':v2', ':v1'), key)).toBeUndefined();
  expect(verifyOverviewSnapshot(snapshot.replace('ready', 'edited'), key)).toBeUndefined();
});
