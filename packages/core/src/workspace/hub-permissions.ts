import { z } from 'zod';

const settings = z.object({ permissions: z.object({
  deny: z.array(z.string().min(1)).optional(),
  ask: z.array(z.string().min(1)).optional(),
}).optional() });

export function hubPermissions(content: string) {
  // Never import executable hooks, allow rules, or environment overrides from a repository.
  try {
    return settings.parse(JSON.parse(content)).permissions;
  } catch (cause) {
    throw Error('Invalid Hub .claude/settings.json permissions', { cause });
  }
}
