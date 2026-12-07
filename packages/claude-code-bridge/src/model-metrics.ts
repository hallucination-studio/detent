import { StringDecoder } from 'node:string_decoder';

export function modelMetrics() {
  const stats = { modelCalls: 0, modelMs: 0, firstBytes: 0, firstByteMs: 0,
    usageReports: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0 };
  const active = new Set<() => void>();
  function begin() {
    const start = performance.now();
    stats.modelCalls++;
    let first = true, reported = false;
    const usage = { inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0 };
    const fields = { input_tokens: 'inputTokens', cache_read_input_tokens: 'cacheReadTokens',
      cache_creation_input_tokens: 'cacheCreationTokens', output_tokens: 'outputTokens' } as const;
    function record(json: string) {
      let event;
      try { event = JSON.parse(json); }
      catch { return; } // Gateways may return keepalives or non-Messages payloads.
      const values = event?.type === 'message_start' ? event.message?.usage : event?.usage;
      for (const [name, key] of Object.entries(fields)) {
        const value = values?.[name];
        if (Number.isSafeInteger(value) && value >= 0) { usage[key] = value; reported = true; }
      }
    }
    const decoder = new StringDecoder('utf8');
    let tail = '', oversized = false;
    const limit = 128 * 1024;
    function data(chunk: Buffer, streaming: boolean) {
      if (!active.has(finish)) return;
      if (first) { stats.firstBytes++; stats.firstByteMs += Math.round(performance.now() - start); first = false; }
      const buffer = tail + decoder.write(chunk);
      let offset = 0;
      if (streaming) {
        for (const boundary of buffer.matchAll(/\r?\n\r?\n/g)) {
          const frame = buffer.slice(offset, boundary.index);
          if (!oversized && frame.length <= limit) {
            const payload = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
            if (payload.includes('"usage"')) record(payload);
          }
          offset = boundary.index + boundary[0].length;
          oversized = false;
        }
      }
      tail = buffer.slice(offset);
      if (oversized || tail.length > limit) { oversized = true; tail = tail.slice(-3); }
    }
    function finish() {
      if (!active.delete(finish)) return;
      if (!oversized && tail.trimStart().startsWith('{')) record(tail + decoder.end());
      stats.modelMs += Math.round(performance.now() - start);
      if (reported) {
        stats.usageReports++;
        for (const key of Object.values(fields)) stats[key] += usage[key];
      }
    }
    active.add(finish);
    return { data, finish };
  }
  return { stats, begin, close() { for (const finish of active) finish(); } };
}
