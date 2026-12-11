import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertDedicatedDirectory, createProfile } from '../src/browser/profiles.ts';
import { generateBatches, type Prompt } from '../src/prompts/generate.ts';
import { createNamedProfile } from './fixtures/profiles.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));

test('the standalone CLI discovers the default collection and validates each command before side effects', async t => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-cli-test-');
  const localAppData = join(temporary, 'localappdata');
  const root = join(localAppData, 'chatgpt-cli', 'brave-profiles');
  const logs = join(localAppData, 'chatgpt-cli', 'logs');
  const env = { ...process.env, LOCALAPPDATA: localAppData, PATH: dirname(process.execPath) };
  const lock = new URL('./fixtures/send-lock.mjs', import.meta.url).href;
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', lock, cli, ...args], {
    encoding: 'utf8', timeout: 10_000, env,
  });
  try {
    await t.test('an empty collection is read-only', () => {
      const ledger = join(temporary, 'empty-ledger.csv');
      writeFileSync(ledger, 'kind,value,state\nemail,plus@example.test,plus\n');
      assert.match(run('profiles').stdout, /No dedicated profiles/);
      const unattendedPrune = run('profiles', 'prune');
      assert.equal(unattendedPrune.status, 1, unattendedPrune.stderr);
      assert.match(unattendedPrune.stderr, /requires an interactive terminal/);
      assert.equal(existsSync(localAppData), false);
      for (const args of [['send'], ['send', '--dry-run'], ['open', 'plus', ledger]]) {
        const result = run(...args);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /Run chatgpt-cli login/);
        assert.equal(existsSync(localAppData), false);
      }
      rmSync(ledger);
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
        skipped: [], accounts: 'unverified', prompts: 'examples; actual prompts depend on verified accounts',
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
      const plusEdge = createNamedProfile(join(localAppData, 'chatgpt-cli', 'edge-profiles'), 'plus@example.test', 'edge');
      const plusChrome = createNamedProfile(join(localAppData, 'chatgpt-cli', 'chrome-profiles'), 'plus@example.test', 'chrome');
      const ledger = join(temporary, 'plus.csv');
      writeFileSync(ledger, 'kind,value,state\nemail,plus@example.test,plus\n');
      rmSync(trace);
      const plus = runOpen('open', 'plus', ledger);
      assert.equal(plus.status, 0, plus.stderr);
      assert.deepEqual(JSON.parse(readFileSync(trace, 'utf8').trim()),
        { browser: 'edge', name: 'plus@example.test', url: 'https://chatgpt.com/' });
      rmSync(plusEdge.path, { recursive: true });
      rmSync(plusChrome.path, { recursive: true });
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
        const result = spawnSync(process.execPath, ['--import', lock, '--import', pathToFileURL(elevated).href, cli, ...args],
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
