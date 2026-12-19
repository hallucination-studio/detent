import { expect, it } from 'vitest';
import { assertSupportedDriver, selectIsolationDriver } from '../src/isolation/index.js';

it('fails closed for legacy worker-pool and unknown isolation drivers', () => {
  expect(() => assertSupportedDriver({ DETENT_ISOLATION_DRIVER: 'worker-pool' })).toThrow('WORKER_POOL_DISABLED');
  expect(() => assertSupportedDriver({ DETENT_ISOLATION_DRIVER: 'bogus-driver' })).toThrow('UNSUPPORTED_ISOLATION_DRIVER');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'worker-pool' })).toThrow('WORKER_POOL_DISABLED');
  expect(() => selectIsolationDriver('linux', { DETENT_ISOLATION_DRIVER: 'worker-pool' })).toThrow('WORKER_POOL_DISABLED');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'linux' })).toThrow('UNSUPPORTED_ISOLATION_DRIVER');
  expect(assertSupportedDriver({})).toBeUndefined();
});
