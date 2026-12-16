export function redactOutbound(text: string, extraSecrets: readonly string[] = []) {
  for (const secret of extraSecrets) if (secret) text = text.replaceAll(secret, '[redacted]');
  return text
    .replace(/\b(?:glpat-|sk-)[\w.-]+|Bearer\s+[^\s,;"']+|BOT_TURN_TOKEN(?:["']?\s*[:=]\s*["']?[^\s"']+)?/gi, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?|\b(?:0x)?[a-f0-9]{32,}\b/gi, '[redacted]')
    .replace(/([?&][\w.-]*(?:token|credential|signature|password|key|secret|auth)[\w.-]*=)[^&#\s"'\\<>)]*/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)(?:\.\d{1,3}){2,3}\b/g, '[private]')
    .replace(/\/(?:private\/var\/folders\/|(?:private\/)?tmp\/detent-|Users\/|home\/)[^\s"'<>)]*/g, '[workspace]')
    .replace(/(^|\n)(\s*)\/(?=\w)/g, '$1$2&#47;'); // Disable GitLab quick actions.
}
