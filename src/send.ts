import { createHash, randomInt, randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AccountMismatchError, BusinessAccountError, LoginRequiredError, runChat } from './chat.ts';
import { accessCooldownMs, availableForVisit, checkAccessCooldown, deferAccess, manualVerification, nextVisitAt, waitForVisit } from './browser/access.ts';
import { AccessBlockedError, AccountUsageLimitError, emailPattern } from './browser/account.ts';
import { visitPages } from './browser/browse.ts';
import { assertStandardUser, launchProfile } from './browser/chromium.ts';
import { assertDedicatedDirectory, listProfiles, removeProfile, selectProfiles } from './browser/profiles.ts';
import { planPages } from './browser/topics.ts';
import { generateSessions, sessionCount, type Prompt } from './prompts/generate.ts';
import { accountKey, promptHistoryFor, promptHistoryForAccount, readSendHistory } from './storage/history.ts';
import { tryAcquirePathLock } from './storage/lock.ts';

const minReadGapMs = 10_000;
const readJitterMs = 15_000;
const landingDelayMs = () => randomInt(2_000, 5_001);
const minClosePauseMs = 3_000;
const closeJitterMs = 4_000;
const dayMs = 24 * 60 * 60_000;
class SkipAccountError extends Error {
  readonly reason: 'duplicate-account' | 'usage-limit';
  constructor(reason: SkipAccountError['reason'], until?: number) {
    super(until ? `${reason} until ${new Date(until).toISOString()}` : reason);
    this.reason = reason;
  }
}

