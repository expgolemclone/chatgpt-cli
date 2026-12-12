import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Profile } from '../browser/profiles.ts';
import { readRegularFile } from './files.ts';
type PlanObservation = { time: number; nonFree: boolean };
export interface SendHistory {
  promptsById: Map<string, Map<string, number>>;
  promptsByLegacyName: Map<string, Map<string, number>>;
  promptsByAccount: Map<string, Map<string, number>>;
  overlappingAccounts: Set<string>;
  promptsByName: Map<string, Map<string, number>>;
  planById: Map<string, PlanObservation>;
}

export const accountKey = (email: string): string => createHash('sha256').update(email.toLowerCase()).digest('hex');

const newerPlan = (current: PlanObservation | undefined, next: PlanObservation): PlanObservation => {
  if (!current) return next;
  if (current.time !== next.time) return next.time > current.time ? next : current;
  return next.nonFree ? next : current;
};

export function profilePlanHint(history: SendHistory, profile: Profile): 'non-free' | 'free' | 'unknown' {
  const latest = history.planById.get(profile.id);
  return latest === undefined ? 'unknown' : latest.nonFree ? 'non-free' : 'free';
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
    planById: new Map(), overlappingAccounts: new Set(),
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
      if (record.event === 'sending') {
        if (!('promptId' in record) || typeof record.promptId !== 'string' || !record.promptId ||
            !Number.isFinite(parsedTime)) {
          throw new Error(`Invalid sending event in prompt log: ${name}`);
        }
        const id = 'profileId' in record ? record.profileId : undefined;
        if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id))) {
          throw new Error(`Invalid sending event in prompt log: ${name}`);
        }
        const account = 'accountId' in record ? record.accountId : undefined;
        if (account !== undefined && (typeof account !== 'string' || !/^[0-9a-f]{64}$/.test(account))) {
          throw new Error(`Invalid sending event in prompt log: ${name}`);
        }
        if (typeof account === 'string') {
          accounts.add(account);
          const prompts = history.promptsByAccount.get(account) ?? new Map<string, number>();
          prompts.set(record.promptId, Math.max(prompts.get(record.promptId) ?? -Infinity, parsedTime));
          history.promptsByAccount.set(account, prompts);
        }
        const legacyName = 'profile' in record && typeof record.profile === 'string' && record.profile
          ? record.profile.toLowerCase() : undefined;
        if (legacyName && (account === undefined || account === accountKey(legacyName))) {
          const prompts = history.promptsByName.get(legacyName) ?? new Map<string, number>();
          prompts.set(record.promptId, Math.max(prompts.get(record.promptId) ?? -Infinity, parsedTime));
          history.promptsByName.set(legacyName, prompts);
        }
        const key = id ?? legacyName;
        if (key) {
          const histories = id === undefined ? history.promptsByLegacyName : history.promptsById;
          const prompts = histories.get(key) ?? new Map<string, number>();
          prompts.set(record.promptId, Math.max(prompts.get(record.promptId) ?? -Infinity, parsedTime));
          histories.set(key, prompts);
        }
        if (typeof id === 'string') {
          history.planById.set(id, newerPlan(history.planById.get(id), { time: parsedTime, nonFree: false }));
        }
      } else if (record.event === 'profile-skipped' && 'reason' in record && record.reason === 'non-free-account') {
        if (!Number.isFinite(parsedTime)) throw new Error(`Invalid profile event in prompt log: ${name}`);
        const id = 'profileId' in record ? record.profileId : undefined;
        if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id))) {
          throw new Error(`Invalid profile event in prompt log: ${name}`);
        }
        if (typeof id === 'string') {
          history.planById.set(id, newerPlan(history.planById.get(id), { time: parsedTime, nonFree: true }));
        }
      }
    }
    if (overlaps) for (const id of accounts) history.overlappingAccounts.add(id);
  }
  return history;
}

