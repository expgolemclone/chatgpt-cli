import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { Page } from 'playwright';
import { AccessBlockedError, assertAccess, emailPattern, isAllowedOrigin, isLoginSurface, observeAccount, type AccessOptions, type Account } from './account.ts';
import { launchProfile } from './chromium.ts';
import { assertDedicatedDirectory, assertIdentity, assertProfileDirectory, type Profile } from './profiles.ts';
import { readRegularFile, replaceRegularFile } from '../storage/files.ts';
import { tryAcquirePathLock, waitForPathLock } from '../storage/lock.ts';

export interface Inspection {
  status: 'logged_in' | 'logged_out' | 'unknown';
  email_address: string | null;
  state: '無料' | 'plus' | '不明';
  reason: string;
}
class InspectionError extends Error {}

const result = (status: Inspection['status'], reason: string, email_address: string | null = null,
  state: Inspection['state'] = '不明'): Inspection => ({ status, email_address, state, reason });

export function classifyProfile(account: Account, loginVisible: boolean, expectedEmail?: string): Inspection {
  if (account.block) return result('unknown', `http_${account.block.status}`);
  const identity = account.identity;
  if (identity) {
    if (!identity.settled) return result('unknown', 'identity_response_unsettled');
    if (identity.status === 200 && identity.validJson) {
      if (!identity.email) return result('unknown', 'identity_email_missing');
      if (loginVisible) return result('unknown', 'conflicting_login_signals');
      if (expectedEmail && identity.email.toLowerCase() !== expectedEmail.toLowerCase()) {
        return result('unknown', 'account_mismatch');
      }
      if (!account.plan) return result('logged_in', 'plan_response_missing', identity.email);
      if (!account.plan.settled) return result('logged_in', 'plan_response_unsettled', identity.email);
      if (account.plan.status !== 200) return result('logged_in', `plan_http_${account.plan.status}`, identity.email);
      return result('logged_in', account.plan.personal === '不明' ? 'plan_unrecognized' : 'native_profile_confirmed',
        identity.email, account.plan.personal);
    }
    if (identity.status !== 401 || !loginVisible) {
      return result('unknown', identity.status === 200 ? 'identity_response_invalid' : `identity_http_${identity.status}`);
    }
  }
  if (!loginVisible) return result('unknown', 'identity_response_missing');
  if (account.plan?.status === 200 && account.plan.sending !== 'unknown') {
    return result('unknown', 'conflicting_login_signals');
  }
  return result('logged_out', 'login_surface_without_authenticated_identity');
}

function nextAccessTime(path: string): number {
  assertProfileDirectory(path, true);
  const document = readRegularFile(join(path, '.gpt-usage-access.json'));
  if (document === undefined) return 0;
  let next: unknown;
  try { next = (JSON.parse(document) as { next_allowed_at?: unknown }).next_allowed_at; }
  catch { throw new InspectionError('access_state_invalid'); }
  if (typeof next !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(next) || !Number.isFinite(Date.parse(next))) {
    throw new InspectionError('access_state_invalid');
  }
  return Date.parse(next);
}

function writeAccessState(path: string, nextAllowed: number): string {
  const until = new Date(nextAllowed).toISOString();
  replaceRegularFile(join(path, '.gpt-usage-access.json'), JSON.stringify({ next_allowed_at: until }));
  return until;
}

export function checkAccessCooldown(path: string, now = Date.now()): void {
  const next = nextAccessTime(path);
  if (now < next) throw new InspectionError('access_cooldown_until_' + new Date(next).toISOString());
}

export function claimAccess(path: string, now = Date.now()): void {
  checkAccessCooldown(path, now);
  writeAccessState(path, now + 5 * 60_000);
}

export const accessCooldownMs = 30 * 60_000;

export function deferAccess(path: string, retryAt = 0): string {
  return writeAccessState(path, Math.max(nextAccessTime(path), Date.now() + accessCooldownMs, retryAt));
}

