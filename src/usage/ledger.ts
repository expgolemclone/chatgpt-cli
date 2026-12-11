import { dirname, resolve } from 'node:path';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { emailPattern } from '../browser/account.ts';
import { assertProfileDirectory, containsPath, listProfiles, type Profile } from '../browser/profiles.ts';
import { readRegularFile, replaceRegularFile } from '../storage/files.ts';
import { defaultBrowser, type BrowserName } from '../browser/browsers.ts';

export interface LedgerRow { kind: string; value: string; state: string }
export interface Ledger { contents: string; rows: LedgerRow[] }
const columns = ['kind', 'value', 'state'];

export function resolveLedgerPath(root: string, ledgerPath: string): string {
  const ledgerFile = resolve(ledgerPath);
  if (containsPath(root, ledgerFile)) {
    throw new Error('The ledger must be outside the browser profile collection.');
  }
  return ledgerFile;
}

export function findPlusProfile(root: string, ledgerPath: string, browser: BrowserName = defaultBrowser): Profile {
  const profiles = listProfiles(root, undefined, browser);
  const ledger = readLedger(resolveLedgerPath(root, ledgerPath));
  if (!profiles.length) throw new Error('No dedicated profiles. Run chatgpt-cli login to create one.');
  const byName = new Map(profiles.map(profile => [profile.name.toLowerCase(), profile]));
  for (const row of ledger.rows) {
    if (row.kind !== 'email' || row.state !== 'plus') continue;
    const profile = byName.get(row.value.toLowerCase());
    if (profile) return profile;
  }
  throw new Error('No local Plus profile found in the ledger. Run chatgpt-cli profiles sync ACCOUNTS.csv to update profiles and plans.');
}

export function readLedger(path: string): Ledger {
  assertProfileDirectory(dirname(path), true);
  const contents = readRegularFile(path);
  if (contents === undefined) throw new Error('An existing ledger CSV is required.');
  const [header, ...records] = parse(contents, { bom: true }) as string[][];
  if (JSON.stringify(header) !== JSON.stringify(columns)) throw new Error('Ledger header must be kind,value,state.');
  const emails = new Set<string>();
  const rows = records.map(record => {
    if (record.length !== 3 || record.some(value => !value.trim())) throw new Error('Ledger fields must not be empty.');
    const [kind, value, state] = record as [string, string, string];
    if (kind === 'email') {
      if (!emailPattern.test(value) || !['なし', '無料', 'plus', '不明'].includes(state)) {
        throw new Error('Invalid email ledger row.');
      }
      if (emails.has(value.toLowerCase())) throw new Error('Duplicate email in ledger.');
      emails.add(value.toLowerCase());
    }
    return { kind, value, state };
  });
  return { contents, rows };
}

export function writeLedger(path: string, ledger: Ledger): void {
  assertProfileDirectory(dirname(path), true);
  const contents = stringify([columns, ...ledger.rows.map(row => [row.kind, row.value, row.state])]);
  replaceRegularFile(path, contents, ledger.contents);
  ledger.contents = contents;
}
