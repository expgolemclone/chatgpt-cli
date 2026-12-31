import { lstatSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { checkAccessCooldown, AccessStateError } from './browser/access.ts';
import { AccessBlockedError, emailPattern } from './browser/account.ts';
import { assertIdentity, profileEmailPath, removeProfile, renameProfile, type Profile } from './browser/profiles.ts';
import { tryAcquirePathLock } from './storage/lock.ts';

export type LoginObservation = { email: string } & (
  | { userId?: never; canceled?: never }
  | { userId: string; canceled: boolean }
);

type Change =
  | { action: 'renamed'; profile: Profile; name: string }
  | { action: 'canceled'; profile: Profile }
  | { action: 'duplicate'; profile: Profile; kept: Profile }
  | { action: 'kept'; profile: Profile; reason: string };

const placeholder = /^未ログイン-\d+$/;

/** Reconcile only this run's observed initial logins, after all Edge windows have closed. */
export async function maintainProfiles(root: string, observed: Map<Profile, LoginObservation>, report: (change: Change) => void) {
  const { isProfileRunning } = await import('./browser/processes.ts');
  const assertIdle = (profile: Profile) => {
    assertIdentity(profile);
    if (isProfileRunning(profile)) throw new Error('Profile in use.');
  };
  const groups = new Map<string, Profile[]>();
  for (const [profile, login] of observed) {
    const email = login.email.toLowerCase();
    const mismatch = emailPattern.test(profile.name) && profile.name.toLowerCase() !== email;
    if ((mismatch && !login.userId) || (login.canceled && !mismatch)) {
      report({ action: 'kept', profile, reason: 'account-mismatch' });
      continue;
    }
    if (!placeholder.test(profile.name) && !emailPattern.test(profile.name)) continue;
    const group = groups.get(email) ?? [];
    group.push(profile);
    groups.set(email, group);
  }

  for (const [email, group] of groups) {
    // Only a matching email name takes precedence over a numbered profile.
    const rank = (p: Profile) => p.name.toLowerCase() === email ? 0 : placeholder.test(p.name) ? 1 : 2;
    group.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'en', { numeric: true }));
    const [first, ...others] = group;
    if (!first || (!others.length && first.name.toLowerCase() === email)) continue;
    const releases: Array<() => Promise<void>> = [];
    let reason = 'invalid-profile-name';
    try {
      checkAccessCooldown(root);
      const target = profileEmailPath(root, email);
      const canceled = observed.get(first)!.canceled === true;
      const rename = !canceled && first.name.toLowerCase() !== email;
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
      if (others.length || canceled || emailPattern.test(first.name)) {
        reason = others.length ? 'duplicate-not-confirmed' : 'account-mismatch';
        const { verifySingleLogin } = await import('./usage/collect.ts');
        let keeper;
        for (const profile of group) {
          assertIdle(profile);
          const prior = observed.get(profile)!;
          if (canceled !== !!prior.canceled) throw new Error('Conflicting cancellation evidence.');
          const login = await verifySingleLogin(profile, email, canceled);
          if (!login || (prior.userId && prior.userId !== login.user) || (keeper && !isDeepStrictEqual(keeper, login))) {
            throw new Error('Different or multiple logins.');
          }
          keeper = login;
        }
        checkAccessCooldown(root);
        reason = 'profile-busy-or-changed';
        for (const profile of group) assertIdle(profile);
      }
      if (canceled) {
        // No need to claim the new name when the original directory is being deleted.
        for (const profile of group) {
          assertIdle(profile);
          removeProfile(profile);
          report({ action: 'canceled', profile });
        }
        continue;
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
