import { parseDocument } from 'yaml';
import type { GitLabClient } from '../gitlab/client.js';

export function hubFrontmatter(raw: string) {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (header) return parseDocument(header[1]);
}

// Read display metadata only. The runtime interprets native agent and skill instructions.
export function hubMarkdownMetadata(raw: string) {
  const doc = hubFrontmatter(raw);
  if (!doc || doc.errors.length) return;
  const name = doc.get('name'), description = doc.get('description');
  if (typeof name === 'string' && name.trim() && typeof description === 'string' && description.trim())
    return { name: name.trim(), description: description.trim() };
}

export async function loadHubSkills(
  gitlab: Partial<Pick<GitLabClient, 'listRepositoryTree' | 'getRepositoryFile'>>, project: number, ref: string,
) {
  if (!gitlab.listRepositoryTree || !gitlab.getRepositoryFile) return [];
  const read = gitlab.getRepositoryFile.bind(gitlab);
  const entries = await gitlab.listRepositoryTree(project, 'skills', ref, true);
  const paths = entries.filter(entry => entry.type === 'blob' && entry.mode !== '120000' &&
    /^skills\/[^/]+\/SKILL\.md$/.test(entry.path)).map(entry => entry.path).sort();
  const skills = await Promise.all(paths.map(async path => {
    const metadata = hubMarkdownMetadata(await read(project, path, ref) ?? '');
    return metadata && { path, ...metadata };
  }));
  return skills.filter(skill => skill !== undefined);
}
