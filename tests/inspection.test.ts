import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isAllowedOrigin, isLoginUrl, parseIdentity, parsePlan, type Account } from '../src/browser/account.ts';
import { checkAccessCooldown, claimAccess, classifyProfile, deferAccess } from '../src/browser/inspect.ts';
import { createProfile, listProfiles } from '../src/browser/profiles.ts';

const identity = { status: 200, settled: true, validJson: true, email: 'a@example.test' } as const;
const plan = { status: 200, settled: true, personal: 'plus', sending: 'eligible' } as const;

test('sending distinguishes the selected personal Plus workspace from Business membership', () => {
  assert.deepEqual(parseIdentity({ email: 'a@example.test', accessToken: 'SECRET' }), { validJson: true, email: 'a@example.test' });
  for (const value of [null, [], 'invalid', { email: '' }, { email: 'invalid' }]) assert.equal(parseIdentity(value).email, null);
  for (const [type, structure, active, personal] of [
    ['free', 'personal', false, '無料'], ['plus', 'personal', false, 'plus'],
    ['pro', 'personal', false, '不明'], ['plus', 'workspace', false, '不明'], ['plus', 'personal', true, '不明'],
  ]) {
    const account = { structure, is_deactivated: active, plan_type: type };
    assert.equal(parsePlan({ accounts: { default: { account } } }).personal, personal);
  }
  assert.deepEqual(parsePlan({ accounts: {
    default: { account: { structure: 'personal', is_deactivated: false, plan_type: 'plus' } },
  } }), { personal: 'plus', sending: 'eligible' });
  assert.deepEqual(parsePlan({ accounts: {
    default: { account: { structure: 'personal', is_deactivated: false, plan_type: 'free' } },
    work: { account: { structure: 'workspace', is_deactivated: false, plan_type: 'team' } },
  } }), { personal: '無料', sending: 'business' });
  const mixed = { accounts: {
    default: { account: { account_id: 'home', structure: 'personal', is_deactivated: false, plan_type: 'plus' } },
    work: { account: { account_id: 'work', structure: 'workspace', is_deactivated: false, plan_type: 'team' } },
  } };
  assert.deepEqual(parsePlan(mixed, 'home'), { personal: 'plus', sending: 'confirm-plus' });
  for (const id of ['work', 'other', undefined]) {
    assert.deepEqual(parsePlan(mixed, id), { personal: 'plus', sending: 'business' });
  }
  assert.deepEqual(parsePlan({ accounts: {
    default: { account: { structure: 'personal', is_deactivated: false, plan_type: 'free' } },
    oldWork: { account: { structure: 'workspace', is_deactivated: true, plan_type: 'team' } },
  } }), { personal: '無料', sending: 'eligible' });
  assert.deepEqual(parsePlan({ accounts: { default: { account: { plan_type: 'free' } }, other: {} } }),
    { personal: '不明', sending: 'unknown' });
});

test('inspection requires current native identity and never infers login or plan from directory names', () => {
  assert.equal(classifyProfile({ identity, plan }, false).state, 'plus');
  assert.equal(classifyProfile({ identity, plan }, false, 'A@EXAMPLE.TEST').status, 'logged_in');
  assert.equal(classifyProfile({ identity, plan }, false, 'other@example.test').reason, 'account_mismatch');
  assert.equal(classifyProfile({ identity }, false).state, '不明');
  assert.equal(classifyProfile({ identity, plan: { ...plan, settled: false } }, false).state, '不明');
  assert.equal(classifyProfile({ identity }, true).status, 'unknown');
  assert.equal(classifyProfile({}, true).status, 'logged_out');
  assert.equal(classifyProfile({ plan }, true).status, 'unknown');
  assert.equal(classifyProfile({ identity: { ...identity, status: 401, validJson: false, email: null } }, true).status, 'logged_out');
  assert.equal(classifyProfile({ identity: { ...identity, status: null, settled: false, email: null } }, true).status, 'unknown');
  assert.equal(classifyProfile({}, false).status, 'unknown');
  for (const status of [403, 429, 500]) {
    assert.equal(classifyProfile({ identity: { ...identity, status, validJson: false, email: null } }, true).status, 'unknown');
  }
  for (const status of [403, 429]) {
    const account: Account = { identity, plan, block: { status, path: '/backend-api/me' } };
    assert.equal(classifyProfile(account, true).reason, `http_${status}`);
  }
});

