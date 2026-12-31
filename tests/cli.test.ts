import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deferAccess } from '../src/browser/access.ts';
import { tempRoot } from '../src/storage/files.ts';
import { assertDedicatedDirectory, createProfile, listProfiles } from '../src/browser/profiles.ts';
import { acquirePathLock } from '../src/storage/lock.ts';
import { generateSessions, type Prompt } from '../src/prompts/generate.ts';
import { createNamedProfile } from './fixtures/profiles.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));

test('the standalone CLI discovers dedicated Edge profiles and validates each command before side effects', async t => {
  const temporary = mkdtempSync(join(tempRoot(), 'chatgpt-cli-test-'));
  const localAppData = join(temporary, 'localappdata');
  const root = join(localAppData, 'chatgpt-cli', 'edge-profiles');
  const logs = join(localAppData, 'chatgpt-cli', 'logs');
  const env = { ...process.env, LOCALAPPDATA: localAppData, PATH: dirname(process.execPath) };
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', timeout: 10_000, env,
  });
  try {
    await t.test('an empty collection is read-only', () => {
      assert.match(run('profiles').stdout, /No dedicated profiles/);
      assert.equal(existsSync(localAppData), false);
      for (const args of [['send'], ['send', '--dry-run'], ['usage']]) {
        const result = run(...args);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /Run chatgpt-cli login/);
        assert.equal(existsSync(localAppData), false);
      }
    });

    const profiles = [createNamedProfile(root, 'free one'), createNamedProfile(root, 'free-two')];
    createProfile(join(localAppData, 'chatgpt-cli', 'unrelated'));
    mkdirSync(join(root, 'unmarked'));
    createProfile(join(root, 'archive'));
    const names = profiles.map(profile => profile.name);
    await t.test('preview uses owned profiles and supports an exact case-insensitive name', () => {
      assert.equal(run('profiles').stdout.trimEnd(), names.join('\n'));
      assert.deepEqual(JSON.parse(run('profiles', '--json').stdout), profiles.map(({ id, name }) => ({ id, name })));
      const result = run('send', '--dry-run', '--seed', 'test-seed');
      assert.equal(result.status, 0, result.stderr);
      const usedCases = new Set<string>();
      const preview = JSON.parse(result.stdout);
      assert.equal(preview.seed, 'test-seed');
      assert.equal(preview.accounts, 'unverified');
      assert.deepEqual(preview.profiles, profiles.map(({ name, id }) => ({
        name, sessions: generateSessions(id, 'test-seed', new Map(), usedCases),
      })));
      const single = run('send', '--dry-run', '--profile', 'FREE ONE');
      assert.equal(single.status, 0, single.stderr);
      assert.deepEqual(JSON.parse(single.stdout).profiles.map((profile: { name: string }) => profile.name), [names[0]]);
      for (const name of [profiles[0]!.path, 'free', 'unmarked', 'archive', '../chatgpt-cli']) {
        assert.match(run('send', '--dry-run', '--profile', name).stderr, /No profile named/);
      }
      assert.equal(existsSync(logs), false);
      for (const profile of profiles) assert.deepEqual(readdirSync(profile.path), ['.chatgpt-cli-id']);
    });

    await t.test('preview uses attempted history without modifying logs', () => {
      const initial = generateSessions(profiles[0]!.id, 'history');
      const attempted = initial[0]![0]!.id;
      const time = new Date().toISOString();
      const contents = [
        JSON.stringify({ event: 'sending', time, promptId: attempted, profile: profiles[0]!.name, profileId: profiles[0]!.id }),
        JSON.stringify({ event: 'profile-failed', time }),
      ].join('\n') + '\n';
      mkdirSync(logs);
      const log = join(logs, 'old.jsonl');
      writeFileSync(log, contents);
      const result = run('send', '--dry-run', '--seed', 'history');
      assert.equal(result.status, 0, result.stderr);
      const previewProfiles: { sessions: Prompt[][] }[] = JSON.parse(result.stdout).profiles;
      const sessions = previewProfiles[0]!.sessions;
      assert.notEqual(sessions[0]![0]!.id, attempted);
      assert.deepEqual(sessions.slice(1), initial.slice(1));
      const idsInBatch = previewProfiles.flatMap(profile => profile.sessions.flat().map(prompt => prompt.id));
      assert.equal(new Set(idsInBatch).size, idsInBatch.length);
      assert.deepEqual(readdirSync(logs), ['old.jsonl']);
      assert.equal(readFileSync(log, 'utf8'), contents);
      rmSync(logs, { recursive: true });
    });

    await t.test('usage keeps busy profiles visible and reuses an in-progress report without launching Edge', async () => {
      const file = join(localAppData, 'chatgpt-cli', 'usage.html');
      const collect = () => spawnSync(process.execPath, [cli, 'usage', '--no-open'], {
        encoding: 'utf8', timeout: 10_000, env,
      });
      const releases = await Promise.all(profiles.map(p => acquirePathLock(p.path)));
      try {
        const first = collect();
        assert.equal(first.status, 1, first.stderr);
        assert.match(first.stdout, /2 unavailable profiles/);
        const before = readFileSync(file, 'utf8');
        assert.equal(before.match(/"state":"busy"/g)?.length, 2);
        const unlock = await acquirePathLock(file);
        try {
          const second = collect();
          assert.equal(second.status, 0, second.stderr);
          assert.match(second.stdout, /already running/);
          assert.equal(readFileSync(file, 'utf8'), before);
        } finally { await unlock(); }
      } finally { await Promise.all(releases.map(release => release())); }
    });

    await t.test('a shared cooldown preserves the last report and stops usage before touching Edge', async () => {
      const file = join(localAppData, 'chatgpt-cli', 'usage.html');
      const before = readFileSync(file, 'utf8');
      await deferAccess(root);
      const blocked = run('usage', '--no-open');
      assert.equal(blocked.status, 1);
      assert.match(blocked.stderr, /access_cooldown_until_/);
      assert.equal(readFileSync(file, 'utf8'), before);
    });

    await t.test('elevated live commands stop before touching Edge, profiles, or logs', () => {
      const elevated = join(temporary, 'elevated.mjs');
      writeFileSync(elevated, [
        'import koffi from ' + JSON.stringify(import.meta.resolve('koffi')) + ';',
        'const load = koffi.load;',
        'koffi.load = name => name === "shell32.dll" ? { func(definition) {',
        '  if (!definition.includes("IsUserAnAdmin")) throw new Error("Unexpected browser process access.");',
        '  return () => 1;',
        '} } : load(name);',
      ].join('\n'));
      for (const args of [
        ['profiles', 'check', '--profile', names[0]!],
        ['send'], ['usage'], ['image', 'brief.txt', 'new.png', '--profile', names[0]!],
      ]) {
        const result = spawnSync(process.execPath, ['--import', pathToFileURL(elevated).href, cli, ...args],
          { encoding: 'utf8', timeout: 10_000, env });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /non-elevated Windows terminal/);
        assert.equal(result.stdout, '');
      }
      assert.equal(existsSync(logs), false);
      for (const profile of profiles) assert.deepEqual(readdirSync(profile.path), ['.chatgpt-cli-id']);
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('dedicated directories reject normal browser data, files, and links', () => {
  const temporary = mkdtempSync(join(tempRoot(), 'chatgpt-dedicated-dir-'));
  try {
    const local = process.env.LOCALAPPDATA!;
    const normalEdge = join(local, 'Microsoft', 'Edge', 'User Data');
    for (const path of [local, normalEdge, join(normalEdge, 'Default'), join(local, 'chatgpt-cli', 'logs'), 'relative']) {
      assert.throws(() => assertDedicatedDirectory(path, false));
    }
    const file = join(temporary, 'file');
    writeFileSync(file, 'untouched');
    assert.throws(() => assertDedicatedDirectory(file, false), /regular, unlinked directories/);
    const directory = join(temporary, 'directory');
    mkdirSync(directory);
    const link = join(temporary, 'linked');
    symlinkSync(directory, link, 'junction');
    for (const path of [link, join(link, 'missing')]) {
      assert.throws(() => assertDedicatedDirectory(path, false), /unlinked/);
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

function parallelCli() {
  const temporary = mkdtempSync(join(tempRoot(), 'chatgpt-cli-parallel-'));
  const localAppData = join(temporary, 'localappdata');
  const root = join(localAppData, 'chatgpt-cli', 'edge-profiles');
  const trace = join(temporary, 'trace.jsonl');
  const preload = join(temporary, 'preload.mjs');
  const imageUrl = new URL('../src/image.ts', import.meta.url).href;
  const waitFor = async (path: string) => {
    const deadline = Date.now() + 10_000;
    while (!existsSync(path)) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const browserFixture = `
    import { EventEmitter } from 'node:events';
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    globalThis.closed = new Set();
    export async function assertStandardUser() {}
    export async function openUsageReport() { throw new Error('Unexpected report window'); }
    export async function openProfile(profile, url) {
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'open', name: profile.name, url }) + '\\n');
    }
    export async function launchProfile(profile) {
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'launch', name: profile.name }) + '\\n');
      return {
        page: Object.assign(new EventEmitter(), {
          name: profile.name,
          setDefaultTimeout() {},
          mainFrame() { return this; },
          async goto(url) {
            const recheck = url === 'https://chatgpt.com/' && profile.name.includes('@');
            const mode = recheck ? process.env.RECHECK || 'multiple' : '';
            if (url.endsWith('/settings/usage') || recheck) {
              const hidden = { or() { return this }, filter() { return this }, first() { return this },
                last() { return this }, waitFor() {}, isVisible: () => false, evaluateAll: () => [] };
              Object.assign(this, { url: () => url, isClosed: () => false, title: () => '', frames: () => [],
                getByText: () => hidden, locator: () => hidden, getByRole: () => hidden });
              const respond = (path, body, status = 200) => {
                const request = { url: () => new URL(path || url, url).href, isNavigationRequest: () => !path,
                  frame: () => this, headers: () => ({}), method: () => 'GET' };
                this.emit('request', request);
                this.emit('response', { ...request, request: () => request, status: () => status, ok: () => status === 200,
                  json: async () => body });
              };
              respond('', {});
              const deactivated = profile.name === 'deactivated';
              if (deactivated) {
                this.url = () => 'https://chatgpt.com/workspace/deactivated';
                this.getByRole = role => role === 'dialog' ? { getByRole: () => ({
                  first() { return this }, isVisible: () => true,
                }) } : hidden;
              }
              if (recheck) {
                const labels = ['owner@example.test', 'Personal account', 'Active team'];
                if (mode === 'multiple') labels.push('second@example.test');
                const items = { ...hidden, evaluateAll: () => labels.map(label => ({ label })) };
                this.locator = selector => selector === '[role="menu"]:visible'
                  ? { count: () => 2, nth: () => ({ locator: () => items }) } : hidden;
              }
              respond('/backend-api/me', { id: mode === 'changed-id' ? 'different' : profile.id,
                email: mode === 'changed-email' ? 'different@example.test' : 'owner@example.test' }, deactivated ? 402 : 200);
              // No selected workspace or usage response is available after cancellation.
              const path = '/backend-api/accounts/check/v4';
              const account = { structure: 'workspace', is_deactivated: true, account_id: 'org' };
              respond(path, { accounts: {
                org: { account, entitlement: { has_active_subscription: false },
                  last_active_subscription: { will_renew: mode === 'active', cancellation_outcome: 'deactivate' } },
                active: { account: { structure: 'workspace', is_deactivated: false, account_id: 'active' } },
              } });
              await Promise.resolve();
              if (profile.name === 'superseded') respond(path, { accounts: { org: { account } } });
              if (profile.name === 'switched') respond('/backend-api/me', { id: 'other', email: 'other@example.test' });
              return;
            }
            this.emit('response', {
              url: () => url, request: () => ({ isNavigationRequest: () => true }), frame: () => this,
              status: () => 403, ok: () => false, headers: () => ({ 'retry-after': process.env.RETRY_AFTER }),
            });
            throw new Error('Navigation interrupted');
          },
        }),
        close: async () => {
          appendFileSync(process.env.TRACE, JSON.stringify({ event: 'close', name: profile.name }) + '\\n');
          if (profile.name === 'close-failed' || (process.env.RECHECK === 'failed-close' && globalThis.closed.has(profile.name))) {
            throw new Error('close failed');
          }
          if (profile.name === 'replaced') writeFileSync(join(profile.path, '.chatgpt-cli-id'), '0'.repeat(32));
          globalThis.closed.add(profile.name);
        },
      };
    }
  `;
  const processesFixture = `
    export function browserHeadroom() { return 8 * 1024 ** 3; }
    export function isProfileRunning(profile) {
      return JSON.parse(process.env.IN_USE || '[]').includes(profile.name) ||
        (profile.name === 'reopened' && globalThis.closed.has(profile.name));
    }
  `;
  const chatFixture = `
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { AccessBlockedError, AccountUsageLimitError } from ${JSON.stringify(new URL('../src/browser/account.ts', import.meta.url).href)};
    export class ProfileNotReadyError extends Error {}
    export async function runChat(page, request, options) {
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'image-start', name: page.name, out: process.env.IMAGE_OUT }) + '\\n');
      if (process.env.SIGNAL_FILE) writeFileSync(process.env.SIGNAL_FILE, page.name);
      if (process.env.HOLD_FILE) {
        while (existsSync(process.env.HOLD_FILE)) await new Promise(resolve => setTimeout(resolve, 25));
      }
      options.beforeRequest();
      if (process.env.IMAGE_LIMIT) throw new AccountUsageLimitError();
      options.onEvent('sending');
      if (process.env.RETRY_AT) throw new AccessBlockedError({ status: 429, path: '/', retryAt: Number(process.env.RETRY_AT) });
      writeFileSync(process.env.IMAGE_OUT, 'png-bytes');
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'image-end', name: page.name, out: process.env.IMAGE_OUT }) + '\\n');
    }
  `;
  writeFileSync(preload, `
    import { registerHooks } from 'node:module';
    const sources = ${JSON.stringify({
      'fixture:browser': browserFixture,
      'fixture:processes': processesFixture,
      'fixture:chat': chatFixture,
    })};
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === '../usage/collect.ts' && context.parentURL.endsWith('/browser/authorize.ts')) {
          return { url: 'fixture:authorize-check', shortCircuit: true };
        }
        if (specifier.endsWith('/chromium.ts')) return { url: 'fixture:browser', shortCircuit: true };
        if (specifier.endsWith('/processes.ts')) return { url: 'fixture:processes', shortCircuit: true };
        if (specifier === './chat.ts' && context.parentURL === ${JSON.stringify(imageUrl)}) return { url: 'fixture:chat', shortCircuit: true };
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url === 'fixture:authorize-check') return { format: 'module', shortCircuit: true,
          source: 'export async function verifySingleLogin() { return !process.env.MISMATCH; }' };
        return Object.hasOwn(sources, url) ? { format: 'module', source: sources[url], shortCircuit: true } : next(url, context);
      },
    });
  `);
  const start = (args: string[], extra: Record<string, string> = {}, input = '') => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 15_000,
      env: { ...process.env, LOCALAPPDATA: localAppData, TRACE: trace, ...extra },
    });
    if (input && !extra.CANCEL) {
      child.stdin.write(input + '\n');
      child.stdout.once('data', chunk => child.stdin.end(String(chunk).trim() === 'verified' ? 'open\n' : ''));
    } else child.stdin.end(input);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const done = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', status => resolve({ status, stdout, stderr }));
    });
    return { child, done };
  };
  return { temporary, root, trace, start, waitFor };
}

test('OAuth handoff requires a matching closed profile and a loopback-bound OpenAI login', async () => {
  const { temporary, root, start, trace } = parallelCli();
  try {
    const { name, id } = createNamedProfile(root, 'owner@example.test');
    const url = 'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client' +
      '&response_type=code&redirect_uri=http://127.0.0.1:1455/auth/callback&state=private-state&code_challenge=example&code_challenge_method=S256';
    const run = (data: object, busy = false) => start(['profiles', 'authorize'],
      { IN_USE: JSON.stringify(busy ? [name] : []) }, JSON.stringify({ id, name, url, ...data })).done;
    for (const bad of [{ id: '0'.repeat(32) }, { name: 'other@example.test' },
      { url: url.replace('auth.openai.com', 'evil.test') }, { url: url.replace('127.0.0.1', 'evil.test') },
      { url: url + '&redirect_uri=http://evil.test' }]) {
      const result = await run(bad);
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stderr + result.stdout, /private-state/);
    }
    assert.equal((await run({}, true)).status, 1);
    const mismatch = await start(['profiles', 'authorize'], { MISMATCH: '1' }, JSON.stringify({ id, name, url })).done;
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /single matching/);
    const cancel = await start(['profiles', 'authorize'], { CANCEL: '1' }, JSON.stringify({ id, name, url })).done;
    assert.equal(cancel.status, 1);
    assert.match(cancel.stderr, /canceled/);
    assert.equal(existsSync(trace), false);
    const result = await run({});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(trace, 'utf8')).name, name);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('usage deletes a confirmed cancellation only after a safe close and drops stale memberships', async () => {
  const { temporary, root, start } = parallelCli();
  try {
    const profile = createNamedProfile(root, 'Owner@example.test');
    const deactivated = createNamedProfile(root, 'deactivated');
    const file = join(dirname(root), 'usage.html');
    const row = { user: { id: 'old' }, space: { id: 'org' }, profiles: [profile.name], data: {} };
    const saved = { rows: [row], profiles: [], notices: [] };
    writeFileSync(file, '<script id="report" type="application/json">' + JSON.stringify(saved) + '</script>');
    const run = () => start(['usage', '--no-open']).done;
    const result = await run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /deleted .*canceled workspace/);
    assert.match(result.stdout, /0 unavailable profiles, .*0 unconfirmed candidates/);
    assert.equal(existsSync(profile.path), false);
    assert.equal(existsSync(deactivated.path), false);
    const report = readFileSync(file, 'utf8');
    assert.match(report, /"state":"deleted"/);
    assert.match(report, /"rows":\[\]/);

    const keep = ['other@example.test', 'close-failed', 'reopened', 'replaced', 'superseded', 'switched']
      .map(name => createNamedProfile(root, name));
    const failed = await run();
    assert.equal(failed.status, 1, failed.stderr);
    for (const p of keep) assert.ok(existsSync(p.path), p.name);
    const retained = readFileSync(file, 'utf8');
    assert.match(failed.stderr, /other@example.test: kept, account-mismatch/);
    assert.match(retained, /単一ログインの再確認または削除ができませんでした/);
    assert.match(retained, /読込中にアカウントが変化しました/);
    assert.match(retained, /"state":"busy"/);
    assert.match(retained, /専用 Edge の終了を確認できません/);
    assert.match(retained, /プロファイルを削除できませんでした/);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('usage requires the same sole user and a second cancellation on restart despite other active memberships', async () => {
  const { temporary, root, start, trace } = parallelCli();
  try {
    const profile = createNamedProfile(root, 'old@example.test');
    const file = join(dirname(root), 'usage.html');
    const row = { user: { id: 'previous' }, space: { id: 'org' }, profiles: [profile.name], data: {} };
    writeFileSync(file, '<script id="report" type="application/json">' +
      JSON.stringify({ rows: [row], profiles: [], notices: [] }) + '</script>');
    const run = (RECHECK: string) => start(['usage', '--no-open'], { RECHECK }).done;
    for (const mode of ['multiple', 'changed-id', 'changed-email', 'active', 'failed-close']) {
      const result = await run(mode);
      assert.equal(result.status, 1, mode);
      assert.equal(existsSync(profile.path), true, mode);
      assert.match(readFileSync(file, 'utf8'), /"id":"previous"/);
    }
    writeFileSync(trace, '');
    const confirmed = await run('same');
    assert.equal(confirmed.status, 0, confirmed.stderr);
    assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line).event),
      ['launch', 'close', 'launch', 'close']);
    assert.equal(existsSync(profile.path), false);
    assert.match(confirmed.stdout, /0 unavailable profiles, .*0 unconfirmed candidates/);
    const report = readFileSync(file, 'utf8');
    assert.match(report, /"state":"deleted"/);
    assert.match(report, /"rows":\[\]/);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('parallel login, open, profiles check, and image commands coordinate per profile without global blocking', async () => {
  const { temporary, root, trace, start, waitFor } = parallelCli();
  let releaseLocked: (() => Promise<void>) | undefined;
  try {
    const [login1, login2] = await Promise.all([start(['login']).done, start(['login']).done]);
    assert.equal(login1.status, 0, login1.stderr);
    assert.equal(login2.status, 0, login2.stderr);
    const logins = listProfiles(root).map(profile => profile.name);
    assert.deepEqual(logins, ['未ログイン-001', '未ログイン-002']);

    const plusA = createNamedProfile(root, 'plus-a');
    const plusB = createNamedProfile(root, 'plus-b');
    const busy = createNamedProfile(root, 'busy');
    writeFileSync(join(plusA.path, 'Local State'), '{}');
    writeFileSync(join(plusB.path, 'Local State'), '{}');
    const brief = join(temporary, 'brief.txt');
    writeFileSync(brief, 'Draw a lantern');

    releaseLocked = await acquirePathLock(busy.path);
    const holdA = join(temporary, 'hold-a');
    const sigA = join(temporary, 'sig-a');
    const holdB = join(temporary, 'hold-b');
    const sigB = join(temporary, 'sig-b');
    writeFileSync(holdA, '1');
    writeFileSync(holdB, '1');
    const outA = join(temporary, 'a.png');
    const outB = join(temporary, 'b.png');
    const outA2 = join(temporary, 'a2.png');

    const imgA = start(['image', brief, outA, '--profile', plusA.name], { HOLD_FILE: holdA, SIGNAL_FILE: sigA, IMAGE_OUT: outA });
    const imgB = start(['image', brief, outB, '--profile', plusB.name], { HOLD_FILE: holdB, SIGNAL_FILE: sigB, IMAGE_OUT: outB });
    await Promise.all([waitFor(sigA), waitFor(sigB)]);

    const imgAQueued = start(['image', brief, outA2, '--profile', plusA.name], { IMAGE_OUT: outA2 });
    const imgADupOut = start(['image', brief, outA, '--profile', plusA.name], { IMAGE_OUT: outA });
    const openAll = await start(['open']).done;
    assert.equal(openAll.status, 0, openAll.stderr);
    assert.doesNotMatch(openAll.stdout, /busy|plus-a|plus-b/);
    assert.match(openAll.stdout, /未ログイン-001/);

    rmSync(holdB);
    const resB = await imgB.done;
    const crossProfile = await start(['image', brief, outA, '--profile', plusB.name], { IMAGE_OUT: outA }).done;

    const checkRunning = start(['profiles', 'check', '--profile', plusA.name], { IN_USE: JSON.stringify([plusA.name]) });
    const openQueued = start(['open', '--profile', busy.name.toUpperCase()]);

    rmSync(holdA);
    await releaseLocked();
    releaseLocked = undefined;

    const [resA, resA2, resDup, resOpenQueued, resCheckRunning] = await Promise.all([
      imgA.done, imgAQueued.done, imgADupOut.done, openQueued.done, checkRunning.done,
    ]);
    assert.equal(crossProfile.status, 1, crossProfile.stdout + crossProfile.stderr);
    assert.match(crossProfile.stderr, /Not sent: .*output path/);
    assert.equal(resA.status, 0, resA.stderr);
    assert.equal(resB.status, 0, resB.stderr);
    assert.equal(resA2.status, 0, resA2.stderr);
    assert.equal(resDup.status, 1);
    assert.match(resDup.stderr, /Not sent: Choose a new writable \.png output path/);
    assert.equal(resOpenQueued.status, 0, resOpenQueued.stderr);
    assert.equal(resCheckRunning.status, 0, resCheckRunning.stderr);
    assert.match(resCheckRunning.stdout, /profile_in_use/);

    const events = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const usage = events.filter(event => event.event === 'open' && event.url === 'https://chatgpt.com/#settings/Usage');
    assert.deepEqual(usage.map(event => event.name), [...logins, busy.name]);
    const endA = events.findIndex(event => event.event === 'image-end' && event.out === outA);
    const startA2 = events.findIndex(event => event.event === 'image-start' && event.out === outA2);
    assert.ok(endA !== -1 && startA2 > endA, 'same-profile image commands must run serially');
    assert.equal(events.filter(event => event.event === 'launch' && event.name === plusA.name).length, 2,
      'duplicate output path fails before launching the browser');
    assert.equal(events.filter(event => event.event === 'launch' && event.name === plusB.name).length, 1,
      'an output path reserved by another profile fails before launching the browser');
  } finally {
    await releaseLocked?.();
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('image shares server blocks with pending and new commands, but not ordinary open', async () => {
  const { temporary, root, trace, start, waitFor } = parallelCli();
  const a = createNamedProfile(root, 'a'), b = createNamedProfile(root, 'b');
  const brief = join(temporary, 'brief.txt');
  const hold = join(temporary, 'hold'), signal = join(temporary, 'ready');
  const image = (name: string) => ['image', brief, join(temporary, name + '.png'), '--profile', name];
  const retryAt = Date.now() + 2 * 60 * 60_000;
  const until = new Date(retryAt).toISOString();
  try {
    writeFileSync(brief, 'fixture');
    for (const profile of [a, b]) writeFileSync(join(profile.path, 'Local State'), '{}');
    const quota = await start(image(b.name), { IMAGE_LIMIT: '1' }).done;
    assert.match(quota.stderr, /account usage limit/i);
    assert.equal(existsSync(join(root, '.chatgpt-cli-access.json')), false);

    writeFileSync(hold, '1');
    const pending = start(image(a.name), { HOLD_FILE: hold, SIGNAL_FILE: signal });
    await waitFor(signal);
    const denied = await start(image(b.name), { RETRY_AT: String(retryAt) }).done;
    rmSync(hold);
    const stopped = await pending.done;
    assert.match(denied.stderr, /Submission unconfirmed: .*Check chat history/i);
    assert.match(stopped.stderr, /Not sent:/);
    for (const result of [denied, stopped]) {
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(until), result.stderr);
    }

    const visits = readFileSync(trace, 'utf8');
    for (const args of [['send'], ['login'], ['login', '--profile', b.name],
      ['profiles', 'check', '--profile', a.name], image(a.name)]) {
      const result = await start(args).done;
      assert.equal(result.status, 1, args.join(' '));
      assert.ok(result.stderr.includes(until), result.stderr);
    }
    assert.equal(readFileSync(trace, 'utf8'), visits);
    assert.equal(listProfiles(root).length, 2);
    for (const args of [['open'], ['open', '--profile', a.name]]) {
      const result = await start(args).done;
      assert.equal(result.status, 0, result.stderr);
    }
    const opened = readFileSync(trace, 'utf8').slice(visits.length).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(opened.map(event => event.name), [a.name, b.name, a.name]);
    assert.ok(opened.every(event => event.event === 'open' && event.url === 'https://chatgpt.com/#settings/Usage'));
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
