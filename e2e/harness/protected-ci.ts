import { readFile } from 'node:fs/promises'
import { parse } from 'yaml'
import { z } from 'zod'

const policy = z.object({
  resource_group: z.string().min(1),
  environment: z.string().min(1),
  retry: z.literal(0),
  interruptible: z.literal(false),
})

/** Validate the actual hidden fixture before publishing it to GitLab. */
export async function requireProtectedJob(path: string, job: string, target: string) {
  const ci = z.record(z.string(), z.unknown()).parse(parse(await readFile(path, 'utf8')))
  const pinned = policy.safeParse(ci[job])
  if (!pinned.success || pinned.data.resource_group !== target || pinned.data.environment !== target) {
    throw new Error(`Invalid protected CI job policy: ${job}`)
  }
}
