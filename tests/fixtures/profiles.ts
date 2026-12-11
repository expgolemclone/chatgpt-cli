import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { createProfile, type Profile } from '../../src/browser/profiles.ts';
import type { BrowserName } from '../../src/browser/browsers.ts';

export function createNamedProfile(root: string, name: string, browser: BrowserName = 'brave'): Profile {
  const profile = createProfile(root, browser);
  const path = join(root, name);
  renameSync(profile.path, path);
  return { ...profile, name, path };
}
