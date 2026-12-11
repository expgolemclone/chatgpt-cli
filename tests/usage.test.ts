import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Inspection } from '../src/browser/inspect.ts';
import { createProfile, listProfiles } from '../src/browser/profiles.ts';
import { readRegularFile, replaceRegularFile } from '../src/storage/files.ts';
import { findPlusProfile, readLedger } from '../src/usage/ledger.ts';
import { syncUsage } from '../src/usage/sync.ts';
import { createNamedProfile } from './fixtures/profiles.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const fixtureCsv = 'kind,value,state\nemail,a@example.test,無料\nemail,other@example.test,不明\ncard,1234,使用済み\nphone,0123456789,使用中\n';
const inspection = (email_address: string | null = 'a@example.test', state: Inspection['state'] = 'plus',
  status: Inspection['status'] = 'logged_in', reason = 'confirmed'): Inspection => ({ email_address, state, status, reason });
const unknown = () => inspection(null, '不明', 'unknown', 'fixture');

function fixture() {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-usage-test-');
  const localAppData = join(temporary, 'localappdata');
  const root = join(localAppData, 'chatgpt-cli', 'brave-profiles');
  const ledger = join(temporary, 'private-data', 'ledger.csv');
  mkdirSync(join(temporary, 'private-data'));
  writeFileSync(ledger, fixtureCsv);
  const profiles = [createProfile(root), createProfile(root)];
  for (const profile of profiles) writeFileSync(join(profile.path, 'cookies.txt'), 'existing browser data');
  return { temporary, localAppData, root, ledger, profiles, dispose: () => rmSync(temporary, { recursive: true, force: true }) };
}

const run = (localAppData: string, args: string[], preload?: string) => spawnSync(process.execPath,
  [...(preload ? ['--import', pathToFileURL(preload).href] : []), cli, ...args], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, LOCALAPPDATA: localAppData },
  });

test('standard CSV parsing preserves unrelated quoted and multiline fields and validates the email inventory', () => {
  const f = fixture();
  try {
    writeFileSync(f.ledger, '\uFEFFkind,value,state\r\nemail,a@example.test,不明\r\ncard,"12,34","line one\nline two"\r\n');
    assert.deepEqual(readLedger(f.ledger).rows, [
      { kind: 'email', value: 'a@example.test', state: '不明' },
      { kind: 'card', value: '12,34', state: 'line one\nline two' },
    ]);
    for (const contents of [
      '', 'email,state\na@example.test,plus\n', fixtureCsv + 'email,A@example.test,plus\n',
      'kind,value,state\nemail,invalid,plus\n', 'kind,value,state\nemail,a@example.test,pro\n',
      'kind,value,state\ncard,,不明\n', 'kind,value,state\ncard,1234\n',
      'kind,value,state\ncard,"unfinished,不明\n',
    ]) {
      writeFileSync(f.ledger, contents);
      assert.throws(() => readLedger(f.ledger));
    }
    const missing = join(f.temporary, 'missing.csv');
    assert.throws(() => readLedger(missing), /existing ledger/);
    const link = join(f.temporary, 'linked');
    symlinkSync(join(f.temporary, 'private-data'), link, 'junction');
    assert.throws(() => readLedger(join(link, 'ledger.csv')), /unlinked/);
  } finally { f.dispose(); }
});

test('atomic file replacement rejects concurrent edits instead of clobbering them', () => {
  const f = fixture();
  try {
    const before = readRegularFile(f.ledger);
    writeFileSync(f.ledger, fixtureCsv + 'card,5678,未使用\n');
    assert.throws(() => replaceRegularFile(f.ledger, 'must not be written', before), /changed during/);
    assert.equal(readFileSync(f.ledger, 'utf8'), fixtureCsv + 'card,5678,未使用\n');
  } finally { f.dispose(); }
});

