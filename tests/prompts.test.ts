import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalog } from '../src/prompts/catalog.ts';
import { generateSessions } from '../src/prompts/generate.ts';

test('a seed reproduces complete cases without sharing mutable questions or changing the company', () => {
  const first = generateSessions('account', 'first');
  const repeat = generateSessions('account', 'first');
  const other = generateSessions('account', 'other');
  assert.deepEqual(first, repeat);
  assert.notDeepEqual(first, other);
  for (const [index, session] of first.entries()) {
    assert.equal(session[0]!.text.split('\n')[0], other[index]![0]!.text.split('\n')[0]);
    assert.equal(new Set(session.map(prompt => prompt.id)).size, session.length);
  }
  first[0]![1]!.text = 'local edit';
  assert.deepEqual(generateSessions('account', 'first'), repeat);
});

test('any attempted turn rotates its entire case, then the least recently attempted case returns', () => {
  const history = new Map<string, number>();
  const seen = new Set<string>();
  const count = Object.keys(catalog[0]!.cases).length;
  const rounds = Array.from({ length: count }, (_, index) => {
    const session = generateSessions('account', 'seed', history)[0]!;
    for (const prompt of session) {
      assert.ok(!seen.has(prompt.id), prompt.id);
      seen.add(prompt.id);
    }
    history.set(session[index % session.length]!.id, index + 1);
    return session;
  });
  assert.deepEqual(generateSessions('account', 'seed', history)[0], rounds[0]);
  history.set(rounds[0]!.at(-1)!.id, count + 1);
  assert.deepEqual(generateSessions('account', 'seed', history)[0], rounds[1]);
});

test('batch preferences do not force an account to repeat a case when a fresh one remains', () => {
  const first = generateSessions('account', 'seed');
  const history = new Map(first.flat().map(prompt => [prompt.id, 1]));
  const used = new Set<string>();
  const count = Math.min(...catalog.map(group => Object.keys(group.cases).length));
  const seen = new Set<string>();
  for (let i = 0; i < count - 1; i++) {
    const sessions = generateSessions('account', 'seed', history, used);
    for (const prompt of sessions.flat()) {
      assert.ok(!history.has(prompt.id) && !seen.has(prompt.id), prompt.id);
      seen.add(prompt.id);
    }
  }
  const next = generateSessions('account', 'seed', history, used);
  assert.ok(next.flat().every(prompt => !history.has(prompt.id)));
});
