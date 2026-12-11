import { randomInt, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AccountMismatchError, LoginRequiredError, NonFreeAccountError, runChat } from './chat.ts';
import { AccessBlockedError, emailPattern } from './browser/account.ts';
import { assertStandardUser, launchProfile } from './browser/chromium.ts';
import { listProfiles } from './browser/profiles.ts';
import { browserNames, browsers } from './browser/browsers.ts';
import { generateBatches } from './prompts/generate.ts';
import { accountKey, isKnownNonFree, promptHistoryFor, promptHistoryForAccount, readSendHistory } from './storage/history.ts';

const sessionCount = 5;
const roundsPerSession = 5;
const minVisitGapMs = 30_000;
const minSendGapMs = 30_000;
const pacingJitterMs = 15_000;
class DuplicateAccountError extends Error {}

export async function send(root: string, profileName?: string, seed: string = randomUUID(), dryRun = false): Promise<void> {
  const allProfiles = browserNames.flatMap(browser => listProfiles(join(dirname(root), browsers[browser].directory), undefined, browser));
  const selectedProfiles = profileName === undefined ? allProfiles
    : allProfiles.filter(profile => profile.name.toLowerCase() === profileName.toLowerCase());
  if (!selectedProfiles.length) throw new Error(profileName === undefined
    ? 'No dedicated profiles. Run chatgpt-cli login to create one.'
    : `No profile named "${profileName}". Run chatgpt-cli profiles to see available names.`);
  const logs = join(dirname(root), 'logs');
  if (!dryRun) await assertStandardUser();
  const release = dryRun ? undefined : (await import('./send-lock.ts')).acquireSendLock();
  try {
    const history = readSendHistory(logs);
    const knownNonFree = (profile: typeof selectedProfiles[number]) => isKnownNonFree(history, profile,
      emailPattern.test(profile.name) ? accountKey(profile.name) : undefined);
    const skipped = selectedProfiles.filter(knownNonFree);
    const profiles = selectedProfiles.filter(profile => !knownNonFree(profile));
    const promptBatches = generateBatches(profiles.map(profile => profile.id), seed,
      sessionCount * roundsPerSession, new Map(profiles.map(profile => [profile.id, promptHistoryFor(history, profile)])));
    const batches = profiles.map((profile, index) => ({
      profile,
      accountId: undefined as string | undefined,
      email: undefined as string | undefined,
      sessions: Array.from({ length: sessionCount }, (_, session) =>
        promptBatches[index]!.slice(session * roundsPerSession, (session + 1) * roundsPerSession)),
    }));
    if (dryRun) {
      console.log(JSON.stringify({ seed, profiles: batches.map(({ profile, sessions }) => ({ browser: profile.browser, name: profile.name, sessions })),
        skipped: skipped.map(profile => `${profile.browser}/${profile.name}`), accounts: 'unverified',
        prompts: 'examples; actual prompts depend on verified accounts' }, null, 2));
      return;
    }
    for (const profile of skipped) {
      console.error(`${profile.browser}/${profile.name}: skipped because a previous check found a non-Free account. Refresh with chatgpt-cli profiles check --browser ${profile.browser} --profile "${profile.name}".`);
    }
    if (!profiles.length) {
      console.log('No eligible profiles to send to.');
      return;
    }
    console.error('Warning: send closes selected dedicated browser windows as they are visited. Unsaved drafts may be lost.');
    const { terminateProfiles } = await import('./browser/processes.ts');
    mkdirSync(logs, { recursive: true });
    const logFile = join(logs, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.jsonl`);
    const log = (event: string, details: Record<string, unknown> = {}) => {
      appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), event, ...details }) + '\n', 'utf8');
    };
    log('started', { command: 'send', seed, profiles: batches.length, logFile });
    for (const profile of skipped) {
      log('profile-skipped', { browser: profile.browser, profile: profile.name, profileId: profile.id, reason: 'known-non-free-account' });
    }
    const owners = new Map<string, string>();
    const batchUsed = new Set<string>();
    let failed = false;
    let lastVisitEnd = 0;
    let lastSend = 0;
    const pace = async (since: number, minimumMs: number) => {
      if (!since) return;
      const delay = Math.max(0, since + minimumMs + randomInt(pacingJitterMs + 1) - Date.now());
      if (delay) await setTimeout(delay);
    };
    sending: for (let session = 0; session < sessionCount; session++) {
      for (const batch of [...batches]) {
        const { profile, sessions } = batch;
        const prompts = sessions[session]!;
        const details = { browser: profile.browser, profile: profile.name, profileId: profile.id, session: session + 1 };
        const owner = `${profile.browser}/${profile.id}`;
        await pace(lastVisitEnd, minVisitGapMs);
        log('session-started', details);
        console.error(`${profile.browser}/${profile.name}: session ${session + 1}/${sessionCount}.`);
        let sentInSession = false;
        try {
          for (const { pid } of await terminateProfiles([profile])) {
            log('profile-terminated', { browser: profile.browser, profile: profile.name, pid });
          }
          const browser = await launchProfile(profile);
          try {
            const page = await browser.context.newPage();
            const windowSession = await browser.context.newCDPSession(page);
            try {
              const { windowId } = await windowSession.send('Browser.getWindowForTarget');
              await windowSession.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
            } finally { await windowSession.detach(); }
            const expectedEmail = batch.email ?? (emailPattern.test(profile.name) ? profile.name : undefined);
            await runChat(page, prompts, {
              ...(expectedEmail && { expectedEmail }),
              onAccount: (email, pending) => {
                const id = accountKey(email);
                if (owners.has(id) && owners.get(id) !== owner) throw new DuplicateAccountError('Account already selected in another profile.');
                if (batch.accountId && batch.accountId !== id) throw new Error('Account changed between visits.');
                if (!batch.accountId) {
                  owners.set(id, owner);
                  batch.accountId = id;
                  batch.email = email;
                  const [generated] = generateBatches([id], seed, sessionCount * roundsPerSession,
                    new Map([[id, promptHistoryForAccount(history, email)]]), batchUsed);
                  batch.sessions = Array.from({ length: sessionCount }, (_, index) =>
                    generated!.slice(index * roundsPerSession, (index + 1) * roundsPerSession));
                  pending.splice(0, pending.length, ...batch.sessions[session]!);
                }
              },
              beforeSend: () => pace(lastSend, minSendGapMs),
              onEvent: (event, prompt) => {
                if (event === 'sending') {
                  sentInSession = true;
                  lastSend = Date.now();
                }
                log(event, { ...details, ...(batch.accountId && { accountId: batch.accountId }),
                  round: prompts.indexOf(prompt) + 1, promptId: prompt.id, url: page.url() });
              },
              onChallenge: event => log('challenge', { ...details, ...event }),
            });
          } finally {
            await browser.close();
            lastVisitEnd = Date.now();
          }
          log('session-completed', details);
          if (session === sessionCount - 1) log('profile-completed', details);
        } catch (error) {
          if (error instanceof DuplicateAccountError || error instanceof AccountMismatchError) {
            batches.splice(batches.indexOf(batch), 1);
            const reason = error instanceof DuplicateAccountError ? 'duplicate-account' : 'account-mismatch';
            log('profile-skipped', { ...details, reason });
            console.error(`${profile.browser}/${profile.name}: skipped because of ${reason}.`);
            continue;
          }
          if (error instanceof NonFreeAccountError) {
            batches.splice(batches.indexOf(batch), 1);
            log('profile-skipped', { ...details, ...(error.email && { accountId: accountKey(error.email) }), reason: 'non-free-account' });
            console.error(`${profile.browser}/${profile.name}: skipped because the account is not Free.`);
            continue;
          }
          if (error instanceof LoginRequiredError && profileName === undefined && session === 0 && !sentInSession) {
            batches.splice(batches.indexOf(batch), 1);
            log('profile-skipped', { ...details, reason: 'login-required' });
            console.error(`${profile.browser}/${profile.name}: skipped because login is required. Sign in with chatgpt-cli login --browser ${profile.browser} --profile "${profile.name}" or remove with chatgpt-cli profiles prune --browser ${profile.browser}.`);
            continue;
          }
          failed = true;
          log('profile-failed', { ...details, error: String(error) });
          const reason = error instanceof AccessBlockedError
            ? 'Access blocked; stopping further submissions in every profile.'
            : 'The session failed; review its result before sending again.';
          log('batch-stopped', { ...details, reason });
          const next = error instanceof LoginRequiredError
            ? `Sign in with chatgpt-cli login --browser ${profile.browser} --profile "${profile.name}". ` : '';
          console.error(`${profile.browser}/${profile.name}: ${reason} ${next}(${error instanceof Error ? error.message : String(error)}) Log: ${logFile}`);
          break sending;
        }
      }
    }
    log('finished', { success: !failed });
    if (failed) process.exitCode = 1;
    else console.log(`Send complete. Log: ${logFile}`);
  } finally { release?.(); }
}
