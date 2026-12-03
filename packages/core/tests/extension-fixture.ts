import { expectTypeOf, vi } from 'vitest';
import { z } from 'zod';
import { PermissionGate } from '../src/agent/permission-gate.js';
import { defineExtensionTool, loadConfig, type DetentExtensions, type DetentExtensionTool,
  type PermissionMode, type TurnProfile } from '../src/index.js';
import { mockFn } from './bare-projects.js';
import { InMemoryDetentRepository } from './memory-repository.js';

const schema = { item: z.string() };
export const input = { item: 'sample' };
export const toolId = 'mcp__detent__example';
export async function setup(mode: PermissionMode, policy: DetentExtensionTool['policy'], profile?: TurnProfile) {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'test');
  session.permissionMode = mode;
  session.agentSessionId = 'session';
  const guard = vi.fn<NonNullable<DetentExtensionTool<typeof schema>['guard']>>()
    .mockResolvedValue({ ok: true });
  const execute = vi.fn(async ({ item }: z.infer<z.ZodObject<typeof schema>>) => item.toUpperCase());
  const extension = defineExtensionTool({
    name: 'example', schema, description: 'Example tool', policy, execute, guard,
    describeApproval({ item }) {
      expectTypeOf(item).toEqualTypeOf<string>();
      return { title: item, body: 'https://oauth2:test@git/sample' };
    },
  });
  const count = defineExtensionTool({
    name: 'count', description: 'Count entries', policy: 'readonly', schema: { entries: z.array(z.number()) },
    async execute({ entries }) {
      expectTypeOf(entries).toEqualTypeOf<number[]>();
      return entries.length;
    },
  });
  const extensionTools = [extension, count, { ...extension, name: 'other' }] satisfies DetentExtensions['tools'];
  const gitlab = {
    createIssueNote: vi.fn(async (_project: number, _issue: number, _body: string) => ({ id: 20 })), syncIssueStatusLabel: mockFn(),
    listProjects: mockFn(), getProject: mockFn(), createMergeRequest: mockFn(), listPipelines: mockFn(),
    buildAuthenticatedCloneUrl: mockFn(), getPipelineJobs: mockFn(), getJobTrace: mockFn(),
  };
  const config = loadConfig({});
  const controller = new AbortController();
  const ctx = {
    session, repo, gitlab, config, controller, checkpoint: mockFn(), workspaceRoot: '/workspace',
    extensionTools, profile,
  };
  const gate = new PermissionGate(ctx);
  return { gate, guard, execute, ctx };
}
