import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sourceDir = fileURLToPath(new URL('../migrations/', import.meta.url));
export const GITLAB_MIGRATIONS_DIR = existsSync(sourceDir)
  ? sourceDir : fileURLToPath(new URL('../../../gitlab/migrations/', import.meta.url));
