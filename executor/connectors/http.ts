// Decode after splitting so an encoded slash stays inside its route parameter.
export function checkedRouteSegments(path: string): string[] {
  if (!path.startsWith('/') || /\s/.test(path) || !path.isWellFormed() || path.includes('//')) throw Error('INVALID_PATH');
  const body = path.length > 1 && path.endsWith('/') ? path.slice(1, -1) : path.slice(1);
  return (body ? body.split('/') : []).map(raw => {
    let segment: string;
    try { segment = decodeURIComponent(raw); } catch { throw Error('INVALID_PATH'); }
    if (/[\\?#\x00-\x1f\x7f]|%[0-9a-f]{2}/i.test(segment) ||
        segment.split('/').some(part => !part || part === '.' || part === '..')) throw Error('INVALID_PATH');
    return segment;
  });
}

export function checkedPath(path: string, denied: readonly string[] = []) {
  checkedRouteSegments(path);
  const decoded = decodeURIComponent(path);
  if (denied.some(prefix => path.startsWith(prefix) || decoded.startsWith(decodeURIComponent(prefix))))
    throw Error('PATH_DENIED');
  return decoded;
}
