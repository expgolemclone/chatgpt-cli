import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { terminateProfiles } from '../../src/browser/processes.ts';
import { containsPath, type Profile } from '../../src/browser/profiles.ts';

export const manualPreload = `
  import assert from 'node:assert/strict';
  import childProcess from 'node:child_process';
  import {appendFileSync,readFileSync} from 'node:fs';
  import {syncBuiltinESMExports} from 'node:module';
  import {join} from 'node:path';
  const spawn = childProcess.spawn;
  childProcess.spawn = (file, args, options) => {
    assert.match(file, /Microsoft[\\\\/]Edge[\\\\/]Application[\\\\/]msedge.exe$/i);
    assert.equal(options.detached, true);
    assert.equal(options.stdio, 'ignore');
    assert.ok(!args.some(arg => /remote-debugging|enable-automation|headless|test-type|use-mock-keychain|password-store/.test(arg)));
    const directory = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
    assert.ok(args.includes('--new-window'));
    const url = args.at(-1);
    const padding = globalThis.process.env.FIXTURE_PADDING ? ['--fixture-padding=' + 'x'.repeat(900)] : [];
    const process = spawn(file, [...padding, ...args.slice(0,-1), globalThis.process.env.FIXTURE_URL], options);
    process.once('spawn', () => appendFileSync(globalThis.process.env.FIXTURE_LAUNCHES,
      JSON.stringify({pid:process.pid,directory,url,args})+'\\n'));
    return process;
  };
  syncBuiltinESMExports();
`;

export async function closeWindow(pid: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastSignal = 0;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return; }
    if (Date.now() - lastSignal >= 500) {
      // Gracefully close each top-level window of the disposable browser so browser data is flushed.
      try { execFileSync('taskkill.exe', ['/PID', String(pid)], { stdio: 'ignore', windowsHide: true }); }
      catch { /* The process may exit between liveness check and taskkill. */ }
      lastSignal = Date.now();
    }
    await setTimeout(100);
  }
  throw new Error('Disposable ordinary Edge window did not close.');
}

function terminateDisposableStartupBoost(temporary: string): void {
  const root = resolve(temporary);
  const realEdge = join(resolve(process.env.LOCALAPPDATA!), 'Microsoft', 'Edge', 'User Data');
  if (containsPath(root, realEdge) || containsPath(realEdge, root)) return;
  const hasFakeUserData = existsSync(root) && readdirSync(root, { withFileTypes: true }).some(entry =>
    entry.isDirectory() && existsSync(join(root, entry.name, 'Microsoft', 'Edge', 'User Data')));
  if (!hasFakeUserData) return;
  // Closing a disposable Edge window with an overridden LOCALAPPDATA can leave Edge Startup Boost
  // (--no-startup-window) holding files under the fixture's temporary User Data directory.
  const script = `
    $root = [IO.Path]::GetFullPath($env:FIXTURE_TEMP_ROOT).TrimEnd('\\') + '\\'
    $all = @(Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'")
    $byPid = @{}; foreach ($p in $all) { $byPid[[int]$p.ProcessId] = $p }
    foreach ($p in $all) {
      if ($p.CommandLine -and $p.CommandLine.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $parent = $byPid[[int]$p.ParentProcessId]
        if ($parent -and $parent.CommandLine -and $parent.CommandLine -match '--no-startup-window') {
          & taskkill.exe /PID $parent.ProcessId /T /F *> $null
        } else {
          & taskkill.exe /PID $p.ProcessId /F *> $null
        }
      }
    }
    exit 0
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'ignore', windowsHide: true, env: { ...process.env, FIXTURE_TEMP_ROOT: root },
  });
}

/** A detached launcher's exit does not mean every process using the disposable profile has exited. */
export async function removeNativeFixture(temporary: string, profiles: Profile[]): Promise<void> {
  await terminateProfiles(profiles);
  terminateDisposableStartupBoost(temporary);
  await rm(temporary, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
}
