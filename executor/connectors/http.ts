// Check both the wire spelling and the interpreted path before URL normalization.
export function checkedPath(path: string, denied: readonly string[] = []) {
  if (!path.startsWith('/') || /\s/.test(path) || !path.isWellFormed()) throw Error('INVALID_PATH');
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { throw Error('INVALID_PATH'); }
  if (/[\\?#\x00-\x1f\x7f]|\/\/|%[0-9a-f]{2}/i.test(decoded) ||
      decoded.split('/').some(segment => segment === '.' || segment === '..')) throw Error('INVALID_PATH');
  if (denied.some(prefix => path.startsWith(prefix) || decoded.startsWith(decodeURIComponent(prefix))))
    throw Error('PATH_DENIED');
  return decoded;
}
