import { expect, it } from 'vitest';
import { findHubUserByChannel, findHubUserByGitLabUsername, formatUserMentions, hasHubUserRole, isValidUserRef, listActiveUsersByRole,
  loadHubUsers, parseHubUsersJson, resolveUserRefs } from '../src/workflows/hub-users.js';
import { isHubScopePath } from '../src/workspace/hub-paths.js';

const alice = { id: 'ALICE', gitlab: { username: 'Ålice_1' }, display_name: 'Alice',
  roles: ['Editor', 'EDITOR'], channels: { email: 'alice@example.com', chat: { room: 19 } } };
const file = { version: 1, users: [alice, { id: 'bob', gitlab: { username: 'Bob' } },
  { id: 'cal', gitlab: { username: 'Cal' }, roles: ['editor'] },
  { id: 'old', gitlab: { username: 'Former' }, active: false, roles: ['editor'] }],
  groups: { Team: ['BOB', 'old', 'Alice'], Empty: [] } };

function directory() {
  const parsed = parseHubUsersJson(JSON.stringify(file));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.directory;
}

it('normalizes stable identifiers and roles while preserving usernames and channels', () => {
  const { users, groups } = directory();
  expect(users[0]).toEqual({ ...alice, id: 'alice', roles: ['editor'], active: true });
  expect(users[1]).toMatchObject({ active: true, roles: [] });
  expect(groups.team).toEqual(['bob', 'old', 'alice']);
});

it.each([
  ['version', { version: 2 }],
  ['users: Invalid input: expected array', { users: {} }],
  ['Duplicate user id', { users: [alice, { id: 'alice', gitlab: { username: 'other' } }] }],
  ['Duplicate GitLab username', { users: [alice, { id: 'other', gitlab: { username: 'åLICE_1' } }] }],
  ['users.0.id', { users: [{ ...alice, id: '-alice' }] }],
  ['users.0.gitlab.username', { users: [{ ...alice, gitlab: { username: '@alice' } }] }],
  ['users.0.gitlab', { users: [{ ...alice, gitlab: { username: 'alice', id: 37 } }] }],
  ['channels.chat', { users: [{ ...alice, channels: { chat: {} } }] }],
  ['channels.chat', { users: [{ ...alice, channels: { chat: [] } }] }],
  ['bad/group', { groups: { 'bad/group': [] } }],
  ['Duplicate group', { groups: { TEAM: [], team: [] } }],
  ['Unknown user nobody in group Team', { groups: { Team: ['BOB', 'nobody'] } }],
] as const)('reports %s for invalid directory data', (message, fields) => {
  expect(parseHubUsersJson(JSON.stringify({ ...file, ...fields }))).toEqual({ ok: false, error: expect.stringContaining(message) });
});

it.each([
  ['USER:a' + '-'.repeat(63), true], ['Group:Ops.1', true], ['role:read_only', true], ['bOt', true],
  ['user:a' + '-'.repeat(64), false], ['user:', false], ['role:_editor', false], ['group:x:y', false],
  ['user:a\n', false], ['bot:x', false], ['@alice', false], ['user:K', false],
] as const)('validates the entire reference %j', (ref, valid) => {
  expect(isValidUserRef(ref)).toBe(valid);
});

it('resolves overlapping references in first-seen order and reports only malformed or unknown references', () => {
  const dir = directory();
  const invalidRefs = ['user:unknown', 'group:CONSTRUCTOR', '@Bob', 'bot:extra'];
  const result = resolveUserRefs(dir, ['User:Bob', 'GROUP:TEAM', 'Role:Editor', 'BOT', 'user:OLD',
    'group:EMPTY', 'role:unassigned', ...invalidRefs]);
  expect(result).toEqual({ users: [dir.users[1], dir.users[0], dir.users[2]], includesBot: true, invalidRefs });
  expect(resolveUserRefs(dir, ['user:Alice'])).toEqual({ users: [dir.users[0]], includesBot: false, invalidRefs: [] });
  expect(resolveUserRefs(dir, ['group:team']).users.map(user => user.id)).toEqual(['bob', 'alice']);
});

it('matches GitLab handles case-insensitively and grants roles only to active members', () => {
  const dir = directory();
  expect(findHubUserByGitLabUsername(dir, '@former')?.id).toBe('old');
  expect(hasHubUserRole(dir, '@åLICE_1', 'EDITOR')).toBe(true);
  expect(hasHubUserRole(dir, 'former', 'editor')).toBe(false);
  expect(hasHubUserRole(dir, 'Bob', 'editor')).toBe(false);
  const editors = listActiveUsersByRole(dir, 'Editor');
  expect(formatUserMentions([...editors, { gitlab: { username: 'åLICE_1' } }])).toBe('@Ålice_1、@Cal');
});

it('distinguishes absent, invalid and valid files at the requested Hub revision', async () => {
  const files: Record<string, string> = { draft: '{', main: JSON.stringify({ version: 1, users: [alice] }) };
  const getRepositoryFile = async (project: number, path: string, ref: string) =>
    project === 19 && path === 'users.json' ? files[ref] ?? null : null;
  const load = (ref: string) => loadHubUsers({ getRepositoryFile }, 19, ref);
  expect(await load('missing')).toMatchObject({ present: false, invalid: false, directory: { users: [] } });
  expect(await load('draft')).toMatchObject({ present: true, invalid: true, error: expect.stringContaining('users.json'),
    directory: { users: [] } });
  expect(await load('main')).toMatchObject({ present: true, invalid: false, directory: { users: [{ id: 'alice' }], groups: {} } });
  await expect(loadHubUsers({ getRepositoryFile: async () => { throw new Error('HTTP 503'); } }, 19, 'main')).rejects.toThrow('503');
});

it('protects users.json and the workflows tree at the Hub root', () => {
  expect(['notify.json', 'USERS.json', 'workflows', 'Workflows/ocr/global-rule.json'].every(isHubScopePath)).toBe(true);
  expect(['users.json.bak', 'workflows-old/mr', 'src/users.json'].some(isHubScopePath)).toBe(false);
});

it('rejects ambiguous active channel identities while allowing several contacts for one user', () => {
  const contact = { account: 'shared' };
  const parse = (active: boolean) => parseHubUsersJson(JSON.stringify({ version: 1, users: [
    { ...alice, channels: { primary: ['shared', contact] }, notify_preferences: { approval: ['primary'] } },
    { id: 'other', active, gitlab: { username: 'other' }, channels: { primary: contact } },
  ] }));
  for (const active of [true, false]) {
    const parsed = parse(active);
    if (!parsed.ok) throw Error(parsed.error);
    const find = (identity: string) => findHubUserByChannel(parsed.directory, 'primary',
      v => typeof v === 'string' ? v === identity : v.account === identity);
    expect(find('shared')).toMatchObject(active ? { ok: false, reason: 'duplicate_channel_identity' }
      : { ok: true, user: { id: 'alice', notify_preferences: { approval: ['primary'] } } });
    expect(find('missing')).toEqual({ ok: false, reason: 'not_found' });
  }
});
