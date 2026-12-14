import { z } from 'zod';

const path = z.string().min(1).refine(p => !/[\\\x00-\x1f]/.test(p) &&
  p.split('/').every(s => s && s !== '.' && s !== '..'));
export const gitRules = z.strictObject({
  repos: z.array(path), refs: z.array(path), paths: z.array(path),
  defaultBranch: path, productionTagPrefixes: z.array(z.string().min(1)),
  allowProtectedPush: z.boolean().default(false), allowProductionTags: z.boolean().default(false),
});
export const gitPayload = z.strictObject({
  repo: path, ref: path, paths: z.array(path).nonempty(), directPush: z.boolean(),
  commit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
});

export function validateGitPropose(input: z.infer<typeof gitPayload>, policy: z.input<typeof gitRules>) {
  const p = gitPayload.parse(input);
  const r = gitRules.parse(policy);
  if (!r.repos.includes(p.repo) || !r.refs.includes(p.ref) ||
      !p.paths.every(file => r.paths.some(root => file === root || file.startsWith(root + '/'))))
    throw Error('GIT_SCOPE_DENIED');
  const branch = p.ref.replace(/^refs\/heads\//, '');
  if (p.directPush && branch === r.defaultBranch.replace(/^refs\/heads\//, '') && !r.allowProtectedPush)
    throw Error('PROTECTED_BRANCH');
  const tag = p.ref.replace(/^refs\/tags\//, '');
  if (!r.allowProductionTags && r.productionTagPrefixes.some(prefix => tag.startsWith(prefix)))
    throw Error('PRODUCTION_TAG');
}
