import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { accountKey, readSendHistory } from '../src/storage/history.ts';
import { tempRoot } from '../src/storage/files.ts';

const profileId = 'a'.repeat(32);
const line = (event: string, time: string, promptId?: string) =>
  JSON.stringify({ event, time, promptId, profileId });

test('history uses latest attempted sends, including failures and uncertain outcomes', () => {
  const temporary = mkdtempSync(join(tempRoot(), 'chatgpt-prompt-history-'));
  try {
    const logs = join(temporary, 'logs');
    assert.equal(readSendHistory(logs).prompts.size, 0);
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
    assert.deepEqual(readSendHistory(logs).prompts.get(profileId), new Map([
      ['image-first', Date.parse('2026-01-02T00:00:01.000Z')],
      ['codex-uncertain', Date.parse('2026-01-01T00:00:03.000Z')],
    ]));
    assert.equal(readFileSync(join(logs, 'a.jsonl'), 'utf8'), first);
    assert.equal(readFileSync(join(logs, 'b.jsonl'), 'utf8'), second);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('malformed logs and invalid sending events fail instead of silently losing history', () => {
  const temporary = mkdtempSync(join(tempRoot(), 'chatgpt-prompt-history-invalid-'));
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

test('prompt history follows profile identity across renames and isolates replacement profiles', () => {
  const directory = mkdtempSync(join(tempRoot(), 'chatgpt-prompt-identities-'));
  const first = 'a'.repeat(32), second = 'b'.repeat(32);
  const event = (fields: Record<string, unknown>) => JSON.stringify({ event: 'sending', time: '2026-01-01T00:00:00Z', ...fields });
  try {
    writeFileSync(join(directory, 'history.jsonl'), [
      event({ profile: 'old', profileId: first, promptId: 'first' }),
      event({ profile: 'new', profileId: first, promptId: 'more' }),
      event({ profile: 'old', profileId: second, promptId: 'second' }),
    ].join('\n'));
    const { prompts } = readSendHistory(directory);
    assert.deepEqual([...prompts.get(first)!.keys()], ['first', 'more']);
    assert.deepEqual([...prompts.get(second)!.keys()], ['second']);
    writeFileSync(join(directory, 'history.jsonl'), event({ profileId: 'invalid', promptId: 'x' }));
    assert.throws(() => readSendHistory(directory), /Invalid sending event/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('verified accounts share attempts across profiles and stay locked through the end of the run', () => {
  const directory = mkdtempSync(join(tempRoot(), 'chatgpt-account-history-'));
  const email = 'same@example.test';
  const id = accountKey(email);
  const event = (fields: Record<string, unknown>) => JSON.stringify({ time: '2026-01-01T00:00:00Z', ...fields });
  try {
    writeFileSync(join(directory, 'history.jsonl'), [
      event({ event: 'sending', profileId: 'a'.repeat(32), accountId: id, promptId: 'first' }),
      event({ event: 'sending', profile: email, profileId: 'd'.repeat(32), accountId: accountKey('other@example.test'), promptId: 'different-account' }),
      event({ event: 'sending', profile: 'elsewhere', profileId: 'b'.repeat(32), accountId: accountKey(email), promptId: 'verified' }),
      event({ event: 'finished', time: '2026-01-01T00:01:00Z' }),
    ].join('\n'));
    const interrupted = accountKey('interrupted@example.test');
    writeFileSync(join(directory, 'interrupted.jsonl'), event({
      event: 'sending', time: '2026-01-01T00:00:45Z', accountId: interrupted, promptId: 'unconfirmed',
    }));
    const history = readSendHistory(directory, Date.parse('2026-01-01T00:00:30Z'));
    assert.deepEqual(new Set(history.prompts.get(id)!.keys()), new Set(['first', 'verified']));
    assert.deepEqual(history.overlappingAccounts, new Set([accountKey(email), accountKey('other@example.test'), interrupted]));
    assert.equal(readSendHistory(directory, Date.parse('2026-01-01T00:01:01Z')).overlappingAccounts.size, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

