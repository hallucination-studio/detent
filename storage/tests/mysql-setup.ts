import { afterAll } from 'vitest';

// Defer loading the driver so unit tests can still install their driver mocks.
afterAll(async () => {
  const { disposeTestDatabases } = await import('./mysql-harness.js');
  await disposeTestDatabases();
});
