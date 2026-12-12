import assert from 'node:assert/strict';
import childProcess, { ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { chromium, type Browser } from 'playwright';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { launchProfile, parseEndpoint } from '../src/browser/chromium.ts';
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

for (const browserName of ['edge', 'brave'] as const) {
  test(`reopening a dedicated ${browserName} profile starts with one fresh tab`, async () => {
    const directory = mkdtempSync('C:/dev/tmp/chatgpt-startup-');
    try {
      const profile = createProfile(directory, browserName);
      const first = await launchProfile(profile);
      try {
        await first.page.goto('data:text/html,<title>previous tab</title>');
      } finally { await first.close(); }

      const next = await launchProfile(profile);
      try {
        assert.deepEqual(next.page.context().pages().map(page => page.url()), ['about:blank']);
      } finally { await next.close(); }
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });
}

for (const [browserName, exits] of [['brave', true], ['brave', false], ['edge', true], ['chrome', true]] as [BrowserName, boolean][]) {
  test(`${browserName} routes its executable, settings, and owned process cleanup: exits=${exits}`, async t => {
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
      locator: () => ({ locator: (selector: string) => controls[selector], getAttribute: async () => '' }),
    };
    const context = {
      pages: () => [page],
      newCDPSession: async () => ({
        send: async (method: string) => {
          commands.push(method);
          return method === 'Browser.getWindowForTarget' ? { windowId: 1 } : { bounds: { windowState: 'minimized' } };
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
      assert.equal(options.windowsHide, true);
      writeFileSync(join(profile.path, 'DevToolsActivePort'), '12345\n/devtools/browser/fixture\n');
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }) as typeof childProcess.spawn);
    t.mock.method(chromium, 'connectOverCDP', async () => browser);
    syncBuiltinESMExports();
    try {
      const launched = await launchProfile(profile);
      assert.equal(launched.page, page);
      assert.deepEqual(commands, ['Browser.getWindowForTarget', 'Browser.setWindowBounds', 'Browser.getWindowBounds']);
      assert.deepEqual(navigations, browserName === 'brave'
        ? ['brave://settings/onStartup', 'brave://settings/shields', 'about:blank'] : []);
      if (exits) await launched.close();
      else await assert.rejects(launched.close(), error => error instanceof Error &&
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
