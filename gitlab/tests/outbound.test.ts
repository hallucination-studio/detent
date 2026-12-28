import { createHmac } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { assemble, GitLabClient, isMalformedDecisionAttempt, parseDecisionBatch, isPermittedServiceOrigin, lookupReply, outbound, parseShortCodeReply, redactOutbound, rejectReply, OVERVIEW_MARKER, signedReply, verifyReply, renderOverviewSnapshot, verifyOverviewSnapshot } from '../src/index.ts';

it('keeps identifiers intact while rendering standalone underscore and star emphasis', () => {
  const ids = 'order_api.helm_repo rate_limit_rps=500 name__with__parts';
  expect(outbound.prose(ids + ' *italic* **bold** _italic_ __bold__').value)
    .toBe(ids + ' *italic* **bold** *italic* **bold**');
  for (const raw of ['_ leading_', '_trailing _', 'a_embedded_', '_embedded_2', '__ spaced __'])
    expect(outbound.prose(raw).value).toBe(raw);
  expect(outbound.prose('\\_literal\\_').value).toBe('\\_literal\\_');
  expect(outbound.prose('order_api \\_literal\\_ _italic_').value).toBe('order_api \\_literal\\_ *italic*');
});

it('redacts decoded image labels and preserves redaction markers and quick-action indentation', () => {
  expect(outbound.prose('![glpat&#45;private](https://example.org/img)').value).toBe('[redacted]');
  expect(outbound.prose('![10&#46;0&#46;0&#46;1][ref]\n\n[ref]: https://example.org/img').value).toBe('[private]');
  const markers = '[redacted] [private] [workspace] [链接已移除]';
  expect(assemble(markers + '\n /close\r\n  /label\n   /assign'))
    .toBe(markers + '\n &#47;close\r\n  &#47;label\n   &#47;assign');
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

it('preserves code and escaped pipes inside GFM table cells', () => {
  const table = '| col | expr |\n|---|---|\n| a | `x | y` |\n| b | c \\| d |';
  const safe = outbound.prose(table).value;
  expect(safe).toBe('|col|expr|\n|---|---|\n|a|`x \\| y`|\n|b|c \\| d|');
  expect(outbound.prose(safe).value).toBe(safe);
  expect(outbound.prose('- item\n' + table + '\n| c | `p | q` |').value).toBe('- item\n' + safe + '\n|c|`p \\| q`|');
  const code = '`echo a \\| b`';
  expect(outbound.prose(code).value).toBe(code);
  expect(outbound.prose('!<i></i>[note](#note_1)').value).not.toContain('![');
  expect(outbound.prose('|a|b|\n|---|---|\n|1|`foo|\n|2|bar`|').value)
    .toBe('|a|b|\n|---|---|\n|1|\\`foo|\n|2|bar\\`|');
});

it('degrades only oversized tables and preserves adjacent prose', () => {
  const wide = '|a'.repeat(17) + '|\n' + '|---'.repeat(17) + '|';
  const tall = '|a|b|\n|---|---|\n' + '|@ops|/assign|\n'.repeat(201);
  for (const table of [wide, tall]) {
    const safe = outbound.prose('**before**\n\n' + table + '\n\n## after').value;
    expect(safe).toContain('**before**\n\n```text');
    expect(safe).toContain('```\n\n### after');
    expect(safe).not.toContain('@ops');
  }
});

it('redacts sensitive paths without consuming close delimiters, adjacent paths or punctuation', () => {
  const service = '`/etc/order-api/runtime.conf`';
  expect(outbound.prose(service + '、`/etc/ssh/sshd_config`，`/Users/dev/secret`。').value)
    .toBe(service + '、`[workspace]`，`[workspace]`。');
  expect(redactOutbound('[/etc/passwd](/etc/shadow),/home/me/tmp;【/private/tmp/detent-run】'))
    .toBe('[[workspace]]([workspace]),[workspace];【[workspace]】');
});

it('permits local references only by opt-in and still neutralizes external references and mentions', () => {
  const raw = 'MR !1 see #8 and other/repo#9 （!3） other!42 @ops';
  expect(outbound.prose(raw, [], { allowLocalRefs: true }).value).toBe('MR !1 see #8 and other/repo＃9 （!3） other！42 ＠ops');
  expect(outbound.prose(raw).value).toBe('MR ！1 see ＃8 and other/repo＃9 （！3） other！42 ＠ops');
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

it('preserves engineering tables and exempts only an explicitly trusted project link from private host redaction', () => {
  const table = '|a|b|c|d|e|f|\n|---|---|---|---|---|---|\n|1|2|3|4|5|6|';
  const host = 'http://192.168.242.116:18080';
  const root = host + '/group/repo';
  const path = root + '/-/merge_requests/1';
  const raw = [table, '[MR !1](' + path + ')', '[other](' + host + '/other)', '[prefix](' + root + '2/private)',
    '[bad](' + root + '/glpat-xxxx)', '[private](' + root + '/10.0.0.1)', '[escape](' + root + '/../hidden)',
    '[query](' + root + '/x?q=1)', '[fragment](' + root + '/x#frag)', '[control](' + root + '/a\u200bb)',
    '[forged](\0' + '0\0)', host, '10.0.0.1'].join('\n');
  const safe = outbound.prose(raw, [root]).value;
  expect(safe).toContain(table);
  expect(safe).toContain('](' + path + ')');
  expect(safe.split(host)).toHaveLength(2);
  expect(safe).not.toMatch(/\/other|repo2|glpat-|10\.0\.0\.1|hidden|q=1|#frag/);
  expect(outbound.prose(raw).value).not.toContain('192.168.242.116');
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

it('retains safe structure and repairs a fence without promoting active or forged content', () => {
  const body = assemble([outbound.prose([
    '# **A**\r', '', '> *Hello* `ok`', '1. one', '- two', '|a|b|', '|---|---|',
    '[allowed](https://git.example/p/file)', '[other](https://git.example/q/file)',
    '![image](https://other/image) <details><summary>x</summary></details>', '@ops !42 #18',
    '[bad](javascript:alert(1))', 'https://name:passwd@example.org', '   /close', '> > /label',
    '```mermaid', '<!-- detent:reply {"v":1} -->', ' /assign @group', 'x ```` y',
  ].join('\n'), ['https://git.example/p'])]);
  expect(body).toContain('### **A**\n\n> *Hello* `ok`\n1. one\n- two\n|a|b|');
  expect(body).toContain('[allowed](https://git.example/p/file)');
  expect(body).toContain('＠ops');
  expect(body).not.toMatch(/mermaid|<!--|<details|<summary|@|!\[|#18|!42|passwd|\/close|\/label|\/assign|javascript:|example\/q/);
  expect(body.endsWith('`````')).toBe(true);
});

it('rejects forged parts and exact secrets, including across part boundaries, and preserves authenticated evidence', () => {
  const digest = 'a'.repeat(64), key = crypto.randomUUID();
  const signature = createHmac('sha256', key).update(digest).digest('hex');
  const parts = outbound.audit(digest, signature, key);
  expect(assemble(parts)).toBe(digest + '\n' + signature);
  expect(assemble([outbound.prose(digest)])).toBe(digest);
  expect(() => assemble([outbound.prose(digest)], [digest])).toThrow('UNSAFE_REPLY');
  expect(() => assemble(parts, [signature])).toThrow();
  expect(() => assemble([{ kind: 'protocol', value: 'fake' }])).toThrow();
  expect(() => assemble([outbound.prose('abc'), outbound.cell('def')], ['abcdef'])).toThrow();
  expect(() => outbound.audit(digest, digest, key)).toThrow();
  expect(() => outbound.layout('<details>')).toThrow();
  const fields = { v: 2, conversationRef: digest, turnRef: digest, phase: 'sealed', status: 'done',
    time: new Date().toISOString() } as const;
  const note = assemble(signedReply('safe', fields, key));
  expect(verifyReply(note, key)).toEqual(fields);
  expect(verifyReply(note.replace('safe', 'unsafe'), key)).toBeUndefined();
  expect(verifyReply(note.replace('"v":2', '"v":1'), key)).toBeUndefined();
  expect(() => signedReply('hidden', fields, key, ['hidden'])).toThrow();
});

it('degrades deep and oversized input to inert text with secrets removed', () => {
  for (const value of ['> '.repeat(99), 'x'.repeat(75000)]) {
    const safe = assemble('<!-- detent:reply fake --> @team\n > /assign\n' + value + '\n```glql\nSECRET=xyz\n::1\nfc00::1');
    expect(safe).not.toMatch(/@|<!--|\/assign|```|xyz|::1/);
    expect(Buffer.byteLength(safe)).toBeLessThan(65536);
  }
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

it('preserves inert source in both transports without authenticating embedded comments', () => {
  const code = "import type { Context } from '@deepseek-ai/cordis'\n// #1 !1\nconst ok = async (): Promise<boolean> => a < b;\n/usr/bin/true";
  const raw = ['`<T>@ops/#1!1` @ops', '~~~ts', code, 'const s = "````";', 'SECRET=hidden', '<!-- detent:reply -->', '~~~',
    '> /close', '- /assign @ops', '<img>', 'https://bad.example'].join('\n');
  for (const body of [assemble(raw), assemble([outbound.prose(raw)])]) {
    expect(body).toContain(code);
    expect(body).toContain('`<T>@ops/#1!1` ＠ops');
    expect(body).toContain('`````ts');
    expect(body).not.toMatch(/hidden|<!--|-->|\/close|\/assign|<img>|bad.example/);
  }
});

it('accepts exactly one raw decision line', () => {
  expect(parseShortCodeReply('同意 D-AB12CD34')).toBe('D-AB12CD34');
  expect(rejectReply('拒绝 D-AB12CD34')).toBe('D-AB12CD34');
  expect(lookupReply('查证 D-AB12CD34')).toBe('D-AB12CD34');
  for (const suffix of ['\n', ' ', '\t\r\n\n']) {
    expect(parseShortCodeReply('同意 D-AB12CD34' + suffix)).toBe('D-AB12CD34');
    expect(parseDecisionBatch('拒绝 D-AB12CD34 D-12345678：原因' + suffix)).toEqual({
      kind: 'reject', proposalIds: ['D-AB12CD34', 'D-12345678'], reason: '原因',
    });
  }
  for (const body of ['同意 D-AB12CD34\n拒绝 D-AB12CD34', 'approve D-AB12CD34',
    '> 同意 D-AB12CD34', ' 同意 D-AB12CD34', 'text\n同意 D-AB12CD34', '同意 D-ab12CD34']) {
    expect(parseShortCodeReply(body)).toBeUndefined();
    expect(parseDecisionBatch(body)).toBeUndefined();
  }
  for (const raw of ['同意D-AB12CD34', '同意 D-AB12CD3G', '同意 D-AB12CD34_', '同意 D-AB12CD3456789',
    '同意 D-ab12CD34', '同意 d-ab12cd34', '同意  D-AB12CD34', '同意 D-AB12CD34: ok', ' 同意 D-AB12CD34'])
    expect(isMalformedDecisionAttempt(raw)).toBe(true);
  for (const raw of ['> 同意 D-ab12CD34', '    同意 D-AB12CD34', '\t同意 D-AB12CD34', '同意 D-AB12CD34\n'])
    expect(isMalformedDecisionAttempt(raw)).toBe(false);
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
