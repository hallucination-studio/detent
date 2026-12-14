import { fileURLToPath } from 'node:url';

export const GITLAB_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
