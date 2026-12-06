import { describe, expect, it } from 'vitest';
import { checkRuleFile, checkSource } from '../../../scripts/lint-guard.js';

const file = 'packages/core/src/example.ts';
const sourceKey = 'packages/core/src/orchestrator/source-key.ts';
const format = 'x'.repeat(81);
const ignore = '// lint-guard:ignore required by the wire format\n';

describe('production source rules', () => {
  it.each([
    ['export class InMemoryStore {}', 'InMemory'],
    ['function InMemoryQueue() {}', 'InMemory'],
    ['const InMemoryQueue = () => []', 'InMemory'],
    ['export { Store as InMemoryStore } from "./store"', 'InMemory'],
    ['try { probe() } catch { /* ignored */ }', 'empty catch'],
    ['try { probe() } catch (error) {}', 'empty catch'],
    ['try { probe() } catch () {}', ''], // Invalid TS must also fail closed.
    ['job.catch(\n async () => {  })', 'empty promise'],
    ['job["catch"](function (error) {})', 'empty promise'],
    ['/' + format + '/gi', 'exceeds 80'],
    ['new RegExp("' + format + '")', 'exceeds 80'],
    ['new RegExp("' + format.slice(1) + '" + "y")', 'exceeds 80'],
    ['const format = "' + format + '"; new RegExp(format)', 'exceeds 80'],
    ['new RegExp(String.raw`' + format + '`)', 'exceeds 80'],
    ['new RegExp(("env-ops/" as const))', 'source keys'],
    ['RegExp(`' + format + '${suffix}`)', 'exceeds 80'],
    [String.raw`/\/rollout\//`, 'source keys'],
    ['new RegExp("^env-ops/")', 'source keys'],
    [ignore + 'export class InMemoryStore {}', 'InMemory'],
    [ignore + String.raw`/env-ops\//`, 'source keys'],
    ['// lint-guard:ignore   \njob.catch(() => {})', 'empty promise'],
    ['// lint-guard:ignore probe\n\njob.catch(() => {})', 'empty promise'],
  ])('rejects %s', (source, detail) => {
    expect(checkSource(file, source)).toEqual([expect.stringContaining(detail)]);
  });

  it.each([
    ['const text = "catch {} /rollout/ class InMemoryStore" // .catch(() => {})', file],
    ['export type { Store as InMemoryOptions } from "./types"', file],
    ['class Store {}\ninterface InMemoryOptions {}', file],
    ['try { probe() } catch (error) { throw error }', file],
    ['job.catch(report); job.catch(() => retry())', file],
    ['/' + format.slice(1) + '/giu', file],
    [ignore + 'new RegExp("' + format + '")', file],
    ['// lint-guard:ignore optional feature probe\ntry { probe() } catch {}', file],
    [String.raw`/\/rollout\//; new RegExp("env-ops/")`, sourceKey],
    ['const route = "/rollout/"; new RegExp(prefix + escaped)', file],
  ])('accepts %s', (source, path) => expect(checkSource(path, source)).toEqual([]));
});

it.each([
  ['{"说明":1}', 12, []],
  ['{"说明":1}', 11, ['exceeds 11 bytes']],
  ['{', 100, ['invalid JSON']],
  ['invalid', 1, ['exceeds 1 bytes', 'invalid JSON']],
] as const)('validates rule JSON and its byte budget', (json, limit, messages) => {
  expect(checkRuleFile(Buffer.from(json), limit)).toEqual(messages.map(text => expect.stringContaining(text)));
});
