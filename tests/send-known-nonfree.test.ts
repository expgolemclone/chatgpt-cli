import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isKnownNonFree, readSendHistory } from '../src/storage/history.ts';
import { createNamedProfile } from './fixtures/profiles.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const sendUrl = new URL('../src/send.ts', import.meta.url).href;
const lock = new URL('./fixtures/send-lock.mjs', import.meta.url).href;

function fixture() {
  const directory = mkdtempSync('C:/dev/tmp/chatgpt-known-nonfree-');
  const localAppData = join(directory, 'localappdata');
  const root = join(localAppData, 'chatgpt-cli', 'brave-profiles');
  const logs = join(localAppData, 'chatgpt-cli', 'logs');
  const trace = join(directory, 'trace.jsonl');
  const preload = join(directory, 'fixture.mjs');
  const edge = `
    import { EventEmitter } from 'node:events';
    import { appendFileSync } from 'node:fs';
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
      return { context, close: async () => trace('close', { profile: profile.name }) };
    }
  `;
  const processes = `
    export function isProfileRunning(profile) {
      return JSON.parse(process.env.FIXTURE_IN_USE || '[]').includes(profile.browser + '/' + profile.name);
    }
  `;
  const chat = `
    export class AccountMismatchError extends Error {}
    export class LoginRequiredError extends Error {}
    export class NonFreeAccountError extends Error {}
    export async function runChat(page, prompts, options) {
      if (process.env.FIXTURE_PAID === page.name) throw new NonFreeAccountError('paid');
      const accounts = JSON.parse(process.env.FIXTURE_ACCOUNTS || '{}');
      const email = accounts[page.browser + '/' + page.name] || page.name + '@example.test';
      options.onAccount?.(email, prompts);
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

test('legacy non-free history prevents Brave launches, including explicit profiles', () => {
  const f = fixture();
  try {
    const paid = createNamedProfile(f.root, 'Paid@example.test');
    mkdirSync(f.logs, { recursive: true });
    const oldLog = JSON.stringify({ time: '2026-01-01T00:00:00Z', event: 'profile-skipped',
      profile: paid.name.toLowerCase(), reason: 'non-free-account' }) + '\n';
    writeFileSync(join(f.logs, 'old.jsonl'), oldLog);
    const preview = f.run(['send', '--dry-run', '--seed', 'fixture']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout), { seed: 'fixture', profiles: [], skipped: [`brave/${paid.name}`],
      accounts: 'unverified', prompts: 'examples; actual prompts depend on verified accounts' });
    for (const args of [['send'], ['send', '--profile', paid.name]]) {
      const result = f.run(args);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /No eligible profiles/);
      assert.match(result.stderr, /profiles check --browser brave --profile/);
    }
    assert.deepEqual(f.traces(), []);
    assert.deepEqual(readdirSync(f.logs), ['old.jsonl']);
    assert.equal(readFileSync(join(f.logs, 'old.jsonl'), 'utf8'), oldLog);
  } finally { f.dispose(); }
});

test('a newly detected non-free profile stays skipped across restart and rename until a confirmed free inspection', () => {
  const f = fixture();
  try {
    const paid = createNamedProfile(f.root, 'paid');
    const first = f.run(['send'], { FIXTURE_PAID: paid.name });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stderr, /skipped because the account is not Free/);
    assert.equal(isKnownNonFree(readSendHistory(f.logs), paid), true);
    assert.deepEqual(f.traces().filter(event => event.event === 'launch').map(event => event.profile), [paid.name]);
    const renamed = { ...paid, name: 'renamed', path: join(f.root, 'renamed') };
    renameSync(paid.path, renamed.path);
    const again = f.run(['send', '--profile', renamed.name]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /No eligible profiles/);
    assert.equal(f.traces().filter(event => event.event === 'launch').length, 1);
    const checked = f.run(['profiles', 'check', '--profile', renamed.name], { FIXTURE_PLAN: 'free' });
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /\(Free\)/);
    assert.equal(isKnownNonFree(readSendHistory(f.logs), renamed), false);
    const preview = f.run(['send', '--dry-run', '--profile', renamed.name, '--seed', 'fixture']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).profiles.map((profile: { name: string }) => profile.name), [renamed.name]);
    assert.deepEqual(JSON.parse(preview.stdout).skipped, []);
    const sent = f.run(['send', '--profile', renamed.name]);
    assert.equal(sent.status, 0, sent.stdout + sent.stderr);
    assert.match(sent.stdout, /Send complete/);
    assert.equal(f.traces().filter(event => event.event === 'launch').length, 7);
  } finally { f.dispose(); }
});

test('a mixed collection skips non-free and in-use profiles while sending to eligible profiles', () => {
  const f = fixture();
  try {
    const paid = createNamedProfile(f.root, 'paid');
    const free = createNamedProfile(f.root, 'free');
    const inUse = createNamedProfile(f.root, 'open');
    mkdirSync(f.logs, { recursive: true });
    writeFileSync(join(f.logs, 'old.jsonl'), JSON.stringify({ time: '2026-01-01T00:00:00Z', event: 'profile-skipped',
      profile: paid.name, reason: 'non-free-account' }));
    const result = f.run(['send', '--seed', 'fixture'], { FIXTURE_IN_USE: JSON.stringify([`brave/${inUse.name}`]) });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /close the dedicated browser/);
    const traces = f.traces();
    assert.equal(traces.filter(event => event.event === 'launch').length, 5);
    assert.ok(traces.filter(event => event.event === 'launch').every(event => event.profile === free.name));
    const records = readdirSync(f.logs).filter(name => name !== 'old.jsonl').flatMap(name =>
      readFileSync(join(f.logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'known-non-free-account' &&
      record.profileId === paid.id));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'in-use' &&
      record.profileId === inUse.id));
    assert.equal(records.filter(record => record.event === 'sending').length, 25);
  } finally { f.dispose(); }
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

test('inspection persists all-workspace eligibility and sync renames retain the skip by identity', () => {
  const f = fixture();
  try {
    const profile = createNamedProfile(f.root, 'temporary');
    const ledger = join(f.directory, 'ledger.csv');
    writeFileSync(ledger, 'kind,value,state\n');
    const sync = f.run(['profiles', 'sync', ledger], { FIXTURE_PLAN: 'mixed' });
    assert.equal(sync.status, 0, sync.stdout + sync.stderr);
    assert.match(sync.stdout, /\(Free\)/, 'personal Free does not imply all workspaces are Free');
    const renamed = { ...profile, name: 'account@example.test', path: join(f.root, 'account@example.test') };
    assert.equal(isKnownNonFree(readSendHistory(f.logs), renamed), true);
    const before = f.traces().length;
    const skipped = f.run(['send', '--profile', renamed.name]);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stdout, /No eligible profiles/);
    assert.equal(f.traces().length, before);
    const unknown = f.run(['profiles', 'check', '--profile', renamed.name], { FIXTURE_PLAN: 'unknown' });
    assert.equal(unknown.status, 0, unknown.stderr);
    assert.equal(isKnownNonFree(readSendHistory(f.logs), renamed), true, 'unknown evidence cannot clear a known paid plan');
  } finally { f.dispose(); }
});
