import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { accountKey, promptHistoryFor, promptHistoryForAccount, readSendHistory } from '../src/storage/history.ts';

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
  const event = (fields: Record<string, unknown>) => JSON.stringify({ time: '2026-01-01T00:00:00Z', ...fields });
  try {
    writeFileSync(join(directory, 'history.jsonl'), [
      event({ event: 'sending', profile: unnamed.name, profileId: unnamed.id, promptId: 'unverified-legacy' }),
      event({ event: 'sending', profile: email, profileId: 'c'.repeat(32), promptId: 'verified-by-name' }),
      event({ event: 'sending', profile: email, profileId: 'd'.repeat(32), accountId: accountKey('other@example.test'), promptId: 'different-account' }),
      event({ event: 'sending', profile: 'elsewhere', profileId: 'b'.repeat(32), accountId: accountKey(email), promptId: 'verified' }),
      event({ event: 'finished', time: '2026-01-01T00:01:00Z' }),
    ].join('\n'));
    const interrupted = accountKey('interrupted@example.test');
    writeFileSync(join(directory, 'interrupted.jsonl'), event({
      event: 'sending', time: '2026-01-01T00:00:45Z', accountId: interrupted, promptId: 'unconfirmed',
    }));
    const history = readSendHistory(directory, Date.parse('2026-01-01T00:00:30Z'));
    assert.deepEqual(new Set(promptHistoryForAccount(history, email).keys()), new Set(['verified-by-name', 'verified']));
    assert.deepEqual(history.overlappingAccounts, new Set([accountKey(email), accountKey('other@example.test'), interrupted]));
    assert.equal(readSendHistory(directory, Date.parse('2026-01-01T00:01:01Z')).overlappingAccounts.size, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

