import { afterEach, vi } from 'vitest';
import { fixture, population } from '../../effects/tests/fixtures.js';

let active: Awaited<ReturnType<typeof fixture>> | undefined;
export async function setup(count = 279, excluded = 221, total = 100_000, cap = 500) {
  active = await fixture(population(count, excluded, total), cap);
  return active;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await active?.dispose();
  active = undefined;
});
