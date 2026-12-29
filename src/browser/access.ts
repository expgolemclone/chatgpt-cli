import { join } from 'node:path';
import { assertProfileDirectory } from './profiles.ts';
import { readRegularFile, replaceRegularFile } from '../storage/files.ts';
import { waitForPathLock } from '../storage/lock.ts';

export function parseRetryAfter(header: string | undefined): number {
  const value = header?.trim() ?? '';
  const time = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  return new Date(time).getTime() || 0;
}

export class AccessStateError extends Error {
  readonly retryAt?: number;

  constructor(retryAt?: number) {
    super(retryAt === undefined ? 'access_state_invalid' : 'access_cooldown_until_' + new Date(retryAt).toISOString());
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}
const stateFile = '.chatgpt-cli-access.json';

function readAccessState(path: string) {
  assertProfileDirectory(path, true);
  const document = readRegularFile(join(path, stateFile));
  if (document === undefined) return { document, next: 0 };
  let next: unknown;
  try { next = (JSON.parse(document) as { next_allowed_at?: unknown }).next_allowed_at; }
  catch { throw new AccessStateError(); }
  if (typeof next !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(next) || !Number.isFinite(Date.parse(next))) {
    throw new AccessStateError();
  }
  return { document, next: Date.parse(next) };
}

export function checkAccessCooldown(path: string, now = Date.now()): void {
  const { next } = readAccessState(path);
  if (now < next) throw new AccessStateError(next);
}

export const accessCooldownMs = 30 * 60_000;

/** Only serialize the shared read-modify-write, not visits to independent profiles. */
export async function deferAccess(root: string, retryAt = 0): Promise<string> {
  const release = await waitForPathLock(join(root, stateFile));
  try {
    const { document, next } = readAccessState(root);
    const until = new Date(Math.max(next, Date.now() + accessCooldownMs, retryAt)).toISOString();
    replaceRegularFile(join(root, stateFile), JSON.stringify({ next_allowed_at: until }), document);
    return until;
  } finally {
    await release();
  }
}
