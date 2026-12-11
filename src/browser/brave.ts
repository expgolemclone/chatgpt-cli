import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute, join } from 'node:path';
import { unlinkSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import type { Browser, BrowserContext, Page } from 'playwright';
import { assertIdentity, type Profile } from './profiles.ts';
import { readRegularFile } from '../storage/files.ts';

const braveArguments = ['--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-mode'];

export function braveExecutable(): string {
  const value = execFileSync('reg.exe',
    ['query', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\brave.exe', '/ve'],
    { encoding: 'utf8', windowsHide: true }).match(/REG_SZ\s+([^\r\n]+)/)?.[1]?.trim();
  if (!value || !isAbsolute(value)) throw new Error('Installed Brave App Path is missing.');
  return value;
}

/** Elevated Brave hands off to a different, unelevated process. Its listener would not belong to our child. */
export async function assertStandardUser(): Promise<void> {
  const { default: koffi } = await import('koffi');
  if (koffi.load('shell32.dll').func('int __stdcall IsUserAnAdmin()')()) {
    throw new Error('Run this command in a non-elevated Windows terminal so Brave keeps its original process.');
  }
}

async function startBrave(profile: Profile, arguments_: string[], detached: boolean): Promise<ChildProcess> {
  assertIdentity(profile);
  const process = spawn(braveExecutable(), [...braveArguments, `--user-data-dir=${profile.path}`, ...arguments_],
    { stdio: 'ignore', detached, windowsHide: !detached });
  await once(process, 'spawn');
  return process;
}

/** Normal installed Brave, with no Playwright launch or remote-debugging flags. The user owns its lifetime. */
export async function openProfile(profile: Profile, url: string): Promise<void> {
  await assertStandardUser();
  const { isProfileRunning } = await import('./processes.ts');
  if (!isProfileRunning(profile)) {
    const prepared = await launchProfile(profile);
    await prepared.close();
  }
  const process = await startBrave(profile, ['--start-minimized', '--new-window', url], true);
  process.unref();
}

/** Apply the requested Shields settings before the profile visits any external site. */
async function configureShields(page: Page): Promise<void> {
  page.setDefaultTimeout(10_000);
  await page.goto('brave://settings/shields', { waitUntil: 'domcontentloaded' });
  const shields = page.locator('settings-default-brave-shields-page');
  const ads = shields.locator('#adControlType');
  const cookies = shields.locator('#cookieControlType');
  const fingerprints = shields.locator('#fingerprintingToggleControlType');
  await ads.selectOption('block');
  await cookies.selectOption('block_third_party');
  if (!await fingerprints.evaluate(element => (element as HTMLElement & { checked: boolean }).checked)) {
    await fingerprints.locator('cr-toggle').click();
  }
  if (await ads.inputValue() !== 'block' || await cookies.inputValue() !== 'block_third_party' ||
      !await fingerprints.evaluate(element => (element as HTMLElement & { checked: boolean }).checked)) {
    throw new Error('Brave Shields settings could not be applied.');
  }
  await page.goto('about:blank');
}

export function parseEndpoint(value: string): { port: number; endpoint: string } {
  const lines = value.trimEnd().split(/\r?\n/);
  const port = Number(lines[0]);
  if (lines.length !== 2 || !/^[0-9]+$/.test(lines[0]!) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(lines[1]!)) throw new Error('Invalid Brave CDP endpoint.');
  return { port, endpoint: `ws://127.0.0.1:${port}${lines[1]}` };
}

function listeners(port: number): { address: string; pid: number }[] {
  return execFileSync('netstat.exe', ['-ano'], { encoding: 'utf8', windowsHide: true })
    .split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(fields => fields[0] === 'TCP' && fields[3] === 'LISTENING' && fields[1]?.endsWith(`:${port}`))
    .map(fields => ({ address: fields[1]!.slice(0, fields[1]!.lastIndexOf(':')), pid: Number(fields[4]) }));
}

const running = (process: ChildProcess) => process.exitCode === null && process.signalCode === null;
async function waitForExit(process: ChildProcess, milliseconds: number): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  while (running(process) && Date.now() < deadline) await setTimeout(50);
  return !running(process);
}

/** Directly start ordinary Brave, then attach only to the CDP listener owned by that new process. */
export async function launchProfile(profile: Profile, artifactsDir?: string): Promise<{ context: BrowserContext; close: () => Promise<void> }> {
  await assertStandardUser();
  assertIdentity(profile);
  const marker = join(profile.path, 'DevToolsActivePort');
  const previous = readRegularFile(marker);
  if (previous !== undefined) {
    if (listeners(parseEndpoint(previous).port).length) throw new Error('Dedicated Brave profile is already in use.');
    unlinkSync(marker);
  }
  const process = await startBrave(profile,
    ['--start-minimized', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', 'about:blank'], false);
  let browser: Browser | undefined;
  const close = async () => {
    try {
      if (browser?.isConnected()) {
        const session = await browser.newBrowserCDPSession();
        await session.send('Browser.close');
      }
    } finally {
      if (!await waitForExit(process, 10_000)) {
        // Only the process created here can be terminated, never an existing Brave instance.
        let terminationError: unknown;
        try {
          execFileSync('taskkill.exe', ['/PID', String(process.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } catch (error) {
          terminationError = error;
        }
        // taskkill can report an already-exited child after successfully terminating the parent.
        if (!await waitForExit(process, 10_000)) {
          throw new Error('Owned Brave process did not exit.', { cause: terminationError });
        }
      }
      await browser?.close();
      const endpoint = readRegularFile(marker);
      if (endpoint !== undefined && listeners(parseEndpoint(endpoint).port).length === 0) unlinkSync(marker);
    }
  };
  try {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (!running(process)) throw new Error('Brave exited before CDP; close any window using this profile.');
      let value: string | undefined;
      try {
        value = readRegularFile(marker);
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'EBUSY') throw error;
        // Brave briefly locks this file while publishing its endpoint. It is not ready yet.
      }
      if (value !== undefined) {
        const { port, endpoint } = parseEndpoint(value);
        const owners = listeners(port);
        if (owners.length !== 1 || owners[0]!.address !== '127.0.0.1' || owners[0]!.pid !== process.pid) {
          throw new Error('Brave CDP endpoint is not an owned loopback listener.');
        }
        if (!running(process)) throw new Error('Brave exited before CDP attachment.');
        const { chromium } = await import('playwright');
        browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000, ...(artifactsDir && { artifactsDir }) });
        if (browser.contexts().length !== 1) throw new Error('Unexpected Brave browser context count.');
        const context = browser.contexts()[0]!;
        const page = context.pages().find(page => page.url() === 'about:blank');
        if (!page) throw new Error('Brave did not open its initial blank page.');
        const session = await context.newCDPSession(page);
        try {
          const { windowId } = await session.send('Browser.getWindowForTarget');
          await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
          const { bounds } = await session.send('Browser.getWindowBounds', { windowId });
          if (bounds.windowState !== 'minimized') throw new Error('Brave window could not be minimized.');
        } finally { await session.detach(); }
        await configureShields(page);
        return { context, close };
      }
      await setTimeout(100);
    }
    throw new Error('Brave CDP startup timed out.');
  } catch (error) {
    await close();
    throw error;
  }
}
