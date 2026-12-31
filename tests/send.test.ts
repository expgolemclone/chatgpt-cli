import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateSessions } from '../src/prompts/generate.ts';
import { tempRoot } from '../src/storage/files.ts';
import { accountKey } from '../src/storage/history.ts';
import { createNamedProfile } from './fixtures/profiles.ts';
import { acquirePathLock } from '../src/storage/lock.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const sendUrl = new URL('../src/send.ts', import.meta.url).href;

function fixture() {
  const directory = mkdtempSync(join(tempRoot(), 'chatgpt-send-'));
  const localAppData = join(directory, 'localappdata');
  const root = join(localAppData, 'chatgpt-cli', 'edge-profiles');
  const logs = join(localAppData, 'chatgpt-cli', 'logs');
  const trace = join(directory, 'trace.jsonl');
  const preload = join(directory, 'fixture.mjs');
  const edge = `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    globalThis.fixtureClosedProfiles = new Set();
    const trace = (event, data = {}) => appendFileSync(process.env.TRACE, JSON.stringify({ event, ...data }) + '\\n');
    export async function assertStandardUser() {}
    export async function openProfile() { throw new Error('Unexpected manual Edge open'); }
    export async function launchProfile(profile) {
      trace('launch', { profile: profile.name });
      if (process.env.FIXTURE_LAUNCH_FAIL === profile.name) throw new Error('browser did not launch');
      const page = { name: profile.name, url: () => 'about:blank' };
      return { page, onOffer: async text => trace('offer', { profile: profile.name, text }), close: async () => {
        trace('close', { profile: profile.name });
        if (process.env.FIXTURE_CLOSE_FAIL === profile.name) throw new Error('browser did not close');
        globalThis.fixtureClosedProfiles.add(profile.name);
        if (process.env.FIXTURE_CHANGE_ID === profile.name) writeFileSync(join(profile.path, '.chatgpt-cli-id'), '0'.repeat(32));
      } };
    }
  `;
  const processes = `
    export function isProfileRunning(profile) {
      return JSON.parse(process.env.FIXTURE_IN_USE || '[]').includes(profile.name) ||
        (process.env.FIXTURE_IN_USE_AFTER_CLOSE === profile.name && globalThis.fixtureClosedProfiles?.has(profile.name));
    }
  `;
  const chat = `
    import * as access from ${JSON.stringify(new URL('../src/browser/account.ts', import.meta.url).href)};
    import { AccountMismatchError, BusinessAccountError, CanceledWorkspaceError, LoginRequiredError }
      from ${JSON.stringify(new URL('../src/chat.ts', import.meta.url).href)};
    export { AccountMismatchError, BusinessAccountError };
    let timeoutVisits = 0;
    export async function runChat(page, selectPrompts, options) {
      if (process.env.FIXTURE_BLOCKED === page.name) throw new access.CloudflareChallengeError('Cloudflare challenge timed out');
      if (process.env.FIXTURE_RETRY_AT) {
        throw new access.AccessBlockedError({ status: 429, path: '/', retryAt: Number(process.env.FIXTURE_RETRY_AT) });
      }
      if (process.env.FIXTURE_MISMATCH === page.name) throw new AccountMismatchError('account changed',
        JSON.parse(process.env.FIXTURE_INITIAL || 'null'));
      if (process.env.FIXTURE_BUSINESS === page.name) throw new BusinessAccountError('business',
        JSON.parse(process.env.FIXTURE_ACCOUNTS || '{}')[page.name]);
      if (process.env.FIXTURE_LOGOUT === page.name) throw new LoginRequiredError('signed out');
      if (process.env.FIXTURE_CANCELED === page.name) throw new CanceledWorkspaceError('canceled workspace');
      if (process.env.FIXTURE_UNCERTAIN === page.name) throw new Error('sign-in uncertain');
      const accounts = JSON.parse(process.env.FIXTURE_ACCOUNTS || '{}');
      const plans = JSON.parse(process.env.FIXTURE_PLANS || '{}');
      const email = accounts[page.name] || page.name + '@example.test';
      const plan = plans[page.name] || '無料';
      if (process.env.FIXTURE_OFFER) await options.onOffer(email, process.env.FIXTURE_OFFER);
      const reasoning = plan === 'plus' ? 'instant' : undefined;
      let prompts = await selectPrompts(email);
      const timeout = process.env.FIXTURE_TIMEOUT === page.name && ++timeoutVisits === 2;
      if (process.env.FIXTURE_HOLD_FILE) {
        const { existsSync, writeFileSync } = await import('node:fs');
        if (existsSync(process.env.FIXTURE_HOLD_FILE)) writeFileSync(process.env.FIXTURE_SIGNAL_FILE, page.name);
        while (existsSync(process.env.FIXTURE_HOLD_FILE)) await new Promise(resolve => setTimeout(resolve, 25));
      }
      let sessions = 0;
      while (prompts) {
        for (const [turn, prompt] of prompts.entries()) {
          await options.beforeSend?.();
          options.beforeRequest();
          options.onEvent?.('sending', prompt, turn + 1, plan, reasoning);
          if (process.env.FIXTURE_LOGOUT_AFTER_SEND === page.name) throw new LoginRequiredError('signed out');
          options.onEvent?.('sent', prompt, turn + 1, plan, reasoning);
          if (timeout) throw new Error('Assistant answer timed out.');
          if (process.env.FIXTURE_LIMIT === page.name) throw new access.AccountUsageLimitError(email);
          options.onEvent?.('completed', prompt, turn + 1, plan, reasoning);
        }
        if (++sessions === Number(process.env.FIXTURE_CHAT_LIMIT)) return;
        prompts = plan === 'plus' && await options.nextSession();
      }
    }
  `;
  const pacing = `
    import { appendFileSync } from 'node:fs';
    export async function setTimeout(ms) {
      if (process.env.TRACE_PACING) appendFileSync(process.env.TRACE, JSON.stringify({ event: 'pace', ms }) + '\\n');
    }
  `;
  writeFileSync(preload, `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === './browser/chromium.ts' || specifier === './chromium.ts') {
          return { url: 'fixture:edge', shortCircuit: true };
        }
        if (specifier === './browser/processes.ts' || specifier === './processes.ts') return { url: 'fixture:processes', shortCircuit: true };
        if (specifier === './usage/collect.ts') return { url: 'fixture:verify', shortCircuit: true };
        if (specifier === './chat.ts' && context.parentURL === ${JSON.stringify(sendUrl)}) return { url: 'fixture:chat', shortCircuit: true };
        if (specifier === 'node:timers/promises' && context.parentURL === ${JSON.stringify(sendUrl)}) {
          return { url: 'fixture:pacing', shortCircuit: true };
        }
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url === 'fixture:verify') return { format: 'module', shortCircuit: true,
          source: "export async function verifySingleLogin(profile) {return JSON.parse(process.env.FIXTURE_LOGINS || '{}')[profile.name]}" };
        const sources = ${JSON.stringify({ 'fixture:edge': edge, 'fixture:processes': processes, 'fixture:chat': chat, 'fixture:pacing': pacing })};
        return Object.hasOwn(sources, url) ? { format: 'module', source: sources[url], shortCircuit: true } : next(url, context);
      },
    });
  `);
  const run = (args: string[], settings: Record<string, string> = {}) => spawnSync(process.execPath,
    ['--import', pathToFileURL(preload).href, cli, ...args], {
      encoding: 'utf8', timeout: 15_000, env: { ...process.env, LOCALAPPDATA: localAppData, TRACE: trace, ...settings },
    });
  const start = (args: string[], settings: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LOCALAPPDATA: localAppData, TRACE: trace, ...settings },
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
  const traces = (): { event: string; profile?: string; ms?: number; url?: string }[] => existsSync(trace)
    ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const records = (exclude: string[] = []) => readdirSync(logs).filter(name => !exclude.includes(name)).flatMap(name =>
    readFileSync(join(logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
  return { directory, root, logs, trace, run, start, traces, records, dispose: () => rmSync(directory, { recursive: true, force: true }) };
}

async function waitFor(path: string) {
  const deadline = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('after send, rename the verified keeper before deleting a single-login duplicate, including Business', () => {
  const f = fixture();
  try {
    const first = createNamedProfile(f.root, '未ログイン-004');
    const second = createNamedProfile(f.root, '未ログイン-006');
    const account = 'owner@example.test';
    const login = { user: 'same', spaces: ['one', 'two'] };
    const env = {
      FIXTURE_ACCOUNTS: JSON.stringify({ [first.name]: account, [second.name]: account.toUpperCase() }),
      FIXTURE_LOGINS: JSON.stringify({ [first.name]: login, [second.name]: login }),
      FIXTURE_PLANS: JSON.stringify({ [second.name]: 'plus' }), FIXTURE_BUSINESS: first.name,
    };
    assert.equal(f.run(['send', '--dry-run'], env).status, 0);
    assert.ok(existsSync(first.path) && existsSync(second.path));
    for (const other of [null, { ...login, user: 'other' }, { ...login, spaces: ['other'] }]) {
      const checked = f.run(['send'], { ...env,
        FIXTURE_LOGINS: JSON.stringify({ [first.name]: login, [second.name]: other }) });
      assert.match(checked.stderr, /duplicate-not-confirmed/);
      assert.ok(existsSync(first.path) && existsSync(second.path));
      // Recheck the Business profile on each independent run.
      rmSync(f.logs, { recursive: true });
    }
    const result = f.run(['send'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(f.root, account, '.chatgpt-cli-id'), 'utf8').trim(), first.id);
    assert.equal(existsSync(first.path) || existsSync(second.path), false);
    assert.deepEqual(f.records().filter(r => r.event === 'profile-renamed' || r.event === 'profile-deleted')
      .map(r => [r.event, r.profileId]), [['profile-renamed', first.id], ['profile-deleted', second.id]]);
  } finally { f.dispose(); }
});

test('send keeps an existing email-named profile and never overwrites or merges an uncertain directory', () => {
  const f = fixture();
  try {
    const account = 'keeper@example.test';
    const named = createNamedProfile(f.root, account);
    const other = createNamedProfile(f.root, '未ログイン-006');
    const login = { user: 'same', spaces: ['one'] };
    const env = { FIXTURE_ACCOUNTS: JSON.stringify({ [other.name]: account, [account]: account }),
      FIXTURE_LOGINS: JSON.stringify({ [other.name]: login, [account]: login }) };
    const targeted = f.run(['send', '--profile', other.name], env);
    assert.match(targeted.stderr, /name-in-use/);
    assert.ok(existsSync(named.path) && existsSync(other.path));
    const result = f.run(['send'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(named.path, '.chatgpt-cli-id'), 'utf8').trim(), named.id);
    assert.equal(existsSync(other.path), false);
  } finally { f.dispose(); }
});

test('send never submits after a mismatch and reconciles only the same confirmed login after close', () => {
  const f = fixture();
  try {
    const profile = createNamedProfile(f.root, 'old@example.test');
    const email = 'actual@example.test';
    const run = (user: string | null, canceled = false, extra: Record<string, string> = {}) =>
      f.run(['send', '--profile', profile.name], {
        FIXTURE_MISMATCH: profile.name, FIXTURE_INITIAL: JSON.stringify({ email, userId: 'expected', canceled }),
        FIXTURE_LOGINS: JSON.stringify({ [profile.name]: user && { user, spaces: ['one'] } }), ...extra,
      });
    for (const user of [null, 'other']) {
      assert.match(run(user).stderr, /kept, account-mismatch/);
      assert.match(run(user, true).stderr, /kept, account-mismatch/);
      assert.ok(existsSync(profile.path));
    }
    run('expected', true, { FIXTURE_CLOSE_FAIL: profile.name });
    run('expected', true, { FIXTURE_IN_USE_AFTER_CLOSE: profile.name });
    assert.ok(existsSync(profile.path));
    const active = run('expected');
    assert.match(active.stdout, /renamed to actual@example.test/);
    assert.equal(readFileSync(join(f.root, email, '.chatgpt-cli-id'), 'utf8').trim(), profile.id);
    const canceled = createNamedProfile(f.root, profile.name);
    assert.match(run('expected', true).stdout, /reconfirming the login and workspace cancellation/);
    assert.equal(existsSync(canceled.path), false);
    assert.equal(readFileSync(join(f.root, email, '.chatgpt-cli-id'), 'utf8').trim(), profile.id);
    assert.ok(f.records().some(r => r.profileId === canceled.id && r.event === 'profile-deleted' && r.reason === 'canceled-workspace'));
    assert.equal(f.records().some(r => r.event === 'sending'), false);
  } finally { f.dispose(); }
});

test('a server email cannot escape the profile collection or move a busy or replaced profile', () => {
  for (const option of ['invalid', 'FIXTURE_IN_USE_AFTER_CLOSE', 'FIXTURE_CHANGE_ID', 'FIXTURE_CLOSE_FAIL']) {
    const f = fixture();
    try {
      const profile = createNamedProfile(f.root, '未ログイン-001');
      const email = option === 'invalid' ? '../escape@example.test' : 'owner@example.test';
      f.run(['send'], { [option]: profile.name, FIXTURE_ACCOUNTS: JSON.stringify({ [profile.name]: email }) });
      assert.ok(existsSync(profile.path), option);
      assert.equal(existsSync(join(f.root, email)), false);
    } finally { f.dispose(); }
  }
});

test('expired business observations are checked again, and confirmed signed-out profiles are deleted', () => {
  const f = fixture();
  try {
    const business = createNamedProfile(f.root, 'business');
    mkdirSync(f.logs, { recursive: true });
    const oldLog = JSON.stringify({ time: new Date(Date.now() - 24 * 60 * 60_000).toISOString(), event: 'profile-skipped',
      profile: business.name, profileId: business.id, reason: 'business-workspace' }) + '\n';
    writeFileSync(join(f.logs, 'old.jsonl'), oldLog);
    const preview = f.run(['send', '--dry-run', '--seed', 'fixture']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).profiles.map((profile: { name: string }) => profile.name), [business.name]);
    assert.equal(existsSync(business.path), true);
    assert.deepEqual(f.traces(), []);

    const result = f.run(['send'], { FIXTURE_LOGOUT: business.name });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /deleted the signed-out browser profile/);
    assert.equal(existsSync(business.path), false);
    assert.deepEqual(f.traces().map(event => event.event), ['launch', 'close']);
    const records = f.records(['old.jsonl']);
    assert.ok(records.some(record => record.event === 'profile-deleted' && record.reason === 'logged-out'));
    assert.equal(records.some(record => record.event === 'sending'), false);
    assert.equal(readFileSync(join(f.logs, 'old.jsonl'), 'utf8'), oldLog);
  } finally { f.dispose(); }
});

test('send deletes only the canceled workspace profile after close and records a distinct reason', () => {
  const f = fixture();
  try {
    const canceled = createNamedProfile(f.root, 'canceled');
    const active = createNamedProfile(f.root, 'active');
    const result = f.run(['send'], { FIXTURE_CANCELED: canceled.name, FIXTURE_BUSINESS: active.name });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /0 completed, 0 failed, 2 skipped/);
    assert.equal(existsSync(canceled.path), false);
    assert.equal(existsSync(active.path), true);
    const records = f.records();
    assert.deepEqual(records.filter(r => r.event === 'profile-deleted').map(r => [r.profileId, r.reason]),
      [[canceled.id, 'canceled-workspace']]);
    assert.equal(records.some(r => r.event === 'sending'), false);
  } finally { f.dispose(); }
});

test('collection runs avoid repeated visits to recently confirmed Business profiles without authorizing sends from history', () => {
  const f = fixture();
  try {
    const business = createNamedProfile(f.root, 'business');
    const mismatch = createNamedProfile(f.root, 'mismatch');
    const settings = { FIXTURE_BUSINESS: business.name, FIXTURE_MISMATCH: mismatch.name };
    const first = f.run(['send'], settings);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stderr, /skipped because a Business workspace is present/);
    assert.match(first.stderr, /account-mismatch/);
    const preview = f.run(['send', '--dry-run']);
    assert.deepEqual(JSON.parse(preview.stdout).profiles, []);
    const repeated = f.run(['send']);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.deepEqual(f.traces().filter(e => e.event === 'launch').map(e => e.profile), [business.name, mismatch.name]);
    const explicit = f.run(['send', '--profile', business.name], settings);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.match(explicit.stderr, /skipped because a Business workspace is present/);
    assert.equal(f.traces().filter(e => e.event === 'launch').length, 3);
    assert.equal(existsSync(business.path), true);
    assert.equal(f.records().some(record => record.event === 'sending'), false);
  } finally { f.dispose(); }
});

