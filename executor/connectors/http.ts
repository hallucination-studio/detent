export function checkedPath(path: string, denied: readonly string[] = []) {
  if (!path.startsWith('/') || /[\s\x00-\x1f\x7f]/.test(path) || !path.isWellFormed()) throw Error('INVALID_PATH');
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch { /* keep raw if percent sequence is not UTF-8 */ }
  if (denied.some(prefix => path.startsWith(prefix) || decoded.startsWith(prefix)))
    throw Error('PATH_DENIED');
  return path;
}
