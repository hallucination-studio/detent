# @detent/claude-code-bridge

`createAgentRunner(config)` supplies the SDK runner for `createDetentApp(config, { runner })`. The bridge keeps the upstream API key in the parent process and gives each SDK subprocess its own configuration and transcript directory.

## Model access preflight

Run this one-token Messages request from the repository root after building the Detent image. When `AGENT_MODEL` is empty, the probe selects a model from the gateway’s model list. For a Messages-only gateway, supply an accessible model ID with `-e AGENT_MODEL=<model-id>`.

```sh
docker compose run --rm --no-deps -T detent node --input-type=module <<'JS'
const { AGENT_API_KEY, AGENT_BASE_URL, AGENT_MODEL } = process.env;
const base = (AGENT_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
const headers = { 'x-api-key': AGENT_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
const options = { headers, redirect: 'error', signal: AbortSignal.timeout(20000) };
let model = AGENT_MODEL?.trim();
if (!model) {
  const models = await fetch(base + '/v1/models?limit=1', options);
  if (!models.ok) throw Error('Model list HTTP ' + models.status);
  model = (await models.json()).data?.[0]?.id;
  if (!model) throw Error('Set AGENT_MODEL to an available model');
}
const result = await fetch(base + '/v1/messages', { ...options, method: 'POST',
  body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] }) });
console.log('Model ping', result.status);
if (!result.ok) process.exitCode = 1;
JS
```
