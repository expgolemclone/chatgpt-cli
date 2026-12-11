import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createNamedProfile } from './fixtures/profiles.ts';
import { acquirePathLock } from '../src/storage/lock.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const sendUrl = new URL('../src/send.ts', import.meta.url).href;
const lock = new URL('./fixtures/send-lock.mjs', import.meta.url).href;

function fixture() {
  const directory = mkdtempSync('C:/dev/tmp/chatgpt-send-');
  const localAppData = join(directory, 'localappdata');
  const root = join(localAppData, 'chatgpt-cli', 'brave-profiles');
  const logs = join(localAppData, 'chatgpt-cli', 'logs');
  const trace = join(directory, 'trace.jsonl');
  const preload = join(directory, 'fixture.mjs');
  const edge = `
    import { EventEmitter } from 'node:events';
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    globalThis.fixtureClosedProfiles = new Set();
    const trace = (event, data = {}) => appendFileSync(process.env.TRACE, JSON.stringify({ event, ...data }) + '\\n');
    export async function assertStandardUser() {}
    export async function openProfile() { throw new Error('Unexpected manual Brave open'); }
    export async function launchProfile(profile) {
      trace('launch', { profile: profile.name, browser: profile.browser });
      const origin = 'https://chatgpt.com';
      const makePage = () => {
        const emitter = new EventEmitter();
        const frame = {};
        let url = 'about:blank';
        const neutral = {
          or() { return this; }, filter() { return this; }, first() { return this; },
          async isVisible() { return false; }, async evaluateAll() { return []; },
        };
        return Object.assign(emitter, {
          name: profile.name, browser: profile.browser,
          url: () => url, isClosed: () => false, mainFrame: () => frame, frames: () => [],
          title: async () => 'ChatGPT', setDefaultTimeout() {},
          getByText: () => neutral, getByRole: () => neutral, locator: () => neutral,
          goto: async target => {
            url = target;
            const request = (path, navigation = false) => ({
              url: () => origin + path, isNavigationRequest: () => navigation, method: () => 'GET',
            });
            const respond = (request, data) => {
              const response = { url: () => request.url(), request: () => request, status: () => 200,
                frame: () => frame, headers: () => ({}), ok: () => true, json: async () => data };
              emitter.emit('response', response);
              return response;
            };
            const navigation = respond(request('/', true), {});
            const identity = request('/backend-api/me');
            emitter.emit('request', identity);
            respond(identity, { email: 'account@example.test' });
            const plan = request('/backend-api/accounts/check/test');
            emitter.emit('request', plan);
            const type = process.env.FIXTURE_PLAN || 'free';
            const personal = { account: { structure: 'personal', is_deactivated: false,
              plan_type: type === 'mixed' ? 'free' : type } };
            respond(plan, type === 'unknown' ? {} : { accounts: type === 'mixed'
              ? { default: personal, work: { account: { plan_type: 'plus' } } }
              : { default: personal } });
            await Promise.resolve();
            return navigation;
          },
        });
      };
      const pages = [makePage()];
      const context = {
        pages: () => pages,
        newPage: async () => { const page = makePage(); pages.push(page); return page; },
        newCDPSession: async target => {
          if (target !== pages.at(-1) || target === pages[0]) throw new Error('Expected a new page.');
          return { send: async () => ({ windowId: 1 }), detach: async () => {} };
        },
      };
      return { context, close: async () => {
        trace('close', { profile: profile.name });
        if (process.env.FIXTURE_CLOSE_FAIL === profile.name) throw new Error('browser did not close');
        globalThis.fixtureClosedProfiles.add(profile.name);
        if (process.env.FIXTURE_CHANGE_ID === profile.name) writeFileSync(join(profile.path, '.gpt-usage-id'), '0'.repeat(32));
      } };
    }
  `;
  const processes = `
    export function isProfileRunning(profile) {
      return JSON.parse(process.env.FIXTURE_IN_USE || '[]').includes(profile.browser + '/' + profile.name) ||
        (process.env.FIXTURE_IN_USE_AFTER_CLOSE === profile.name && globalThis.fixtureClosedProfiles?.has(profile.name));
    }
  `;
  const chat = `
    export class AccountMismatchError extends Error {}
    export class LoginRequiredError extends Error {}
    export class NonFreeAccountError extends Error {}
    export async function runChat(page, prompts, options) {
      if (process.env.FIXTURE_PAID === page.name) throw new NonFreeAccountError('paid');
      if (process.env.FIXTURE_LOGOUT === page.name) throw new LoginRequiredError('signed out');
      if (process.env.FIXTURE_UNCERTAIN === page.name) throw new Error('sign-in uncertain');
      const accounts = JSON.parse(process.env.FIXTURE_ACCOUNTS || '{}');
      const email = accounts[page.browser + '/' + page.name] || page.name + '@example.test';
      options.onAccount?.(email, prompts);
      if (process.env.FIXTURE_LOGOUT_AFTER_SEND === page.name) {
        options.onEvent?.('sending', prompts[0]);
        throw new LoginRequiredError('signed out');
      }
      for (const prompt of prompts) {
        options.onEvent?.('sending', prompt);
        options.onEvent?.('sent', prompt);
        options.onEvent?.('completed', prompt);
      }
    }
  `;
  const pacing = 'export async function setTimeout() {}';
  writeFileSync(preload, `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === './browser/chromium.ts' || specifier === './chromium.ts') return { url: 'fixture:edge', shortCircuit: true };
        if (specifier === './browser/processes.ts' && context.parentURL === ${JSON.stringify(sendUrl)}) return { url: 'fixture:processes', shortCircuit: true };
        if (specifier === './chat.ts' && context.parentURL === ${JSON.stringify(sendUrl)}) return { url: 'fixture:chat', shortCircuit: true };
        if (specifier === 'node:timers/promises' && context.parentURL === ${JSON.stringify(sendUrl)}) return { url: 'fixture:pacing', shortCircuit: true };
        return next(specifier, context);
      },
      load(url, context, next) {
        const sources = ${JSON.stringify({ 'fixture:edge': edge, 'fixture:processes': processes, 'fixture:chat': chat, 'fixture:pacing': pacing })};
        return Object.hasOwn(sources, url) ? { format: 'module', source: sources[url], shortCircuit: true } : next(url, context);
      },
    });
  `);
  const run = (args: string[], settings: Record<string, string> = {}) => spawnSync(process.execPath,
    ['--import', lock, '--import', pathToFileURL(preload).href, cli, ...args], {
      encoding: 'utf8', timeout: 15_000, env: { ...process.env, LOCALAPPDATA: localAppData, TRACE: trace, ...settings },
    });
  const traces = (): { event: string; profile?: string; browser?: string; profiles?: string[] }[] => existsSync(trace)
    ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { directory, root, logs, trace, run, traces, dispose: () => rmSync(directory, { recursive: true, force: true }) };
}

