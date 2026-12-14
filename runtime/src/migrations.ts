import { fileURLToPath } from 'node:url';

export const RUNTIME_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