test('offer notices are deduplicated per account for a day without persisting page text', () => {
  const f = fixture();
  try {
    const free = createNamedProfile(f.root, 'free');
    const another = createNamedProfile(f.root, 'other');
    const notices = () => f.traces().filter(entry => entry.event === 'offer');
    const offer = 'Free offer: first month';
    const options = { FIXTURE_OFFER: offer };
    const first = f.run(['send'], options);
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(notices(), [free, another].map(profile => ({ event: 'offer', profile: profile.name, text: offer })));
    assert.ok(f.records().every(record => !JSON.stringify(record).includes(offer)));
    assert.ok(f.records().filter(r => r.event === 'sending').every(r => r.plan === 'free' && !r.reasoning));
    const next = f.run(['send', '--profile', free.name], { FIXTURE_OFFER: offer.toUpperCase() });
    assert.equal(next.status, 0, next.stderr);
    assert.equal(notices().length, 2);
    const renewed = f.run(['send', '--profile', free.name], { FIXTURE_OFFER: '50% off' });
    assert.equal(renewed.status, 0, renewed.stderr);
    assert.equal(notices().length, 3);
    const notifications = f.records().filter(r => r.event === 'offer-notified');
    assert.equal(notifications.length, 3);
    const old = notifications.find(record => record.profileId === another.id);
    const renamed = createNamedProfile(f.root, 'copy');
    const deduped = f.run(['send', '--profile', renamed.name], {
      ...options, FIXTURE_ACCOUNTS: JSON.stringify({ [renamed.name]: 'other@example.test' }),
    });
    assert.equal(deduped.status, 0, deduped.stderr);
    assert.equal(notices().length, 3);
    const lapsed = { ...old, time: new Date(Date.now() - 25 * 60 * 60_000).toISOString() };
    rmSync(f.logs, { recursive: true });
    mkdirSync(f.logs);
    writeFileSync(join(f.logs, 'expired.jsonl'), JSON.stringify(lapsed) + '\n');
    const repeated = f.run(['send', '--profile', another.name], options);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(notices().length, 4);
  } finally { f.dispose(); }
});

