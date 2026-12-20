import { dirname, join } from 'node:path';
import { profilePlanHint, readSendHistory } from '../storage/history.ts';
import { availableForVisit, checkAccessCooldown } from './access.ts';
import { openProfile } from './chromium.ts';
import { inspectProfiles, observeProfile, type Inspection } from './inspect.ts';
import { listProfiles, type Profile } from './profiles.ts';

const confirmedPlus = (inspection: Inspection) => inspection.status === 'logged_in' &&
  inspection.state === 'plus' && inspection.reason === 'native_profile_confirmed';

/** Open only a profile whose current personal account is confirmed Plus. */
export async function openPlusProfile(root: string): Promise<Profile> {
  const listed = listProfiles(root);
  if (!listed.length) throw new Error('No dedicated profiles. Run chatgpt-cli login to create one.');
  const history = readSendHistory(join(dirname(root), 'logs'));
  const rank = (profile: Profile) => {
    const hint = profilePlanHint(history, profile);
    return hint === 'plus' ? 0 : hint === 'unknown' ? 1 : 2;
  };
  const profiles = [...listed].sort((a, b) => rank(a) - rank(b));
  let inUse = false;
  const matches = inspectProfiles(profiles, observeProfile, async (profile, inspection) => {
    if (inspection.reason === 'profile_in_use') inUse = true;
    if (!confirmedPlus(inspection)) return;
    // The user-facing window is a second visit, without automation or a debugging listener.
    if (!await availableForVisit(profile, Date.now())) {
      inUse = true;
      return;
    }
    checkAccessCooldown(root);
    await openProfile(profile, 'https://chatgpt.com/');
    return profile;
  });
  for await (const match of matches) if (match) return match;
  throw new Error('No currently signed-in personal Plus profile could be confirmed.' +
    (inUse ? ' Close dedicated browser profiles and try again.' : ''));
}
