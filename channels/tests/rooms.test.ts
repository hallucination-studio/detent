import { duplexPair, PassThrough } from 'node:stream';
import { openTerminal, terminalQuestions } from '../cli/index.ts';
import { expect, it, vi } from 'vitest';
it('buffers commands during startup while SDK answers stay out of the command stream', async () => {
  const input = new PassThrough();
  const { terminal, lines } = openTerminal(input, new PassThrough());
  const ask = terminalQuestions(terminal);
  try {
    input.write('early command\n');
    await new Promise(resolve => setImmediate(resolve));
    const result = ask({ sessionId: 's', requestId: 'r', questions: [{ id: 'q', question: 'Which?' }] }, new AbortController());
    input.write('answer\n');
    expect(await result).toMatchObject({ answers: [{ custom: 'answer' }] });
    input.end('next command\n');
    const commands = [];
    for await (const line of lines) commands.push(line);
    expect(commands).toEqual(['early command', 'next command']);
  } finally { terminal.close(); }
});

it('answers SDK questions by number, label or text and cancels on abort or EOF', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const { terminal } = openTerminal(input, output);
  const ask = terminalQuestions(terminal);
  const options = [{ label: 'alpha' }, { label: 'beta' }];
  const context = new AbortController();
  const request = { sessionId: 'session', requestId: 'request', questions: [{ id: 'q', header: 'Plan', question: 'Which?', options }] };
  try {
    const result = ask({ ...request, questions: [...request.questions, { id: 'other', question: 'Why?' }] }, context);
    expect(output.read().toString()).toContain('Plan\nWhich?\n1. alpha\n2. beta');
    input.write('2\n');
    await new Promise(resolve => setImmediate(resolve));
    input.write('free text\n');
    expect(await result).toEqual({ answers: [{ id: 'q', selected: ['beta'] }, { id: 'other', selected: [], custom: 'free text' }] });
    const label = ask(request, context);
    input.write('alpha\n');
    expect(await label).toEqual({ answers: [{ id: 'q', selected: ['alpha'] }] });
    const aborted = ask(request, context);
    context.abort();
    expect(await aborted).toEqual({ cancelled: true });
    const eof = ask(request, new AbortController());
    input.end();
    expect(await eof).toEqual({ cancelled: true });
  } finally { terminal.close(); }
});


it('masks credentials in every CLI question field before prompting', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const { terminal } = openTerminal(input, output);
  try {
    const ask = terminalQuestions(terminal, ['host-cap']);
    const result = ask({ sessionId: 's', requestId: 'r', questions: [{
      id: 'q', header: 'host-cap', question: 'Basic dXNlcjpwYXNz', detail: '--password "private words" --key=hidden',
      options: [{ label: 'glpat-sample', description: '--secret secret-value --token access-value' }],
    }] }, new AbortController());
    const shown = output.read().toString();
    expect(shown).not.toMatch(/host-cap|dXNlcjpwYXNz|private words|hidden|glpat-sample|secret-value|access-value/);
    expect(shown).toContain('[redacted]');
    input.write('1\n');
    expect(await result).toEqual({ answers: [{ id: 'q', selected: ['glpat-sample'] }] });
  } finally { terminal.close(); }
});

