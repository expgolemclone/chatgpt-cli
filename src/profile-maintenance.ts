import { lstatSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { checkAccessCooldown, AccessStateError } from './browser/access.ts';
import { AccessBlockedError, emailPattern } from './browser/account.ts';
import { assertIdentity, profileEmailPath, removeProfile, renameProfile, type Profile } from './browser/profiles.ts';
import { tryAcquirePathLock } from './storage/lock.ts';

type Change =
  | { action: 'renamed'; profile: Profile; name: string }
  | { action: 'duplicate'; profile: Profile; kept: Profile }
  | { action: 'kept'; profile: Profile; reason: string };

const placeholder = /^未ログイン-\d+$/;

/** Reconcile only this run's observed initial logins, after all Edge windows have closed. */
export async function maintainProfiles(root: string, observed: Map<Profile, string>, report: (change: Change) => void) {
  const { isProfileRunning } = await import('./browser/processes.ts');
  const assertIdle = (profile: Profile) => {
    assertIdentity(profile);
    if (isProfileRunning(profile)) throw new Error('Profile in use.');
  };
  const groups = new Map<string, Profile[]>();
  for (const [profile, value] of observed) {
    const email = value.toLowerCase();
    if (emailPattern.test(profile.name) && profile.name.toLowerCase() !== email) {
      report({ action: 'kept', profile, reason: 'account-mismatch' });
      continue;
    }
    if (!placeholder.test(profile.name) && !emailPattern.test(profile.name)) continue;
    const group = groups.get(email) ?? [];
    group.push(profile);
    groups.set(email, group);
  }

  for (const [email, group] of groups) {
    group.sort((a, b) => Number(placeholder.test(a.name)) - Number(placeholder.test(b.name)) ||
      a.name.localeCompare(b.name, 'en', { numeric: true }));
    const [first, ...others] = group;
    if (!first || (!others.length && first.name.toLowerCase() === email)) continue;
    const releases: Array<() => Promise<void>> = [];
    let reason = 'invalid-profile-name';
    try {
      checkAccessCooldown(root);
      const target = profileEmailPath(root, email);
      const rename = first.name.toLowerCase() !== email;
      // Lock both sides of the rename. A busy or replaced directory invalidates the whole group.
      reason = 'profile-busy-or-changed';
      for (const path of [...group.map(p => p.path), ...(rename ? [target] : [])]) {
        const release = await tryAcquirePathLock(path);
        if (!release) throw new Error('Profile busy.');
        releases.push(release);
      }
      for (const profile of group) assertIdle(profile);
      if (rename && lstatSync(target, { throwIfNoEntry: false })) {
        report({ action: 'kept', profile: first, reason: 'name-in-use' });
        continue;
      }
      if (others.length) {
        reason = 'duplicate-not-confirmed';
        const { verifySingleLogin } = await import('./usage/collect.ts');
        const keeper = await verifySingleLogin(first, email);
        if (!keeper) throw new Error('Keeper not verified.');
        for (const profile of others) {
          assertIdle(profile);
          const login = await verifySingleLogin(profile, email);
          if (!isDeepStrictEqual(keeper, login)) throw new Error('Different or multiple logins.');
        }
        checkAccessCooldown(root);
        reason = 'profile-busy-or-changed';
        for (const profile of group) assertIdle(profile);
      }
      const kept = rename ? renameProfile(first, email) : first;
      if (rename) report({ action: 'renamed', profile: first, name: kept.name });
      for (const profile of others) {
        assertIdle(kept);
        assertIdle(profile);
        if (profile.id === kept.id) throw new Error('Duplicate profile identity.');
        removeProfile(profile);
        report({ action: 'duplicate', profile, kept });
      }
    } catch (error) {
      if (error instanceof AccessBlockedError || error instanceof AccessStateError) throw error;
      report({ action: 'kept', profile: first, reason });
    } finally {
      await Promise.all(releases.map(release => release()));
    }
  }
}