test('an access rejection prevents further browser visits across send processes but not previews', () => {
  const f = fixture();
  try {
    const blocked = createNamedProfile(f.root, 'a-blocked');
    const next = createNamedProfile(f.root, 'b-next');
    const first = f.run(['send'], { FIXTURE_BLOCKED: blocked.name });
    assert.equal(first.status, 1);
    assert.match(first.stderr, /Cloudflare challenge timed out/);
    assert.match(first.stdout, /0 completed, 1 failed, 0 skipped, 1 remaining/);
    assert.equal(f.run(['send', '--dry-run']).status, 0);
    for (const args of [['send'], ['send', '--profile', next.name]]) {
      const repeated = f.run(args);
      assert.equal(repeated.status, 1);
      assert.match(repeated.stderr, /until/i);
    }
    assert.deepEqual(f.traces().map(e => e.event), ['launch', 'close']);
    assert.ok(existsSync(blocked.path));
  } finally { f.dispose(); }
});

test('an access block from a concurrent send stops the open session before submission and all later visits', async () => {
  const f = fixture();
  const hold = join(f.directory, 'hold');
  const signal = join(f.directory, 'signal');
  createNamedProfile(f.root, 'a-first');
  const blocked = createNamedProfile(f.root, 'b-blocked');
  createNamedProfile(f.root, 'c-next');
  writeFileSync(hold, '1');
  const first = f.start(['send'], { FIXTURE_HOLD_FILE: hold, FIXTURE_SIGNAL_FILE: signal });
  try {
    await waitFor(signal);
    const retryAt = Date.now() + 2 * 60 * 60_000;
    const second = f.run(['send', '--profile', blocked.name], {
      FIXTURE_RETRY_AT: String(retryAt), FIXTURE_CLOSE_FAIL: blocked.name,
    });
    assert.equal(second.status, 1);
    const state = join(f.root, '.chatgpt-cli-access.json');
    const cooldown = readFileSync(state, 'utf8');
    assert.equal(Date.parse(JSON.parse(cooldown).next_allowed_at), retryAt);
    rmSync(hold);
    assert.equal((await first.done).status, 1);
    assert.equal(readFileSync(state, 'utf8'), cooldown);
    const records = f.records();
    assert.equal(records.filter(r => r.event === 'batch-stopped').length, 2);
    assert.equal(records.filter(r => r.event === 'profile-failed').length, 2);
    assert.equal(records.some(r => r.event === 'sending'), false);
    assert.deepEqual(f.traces().filter(e => e.event === 'launch').map(e => e.profile), ['a-first', blocked.name]);
  } finally {
    rmSync(hold, { force: true });
    await first.done;
    f.dispose();
  }
});

