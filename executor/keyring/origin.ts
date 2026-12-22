import { isPermittedServiceOrigin } from '../connectors/types.ts';

function isInternalHostname(host: string): boolean {
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(host)) return true;
  if (/\.(?:local|internal|lan|svc|cluster\.local|home\.arpa)$/i.test(host)) return true;
  if (/^\[(?:(?:fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}):|::1\])/i.test(host)) return true;
  return false;
}

export function isPermittedKeyringOrigin(
  rawUrl: string,
  options: { allowInsecureHttp?: boolean; allowedInsecureHosts?: readonly string[] } = {},
): boolean {
  const url = URL.parse(rawUrl);
  if (!url || url.username || url.password || /[?#\\\s\u0000-\u001f\u007f]/.test(rawUrl)) return false;
  if (isPermittedServiceOrigin(rawUrl)) return true;
  if (url.protocol !== 'http:') return false;
  if (options.allowedInsecureHosts?.some(h => h === url.hostname || h === url.host)) return true;
  return options.allowInsecureHttp === true && isInternalHostname(url.hostname);
}