test('cached paid profiles are checked, and confirmed signed-out profiles are deleted', () => {
  const f = fixture();
  try {
    const paid = createNamedProfile(f.root, 'paid');
    mkdirSync(f.logs, { recursive: true });
    const oldLog = JSON.stringify({ time: '2026-01-01T00:00:00Z', event: 'profile-skipped',
      profile: paid.name, profileId: paid.id, reason: 'non-free-account' }) + '\n';
    writeFileSync(join(f.logs, 'old.jsonl'), oldLog);
    const preview = f.run(['send', '--dry-run', '--seed', 'fixture']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).profiles.map((profile: { name: string }) => profile.name), [paid.name]);
    assert.equal(existsSync(paid.path), true);
    assert.deepEqual(f.traces(), []);

    const result = f.run(['send'], { FIXTURE_LOGOUT: paid.name });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /deleted the signed-out browser profile/);
    assert.equal(existsSync(paid.path), false);
    assert.deepEqual(f.traces().map(event => event.event), ['launch', 'close']);
    const records = readdirSync(f.logs).filter(name => name !== 'old.jsonl').flatMap(name =>
      readFileSync(join(f.logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    assert.ok(records.some(record => record.event === 'profile-deleted' && record.reason === 'logged-out'));
    assert.equal(records.some(record => record.event === 'sending'), false);
    assert.equal(readFileSync(join(f.logs, 'old.jsonl'), 'utf8'), oldLog);
  } finally { f.dispose(); }
});

test('paid profiles are visited once per run and never receive messages', () => {
  const f = fixture();
  try {
    const paid = createNamedProfile(f.root, 'paid');
    for (let run = 0; run < 2; run++) {
      const result = f.run(['send'], { FIXTURE_PAID: paid.name });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stderr, /skipped because the account is not Free/);
      assert.equal(existsSync(paid.path), true);
    }
    assert.equal(f.traces().filter(event => event.event === 'launch').length, 2);
    const records = readdirSync(f.logs).flatMap(name =>
      readFileSync(join(f.logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    assert.equal(records.some(record => record.event === 'sending'), false);
  } finally { f.dispose(); }
});

test('explicit signed-out profiles are deleted, while uncertain profiles are kept and stop the batch', () => {
  const f = fixture();
  try {
    const signedOut = createNamedProfile(f.root, 'signed-out');
    const explicit = f.run(['send', '--profile', signedOut.name], { FIXTURE_LOGOUT: signedOut.name });
    assert.equal(explicit.status, 1);
    assert.equal(existsSync(signedOut.path), false);

    const uncertain = createNamedProfile(f.root, 'a-uncertain');
    const next = createNamedProfile(f.root, 'b-next');
    const result = f.run(['send'], { FIXTURE_UNCERTAIN: uncertain.name });
    assert.equal(result.status, 1);
    assert.equal(existsSync(uncertain.path), true);
    assert.equal(existsSync(next.path), true);
    assert.equal(f.traces().some(event => event.event === 'launch' && event.profile === next.name), false);
  } finally { f.dispose(); }
});

test('deletion fails closed when a browser remains open or the profile identity changes', () => {
  for (const mode of ['FIXTURE_CLOSE_FAIL', 'FIXTURE_IN_USE_AFTER_CLOSE', 'FIXTURE_CHANGE_ID']) {
    const f = fixture();
    try {
      const profile = createNamedProfile(f.root, 'signed-out');
      const result = f.run(['send'], { FIXTURE_LOGOUT: profile.name, [mode]: profile.name });
      assert.equal(result.status, 1, mode);
      assert.equal(existsSync(profile.path), true, mode);
      assert.doesNotMatch(result.stderr, /deleted the signed-out browser profile/, mode);
    } finally { f.dispose(); }
  }
});

test('a confirmed logout after a submission deletes the profile and stops further sending', () => {
  const f = fixture();
  try {
    const signedOut = createNamedProfile(f.root, 'a-signed-out');
    const next = createNamedProfile(f.root, 'b-next');
    const result = f.run(['send'], { FIXTURE_LOGOUT_AFTER_SEND: signedOut.name });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /review the result before sending again/i);
    assert.equal(existsSync(signedOut.path), false);
    assert.equal(existsSync(next.path), true);
    assert.equal(f.traces().some(event => event.event === 'launch' && event.profile === next.name), false);
  } finally { f.dispose(); }
});

test('a mixed collection skips non-free and in-use profiles while sending to eligible profiles', async () => {
  const f = fixture();
  let releaseLocked: (() => Promise<void>) | undefined;
  try {
    const paid = createNamedProfile(f.root, 'paid');
    const free = createNamedProfile(f.root, 'free');
    const inUse = createNamedProfile(f.root, 'open');
    const locked = createNamedProfile(f.root, 'locked');
    releaseLocked = await acquirePathLock(locked.path);
    mkdirSync(f.logs, { recursive: true });
    writeFileSync(join(f.logs, 'old.jsonl'), JSON.stringify({ time: '2026-01-01T00:00:00Z', event: 'profile-skipped',
      profile: paid.name, reason: 'non-free-account' }));
    const result = f.run(['send', '--seed', 'fixture'], { FIXTURE_PAID: paid.name, FIXTURE_IN_USE: JSON.stringify([`brave/${inUse.name}`]) });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /close the dedicated browser/);
    const traces = f.traces();
    assert.equal(traces.filter(event => event.event === 'launch' && event.profile === free.name).length, 5);
    assert.equal(traces.filter(event => event.event === 'launch' && event.profile === paid.name).length, 1);
    assert.equal(traces.filter(event => event.event === 'launch' && event.profile === locked.name).length, 0);
    const records = readdirSync(f.logs).filter(name => name !== 'old.jsonl').flatMap(name =>
      readFileSync(join(f.logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'non-free-account' &&
      record.profileId === paid.id));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'in-use' &&
      record.profileId === inUse.id));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'in-use' &&
      record.profileId === locked.id));
    assert.equal(records.filter(record => record.event === 'sending').length, 25);
  } finally {
    await releaseLocked?.();
    f.dispose();
  }
});

