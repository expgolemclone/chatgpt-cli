import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { derivePersona } from '../src/prompts/personas.ts';
import { accountKey } from '../src/storage/history.ts';
import { createNamedProfile } from './fixtures/profiles.ts';
import { acquirePathLock } from '../src/storage/lock.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const sendUrl = new URL('../src/send.ts', import.meta.url).href;
const entropyUrl = new URL('../src/prompts/entropy.ts', import.meta.url).href;

function fixture() {
  const directory = mkdtempSync('C:/dev/tmp/chatgpt-send-');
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
      const page = { name: profile.name, url: () => 'about:blank' };
      return { page, close: async () => {
        trace('close', { profile: profile.name });
        if (process.env.FIXTURE_CLOSE_FAIL === profile.name) throw new Error('browser did not close');
        globalThis.fixtureClosedProfiles.add(profile.name);
        if (process.env.FIXTURE_CHANGE_ID === profile.name) writeFileSync(join(profile.path, '.gpt-usage-id'), '0'.repeat(32));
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
    import { CloudflareChallengeError } from ${JSON.stringify(new URL('../src/browser/account.ts', import.meta.url).href)};
    export class AccountMismatchError extends Error {}
    export class LoginRequiredError extends Error {}
    export class BusinessAccountError extends Error {}
    export async function runChat(page, session, options) {
      if (process.env.FIXTURE_BLOCKED === page.name) throw new CloudflareChallengeError('Cloudflare challenge timed out');
      if (process.env.FIXTURE_MISMATCH === page.name) throw new AccountMismatchError('account changed');
      if (process.env.FIXTURE_BUSINESS === page.name) throw new BusinessAccountError('business');
      if (process.env.FIXTURE_LOGOUT === page.name) throw new LoginRequiredError('signed out');
      if (process.env.FIXTURE_UNCERTAIN === page.name) throw new Error('sign-in uncertain');
      const accounts = JSON.parse(process.env.FIXTURE_ACCOUNTS || '{}');
      const plans = JSON.parse(process.env.FIXTURE_PLANS || '{}');
      const email = accounts[page.name] || page.name + '@example.test';
      await options.onAccount?.(email, plans[page.name] || '無料');
      if (process.env.FIXTURE_HOLD_FILE) {
        const { existsSync, writeFileSync } = await import('node:fs');
        if (existsSync(process.env.FIXTURE_HOLD_FILE)) writeFileSync(process.env.FIXTURE_SIGNAL_FILE, page.name);
        while (existsSync(process.env.FIXTURE_HOLD_FILE)) await new Promise(resolve => setTimeout(resolve, 25));
      }
      let lastReply;
      for (let turn = 0; ; turn++) {
        const prompt = await session.nextTurn(turn, lastReply);
        if (!prompt) break;
        if (process.env.FIXTURE_LOGOUT_AFTER_SEND === page.name) {
          options.onEvent?.('sending', prompt, turn + 1);
          throw new LoginRequiredError('signed out');
        }
        options.onEvent?.('sending', prompt, turn + 1);
        options.onEvent?.('sent', prompt, turn + 1);
        lastReply = {
          text: '1. 境界条件で静かに崩れます。一長一短の設計です。\\n\`\`\`ts\\nfunction strangeGate(x: number) { return x === 0 ? 1 : x; }\\n\`\`\`',
          codeBlocks: [{ language: 'ts', code: 'function strangeGate(x: number) { return x === 0 ? 1 : x; }' }],
          hasImage: Boolean(prompt.isImage),
        };
        options.onEvent?.('completed', prompt, turn + 1);
      }
    }
  `;
  const entropy = `
    export { appendMeme, createMeme, maxMemeGeneration, readMemes } from ${JSON.stringify(entropyUrl)};
    export async function fetchWikiSeeds(count) {
      return Array.from({ length: count }, (_, i) => ({
        id: 'wiki-ja-' + (i + 1),
        lang: 'ja',
        title: '架空概念' + (i + 1),
        summary: '検証用の異物概念' + (i + 1) + 'の説明文であり、境界条件と物理構造の特徴を持つ。',
      }));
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
        if (specifier === './prompts/entropy.ts' && context.parentURL === ${JSON.stringify(sendUrl)}) return { url: 'fixture:entropy', shortCircuit: true };
        if (specifier === 'node:timers/promises' && context.parentURL === ${JSON.stringify(sendUrl)}) return { url: 'fixture:pacing', shortCircuit: true };
        return next(specifier, context);
      },
      load(url, context, next) {
        const sources = ${JSON.stringify({ 'fixture:edge': edge, 'fixture:processes': processes, 'fixture:chat': chat, 'fixture:entropy': entropy, 'fixture:pacing': pacing })};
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
  const traces = (): { event: string; profile?: string }[] => existsSync(trace)
    ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { directory, root, logs, trace, run, start, traces, dispose: () => rmSync(directory, { recursive: true, force: true }) };
}

test('expired business observations are checked again, and confirmed signed-out profiles are deleted', () => {
  const f = fixture();
  try {
    const business = createNamedProfile(f.root, 'business');
    mkdirSync(f.logs, { recursive: true });
    const oldLog = JSON.stringify({ time: new Date(Date.now() - 24 * 60 * 60_000).toISOString(), event: 'profile-skipped',
      profile: business.name, profileId: business.id, reason: 'business-account' }) + '\n';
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
    const records = readdirSync(f.logs).filter(name => name !== 'old.jsonl').flatMap(name =>
      readFileSync(join(f.logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    assert.ok(records.some(record => record.event === 'profile-deleted' && record.reason === 'logged-out'));
    assert.equal(records.some(record => record.event === 'sending'), false);
    assert.equal(readFileSync(join(f.logs, 'old.jsonl'), 'utf8'), oldLog);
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
    assert.match(first.stderr, /skipped because the account has a Business workspace/);
    assert.match(first.stderr, /account-mismatch/);
    const preview = f.run(['send', '--dry-run']);
    assert.deepEqual(JSON.parse(preview.stdout).profiles, []);
    const repeated = f.run(['send']);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.deepEqual(f.traces().filter(e => e.event === 'launch').map(e => e.profile), [business.name, mismatch.name]);
    const explicit = f.run(['send', '--profile', business.name], settings);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.match(explicit.stderr, /skipped because the account has a Business workspace/);
    assert.equal(f.traces().filter(e => e.event === 'launch').length, 3);
    assert.equal(existsSync(business.path), true);
    const records = readdirSync(f.logs).flatMap(name =>
      readFileSync(join(f.logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    assert.equal(records.some(record => record.event === 'sending'), false);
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
      profile: business.name, reason: 'business-account' }));
    const result = f.run(['send', '--seed', 'fixture'], {
      FIXTURE_BUSINESS: business.name, FIXTURE_IN_USE: JSON.stringify([inUse.name]),
      FIXTURE_ACCOUNTS: JSON.stringify({ [plus.name]: 'same@example.test', [duplicate.name]: 'same@example.test' }),
      FIXTURE_PLANS: JSON.stringify({ [plus.name]: 'plus', [duplicate.name]: 'plus' }),
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /close the dedicated browser/);
    const expectedPersona = derivePersona(accountKey('same@example.test'));
    const expectedTurns = expectedPersona.sessionTurns.reduce((sum, n) => sum + n, 0);
    const traces = f.traces();
    assert.equal(traces.filter(event => event.event === 'launch' && event.profile === plus.name).length,
      expectedPersona.sessionTurns.length);
    assert.equal(traces.filter(event => event.event === 'launch' && event.profile === business.name).length, 1);
    assert.equal(traces.filter(event => event.event === 'launch' && event.profile === locked.name).length, 0);
    const records = readdirSync(f.logs).filter(name => name !== 'old.jsonl').flatMap(name =>
      readFileSync(join(f.logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'business-account' &&
      record.profileId === business.id));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'in-use' &&
      record.profileId === inUse.id));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'in-use' &&
      record.profileId === locked.id));
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.reason === 'duplicate-account' &&
      record.profileId === duplicate.id));
    const sent = records.filter(record => record.event === 'sending');
    assert.equal(sent.length, expectedTurns);
    assert.ok(sent.every(record => record.profileId === plus.id && record.plan === 'plus'));
    assert.ok(records.some(record => record.event === 'meme-stored'));
    assert.equal(existsSync(join(f.directory, 'localappdata', 'chatgpt-cli', 'memes.jsonl')), true);
  } finally {
    await releaseLocked?.();
    f.dispose();
  }
});

test('overlapping sends partition accounts even when one command finishes before the other reaches them', async () => {
  const f = fixture();
  const waitFor = async (path: string) => {
    const deadline = Date.now() + 10_000;
    while (!existsSync(path)) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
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
      FIXTURE_ACCOUNTS: accounts, FIXTURE_HOLD_FILE: holdA, FIXTURE_SIGNAL_FILE: sigA,
    });
    await waitFor(sigA);

    const explicitLocked = f.run(['send', '--profile', freeA.name], { FIXTURE_ACCOUNTS: accounts });
    const explicitDuplicate = f.run(['send', '--profile', duplicate.name], { FIXTURE_ACCOUNTS: accounts });
    rmSync(removed.path, { recursive: true, force: true });

    // B finishes and releases both locks while the first command is still on A.
    const secondResult = f.run(['send', '--seed', 'second'], { FIXTURE_ACCOUNTS: accounts });
    rmSync(holdA);
    const firstResult = await first.done;
    assert.equal(firstResult.status, 0, firstResult.stdout + firstResult.stderr);
    assert.equal(secondResult.status, 0, secondResult.stdout + secondResult.stderr);
    assert.equal(explicitLocked.status, 1, explicitLocked.stdout + explicitLocked.stderr);
    assert.equal(explicitDuplicate.status, 1, explicitDuplicate.stdout + explicitDuplicate.stderr);
    assert.match(explicitDuplicate.stderr, /duplicate-account/);

    const personaA = derivePersona(accountKey('same@example.test'));
    const personaB = derivePersona(accountKey('other@example.test'));
    const turnsA = personaA.sessionTurns.reduce((sum, n) => sum + n, 0);
    const turnsB = personaB.sessionTurns.reduce((sum, n) => sum + n, 0);
    const records = readdirSync(f.logs).flatMap(name =>
      readFileSync(join(f.logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    const sent = records.filter(record => record.event === 'sending');
    assert.equal(sent.length, turnsA + turnsB);
    assert.equal(sent.filter(record => record.profile === freeA.name).length, turnsA);
    assert.equal(sent.filter(record => record.profile === freeB.name).length, turnsB);
    assert.equal(sent.some(record => record.profile === duplicate.name), false);
    for (const profile of [freeB, duplicate]) {
      assert.ok(records.some(record => record.event === 'profile-skipped' && record.profile === profile.name &&
        record.reason === 'duplicate-account'));
    }
    assert.ok(records.some(record => record.event === 'profile-skipped' && record.profile === removed.name &&
      record.reason === 'missing'));

    releaseExplicit = await acquirePathLock(freeA.path);
    const partial = f.run(['send', '--seed', 'third'], { FIXTURE_ACCOUNTS: accounts });
    assert.equal(partial.status, 0, partial.stdout + partial.stderr);
    assert.match(partial.stderr, new RegExp(`b-free: session ${personaB.sessionTurns.length}/${personaB.sessionTurns.length}`),
      'a later, independent batch may send again');
  } finally {
    await releaseExplicit?.();
    f.dispose();
  }
});