/** Classify the current page only after navigation, access, and login signals settle. */
export async function inspectPage(page: Page, account: Account, origin: string,
  options: AccessOptions & { readyTimeoutMs?: number } = {}, expectedEmail?: string): Promise<Inspection> {
  let loginSince: number | undefined;
  let deadline = Date.now() + (options.readyTimeoutMs ?? 15_000);
  for (;;) {
    const waited = await assertAccess(page, account, options);
    deadline += waited;
    let visible: boolean;
    try {
      visible = await isLoginSurface(page, origin);
    } catch (error) {
      if (error instanceof Error && error.message.includes('Execution context was destroyed') && Date.now() < deadline) {
        await setTimeout(250);
        continue;
      }
      throw error;
    }
    if (account.block || account.challengeLimit || account.challenges?.size) continue;
    const now = Date.now();
    loginSince = visible ? (waited ? now : loginSince ?? now) : undefined;
    const redirecting = account.navigationStatus !== undefined &&
      account.navigationStatus >= 300 && account.navigationStatus < 400;
    if (account.navigationStatus !== 200 && (!redirecting || now >= deadline)) {
      throw new InspectionError(`navigation_http_${account.navigationStatus}`);
    }
    if (!isAllowedOrigin(page.url(), origin)) throw new InspectionError('navigation_origin_changed');
    if (now >= deadline || (account.identity?.status === 200 && account.identity.settled && account.plan?.settled)) {
      const inspection = classifyProfile(account, visible, expectedEmail);
      return inspection.status === 'logged_out' && (loginSince === undefined || now - loginSince < 1500)
        ? result('unknown', 'login_surface_not_stable') : inspection;
    }
    await setTimeout(250);
  }
}

/** Observe one profile without submitting messages or issuing private API requests. */
export async function observeProfile(profile: Profile, options: AccessOptions & { url?: string; readyTimeoutMs?: number } = {},
  expectedEmail?: string): Promise<Inspection> {
  let stage = 'browser_launch';
  let browser: Awaited<ReturnType<typeof launchProfile>> | undefined;
  let observation: ReturnType<typeof observeAccount> | undefined;
  try {
    assertIdentity(profile);
    browser = await launchProfile(profile);
    const { page } = browser;
    page.setDefaultTimeout(5000);
    const url = options.url ?? 'https://chatgpt.com/#settings/Account';
    const origin = new URL(url).origin;
    observation = observeAccount(page, origin, options.onChallenge);
    stage = 'profile';
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    if (!response) throw new InspectionError('navigation_http_none');
    return await inspectPage(page, observation.account, origin, options, expectedEmail);
  } catch (error) {
    const reason = observation?.account.block ? `http_${observation.account.block.status}`
      : observation?.account.challenges?.size || error instanceof AccessBlockedError ? 'access_blocked'
      : error instanceof InspectionError ? error.message : error instanceof Error ? error.name : 'Error';
    return result('unknown', `${stage}:${reason}`);
  } finally {
    observation?.dispose();
    await browser?.close();
  }
}

export async function inspectProfile(profile: Profile, options: AccessOptions & { url?: string; readyTimeoutMs?: number } = {}): Promise<Inspection> {
  try {
    assertIdentity(profile);
    claimAccess(profile.path);
  } catch (error) {
    const reason = error instanceof InspectionError ? error.message : error instanceof Error ? error.name : 'Error';
    return result('unknown', `browser_launch:${reason}`);
  }
  const inspection = await observeProfile(profile, options, emailPattern.test(profile.name) ? profile.name : undefined);
  if (/http_(403|429)|access_blocked/.test(inspection.reason)) deferAccess(profile.path);
  return inspection;
}

export const profileInUse = result('unknown', 'profile_in_use');

/** Keep each profile locked from inspection through the action based on its result. */
export async function* inspectProfiles<T>(
  profiles: Profile[],
  inspect: (profile: Profile) => Promise<Inspection>,
  apply: (profile: Profile, inspection: Inspection) => Promise<T>,
  contention: 'skip' | 'wait' = 'skip',
) {
  const { isProfileRunning } = await import('./processes.ts');
  let finished: number | undefined;
  for (const profile of profiles) {
    assertDedicatedDirectory(profile.path, false);
    if (!lstatSync(profile.path, { throwIfNoEntry: false })) continue;
    if (finished !== undefined) await setTimeout(Math.max(0, 30_000 - (Date.now() - finished)));
    const release = contention === 'wait' ? await waitForPathLock(profile.path) : await tryAcquirePathLock(profile.path);
    let outcome: T;
    try {
      if (contention === 'skip' && !lstatSync(profile.path, { throwIfNoEntry: false })) continue;
      if (release) assertIdentity(profile);
      const inspection = !release || isProfileRunning(profile) ? profileInUse : await inspect(profile);
      if (inspection.reason !== 'profile_in_use') finished = Date.now();
      if (!['logged_in', 'logged_out', 'unknown'].includes(inspection.status) ||
          !['無料', 'plus', '不明'].includes(inspection.state)) throw new Error('Invalid profile inspection.');
      if (/http_(403|429)|access_cooldown|access_blocked/.test(inspection.reason)) {
        throw new Error('Access rejected or cooling down. Remaining profiles were not contacted. ' + inspection.reason);
      }
      outcome = await apply(profile, inspection);
    } finally {
      await release?.();
    }
    yield outcome;
  }
}
