import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

const windowSchema = z.strictObject({
  name: z.string().trim().min(1), timezone: z.string().trim().min(1),
  cron: z.string().trim().min(1), durationMinutes: z.int().positive(),
  allowEmergency: z.boolean().default(false),
});
export type FreezeWindow = z.input<typeof windowSchema>;

export function isInsideFreezeWindow(windows: readonly FreezeWindow[], nowIso: string):
  { frozen: boolean; windowName?: string; allowEmergency?: boolean } {
  const now = Date.parse(z.iso.datetime({ offset: true }).parse(nowIso));
  let match: z.output<typeof windowSchema> | undefined;
  for (const input of windows) {
    const w = windowSchema.parse(input);
    // prev() is exclusive. Search from the next second to include an exact start.
    const currentDate = new Date(Math.floor(now / 1000) * 1000 + 1000);
    const last = CronExpressionParser.parse(w.cron, {
      currentDate, tz: w.timezone, hashSeed: w.name,
    }).prev().getTime();
    if (now - last < w.durationMinutes * 60_000 && (!match || !w.allowEmergency)) match = w;
  }
  return match ? { frozen: true, windowName: match.name, allowEmergency: match.allowEmergency } : { frozen: false };
}
