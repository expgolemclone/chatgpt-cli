import { createHash, randomInt, randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AccountMismatchError, BusinessAccountError, runChat } from './chat.ts';
import { profileDeletion } from './profile-deletion.ts';
import { maintainProfiles, type LoginObservation } from './profile-maintenance.ts';
import { accessCooldownMs, checkAccessCooldown, deferAccess } from './browser/access.ts';
import { AccessBlockedError, AccountUsageLimitError, emailPattern } from './browser/account.ts';
import { assertStandardUser, launchProfile } from './browser/chromium.ts';
import { manualVerification } from './browser/notice.ts';
import { assertDedicatedDirectory, assertIdentity, listProfiles, removeProfile, type Profile } from './browser/profiles.ts';
import { generateSessions, sessionCount, type Prompt } from './prompts/generate.ts';
import { accountKey, readSendHistory, type SendHistory } from './storage/history.ts';
import { tryAcquirePathLock } from './storage/lock.ts';

const dayMs = 24 * 60 * 60_000;
const nextVisitAt = (since: number) => since + randomInt(30_000, 50_001);

async function waitUntil(target: number) {
  const delay = target - Date.now();
  if (delay > 0) await setTimeout(delay);
}

class SkipAccountError extends Error {
  readonly reason: 'duplicate-account' | 'usage-limit';
  constructor(reason: SkipAccountError['reason'], until?: number) {
    super(until ? `${reason} until ${new Date(until).toISOString()}` : reason);
    this.reason = reason;
  }
}

interface Batch {
  profile: Profile;
  details: { profile: string; profileId: string; session: number };
  release?: () => Promise<void>;
  account?: { id: string; email: string; sessions: Prompt[][] };
}

interface Visit {
  sent: boolean;
  email?: string;
  limit?: { accountId: string | undefined; usageLimitedUntil: string };
}

type Outcome = 'completed' | 'failed' | 'skipped' | 'continue';

function selectTargets(selected: Profile[], history: SendHistory, explicit: boolean, startedAt: number) {
  // History can defer a visit, never authorize a submission. Only live observations renew the deferral.
  const deferred: { profile: string; profileId: string; reason: string; until?: string }[] = [];
  const profiles = selected.filter(profile => {
    const until = history.usageLimitedUntil.get(profile.id);
    if (until && until > startedAt) {
      deferred.push({ profile: profile.name, profileId: profile.id, reason: 'usage-limit', until: new Date(until).toISOString() });
      return false;
    }
    const latest = history.latestById.get(profile.id);
    if (explicit || !latest || latest.name !== profile.name.toLowerCase() ||
        latest.result === 'eligible' || startedAt - latest.time >= dayMs) return true;
    deferred.push({ profile: profile.name, profileId: profile.id, reason: latest.result });
    return false;
  });
  return { profiles, deferred };
}

function preview({ profiles, deferred }: ReturnType<typeof selectTargets>, history: SendHistory, seed: string) {
  const usedCases = new Set<string>();
  console.log(JSON.stringify({
    seed,
    profiles: profiles.map(profile => ({
      name: profile.name,
      sessions: generateSessions(profile.id, seed, history.prompts.get(profile.id), usedCases),
    })),
    ...(deferred.length && { deferred: deferred.map(({ profile, reason }) => ({ name: profile, reason })) }),
    accounts: 'unverified',
    prompts: 'examples; actual prompts depend on verified accounts',
  }, null, 2));
}

