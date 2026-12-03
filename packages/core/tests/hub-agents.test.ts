import { expect, it } from 'vitest';
import { loadHubSkills } from '../src/index.js';

it('lists readable top-level skill manifests from the requested revision', async () => {
  const files = ['skills/api/SKILL.md', 'skills/api/examples/SKILL.md', 'skills/invalid/SKILL.md', 'skills/link/SKILL.md'];
  const skills = await loadHubSkills({
    listRepositoryTree: async () => files.map(path => ({
      id: path, path, type: 'blob', name: 'SKILL.md', mode: path.includes('/link/') ? '120000' : '100644',
    })),
    getRepositoryFile: async (project, path, ref) => project === 4 && ref === 'stable' && path.startsWith('skills/api/')
      ? '---\nname: api\ndescription: >-\n  Read API\n  conventions\n---\nInstructions' : null,
  }, 4, 'stable');
  expect(skills).toEqual([{ path: files[0], name: 'api', description: 'Read API conventions' }]);
});