test('a usage limit after acceptance defers only that profile and verified account across runs', () => {
  const f = fixture();
  try {
    const limited = createNamedProfile(f.root, 'a-limited');
    const next = createNamedProfile(f.root, 'b-next');
    const email = 'limited@example.test';
    const settings = { FIXTURE_ACCOUNTS: JSON.stringify({ [limited.name]: email }) };
    const result = f.run(['send'], { ...settings, FIXTURE_LIMIT: limited.name });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /1 completed, 1 failed/);
    const records = f.records();
    assert.equal(records.filter(r => r.event === 'sending' && r.profile === limited.name).length, 1);
    assert.equal(records.filter(r => r.event === 'completed' && r.profile === next.name).length, 25);
    assert.equal(records.some(r => r.event === 'batch-stopped'), false);
    const failure = records.find(r => r.event === 'profile-failed');
    assert.equal(failure.accountId, accountKey(email));
    assert.ok(Date.parse(failure.usageLimitedUntil) > Date.now());
    assert.equal(existsSync(join(f.root, '.chatgpt-cli-access.json')), false);

    const preview = f.run(['send', '--dry-run']);
    assert.deepEqual(JSON.parse(preview.stdout).deferred, [{ name: limited.name, reason: 'usage-limit' }]);
    const repeated = f.run(['send', '--profile', limited.name], settings);
    assert.equal(repeated.status, 1);
    assert.match(repeated.stderr, /until/i);
    assert.equal(f.traces().filter(e => e.event === 'launch' && e.profile === limited.name).length, 1);
    const alias = createNamedProfile(f.root, 'alias');
    const other = f.run(['send', '--profile', alias.name], {
      FIXTURE_ACCOUNTS: JSON.stringify({ [alias.name]: email.toUpperCase() }),
    });
    assert.equal(other.status, 1);
    assert.equal(f.records().some(r => r.event === 'sending' && r.profile === alias.name), false);
    writeFileSync(join(f.logs, 'expired.jsonl'), JSON.stringify({
      ...failure, profileId: next.id, profile: next.name, accountId: accountKey(next.name + '@example.test'),
      time: new Date(Date.now() - 31 * 60_000).toISOString(), usageLimitedUntil: new Date(Date.now() - 60_000).toISOString(),
    }));
    assert.equal(f.run(['send', '--profile', next.name]).status, 0);
  } finally { f.dispose(); }
});

