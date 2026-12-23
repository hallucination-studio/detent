// Passive, executor-only trace. Never persist headers, query strings or bodies.
import { subscribe } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';

const origins = JSON.parse(process.env.E2E_OBSERVE_ORIGINS);
subscribe('undici:request:headers', ({request, response}) => {
  const service = origins[request.origin];
  if (!Object.hasOwn(origins,request.origin) || (request.method !== 'GET' && request.method !== 'HEAD')) return;
  const path = String(request.path ?? '').split('?')[0] || '/';
  appendFileSync(process.env.E2E_OBSERVE_FILE, JSON.stringify({
    service, method:request.method, path, status:response.statusCode, at:Date.now()
  }) + '\n');
});
