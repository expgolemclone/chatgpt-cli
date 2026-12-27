import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { AccessOptions, ChallengeEvent } from './account.ts';
import { assertIdentity, assertProfileDirectory, type Profile } from './profiles.ts';
import { readRegularFile, replaceRegularFile } from '../storage/files.ts';
import { waitForPathLock } from '../storage/lock.ts';

export function manualVerification(browser: { onChallenge(event: ChallengeEvent): Promise<void> },
  report?: AccessOptions['onChallenge']) {
  return {
    manualVerificationMs: 5 * 60_000,
    onChallenge: async (event: ChallengeEvent) => {
      await report?.(event);
      await browser.onChallenge(event);
    },
  };
}

export const nextVisitAt = (since: number) => since + randomInt(30_000, 50_001);

export async function waitForVisit(since: number): Promise<void> {
  const delay = nextVisitAt(since) - Date.now();
  if (delay > 0) await setTimeout(delay);
}

/** The caller holds the profile lock, but Edge can still be opened outside the CLI. */
export async function availableForVisit(profile: Profile, previousEnd?: number): Promise<boolean> {
  const { isProfileRunning } = await import('./processes.ts');
  assertIdentity(profile);
  if (isProfileRunning(profile)) return false;
  if (previousEnd === undefined) return true;
  await waitForVisit(previousEnd);
  assertIdentity(profile);
  return !isProfileRunning(profile);
}

export class AccessStateError extends Error {
  readonly retryAt?: number;

  constructor(retryAt?: number) {
    super(retryAt === undefined ? 'access_state_invalid' : 'access_cooldown_until_' + new Date(retryAt).toISOString());
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}
const stateFile = '.chatgpt-cli-access.json';

function nextAccessTime(path: string): number {
  assertProfileDirectory(path, true);
  const document = readRegularFile(join(path, stateFile));
  if (document === undefined) return 0;
  let next: unknown;
  try { next = (JSON.parse(document) as { next_allowed_at?: unknown }).next_allowed_at; }
  catch { throw new AccessStateError(); }
  if (typeof next !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(next) || !Number.isFinite(Date.parse(next))) {
    throw new AccessStateError();
  }
  return Date.parse(next);
}

function writeAccessState(path: string, nextAllowed: number): string {
  const until = new Date(nextAllowed).toISOString();
  replaceRegularFile(join(path, stateFile), JSON.stringify({ next_allowed_at: until }));
  return until;
}

export function checkAccessCooldown(path: string, now = Date.now()): void {
  const next = nextAccessTime(path);
  if (now < next) throw new AccessStateError(next);
}

export function claimAccess(path: string, now = Date.now()): void {
  checkAccessCooldown(path, now);
  writeAccessState(path, now + 5 * 60_000);
}

export const accessCooldownMs = 30 * 60_000;

/** Only serialize the shared read-modify-write, not visits to independent profiles. */
export async function deferAccess(root: string, retryAt = 0): Promise<string> {
  const release = await waitForPathLock(join(root, stateFile));
  try {
    return writeAccessState(root, Math.max(nextAccessTime(root), Date.now() + accessCooldownMs, retryAt));
  } finally {
    await release();
  }
}
