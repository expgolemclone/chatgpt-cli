import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Profile } from '../browser/profiles.ts';
import { readRegularFile } from './files.ts';
type ProfileObservation = {
  time: number;
  name: string | undefined;
  result: 'eligible' | 'business-workspace' | 'account-mismatch';
  plan?: 'free' | 'plus';
  accountId?: string;
};
export interface SendHistory {
  promptsById: Map<string, Map<string, number>>;
  promptsByLegacyName: Map<string, Map<string, number>>;
  promptsByAccount: Map<string, Map<string, number>>;
  overlappingAccounts: Set<string>;
  usageLimitedUntil: Map<string, number>;
  promptsByName: Map<string, Map<string, number>>;
  latestById: Map<string, ProfileObservation>;
  notifiedOffers: Map<string, number>;
}

const isProfileId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
const isAccountId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);
export const accountKey = (email: string): string => createHash('sha256').update(email.toLowerCase()).digest('hex');

export function profilePlanHint(history: SendHistory, profile: Profile): 'plus' | 'free' | 'unknown' {
  const plan = history.latestById.get(profile.id)?.plan;
  return plan === 'plus' ? 'plus' : plan === 'free' ? 'free' : 'unknown';
}

export function promptHistoryFor(history: SendHistory, profile: Profile): Map<string, number> {
  const prompts = new Map(history.promptsByLegacyName.get(profile.name.toLowerCase()));
  for (const [id, time] of history.promptsById.get(profile.id) ?? []) {
    prompts.set(id, Math.max(prompts.get(id) ?? -Infinity, time));
  }
  return prompts;
}

/** Account history is shared across profiles; only matching legacy email names can be attributed safely. */
export function promptHistoryForAccount(history: SendHistory, email: string): Map<string, number> {
  const prompts = new Map(history.promptsByName.get(email.toLowerCase()) ?? []);
  for (const [id, time] of history.promptsByAccount.get(accountKey(email)) ?? []) {
    prompts.set(id, Math.max(prompts.get(id) ?? -Infinity, time));
  }
  return prompts;
}

/** Read attempted prompts from the append-only history. */
export function readSendHistory(directory: string, since = Infinity): SendHistory {
  const history: SendHistory = {
    promptsById: new Map(), promptsByLegacyName: new Map(), promptsByAccount: new Map(), promptsByName: new Map(),
    latestById: new Map(), overlappingAccounts: new Set(), usageLimitedUntil: new Map(), notifiedOffers: new Map(),
  };
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) return history;
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Prompt logs must be a regular directory.');
  for (const name of readdirSync(directory).filter(name => name.endsWith('.jsonl'))) {
    const contents = readRegularFile(join(directory, name));
    if (contents === undefined) throw new Error(`Prompt log disappeared: ${name}`);
    const accounts = new Set<string>();
    let overlaps = false;
    for (const line of contents.split('\n')) {
      if (!line.trim()) continue;
      let record: unknown;
      try { record = JSON.parse(line); } catch { throw new Error(`Invalid prompt log: ${name}`); }
      if (!record || typeof record !== 'object' || !('event' in record)) continue;
      const parsedTime = 'time' in record && typeof record.time === 'string' ? Date.parse(record.time) : Number.NaN;
      // Account locks last until the run finishes, even after its final submission.
      if ((record.event === 'sending' || record.event === 'finished') && parsedTime >= since) overlaps = true;
      if (record.event === 'offer-notified' && 'offerId' in record && typeof record.offerId === 'string' && Number.isFinite(parsedTime)) {
        const offers = history.notifiedOffers;
        offers.set(record.offerId, Math.max(parsedTime, offers.get(record.offerId) ?? 0));
        continue;
      }
      if (record.event === 'profile-failed' && 'usageLimitedUntil' in record) {
        const until = typeof record.usageLimitedUntil === 'string' ? Date.parse(record.usageLimitedUntil) : NaN;
        const profile = 'profileId' in record ? record.profileId : undefined;
        const account = 'accountId' in record ? record.accountId : undefined;
        if (!Number.isFinite(until) || !isProfileId(profile) || (account !== undefined && !isAccountId(account))) {
          throw new Error(`Invalid usage limit in prompt log: ${name}`);
        }
        // Profile IDs and verified account hashes have distinct lengths. Either one can defer a send.
        for (const id of [profile, account]) {
          if (id) history.usageLimitedUntil.set(id, Math.max(until, history.usageLimitedUntil.get(id) ?? 0));
        }
        continue;
      }
      let result: ProfileObservation['result'];
      let observedPlan: ProfileObservation['plan'];
      if (record.event === 'sending') {
        result = 'eligible';
        if ('plan' in record && (record.plan === 'free' || record.plan === 'plus')) observedPlan = record.plan;
      } else if (record.event === 'profile-skipped' && 'reason' in record &&
          (record.reason === 'business-workspace' || record.reason === 'account-mismatch')) {
        result = record.reason;
      } else continue;

      const id = 'profileId' in record ? record.profileId : undefined;
      if (!Number.isFinite(parsedTime) || (id !== undefined && !isProfileId(id))) {
        throw new Error(`Invalid ${record.event === 'sending' ? 'sending' : 'profile'} event in prompt log: ${name}`);
      }
      const profileName = 'profile' in record && typeof record.profile === 'string' && record.profile
        ? record.profile.toLowerCase() : undefined;
      if (id !== undefined) {
        const latest = history.latestById.get(id);
        if (!latest || parsedTime > latest.time || (parsedTime === latest.time && result !== 'eligible')) {
          const accountId = 'accountId' in record && isAccountId(record.accountId) ? record.accountId : undefined;
          history.latestById.set(id, { time: parsedTime, name: profileName, result,
            ...(observedPlan && { plan: observedPlan }), ...(accountId && { accountId }) });
        }
      }
      if (record.event === 'sending') {
        if (!('promptId' in record) || typeof record.promptId !== 'string' || !record.promptId) {
          throw new Error(`Invalid sending event in prompt log: ${name}`);
        }
        const account = 'accountId' in record ? record.accountId : undefined;
        if (account !== undefined && !isAccountId(account)) {
          throw new Error(`Invalid sending event in prompt log: ${name}`);
        }
        if (typeof account === 'string') {
          accounts.add(account);
          const prompts = history.promptsByAccount.get(account) ?? new Map<string, number>();
          prompts.set(record.promptId, Math.max(prompts.get(record.promptId) ?? -Infinity, parsedTime));
          history.promptsByAccount.set(account, prompts);
        }
        if (profileName && (account === undefined || account === accountKey(profileName))) {
          const prompts = history.promptsByName.get(profileName) ?? new Map<string, number>();
          prompts.set(record.promptId, Math.max(prompts.get(record.promptId) ?? -Infinity, parsedTime));
          history.promptsByName.set(profileName, prompts);
        }
        const key = id ?? profileName;
        if (key) {
          const histories = id === undefined ? history.promptsByLegacyName : history.promptsById;
          const prompts = histories.get(key) ?? new Map<string, number>();
          prompts.set(record.promptId, Math.max(prompts.get(record.promptId) ?? -Infinity, parsedTime));
          histories.set(key, prompts);
        }
      }
    }
    if (overlaps) for (const id of accounts) history.overlappingAccounts.add(id);
  }
  return history;
}

