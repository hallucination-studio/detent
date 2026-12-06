// Inspect decoded segments before URL normalization. Encoded slashes are valid in project and file names.
export function gitlabApiResource(path: string, body?: unknown) {
  if (!path.startsWith('/api/v4/') || /[#\\\s\p{Cc}]/u.test(path)) throw Error('仅允许 /api/v4/ 相对路径');
  const resource = path.slice('/api/v4'.length);
  const [pathname, query] = resource.split(/\?(.*)/s);
  const decoded = decodeURIComponent(pathname);
  if (/[\\%?#\p{Cc}]/u.test(decoded) || decoded.split('/').slice(1).some(part => !part || part === '.' || part === '..'))
    throw Error('无效的 GitLab API 路径');
  if (/\/secure_files\/[^/]+\/download(?:\.json)?$/i.test(decoded) || /\/terraform\/state\//i.test(decoded))
    throw Error('该 GitLab 资源可能包含未脱敏凭据');
  const scoped = /^\/(?:projects|groups)\//.test(decoded);
  // A scoped token request must not use a second repository or namespace as an unchecked data source.
  const secondary = /(?:^|_|\[)(?:project|group|namespace)(?:s|_(?:id|ids|path|paths))?(?:\[|\]|$)/i;
  function checkBody(value: unknown) {
    if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
      if (secondary.test(key)) throw Error('请分别核验各项目或群组，禁止跨资源参数');
      checkBody(item);
    }
  }
  if (scoped) checkBody(body);
  const params = new URLSearchParams(query);
  const fields = body && typeof body === 'object' ? Object.keys(body) : [];
  for (const key of [...params.keys(), ...fields]) {
    if (/^(?:_method|sudo|.*token)(?:\[|$)/i.test(key)) throw Error('禁止覆盖请求身份或方法');
    if (scoped && (secondary.test(key) || /^(?:id|issue_iid|merge_request_iid)(?:\[|$)/i.test(key))) throw Error('禁止覆盖路径中的资源标识');
  }
  if (fields.some(key => params.has(key))) throw Error('请求参数不能同时出现在 path 和 body');
  return resource;
}

export function isManagedHookWrite(method: string, resource: string, body: unknown) {
  return (method === 'POST' || method === 'PUT') && /^\/projects\/[^/]+\/hooks(?:\/\d+)?$/.test(resource) &&
    !!body && typeof body === 'object' && 'url' in body && body.url === '$detent_webhook';
}

// Only ordinary collaboration endpoints can receive automatic write approval.
// New routes, repository changes (including protected refs), hooks and administration require a human.
export function manualGitLabWrite(method: unknown, path: unknown, body: unknown) {
  if (method === 'GET') return false;
  if (typeof path !== 'string' || !body || typeof body !== 'object' || Array.isArray(body)) return true;
  const route = /^\/api\/v4\/projects\/[^/?]+\/(.+)$/.exec(path)?.[1];
  if (!route) return true;
  if ('labels' in body && typeof body.labels === 'string' &&
      body.labels.split(',').some(label => /^env::(?:prod|production)$/i.test(label.trim()))) return true;
  let fields: string[];
  if (method === 'POST' && route === 'issues') fields = ['title', 'description', 'labels'];
  else if (method === 'PUT' && /^issues\/\d+$/.test(route)) fields = ['title', 'description'];
  else if (method === 'POST' && /^(?:issues|merge_requests)\/\d+\/notes$/.test(route)) fields = ['body'];
  else if ((method === 'POST' && route === 'milestones') || (method === 'PUT' && /^milestones\/\d+$/.test(route)))
    fields = ['title', 'description', 'due_date', 'start_date'];
  else return true;
  return Object.entries(body).some(([key, value]) => !fields.includes(key) || typeof value !== 'string' || /^\s*\//m.test(value));
}
