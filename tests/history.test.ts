import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { accountKey, isKnownNonFree, promptHistoryFor, promptHistoryForAccount, readSendHistory, recordProfilePlan } from '../src/storage/history.ts';
import { createNamedProfile } from './fixtures/profiles.ts';

const fixtureProfile = { name: 'fixture@example.test', id: 'a'.repeat(32), path: 'C:/fixture', browser: 'brave' as const };
const line = (event: string, time: string, promptId?: string) =>
  JSON.stringify({ event, time, promptId, profile: fixtureProfile.name });

test('history uses latest attempted sends, including failures and uncertain outcomes', () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-prompt-history-');
  try {
    const logs = join(temporary, 'logs');
    assert.deepEqual([...promptHistoryFor(readSendHistory(logs), fixtureProfile)], []);
    mkdirSync(logs);
    const first = [
      line('started', '2026-01-01T00:00:00.000Z'),
      line('sending', '2026-01-01T00:00:01.000Z', 'image-first'),
      line('sent', '2026-01-01T00:00:02.000Z', 'image-first'),
      line('sending', '2026-01-01T00:00:03.000Z', 'codex-uncertain'),
      line('profile-failed', '2026-01-01T00:00:04.000Z'),
      line('sent', '2026-01-01T00:00:05.000Z', 'sent-without-attempt'),
      line('planned', '2026-01-01T00:00:06.000Z', 'planned-only'),
    ].join('\n') + '\n';
    const second = [
      line('sending', '2026-01-02T00:00:01.000Z', 'image-first'),
      line('sending', '2025-12-31T00:00:01.000Z', 'image-first'),
    ].join('\n') + '\n';
    writeFileSync(join(logs, 'a.jsonl'), first);
    writeFileSync(join(logs, 'b.jsonl'), second);
    writeFileSync(join(logs, 'ignored.txt'), 'not JSON');
    assert.deepEqual(promptHistoryFor(readSendHistory(logs), fixtureProfile), new Map([
      ['image-first', Date.parse('2026-01-02T00:00:01.000Z')],
      ['codex-uncertain', Date.parse('2026-01-01T00:00:03.000Z')],
    ]));
    assert.equal(readFileSync(join(logs, 'a.jsonl'), 'utf8'), first);
    assert.equal(readFileSync(join(logs, 'b.jsonl'), 'utf8'), second);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('malformed logs and invalid sending events fail instead of silently losing history', () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-prompt-history-invalid-');
  try {
    const file = join(temporary, 'broken.jsonl');
    for (const contents of ['{', line('sending', 'bad time', 'id'),
      line('sending', '2026-01-01T00:00:00.000Z'), line('sending', '2026-01-01T00:00:00.000Z', '')]) {
      writeFileSync(file, contents);
      assert.throws(() => readSendHistory(temporary), /Invalid (prompt log|sending event)/);
      assert.equal(readFileSync(file, 'utf8'), contents);
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('plan history uses the latest evidence, including legacy names and stable profile identities', () => {
  const directory = mkdtempSync('C:/dev/tmp/chatgpt-plan-history-');
  const profile = (name: string, id: string) => ({ name, id: id.repeat(32), path: join(directory, name), browser: 'brave' as const });
  const legacy = profile('Legacy@example.test', 'a');
  const renamed = profile('renamed@example.test', 'b');
  const replaced = profile('old-name@example.test', 'c');
  const refreshed = profile('refreshed@example.test', 'd');
  const tied = profile('tie@example.test', 'e');
  const sentLater = profile('sent-later@example.test', 'f');
  const event = (time: string, fields: Record<string, unknown>) => JSON.stringify({ time, ...fields });
  try {
    writeFileSync(join(directory, 'z.jsonl'), [
      event('2026-01-02T00:00:00Z', { event: 'profile-skipped', reason: 'non-free-account', profile: 'legacy@example.test' }),
      event('2026-01-02T00:00:00Z', { event: 'profile-skipped', reason: 'non-free-account', profile: 'old-name@example.test', profileId: renamed.id }),
      event('2026-01-01T00:00:00Z', { event: 'profile-skipped', reason: 'non-free-account', profile: refreshed.name }),
      event('2026-01-02T00:00:00Z', { event: 'profile-plan', plan: 'free', profile: tied.name, profileId: tied.id }),
      event('2026-01-01T00:00:00Z', { event: 'profile-skipped', reason: 'non-free-account', profile: sentLater.name }),
      event('2026-01-03T00:00:00Z', { event: 'profile-skipped', reason: 'known-non-free-account', profile: refreshed.name }),
    ].join('\n'));
    writeFileSync(join(directory, 'a.jsonl'), [
      event('2026-01-03T00:00:00Z', { event: 'sending', promptId: 'previous-send', profile: sentLater.name }),
      event('2026-01-02T00:00:00Z', { event: 'profile-plan', plan: 'free', profile: refreshed.name, profileId: refreshed.id }),
      event('2026-01-01T00:00:00Z', { event: 'profile-plan', plan: 'free', profile: renamed.name, profileId: renamed.id }),
      event('2026-01-02T00:00:00Z', { event: 'profile-plan', plan: 'non-free', profile: tied.name, profileId: tied.id }),
    ].join('\n'));
    const history = readSendHistory(directory);
    assert.equal(isKnownNonFree(history, legacy), true, 'legacy names are case-insensitive');
    assert.equal(isKnownNonFree(history, renamed), true, 'identity survives renaming');
    assert.equal(isKnownNonFree(history, replaced), false, 'another identity cannot inherit new-format history by name');
    assert.equal(isKnownNonFree(history, refreshed), false, 'a later confirmed free inspection clears older evidence');
    assert.equal(isKnownNonFree(history, tied), true, 'conflicting evidence at the same instant is conservative');
    assert.equal(isKnownNonFree(history, sentLater), true, 'old sends do not prove the plan was Free');
    assert.equal(promptHistoryFor(history, sentLater).get('previous-send'), Date.parse('2026-01-03T00:00:00Z'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('confirmed inspection plans are recorded by identity and can refresh old skips', async () => {
  const directory = mkdtempSync('C:/dev/tmp/chatgpt-plan-refresh-');
  try {
    const root = join(directory, 'profiles');
    const profile = createNamedProfile(root, 'before@example.test');
    const logs = join(directory, 'logs');
    recordProfilePlan(profile, 'non-free');
    assert.equal(isKnownNonFree(readSendHistory(logs), profile), true);
    const renamed = { ...profile, name: 'after@example.test', path: join(root, 'after@example.test') };
    renameSync(profile.path, renamed.path);
    assert.equal(isKnownNonFree(readSendHistory(logs), renamed), true);
    await new Promise(resolve => setTimeout(resolve, 5));
    recordProfilePlan(renamed, 'free');
    assert.equal(isKnownNonFree(readSendHistory(logs), renamed), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('prompt history is isolated by identity and imports only matching legacy names', () => {
  const directory = mkdtempSync('C:/dev/tmp/chatgpt-prompt-identities-');
  const first = { name: 'renamed@example.test', id: 'a'.repeat(32), path: join(directory, 'renamed'), browser: 'brave' as const };
  const second = { name: 'other@example.test', id: 'b'.repeat(32), path: join(directory, 'other'), browser: 'brave' as const };
  const event = (fields: Record<string, unknown>) => JSON.stringify({ event: 'sending', time: '2026-01-01T00:00:00Z', ...fields });
  try {
    writeFileSync(join(directory, 'history.jsonl'), [
      event({ profile: 'old@example.test', profileId: first.id, promptId: 'first' }),
      event({ profile: second.name, profileId: second.id, promptId: 'second' }),
      event({ profile: 'RENAMED@example.test', promptId: 'legacy' }),
      event({ profile: 'unknown@example.test', promptId: 'unmatched' }),
      event({ promptId: 'unidentified' }),
    ].join('\n'));
    const history = readSendHistory(directory);
    assert.deepEqual(new Set(promptHistoryFor(history, first).keys()), new Set(['first', 'legacy']));
    assert.deepEqual(new Set(promptHistoryFor(history, second).keys()), new Set(['second']));
    const replacement = { ...first, id: 'c'.repeat(32), name: 'different@example.test' };
    assert.equal(promptHistoryFor(history, replacement).size, 0);
    writeFileSync(join(directory, 'history.jsonl'), event({ profile: first.name, profileId: 'invalid', promptId: 'x' }));
    assert.throws(() => readSendHistory(directory), /Invalid sending event/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('verified account history is shared across browsers without guessing unnamed legacy profiles', () => {
  const directory = mkdtempSync('C:/dev/tmp/chatgpt-account-history-');
  const email = 'same@example.test';
  const unnamed = { name: 'temporary', id: 'a'.repeat(32), path: join(directory, 'temporary'), browser: 'edge' as const };
  const named = { ...unnamed, name: email, browser: 'brave' as const };
  const event = (fields: Record<string, unknown>) => JSON.stringify({ time: '2026-01-01T00:00:00Z', ...fields });
  try {
    writeFileSync(join(directory, 'history.jsonl'), [
      event({ event: 'sending', profile: unnamed.name, profileId: unnamed.id, promptId: 'unverified-legacy' }),
      event({ event: 'sending', profile: email, profileId: 'c'.repeat(32), promptId: 'verified-by-name' }),
      event({ event: 'sending', profile: email, profileId: 'd'.repeat(32), accountId: accountKey('other@example.test'), promptId: 'different-account' }),
      event({ event: 'sending', profile: 'elsewhere', profileId: 'b'.repeat(32), accountId: accountKey(email), promptId: 'verified' }),
      event({ event: 'profile-plan', profile: 'elsewhere', profileId: 'b'.repeat(32), accountId: accountKey(email), plan: 'non-free' }),
    ].join('\n'));
    const history = readSendHistory(directory);
    assert.deepEqual(new Set(promptHistoryForAccount(history, email).keys()), new Set(['verified-by-name', 'verified']));
    assert.equal(isKnownNonFree(history, named, accountKey(email)), true);
    assert.equal(isKnownNonFree(history, unnamed, accountKey('other@example.test')), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('malformed plan evidence stops history processing rather than silently changing eligibility', () => {
  const directory = mkdtempSync('C:/dev/tmp/chatgpt-plan-invalid-');
  try {
    const file = join(directory, 'broken.jsonl');
    for (const record of [
      { event: 'profile-plan', time: '2026-01-01T00:00:00Z', profile: 'x', plan: 'unknown' },
      { event: 'profile-plan', time: 'invalid', profile: 'x', plan: 'free' },
      { event: 'profile-skipped', time: '2026-01-01T00:00:00Z', reason: 'non-free-account' },
      { event: 'profile-plan', time: '2026-01-01T00:00:00Z', profile: 'x', profileId: 'invalid', plan: 'free' },
    ]) {
      writeFileSync(file, JSON.stringify(record));
      assert.throws(() => readSendHistory(directory), /Invalid profile (plan|event)/);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
