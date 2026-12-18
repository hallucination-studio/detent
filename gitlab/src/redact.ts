export function redactSecretsOnly(text: string, extraSecrets: readonly string[] = []): string {
  for (const secret of extraSecrets) if (secret) text = text.replaceAll(secret, '[redacted]');
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\b["']?\s*[:=]\s*(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|["']?[^\s"',}]+)/gi, '[redacted]')
    .replace(/\b(?:glpat-|sk-)[\w.-]+|Bearer\s+[^\s,;"']+|BOT_TURN_TOKEN(?:["']?\s*[:=]\s*["']?[^\s"']+)?/gi, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?|\b(?!(?:0x)?[a-f0-9]{40}\b)(?:0x)?[a-f0-9]{32,}\b/gi, '[redacted]')
    .replace(/([?&][\w.-]*(?:token|credential|signature|password|key|secret|auth)[\w.-]*=)[^&#\s"'\\<>)]*/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@');
}

export function redactOutbound(text: string, extraSecrets: readonly string[] = [], literal = false): string {
  const clean = redactSecretsOnly(text, extraSecrets)
    .replace(/(?:\[?(?:(?:0:){0,6}::1|(?:0:){7}1|f[cd][a-f0-9]{2}:[a-f0-9:]+|fe[89ab][a-f0-9]:[a-f0-9:%]+)\]?)(?![\da-f:])/gi, '[private]')
    .replace(/\b(?:localhost|[\w.-]+\.(?:internal|local|cluster\.local))\b/gi, '[private]')
    .replace(/\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)(?:\.\d{1,3}){2,3}\b/g, '[private]')
    .replace(/\/(?:etc\/(?:passwd|shadow|group|gshadow|sudoers(?:\.d)?|ssh|ssl|pki|kubernetes|rancher|docker|containerd|systemd|detent|hosts|hostname|resolv\.conf)(?:\/|\b)|root\/|var\/run\/|run\/secrets\/|proc\/|workspace\/|opt\/dsh\/)[^\s"'<>()[\]`,;，。；：！？、“”‘’（）【】]*/g, '[workspace]')
    .replace(/\/(?:private\/var\/folders\/|(?:private\/)?tmp\/detent-|Users\/|home\/)[^\s"'<>()[\]`,;，。；：！？、“”‘’（）【】]*/g, '[workspace]');
  return literal ? clean : clean.replace(/(^|\n)(\s*)\/(?=\w)/g, '$1$2&#47;');
}
