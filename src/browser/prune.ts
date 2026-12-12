import { lstatSync } from 'node:fs';
import { sep } from 'node:path';
import { inspectProfile, inspectProfiles, profileInUse } from './inspect.ts';
import { isProfileRunning } from './processes.ts';
import { assertDedicatedDirectory, listProfiles, removeProfile, type Profile } from './profiles.ts';
import { defaultBrowser, type BrowserName } from './browsers.ts';

type ConfirmDeletion = (profile: Profile) => Promise<boolean>;

export async function* pruneProfiles(root: string, confirm: ConfirmDeletion, inspect = inspectProfile, browser: BrowserName = defaultBrowser) {
  assertDedicatedDirectory(root, false);
  if (root.toLowerCase().split(sep).includes('archive')) throw new Error('Archived profiles cannot be pruned.');
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  const profiles = listProfiles(root, undefined, browser);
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
