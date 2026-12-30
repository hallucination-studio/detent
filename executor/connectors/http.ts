// Keep encoded slashes in their original segment (GitLab project and file IDs).
export function checkedPath(path: string) {
  if (!path.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(path) || !path.isWellFormed() ||
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) throw Error('INVALID_PATH');
  return path;
}
