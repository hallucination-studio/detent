import { StringDecoder } from 'node:string_decoder';

export function modelMetrics() {
  const stats = { modelCalls: 0, modelMs: 0, connections: 0, connectMs: 0, firstBytes: 0, firstByteMs: 0, firstTokens: 0, firstTokenMs: 0,
    usageReports: 0, cacheCreationReports: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0 };
  const active = new Set<() => void>();
  function begin() {
    const start = performance.now();
    stats.modelCalls++;
    let first = true, awaitingToken = true, reported = false, creationReported = false;
    const usage = { inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0 };
    const fields = { input_tokens: 'inputTokens', cache_read_input_tokens: 'cacheReadTokens',
      cache_creation_input_tokens: 'cacheCreationTokens', output_tokens: 'outputTokens' } as const;
    function record(json: string) {
      let event;
      try { event = JSON.parse(json); }
      catch { return; } // Gateways may return keepalives or non-Messages payloads.
      if (awaitingToken && event?.type === 'content_block_delta') {
        const delta = event.delta;
        if ([delta?.text, delta?.thinking, delta?.partial_json].some(value => typeof value === 'string' && value.length > 0)) {
          stats.firstTokens++;
          stats.firstTokenMs += Math.round(performance.now() - start);
          awaitingToken = false;
        }
      }
      const values = event?.type === 'message_start' ? event.message?.usage : event?.usage;
      for (const [name, key] of Object.entries(fields)) {
        const value = values?.[name];
        if (Number.isSafeInteger(value) && value >= 0) {
          usage[key] = value;
          reported = true;
          if (key === 'cacheCreationTokens') creationReported = true;
        }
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
            if (awaitingToken || payload.includes('"usage"')) record(payload);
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
        if (creationReported) stats.cacheCreationReports++;
        for (const key of Object.values(fields)) stats[key] += usage[key];
      }
    }
    active.add(finish);
    function connected() {
      if (!active.has(finish)) return;
      stats.connections++;
      stats.connectMs += Math.round(performance.now() - start);
    }
    return { data, finish, connected };
  }
  return { stats, begin, close() { for (const finish of active) finish(); } };
}