async function startRun(root: string, logs: string, seed: string, startedAt: number, explicit: boolean, targets: ReturnType<typeof selectTargets>) {
  const { profiles, deferred } = targets;
  const { isProfileRunning } = await import('./browser/processes.ts');
  mkdirSync(logs, { recursive: true });
  const logFile = join(logs, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.jsonl`);
  const log = (event: string, details: Record<string, unknown> = {}) => {
    appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), event, ...details }) + '\n', 'utf8');
  };
  log('started', { command: 'send', seed, profiles: profiles.length + deferred.length, logFile });
  for (const entry of deferred) {
    log('profile-deferred', entry);
    console.error(entry.until ? `${entry.profile}: usage limit until ${entry.until}.`
      : `${entry.profile}: not reopened after recent ${entry.reason}.`);
  }
  return {
    root, logs, seed, startedAt, explicit, logFile, log, isProfileRunning, observed: new Map<Profile, LoginObservation>(),
    accountLocks: new Map<string, () => Promise<void>>(), usedCases: new Set<string>(),
    offers: new Map<string, number>(), lastVisitEnd: 0, lastSend: 0, lastCompleted: 0, stopReason: '',
  };
}

type Run = Awaited<ReturnType<typeof startRun>>;

function checkSharedAccess(run: Run) {
  try { checkAccessCooldown(run.root); }
  catch (error) {
    run.stopReason = 'Shared access check failed; stopping all sends.';
    throw error;
  }
}

// Reserve the verified account before either an offer or the first prompt. Keep the lock through the end of the run.
async function reserveAccount(run: Run, batch: Batch, email: string) {
  const id = accountKey(email);
  if (batch.account?.id === id) return batch.account;
  if (batch.account) throw new Error('Account changed between visits.');
  const { accountLocks, root, logs, startedAt, seed, usedCases } = run;
  if (accountLocks.has(id)) throw new SkipAccountError('duplicate-account');
  const release = await tryAcquirePathLock(join(dirname(root), '.send-account', id));
  if (!release) throw new SkipAccountError('duplicate-account');
  accountLocks.set(id, release);
  let history;
  try {
    history = readSendHistory(logs, startedAt);
  } catch (error) {
    run.stopReason = 'Cannot read shared send history; stopping all sends.';
    throw error;
  }
  if (history.overlappingAccounts.has(id)) {
    accountLocks.delete(id);
    await release();
    throw new SkipAccountError('duplicate-account');
  }
  const limits = history.usageLimitedUntil;
  const until = Math.max(limits.get(id) ?? 0, limits.get(batch.profile.id) ?? 0);
  if (until > Date.now()) throw new SkipAccountError('usage-limit', until);
  const sessions = generateSessions(id, seed, history.prompts.get(id), usedCases);
  run.offers = history.notifiedOffers;
  batch.account = { id, email, sessions };
  return batch.account;
}

async function runSessions(run: Run, batch: Batch, visit: Visit, browser: Awaited<ReturnType<typeof launchProfile>>, only: boolean) {
  const { profile, details } = batch;
  const { log } = run;
  const { page } = browser;
  const expectedEmail = batch.account?.email ?? (emailPattern.test(profile.name) ? profile.name : undefined);
  let freshChat = true;
  const startSession = () => {
    log('session-started', details);
    console.error(`${profile.name}: session ${details.session}/${sessionCount}.`);
  };
  startSession();
  await runChat(page, async email => {
    visit.email = email;
    const account = await reserveAccount(run, batch, email);
    return account.sessions[details.session - 1]!;
  }, {
    ...(expectedEmail && { expectedEmail }),
    onIdentity: email => { visit.email = email; },
    ...manualVerification(browser, event => log('challenge', { ...details, ...event })),
    beforeRequest: () => checkSharedAccess(run),
    beforeSend: () => waitUntil(Math.max(
      freshChat ? Date.now() + randomInt(2_000, 5_001) : 0,
      nextVisitAt(run.lastSend),
      run.lastCompleted + randomInt(10_000, 25_001),
    )),
    // Only consecutive visits can share Edge without changing round-robin order.
    nextSession: async () => {
      if (!only || !batch.account || details.session === sessionCount) return;
      log('session-completed', details);
      await waitUntil(nextVisitAt(Date.now()));
      checkSharedAccess(run);
      details.session++;
      freshChat = true;
      startSession();
      return batch.account.sessions[details.session - 1];
    },
    onOffer: async (email, text) => {
      const { id: accountId } = await reserveAccount(run, batch, email);
      const { offers } = run;
      const offerId = createHash('sha256').update(accountId).update(text.toLowerCase()).digest('hex');
      if (Date.now() - (offers.get(offerId) ?? 0) < dayMs) return;
      await browser.onOffer(text);
      offers.set(offerId, Date.now());
      log('offer-notified', { ...details, accountId, offerId });
    },
    onEvent: (event, prompt, round, personalPlan, reasoning) => {
      if (!batch.account) throw new Error('Cannot send before reserving the account.');
      if (event === 'sending') {
        visit.sent = true;
        freshChat = false;
        run.lastSend = Date.now();
      } else if (event === 'completed') {
        run.lastCompleted = Date.now();
      }
      log(event, {
        ...details, accountId: batch.account.id, plan: personalPlan === 'plus' ? 'plus' : 'free',
        reasoning, round, promptId: prompt.id, url: page.url(),
      });
    },
  });
  if (visit.sent) await setTimeout(randomInt(3_000, 7_001));
}

async function visitProfile(run: Run, batch: Batch, visit: Visit, only: boolean) {
  const browser = await launchProfile(batch.profile);
  try {
    await runSessions(run, batch, visit, browser, only);
  } catch (error) {
    // Record limits before closing: a failed close must not mask an access restriction.
    if (error instanceof AccountUsageLimitError) {
      visit.limit = {
        accountId: error.email ? accountKey(error.email) : batch.account?.id,
        usageLimitedUntil: new Date(Date.now() + accessCooldownMs).toISOString(),
      };
    } else if (error instanceof AccessBlockedError) {
      run.stopReason = 'Access blocked; stopping all sends.';
      const until = await deferAccess(run.root, error.retryAt);
      run.stopReason = `Access blocked; stopping all sends until ${until}. Check ChatGPT manually.`;
    }
    throw error;
  } finally {
    await browser.close();
    if (visit.email) run.observed.set(batch.profile, { email: visit.email });
  }
}

function classifyFailure(run: Run, batch: Batch, visit: Visit, error: unknown): Outcome {
  const { profile, details } = batch;
  const { log, explicit, stopReason } = run;
  if (error instanceof AccountMismatchError) {
    run.observed.delete(profile);
    if (error.login && details.session === 1 && !batch.account && !visit.sent) run.observed.set(profile, error.login);
  }
  if (error instanceof SkipAccountError || error instanceof AccountMismatchError) {
    const reason = error instanceof SkipAccountError ? error.reason : 'account-mismatch';
    log('profile-skipped', { ...details, reason });
    console.error(`${profile.name}: skipped because of ${error instanceof SkipAccountError ? error.message : reason}.`);
    return explicit && error instanceof SkipAccountError ? 'failed' : 'skipped';
  }
  if (error instanceof BusinessAccountError) {
    if (error.email) run.observed.set(profile, { email: error.email });
    log('profile-skipped', { ...details, ...(error.email && { accountId: accountKey(error.email) }), reason: 'business-workspace' });
    console.error(`${profile.name}: skipped because a Business workspace is present.`);
    return 'skipped';
  }
  const deletion = profileDeletion(error);
  if (deletion) {
    run.observed.delete(profile);
    try {
      if (run.isProfileRunning(profile)) throw new Error('Profile is in use; it was not deleted.');
      removeProfile(profile);
      log('profile-deleted', { ...details, reason: deletion.reason });
      console.error(`${profile.name}: deleted the ${deletion.description}.`);
      if (!visit.sent) return explicit ? 'failed' : 'skipped';
      error = new Error(deletion.afterSubmission);
    } catch (deletionError) {
      error = deletionError;
    }
  }
  log('profile-failed', { ...details, ...visit.limit, error: String(error) });
  const reason = stopReason || (visit.limit ? `Account paused until ${visit.limit.usageLimitedUntil}.`
    : visit.sent ? 'Review the result before sending again.' : 'Skipping this profile.');
  console.error(`${profile.name}: ${error instanceof Error ? error.message : String(error)} ${reason}`);
  if (stopReason) log('batch-stopped', { ...details, reason: stopReason });
  return 'failed';
}

async function nextVisit(run: Run, batch: Batch, only: boolean): Promise<Outcome> {
  const { profile, details } = batch;
  const { log, explicit, isProfileRunning } = run;
  const visit: Visit = { sent: false };
  run.observed.delete(profile);
  try {
    if (!batch.release) {
      const release = await tryAcquirePathLock(profile.path);
      if (!release) {
        log('profile-skipped', { ...details, reason: 'in-use' });
        console.error(`${profile.name}: skipped because another chatgpt-cli command is using this profile.`);
        return explicit ? 'failed' : 'skipped';
      }
      batch.release = release;
    }
    assertDedicatedDirectory(profile.path, false);
    if (!lstatSync(profile.path, { throwIfNoEntry: false })) {
      if (explicit) throw new Error('Dedicated profile directory is missing. Run chatgpt-cli login to create a profile.');
      log('profile-skipped', { ...details, reason: 'missing' });
      console.error(`${profile.name}: skipped because the profile directory was removed or renamed.`);
      return 'skipped';
    }
    // Edge can be opened outside the CLI while the profile lock is held.
    assertIdentity(profile);
    let busy = isProfileRunning(profile);
    if (!busy && run.lastVisitEnd) {
      await waitUntil(nextVisitAt(run.lastVisitEnd));
      assertIdentity(profile);
      busy = isProfileRunning(profile);
    }
    if (busy) {
      log('profile-skipped', { ...details, reason: 'in-use' });
      console.error(`${profile.name}: close the dedicated browser before sending.`);
      return 'failed';
    }
    checkSharedAccess(run);
    try {
      await visitProfile(run, batch, visit, only);
    } finally {
      run.lastVisitEnd = Date.now();
    }
    log('session-completed', details);
    if (details.session === sessionCount) {
      log('profile-completed', details);
      return 'completed';
    }
    details.session++;
    return 'continue';
  } catch (error) {
    return classifyFailure(run, batch, visit, error);
  }
}

export async function send(root: string, profileName?: string, seed: string = randomUUID(), dryRun = false): Promise<void> {
  const startedAt = Date.now();
  const selected = listProfiles(root, profileName);
  if (!selected.length) throw new Error('No dedicated profiles. Run chatgpt-cli login to create one.');
  const logs = join(dirname(root), 'logs');
  if (!dryRun) {
    await assertStandardUser();
    checkAccessCooldown(root);
  }
  const history = readSendHistory(logs);
  const explicit = profileName !== undefined;
  const targets = selectTargets(selected, history, explicit, startedAt);
  if (dryRun) return preview(targets, history, seed);

  const run = await startRun(root, logs, seed, startedAt, explicit, targets);
  const pending = new Set<Batch>(targets.profiles.map(profile => ({
    profile, details: { profile: profile.name, profileId: profile.id, session: 1 },
  })));
  let completed = 0;
  let failed = explicit ? targets.deferred.length : 0;
  try {
    while (pending.size && !run.stopReason) {
      for (const batch of pending) {
        const outcome = await nextVisit(run, batch, pending.size === 1);
        if (outcome === 'continue') continue;
        await batch.release?.();
        pending.delete(batch);
        if (outcome === 'completed') completed++;
        if (outcome === 'failed') failed++;
        if (run.stopReason) break;
      }
    }
    if (!run.stopReason) await maintainProfiles(root, run.observed, change => {
      const { name: profile, id: profileId } = change.profile;
      if (change.action === 'renamed') {
        run.log('profile-renamed', { profile, profileId, name: change.name });
        console.log(`${profile}: renamed to ${change.name}.`);
      } else if (change.action === 'canceled') {
        run.log('profile-deleted', { profile, profileId, reason: 'canceled-workspace' });
        console.log(`${profile}: deleted the browser profile after reconfirming the login and workspace cancellation.`);
      } else if (change.action === 'duplicate') {
        run.log('profile-deleted', { profile, profileId, reason: 'duplicate-account', keptId: change.kept.id });
        console.log(`${profile}: removed duplicate, kept ${change.kept.name}.`);
      } else {
        run.log('profile-kept', { profile, profileId, reason: change.reason });
        console.error(`${profile}: kept, ${change.reason}.`);
      }
    });
    const remaining = pending.size;
    const skipped = selected.length - completed - failed - remaining;
    run.log('finished', { success: !failed, completed, failed, skipped, remaining });
    if (failed) process.exitCode = 1;
    const summary = `${completed} completed, ${failed} failed, ${skipped} skipped, ${remaining} remaining.`;
    const status = run.stopReason ? 'stopped' : failed ? 'finished with errors' : 'complete';
    console.log(`Send ${status}. ${summary} Log: ${run.logFile}`);
  } finally {
    await Promise.allSettled([
      ...[...pending].map(batch => batch.release?.()),
      ...[...run.accountLocks.values()].map(release => release()),
    ]);
  }
}
