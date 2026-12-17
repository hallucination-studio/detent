import { createHmac } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { assemble, GitLabClient, outbound, redactOutbound, signedReply, verifyReply } from '../src/index.ts';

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
