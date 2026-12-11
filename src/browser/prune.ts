import { lstatSync, rmSync } from 'node:fs';
import { sep } from 'node:path';
import { acquirePathLock } from '../storage/lock.ts';
import { inspectProfile, inspectProfiles, type Inspection } from './inspect.ts';
import { isProfileRunning } from './processes.ts';
import { assertDedicatedDirectory, assertIdentity, listProfiles, type Profile } from './profiles.ts';
import { defaultBrowser, type BrowserName } from './browsers.ts';

const inUse: Inspection = { status: 'unknown', email_address: null, state: '不明', reason: 'profile_in_use' };
type ConfirmDeletion = (profile: Profile) => Promise<boolean>;

export async function* pruneProfiles(root: string, confirm: ConfirmDeletion, inspect = inspectProfile, browser: BrowserName = defaultBrowser) {
  assertDedicatedDirectory(root, false);
  if (root.toLowerCase().split(sep).includes('archive')) throw new Error('Archived profiles cannot be pruned.');
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  const release = await acquirePathLock(root);
  try {
    const profiles = listProfiles(root, undefined, browser);
    for await (const { profile, inspection } of inspectProfiles(profiles,
      async profile => isProfileRunning(profile) ? inUse : inspect(profile))) {
      let { status, reason } = inspection;
      let action: 'keep' | 'deleted' = 'keep';
      if (status === 'logged_out') {
        if (isProfileRunning(profile)) {
          ({ status, reason } = inUse);
        } else if (!await confirm(profile)) {
          reason = 'not_confirmed';
        } else if (isProfileRunning(profile)) {
          ({ status, reason } = inUse);
        } else {
          assertIdentity(profile);
          rmSync(profile.path, { recursive: true, maxRetries: 10, retryDelay: 200 });
          action = 'deleted';
        }
      }
      yield { profile, status, reason, action };
    }
  } finally {
    await release();
  }
}
