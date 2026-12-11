import assert from 'node:assert/strict';
import childProcess, { ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { chromium, type Browser } from 'playwright';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { launchProfile, openProfile, parseEndpoint } from '../src/browser/chromium.ts';
import { createProfile } from '../src/browser/profiles.ts';
import { browsers, type BrowserName } from '../src/browser/browsers.ts';

test('CDP endpoint metadata accepts only a loopback browser path and valid port', () => {
  assert.deepEqual(parseEndpoint('12345\n/devtools/browser/abc-123\n'),
    { port: 12345, endpoint: 'ws://127.0.0.1:12345/devtools/browser/abc-123' });
  for (const value of [
    '', '0\n/devtools/browser/id', '65536\n/devtools/browser/id', '1e3\n/devtools/browser/id',
    '12345\nhttps://outside.invalid/', '12345\n/devtools/browser/../outside',
    '12345\n/devtools/browser/id\nextra', '12345\n/devtools/browser/id?token=invalid',
  ]) assert.throws(() => parseEndpoint(value));
});

test('changed identities and linked CDP metadata cannot launch or redirect inspection', async () => {
  const temporary = mkdtempSync('C:/dev/tmp/gpt-brave-boundary-');
  try {
    const profile = createProfile(join(temporary, 'profiles'));
    const identity = join(profile.path, '.gpt-usage-id');
    writeFileSync(identity, '0'.repeat(32));
    await assert.rejects(launchProfile(profile), /identity changed/);
    writeFileSync(identity, profile.id!);
    const outside = join(temporary, 'outside');
    writeFileSync(outside, 'untouched');
    const marker = join(profile.path, 'DevToolsActivePort');
    // A directory junction is also rejected as non-file metadata, without following it.
    symlinkSync(temporary, marker, 'junction');
    await assert.rejects(launchProfile(profile), /regular file/);
    assert.equal(readFileSync(outside, 'utf8'), 'untouched');
    rmSync(marker);
    writeFileSync(marker, '12345\nhttps://outside.invalid/');
    await assert.rejects(launchProfile(profile), /Invalid browser CDP endpoint/);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

for (const state of ['Normal', 'Crashed']) {
  test(`manual Brave open preserves the previous session when exit state is ${state}`, async t => {
    const temporary = mkdtempSync('C:/dev/tmp/gpt-brave-recovery-');
    const profile = createProfile(join(temporary, 'profiles'));
    mkdirSync(join(profile.path, 'Default'));
    writeFileSync(join(profile.path, 'Default', 'Preferences'), JSON.stringify({ profile: { exit_type: state } }));
    const children: ChildProcess[] = [];
    const arguments_: string[][] = [];
    const select = () => {
      let value = '';
      return { selectOption: async (next: string) => { value = next; }, inputValue: async () => value };
    };
    const controls: Record<string, unknown> = {
      '#adControlType': select(), '#cookieControlType': select(),
      '#fingerprintingToggleControlType': { evaluate: async () => true },
    };
    const page = {
      url: () => 'about:blank', setDefaultTimeout() {}, goto: async () => {},
      locator: () => ({ locator: (selector: string) => controls[selector] }),
    };
    const context = {
      pages: () => [page],
      newCDPSession: async () => ({
        send: async (method: string) => method === 'Browser.getWindowForTarget'
          ? { windowId: 1 } : { bounds: { windowState: 'minimized' } },
        detach: async () => {},
      }),
    };
    const browser = {
      isConnected: () => true,
      contexts: () => [context],
      newBrowserCDPSession: async () => ({
        send: async () => { Object.defineProperty(children[0]!, 'exitCode', { value: 0 }); },
      }),
      close: async () => {},
    } as unknown as Browser;
    t.mock.method(childProcess, 'execFileSync', ((file: string) => {
      if (file === 'reg.exe') return 'REG_SZ C:\\Program Files\\Browser\\brave.exe';
      assert.equal(file, 'netstat.exe');
      return children[0]?.exitCode === null ? 'TCP 127.0.0.1:12345 0.0.0.0:0 LISTENING 32123' : '';
    }) as typeof childProcess.execFileSync);
    t.mock.method(childProcess, 'spawn', ((_file: string, args: string[], options: { detached: boolean }) => {
      const child = new ChildProcess();
      Object.defineProperty(child, 'pid', { value: 32123 + children.length });
      child.unref = () => {};
      children.push(child);
      arguments_.push(args);
      if (!options.detached) writeFileSync(join(profile.path, 'DevToolsActivePort'), '12345\n/devtools/browser/fixture\n');
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }) as typeof childProcess.spawn);
    t.mock.method(chromium, 'connectOverCDP', async () => browser);
    syncBuiltinESMExports();
    try {
      await openProfile(profile, 'https://example.test/');
      assert.equal(arguments_.length, 2);
      assert.ok(arguments_[0]!.includes('--start-minimized'));
      assert.ok(arguments_[0]!.includes('--hide-crash-restore-bubble'));
      assert.ok(arguments_[0]!.includes('--restore-last-session'));
      assert.equal(arguments_[1]!.includes('--start-minimized'), false);
      assert.ok(arguments_[1]!.includes('--restore-last-session'));
      assert.ok(arguments_[1]!.includes('https://example.test/'));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(temporary, { recursive: true, force: true });
    }
  });
}

for (const [browserName, exits, restore] of [['brave', true, false], ['brave', false, false],
  ['brave', true, true], ['edge', true, false], ['chrome', true, false]] as [BrowserName, boolean, boolean][]) {
  test(`${browserName} routes its executable, settings, and owned process cleanup: exits=${exits}, restore=${restore}`, async t => {
    const temporary = mkdtempSync('C:/dev/tmp/gpt-browser-cleanup-');
    const profile = createProfile(join(temporary, 'profiles'), browserName);
    const child = new ChildProcess();
    Object.defineProperty(child, 'pid', { value: 32123 });
    const terminationError = new Error('A child process has already exited.');
    let killed = false;
    let disconnected = false;
    let clock = 0;
    const commands: string[] = [];
    const navigations: string[] = [];
    const select = () => {
      let value = '';
      return { selectOption: async (next: string) => { value = next; }, inputValue: async () => value };
    };
    const controls: Record<string, unknown> = {
      '#adControlType': select(), '#cookieControlType': select(),
      '#fingerprintingToggleControlType': { evaluate: async () => true },
    };
    const page = {
      url: () => 'about:blank', setDefaultTimeout() {}, goto: async (target: string) => { navigations.push(target); },
      locator: () => ({ locator: (selector: string) => controls[selector] }),
    };
    const restoredPage = { url: () => 'https://example.test/' };
    const context = {
      pages: () => restore ? [page, restoredPage] : [page],
      newCDPSession: async (target: { url: () => string }) => ({
        send: async (method: string) => {
          commands.push(method);
          return method === 'Browser.getWindowForTarget' ? { windowId: target === page ? 1 : 2 }
            : { bounds: { windowState: 'minimized' } };
        },
        detach: async () => {},
      }),
    };
    const browser = {
      isConnected: () => true,
      contexts: () => [context],
      newBrowserCDPSession: async () => ({ send: async () => {} }),
      close: async () => { disconnected = true; },
    } as unknown as Browser;
    t.mock.method(Date, 'now', () => clock += 11_000);
    t.mock.method(childProcess, 'execFileSync', ((file: string, args: string[]) => {
      if (file === 'reg.exe') {
        assert.equal(args[1], browsers[browserName].appPath);
        return `REG_SZ C:\\Program Files\\Browser\\${browserName}.exe`;
      }
      if (file === 'netstat.exe') return child.exitCode === null ? 'TCP 127.0.0.1:12345 0.0.0.0:0 LISTENING 32123' : '';
      assert.equal(file, 'taskkill.exe');
      assert.deepEqual(args, ['/PID', '32123', '/T', '/F']);
      killed = true;
      if (exits) Object.defineProperty(child, 'exitCode', { value: 0 });
      throw terminationError;
    }) as typeof childProcess.execFileSync);
    t.mock.method(childProcess, 'spawn', ((file: string, args: string[], options: { windowsHide: boolean }) => {
      assert.equal(file, `C:\\Program Files\\Browser\\${browserName}.exe`);
      for (const argument of browsers[browserName].arguments) assert.ok(args.includes(argument));
      assert.ok(args.includes('--start-minimized'));
      assert.equal(args.includes('--hide-crash-restore-bubble'), restore);
      assert.equal(args.includes('--restore-last-session'), restore);
      assert.equal(options.windowsHide, true);
      writeFileSync(join(profile.path, 'DevToolsActivePort'), '12345\n/devtools/browser/fixture\n');
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }) as typeof childProcess.spawn);
    t.mock.method(chromium, 'connectOverCDP', async () => browser);
    syncBuiltinESMExports();
    try {
      const edge = await launchProfile(profile, undefined, restore);
      const minimize = ['Browser.getWindowForTarget', 'Browser.setWindowBounds', 'Browser.getWindowBounds'];
      assert.deepEqual(commands, restore ? [...minimize, ...minimize] : minimize);
      assert.deepEqual(navigations, browserName === 'brave' ? ['brave://settings/shields', 'about:blank'] : []);
      if (exits) await edge.close();
      else await assert.rejects(edge.close(), error => error instanceof Error &&
        error.message === 'Owned browser process did not exit.' && error.cause === terminationError);
      assert.equal(killed, true);
      assert.equal(disconnected, exits);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(temporary, { recursive: true, force: true });
    }
  });
}
