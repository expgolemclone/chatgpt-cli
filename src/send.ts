import { randomInt, randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AccountMismatchError, LoginRequiredError, NonFreeAccountError, runChat } from './chat.ts';
import { AccessBlockedError, emailPattern } from './browser/account.ts';
import { assertStandardUser, launchProfile } from './browser/chromium.ts';
import { checkAccessCooldown, deferAccess } from './browser/inspect.ts';
import { assertDedicatedDirectory, listProfiles, removeProfile } from './browser/profiles.ts';
import { generateBatches } from './prompts/generate.ts';
import { accountKey, promptHistoryFor, promptHistoryForAccount, readSendHistory } from './storage/history.ts';
import { tryAcquirePathLock } from './storage/lock.ts';

const sessionCount = 5;
const roundsPerSession = 5;
const minVisitGapMs = 30_000;
const minSendGapMs = 30_000;
const pacingJitterMs = 15_000;
const ineligibleProfileTtlMs = 24 * 60 * 60_000;
class DuplicateAccountError extends Error {}

export async function send(root: string, profileName?: string, seed: string = randomUUID(), dryRun = false): Promise<void> {
  const startedAt = Date.now();
  const base = dirname(root);
  const selectedProfiles = listProfiles(root, profileName);
  if (!selectedProfiles.length) throw new Error('No dedicated profiles. Run chatgpt-cli login to create one.');
  const logs = join(base, 'logs');
  if (!dryRun) {
    await assertStandardUser();
    checkAccessCooldown(root);
  }
  const history = readSendHistory(logs);
  // History can defer a visit, never authorize a submission. Only live observations renew the deferral.
  const deferred: { profile: string; profileId: string; reason: string }[] = [];
  const profiles = selectedProfiles.filter(profile => {
    const latest = history.latestById.get(profile.id);
    if (profileName !== undefined || !latest || latest.name !== profile.name.toLowerCase() ||
        latest.result === 'free' || startedAt - latest.time >= ineligibleProfileTtlMs) return true;
    deferred.push({ profile: profile.name, profileId: profile.id, reason: latest.result });
    return false;
  });
  const promptBatches = generateBatches(profiles.map(profile => profile.id), seed,
    sessionCount * roundsPerSession, new Map(profiles.map(profile => [profile.id, promptHistoryFor(history, profile)])));
  const batches = profiles.map((profile, index) => ({
    profile,
    accountId: undefined as string | undefined,
    email: undefined as string | undefined,
    releaseProfile: undefined as (() => Promise<void>) | undefined,
    sessions: Array.from({ length: sessionCount }, (_, session) =>
      promptBatches[index]!.slice(session * roundsPerSession, (session + 1) * roundsPerSession)),
  }));
  if (dryRun) {
    console.log(JSON.stringify({ seed, profiles: batches.map(({ profile, sessions }) => ({ name: profile.name, sessions })),
      ...(deferred.length && { deferred: deferred.map(({ profile, reason }) => ({ name: profile, reason })) }),
      accounts: 'unverified', prompts: 'examples; actual prompts depend on verified accounts' }, null, 2));
    return;
  }
  const { isProfileRunning } = await import('./browser/processes.ts');
  mkdirSync(logs, { recursive: true });
  const logFile = join(logs, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.jsonl`);
  const log = (event: string, details: Record<string, unknown> = {}) => {
    appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), event, ...details }) + '\n', 'utf8');
  };
  log('started', { command: 'send', seed, profiles: selectedProfiles.length, logFile });
  for (const entry of deferred) {
    log('profile-deferred', entry);
    console.error(`${entry.profile}: not reopened after recent ${entry.reason}.`);
  }
  const accountLocks = new Map<string, () => Promise<void>>();
  const profileLocks = new Set<() => Promise<void>>();
  const batchUsed = new Set<string>();
  let failed = false;
  let lastVisitEnd = 0;
  let lastSend = 0;
  const pace = async (since: number, minimumMs: number) => {
    if (!since) return;
    const delay = Math.max(0, since + minimumMs + randomInt(pacingJitterMs + 1) - Date.now());
    if (delay) await setTimeout(delay);
  };
  const releaseBatchProfile = async (batch: (typeof batches)[number]) => {
    const release = batch.releaseProfile;
    if (!release) return;
    batch.releaseProfile = undefined;
    profileLocks.delete(release);
    await release();
  };
  const dropBatch = async (batch: (typeof batches)[number]) => {
    const index = batches.indexOf(batch);
    if (index !== -1) batches.splice(index, 1);
    await releaseBatchProfile(batch);
  };
  try {
    sending: for (let session = 0; session < sessionCount; session++) {
      for (const batch of [...batches]) {
        const { profile } = batch;
        const details = { profile: profile.name, profileId: profile.id, session: session + 1 };
        let sentInSession = false;
        let blockedUntil: string | undefined;
        try {
          if (!batch.releaseProfile) {
            const release = await tryAcquirePathLock(profile.path);
            if (!release) {
              await dropBatch(batch);
              if (profileName !== undefined) failed = true;
              log('profile-skipped', { ...details, reason: 'in-use' });
              console.error(`${profile.name}: skipped because another chatgpt-cli command is using this profile.`);
              continue;
            }
            batch.releaseProfile = release;
            profileLocks.add(release);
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
          if (isProfileRunning(profile)) {
            await dropBatch(batch);
            failed = true;
            log('profile-skipped', { ...details, reason: 'in-use' });
            console.error(`${profile.name}: close the dedicated browser before sending.`);
            continue;
          }
          await pace(lastVisitEnd, minVisitGapMs);
          checkAccessCooldown(root);
          if (isProfileRunning(profile)) {
            await dropBatch(batch);
            failed = true;
            log('profile-skipped', { ...details, reason: 'in-use' });
            console.error(`${profile.name}: close the dedicated browser before sending.`);
            continue;
          }
          log('session-started', details);
          console.error(`${profile.name}: session ${session + 1}/${sessionCount}.`);
          const prompts = batch.sessions[session]!;
          const browser = await launchProfile(profile);
          try {
            const { page } = browser;
            const expectedEmail = batch.email ?? (emailPattern.test(profile.name) ? profile.name : undefined);
            await runChat(page, prompts, {
              ...(expectedEmail && { expectedEmail }),
              onAccount: async (email, pending) => {
                const id = accountKey(email);
                if (batch.accountId === id) return;
                if (batch.accountId) throw new Error('Account changed between visits.');
                if (accountLocks.has(id)) throw new DuplicateAccountError();

                const releaseAccount = await tryAcquirePathLock(join(base, '.send-account', id));
                if (releaseAccount) accountLocks.set(id, releaseAccount);
                const latestHistory = releaseAccount && readSendHistory(logs, startedAt);
                if (!latestHistory || latestHistory.overlappingAccounts.has(id)) {
                  if (releaseAccount) {
                    accountLocks.delete(id);
                    await releaseAccount();
                  }
                  if (profileName !== undefined) failed = true;
                  throw new DuplicateAccountError();
                }
                batch.accountId = id;
                batch.email = email;
                const [generated] = generateBatches([id], seed, sessionCount * roundsPerSession,
                  new Map([[id, promptHistoryForAccount(latestHistory, email)]]), batchUsed);
                batch.sessions = Array.from({ length: sessionCount }, (_, index) =>
                  generated!.slice(index * roundsPerSession, (index + 1) * roundsPerSession));
                pending.splice(0, pending.length, ...batch.sessions[session]!);
              },
              beforeSend: () => pace(lastSend, minSendGapMs),
              onEvent: (event, prompt) => {
                if (event === 'sending') {
                  checkAccessCooldown(root);
                  sentInSession = true;
                  lastSend = Date.now();
                }
                log(event, { ...details, ...(batch.accountId && { accountId: batch.accountId }),
                  round: prompts.indexOf(prompt) + 1, promptId: prompt.id, url: page.url() });
              },
              onChallenge: event => log('challenge', { ...details, ...event }),
            });
          } catch (error) {
            if (error instanceof AccessBlockedError) blockedUntil = deferAccess(root, error.retryAt);
            throw error;
          } finally {
            await browser.close();
            lastVisitEnd = Date.now();
          }
          log('session-completed', details);
          if (session === sessionCount - 1) {
            log('profile-completed', details);
            await releaseBatchProfile(batch);
          }
        } catch (caught) {
          let error: unknown = caught;
          if (error instanceof DuplicateAccountError || error instanceof AccountMismatchError) {
            await dropBatch(batch);
            const reason = error instanceof DuplicateAccountError ? 'duplicate-account' : 'account-mismatch';
            log('profile-skipped', { ...details, reason });
            console.error(`${profile.name}: skipped because of ${reason}.`);
            continue;
          }
          if (error instanceof NonFreeAccountError) {
            await dropBatch(batch);
            log('profile-skipped', { ...details, ...(error.email && { accountId: accountKey(error.email) }), reason: 'non-free-account' });
            console.error(`${profile.name}: skipped because the account is not Free.`);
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
            if (deleted && !sentInSession) {
              await dropBatch(batch);
              if (profileName !== undefined) failed = true;
              continue;
            }
            await releaseBatchProfile(batch);
            if (deleted) error = new Error('Signed out after submission; review the result before sending again.');
          }
          failed = true;
          log('profile-failed', { ...details, error: String(error) });
          const reason = blockedUntil
            ? `Access blocked; stopping all sends until ${blockedUntil}. Check ChatGPT manually.`
            : 'The session failed; review its result before sending again.';
          log('batch-stopped', { ...details, reason });
          const next = error instanceof LoginRequiredError
            ? `Sign in with chatgpt-cli login --profile "${profile.name}". ` : '';
          console.error(`${profile.name}: ${reason} ${next}(${error instanceof Error ? error.message : String(error)}) Log: ${logFile}`);
          break sending;
        }
      }
    }
    log('finished', { success: !failed });
    if (failed) process.exitCode = 1;
    else console.log(`Send complete. Log: ${logFile}`);
  } finally {
    await Promise.allSettled([
      ...[...profileLocks].map(release => release()),
      ...[...accountLocks.values()].map(release => release()),
    ]);
  }
}