test('a later answer timeout retires one account without replaying its submission or interrupting other sessions', () => {
  const f = fixture();
  try {
    const first = createNamedProfile(f.root, 'a-first');
    const failed = createNamedProfile(f.root, 'b-timeout');
    const last = createNamedProfile(f.root, 'c-last');
    const result = f.run(['send'], { FIXTURE_TIMEOUT: failed.name });
    assert.equal(result.status, 1, result.stderr);
    const records = f.records();
    const sessions = records.filter(r => r.event === 'session-started').map(r => r.profile);
    assert.deepEqual(sessions, [
      first.name, failed.name, last.name, first.name, failed.name, last.name,
      first.name, last.name, first.name, last.name, first.name, last.name,
    ]);
    assert.equal(records.filter(r => r.event === 'sending' && r.profile === failed.name).length, 6);
    assert.deepEqual(records.filter(r => r.event === 'profile-completed').map(r => r.profile), [first.name, last.name]);
    assert.equal(records.at(-1).completed, 2);
    assert.equal(records.at(-1).failed, 1);
    assert.equal(records.at(-1).success, false);
  } finally { f.dispose(); }
});

test('an explicit logout deletes the profile, while uncertain sign-in and launch failures leave the next profile runnable', () => {
  const f = fixture();
  try {
    const signedOut = createNamedProfile(f.root, 'signed-out');
    const explicit = f.run(['send', '--profile', signedOut.name], { FIXTURE_LOGOUT: signedOut.name });
    assert.equal(explicit.status, 1);
    assert.equal(existsSync(signedOut.path), false);

    const uncertain = createNamedProfile(f.root, 'a-uncertain');
    const broken = createNamedProfile(f.root, 'b-broken');
    const next = createNamedProfile(f.root, 'c-next');
    const result = f.run(['send'], { FIXTURE_UNCERTAIN: uncertain.name, FIXTURE_LAUNCH_FAIL: broken.name });
    assert.equal(result.status, 1);
    assert.equal(existsSync(uncertain.path), true);
    assert.equal(existsSync(broken.path), true);
    assert.match(result.stdout, /1 completed, 2 failed/);
    assert.ok(f.records().some(r => r.event === 'profile-completed' && r.profile === next.name));
  } finally { f.dispose(); }
});

