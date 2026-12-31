import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { absoluteDirectory, readRegularFile } from '../storage/files.ts';

export interface Profile { name: string; path: string; id: string }
const identityFile = '.chatgpt-cli-id';
const samePath = (a: string, b: string) => normalize(a).toLowerCase() === normalize(b).toLowerCase();
export const containsPath = (parent: string, child: string) => {
  const difference = relative(parent.toLowerCase(), child.toLowerCase());
  return difference === '' || (difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference));
};

function localAppData(): string {
  const path = process.env.LOCALAPPDATA;
  if (!path || !absoluteDirectory(path)) throw new Error('LOCALAPPDATA must be an absolute directory.');
  return resolve(path);
}

export function profileRoot(): string {
  return join(localAppData(), 'chatgpt-cli', 'edge-profiles');
}

export function assertDedicatedDirectory(path: string, required: boolean): void {
  if (!absoluteDirectory(path)) throw new Error('Dedicated profile directories must be absolute.');
  const local = localAppData();
  if (containsPath(path, local) || (containsPath(local, path) && !containsPath(profileRoot(), path))) {
    throw new Error('Only dedicated Edge profiles can be used under LOCALAPPDATA.');
  }
  assertProfileDirectory(path, required);
}

/** Reject links in every existing ancestor, including before creating a new directory. */
export function assertProfileDirectory(path: string, required: boolean): void {
  let existing = path;
  let entry = lstatSync(existing, { throwIfNoEntry: false });
  while (!entry) {
    const parent = dirname(existing);
    if (parent === existing) throw new Error('Profile directory has no accessible parent.');
    existing = parent;
    entry = lstatSync(existing, { throwIfNoEntry: false });
  }
  if (!entry.isDirectory() || entry.isSymbolicLink() || !samePath(realpathSync(existing), existing)) {
    throw new Error('Profile directory and its ancestors must be regular, unlinked directories.');
  }
  if (required && !samePath(existing, path)) {
    throw new Error('Dedicated profile directory is missing. Run chatgpt-cli login to create a profile.');
  }
}

function readProfileId(path: string): string | undefined {
  const value = readRegularFile(join(path, identityFile))?.trim();
  if (value !== undefined && !/^[0-9a-f]{32}$/.test(value)) throw new Error('Invalid profile identity.');
  return value;
}

export function assertIdentity(profile: Profile): void {
  assertDedicatedDirectory(profile.path, true);
  if (!profile.id || readProfileId(profile.path) !== profile.id) {
    throw new Error(`Profile identity changed: ${profile.path}`);
  }
}

export function profileEmailPath(root: string, email: string): string {
  // Server-provided email addresses are not necessarily valid Windows file names.
  if (!/^[^@\\/<>:"|?*\s\p{Cc}]+@[^@\\/<>:"|?*\s\p{Cc}]+$/u.test(email) || email.endsWith('.') ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(email) || email.length > 254) {
    throw new Error('Email cannot be used as a profile name.');
  }
  return join(root, email);
}

export function renameProfile(profile: Profile, email: string): Profile {
  const path = profileEmailPath(dirname(profile.path), email);
  assertIdentity(profile);
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('Profile name already in use.');
  renameSync(profile.path, path);
  const renamed = { ...profile, name: email, path };
  assertIdentity(renamed);
  return renamed;
}

export function removeProfile(profile: Profile): void {
  assertIdentity(profile);
  rmSync(profile.path, { recursive: true, maxRetries: 10, retryDelay: 200 });
}

/** Only marked direct children are selectable, never arbitrary paths. */
export function listProfiles(root: string, name?: string): Profile[] {
  assertDedicatedDirectory(root, false);
  const profiles: Profile[] = [];
  const ids = new Set<string>();
  const entries = lstatSync(root, { throwIfNoEntry: false }) ? readdirSync(root, { withFileTypes: true }) : [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.toLowerCase() === 'archive' || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
    const path = join(root, entry.name);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    assertProfileDirectory(path, true);
    const id = readProfileId(path);
    if (id === undefined) continue;
    if (ids.has(id)) throw new Error('Duplicate local profile identity.');
    ids.add(id);
    profiles.push({ name: entry.name, path, id });
  }
  return selectProfiles(profiles, name);
}

export function selectProfiles(profiles: Profile[], name?: string): Profile[] {
  if (name === undefined) return profiles;
  const matches = profiles.filter(profile => profile.name.toLowerCase() === name.toLowerCase());
  if (!matches.length) throw new Error(`No profile named "${name}". Run chatgpt-cli profiles to see available names.`);
  if (matches.length > 1) throw new Error(`Profile name "${name}" is ambiguous.`);
  return matches;
}

export function createProfile(root: string): Profile {
  assertDedicatedDirectory(root, false);
  const occupied = new Set(lstatSync(root, { throwIfNoEntry: false }) ? readdirSync(root).map(name => name.toLowerCase()) : []);
  let number = 1;
  while (occupied.has(`未ログイン-${String(number).padStart(3, '0')}`)) number++;
  const name = `未ログイン-${String(number).padStart(3, '0')}`;
  const profile = { name, path: join(root, name), id: randomUUID().replaceAll('-', '') };
  mkdirSync(root, { recursive: true });
  assertProfileDirectory(root, true);
  // Stage outside the inventory so a concurrent listing cannot select a half-installed profile.
  const temporary = mkdtempSync(join(dirname(root), '.chatgpt-profile-'));
  try {
    writeFileSync(join(temporary, identityFile), profile.id, { flag: 'wx' });
    // Atomic installation; a collision fails without overwriting or merging browser data.
    if (lstatSync(profile.path, { throwIfNoEntry: false })) throw new Error('Profile directory already exists.');
    renameSync(temporary, profile.path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return profile;
}
