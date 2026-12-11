import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

const period = z.object({
  freeze_start: z.string().min(1),
  freeze_end: z.string().min(1),
  cron_timezone: z.string().min(1),
});
export function gitlabFreezeActive(input: unknown, now = new Date()): boolean {
  const periods = z.array(period).parse(input);
  return periods.some((w) => {
    const options = { currentDate: new Date(now.getTime() + 1), tz: w.cron_timezone };
    const start = CronExpressionParser.parse(w.freeze_start, options).prev().getTime();
    const end = CronExpressionParser.parse(w.freeze_end, options).prev().getTime();
    return start > end;
  });
}
