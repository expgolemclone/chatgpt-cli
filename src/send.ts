import { randomInt, randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AccountMismatchError, BusinessAccountError, LoginRequiredError, runChat } from './chat.ts';
import { AccessBlockedError, emailPattern } from './browser/account.ts';
import { assertStandardUser, launchProfile } from './browser/chromium.ts';
import { checkAccessCooldown, deferAccess } from './browser/inspect.ts';
import { assertDedicatedDirectory, listProfiles, removeProfile } from './browser/profiles.ts';
import { createProfilePlan, requiredWorldSeedCount, type SessionDriver } from './prompts/engine.ts';
import { appendMeme, fetchWikiSeeds, readMemes } from './prompts/entropy.ts';
import { accountKey, promptHistoryFor, promptHistoryForAccount, readSendHistory } from './storage/history.ts';
import { tryAcquirePathLock } from './storage/lock.ts';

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
  const memesPath = join(base, 'memes.jsonl');
  if (!dryRun) {
    await assertStandardUser();
    checkAccessCooldown(root);
  }
  const history = readSendHistory(logs);
  const memePool = readMemes(memesPath);
  // History can defer a visit, never authorize a submission. Only live observations renew the deferral.
  const deferred: { profile: string; profileId: string; reason: string }[] = [];
  const profiles = selectedProfiles.filter(profile => {
    const latest = history.latestById.get(profile.id);
    if (profileName !== undefined || !latest || latest.name !== profile.name.toLowerCase() ||
        latest.result === 'eligible' || startedAt - latest.time >= ineligibleProfileTtlMs) return true;
    deferred.push({ profile: profile.name, profileId: profile.id, reason: latest.result });
    return false;
  });
  const worldSeeds = profiles.length ? await fetchWikiSeeds(requiredWorldSeedCount(profiles.length)) : [];
  const previewUsed = new Set<string>();
  const batches = profiles.map(profile => {
    const plan = createProfilePlan({
      identity: profile.id,
      seed,
      worldSeeds,
      memePool,
      history: promptHistoryFor(history, profile),
      batchUsedSources: previewUsed,
    });
    return {
      profile,
      accountId: undefined as string | undefined,
      email: undefined as string | undefined,
      plan: undefined as 'free' | 'plus' | undefined,
      releaseProfile: undefined as (() => Promise<void>) | undefined,
      persona: plan.persona,
      sessions: plan.sessions as SessionDriver[],
    };
  });
  if (dryRun) {
    console.log(JSON.stringify({
      seed,
      worldSeeds: worldSeeds.map(({ id, lang, title }) => ({ id, lang, title })),
      memePoolCount: memePool.length,
      profiles: batches.map(({ profile, persona, sessions }) => ({
        name: profile.name,
        persona: {
          voice: persona.voice,
          lens: persona.lens,
          maxImages: persona.maxImages,
          sessionTurns: persona.sessionTurns,
        },
        sessions: sessions.map(session => session.preview()),
      })),
      ...(deferred.length && { deferred: deferred.map(({ profile, reason }) => ({ name: profile, reason })) }),
      accounts: 'unverified',
      prompts: 'opening previews; follow-up turns adapt live to each ChatGPT reply',
    }, null, 2));
    return;
  }
  const { isProfileRunning } = await import('./browser/processes.ts');
  mkdirSync(logs, { recursive: true });
  const logFile = join(logs, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.jsonl`);
  const log = (event: string, details: Record<string, unknown> = {}) => {
    appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), event, ...details }) + '\n', 'utf8');
  };
  log('started', { command: 'send', seed, profiles: selectedProfiles.length, worldSeeds: worldSeeds.length, memes: memePool.length, logFile });
  for (const entry of deferred) {
    log('profile-deferred', entry);
    console.error(`${entry.profile}: not reopened after recent ${entry.reason}.`);
  }
  const accountLocks = new Map<string, () => Promise<void>>();
  const profileLocks = new Set<() => Promise<void>>();
  const batchUsedSources = new Set<string>();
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
    sending: for (let session = 0; batches.some(batch => session < batch.sessions.length); session++) {
      for (const batch of [...batches]) {
        if (session >= batch.sessions.length) continue;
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
          console.error(`${profile.name}: session ${session + 1}/${batch.sessions.length}.`);
          const browser = await launchProfile(profile);
          try {
            const { page } = browser;
            const expectedEmail = batch.email ?? (emailPattern.test(profile.name) ? profile.name : undefined);
            await runChat(page, {
              nextTurn: (turnIndex, lastReply) => {
                const driver = batch.sessions[session];
                return driver ? driver.nextTurn(turnIndex, lastReply) : null;
              },
            }, {
              ...(expectedEmail && { expectedEmail }),
              onAccount: async (email, personalPlan) => {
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
                batch.plan = personalPlan === 'plus' ? 'plus' : personalPlan === '無料' ? 'free' : undefined;
                const plan = createProfilePlan({
                  identity: id,
                  seed,
                  worldSeeds,
                  memePool,
                  history: promptHistoryForAccount(latestHistory, email),
                  batchUsedSources,
                });
                batch.persona = plan.persona;
                batch.sessions = plan.sessions;
              },
              beforeSend: () => pace(lastSend, minSendGapMs),
              onEvent: (event, prompt, round) => {
                if (event === 'sending') {
                  checkAccessCooldown(root);
                  sentInSession = true;
                  lastSend = Date.now();
                }
                log(event, {
                  ...details,
                  ...(batch.accountId && { accountId: batch.accountId }),
                  ...(batch.plan && { plan: batch.plan }),
                  round,
                  promptId: prompt.id,
                  url: page.url(),
                });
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
          const completedDriver = batch.sessions[session];
          const meme = completedDriver?.extractMeme();
          if (meme) {
            appendMeme(memesPath, meme);
            memePool.push(meme);
            log('meme-stored', {
              ...details,
              ...(batch.accountId && { accountId: batch.accountId }),
              memeId: meme.id,
              kind: meme.kind,
              generation: meme.generation,
            });
          }
          log('session-completed', { ...details, protocol: completedDriver?.protocol });
          if (session >= batch.sessions.length - 1) {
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
          if (error instanceof BusinessAccountError) {
            await dropBatch(batch);
            log('profile-skipped', { ...details, ...(error.email && { accountId: accountKey(error.email) }), reason: 'business-account' });
            console.error(`${profile.name}: skipped because the account has a Business workspace.`);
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
