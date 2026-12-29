import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readRegularFile } from './files.ts';

interface ProfileObservation {
  time: number;
  name: string | undefined;
  result: 'eligible' | 'business-workspace' | 'account-mismatch';
  accountId?: string;
}

export interface SendHistory {
  // Profile IDs and verified account hashes occupy disjoint key spaces.
  prompts: Map<string, Map<string, number>>;
  overlappingAccounts: Set<string>;
  usageLimitedUntil: Map<string, number>;
  latestById: Map<string, ProfileObservation>;
  notifiedOffers: Map<string, number>;
}

const isProfileId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
const isAccountId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);
export const accountKey = (email: string): string => createHash('sha256').update(email.toLowerCase()).digest('hex');

function remember(times: Map<string, number>, key: string, time: number): void {
  times.set(key, Math.max(times.get(key) ?? -Infinity, time));
}

function recordLimit(history: SendHistory, row: Record<string, unknown>, file: string): void {
  const { profileId, accountId, usageLimitedUntil } = row;
  const until = typeof usageLimitedUntil === 'string' ? Date.parse(usageLimitedUntil) : NaN;
  if (!Number.isFinite(until) || !isProfileId(profileId) || (accountId !== undefined && !isAccountId(accountId))) {
    throw new Error(`Invalid usage limit in prompt log: ${file}`);
  }
  remember(history.usageLimitedUntil, profileId, until);
  if (accountId) remember(history.usageLimitedUntil, accountId, until);
}

function recordAttempt(history: SendHistory, row: Record<string, unknown>, time: number, file: string, accounts: Set<string>): void {
  const { event, reason, profileId, accountId, promptId } = row;
  let result: ProfileObservation['result'];
  if (event === 'sending') result = 'eligible';
  else if (event === 'profile-skipped' && (reason === 'business-workspace' || reason === 'account-mismatch')) result = reason;
  else return;

  if (!Number.isFinite(time) || (profileId !== undefined && !isProfileId(profileId)) ||
      (accountId !== undefined && !isAccountId(accountId))) {
    throw new Error(`Invalid ${event === 'sending' ? 'sending' : 'profile'} event in prompt log: ${file}`);
  }
  if (profileId) {
    const latest = history.latestById.get(profileId);
    if (!latest || time > latest.time || (time === latest.time && result !== 'eligible')) {
      const name = typeof row.profile === 'string' ? row.profile.toLowerCase() : undefined;
      history.latestById.set(profileId, { time, name, result, ...(accountId && { accountId }) });
    }
  }
  if (event !== 'sending') return;
  if (typeof promptId !== 'string' || !promptId) throw new Error(`Invalid sending event in prompt log: ${file}`);
  if (accountId) accounts.add(accountId);
  for (const id of [profileId, accountId]) {
    if (!id) continue;
    const prompts = history.prompts.get(id) ?? new Map<string, number>();
    remember(prompts, promptId, time);
    history.prompts.set(id, prompts);
  }
}

/** Account locks last until the run finishes, even after its final submission. */
function readRun(history: SendHistory, file: string, contents: string, since: number): void {
  const accounts = new Set<string>();
  let overlaps = false;
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line); } catch { throw new Error(`Invalid prompt log: ${file}`); }
    if (!row || typeof row !== 'object') continue;
    const time = typeof row.time === 'string' ? Date.parse(row.time) : NaN;
    if ((row.event === 'sending' || row.event === 'finished') && time >= since) overlaps = true;
    if (row.event === 'offer-notified' && typeof row.offerId === 'string' && Number.isFinite(time)) {
      remember(history.notifiedOffers, row.offerId, time);
    } else if (row.event === 'profile-failed' && 'usageLimitedUntil' in row) {
      recordLimit(history, row, file);
    } else {
      recordAttempt(history, row, time, file, accounts);
    }
  }
  if (overlaps) for (const id of accounts) history.overlappingAccounts.add(id);
}

/** Read attempted prompts from the append-only history. */
export function readSendHistory(directory: string, since = Infinity): SendHistory {
  const history: SendHistory = {
    prompts: new Map(), latestById: new Map(), overlappingAccounts: new Set(),
    usageLimitedUntil: new Map(), notifiedOffers: new Map(),
  };
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) return history;
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Prompt logs must be a regular directory.');
  for (const name of readdirSync(directory).filter(name => name.endsWith('.jsonl'))) {
    const contents = readRegularFile(join(directory, name));
    if (contents === undefined) throw new Error(`Prompt log disappeared: ${name}`);
    readRun(history, name, contents, since);
  }
  return history;
}
