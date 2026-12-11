import { execFileSync } from 'node:child_process';
import { isAbsolute } from 'node:path';

export const browsers = {
  brave: {
    name: 'Brave', directory: 'brave-profiles', normalDirectory: ['BraveSoftware', 'Brave-Browser', 'User Data'],
    appPath: 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\brave.exe',
    arguments: ['--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-mode'],
    shields: true,
  },
  edge: {
    name: 'Edge', directory: 'edge-profiles', normalDirectory: ['Microsoft', 'Edge', 'User Data'],
    appPath: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe',
    arguments: ['--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-mode',
      '--disable-features=msImplicitSignin,msEnableWebToBrowserSignIn,msEnableAADWebToBrowserSignIn,msSeamlessWebToBrowserSignIn,msEdgeOnRampImport,msEdgeFRESpartanImportAllowed,msEdgeContinuousMigrationUser'],
    shields: false,
  },
  chrome: {
    name: 'Chrome', directory: 'chrome-profiles', normalDirectory: ['Google', 'Chrome', 'User Data'],
    appPath: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    arguments: ['--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-mode'],
    shields: false,
  },
} as const;

export type BrowserName = keyof typeof browsers;
export const defaultBrowser: BrowserName = 'brave';
export const browserNames = Object.keys(browsers) as BrowserName[];

export function browserExecutable(browser: BrowserName): string {
  const settings = browsers[browser];
  const value = execFileSync('reg.exe', ['query', settings.appPath, '/ve'],
    { encoding: 'utf8', windowsHide: true }).match(/REG_SZ\s+([^\r\n]+)/)?.[1]?.trim();
  if (!value || !isAbsolute(value)) throw new Error(`Installed ${settings.name} App Path is missing.`);
  return value;
}