test('login routes and allowed origins recognize ChatGPT and OpenAI auth pages without permitting third parties', () => {
  const origin = 'https://chatgpt.com';
  for (const url of [
    'https://chatgpt.com/auth/login?next=%2Fsettings%2Faccount',
    'https://chatgpt.com/auth/login/',
    'https://auth.openai.com/log-in',
    'https://auth.openai.com/log-in-or-create-account',
    'https://auth.openai.com/u/login/identifier',
    'https://auth0.openai.com/u/login',
  ]) {
    assert.equal(isAllowedOrigin(url, origin), true, url);
    assert.equal(isLoginUrl(url, origin), true, url);
  }
  for (const url of [
    'https://chatgpt.com/',
    'https://chatgpt.com/settings/account',
    'https://auth.openai.com/authorize?client_id=test',
  ]) {
    assert.equal(isAllowedOrigin(url, origin), true, url);
    assert.equal(isLoginUrl(url, origin), false, url);
  }
  for (const url of [
    'https://evil.invalid/auth/login',
    'https://auth.openai.com.evil.invalid/log-in',
    'about:blank',
    'not-a-url',
  ]) {
    assert.equal(isAllowedOrigin(url, origin), false, url);
    assert.equal(isLoginUrl(url, origin), false, url);
  }
  assert.equal(isAllowedOrigin('https://auth.openai.com/log-in', 'http://127.0.0.1:8080'), false);
  assert.equal(isLoginUrl('http://127.0.0.1:8080/auth/login', 'http://127.0.0.1:8080'), true);
});

test('profile collection discovers only owned direct profiles and creates complete fresh identities', () => {
  const temporary = mkdtempSync('C:/dev/tmp/gpt-collection-');
  try {
    const root = join(temporary, 'profiles');
    assert.deepEqual(listProfiles(root), []);
    assert.equal(existsSync(root), false);
    const first = createProfile(root);
    writeFileSync(join(first.path, 'cookies.txt'), 'existing data');
    const second = createProfile(root);
    assert.equal(first.name, '未ログイン-001');
    assert.equal(second.name, '未ログイン-002');
    assert.notEqual(first.id, second.id);
    assert.equal(readFileSync(join(first.path, '.gpt-usage-id'), 'utf8'), first.id);
    mkdirSync(join(root, 'archive'));
    writeFileSync(join(root, 'archive', '.gpt-usage-id'), 'invalid archive identity');
    mkdirSync(join(root, 'unmarked'));
    writeFileSync(join(root, '未ログイン-003'), 'occupied file');
    assert.equal(createProfile(root).name, '未ログイン-004');
    assert.equal(listProfiles(root).length, 3);
    assert.equal(readFileSync(join(first.path, 'cookies.txt'), 'utf8'), 'existing data');
    const otherPC = createProfile(join(temporary, 'other-pc'));
    assert.notEqual(otherPC.id, first.id);
    const outside = join(temporary, 'outside');
    mkdirSync(outside);
    const link = join(root, 'linked');
    symlinkSync(outside, link, 'junction');
    assert.throws(() => listProfiles(root), /unlinked/);
    rmSync(link);
    writeFileSync(join(second.path, '.gpt-usage-id'), first.id!);
    assert.throws(() => listProfiles(root), /Duplicate/);
    writeFileSync(join(second.path, '.gpt-usage-id'), 'invalid');
    assert.throws(() => listProfiles(root), /Invalid/);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('inspection cooldown persists across processes and cannot be bypassed by invalid metadata', () => {
  const temporary = mkdtempSync('C:/dev/tmp/gpt-cooldown-');
  try {
    const now = Date.now();
    claimAccess(temporary, now);
    assert.throws(() => claimAccess(temporary, now + 4 * 60_000), /access_cooldown/);
    claimAccess(temporary, now + 5 * 60_000);
    deferAccess(temporary);
    assert.throws(() => checkAccessCooldown(temporary, now + 29 * 60_000), /access_cooldown/);
    const retryAt = now + 2 * 60 * 60_000;
    deferAccess(temporary, retryAt);
    deferAccess(temporary);
    assert.throws(() => checkAccessCooldown(temporary, retryAt - 1), /access_cooldown/);
    checkAccessCooldown(temporary, retryAt);
    writeFileSync(join(temporary, '.gpt-usage-access.json'), '{}');
    assert.throws(() => claimAccess(temporary, now), /access_state_invalid/);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

