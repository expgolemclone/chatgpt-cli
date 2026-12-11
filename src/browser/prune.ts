import { lstatSync } from 'node:fs';
import { sep } from 'node:path';
import { tryAcquirePathLock } from '../storage/lock.ts';
import { inspectProfile, inspectProfiles, type Inspection } from './inspect.ts';
import { isProfileRunning } from './processes.ts';
import { assertDedicatedDirectory, listProfiles, removeProfile, type Profile } from './profiles.ts';
import { defaultBrowser, type BrowserName } from './browsers.ts';

const inUse: Inspection = { status: 'unknown', email_address: null, state: '不明', reason: 'profile_in_use' };
type ConfirmDeletion = (profile: Profile) => Promise<boolean>;

export async function* pruneProfiles(root: string, confirm: ConfirmDeletion, inspect = inspectProfile, browser: BrowserName = defaultBrowser) {
  assertDedicatedDirectory(root, false);
  if (root.toLowerCase().split(sep).includes('archive')) throw new Error('Archived profiles cannot be pruned.');
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  const profiles = listProfiles(root, undefined, browser);
  for await (const { profile, inspection } of inspectProfiles(profiles, async profile => {
    const releaseProfile = await tryAcquirePathLock(profile.path);
    if (!releaseProfile) return inUse;
    try {
      if (!lstatSync(profile.path, { throwIfNoEntry: false }) || isProfileRunning(profile)) return inUse;
      return await inspect(profile);
    } finally {
      await releaseProfile();
    }
  })) {
    let { status, reason } = inspection;
    let action: 'keep' | 'deleted' = 'keep';
    if (status === 'logged_out') {
      if (isProfileRunning(profile)) {
        ({ status, reason } = inUse);
      } else if (!await confirm(profile)) {
        reason = 'not_confirmed';
      } else {
        const releaseProfile = await tryAcquirePathLock(profile.path);
        if (!releaseProfile) {
          ({ status, reason } = inUse);
        } else {
          try {
            if (!lstatSync(profile.path, { throwIfNoEntry: false }) || isProfileRunning(profile)) {
              ({ status, reason } = inUse);
            } else {
              removeProfile(profile);
              action = 'deleted';
            }
          } finally {
            await releaseProfile();
          }
        }
      }
    }
    yield { profile, status, reason, action };
  }
}
