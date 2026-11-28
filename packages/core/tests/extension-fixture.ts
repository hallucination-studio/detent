import { expectTypeOf, vi } from 'vitest';
import { z } from 'zod';
import { PermissionGate } from '../src/agent/permission-gate.js';
import { defineExtensionTool, loadConfig, type DetentExtensions, type DetentExtensionTool,
  type PermissionMode, type ToolGovernancePolicy, type TurnProfile } from '../src/index.js';
import { InMemoryDetentRepository } from './memory-repository.js';

const schema = { item: z.string() };
export const input = { item: 'sample' };
export const toolId = 'mcp__detent__example';
export async function setup(mode: PermissionMode, policy: ToolGovernancePolicy, profile?: TurnProfile) {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'test');
  session.permissionMode = mode;
  session.agentSessionId = 'session';
  const guard = vi.fn<NonNullable<DetentExtensionTool<typeof schema>['guard']>>()
    .mockResolvedValue({ ok: true });
  const execute = vi.fn(async ({ item }: z.infer<z.ZodObject<typeof schema>>) => item.toUpperCase());
  const extension = defineExtensionTool({
    name: 'example', schema, description: 'Example tool', policy, execute, guard,
    renderApprovalCard(id, { item }) {
      expectTypeOf(item).toEqualTypeOf<string>();
      return id + ' / ' + item + ' / https://oauth2:test@git/sample';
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
    createIssueNote: vi.fn(async () => ({ id: 20 })), syncIssueStatusLabel: vi.fn(),
    listProjects: vi.fn(), getProject: vi.fn(), createMergeRequest: vi.fn(), listPipelines: vi.fn(),
    buildAuthenticatedCloneUrl: vi.fn(), getPipelineJobs: vi.fn(), getJobTrace: vi.fn(),
  };
  const config = loadConfig({});
  const controller = new AbortController();
  const ctx = {
    session, repo, gitlab, config, controller, checkpoint: vi.fn(), workspaceRoot: '/workspace',
    extensionTools, profile,
  };
  const gate = new PermissionGate(ctx);
  return { gate, guard, execute, ctx };
}
