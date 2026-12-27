import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { claimAccess } from '../src/browser/access.ts';
import { assertDedicatedDirectory, createProfile, listProfiles } from '../src/browser/profiles.ts';
import { pruneProfiles } from '../src/browser/prune.ts';
import { acquirePathLock } from '../src/storage/lock.ts';
import { generateSessions, type Prompt } from '../src/prompts/generate.ts';
import { createNamedProfile } from './fixtures/profiles.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));

test('the standalone CLI discovers dedicated Edge profiles and validates each command before side effects', async t => {
  const temporary = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-cli-test-`);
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
      const unattendedPrune = run('profiles', 'prune');
      assert.equal(unattendedPrune.status, 1, unattendedPrune.stderr);
      assert.match(unattendedPrune.stderr, /requires an interactive terminal/);
      assert.equal(existsSync(localAppData), false);
      for (const args of [['send'], ['send', '--dry-run'], ['open', 'plus'], ['usage'], ['profiles', 'browse', '--dry-run']]) {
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

    await t.test('browse requires explicit live scope and reproduces a read-only preview for one profile', () => {
      const browse = (...args: string[]) => run('profiles', 'browse', ...args);
      assert.match(browse().stderr, /--profile NAME or --all/);
      assert.match(browse('--all', '--profile', names[0]!).stderr, /not both/);
      assert.match(browse('--profile', 'unmarked').stderr, /No profile named/);
      const preview = JSON.parse(browse('--dry-run').stdout) as {
        seed: string; profiles: { name: string; pages: { topic: string; url: string }[] }[];
      };
      assert.deepEqual(preview.profiles.map(p => p.name), names);
      const domains = preview.profiles.flatMap(profile => profile.pages.map(p => new URL(p.url).hostname));
      assert.equal(new Set(domains).size, domains.length);
      for (const { name, pages } of preview.profiles) {
        assert.ok(pages.length >= 3 && pages.length <= 5);
        assert.equal(new Set(pages.map(p => p.topic)).size, pages.length);
        const single = browse('--dry-run', '--profile', name.toUpperCase(), '--seed', preview.seed);
        assert.deepEqual(JSON.parse(single.stdout).profiles, [{ name, pages }]);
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
        encoding: 'utf8', timeout: 10_000, env: { ...env, REPOMAP_ROOT: '' },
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

    await t.test('a shared cooldown preserves the last report and stops usage before touching Edge', () => {
      const file = join(localAppData, 'chatgpt-cli', 'usage.html');
      const before = readFileSync(file, 'utf8');
      claimAccess(root);
      const blocked = run('usage', '--no-open');
      assert.equal(blocked.status, 1);
      assert.match(blocked.stderr, /access_cooldown_until_/);
      assert.equal(readFileSync(file, 'utf8'), before);
    });

    await t.test('elevated live commands stop before touching Edge, profiles, logs, or the ledger', () => {
      const elevated = join(temporary, 'elevated.mjs');
      writeFileSync(elevated, [
        'import koffi from ' + JSON.stringify(import.meta.resolve('koffi')) + ';',
        'const load = koffi.load;',
        'koffi.load = name => name === "shell32.dll" ? { func(definition) {',
        '  if (!definition.includes("IsUserAnAdmin")) throw new Error("Unexpected browser process access.");',
        '  return () => 1;',
        '} } : load(name);',
      ].join('\n'));
      const ledger = join(temporary, 'ledger.csv');
      const csv = 'kind,value,state\n';
      writeFileSync(ledger, csv);
      for (const args of [
        ['profiles', 'check', '--profile', names[0]!], ['profiles', 'sync', ledger],
        ['profiles', 'browse', '--all'], ['profiles', 'prune'], ['send'], ['usage'], ['image', 'brief.txt', 'new.png', '--profile', names[0]!],
      ]) {
        const result = spawnSync(process.execPath, ['--import', pathToFileURL(elevated).href, cli, ...args],
          { encoding: 'utf8', timeout: 10_000, env });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /non-elevated Windows terminal/);
        assert.equal(result.stdout, '');
      }
      assert.equal(existsSync(logs), false);
      for (const profile of profiles) assert.deepEqual(readdirSync(profile.path), ['.chatgpt-cli-id']);
      assert.equal(readFileSync(ledger, 'utf8'), csv);
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('dedicated directories reject normal browser data, files, and links', () => {
  const temporary = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-dedicated-dir-`);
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
  const temporary = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-cli-parallel-`);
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
    import { appendFileSync } from 'node:fs';
    export async function assertStandardUser() {}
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
            this.emit('response', {
              url: () => url, request: () => ({ isNavigationRequest: () => true }), frame: () => this,
              status: () => 403, ok: () => false, headers: () => ({ 'retry-after': process.env.RETRY_AFTER }),
            });
            throw new Error('Navigation interrupted');
          },
        }),
        close: async () => { appendFileSync(process.env.TRACE, JSON.stringify({ event: 'close', name: profile.name }) + '\\n'); },
      };
    }
  `;
  const processesFixture = `
    export function isProfileRunning(profile) {
      return JSON.parse(process.env.IN_USE || '[]').includes(profile.name);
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
        if (specifier === './browser/chromium.ts' || specifier === './chromium.ts') return { url: 'fixture:browser', shortCircuit: true };
        if (specifier === './browser/processes.ts' || specifier === './processes.ts') return { url: 'fixture:processes', shortCircuit: true };
        if (specifier === './chat.ts' && context.parentURL === ${JSON.stringify(imageUrl)}) return { url: 'fixture:chat', shortCircuit: true };
        return next(specifier, context);
      },
      load(url, context, next) {
        return Object.hasOwn(sources, url) ? { format: 'module', source: sources[url], shortCircuit: true } : next(url, context);
      },
    });
  `);
  const start = (args: string[], extra: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000,
      env: { ...process.env, LOCALAPPDATA: localAppData, TRACE: trace, ...extra },
    });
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

