import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { dirname, isAbsolute, join } from 'node:path';
import { mkdirSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import type { Browser, Page } from 'playwright';
import type { ChallengeEvent } from './account.ts';
import { showOfferNotice } from './offer.ts';
import { assertIdentity, assertProfileDirectory, type Profile } from './profiles.ts';
import { readRegularFile } from '../storage/files.ts';

export function edgeExecutable(): string {
  const key = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe';
  const value = execFileSync('reg.exe', ['query', key, '/ve'],
    { encoding: 'utf8', windowsHide: true }).match(/REG_SZ\s+([^\r\n]+)/)?.[1]?.trim();
  if (!value || !isAbsolute(value)) throw new Error('Installed Edge App Path is missing.');
  return value;
}

/** Elevated Chromium hands off to a different, unelevated process. Its listener would not belong to our child. */
export async function assertStandardUser(): Promise<void> {
  const { default: koffi } = await import('koffi');
  if (koffi.load('shell32.dll').func('int __stdcall IsUserAnAdmin()')()) {
    throw new Error('Run this command in a non-elevated Windows terminal so the browser keeps its original process.');
  }
}

async function startBrowser(directory: string, arguments_: string[], detached: boolean): Promise<ChildProcess> {
  const process = spawn(edgeExecutable(), [
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-mode',
    '--disable-features=msImplicitSignin,msEnableWebToBrowserSignIn,msEnableAADWebToBrowserSignIn,msSeamlessWebToBrowserSignIn,msEdgeOnRampImport,msEdgeFRESpartanImportAllowed,msEdgeContinuousMigrationUser',
    `--user-data-dir=${directory}`, '--hide-crash-restore-bubble', ...arguments_,
  ], { stdio: 'ignore', detached, windowsHide: !detached });
  await once(process, 'spawn');
  return process;
}

/** Installed Edge, with no Playwright launch or remote-debugging flags. The user owns its lifetime. */
export async function openProfile(profile: Profile, url: string): Promise<void> {
  await assertStandardUser();
  assertIdentity(profile);
  const process = await startBrowser(profile.path, ['--new-window', url], true);
  process.unref();
}

/** Keep local reports out of signed-in browsers and the login profile inventory. */
export async function openUsageReport(file: string): Promise<void> {
  await assertStandardUser();
  const directory = join(dirname(file), 'report-profiles', 'usage');
  assertProfileDirectory(directory, false);
  mkdirSync(directory, { recursive: true });
  assertProfileDirectory(directory, true);
  const process = await startBrowser(directory, ['--new-window', pathToFileURL(file).href], true);
  process.unref();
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

// Shortcuts can run without a console. Keep Edge minimized until the user chooses to open it.
function showVerificationNotice(deadline: string): () => void {
  const notice = execFile('mise.exe', ['exec', '--', 'pwsh', '-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    $icon = [Windows.Forms.NotifyIcon]::new()
    try {
      $icon.Icon = [Drawing.SystemIcons]::Information
      $icon.Text = 'chatgpt-cli: 専用 Edge で本人確認 ${deadline} まで'
      $icon.Visible = $true
      $icon.ShowBalloonTip(15000, 'chatgpt-cli', '${deadline} までに専用 Edge を開いて Cloudflare の本人確認をしてください. 確認後に処理を再開します.', 'Info')
      [void][Console]::ReadLine()
    } finally { $icon.Dispose() }
  `], { windowsHide: true }, error => {
    if (error) console.error('Could not display the verification notice.');
  });
  return () => notice.stdin?.end();
}

/** Directly start the installed browser, then attach only to its owned CDP listener. */
export async function launchProfile(profile: Profile, artifactsDir?: string): Promise<{
  page: Page; close: () => Promise<void>; onChallenge: (event: ChallengeEvent) => Promise<void>;
  onOffer: (text: string) => Promise<void>;
  openBackgroundTab: () => Promise<Page>;
}> {
  await assertStandardUser();
  assertIdentity(profile);
  const marker = join(profile.path, 'DevToolsActivePort');
  const previous = readRegularFile(marker);
  if (previous !== undefined) {
    if (listeners(parseEndpoint(previous).port).length) throw new Error('Dedicated browser profile is already in use.');
    unlinkSync(marker);
  }
  assertIdentity(profile);
  const process = await startBrowser(profile.path,
    ['--no-startup-window', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'], false);
  let browser: Browser | undefined;
  let dismissNotice: (() => void) | undefined;
  const close = async () => {
    dismissNotice?.();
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
        // Create the window minimized instead of letting Edge take focus before CDP connects.
        const session = await browser.newBrowserCDPSession();
        const [page, { targetId }] = await Promise.all([
          context.waitForEvent('page', { timeout: 15_000 }),
          session.send('Target.createTarget', {
            url: 'about:blank', newWindow: true, background: true, windowState: 'minimized',
          }),
        ]);
        const { bounds, windowId } = await session.send('Browser.getWindowForTarget', { targetId });
        if (bounds.windowState !== 'minimized') throw new Error('Edge did not start minimized.');
        if (page.url() !== 'about:blank' || context.pages().length !== 1) {
          throw new Error('Edge did not open a single blank tab.');
        }
        const setWindow = async (windowState: 'normal' | 'minimized') => {
          await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
        };
        const onChallenge = async (event: ChallengeEvent) => {
          if (event.phase === 'waiting' && event.verifyBy && !dismissNotice) {
            const deadline = event.verifyBy.toTimeString().slice(0, 8);
            console.error(`${profile.name}: complete verification in the dedicated Edge window by ${deadline}.`);
            dismissNotice = showVerificationNotice(deadline);
          }
          if (event.phase === 'cleared' && dismissNotice) {
            dismissNotice();
            dismissNotice = undefined;
            await setWindow('minimized');
          }
        };
        const onOffer = (text: string) => showOfferNotice(page, profile.name, text, setWindow);
        const openBackgroundTab = async () => {
          const [tab, target] = await Promise.all([
            context.waitForEvent('page', { timeout: 10_000 }),
            session.send('Target.createTarget', { url: 'about:blank', background: true, focus: false }),
          ]);
          const window = await session.send('Browser.getWindowForTarget', { targetId: target.targetId });
          if (window.windowId !== windowId || window.bounds.windowState !== 'minimized' || tab.url() !== 'about:blank') {
            throw new Error('Expected a background tab in the minimized Edge window.');
          }
          return tab;
        };
        return { page, close, onChallenge, onOffer, openBackgroundTab };
      }
      await setTimeout(100);
    }
    throw new Error('Browser CDP startup timed out.');
  } catch (error) {
    await close();
    throw error;
  }
}