export async function send(root: string, profileName?: string, seed: string = randomUUID(), dryRun = false, withBrowse = false): Promise<void> {
  const startedAt = Date.now();
  const base = dirname(root);
  const collection = listProfiles(root);
  const selectedProfiles = selectProfiles(collection, profileName);
  if (!selectedProfiles.length) throw new Error('No dedicated profiles. Run chatgpt-cli login to create one.');
  const logs = join(base, 'logs');
  if (!dryRun) {
    await assertStandardUser();
    checkAccessCooldown(root);
  }
  const history = readSendHistory(logs);
  // History can defer a visit, never authorize a submission. Only live observations renew the deferral.
  const deferred: { profile: string; profileId: string; reason: string; until?: string }[] = [];
  const profiles = selectedProfiles.filter(profile => {
    const until = history.usageLimitedUntil.get(profile.id);
    if (until && until > startedAt) {
      deferred.push({ profile: profile.name, profileId: profile.id, reason: 'usage-limit', until: new Date(until).toISOString() });
      return false;
    }
    const latest = history.latestById.get(profile.id);
    if (profileName !== undefined || !latest || latest.name !== profile.name.toLowerCase() ||
        latest.result === 'eligible' || startedAt - latest.time >= dayMs) return true;
    deferred.push({ profile: profile.name, profileId: profile.id, reason: latest.result });
    return false;
  });
  const pagesById = withBrowse ? planPages(collection, seed) : undefined;
  const usedCases = new Set<string>();
  if (dryRun) {
    console.log(JSON.stringify({
      seed,
      profiles: profiles.map(profile => ({
        name: profile.name,
        pages: pagesById?.get(profile.id),
        sessions: generateSessions(profile.id, seed, promptHistoryFor(history, profile), usedCases),
      })),
      ...(deferred.length && { deferred: deferred.map(({ profile, reason }) => ({ name: profile, reason })) }),
      accounts: 'unverified',
      prompts: 'examples; actual prompts depend on verified accounts',
    }, null, 2));
    return;
  }
  const batches = profiles.map(profile => ({
    profile,
    details: { profile: profile.name, profileId: profile.id, session: 1 },
    accountId: undefined as string | undefined,
    email: undefined as string | undefined,
    releaseProfile: undefined as (() => Promise<void>) | undefined,
    sessions: [] as Prompt[][],
  }));
  const { isProfileRunning } = await import('./browser/processes.ts');
  mkdirSync(logs, { recursive: true });
  const logFile = join(logs, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.jsonl`);
  const log = (event: string, details: Record<string, unknown> = {}) => {
    appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), event, ...details }) + '\n', 'utf8');
  };
  log('started', { command: 'send', seed, ...(withBrowse && { withBrowse }), profiles: selectedProfiles.length, logFile });
  for (const entry of deferred) {
    log('profile-deferred', entry);
    console.error(entry.until ? `${entry.profile}: usage limit until ${entry.until}.`
      : `${entry.profile}: not reopened after recent ${entry.reason}.`);
  }
  const accountLocks = new Map<string, () => Promise<void>>();
  let completed = 0;
  let failed = profileName === undefined ? 0 : deferred.length;
  let stopReason: string | undefined;
  const checkSharedAccess = () => {
    try { checkAccessCooldown(root); }
    catch (error) {
      stopReason = 'Shared access check failed; stopping all sends.';
      throw error;
    }
  };
  const waitForNextVisit = async () => {
    await waitForVisit(Date.now());
    checkSharedAccess();
  };
  let lastVisitEnd: number | undefined;
  let lastSend = 0;
  let lastCompleted = 0;
  const dropBatch = async (batch: (typeof batches)[number]) => {
    const index = batches.indexOf(batch);
    if (index === -1) return;
    batches.splice(index, 1);
    // Keep the verified account locked until the run finishes, even after an uncertain submission.
    await batch.releaseProfile?.();
  };
  try {
    sending: while (batches.length) {
      for (const batch of [...batches]) {
        const { profile, details } = batch;
        let visited = false;
        let sentInVisit = false;
        let freshChat = true;
        let usageLimit: { accountId: string | undefined; usageLimitedUntil: string } | undefined;
        try {
          if (!batch.releaseProfile) {
            const release = await tryAcquirePathLock(profile.path);
            if (!release) {
              await dropBatch(batch);
              if (profileName !== undefined) failed++;
              log('profile-skipped', { ...details, reason: 'in-use' });
              console.error(`${profile.name}: skipped because another chatgpt-cli command is using this profile.`);
              continue;
            }
            batch.releaseProfile = release;
          }
          assertDedicatedDirectory(profile.path, false);
          if (!lstatSync(profile.path, { throwIfNoEntry: false })) {
            await dropBatch(batch);
            if (profileName !== undefined) {
              throw new Error('Dedicated profile directory is missing. Run chatgpt-cli login to create a profile.');
            }
            log('profile-skipped', { ...details, reason: 'missing' });
            console.error(`${profile.name}: skipped because the profile directory was removed or renamed.`);
            continue;
          }
          if (!await availableForVisit(profile, lastVisitEnd)) {
            await dropBatch(batch);
            failed++;
            log('profile-skipped', { ...details, reason: 'in-use' });
            console.error(`${profile.name}: close the dedicated browser before sending.`);
            continue;
          }
          checkSharedAccess();
          const startSession = () => {
            log('session-started', details);
            console.error(`${profile.name}: session ${details.session}/${sessionCount}.`);
          };
          visited = true;
          const browser = await launchProfile(profile);
          try {
            const { page } = browser;
            if (pagesById && details.session === 1) {
              const urls = pagesById.get(profile.id)!.map(item => item.url);
              log('browse-started', { ...details, planned: urls.length });
              await setTimeout(landingDelayMs());
              checkSharedAccess();
              const loaded = await visitPages(page, urls, waitForNextVisit);
              log('browse-completed', { ...details, visited: loaded.length, planned: urls.length });
              console.error(`${profile.name}: visited ${loaded.length}/${urls.length} pages.`);
              if (!loaded.length) throw new Error('No public pages loaded; not sending.');
            }
            startSession();
            const expectedEmail = batch.email ?? (emailPattern.test(profile.name) ? profile.name : undefined);
            // An offer can obscure the composer. Reserve the same verified account before either interaction.
            const prepareBatch = async (email: string) => {
              const id = accountKey(email);
              if (batch.accountId === id) return;
              if (batch.accountId) throw new Error('Account changed between visits.');
              if (accountLocks.has(id)) throw new SkipAccountError('duplicate-account');

              const releaseAccount = await tryAcquirePathLock(join(base, '.send-account', id));
              if (!releaseAccount) throw new SkipAccountError('duplicate-account');
              accountLocks.set(id, releaseAccount);
              let latestHistory;
              try {
                latestHistory = readSendHistory(logs, startedAt);
              } catch (error) {
                stopReason = 'Cannot read shared send history; stopping all sends.';
                throw error;
              }
              if (latestHistory.overlappingAccounts.has(id)) {
                accountLocks.delete(id);
                await releaseAccount();
                throw new SkipAccountError('duplicate-account');
              }
              const limits = latestHistory.usageLimitedUntil;
              const until = Math.max(limits.get(id) ?? 0, limits.get(profile.id) ?? 0);
              if (until > Date.now()) throw new SkipAccountError('usage-limit', until);
              batch.accountId = id;
              batch.email = email;
              history.notifiedOffers = latestHistory.notifiedOffers;
              batch.sessions = generateSessions(id, seed, promptHistoryForAccount(latestHistory, email), usedCases);
            };
            await runChat(page, async email => {
              await prepareBatch(email);
              return batch.sessions[details.session - 1]!;
            }, {
              ...(expectedEmail && { expectedEmail }),
              ...manualVerification(browser, event => log('challenge', { ...details, ...event })),
              beforeRequest: checkSharedAccess,
              beforeSend: async () => {
                const now = Date.now();
                const target = Math.max(
                  freshChat ? now + landingDelayMs() : 0,
                  lastSend ? nextVisitAt(lastSend) : 0,
                  lastCompleted ? lastCompleted + minReadGapMs + randomInt(readJitterMs + 1) : 0,
                );
                const delay = Math.max(0, target - now);
                if (delay) await setTimeout(delay);
              },
              // Only consecutive visits can share Edge without changing round-robin order.
              nextSession: async () => {
                if (batches.length !== 1 || details.session === sessionCount) return;
                log('session-completed', details);
                await waitForNextVisit();
                details.session++;
                freshChat = true;
                startSession();
                return batch.sessions[details.session - 1]!;
              },
              onOffer: async (email, text) => {
                await prepareBatch(email);
                const accountId = batch.accountId!;
                const offerId = createHash('sha256').update(accountId).update(text.toLowerCase()).digest('hex');
                if (Date.now() - (history.notifiedOffers.get(offerId) ?? 0) < dayMs) return;
                await browser.onOffer(text);
                history.notifiedOffers.set(offerId, Date.now());
                log('offer-notified', { ...details, accountId, offerId });
              },
              onEvent: (event, prompt, round, personalPlan, reasoning) => {
                if (event === 'sending') {
                  sentInVisit = true;
                  freshChat = false;
                  lastSend = Date.now();
                } else if (event === 'completed') {
                  lastCompleted = Date.now();
                }
                log(event, {
                  ...details,
                  ...(batch.accountId && { accountId: batch.accountId }),
                  plan: personalPlan === 'plus' ? 'plus' : 'free',
                  reasoning,
                  round,
                  promptId: prompt.id,
                  url: page.url(),
                });
              },
            });
            if (sentInVisit) await setTimeout(minClosePauseMs + randomInt(closeJitterMs + 1));
          } catch (error) {
            if (error instanceof AccountUsageLimitError) {
              usageLimit = {
                accountId: error.email ? accountKey(error.email) : batch.accountId,
                usageLimitedUntil: new Date(Date.now() + accessCooldownMs).toISOString(),
              };
            } else if (error instanceof AccessBlockedError) {
              stopReason = 'Access blocked; stopping all sends.';
              const until = await deferAccess(root, error.retryAt);
              stopReason = `Access blocked; stopping all sends until ${until}. Check ChatGPT manually.`;
            }
            throw error;
          } finally {
            await browser.close();
          }
          log('session-completed', details);
          if (details.session === sessionCount) {
            await dropBatch(batch);
            log('profile-completed', details);
            completed++;
          } else {
            details.session++;
          }
        } catch (caught) {
          let error: unknown = caught;
          if (error instanceof SkipAccountError || error instanceof AccountMismatchError) {
            await dropBatch(batch);
            if (error instanceof SkipAccountError && profileName !== undefined) failed++;
            const reason = error instanceof SkipAccountError ? error.reason : 'account-mismatch';
            log('profile-skipped', { ...details, reason });
            console.error(`${profile.name}: skipped because of ${error instanceof SkipAccountError ? error.message : reason}.`);
            continue;
          }
          if (error instanceof BusinessAccountError) {
            await dropBatch(batch);
            log('profile-skipped', { ...details, ...(error.email && { accountId: accountKey(error.email) }), reason: 'business-workspace' });
            console.error(`${profile.name}: skipped because a Business workspace is present.`);
            continue;
          }
          if (error instanceof LoginRequiredError) {
            let deleted = false;
            try {
              if (isProfileRunning(profile)) throw new Error('Profile is in use; it was not deleted.');
              removeProfile(profile);
              log('profile-deleted', { ...details, reason: 'logged-out' });
              console.error(`${profile.name}: deleted the signed-out browser profile.`);
              deleted = true;
            } catch (deletionError) {
              error = deletionError;
            }
            if (deleted && !sentInVisit) {
              await dropBatch(batch);
              if (profileName !== undefined) failed++;
              continue;
            }
            if (deleted) error = new Error('Signed out after submission.');
          }
          failed++;
          log('profile-failed', { ...details, ...usageLimit, error: String(error) });
          await dropBatch(batch);
          const reason = stopReason ?? (usageLimit ? `Account paused until ${usageLimit.usageLimitedUntil}.`
            : sentInVisit ? 'Review the result before sending again.' : 'Skipping this profile.');
          console.error(`${profile.name}: ${error instanceof Error ? error.message : String(error)} ${reason}`);
          if (stopReason) {
            log('batch-stopped', { ...details, reason: stopReason });
            break sending;
          }
        } finally {
          if (visited) lastVisitEnd = Date.now();
        }
      }
    }
    const remaining = batches.length;
    const skipped = selectedProfiles.length - completed - failed - remaining;
    log('finished', { success: !failed, completed, failed, skipped, remaining });
    if (failed) process.exitCode = 1;
    const summary = `${completed} completed, ${failed} failed, ${skipped} skipped, ${remaining} remaining.`;
    const status = stopReason ? 'stopped' : failed ? 'finished with errors' : 'complete';
    console.log(`Send ${status}. ${summary} Log: ${logFile}`);
  } finally {
    await Promise.allSettled([
      ...batches.map(batch => batch.releaseProfile?.()),
      ...[...accountLocks.values()].map(release => release()),
    ]);
  }
}
