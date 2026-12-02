import { z } from 'zod';
import type { GitLabClient } from '../gitlab/client.js';
import { escapeTableCell } from '../gitlab/note-streamer.js';
import { logError } from '../gitlab/redact.js';

const segment = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const nameSchema = z.string().regex(segment);
const normalizedName = nameSchema.toLowerCase();
const channelObject = z.record(z.string(), z.unknown()).refine(value => Object.keys(value).length > 0, 'Expected a nonempty channel object');
const contact = z.union([z.string(), channelObject]);
const userSchema = z.object({
  id: normalizedName,
  display_name: z.string().optional(),
  active: z.boolean().default(true),
  roles: z.array(normalizedName).default([]).transform(roles => [...new Set(roles)]),
  gitlab: z.object({ username: z.string().regex(/^[\p{L}\p{N}_.-]+$/u) }).strict(),
  channels: z.record(z.string(), z.union([contact, z.array(contact).nonempty()])).optional(),
  notify_preferences: z.record(z.string(), z.array(z.string().min(1))).optional(),
});
const directorySchema = z.object({
  version: z.literal(1),
  users: z.array(userSchema),
  groups: z.record(nameSchema, z.array(normalizedName)).default({}),
});

export type HubUser = z.infer<typeof userSchema>;
export type HubUsersDirectory = z.infer<typeof directorySchema>;
export interface HubUsersDocument {
  present: boolean;
  invalid: boolean;
  directory: HubUsersDirectory;
  error?: string;
}
export interface ResolvedUserRefs {
  users: HubUser[];
  includesBot: boolean;
  invalidRefs: string[];
}

function parseUserRef(value: string) {
  if (/^bot$/i.test(value)) return { kind: 'bot', id: '' };
  const match = /^(user|group|role):(.+)$/i.exec(value);
  if (match && segment.test(match[2])) return { kind: match[1].toLowerCase(), id: match[2].toLowerCase() };
}

export function isValidUserRef(value: string): boolean {
  return parseUserRef(value) !== undefined;
}

export function parseHubUsersJson(raw: string): { ok: true; directory: HubUsersDirectory } | { ok: false; error: string } {
  try {
    const { version, users, groups } = directorySchema.parse(JSON.parse(raw));
    const ids = new Set<string>();
    const usernames = new Set<string>();
    for (const user of users) {
      const username = user.gitlab.username.toLowerCase();
      if (ids.has(user.id)) throw new Error('Duplicate user id: ' + user.id);
      if (usernames.has(username)) throw new Error('Duplicate GitLab username: ' + username);
      ids.add(user.id);
      usernames.add(username);
    }
    const normalizedGroups: Record<string, string[]> = Object.create(null);
    for (const [name, members] of Object.entries(groups)) {
      const id = name.toLowerCase();
      if (Object.hasOwn(normalizedGroups, id)) throw new Error('Duplicate group: ' + id);
      for (const member of members) {
        if (!ids.has(member)) throw new Error('Unknown user ' + member + ' in group ' + name);
      }
      normalizedGroups[id] = members;
    }
    return { ok: true, directory: { version, users, groups: normalizedGroups } };
  } catch (error) {
    const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
    const detail = logError('hub-users', issue ? issue.path.join('.') + ': ' + issue.message : error);
    return { ok: false, error: 'Invalid Hub users.json: ' + detail };
  }
}

export async function loadHubUsers(
  gitlab: Partial<Pick<GitLabClient, 'getRepositoryFile'>>, hubProjectId: number, ref: string,
): Promise<HubUsersDocument> {
  const raw = await gitlab.getRepositoryFile?.(hubProjectId, 'users.json', ref);
  const empty: HubUsersDirectory = { version: 1, users: [], groups: {} };
  if (raw == null) return { present: false, invalid: false, directory: empty };
  const result = parseHubUsersJson(raw);
  return result.ok ? { present: true, invalid: false, directory: result.directory }
    : { present: true, invalid: true, directory: empty, error: result.error };
}

export function findHubUserByGitLabUsername(directory: HubUsersDirectory, username: string): HubUser | undefined {
  const name = username.replace(/^@/, '').toLowerCase();
  return directory.users.find(user => user.gitlab.username.toLowerCase() === name);
}

export function findHubUserByChannel(directory: HubUsersDirectory, channel: string, matcher: (value: z.infer<typeof contact>) => boolean):
  { ok: true; user: HubUser } | { ok: false; reason: 'duplicate_channel_identity' | 'not_found' } {
  let found: HubUser | undefined;
  for (const user of directory.users) {
    if (!user.active || !user.channels || !Object.hasOwn(user.channels, channel)) continue;
    const contacts = user.channels[channel];
    if (!(Array.isArray(contacts) ? contacts : [contacts]).some(matcher)) continue;
    if (found) return { ok: false, reason: 'duplicate_channel_identity' };
    found = user;
  }
  return found ? { ok: true, user: found } : { ok: false, reason: 'not_found' };
}

export function hasHubUserRole(directory: HubUsersDirectory, username: string, role: string): boolean {
  const user = findHubUserByGitLabUsername(directory, username);
  return user?.active === true && user.roles.includes(role.toLowerCase());
}

export function listActiveUsersByRole(directory: HubUsersDirectory, role: string): HubUser[] {
  const name = role.toLowerCase();
  return directory.users.filter(user => user.active && user.roles.includes(name));
}

export function resolveUserRefs(directory: HubUsersDirectory, refs: readonly string[]): ResolvedUserRefs {
  const byId = new Map(directory.users.map(user => [user.id, user]));
  const users = new Map<string, HubUser>();
  const invalidRefs: string[] = [];
  let includesBot = false;
  for (const ref of refs) {
    const parsed = parseUserRef(ref);
    if (parsed?.kind === 'bot') {
      includesBot = true;
    } else if (parsed?.kind === 'user' && byId.has(parsed.id)) {
      const user = byId.get(parsed.id)!;
      if (user.active) users.set(user.id, user);
    } else if (parsed?.kind === 'group' && Object.hasOwn(directory.groups, parsed.id)) {
      for (const id of directory.groups[parsed.id]) {
        const user = byId.get(id)!;
        if (user.active) users.set(id, user);
      }
    } else if (parsed?.kind === 'role') {
      for (const user of listActiveUsersByRole(directory, parsed.id)) users.set(user.id, user);
    } else {
      invalidRefs.push(ref);
    }
  }
  return { users: [...users.values()], includesBot, invalidRefs };
}

export function formatUserMentions(users: readonly Pick<HubUser, 'gitlab'>[]): string {
  const mentions = new Map<string, string>();
  for (const { gitlab: { username } } of users) {
    const key = username.toLowerCase();
    if (!mentions.has(key)) mentions.set(key, '@' + escapeTableCell(username));
  }
  return [...mentions.values()].join('、');
}
