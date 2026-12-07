import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { startCasePod } from '../../../scripts/e2e/case-pod.js';

const docker = vi.hoisted(() => ({
  run: vi.fn<(args: string[]) => Promise<{ stdout: string }>>(),
  spawn: vi.fn(),
}));
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: docker.spawn, execFile: Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: (_file: string, args: string[]) => docker.run(args),
  }) };
});
afterEach(() => vi.resetAllMocks());

function missing() { return Object.assign(Error('docker'), { stderr: 'Error: No such container: detent-case-test' }); }

it('waits for create to settle before reaping an interrupted Pod without attaching', async () => {
  const signal = new AbortController();
  let created!: (value: { stdout: string }) => void;
  const creating = new Promise<{ stdout: string }>(resolve => { created = resolve; });
  docker.run.mockReturnValueOnce(creating).mockResolvedValueOnce({ stdout: '' }).mockRejectedValue(missing());
  const pod = startCasePod('image', {}, signal.signal);
  expect(docker.run.mock.calls[0][0].slice(0, 3)).toEqual(['create', '--init', '--name']);
  signal.abort();
  const stopped = pod.stop();
  expect(docker.run).toHaveBeenCalledTimes(1);
  created({ stdout: 'case-id' });
  await expect(pod.started).rejects.toThrow();
  await expect(stopped).resolves.toBe(false);
  await pod.stop();
  expect(docker.spawn).not.toHaveBeenCalled();
  expect(docker.run.mock.calls.map(([args]) => args[0])).toEqual(['create', 'rm', 'inspect']);
});

it('reaps the attached CLI before removal when Docker already lost the container', async () => {
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: vi.fn() });
  docker.spawn.mockReturnValue(child);
  docker.run.mockResolvedValueOnce({ stdout: 'case-id' }).mockRejectedValue(missing());
  const pod = startCasePod('image', {}, new AbortController().signal);
  await pod.started;
  const stopping = Promise.all([pod.stop(), pod.stop()]);
  await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
  expect(docker.run.mock.calls.map(([args]) => args[0])).toEqual(['create', 'stop']);
  child.emit('close');
  expect(await stopping).toEqual([false, false]);
  expect(docker.run.mock.calls.map(([args]) => args[0])).toEqual(['create', 'stop', 'rm', 'inspect']);
});
