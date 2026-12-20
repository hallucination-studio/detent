import { validateFieldMap, type FieldSpec } from './adapters/schema.ts';
import type { HubPlanTemplate } from './hub.ts';

export interface InstantiatedPlanStep {
  readonly operation: string;
  readonly candidate: Record<string, unknown>;
}

export interface InstantiatedPlan {
  readonly steps: InstantiatedPlanStep[];
  readonly businessKey?: string;
}

/**
 * Pure declarative instantiation of a reviewed `hubPlans` template.
 * Validates declared `params` via `validateFieldMap` when present, and performs
 * flat slot substitution (`{var}`) — zero loops, conditionals, or scripting.
 */
export function instantiatePlanTemplate(
  template: HubPlanTemplate,
  vars: Readonly<Record<string, unknown>>,
): InstantiatedPlanStep[] {
  const validated = template.params
    ? validateFieldMap(template.params as Record<string, FieldSpec>, vars)
    : vars;
  function substitute(value: unknown): unknown {
    if (typeof value === 'string') {
      return value.replace(/\{([a-zA-Z][a-zA-Z0-9_.-]{0,63})\}/g, (_match, name: string) => {
        if (!Object.hasOwn(validated, name) || validated[name] === undefined) throw Error(`MISSING_PLAN_VAR:${name}`);
        const bound = validated[name];
        if (typeof bound !== 'string' && typeof bound !== 'number' && typeof bound !== 'boolean') {
          throw Error(`INVALID_PLAN_VAR:${name}`);
        }
        return String(bound);
      });
    }
    if (Array.isArray(value)) return value.map(substitute);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = Object.create(null);
      for (const [k, v] of Object.entries(value)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
          throw Error('INVALID_PLAN_KEY');
        }
        out[k] = substitute(v);
      }
      return out;
    }
    return value;
  }

  return template.steps.map(step => ({
    operation: step.operation,
    candidate: substitute(step.candidate) as Record<string, unknown>,
  }));
}

export function buildCompositeFromPlan(
  template: HubPlanTemplate,
  vars: Readonly<Record<string, unknown>>,
): InstantiatedPlan {
  const steps = instantiatePlanTemplate(template, vars);
  let businessKey: string | undefined;
  if (template.businessKey) {
    const validated = template.params
      ? validateFieldMap(template.params as Record<string, FieldSpec>, vars)
      : vars;
    businessKey = template.businessKey.replace(/\{([a-zA-Z][a-zA-Z0-9_.-]{0,63})\}/g, (_match, name: string) => {
      if (!Object.hasOwn(validated, name) || validated[name] === undefined) throw Error(`MISSING_PLAN_VAR:${name}`);
      return String(validated[name]);
    });
  }
  return { steps, ...(businessKey ? { businessKey } : {}) };
}
