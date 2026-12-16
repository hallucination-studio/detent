import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { z } from 'zod';
import { check, evidencePath, readPrivateJson } from '../evidence.js';

const yes = z.literal(true), zero = z.literal(0), one = z.literal(1);
const run = z.object({
  issue: z.enum(['#323', '#324']), passed: yes, agentArchived: yes, archiveValid: yes, hostRecovered: z.literal(false),
  execution: z.object({ precision: one, recall: one, pending: zero, settled: yes, duplicates: zero }),
});

export function scoreOpenDelivery(raw: unknown) {
  const { runs } = z.object({ passed: yes, runs: z.tuple([run, run]) }).parse(raw);
  check(runs[0].issue === '#323' && runs[1].issue === '#324', 'INVALID_DELIVERY_PAIR');
  return { runs };
}

export function openDelivery() {
  const report = evidencePath('/tmp/detent-e2e-open-delivery-report.json');
  const trace = evidencePath('/tmp/detent-e2e-open-delivery-trace.json');
  const previous = [report, trace].map(path => lstatSync(path, { throwIfNoEntry: false })?.ino);
  const env: NodeJS.ProcessEnv = { ...process.env, DETENT_LIVE_REPORT_PATH: report, DETENT_LIVE_TRACE_PATH: trace,
    DETENT_HOST_RECOVER_ARCHIVE: process.env.DETENT_HOST_RECOVER_ARCHIVE ?? '0' };
  delete env.DETENT_LIVE_ONLY;
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/run-live-open-delivery.ts'], { env, stdio: 'ignore' });
  check(child.status === 0, 'OPEN_DELIVERY_FAILED');
  check([report, trace].every((path, i) => lstatSync(evidencePath(path)).ino !== previous[i]), 'STALE_DELIVERY_EVIDENCE');
  return scoreOpenDelivery(readPrivateJson(report));
}
