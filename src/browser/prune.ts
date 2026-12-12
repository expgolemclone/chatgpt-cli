import { lstatSync } from 'node:fs';
import { sep } from 'node:path';
import { inspectProfile, inspectProfiles, profileInUse } from './inspect.ts';
import { isProfileRunning } from './processes.ts';
import { listProfiles, removeProfile, type Profile } from './profiles.ts';

type ConfirmDeletion = (profile: Profile) => Promise<boolean>;

export async function* pruneProfiles(root: string, confirm: ConfirmDeletion, inspect = inspectProfile) {
  if (root.toLowerCase().split(sep).includes('archive')) throw new Error('Archived profiles cannot be pruned.');
  const profiles = listProfiles(root);
  yield* inspectProfiles(profiles, inspect, async (profile, inspection) => {
    let { status, reason } = inspection;
    let action: 'keep' | 'deleted' = 'keep';
    if (status === 'logged_out') {
      if (isProfileRunning(profile)) {
        ({ status, reason } = profileInUse);
      } else if (!await confirm(profile)) {
        reason = 'not_confirmed';
      } else if (!lstatSync(profile.path, { throwIfNoEntry: false }) || isProfileRunning(profile)) {
        ({ status, reason } = profileInUse);
      } else {
        removeProfile(profile);
        action = 'deleted';
      }
    }
    return { profile, status, reason, action };
  });
}
