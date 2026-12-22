import { z } from 'zod';
import { digest } from '../../executor/seal.ts';

const id = z.int().positive();
const baseHook = z.object({
  object_kind: z.enum(['issue', 'merge_request', 'note']),
  project: z.object({ id, path_with_namespace: z.string().optional() }), user: z.object({ id }),
  issue: z.object({ iid: id }).optional(), merge_request: z.object({ iid: id }).optional(),
  object_attributes: z.object({ id, iid: id.optional(), action: z.string().optional(), system: z.boolean().optional(),
    internal: z.boolean().optional(), confidential: z.boolean().optional(), discussion_id: z.string().optional(),
    type: z.string().nullable().optional(), noteable_type: z.string().optional() }),
});

const pipelineHook = z.object({
  object_kind: z.literal('pipeline'), project: z.object({ id, path_with_namespace: z.string().optional() }), user: z.object({ id }).optional(),
  object_attributes: z.object({ id, ref: z.string(), sha: z.string(), status: z.string(), source: z.string().optional() }),
  merge_request: z.object({ iid: id, source_branch: z.string().optional(), target_branch: z.string().optional() }).nullable().optional(),
});
const pushHook = z.object({
  object_kind: z.literal('push'), project: z.object({ id, path_with_namespace: z.string().optional() }), user_id: id.optional(), ref: z.string(),
  before: z.string(), after: z.string(), total_commits_count: z.int().nonnegative().optional(),
});
export const hook = z.discriminatedUnion('object_kind', [
  baseHook.extend({ object_kind: z.literal('issue') }),
  baseHook.extend({
    object_kind: z.literal('merge_request'),
    object_attributes: baseHook.shape.object_attributes.extend({
      last_commit: z.object({ id: z.string() }).optional(),
      source_branch: z.string().optional(), target_branch: z.string().optional(),
      state: z.string().optional(), oldrev: z.string().optional(),
    }),
  }),
  baseHook.extend({ object_kind: z.literal('note') }), pipelineHook, pushHook,
]);
export type GitLabHookEvent = z.infer<typeof hook>;
export type PipelineEvent = z.infer<typeof pipelineHook>;
export type PushEvent = z.infer<typeof pushHook>;

export function gitlabEventKey(event: GitLabHookEvent): string {
  if (event.object_kind === 'push') return digest([event.project.id, event.object_kind, event.ref, event.before, event.after]);
  if (event.object_kind === 'pipeline') {
    const { id, ref, sha, status } = event.object_attributes;
    return digest([event.project.id, event.object_kind, id, ref, sha, status]);
  }
  const { project, object_kind, object_attributes, user } = event;
  const key = [project.id, object_kind, object_attributes.id, object_attributes.action ?? 'create', user.id];
  if (object_kind === 'merge_request' && object_attributes.action === 'update' && object_attributes.last_commit?.id)
    key.push(object_attributes.last_commit.id);
  return digest(key);
}
