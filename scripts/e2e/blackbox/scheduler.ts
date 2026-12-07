// These cases operate the same managed host, including its Kubernetes credentials.
// Hold the reservation until the case has stopped its jobs and reaped its fixtures.
const managedHost = new Set(['C1', 'C3', 'C4', 'R1', 'R2', 'S1', 'S3', 'AUTO3', 'AUTO4']);

export async function scheduleCases(ids: string[], concurrency: number, signal: AbortSignal, execute: (id: string) => Promise<void>) {
  const pending = [...ids];
  const active = new Map<string, Promise<void>>();
  try {
    while (!signal.aborted && pending.length) {
      const hostBusy = [...active.keys()].some(id => managedHost.has(id));
      const index = pending.findIndex(id => !hostBusy || !managedHost.has(id));
      if (active.size === concurrency || index < 0) {
        await Promise.race(active.values());
        continue;
      }
      const [id] = pending.splice(index, 1);
      active.set(id, Promise.resolve().then(() => {
        if (!signal.aborted) return execute(id);
      }).finally(() => active.delete(id)));
    }
    await Promise.all(active.values());
  } finally { await Promise.allSettled(active.values()); }
}