test('parallel login, open, browse, profiles check, and image commands coordinate per profile without global blocking', async () => {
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
    const browse = await start(['profiles', 'browse', '--all'], { IN_USE: JSON.stringify(logins) }).done;
    assert.equal(browse.status, 0, browse.stderr);
    assert.match(browse.stdout, /0 pages visited, 5 profiles skipped/);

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

test('a rejected Plus inspection preserves Retry-After on navigation failure and prevents pruning', async () => {
  const { temporary, root, trace, start } = parallelCli();
  try {
    createNamedProfile(root, 'a');
    createNamedProfile(root, 'b');
    const retry = new Date(Date.now() + 2 * 60 * 60_000).toUTCString();
    const until = new Date(retry).toISOString();
    const denied = await start(['open', 'plus'], { RETRY_AFTER: retry }).done;
    assert.equal(denied.status, 1);
    assert.ok(denied.stderr.includes(until), denied.stderr);
    const events = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events, [{ event: 'launch', name: 'a' }, { event: 'close', name: 'a' }]);
    const prune = pruneProfiles(root, async () => assert.fail('unexpected confirmation'),
      async () => assert.fail('should not contact a profile'));
    await assert.rejects(prune.next(), error => error instanceof Error && error.message.includes(until));
    assert.equal(listProfiles(root).length, 2);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('image shares server blocks with pending and new commands, but not ordinary open', async () => {
  const { temporary, root, trace, start, waitFor } = parallelCli();
  const a = createNamedProfile(root, 'a'), b = createNamedProfile(root, 'b');
  const brief = join(temporary, 'brief.txt'), ledger = join(temporary, 'ledger.csv');
  const hold = join(temporary, 'hold'), signal = join(temporary, 'ready');
  const image = (name: string) => ['image', brief, join(temporary, name + '.png'), '--profile', name];
  const retryAt = Date.now() + 2 * 60 * 60_000;
  const until = new Date(retryAt).toISOString();
  try {
    writeFileSync(brief, 'fixture');
    writeFileSync(ledger, 'kind,value,state\n');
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
    for (const args of [['send'], ['open', 'plus'], ['login'], ['login', '--profile', b.name],
      ['profiles', 'check', '--profile', a.name], ['profiles', 'sync', ledger], image(a.name)]) {
      const result = await start(args).done;
      assert.equal(result.status, 1, args.join(' '));
      assert.ok(result.stderr.includes(until), result.stderr);
    }
    assert.equal(readFileSync(trace, 'utf8'), visits);
    assert.equal(readFileSync(ledger, 'utf8'), 'kind,value,state\n');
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
