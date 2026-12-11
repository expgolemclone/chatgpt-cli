import assert from 'node:assert/strict';
import { test } from 'node:test';
import { promptKinds } from '../src/prompts/catalog.ts';
import { generateBatches, maxPrompts, profileTraits } from '../src/prompts/generate.ts';
import { roles, workplaces } from '../src/prompts/workplaces.ts';

const catalog = promptKinds.flatMap(kind => kind.prompts.map(prompt => ({
  id: `${kind.id}-${prompt.id}`, text: kind.prefix + prompt.text,
})));
const categoryOf = (id: string) => promptKinds.find(kind => id.startsWith(`${kind.id}-`))!.id;

test('catalog contains complete, distinct prompts and fictional workplace choices', () => {
  assert.deepEqual(promptKinds.map(kind => kind.id), ['code-review', 'image', 'codex']);
  assert.equal(maxPrompts, 150);
  for (const kind of promptKinds) {
    assert.equal(kind.prompts.length, 50);
    assert.equal(new Set(kind.prompts.map(prompt => prompt.id)).size, 50);
    for (const prompt of kind.prompts) {
      assert.match(prompt.id, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
      assert.equal(prompt.text, prompt.text.trim());
      assert.doesNotMatch(prompt.text, /東証プライム|3000人/);
      if (kind.id !== 'code-review') assert.ok('topic' in prompt && typeof prompt.topic === 'string');
    }
  }
  assert.equal(new Set(catalog.map(prompt => prompt.id)).size, maxPrompts);
  assert.ok(workplaces.some(value => value.includes('100人') && value.includes('ベンチャー')));
  assert.ok(workplaces.some(value => value.includes('1000人') && value.includes('公益')));
  assert.ok(roles.every(value => /IT|システム/.test(value)));
  assert.ok(workplaces.length >= 10 && roles.length >= 8);
});

test('all prompt bodies are preserved and only Codex receives a consistent fictional workplace', () => {
  const id = 'profile';
  const traits = profileTraits(id);
  const samples = generateBatches([id], 'test-seed', maxPrompts)[0]!;
  assert.equal(samples.length, maxPrompts);
  assert.equal(new Set(samples.map(prompt => prompt.id)).size, maxPrompts);
  for (const prompt of samples) {
    const original = catalog.find(item => item.id === prompt.id)!;
    assert.ok(prompt.text.endsWith(original.text), prompt.id);
    assert.doesNotMatch(prompt.text, /test-seed|東証プライム|3000人/);
    if (prompt.id.startsWith('code-review-')) {
      assert.match(prompt.text, /```\w+\n/);
      assert.doesNotMatch(prompt.text, /架空の設定:|@create image/);
    } else if (prompt.id.startsWith('image-')) {
      assert.match(prompt.text, /^@create image\n文字や企業ロゴなし\.\n/);
      assert.doesNotMatch(prompt.text, /架空の設定:|```/);
    } else {
      assert.ok(prompt.text.startsWith(`架空の設定: ${traits.workplace}で${traits.role}.\n`));
      assert.match(prompt.text, /Codex/);
    }
  }
});

test('profile characteristics are stable across seeds and selections and provide varied priorities', () => {
  const ids = Array.from({ length: 24 }, (_, index) => `profile-${index}`);
  const traits = ids.map(profileTraits);
  assert.ok(new Set(traits.map(item => `${item.workplace}/${item.role}`)).size >= 18);
  assert.equal(new Set(traits.map(item => JSON.stringify(item.weights))).size, 2);
  assert.ok(new Set(traits.map(item => JSON.stringify(item.topics))).size > 12);
  for (const id of ids) {
    const expected = profileTraits(id);
    for (const seed of ['one', 'two']) {
      for (const selection of [[id], ['other', id]]) {
        const batch = generateBatches(selection, seed, 25).at(-1)!;
        const counts = promptKinds.map(kind => batch.filter(prompt => categoryOf(prompt.id) === kind.id).length);
        assert.deepEqual(counts, expected.weights);
        assert.ok(counts[1]! <= 9);
        for (const prompt of batch.filter(item => item.id.startsWith('codex-'))) {
          assert.ok(prompt.text.startsWith(`架空の設定: ${expected.workplace}で${expected.role}.\n`));
        }
      }
    }
  }
});

test('fresh selections favor each profile\'s stable image and Codex topics', () => {
  for (const id of ['a', 'b', 'c', 'd']) {
    const traits = profileTraits(id);
    const batch = generateBatches([id], 'topics', 25)[0]!;
    for (const category of [1, 2]) {
      const kind = promptKinds[category]!;
      const preferred = new Set(kind.prompts.filter(prompt =>
        'topic' in prompt && prompt.topic === traits.topics[category]![0]).map(prompt => `${kind.id}-${prompt.id}`));
      const selected = batch.filter(prompt => preferred.has(prompt.id)).length;
      assert.equal(selected, Math.min(traits.weights[category]!, preferred.size));
    }
  }
});

test('seed changes selection, not traits, and generation does not mutate its inputs', () => {
  const before = structuredClone(promptKinds);
  const history = new Map([['a', new Map([[catalog[0]!.id, 100]])]]);
  const expected = generateBatches(['a', 'b'], 'one', 5, history);
  assert.deepEqual(generateBatches(['a', 'b'], 'one', 5, history), expected);
  assert.notDeepEqual(generateBatches(['a', 'b'], 'two', 5, history), expected);
  expected[0]![0]!.text = 'Caller edit';
  assert.notEqual(generateBatches(['a', 'b'], 'one', 5, history)[0]![0]!.text, 'Caller edit');
  assert.deepEqual([...history.get('a')!], [[catalog[0]!.id, 100]]);
  assert.deepEqual(promptKinds, before);
});

test('each profile rotates its own attempted prompts without inheriting another profile history', () => {
  const initial = generateBatches(['a'], 'rotation', 25)[0]!;
  const attempts = new Map(initial.map(prompt => [prompt.id, 1]));
  const next = generateBatches(['a'], 'rotation', 25, new Map([['a', attempts]]))[0]!;
  assert.ok(next.every(prompt => !attempts.has(prompt.id)));
  assert.deepEqual(generateBatches(['a'], 'rotation', 25, new Map([['other', attempts]]))[0], initial);
  const allAttempted = new Map(catalog.map(prompt => [prompt.id, 10]));
  const preferred = initial[0]!;
  allAttempted.set(preferred.id, 1);
  const replay = generateBatches(['a'], 'rotation', 25, new Map([['a', allAttempted]]))[0]!;
  assert.ok(replay.some(prompt => prompt.id === preferred.id));
});

test('batches avoid duplicates per profile even after the shared catalog is exhausted', () => {
  for (const count of [1, 2, 5, 25, 50, maxPrompts]) {
    const batches = generateBatches(['a', 'b', 'c', 'd', 'e'], 'many', count);
    for (const batch of batches) {
      assert.equal(batch.length, count);
      assert.equal(new Set(batch.map(prompt => prompt.id)).size, count);
    }
  }
  for (const count of [0, -1, 1.5, NaN, Infinity, -Infinity, maxPrompts + 1]) {
    assert.throws(() => generateBatches(['profile'], 'seed', count), {
      message: `Prompt count must be between 1 and ${maxPrompts}.`,
    });
  }
});