test('deletion fails closed when a browser remains open or the profile identity changes', () => {
  for (const mode of ['FIXTURE_CLOSE_FAIL', 'FIXTURE_IN_USE_AFTER_CLOSE', 'FIXTURE_CHANGE_ID']) {
    const f = fixture();
    try {
      const profile = createNamedProfile(f.root, 'signed-out');
      const next = createNamedProfile(f.root, 'z-next');
      const result = f.run(['send'], { FIXTURE_LOGOUT: profile.name, [mode]: profile.name });
      assert.equal(result.status, 1, mode);
      assert.equal(existsSync(profile.path), true, mode);
      assert.doesNotMatch(result.stderr, /deleted the signed-out browser profile/, mode);
      assert.ok(f.records().some(r => r.event === 'profile-completed' && r.profile === next.name), mode);
    } finally { f.dispose(); }
  }
});

test('a confirmed logout after submission deletes only that profile and never retries its prompt', () => {
  const f = fixture();
  try {
    const signedOut = createNamedProfile(f.root, 'a-signed-out');
    const next = createNamedProfile(f.root, 'b-next');
    const result = f.run(['send'], { FIXTURE_LOGOUT_AFTER_SEND: signedOut.name });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /review the result before sending again/i);
    assert.equal(existsSync(signedOut.path), false);
    const records = f.records();
    assert.equal(records.filter(r => r.event === 'sending' && r.profile === signedOut.name).length, 1);
    assert.ok(records.some(r => r.event === 'profile-completed' && r.profile === next.name));
  } finally { f.dispose(); }
});

