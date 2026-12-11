import { lstatSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { emailPattern } from '../browser/account.ts';
import { inspectProfile, inspectProfiles, type Inspection } from '../browser/inspect.ts';
import { assertDedicatedDirectory, assertIdentity, listProfiles, type Profile } from '../browser/profiles.ts';
import { acquirePathLock } from '../storage/lock.ts';
import { readLedger, resolveLedgerPath, writeLedger } from './ledger.ts';
import { defaultBrowser, type BrowserName } from '../browser/browsers.ts';

export interface SyncResult extends Inspection { profile: Profile; updated: boolean; renamed: boolean }

export async function syncUsage(root: string, ledgerPath: string, profileName?: string,
  inspect: (profile: Profile) => Promise<Inspection> = inspectProfile, browser: BrowserName = defaultBrowser): Promise<SyncResult[]> {
  assertDedicatedDirectory(root, true);
  const ledgerFile = resolveLedgerPath(root, ledgerPath);
  readLedger(ledgerFile);
  const releases: (() => Promise<void>)[] = [];
  try {
    for (const path of [root, ledgerFile].sort()) releases.push(await acquirePathLock(path));
    const ledger = readLedger(ledgerFile);
    const profiles = listProfiles(root, profileName, browser);
    const results: SyncResult[] = [];
    for await (const { profile, inspection } of inspectProfiles(profiles, async profile => {
      const releaseProfile = await acquirePathLock(profile.path);
      try { return await inspect(profile); }
      finally { await releaseProfile(); }
    })) {
      const result: SyncResult = { ...inspection, profile, updated: false, renamed: false };
      if (inspection.status === 'logged_in') {
        const email = inspection.email_address;
        if (!email || !emailPattern.test(email) || /[<>:"/\\|?*\x00-\x1f]/.test(email) || /[. ]$/.test(email)) {
          throw new Error('Inspection returned an invalid email directory name.');
        }
        const releaseProfile = await acquirePathLock(profile.path);
        try {
          assertIdentity(profile);
          const destination = join(root, email);
          result.renamed = profile.name !== email;
          if (result.renamed && lstatSync(destination, { throwIfNoEntry: false })) {
            throw new Error('Profile directory already exists; stop for confirmation.');
          }
          const row = ledger.rows.find(row => row.kind === 'email' && row.value.toLowerCase() === email.toLowerCase());
          result.updated = !row || row.value !== email || row.state !== inspection.state;
          if (!row) ledger.rows.push({ kind: 'email', value: email, state: inspection.state });
          else { row.value = email; row.state = inspection.state; }
          if (result.updated) writeLedger(ledgerFile, ledger);
          if (result.renamed) {
            renameSync(profile.path, destination);
            result.profile = { ...profile, name: email, path: destination };
          }
        } finally {
          await releaseProfile();
        }
      }
      results.push(result);
    }
    return results;
  } finally {
    await Promise.all(releases.map(release => release()));
  }
}
