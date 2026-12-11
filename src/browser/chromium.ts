import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { unlinkSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import type { Browser, BrowserContext, Page } from 'playwright';
import { assertIdentity, type Profile } from './profiles.ts';
import { readRegularFile } from '../storage/files.ts';
import { browserExecutable, browsers } from './browsers.ts';

/** Elevated Chromium hands off to a different, unelevated process. Its listener would not belong to our child. */
export async function assertStandardUser(): Promise<void> {
  const { default: koffi } = await import('koffi');
  if (koffi.load('shell32.dll').func('int __stdcall IsUserAnAdmin()')()) {
    throw new Error('Run this command in a non-elevated Windows terminal so the browser keeps its original process.');
  }
}

async function startBrowser(profile: Profile, arguments_: string[], detached: boolean): Promise<ChildProcess> {
  assertIdentity(profile);
  const process = spawn(browserExecutable(profile.browser), [...browsers[profile.browser].arguments, `--user-data-dir=${profile.path}`, ...arguments_],
    { stdio: 'ignore', detached, windowsHide: !detached });
  await once(process, 'spawn');
  return process;
}

/** Normal installed browser, with no Playwright launch or remote-debugging flags. The user owns its lifetime. */
export async function openProfile(profile: Profile, url: string): Promise<void> {
  await assertStandardUser();
  const { isProfileRunning } = await import('./processes.ts');
  let restore = false;
  if (browsers[profile.browser].shields && !isProfileRunning(profile)) {
    const prepared = await launchProfile(profile, undefined, true);
    await prepared.close();
    restore = true;
  }
  const process = await startBrowser(profile,
    ['--start-minimized', ...(restore ? ['--restore-last-session'] : []), '--new-window', url], true);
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
      !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(lines[1]!)) throw new Error('Invalid browser CDP endpoint.');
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

/** Directly start the installed browser, then attach only to its owned CDP listener. */
export async function launchProfile(profile: Profile, artifactsDir?: string, restore = false): Promise<{ context: BrowserContext; close: () => Promise<void> }> {
  await assertStandardUser();
  assertIdentity(profile);
  const marker = join(profile.path, 'DevToolsActivePort');
  const previous = readRegularFile(marker);
  if (previous !== undefined) {
    if (listeners(parseEndpoint(previous).port).length) throw new Error('Dedicated browser profile is already in use.');
    unlinkSync(marker);
  }
  const process = await startBrowser(profile,
    ['--start-minimized', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      ...(restore ? ['--hide-crash-restore-bubble', '--restore-last-session'] : []), 'about:blank'], false);
  let browser: Browser | undefined;
  const close = async () => {
    try {
      if (browser?.isConnected()) {
        const session = await browser.newBrowserCDPSession();
        await session.send('Browser.close');
      }
    } finally {
      if (!await waitForExit(process, 10_000)) {
        // Only the process created here can be terminated, never an existing browser instance.
        let terminationError: unknown;
        try {
          execFileSync('taskkill.exe', ['/PID', String(process.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } catch (error) {
          terminationError = error;
        }
        // taskkill can report an already-exited child after successfully terminating the parent.
        if (!await waitForExit(process, 10_000)) {
          throw new Error('Owned browser process did not exit.', { cause: terminationError });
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
      if (!running(process)) throw new Error('Browser exited before CDP; close any window using this profile.');
      let value: string | undefined;
      try {
        value = readRegularFile(marker);
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'EBUSY') throw error;
        // The browser briefly locks this file while publishing its endpoint. It is not ready yet.
      }
      if (value !== undefined) {
        const { port, endpoint } = parseEndpoint(value);
        const owners = listeners(port);
        if (owners.length !== 1 || owners[0]!.address !== '127.0.0.1' || owners[0]!.pid !== process.pid) {
          throw new Error('Browser CDP endpoint is not an owned loopback listener.');
        }
        if (!running(process)) throw new Error('Browser exited before CDP attachment.');
        const { chromium } = await import('playwright');
        browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000, ...(artifactsDir && { artifactsDir }) });
        if (browser.contexts().length !== 1) throw new Error('Unexpected browser context count.');
        const context = browser.contexts()[0]!;
        const page = context.pages().find(page => page.url() === 'about:blank');
        if (!page) throw new Error('Browser did not open its initial blank page.');
        const windows = new Set<number>();
        for (const windowPage of context.pages()) {
          const session = await context.newCDPSession(windowPage);
          try {
            const { windowId } = await session.send('Browser.getWindowForTarget');
            if (windows.has(windowId)) continue;
            windows.add(windowId);
            await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
            const { bounds } = await session.send('Browser.getWindowBounds', { windowId });
            if (bounds.windowState !== 'minimized') throw new Error('Browser window could not be minimized.');
          } finally { await session.detach(); }
        }
        if (browsers[profile.browser].shields) await configureShields(page);
        return { context, close };
      }
      await setTimeout(100);
    }
    throw new Error('Browser CDP startup timed out.');
  } catch (error) {
    await close();
    throw error;
  }
}
