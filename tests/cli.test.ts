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
  const root = join(localAppData, 'chatgpt-cli', 'profiles');
  const logs = join(localAppData, 'chatgpt-cli', 'logs');
  const env = { ...process.env, LOCALAPPDATA: localAppData, PATH: dirname(process.execPath) };
  const lock = new URL('./fixtures/send-lock.mjs', import.meta.url).href;
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', lock, cli, ...args], {
    encoding: 'utf8', timeout: 10_000, env,
  });
  try {
    await t.test('help lists everyday commands and only the options for the selected command', () => {
      for (const args of [[], ['--help'], ['-h']]) {
        const result = run(...args);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /chatgpt-cli COMMAND/);
        assert.match(result.stdout, /Start with chatgpt-cli login/);
        assert.doesNotMatch(result.stdout, /--profile-root|--apply|--reference/);
      }
      const send = run('send', '--help');
      assert.equal(send.status, 0, send.stderr);
      assert.match(send.stdout, /--dry-run/);
      assert.match(send.stdout, /closes any open Edge windows in the selected eligible dedicated profiles/);
      assert.match(send.stdout, /5 loops, with 5 rounds per visit and at least 30 seconds/);
      assert.match(send.stdout, /non-free and initially signed-out profiles are skipped/);
      assert.match(send.stdout, /Previously confirmed non-free profiles are not opened/);
      assert.match(send.stdout, /without interacting with verification controls/);
      assert.match(send.stdout, /five consecutive Cloudflare challenge responses/);
      assert.doesNotMatch(send.stdout, /cool.?down/i);
      assert.doesNotMatch(send.stdout, /--apply|--reference/);
      assert.match(run('open', '--help').stdout, /Commands:[\s\S]*plus/);
      assert.match(run('open', 'plus', '-h').stdout, /ACCOUNTS\.csv[\s\S]*CSV order/);
      assert.match(run('profiles', '--help').stdout, /Commands:[\s\S]*check[\s\S]*sync[\s\S]*prune/);
      const pruneHelp = run('profiles', 'prune', '-h').stdout;
      assert.match(pruneHelp, /checked once[\s\S]*does not contact ChatGPT again/);
      assert.doesNotMatch(pruneHelp, /--apply/);
      assert.equal(existsSync(localAppData), false);
    });

    await t.test('an empty collection is read-only and never falls back to legacy profiles', () => {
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
      const legacy = createProfile(join(localAppData, 'gpt-usage'));
      assert.match(run('profiles').stdout, /No dedicated profiles/);
      assert.equal(run('send', '--dry-run').status, 1);
      assert.equal(readFileSync(join(legacy.path, '.gpt-usage-id'), 'utf8'), legacy.id);
      assert.equal(existsSync(root), false);
      rmSync(localAppData, { recursive: true });
      rmSync(ledger);
    });

    await t.test('invalid commands, obsolete flags and unknown names never create state', () => {
      for (const args of [
        ['unknown'], ['constructor'], ['send', 'extra'], ['send', '--questions=1'],
        ['send', '--apply'], ['send', '--profile-root', root], ['open', '--dry-run'],
        ['open', 'toString'], ['open', 'plus'], ['open', 'plus', ' '],
        ['open', 'plus', 'a.csv', 'extra'], ['open', 'plus', 'a.csv', '--profile', 'one'],
        ['profiles', 'toString'], ['profiles', 'check'], ['profiles', 'check', '--profile', ' '],
        ['profiles', 'sync'], ['profiles', 'prune', '--profile', 'one'], ['profiles', 'prune', '--dry-run'],
        ['profiles', 'prune', '--apply'],
        ['login', '--profile', 'one', '--profile', 'two'], ['login', '--profile', 'missing'],
        ['login', '--profile', join(temporary, 'absolute')], ['send', '--profile', 'missing', '--dry-run'],
      ]) {
        const result = run(...args);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 1, JSON.stringify(args) + result.stdout + result.stderr);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /chatgpt-cli .*--help|Run chatgpt-cli profiles/);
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
          name,
          sessions: Array.from({ length: 5 }, (_, session) => prompts[index]!.slice(session * 5, (session + 1) * 5)),
        })),
        skipped: [],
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

    await t.test('preview uses attempted history and unattended sends can restart without opening Edge', () => {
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
      const preload = join(temporary, 'stop-before-edge.mjs');
      writeFileSync(preload, `
        import { registerHooks } from 'node:module';
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier === './browser/edge.ts') return { url: 'fixture:edge', shortCircuit: true };
            if (specifier === './browser/processes.ts' && context.parentURL === ${JSON.stringify(new URL('../src/send.ts', import.meta.url).href)}) {
              return { url: 'fixture:processes', shortCircuit: true };
            }
            return nextResolve(specifier, context);
          },
          load(url, context, nextLoad) {
            if (url === 'fixture:edge') return { format: 'module', shortCircuit: true, source:
              'export async function assertStandardUser() {} export async function openProfile() { throw new Error("unexpected Edge open"); } export async function launchProfile() { throw new Error("unexpected Edge launch"); }' };
            if (url === 'fixture:processes') return { format: 'module', shortCircuit: true, source:
              'export async function terminateProfiles() { throw new Error("fixture reached profile termination"); }' };
            return nextLoad(url, context);
          },
        });
      `);
      const failedBeforeSending = [
        JSON.stringify({ event: 'started', command: 'send', time }),
        JSON.stringify({ event: 'finished', success: false, time }),
      ].join('\n') + '\n';
      for (const previous of [contents, failedBeforeSending]) {
        writeFileSync(log, previous);
        for (const args of [[], ['--profile', names[0]!]]) {
          const retry = spawnSync(process.execPath, ['--import', lock, '--import', pathToFileURL(preload).href,
            cli, 'send', ...args], { encoding: 'utf8', timeout: 10_000, env });
          assert.equal(retry.status, 1);
          assert.match(retry.stderr, /fixture reached profile termination/);
          assert.equal(retry.stdout, '');
        }
        assert.deepEqual(readdirSync(logs), ['old.jsonl']);
        assert.equal(readFileSync(log, 'utf8'), previous);
      }
      for (const profile of profiles) assert.deepEqual(readdirSync(profile.path), ['.gpt-usage-id']);
      rmSync(logs, { recursive: true });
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

test('dedicated directories reject normal Edge data, files, and links', () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-dedicated-dir-');
  try {
    const local = process.env.LOCALAPPDATA!;
    const normal = join(local, 'Microsoft', 'Edge', 'User Data');
    for (const path of [local, normal, join(normal, 'Default'), 'relative']) {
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

test('npm exposes the same Node entry point without redundant scripts', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.bin, { 'chatgpt-cli': 'src/main.ts' });
  for (const alias of ['login', 'preview', 'start']) assert.equal(Object.hasOwn(manifest.scripts, alias), false);
});
