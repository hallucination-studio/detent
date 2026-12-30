import { isPermittedServiceOrigin } from '../connectors/types.ts';

export function isPermittedKeyringOrigin(
  rawUrl: string,
  options: { allowInsecureHttp?: boolean } = {},
): boolean {
  const url = URL.parse(rawUrl);
  if (!url || url.username || url.password || /[?#\\\s\u0000-\u001f\u007f]/.test(rawUrl)) return false;
  if (isPermittedServiceOrigin(rawUrl)) return true;
  if (url.protocol !== 'http:') return false;
  return options.allowInsecureHttp === true;
}