test('a mixed collection skips business and busy profiles, sends to Plus, and sends only once per verified account', async () => {
  const f = fixture();
  let releaseLocked: (() => Promise<void>) | undefined;
  try {
    const business = createNamedProfile(f.root, 'business');
    const plus = createNamedProfile(f.root, 'plus');
    const duplicate = createNamedProfile(f.root, 'plus-copy');
    const inUse = createNamedProfile(f.root, 'open');
    const locked = createNamedProfile(f.root, 'locked');
    releaseLocked = await acquirePathLock(locked.path);
    mkdirSync(f.logs, { recursive: true });
    writeFileSync(join(f.logs, 'old.jsonl'), JSON.stringify({ time: '2026-01-01T00:00:00Z', event: 'profile-skipped',
      profile: business.name, reason: 'business-workspace' }));
    const result = f.run(['send', '--seed', 'fixture'], {
      FIXTURE_BUSINESS: business.name, FIXTURE_IN_USE: JSON.stringify([inUse.name]),
      FIXTURE_ACCOUNTS: JSON.stringify({ [plus.name]: 'same@example.test', [duplicate.name]: 'same@example.test' }),
      FIXTURE_PLANS: JSON.stringify({ [plus.name]: 'plus', [duplicate.name]: 'plus' }), FIXTURE_CHAT_LIMIT: '2',
      TRACE_PACING: '1',
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /close the dedicated browser/);
    const expected = generateSessions(accountKey('same@example.test'), 'fixture');
    const traces = f.traces();
    const paces = traces.filter(event => event.event === 'pace').map(event => event.ms ?? 0);
    assert.ok(paces.some(ms => ms >= 2_000 && ms <= 5_000), 'initial landing pause should occur');
    assert.ok(paces.some(ms => ms >= 30_000), 'inter-send/visit spacing should be at least 30 seconds');
    assert.ok(paces.some(ms => ms >= 3_000 && ms <= 7_000), 'post-session pause should occur before closing Edge');
    // After the duplicate drops out, the new-chat control is available for just two sessions per visit.
    assert.equal(traces.filter(event => event.event === 'launch' && event.profile === plus.name).length, 3);
    assert.equal(traces.filter(event => event.event === 'launch' && event.profile === business.name).length, 1);
    assert.equal(traces.filter(event => event.event === 'launch' && event.profile === locked.name).length, 0);
    const records = f.records(['old.jsonl']);
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'business-workspace' &&
      record.profileId === business.id));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'in-use' &&
      record.profileId === inUse.id));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'in-use' &&
      record.profileId === locked.id));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'duplicate-account' &&
      record.profileId === duplicate.id));
    const sent = records.filter(record => record.event === 'sending');
    assert.deepEqual(sent.map(record => [record.session, record.round, record.promptId]),
      expected.flatMap((session, s) => session.map((prompt, r) => [s + 1, r + 1, prompt.id])));
    assert.ok(sent.every(record => record.profileId === plus.id && record.plan === 'plus' && record.reasoning === 'instant'));
  } finally {
    await releaseLocked?.();
    f.dispose();
  }
});

