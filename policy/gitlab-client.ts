import { isIPv4 } from 'node:net';

export function required(name: string) {
  const value = process.env[name];
  if (!value) throw Error('missing ' + name);
  return value;
}
function privateHttpHost(hostname: string) {
  if (!isIPv4(hostname)) return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(hostname);
  const [first, second] = hostname.split('.').map(Number);
  return first === 127 || first === 10 || (first === 192 && second === 168) ||
    (first === 172 && second! >= 16 && second! <= 31);
}
export function trustedUrl(raw: string) {
  const url = new URL(raw);
  if (url.username || url.password || url.hash) throw Error('invalid protected endpoint');
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && process.env.DETENT_ALLOW_PRIVATE_HTTP === 'true' && privateHttpHost(url.hostname))
    return url;
  throw Error('invalid protected endpoint');
}
export class GitLabHttpError extends Error {
  constructor(readonly status: number) {
    super('GitLab HTTP ' + status);
  }
}
export class ProtectedGitLab {
  readonly base: URL;
  constructor(
    raw: string,
    private readonly token: string,
  ) {
    this.base = trustedUrl(raw);
  }
  private async request(path: string, method = 'GET', data?: unknown) {
    if (!path.startsWith('/') || path.startsWith('//')) throw Error('invalid API path');
    const response = await fetch(this.base.href.replace(/\/$/, '') + path, {
      method,
      headers: { 'PRIVATE-TOKEN': this.token, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
    });
    if (!response.ok) throw new GitLabHttpError(response.status);
    return response;
  }
  async api<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
    return (await this.request(path, method, data)).json() as Promise<T>;
  }
  async list<T>(path: string): Promise<T[]> {
    const rows: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const response = await this.request(
        path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page,
      );
      const next: T[] = await response.json();
      if (!Array.isArray(next)) throw Error('invalid GitLab collection');
      rows.push(...next);
      if (next.length < 100 || response.headers.get('x-next-page') === '') return rows;
    }
    throw Error('incomplete GitLab collection');
  }
}
