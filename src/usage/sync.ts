import { lstatSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { emailPattern } from '../browser/account.ts';
import { inspectProfile, inspectProfiles, type Inspection } from '../browser/inspect.ts';
import { assertDedicatedDirectory, assertIdentity, listProfiles, type Profile } from '../browser/profiles.ts';
import { waitForPathLock } from '../storage/lock.ts';
import { readLedger, resolveLedgerPath, writeLedger } from './ledger.ts';
import { defaultBrowser, type BrowserName } from '../browser/browsers.ts';

export interface SyncResult extends Inspection { profile: Profile; updated: boolean; renamed: boolean }

export async function syncUsage(root: string, ledgerPath: string, profileName?: string,
  inspect: (profile: Profile) => Promise<Inspection> = inspectProfile, browser: BrowserName = defaultBrowser): Promise<SyncResult[]> {
  assertDedicatedDirectory(root, true);
  const ledgerFile = resolveLedgerPath(root, ledgerPath);
  readLedger(ledgerFile);
  const profiles = listProfiles(root, profileName, browser);
  const updates = inspectProfiles(profiles, inspect, async (profile, inspection) => {
    const result: SyncResult = { ...inspection, profile, updated: false, renamed: false };
    if (inspection.status !== 'logged_in') return result;
    const email = inspection.email_address;
    if (!email || !emailPattern.test(email) || /[<>:"/\\|?*\x00-\x1f]/.test(email) || /[. ]$/.test(email)) {
      throw new Error('Inspection returned an invalid email directory name.');
    }
    const releaseLedger = await waitForPathLock(ledgerFile);
    try {
      const renamed = profile.name !== email;
      const releaseRoot = renamed ? await waitForPathLock(root) : undefined;
      try {
        assertIdentity(profile);
        const destination = join(root, email);
        result.renamed = renamed;
        if (renamed && lstatSync(destination, { throwIfNoEntry: false })) {
          throw new Error('Profile directory already exists; stop for confirmation.');
        }
        const ledger = readLedger(ledgerFile);
        const row = ledger.rows.find(row => row.kind === 'email' && row.value.toLowerCase() === email.toLowerCase());
        result.updated = !row || row.value !== email || row.state !== inspection.state;
        if (!row) ledger.rows.push({ kind: 'email', value: email, state: inspection.state });
        else { row.value = email; row.state = inspection.state; }
        if (result.updated) writeLedger(ledgerFile, ledger);
        if (renamed) {
          renameSync(profile.path, destination);
          result.profile = { ...profile, name: email, path: destination };
        }
      } finally {
        await releaseRoot?.();
      }
    } finally {
      await releaseLedger();
    }
    return result;
  }, profileName === undefined ? 'skip' : 'wait');
  const results: SyncResult[] = [];
  for await (const update of updates) results.push(update);
  return results;
}