test('overlapping sends partition accounts even when one command finishes before the other reaches them', async () => {
  const f = fixture();
  let releaseExplicit: (() => Promise<void>) | undefined;
  try {
    const freeA = createNamedProfile(f.root, 'a-free');
    const freeB = createNamedProfile(f.root, 'b-free');
    const duplicate = createNamedProfile(f.root, 'c-dup');
    const removed = createNamedProfile(f.root, 'd-removed');
    const accounts = JSON.stringify({
      [freeA.name]: 'same@example.test',
      [freeB.name]: 'other@example.test',
      [duplicate.name]: 'same@example.test',
    });
    const holdA = join(f.directory, 'hold-a');
    const sigA = join(f.directory, 'sig-a');
    writeFileSync(holdA, '1');
    const first = f.start(['send', '--seed', 'first'], {
      FIXTURE_ACCOUNTS: accounts, FIXTURE_HOLD_FILE: holdA, FIXTURE_SIGNAL_FILE: sigA, FIXTURE_OFFER: 'Free trial',
    });
    await waitFor(sigA);

    const explicitLocked = f.run(['send', '--profile', freeA.name], { FIXTURE_ACCOUNTS: accounts });
    const explicitDuplicate = f.run(['send', '--profile', duplicate.name], { FIXTURE_ACCOUNTS: accounts });
    rmSync(removed.path, { recursive: true, force: true });

    // B finishes and releases both locks while the first command is still on A.
    const secondResult = f.run(['send', '--seed', 'second'], { FIXTURE_ACCOUNTS: accounts, FIXTURE_OFFER: 'Free trial' });
    rmSync(holdA);
    const firstResult = await first.done;
    assert.equal(firstResult.status, 0, firstResult.stdout + firstResult.stderr);
    assert.equal(secondResult.status, 0, secondResult.stdout + secondResult.stderr);
    assert.equal(explicitLocked.status, 1, explicitLocked.stdout + explicitLocked.stderr);
    assert.equal(explicitDuplicate.status, 1, explicitDuplicate.stdout + explicitDuplicate.stderr);
    assert.match(explicitDuplicate.stderr, /duplicate-account/);

    const records = f.records();
    const sent = records.filter(record => record.event === 'sending');
    assert.equal(sent.length, 50);
    assert.deepEqual(f.traces().filter(e => e.event === 'offer').map(e => e.profile), [freeA.name, freeB.name]);
    assert.equal(sent.filter(record => record.profile === freeA.name).length, 25);
    assert.equal(sent.filter(record => record.profile === freeB.name).length, 25);
    assert.ok(sent.every(record => record.plan === 'free'));
    for (const profile of [freeB, duplicate]) {
      assert.ok(records.some(record => record.event === 'profile-skipped' && record.profile === profile.name &&
        record.reason === 'duplicate-account'));
    }
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.profile === removed.name &&
      record.reason === 'missing'));

    releaseExplicit = await acquirePathLock(freeA.path);
    const previous = readdirSync(f.logs);
    const partial = f.run(['send', '--seed', 'first'], { FIXTURE_ACCOUNTS: accounts });
    assert.equal(partial.status, 0, partial.stdout + partial.stderr);
    const next = f.records(previous);
    const priorIds = new Set(sent.filter(record => record.profile === freeA.name).map(record => record.promptId));
    const rotated = next.filter(record => record.event === 'sending' && record.profile === duplicate.name);
    assert.equal(rotated.length, 25);
    assert.ok(rotated.every(record => !priorIds.has(record.promptId)), 'verified history follows the account across profiles');
    assert.ok(next.some(record => record.event === 'profile-completed' && record.profile === freeB.name));
  } finally {
    await releaseExplicit?.();
    f.dispose();
  }
});

