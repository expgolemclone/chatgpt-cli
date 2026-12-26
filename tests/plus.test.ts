import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquirePathLock } from '../src/storage/lock.ts';
import { createNamedProfile } from './fixtures/profiles.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const mainUrl = new URL('../src/main.ts', import.meta.url).href;
const plusUrl = new URL('../src/browser/plus.ts', import.meta.url).href;
const inspectUrl = new URL('../src/browser/inspect.ts', import.meta.url).href;
const accessUrl = new URL('../src/browser/access.ts', import.meta.url).href;
const profilesUrl = new URL('../src/browser/profiles.ts', import.meta.url).href;

function fixture() {
  const directory = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-plus-`);
  const localAppData = join(directory, 'localappdata');
  const base = join(localAppData, 'chatgpt-cli');
  const root = join(base, 'edge-profiles');
  const trace = join(directory, 'trace.jsonl');
  const preload = join(directory, 'preload.mjs');
  const browser = `
    import { appendFileSync } from 'node:fs';
    import { assertIdentity } from ${JSON.stringify(profilesUrl)};
    export async function assertStandardUser() {}
    export async function launchProfile() { throw new Error('Unexpected browser launch'); }
    export async function openProfile(profile, url) {
      assertIdentity(profile);
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'open', name: profile.name, url }) + '\\n');
    }
  `;
  const inspect = `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export { inspectProfiles } from ${JSON.stringify(inspectUrl)};
    export async function observeProfile(profile) {
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'inspect', name: profile.name }) + '\\n');
      if (process.env.CHANGE_ID === profile.name) writeFileSync(join(profile.path, '.chatgpt-cli-id'), '0'.repeat(32));
      return JSON.parse(process.env.INSPECTIONS || '{}')[profile.name] ||
        { status: 'unknown', email_address: null, state: '不明', reason: 'fixture' };
    }
  `;
  const processes = `
    export function isProfileRunning(profile) {
      return JSON.parse(process.env.IN_USE || '[]').includes(profile.name);
    }
  `;
  const notify = `
    import { appendFileSync } from 'node:fs';
    export default { load() { return { func() { return (_owner, message, title) => {
      appendFileSync(process.env.TRACE, JSON.stringify({ event: 'notify', message, title }) + '\\n');
    }; } }; } };
  `;
  writeFileSync(preload, `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === './browser/chromium.ts' || specifier === './chromium.ts') return { url: 'fixture:browser', shortCircuit: true };
        if (specifier === './inspect.ts' && context.parentURL === ${JSON.stringify(plusUrl)}) return { url: 'fixture:inspect', shortCircuit: true };
        if (specifier === './processes.ts') return { url: 'fixture:processes', shortCircuit: true };
        if (specifier === 'koffi' && context.parentURL === ${JSON.stringify(mainUrl)}) return { url: 'fixture:notify', shortCircuit: true };
        if (specifier === 'node:timers/promises' && context.parentURL === ${JSON.stringify(accessUrl)}) return { url: 'fixture:timers', shortCircuit: true };
        return next(specifier, context);
      },
      load(url, context, next) {
        const sources = ${JSON.stringify({ 'fixture:browser': browser, 'fixture:inspect': inspect,
          'fixture:processes': processes, 'fixture:notify': notify,
          'fixture:timers': `import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const now = Date.now();
Date.now = () => now;
export async function setTimeout(ms) {
  appendFileSync(process.env.TRACE, JSON.stringify({ event: 'sleep', ms }) + '\\n');
  if (process.env.BUSY_DURING_WAIT) process.env.IN_USE = process.env.BUSY_DURING_WAIT;
  if (process.env.BLOCK_DURING_WAIT) writeFileSync(
    join(process.env.LOCALAPPDATA, 'chatgpt-cli', 'edge-profiles', '.chatgpt-cli-access.json'),
    JSON.stringify({ next_allowed_at: process.env.BLOCK_DURING_WAIT }));
}` })};
        return Object.hasOwn(sources, url) ? { format: 'module', source: sources[url], shortCircuit: true } : next(url, context);
      },
    });
  `);
  const run = (settings: Record<string, string> = {}, notify = false) => spawnSync(process.execPath,
    ['--import', pathToFileURL(preload).href, cli, 'open', 'plus', ...(notify ? ['--notify'] : [])], {
      encoding: 'utf8', timeout: 15_000, env: { ...process.env, LOCALAPPDATA: localAppData, TRACE: trace, ...settings },
    });
  const traces = (): { event: string; name: string; url?: string; ms?: number }[] => existsSync(trace)
    ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { directory, root, logs: join(base, 'logs'), run, traces, dispose: () => rmSync(directory, { recursive: true, force: true }) };
}

const inspection = (state: '無料' | 'plus' | '不明', status: 'logged_in' | 'logged_out' | 'unknown' = 'logged_in', reason = 'native_profile_confirmed') =>
  ({ status, email_address: status === 'logged_in' ? 'actual@example.test' : null, state, reason });

test('Plus opening checks actual plans and leaves in-use profiles alone', () => {
  const f = fixture();
  try {
    const free = createNamedProfile(f.root, 'a-free');
    const inUse = createNamedProfile(f.root, 'b-in-use');
    const plus = createNamedProfile(f.root, 'c-plus');
    const result = f.run({ IN_USE: JSON.stringify([inUse.name]), INSPECTIONS: JSON.stringify({
      [free.name]: inspection('無料'), [plus.name]: inspection('plus'),
    }) });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(f.traces().filter(trace => trace.event !== 'sleep'), [
      { event: 'inspect', name: free.name },
      { event: 'inspect', name: plus.name },
      { event: 'open', name: plus.name, url: 'https://chatgpt.com/' },
    ]);
    assert.deepEqual(f.traces().map(trace => trace.event), ['inspect', 'sleep', 'inspect', 'sleep', 'open']);
    for (const { ms } of f.traces().filter(trace => trace.event === 'sleep')) {
      assert.ok(ms !== undefined && ms >= 30_000 && ms <= 50_000, `Unexpected visit gap: ${ms}`);
    }
    assert.ok(existsSync(inUse.path));
  } finally { f.dispose(); }
});

test('Plus opening skips locked profiles without pacing and prioritizes previously Plus profiles while verifying live', async () => {
  const f = fixture();
  let releaseBusy: (() => Promise<void>) | undefined;
  try {
    const free = createNamedProfile(f.root, 'a-free');
    const recycled = createNamedProfile(f.root, '未ログイン-002');
    const locked = createNamedProfile(f.root, 'b-locked');
    const downgraded = createNamedProfile(f.root, 'c-downgraded');
    const plus = createNamedProfile(f.root, 'd-plus');
    mkdirSync(f.logs, { recursive: true });
    writeFileSync(join(f.logs, 'history.jsonl'), [
      JSON.stringify({ time: '2026-01-01T00:00:00Z', event: 'sending', profile: recycled.name, plan: 'plus', promptId: 'p0' }),
      JSON.stringify({ time: '2026-01-01T00:00:00Z', event: 'sending', profile: free.name, profileId: free.id, plan: 'free', promptId: 'p1' }),
      JSON.stringify({ time: '2026-01-01T00:00:01Z', event: 'sending', profile: locked.name, profileId: locked.id, plan: 'plus', promptId: 'p2' }),
      JSON.stringify({ time: '2026-01-01T00:00:02Z', event: 'sending', profile: plus.name, profileId: plus.id, plan: 'plus', promptId: 'p3' }),
      JSON.stringify({ time: '2026-01-01T00:00:03Z', event: 'sending', profile: downgraded.name, profileId: downgraded.id, plan: 'plus', promptId: 'p4' }),
    ].join('\n') + '\n');
    releaseBusy = await acquirePathLock(locked.path);
    const result = f.run({ INSPECTIONS: JSON.stringify({
      [free.name]: inspection('無料'),
      [downgraded.name]: inspection('無料'),
      [plus.name]: inspection('plus'),
    }) });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(f.traces().filter(trace => trace.event !== 'sleep'), [
      { event: 'inspect', name: downgraded.name },
      { event: 'inspect', name: plus.name },
      { event: 'open', name: plus.name, url: 'https://chatgpt.com/' },
    ]);
    assert.equal(f.traces().filter(trace => trace.event === 'sleep').length, 2);

    rmSync(join(f.directory, 'trace.jsonl'));
    const immediate = f.run({ IN_USE: JSON.stringify([downgraded.name]), INSPECTIONS: JSON.stringify({
      [plus.name]: inspection('plus'),
    }) });
    assert.equal(immediate.status, 0, immediate.stdout + immediate.stderr);
    assert.deepEqual(f.traces().map(trace => trace.event), ['inspect', 'sleep', 'open']);
    assert.equal(f.traces()[0]!.name, plus.name);
  } finally {
    await releaseBusy?.();
    f.dispose();
  }
});

test('Plus rechecks profile ownership and shared blocks after waiting, before either next visit', () => {
  for (const mode of ['busy', 'block-open', 'block-inspect']) {
    const f = fixture();
    try {
      const first = createNamedProfile(f.root, 'a-first');
      const next = createNamedProfile(f.root, 'b-next');
      const until = new Date(Date.now() + 60 * 60_000).toISOString();
      const result = f.run({
        INSPECTIONS: JSON.stringify({
          [first.name]: inspection(mode === 'block-inspect' ? '無料' : 'plus'),
          [next.name]: inspection('plus'),
        }),
        ...(mode === 'busy' ? { BUSY_DURING_WAIT: JSON.stringify([first.name, next.name]) }
          : { BLOCK_DURING_WAIT: until }),
      });
      assert.equal(result.status, 1, mode);
      if (mode === 'busy') assert.match(result.stderr, /Close dedicated browser/);
      else assert.ok(result.stderr.includes(until), result.stderr);
      assert.deepEqual(f.traces().map(trace => trace.event), ['inspect', 'sleep']);
    } finally { f.dispose(); }
  }
});

test('Plus opening skips a profile concurrently removed before inspection', () => {
  const f = fixture();
  try {
    const first = createNamedProfile(f.root, 'a-first');
    const vanished = createNamedProfile(f.root, 'b-vanished');
    const plus = createNamedProfile(f.root, 'c-plus');
    const removePreload = join(f.directory, 'remove-preload.mjs');
    const removeInspectSource = `
      import { rmSync } from 'node:fs';
      export { inspectProfiles } from ${JSON.stringify(inspectUrl)};
      export async function observeProfile(profile) {
        if (profile.name === 'a-first') {
          rmSync(${JSON.stringify(vanished.path)}, { recursive: true, force: true });
          return { status: 'logged_in', email_address: 'free@example.test', state: '無料', reason: 'native_profile_confirmed' };
        }
        return { status: 'logged_in', email_address: 'plus@example.test', state: 'plus', reason: 'native_profile_confirmed' };
      }
    `;
    writeFileSync(removePreload, `
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === './inspect.ts' && context.parentURL === ${JSON.stringify(plusUrl)}) {
            return { url: 'fixture:remove-inspect', shortCircuit: true };
          }
          return next(specifier, context);
        },
        load(url, context, next) {
          if (url === 'fixture:remove-inspect') {
            return { format: 'module', shortCircuit: true, source: ${JSON.stringify(removeInspectSource)} };
          }
          return next(url, context);
        },
      });
    `);
    const result = spawnSync(process.execPath, [
      '--import', pathToFileURL(join(f.directory, 'preload.mjs')).href,
      '--import', pathToFileURL(removePreload).href,
      cli, 'open', 'plus',
    ], {
      encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, LOCALAPPDATA: join(f.directory, 'localappdata'), TRACE: join(f.directory, 'trace.jsonl') },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`Opened ${plus.name}`));
    assert.equal(existsSync(vanished.path), false);
    assert.equal(existsSync(first.path), true);
  } finally { f.dispose(); }
});

test('a hidden shortcut receives a visible error when no Plus profile can be opened', () => {
  const f = fixture();
  try {
    const result = f.run({}, true);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No dedicated profiles/);
    assert.deepEqual(f.traces(), [{ event: 'notify', message: result.stderr.trim(), title: 'ChatGPT Plus' }]);
  } finally { f.dispose(); }
});

test('unknown, in-use, blocked, or changed profiles cannot be opened as Plus', () => {
  const f = fixture();
  try {
    const first = createNamedProfile(f.root, 'a-unknown');
    const second = createNamedProfile(f.root, 'b-in-use');
    const unknown = f.run({ IN_USE: JSON.stringify([second.name]) });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /No currently signed-in personal Plus.*Close dedicated browser/);
    assert.deepEqual(f.traces().map(trace => trace.event), ['inspect']);
    rmSync(join(f.directory, 'trace.jsonl'));
    const blocked = f.run({ INSPECTIONS: JSON.stringify({ [first.name]: inspection('plus', 'logged_in', 'profile:access_blocked') }) });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /Access rejected/);
    assert.deepEqual(f.traces().map(trace => trace.name), [first.name]);
    rmSync(join(f.directory, 'trace.jsonl'));
    const changed = f.run({ CHANGE_ID: first.name, INSPECTIONS: JSON.stringify({ [first.name]: inspection('plus') }) });
    assert.equal(changed.status, 1);
    assert.match(changed.stderr, /Profile identity changed/);
    assert.equal(f.traces().some(trace => trace.event === 'open'), false);
  } finally { f.dispose(); }
});
