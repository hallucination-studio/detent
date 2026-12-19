import { createHmac } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { assemble, GitLabClient, isPermittedServiceOrigin, lookupReply, outbound, parseShortCodeReply, redactOutbound, rejectReply, signedReply, verifyReply } from '../src/index.ts';

it('keeps identifiers intact while rendering standalone underscore and star emphasis', () => {
  const ids = 'order_api.helm_repo rate_limit_rps=500 name__with__parts';
  expect(outbound.prose(ids + ' *italic* **bold** _italic_ __bold__').value)
    .toBe(ids + ' *italic* **bold** *italic* **bold**');
  for (const raw of ['_ leading_', '_trailing _', 'a_embedded_', '_embedded_2', '__ spaced __'])
    expect(outbound.prose(raw).value).toBe(raw);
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
  const signed = signedReply('ok', { v: 1, conversationRef: ref, turnRef: ref, phase: 'sealed',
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
  vi.stubEnv('GITLAB_BASE_URL', '');
  vi.stubEnv('GITLAB_URL', 'http://git.corp.example:8000');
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
  for (const length of [32, 39, 41, 64, 80]) expect(redactOutbound('a'.repeat(length))).toBe('[redacted]');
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
  expect(assemble([outbound.prose(digest)])).toBe('[redacted]');
  expect(() => assemble(parts, [signature])).toThrow();
  expect(() => assemble([{ kind: 'protocol', value: 'fake' }])).toThrow();
  expect(() => assemble([outbound.prose('abc'), outbound.cell('def')], ['abcdef'])).toThrow();
  expect(() => outbound.audit(digest, digest, key)).toThrow();
  expect(() => outbound.layout('<details>')).toThrow();
  const fields = { v: 1, conversationRef: digest, turnRef: digest, phase: 'sealed', status: 'done',
    time: new Date().toISOString() } as const;
  const note = assemble(signedReply('safe', fields, key));
  expect(verifyReply(note, key)).toEqual(fields);
  expect(verifyReply(note.replace('safe', 'unsafe'), key)).toBeUndefined();
  expect(verifyReply(note.replace('"v":1', '"v":1,"v":1'), key)).toBeUndefined();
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

it('parses approve, reject and lookup short codes without conflating them', () => {
  expect(parseShortCodeReply('同意 D-AB12CD34')).toBe('D-AB12CD34');
  expect(rejectReply('拒绝 D-AB12CD34')).toBe('D-AB12CD34');
  expect(lookupReply('查证 D-AB12CD34')).toBe('D-AB12CD34');
  expect(parseShortCodeReply('同意 D-AB12CD34\n拒绝 D-AB12CD34')).toBeUndefined();
  expect(rejectReply('同意 D-AB12CD34\n拒绝 D-AB12CD34')).toBeUndefined();
  expect(rejectReply('> 拒绝 D-AB12CD34')).toBeUndefined();
});
