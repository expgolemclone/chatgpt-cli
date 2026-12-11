import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertDedicatedDirectory, createProfile, listProfiles } from '../src/browser/profiles.ts';
import { acquirePathLock } from '../src/storage/lock.ts';
import { generateBatches, type Prompt } from '../src/prompts/generate.ts';
import { createNamedProfile } from './fixtures/profiles.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));

test('the standalone CLI discovers the default collection and validates each command before side effects', async t => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-cli-test-');
  const localAppData = join(temporary, 'localappdata');
  const root = join(localAppData, 'chatgpt-cli', 'brave-profiles');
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
      for (const args of [['send'], ['send', '--dry-run'], ['open', 'plus']]) {
        const result = run(...args);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /Run chatgpt-cli login/);
        assert.equal(existsSync(localAppData), false);
      }
    });

    const profiles = [createNamedProfile(root, 'free one'), createNamedProfile(root, 'free-two')];
    mkdirSync(join(root, 'unmarked'));
    createProfile(join(root, 'archive'));
    const names = profiles.map(profile => profile.name);
    const ids = profiles.map(profile => profile.id);
    await t.test('preview uses owned profiles and supports an exact case-insensitive name', () => {
      assert.equal(run('profiles').stdout.trimEnd(), names.join('\n'));
      const result = run('send', '--dry-run', '--seed', 'test-seed');
      assert.equal(result.status, 0, result.stderr);
      const prompts = generateBatches(ids, 'test-seed', 25);
      assert.deepEqual(JSON.parse(result.stdout), {
        seed: 'test-seed',
        profiles: names.map((name, index) => ({
          browser: 'brave', name,
          sessions: Array.from({ length: 5 }, (_, session) => prompts[index]!.slice(session * 5, (session + 1) * 5)),
        })),
        accounts: 'unverified', prompts: 'examples; actual prompts depend on verified accounts',
      });
      const single = run('send', '--dry-run', '--profile', 'FREE ONE');
      assert.equal(single.status, 0, single.stderr);
      assert.deepEqual(JSON.parse(single.stdout).profiles.map((profile: { name: string }) => profile.name), [names[0]]);
      for (const name of [profiles[0]!.path, 'free', 'unmarked', 'archive', '../gpt-usage']) {
        assert.match(run('send', '--dry-run', '--profile', name).stderr, /No profile named/);
      }
      assert.equal(existsSync(logs), false);
      for (const profile of profiles) assert.deepEqual(readdirSync(profile.path), ['.gpt-usage-id']);
    });

    await t.test('preview uses attempted history without modifying logs', () => {
      const attempted = generateBatches(ids, 'history', 25)[0]![0]!.id;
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
      const batches: Prompt[][][] = JSON.parse(result.stdout).profiles.map((profile: { sessions: Prompt[][] }) => profile.sessions);
      assert.deepEqual(batches.map(sessions => sessions.flat()),
        generateBatches(ids, 'history', 25, new Map([[ids[0]!, new Map([[attempted, Date.parse(time)]])]])));
      assert.equal(new Set(batches.flat(2).map(prompt => prompt.id)).size, 50);
      assert.deepEqual(readdirSync(logs), ['old.jsonl']);
      assert.equal(readFileSync(log, 'utf8'), contents);
      rmSync(logs, { recursive: true });
    });

    await t.test('browser selection isolates collections and preview includes all browsers', () => {
      const edge = createNamedProfile(join(localAppData, 'chatgpt-cli', 'edge-profiles'), 'edge-user', 'edge');
      const chrome = createNamedProfile(join(localAppData, 'chatgpt-cli', 'chrome-profiles'), 'chrome-user', 'chrome');
      const trace = join(temporary, 'open-trace.jsonl');
      const preload = join(temporary, 'open-fixture.mjs');
      writeFileSync(preload, `
        import { registerHooks } from 'node:module';
        registerHooks({
          resolve(specifier, context, next) {
            if (specifier === './browser/chromium.ts') return { url: 'fixture:browser', shortCircuit: true };
            return next(specifier, context);
          },
          load(url, context, next) {
            if (url === 'fixture:browser') return { format: 'module', shortCircuit: true, source: ${JSON.stringify(`
              import { appendFileSync } from 'node:fs';
              export async function assertStandardUser() {}
              export async function openProfile(profile, url) {
                appendFileSync(process.env.OPEN_TRACE, JSON.stringify({ browser: profile.browser, name: profile.name, url }) + '\\n');
              }
            `)} };
            return next(url, context);
          },
        });
      `);
      const runOpen = (...args: string[]) => spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args],
        { encoding: 'utf8', timeout: 10_000, env: { ...env, OPEN_TRACE: trace } });
      const opened = runOpen('open');
      assert.equal(opened.status, 0, opened.stderr);
      const calls = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(calls.map((call: { browser: string }) => call.browser), ['brave', 'brave', 'edge', 'chrome']);
      assert.ok(calls.every((call: { url: string }) => call.url === 'https://chatgpt.com/#settings/Usage'));
      rmSync(trace);
      const single = runOpen('open', '--profile', 'EDGE-USER');
      assert.equal(single.status, 0, single.stderr);
      assert.deepEqual(JSON.parse(readFileSync(trace, 'utf8').trim()),
        { browser: 'edge', name: 'edge-user', url: 'https://chatgpt.com/#settings/Usage' });
      for (const args of [['open', '--browser', 'edge'], ['open', 'plus', 'ledger.csv', '--browser', 'edge']]) {
        assert.equal(runOpen(...args).status, 1);
      }
      assert.equal(run('profiles', '--browser', 'edge').stdout.trim(), edge.name);
      assert.equal(run('profiles', '--browser', 'chrome').stdout.trim(), chrome.name);
      const invalid = run('profiles', '--browser', 'unknown');
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /Unknown browser/);
      const preview = run('send', '--dry-run', '--seed', 'test-seed');
      assert.equal(preview.status, 0, preview.stderr);
      assert.deepEqual(JSON.parse(preview.stdout).profiles.map((profile: { browser: string }) => profile.browser),
        ['brave', 'brave', 'edge', 'chrome']);
      rmSync(edge.path, { recursive: true });
      rmSync(chrome.path, { recursive: true });
    });

    await t.test('elevated live commands stop before touching Brave, profiles, logs, or the ledger', () => {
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
        ['profiles', 'prune'], ['send'], ['image', 'brief.txt', 'new.png', '--profile', names[0]!],
      ]) {
        const result = spawnSync(process.execPath, ['--import', pathToFileURL(elevated).href, cli, ...args],
          { encoding: 'utf8', timeout: 10_000, env });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /non-elevated Windows terminal/);
        assert.equal(result.stdout, '');
      }
      assert.equal(existsSync(logs), false);
      for (const profile of profiles) assert.deepEqual(readdirSync(profile.path), ['.gpt-usage-id']);
      assert.equal(readFileSync(ledger, 'utf8'), csv);
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('dedicated directories reject normal browser data, files, and links', () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-dedicated-dir-');
  try {
    const local = process.env.LOCALAPPDATA!;
    const normalEdge = join(local, 'Microsoft', 'Edge', 'User Data');
    const normalBrave = join(local, 'BraveSoftware', 'Brave-Browser', 'User Data');
    const normalChrome = join(local, 'Google', 'Chrome', 'User Data');
    for (const path of [local, normalEdge, join(normalEdge, 'Default'), normalBrave, join(normalBrave, 'Default'),
      normalChrome, join(normalChrome, 'Default'), 'relative']) {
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

test('parallel login, open, profiles check, and image commands coordinate per profile without global blocking', async () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-cli-parallel-');
  const localAppData = join(temporary, 'localappdata');
  const root = join(localAppData, 'chatgpt-cli', 'brave-profiles');
  const trace = join(temporary, 'trace.jsonl');
  const preload = join(temporary, 'preload.mjs');
  const imageUrl = new URL('../src/image.ts', import.meta.url).href;
  const mainUrl = new URL('../src/main.ts', import.meta.url).href;
  const waitFor = async (path: string) => {
    const deadline = Date.now() + 10_000;
    while (!existsSync(path)) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const browserFixture = `
    import { appendFileSync } from 'node:fs';
    export async function assertStandardUser() {}
    export async function openProfile(profile, url) {
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'open', browser: profile.browser, name: profile.name, url }) + '\\n');
    }
    export async function launchProfile(profile) {
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'launch', name: profile.name }) + '\\n');
      return {
        context: { newPage: async () => ({ name: profile.name }) },
        close: async () => { appendFileSync(process.env.TRACE, JSON.stringify({ event: 'close', name: profile.name }) + '\\n'); },
      };
    }
  `;
  const processesFixture = `
    export function isProfileRunning(profile) {
      return JSON.parse(process.env.IN_USE || '[]').includes(profile.name);
    }
  `;
  const inspectFixture = `
    import { appendFileSync } from 'node:fs';
    export async function inspectProfile(profile) {
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'check', name: profile.name }) + '\\n');
      return { status: 'logged_in', email_address: profile.name + '@example.test', state: 'plus', reason: 'native_profile_confirmed' };
    }
  `;
  const chatFixture = `
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    export class ProfileNotReadyError extends Error {}
    export async function runChat(page) {
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'image-start', name: page.name, out: process.env.IMAGE_OUT }) + '\\n');
      if (process.env.SIGNAL_FILE) writeFileSync(process.env.SIGNAL_FILE, page.name);
      if (process.env.HOLD_FILE) {
        while (existsSync(process.env.HOLD_FILE)) await new Promise(resolve => setTimeout(resolve, 25));
      }
      writeFileSync(process.env.IMAGE_OUT, 'png-bytes');
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'image-end', name: page.name, out: process.env.IMAGE_OUT }) + '\\n');
    }
  `;
  writeFileSync(preload, `
    import { registerHooks } from 'node:module';
    const sources = ${JSON.stringify({
      'fixture:browser': browserFixture,
      'fixture:processes': processesFixture,
      'fixture:inspect': inspectFixture,
      'fixture:chat': chatFixture,
    })};
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === './browser/chromium.ts' || specifier === './chromium.ts') return { url: 'fixture:browser', shortCircuit: true };
        if (specifier === './browser/processes.ts') return { url: 'fixture:processes', shortCircuit: true };
        if (specifier === './browser/inspect.ts' && context.parentURL === ${JSON.stringify(mainUrl)}) return { url: 'fixture:inspect', shortCircuit: true };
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
      stdio: ['ignore', 'pipe', 'pipe'],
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
      child.once('exit', status => resolve({ status, stdout, stderr }));
    });
    return { child, done };
  };
  let releaseLocked: (() => Promise<void>) | undefined;
  try {
    const [login1, login2] = await Promise.all([start(['login']).done, start(['login']).done]);
    assert.equal(login1.status, 0, login1.stderr);
    assert.equal(login2.status, 0, login2.stderr);
    assert.deepEqual(listProfiles(root).map(profile => profile.name), ['未ログイン-001', '未ログイン-002']);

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

    const checkRunning = start(['profiles', 'check', '--profile', plusA.name], { IN_USE: JSON.stringify([plusA.name]) });
    const openQueued = start(['open', '--profile', busy.name]);

    rmSync(holdA);
    rmSync(holdB);
    await releaseLocked();
    releaseLocked = undefined;

    const [resA, resB, resA2, resDup, resOpenQueued, resCheckRunning] = await Promise.all([
      imgA.done, imgB.done, imgAQueued.done, imgADupOut.done, openQueued.done, checkRunning.done,
    ]);
    assert.equal(resA.status, 0, resA.stderr);
    assert.equal(resB.status, 0, resB.stderr);
    assert.equal(resA2.status, 0, resA2.stderr);
    assert.equal(resDup.status, 1);
    assert.match(resDup.stderr, /Not sent: Choose a new writable \.png output path/);
    assert.equal(resOpenQueued.status, 0, resOpenQueued.stderr);
    assert.match(resOpenQueued.stdout, /Opened brave\/busy/);
    assert.equal(resCheckRunning.status, 0, resCheckRunning.stderr);
    assert.match(resCheckRunning.stdout, /profile_in_use/);

    const events = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const endA = events.findIndex(event => event.event === 'image-end' && event.out === outA);
    const startA2 = events.findIndex(event => event.event === 'image-start' && event.out === outA2);
    assert.ok(endA !== -1 && startA2 > endA, 'same-profile image commands must run serially');
    assert.equal(events.filter(event => event.event === 'launch' && event.name === plusA.name).length, 2,
      'duplicate output path fails before launching the browser');
  } finally {
    await releaseLocked?.();
    rmSync(temporary, { recursive: true, force: true });
  }
});