test('confirmed identity updates only its email row and moves browser data without changing its identity', async () => {
  const f = fixture();
  try {
    const first = f.profiles[0]!;
    const second = f.profiles[1]!;
    const results = await syncUsage(f.root, f.ledger, first.name, async () => inspection());
    assert.equal(results[0]!.updated, true);
    assert.equal(results[0]!.renamed, true);
    const renamed = join(f.root, 'a@example.test');
    assert.equal(results[0]!.profile.path, renamed);
    assert.equal(results[0]!.profile.name, 'a@example.test');
    assert.equal(readFileSync(join(renamed, '.gpt-usage-id'), 'utf8'), first.id);
    assert.equal(readFileSync(join(renamed, 'cookies.txt'), 'utf8'), 'existing browser data');
    assert.equal(existsSync(first.path), false);
    assert.equal(existsSync(second.path), true);
    assert.deepEqual(readLedger(f.ledger).rows, [
      { kind: 'email', value: 'a@example.test', state: 'plus' },
      ...readLedgerFromFixture().slice(1),
    ]);
    await syncUsage(f.root, f.ledger, second.name, async () => inspection('b@example.test', '無料'));
    assert.equal(readLedger(f.ledger).rows.at(-1)!.value, 'b@example.test');
    assert.equal(readFileSync(join(f.root, 'b@example.test', 'cookies.txt'), 'utf8'), 'existing browser data');
    const before = readFileSync(f.ledger, 'utf8');
    const unchanged = await syncUsage(f.root, f.ledger, 'a@example.test', async () => inspection());
    assert.equal(unchanged[0]!.updated, false);
    assert.equal(unchanged[0]!.renamed, false);
    assert.equal(readFileSync(f.ledger, 'utf8'), before);
  } finally { f.dispose(); }
});

function readLedgerFromFixture() {
  return [
    { kind: 'email', value: 'a@example.test', state: '無料' },
    { kind: 'email', value: 'other@example.test', state: '不明' },
    { kind: 'card', value: '1234', state: '使用済み' },
    { kind: 'phone', value: '0123456789', state: '使用中' },
  ];
}

test('logged-out and unknown profiles never rewrite inferred plans, and unconfirmed plans remain unknown', async () => {
  const f = fixture();
  try {
    const first = f.profiles[0]!;
    for (const status of ['logged_out', 'unknown'] as const) {
      await syncUsage(f.root, f.ledger, first.name, async () => inspection(null, '不明', status));
      assert.equal(readFileSync(f.ledger, 'utf8'), fixtureCsv);
      assert.equal(existsSync(first.path), true);
    }
    await syncUsage(f.root, f.ledger, first.name, async () => inspection('a@example.test', '不明'));
    assert.equal(readLedger(f.ledger).rows[0]!.state, '不明');
    assert.equal(readLedger(f.ledger).rows[1]!.state, '不明');
    assert.equal(existsSync(join(f.root, 'a@example.test')), true);
  } finally { f.dispose(); }
});

test('collisions, invalid inspections, duplicate emails, and changed identities fail before ledger changes', async () => {
  for (const scenario of ['collision', 'identity', 'duplicate', 'invalid-state', 'invalid-status',
    '../outside@example.test', 'bad:email@example.test', 'a@example.test.', 'invalid']) {
    const f = fixture();
    try {
      const first = f.profiles[0]!;
      if (scenario === 'collision') mkdirSync(join(f.root, 'a@example.test'));
      if (scenario === 'duplicate') writeFileSync(f.ledger, fixtureCsv + 'email,A@example.test,plus\n');
      const before = readFileSync(f.ledger, 'utf8');
      await assert.rejects(syncUsage(f.root, f.ledger, first.name, async () => {
        if (scenario === 'identity') writeFileSync(join(first.path, '.gpt-usage-id'), '0'.repeat(32));
        if (scenario === 'invalid-state') return { ...inspection(), state: 'pro' } as unknown as Inspection;
        if (scenario === 'invalid-status') return { ...inspection(), status: 'invalid' } as unknown as Inspection;
        return inspection(scenario.includes('@') || scenario === 'invalid' ? scenario : 'a@example.test');
      }));
      assert.equal(readFileSync(f.ledger, 'utf8'), before);
      assert.equal(existsSync(first.path), true);
    } finally { f.dispose(); }
  }
});

test('access rejection and cooldown stop the whole collection without retrying or contacting later profiles', async () => {
  for (const reason of ['identity_http_403', 'plan_http_429', 'access_cooldown_until_later', 'access_blocked']) {
    const f = fixture();
    try {
      const calls: string[] = [];
      await assert.rejects(syncUsage(f.root, f.ledger, undefined, async profile => {
        calls.push(profile.path);
        return { ...unknown(), reason };
      }), /Remaining profiles were not contacted/);
      assert.equal(calls.length, 1);
      assert.equal(readFileSync(f.ledger, 'utf8'), fixtureCsv);
      assert.equal(listProfiles(f.root).length, 2);
    } finally { f.dispose(); }
  }
});

