import { expect, it } from 'vitest';
import { gitlabFreezeActive } from '../freeze.js';

it('evaluates native weekly GitLab deployment freezes in their configured time zone', () => {
  const windows = [{ freeze_start: '0 19 * * 5', freeze_end: '0 9 * * 1', cron_timezone: 'Asia/Shanghai' }];
  expect(gitlabFreezeActive(windows, new Date('2026-12-11T10:59:59Z'))).toBe(false);
  expect(gitlabFreezeActive(windows, new Date('2026-12-11T11:00:00Z'))).toBe(true);
  expect(gitlabFreezeActive(windows, new Date('2026-12-14T01:00:00Z'))).toBe(false);
  expect(() => gitlabFreezeActive([{ ...windows[0], freeze_start: 'invalid' }])).toThrow();
});
