import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { tempRoot } from './files.ts';

export const isLockedError = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ELOCKED';

export function acquirePathLock(path: string): Promise<() => Promise<void>> {
  const target = resolve(path).toLowerCase();
  const key = createHash('sha256').update(target).digest('hex');
  return lockfile.lock(target, {
    lockfilePath: join(tempRoot(), 'chatgpt-cli-' + key + '.lock'),
    realpath: false,
    stale: 120_000,
    update: 10_000,
    retries: 0,
  });
}

export async function tryAcquirePathLock(path: string): Promise<(() => Promise<void>) | undefined> {
  try {
    return await acquirePathLock(path);
  } catch (error) {
    if (isLockedError(error)) return undefined;
    throw error;
  }
}

export async function waitForPathLock(path: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  for (;;) {
    signal?.throwIfAborted();
    const release = await tryAcquirePathLock(path);
    if (release) return release;
    await setTimeout(100, undefined, signal ? { signal } : {});
  }
}