test('profile and ledger locks exclude other CLI processes and release after inspection failure', async () => {
  const f = fixture();
  let resume!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const first = syncUsage(f.root, f.ledger, f.profiles[0]!.name, async () => {
    entered();
    await waiting;
    throw new Error('fixture inspection failure');
  });
  try {
    await started;
    const otherLocal = join(f.temporary, 'other-pc');
    createProfile(join(otherLocal, 'chatgpt-cli', 'brave-profiles'));
    const tty = join(f.temporary, 'tty.mjs');
    writeFileSync(tty, "Object.defineProperty(process.stdin, 'isTTY', {value:true}); Object.defineProperty(process.stdout, 'isTTY', {value:true});");
    for (const [local, ...args] of [
      [f.localAppData, 'profiles', 'sync', f.ledger],
      [otherLocal, 'profiles', 'sync', f.ledger],
      [f.localAppData, 'profiles', 'prune'],
    ]) {
      const child = run(local!, args, args[1] === 'prune' ? tty : undefined);
      assert.equal(child.error, undefined);
      assert.equal(child.status, 1, child.stdout + child.stderr);
      assert.match(child.stderr, /already being held/);
    }
    resume();
    await assert.rejects(first, /fixture inspection failure/);
    const next = await syncUsage(f.root, f.ledger, f.profiles[0]!.name, async () => unknown());
    assert.equal(next.length, 1);
  } finally {
    resume();
    await first.catch(() => {});
    f.dispose();
  }
});

test('sync validates empty collections, unmarked profiles, and ledger location', async () => {
  const f = fixture();
  try {
    const empty = join(f.temporary, 'empty');
    mkdirSync(empty);
    assert.deepEqual(await syncUsage(empty, f.ledger), []);
    mkdirSync(join(empty, 'unmarked'));
    await assert.rejects(syncUsage(empty, f.ledger, 'unmarked'), /No profile named/);
    const unsafeLedger = join(f.root, 'ledger.csv');
    writeFileSync(unsafeLedger, fixtureCsv);
    await assert.rejects(syncUsage(f.root, unsafeLedger), /outside/);
  } finally { f.dispose(); }
});

test('findPlusProfile selects the first matching local Plus profile in CSV order without fallback', () => {
  const f = fixture();
  try {
    const plusAlpha = createNamedProfile(f.root, 'plus-alpha@example.test');
    const edgeRoot = join(f.localAppData, 'chatgpt-cli', 'edge-profiles');
    const chromeRoot = join(f.localAppData, 'chatgpt-cli', 'chrome-profiles');
    const plusBeta = createNamedProfile(edgeRoot, 'Plus-Beta@example.test', 'edge');
    createNamedProfile(chromeRoot, 'plus-beta@example.test', 'chrome');
    createNamedProfile(edgeRoot, 'plus-alpha@example.test', 'edge');
    createNamedProfile(f.root, 'free@example.test');
    mkdirSync(join(f.root, 'unmarked-plus@example.test'));
    writeFileSync(f.ledger, [
      'kind,value,state',
      'card,1234,plus',
      'email,remote-plus@example.test,plus',
      'email,unmarked-plus@example.test,plus',
      'email,free@example.test,無料',
      'email,plus-beta@example.test,plus',
      'email,plus-alpha@example.test,plus',
    ].join('\n') + '\n');
    assert.deepEqual(findPlusProfile(f.root, f.ledger), plusBeta);

    writeFileSync(f.ledger, [
      'kind,value,state',
      'email,plus-alpha@example.test,plus',
      'email,plus-beta@example.test,plus',
    ].join('\n') + '\n');
    assert.deepEqual(findPlusProfile(f.root, f.ledger), plusAlpha);

    writeFileSync(f.ledger, 'kind,value,state\nemail,free@example.test,無料\nemail,remote@example.test,plus\n');
    assert.throws(() => findPlusProfile(f.root, f.ledger), /No local Plus profile/);

    const unsafeLedger = join(f.root, 'ledger.csv');
    writeFileSync(unsafeLedger, 'kind,value,state\nemail,plus-alpha@example.test,plus\n');
    assert.throws(() => findPlusProfile(f.root, unsafeLedger), /outside/);
    assert.throws(() => findPlusProfile(f.root, join(f.temporary, 'missing.csv')), /existing ledger/);
    assert.throws(() => findPlusProfile(join(f.temporary, 'empty-root', 'brave-profiles'), f.ledger), /No dedicated profiles/);
  } finally { f.dispose(); }
});
