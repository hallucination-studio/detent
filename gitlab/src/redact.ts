const octet = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const privateIPv4 = new RegExp(
  String.raw`(?<!\d\.|\d)(?:(?:10|127)(?:\.${octet}){3}|` +
  String.raw`(?:192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))(?:\.${octet}){2})(?!\.\d|\d)`, 'g');

const paginationToken = '(?:next(?:_?(?:continuation|page))?|continuation|page|cursor)_?token';
// Exempt only the cursor key so credentials in its value still go through the same filters.
const secretAssignment = new RegExp(
  String.raw`\b(?!${paginationToken}\b)\w*(?:API_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD)\b["']?\s*[:=]\s*` +
  String.raw`(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(?<=[?&]\w+=)[^&#\s"',}]*|["']?[^\s"',}]+)`, 'gi');
const secretQuery = new RegExp(
  String.raw`([?&](?!${paginationToken}=)[\w.-]*(?:token|credential|signature|password|key|secret|auth)[\w.-]*=)[^&#\s"'\\<>)]*`, 'gi');

export function redactSecretsOnly(text: string, extraSecrets: readonly string[] = []): string {
  for (const secret of extraSecrets) if (secret) text = text.replaceAll(secret, '[redacted]');
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(secretAssignment, '[redacted]')
    .replace(/\b(?:glpat-|sk-|ghp_|gho_|ghu_|ghs_|github_pat_|xox[baprs]-)[\w.-]+|\bAKIA[0-9A-Z]{16}\b|Bearer\s+[^\s,;"']+|BOT_TURN_TOKEN(?:["']?\s*[:=]\s*["']?[^\s"']+)?/gi, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?/gi, '[redacted]')
    .replace(secretQuery, '$1[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@');
}

export function redactOutbound(text: string, extraSecrets: readonly string[] = [], literal = false): string {
  const clean = redactSecretsOnly(text, extraSecrets)
    .replace(/(?:\[?(?:(?:0:){0,6}::1|(?:0:){7}1|f[cd][a-f0-9]{2}:[a-f0-9:]+|fe[89ab][a-f0-9]:[a-f0-9:%]+)\]?)(?![\da-f:])/gi, '[private]')
    .replace(/\b(?:localhost|[\w.-]+\.(?:internal|local|cluster\.local))\b/gi, '[private]')
    .replace(privateIPv4, '[private]')
    .replace(/\/(?:etc\/(?:passwd|shadow|group|gshadow|sudoers(?:\.d)?|ssh|ssl|pki|kubernetes|rancher|docker|containerd|systemd|detent|hosts|hostname|resolv\.conf)(?:\/|\b)|root\/|var\/run\/|run\/secrets\/|proc\/|workspace\/|opt\/dsh\/)[^\s"'<>()[\]`,;，。；：！？、“”‘’（）【】]*/g, '[workspace]')
    .replace(/\/(?:private\/var\/folders\/|(?:private\/)?tmp\/detent-|Users\/|home\/)[^\s"'<>()[\]`,;，。；：！？、“”‘’（）【】]*/g, '[workspace]');
  return literal ? clean : clean.replace(/(^|\n)(\s*)\/(?=\w)/g, '$1$2&#47;');
}