test('verified accounts are deduplicated across browsers, including cloned profile identities', () => {
  const f = fixture();
  try {
    const brave = createNamedProfile(f.root, 'brave-user');
    const edge = createNamedProfile(join(f.root, '..', 'edge-profiles'), 'edge-user', 'edge');
    const chrome = createNamedProfile(join(f.root, '..', 'chrome-profiles'), 'chrome-user', 'chrome');
    writeFileSync(join(edge.path, '.gpt-usage-id'), brave.id);
    const preview = f.run(['send', '--dry-run', '--seed', 'fixture']);
    assert.equal(preview.status, 0, preview.stderr);
    const plan = JSON.parse(preview.stdout);
    assert.equal(plan.accounts, 'unverified');
    assert.deepEqual(plan.profiles.map((p: { browser: string }) => p.browser), ['brave', 'edge', 'chrome']);
    assert.deepEqual(f.traces(), []);
    const accounts = JSON.stringify({ 'brave/brave-user': 'same@example.test', 'edge/edge-user': 'same@example.test',
      'chrome/chrome-user': 'other@example.test' });
    const result = f.run(['send', '--seed', 'fixture'], { FIXTURE_ACCOUNTS: accounts });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const launches = f.traces().filter(event => event.event === 'launch');
    assert.equal(launches.filter(event => event.browser === 'brave').length, 5);
    assert.equal(launches.filter(event => event.browser === 'edge').length, 1);
    assert.equal(launches.filter(event => event.browser === 'chrome').length, 5);
    const records = readdirSync(f.logs).flatMap(name =>
      readFileSync(join(f.logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    const sent = records.filter(record => record.event === 'sending');
    assert.equal(sent.length, 50);
    assert.equal(new Set(sent.map(record => record.accountId)).size, 2);
    assert.equal(sent.some(record => record.browser === 'edge'), false);
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'duplicate-account'));
    assert.equal(sent.filter(record => record.browser === 'chrome').length, 25);
    assert.notEqual(chrome.id, brave.id);
  } finally { f.dispose(); }
});

