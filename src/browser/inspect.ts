import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { Page } from 'playwright';
import { AccessStateError, availableForVisit, checkAccessCooldown, claimAccess, deferAccess, manualVerification } from './access.ts';
import { AccountUsageLimitError, accessBlock, assertAccess, emailPattern, isAllowedOrigin, isLoginSurface, observeAccount,
  type AccessOptions, type Account } from './account.ts';
import { launchProfile } from './chromium.ts';
import { assertDedicatedDirectory, assertIdentity, type Profile } from './profiles.ts';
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
  const root = dirname(profile.path);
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
    const { onChallenge, ...settings } = options;
    const access = { ...manualVerification(browser, onChallenge), ...settings };
    observation = observeAccount(page, origin, access.onChallenge);
    stage = 'profile';
    checkAccessCooldown(root);
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    if (!response) throw new InspectionError('navigation_http_none');
    return await inspectPage(page, observation.account, origin, access, expectedEmail);
  } catch (error) {
    if (error instanceof AccessStateError) throw error;
    const blocked = observation && accessBlock(observation.account, stage, error);
    if (blocked) {
      const until = await deferAccess(root, blocked.retryAt);
      const reason = observation?.account.block ? `http_${observation.account.block.status}` : 'access_blocked';
      return result('unknown', `${stage}:${reason}_until_${until}`);
    }
    const reason = error instanceof AccountUsageLimitError ? 'usage_limit'
      : error instanceof InspectionError ? error.message : error instanceof Error ? error.name : 'Error';
    return result('unknown', `${stage}:${reason}`);
  } finally {
    observation?.dispose();
    await browser?.close();
  }
}

export async function inspectProfile(profile: Profile, options: AccessOptions & { url?: string; readyTimeoutMs?: number } = {}): Promise<Inspection> {
  checkAccessCooldown(dirname(profile.path));
  try {
    assertIdentity(profile);
    claimAccess(profile.path);
  } catch (error) {
    const reason = error instanceof AccessStateError ? error.message : error instanceof Error ? error.name : 'Error';
    return result('unknown', `browser_launch:${reason}`);
  }
  return observeProfile(profile, options, emailPattern.test(profile.name) ? profile.name : undefined);
}

export const profileInUse = result('unknown', 'profile_in_use');

/** Keep each profile locked from inspection through the action based on its result. */
export async function* inspectProfiles<T>(
  profiles: Profile[],
  inspect: (profile: Profile) => Promise<Inspection>,
  apply: (profile: Profile, inspection: Inspection) => Promise<T>,
  contention: 'skip' | 'wait' = 'skip',
) {
  let finished: number | undefined;
  for (const profile of profiles) {
    assertDedicatedDirectory(profile.path, false);
    if (!lstatSync(profile.path, { throwIfNoEntry: false })) continue;
    const root = dirname(profile.path);
    const release = contention === 'wait' ? await waitForPathLock(profile.path) : await tryAcquirePathLock(profile.path);
    let outcome: T;
    try {
      if (contention === 'skip' && !lstatSync(profile.path, { throwIfNoEntry: false })) continue;
      const available = release && await availableForVisit(profile, finished);
      if (available) checkAccessCooldown(root);
      const inspection = available ? await inspect(profile) : profileInUse;
      if (inspection.reason !== 'profile_in_use') finished = Date.now();
      if (!['logged_in', 'logged_out', 'unknown'].includes(inspection.status) ||
          !['無料', 'plus', '不明'].includes(inspection.state)) throw new Error('Invalid profile inspection.');
      if (/http_(403|429)|access_cooldown|access_blocked|access_state_invalid/.test(inspection.reason)) {
        throw new Error('Access rejected or cooling down. Remaining profiles were not contacted. ' + inspection.reason);
      }
      if (available) checkAccessCooldown(root);
      outcome = await apply(profile, inspection);
    } finally {
      await release?.();
    }
    yield outcome;
  }
}
