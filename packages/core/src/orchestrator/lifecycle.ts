import { redactGitUrl } from '../gitlab/client.js';

// An observer failure must not undo a committed decision or strand a waiting turn.
export async function notifyHook(notify: () => void | Promise<void>, secret?: string | readonly string[]) {
  try {
    await notify();
  } catch (error) {
    console.error(redactGitUrl(error instanceof Error ? error.message : String(error), secret));
  }
}
