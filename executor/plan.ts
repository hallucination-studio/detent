import { z } from 'zod';
import { assertSafeJsonValue, getJsonPointer } from './adapters/json-safety.ts';
import { validateFieldValue } from './adapters/schema.ts';
import { digest } from './seal.ts';

export const valueBindingType = z.enum(['string', 'number', 'integer', 'boolean', 'git-commit', 'git-ref', 'repo-path', 'identifier']);
export const fromStepRef = z.strictObject({ $fromStep: z.strictObject({
  stepOrdinal: z.int().nonnegative(), outputPath: z.string().startsWith('/'), type: valueBindingType,
}) });
export const runtimeFactRef = z.strictObject({ $runtimeFact: z.strictObject({
  stepOrdinal: z.int().nonnegative(), field: z.enum(['dispatchedAt', 'effectId', 'outputDigest']),
}) });
export interface PriorStepFact {
  readonly effectId: string;
  readonly dispatchedAt?: string;
  readonly verifiedOutput?: Record<string, unknown>;
  readonly outputDigest?: string;
}

type Reference = z.infer<typeof fromStepRef> | z.infer<typeof runtimeFactRef>;
function walk(value: unknown, bind: (ref: Reference) => unknown): unknown {
  if (Array.isArray(value)) return value.map(v => walk(v, bind));
  if (!value || typeof value !== 'object') return value;
  if (Object.hasOwn(value, '$fromStep')) {
    const ref = fromStepRef.parse(value);
    getJsonPointer(undefined, ref.$fromStep.outputPath);
    return bind(ref);
  }
  if (Object.hasOwn(value, '$runtimeFact')) return bind(runtimeFactRef.parse(value));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    if (k.startsWith('$')) throw Error('UNKNOWN_DIRECTIVE');
    return [k, walk(v, bind)];
  }));
}

export function containsValueBindings(value: unknown, currentOrdinal: number): boolean {
  assertSafeJsonValue(value);
  let found = false;
  walk(value, ref => {
    const { stepOrdinal } = '$fromStep' in ref ? ref.$fromStep : ref.$runtimeFact;
    if (stepOrdinal >= currentOrdinal) throw Error('FORWARD_REFERENCE');
    found = true;
  });
  return found;
}

export function resolveValueBindings(template: unknown, priorSteps: ReadonlyMap<number, PriorStepFact>) {
  assertSafeJsonValue(template);
  const priorOutputDigests: Record<string, string> = {};
  const resolved = walk(template, ref => {
    if ('$runtimeFact' in ref) {
      const { stepOrdinal, field } = ref.$runtimeFact;
      const value = priorSteps.get(stepOrdinal)?.[field];
      if (!value) throw Error('MISSING_RUNTIME_FACT');
      return value;
    }
    const { stepOrdinal, outputPath, type } = ref.$fromStep;
    const prior = priorSteps.get(stepOrdinal);
    if (!prior?.verifiedOutput) throw Error('MISSING_STEP_OUTPUT');
    const value = getJsonPointer(prior.verifiedOutput, outputPath);
    if (value === undefined) throw Error('MISSING_STEP_OUTPUT');
    priorOutputDigests[String(stepOrdinal)] = prior.outputDigest ?? digest(prior.verifiedOutput);
    return validateFieldValue(type, value);
  });
  return { resolved, priorOutputDigests };
}
