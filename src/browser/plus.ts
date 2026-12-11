import { dirname } from 'node:path';
import { acquirePathLock } from '../storage/lock.ts';
import { openProfile } from './chromium.ts';
import { inspectProfiles, observeProfile, type Inspection } from './inspect.ts';
import { isProfileRunning } from './processes.ts';
import { listAllProfiles, type Profile } from './profiles.ts';

const inUse: Inspection = { status: 'unknown', email_address: null, state: '不明', reason: 'profile_in_use' };
const confirmedPlus = (inspection: Inspection) => inspection.status === 'logged_in' &&
  inspection.state === 'plus' && inspection.reason === 'native_profile_confirmed';

/** Open only a profile whose current personal account is confirmed Plus. */
export async function openPlusProfile(base: string): Promise<Profile> {
  const profiles = listAllProfiles(base);
  if (!profiles.length) throw new Error('No dedicated profiles. Run chatgpt-cli login to create one.');
  let inUseCount = 0;
  for await (const { profile, inspection } of inspectProfiles(profiles, async profile => {
    const release = await acquirePathLock(dirname(profile.path));
    try {
      if (isProfileRunning(profile)) {
        inUseCount++;
        return inUse;
      }
      const inspection = await observeProfile(profile);
      if (confirmedPlus(inspection)) {
        if (isProfileRunning(profile)) {
          inUseCount++;
          return inUse;
        }
        await openProfile(profile, 'https://chatgpt.com/');
      }
      return inspection;
    } finally {
      await release();
    }
  })) {
    if (confirmedPlus(inspection)) return profile;
  }
  throw new Error('No currently signed-in personal Plus profile could be confirmed.' +
    (inUseCount ? ' Close dedicated browser profiles and try again.' : ''));
}
