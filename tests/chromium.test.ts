import assert from 'node:assert/strict';
import childProcess, { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { chromium, type Browser, type Page } from 'playwright';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { visitPages } from '../src/browser/browse.ts';
import { launchProfile, parseEndpoint } from '../src/browser/chromium.ts';
import { showOfferNotice } from '../src/browser/offer.ts';
import { createProfile } from '../src/browser/profiles.ts';
import { isProfileRunning } from '../src/browser/processes.ts';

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
  const temporary = mkdtempSync(`${process.env.DEV_ROOT}/tmp/gpt-edge-boundary-`);
  try {
    const profile = createProfile(join(temporary, 'profiles'));
    const identity = join(profile.path, '.chatgpt-cli-id');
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

test('Edge restricts only the browse phase, then allows submissions in the same tab and reopens cleanly', async t => {
  const requested: string[] = [];
  const server = createServer((request, response) => {
    requested.push(request.url!);
    if (request.url === '/chat') return response.writeHead(200, { 'content-type': 'text/html' }).end(
      '<script>document.title = "Ready"</script>');
    if (request.url === '/submit' && request.method === 'POST') return response.writeHead(204).end();
    if (request.url === '/redirect') return response.writeHead(302, { location: '/unplanned' }).end();
    if (request.url === '/missing') return response.writeHead(404).end();
    if (request.url === '/file') return response.writeHead(200, { 'content-type': 'application/pdf' }).end();
    response.writeHead(200, { 'content-type': 'text/html' }).end(
      '<title>Article</title><script>location.href="/script"</script><iframe src="/frame"></iframe><img src="/image">');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const paths = ['/first', '/redirect', '/missing', '/file', '/last'];
  const origin = `http://127.0.0.1:${address.port}`;
  const urls = paths.map(path => origin + path);
  const directory = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-startup-`);
  try {
    const profile = createProfile(directory);
    const first = await launchProfile(profile);
    try {
      assert.equal(isProfileRunning(profile), true);
      assert.deepEqual(await visitPages(first.page, urls), [urls[0], urls.at(-1)]);
      assert.equal(await first.page.title(), 'Article');
      assert.deepEqual(requested, paths);
      await first.page.goto(origin + '/chat');
      assert.equal(await first.page.title(), 'Ready');
      assert.equal(await first.page.evaluate(async () => (await fetch('/submit', { method: 'POST' })).status), 204);
      await assert.rejects(visitPages(first.page, urls, async () => { throw new Error('cooldown'); }), /cooldown/);
      await first.page.goto(origin + '/chat');
      assert.equal(await first.page.title(), 'Ready');
    } finally { await first.close(); }

    const next = await launchProfile(profile);
    try {
      assert.deepEqual(next.page.context().pages().map(page => page.url()), ['about:blank']);
    } finally { await next.close(); }
  } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

test('verification prompts once per interactive challenge and ends the notice on recovery or close', async t => {
  const directory = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-verification-`);
  const notices: string[] = [];
  try {
    const browser = await launchProfile(createProfile(directory));
    try {
      const verifyBy = new Date(2026, 11, 19, 8, 5, 42);
      t.mock.method(childProcess, 'execFile', (_file: string, args: string[]) => {
        assert.match(args.at(-1)!, /08:05:42/);
        notices.push('show');
        return { stdin: { end: () => notices.push('dismiss') } };
      });
      syncBuiltinESMExports();
      const waiting = { phase: 'waiting' as const, responses: [], elapsedMs: 0 };
      await browser.onChallenge({ ...waiting, indicators: ['response', 'title'] });
      assert.deepEqual(notices, []);
      await browser.onChallenge({ ...waiting, verifyBy, indicators: ['response', 'title', 'iframe'] });
      await browser.onChallenge({ ...waiting, verifyBy, indicators: ['iframe'] });
      assert.deepEqual(notices, ['show']);
      await browser.onChallenge({ ...waiting, phase: 'cleared', indicators: [] });
      assert.deepEqual(notices, ['show', 'dismiss']);
      await browser.onChallenge({ ...waiting, verifyBy, indicators: ['iframe'] });
    } finally { await browser.close(); }
    assert.deepEqual(notices, ['show', 'dismiss', 'show', 'dismiss']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('an offer only restores Edge on review and minimizes it before resuming', async t => {
  const profile = 'sample@example.test';
  const text = 'Free offer: "1 month" & $value';
  const page = Object.assign(new EventEmitter(), { isClosed: () => false }) as unknown as Page;
  const states: string[] = [];
  const notice = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  t.mock.method(childProcess, 'execFile', (_file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    assert.equal(options.env.CHATGPT_CLI_PROFILE, profile);
    assert.equal(options.env.CHATGPT_CLI_OFFER, text);
    assert.ok(!args.join(' ').includes(text));
    return notice;
  });
  syncBuiltinESMExports();
  try {
    const pending = showOfferNotice(page, profile, text, async state => { states.push(state); });
    assert.deepEqual(states, []);
    notice.stdout.write('review\r\nreview\r\n');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(states, ['normal']);
    notice.stdout.end();
    notice.emit('close', 0);
    await pending;
    assert.deepEqual(states, ['normal', 'minimized']);
    assert.ok(notice.stdin.writableEnded);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const exits of [true, false]) {
  test(`owned Edge process cleanup tolerates taskkill errors only after exit: exits=${exits}`, async t => {
    const temporary = mkdtempSync(`${process.env.DEV_ROOT}/tmp/gpt-browser-cleanup-`);
    const profile = createProfile(join(temporary, 'profiles'));
    const child = new ChildProcess();
    Object.defineProperty(child, 'pid', { value: 32123 });
    const terminationError = new Error('A child process has already exited.');
    let killed = false;
    let disconnected = false;
    let clock = 0;
    const page = { url: () => 'about:blank' };
    const context = { pages: () => [page], waitForEvent: async () => page };
    const browser = {
      isConnected: () => true,
      contexts: () => [context],
      newBrowserCDPSession: async () => ({
        send: async (method: string) => method === 'Target.createTarget'
          ? { targetId: 'tab' } : { bounds: { windowState: 'minimized' } },
        detach: async () => {},
      }),
      close: async () => { disconnected = true; },
    } as unknown as Browser;
    t.mock.method(Date, 'now', () => clock += 11_000);
    t.mock.method(childProcess, 'execFileSync', ((file: string, args: string[]) => {
      if (file === 'reg.exe') return 'REG_SZ C:\\Program Files\\Browser\\msedge.exe';
      if (file === 'netstat.exe') return child.exitCode === null ? 'TCP 127.0.0.1:12345 0.0.0.0:0 LISTENING 32123' : '';
      assert.equal(file, 'taskkill.exe');
      assert.deepEqual(args, ['/PID', '32123', '/T', '/F']);
      killed = true;
      if (exits) Object.defineProperty(child, 'exitCode', { value: 0 });
      throw terminationError;
    }) as typeof childProcess.execFileSync);
    t.mock.method(childProcess, 'spawn', ((file: string, args: string[], options: { windowsHide: boolean }) => {
      assert.equal(file, 'C:\\Program Files\\Browser\\msedge.exe');
      assert.ok(args.includes(`--user-data-dir=${profile.path}`));
      assert.ok(args.includes('--no-startup-window'));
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
