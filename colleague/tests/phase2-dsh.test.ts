import { expect, it } from 'vitest';
import { projectPublicActivity } from '../../runtime/src/runtime/bridge.ts';

it('projects only native tool phases', () => {
  for (const [name, phase] of Object.entries({ read: 'inspecting', edit: 'editing', bash: 'verifying',
    detent_services: 'inspecting', detent_sql: 'inspecting', detent_http: 'verifying', detent_git: 'verifying',
    detent_ssh: 'verifying', detent_cli: 'verifying', detent_proposal: 'reconciling', detent_watch: 'awaiting-event' }))
    expect(projectPublicActivity([{ type: 'tool/call', name }], 0, 10)).toMatchObject({ phase, total: 1, elapsedMs: 10 });
});
