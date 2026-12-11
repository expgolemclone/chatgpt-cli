import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertIdentity, assertProfileDirectory, type Profile } from '../browser/profiles.ts';
import { readRegularFile, replaceRegularFile } from './files.ts';

type Evidence = { time: number; nonFree: boolean };
export interface SendHistory {
  promptsById: Map<string, Map<string, number>>;
  promptsByLegacyName: Map<string, Map<string, number>>;
  byId: Map<string, Evidence>;
  byLegacyName: Map<string, Evidence>;
}

const latest = (first: Evidence | undefined, second: Evidence | undefined): Evidence | undefined => {
  if (!first) return second;
  if (!second) return first;
  if (first.time !== second.time) return first.time > second.time ? first : second;
  return first.nonFree ? first : second;
};

export function isKnownNonFree(history: SendHistory, profile: Profile): boolean {
  return latest(history.byId.get(profile.id), history.byLegacyName.get(profile.name.toLowerCase()))?.nonFree ?? false;
}

export function promptHistoryFor(history: SendHistory, profile: Profile): Map<string, number> {
  const prompts = new Map(history.promptsByLegacyName.get(profile.name.toLowerCase()));
  for (const [id, time] of history.promptsById.get(profile.id) ?? []) {
    prompts.set(id, Math.max(prompts.get(id) ?? -Infinity, time));
  }
  return prompts;
}

/** Read attempted prompts and confirmed plan evidence from the same append-only history. */
export function readSendHistory(directory: string): SendHistory {
  const history: SendHistory = {
    promptsById: new Map(), promptsByLegacyName: new Map(), byId: new Map(), byLegacyName: new Map(),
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
      let nonFree: boolean;
      if (record.event === 'sending') {
        if (!('promptId' in record) || typeof record.promptId !== 'string' || !record.promptId ||
            !Number.isFinite(parsedTime)) {
          throw new Error(`Invalid sending event in prompt log: ${name}`);
        }
        const id = 'profileId' in record ? record.profileId : undefined;
        if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id))) {
          throw new Error(`Invalid sending event in prompt log: ${name}`);
        }
        const legacyName = 'profile' in record && typeof record.profile === 'string' && record.profile
          ? record.profile.toLowerCase() : undefined;
        const key = id ?? legacyName;
        if (key) {
          const histories = id === undefined ? history.promptsByLegacyName : history.promptsById;
          const prompts = histories.get(key) ?? new Map<string, number>();
          prompts.set(record.promptId, Math.max(prompts.get(record.promptId) ?? -Infinity, parsedTime));
          histories.set(key, prompts);
        }
        // Older versions did not necessarily confirm Free before sending.
        continue;
      } else if (record.event === 'profile-skipped' && 'reason' in record && record.reason === 'non-free-account') {
        nonFree = true;
      } else if (record.event === 'profile-plan') {
        if (!('plan' in record) || (record.plan !== 'free' && record.plan !== 'non-free')) {
          throw new Error(`Invalid profile plan in prompt log: ${name}`);
        }
        nonFree = record.plan === 'non-free';
      } else continue;
      if (!Number.isFinite(parsedTime) || !('profile' in record) || typeof record.profile !== 'string' || !record.profile ||
          ('profileId' in record && (typeof record.profileId !== 'string' || !/^[0-9a-f]{32}$/.test(record.profileId)))) {
        throw new Error(`Invalid profile event in prompt log: ${name}`);
      }
      const id = 'profileId' in record ? record.profileId as string : undefined;
      const key = id ?? record.profile.toLowerCase();
      const evidence = id === undefined ? history.byLegacyName : history.byId;
      evidence.set(key, latest(evidence.get(key), { time: parsedTime, nonFree })!);
    }
  }
  return history;
}

/** A successful inspection refreshes the same plan history used by send. */
export function recordProfilePlan(profile: Profile, plan: 'free' | 'non-free'): void {
  assertIdentity(profile);
  const directory = join(dirname(dirname(profile.path)), 'logs');
  assertProfileDirectory(directory, false);
  mkdirSync(directory, { recursive: true });
  assertProfileDirectory(directory, true);
  const time = new Date().toISOString();
  const file = join(directory, `${time.replaceAll(':', '-')}-${randomUUID()}.jsonl`);
  replaceRegularFile(file, JSON.stringify({ time, event: 'profile-plan', profile: profile.name, profileId: profile.id, plan }) + '\n');
}
