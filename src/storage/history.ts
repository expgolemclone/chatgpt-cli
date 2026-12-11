import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Profile } from '../browser/profiles.ts';
import { readRegularFile } from './files.ts';
export interface SendHistory {
  promptsById: Map<string, Map<string, number>>;
  promptsByLegacyName: Map<string, Map<string, number>>;
  promptsByAccount: Map<string, Map<string, number>>;
  promptsByName: Map<string, Map<string, number>>;
}

export const accountKey = (email: string): string => createHash('sha256').update(email.toLowerCase()).digest('hex');

export function promptHistoryFor(history: SendHistory, profile: Profile): Map<string, number> {
  const prompts = new Map(history.promptsByLegacyName.get(profile.name.toLowerCase()));
  for (const [id, time] of history.promptsById.get(profile.id) ?? []) {
    prompts.set(id, Math.max(prompts.get(id) ?? -Infinity, time));
  }
  return prompts;
}

/** Account history is shared across browsers; only matching legacy email names can be attributed safely. */
export function promptHistoryForAccount(history: SendHistory, email: string): Map<string, number> {
  const prompts = new Map(history.promptsByName.get(email.toLowerCase()) ?? []);
  for (const [id, time] of history.promptsByAccount.get(accountKey(email)) ?? []) {
    prompts.set(id, Math.max(prompts.get(id) ?? -Infinity, time));
  }
  return prompts;
}

/** Read attempted prompts from the append-only history. */
export function readSendHistory(directory: string): SendHistory {
  const history: SendHistory = {
    promptsById: new Map(), promptsByLegacyName: new Map(), promptsByAccount: new Map(), promptsByName: new Map(),
  };
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) return history;
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Prompt logs must be a regular directory.');
  for (const name of readdirSync(directory).filter(name => name.endsWith('.jsonl'))) {
    const contents = readRegularFile(join(directory, name));
    if (contents === undefined) throw new Error(`Prompt log disappeared: ${name}`);
    for (const line of contents.split('\n')) {
      if (!line.trim()) continue;
      let record: unknown;
      try { record = JSON.parse(line); } catch { throw new Error(`Invalid prompt log: ${name}`); }
      if (!record || typeof record !== 'object' || !('event' in record)) continue;
      const parsedTime = 'time' in record && typeof record.time === 'string' ? Date.parse(record.time) : Number.NaN;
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
      }
    }
  }
  return history;
}

