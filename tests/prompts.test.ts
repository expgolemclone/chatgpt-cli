import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createProfilePlan } from '../src/prompts/engine.ts';
import { appendMeme, createMeme, fetchWikiSeeds, maxMemeGeneration, readMemes, type Meme, type WorldSeed } from '../src/prompts/entropy.ts';
import { derivePersona } from '../src/prompts/personas.ts';
import { createProtocolRun } from '../src/prompts/protocols.ts';
import { analyzeReply, checkUlipoRule, type ReplySnapshot } from '../src/prompts/reply.ts';

const sampleSeeds: WorldSeed[] = [
  { id: 'wiki-ja-1', lang: 'ja', title: '国際返信切手券', summary: '万国郵便条約に基づき各国の郵便切手と引き換えできる国際的な金券である。' },
  { id: 'wiki-ja-2', lang: 'ja', title: 'LMS色空間', summary: '三種類の人間の錐体細胞の反応にもとづいて表現される色空間である。' },
  { id: 'wiki-ja-3', lang: 'ja', title: '正単体', summary: '2次元の正三角形や3次元の正四面体を各次元に一般化した正多胞体。' },
  { id: 'wiki-ja-4', lang: 'ja', title: 'パリンプセスト', summary: '古い文字を削り落として再利用した羊皮紙の写本。' },
  { id: 'wiki-ja-5', lang: 'ja', title: '閉塞方式', summary: '鉄道で一定の区間に1列車しか進入させない安全制御の仕組み。' },
  { id: 'wiki-en-6', lang: 'en', title: 'Antikythera mechanism', summary: 'An ancient Greek hand-powered mechanical analogue computer used to predict astronomical positions.' },
  { id: 'wiki-en-7', lang: 'en', title: 'Rube Goldberg machine', summary: 'A chain-reaction contraption intentionally designed to perform a simple task in an overcomplicated way.' },
  { id: 'wiki-ja-8', lang: 'ja', title: '粘菌', summary: '変形体として移動しながら最短経路を探索する単細胞生物群。' },
];

test('personas diverge across voices, lenses, session lengths, and enforce the Free image cap', () => {
  const ids = Array.from({ length: 24 }, (_, index) => `account-${index}`);
  const personas = ids.map(derivePersona);
  assert.ok(new Set(personas.map(p => p.voice)).size >= 6);
  assert.ok(new Set(personas.map(p => p.lens)).size >= 6);
  assert.ok(new Set(personas.map(p => JSON.stringify(p.sessionTurns))).size >= 12);
  for (const id of ids) {
    const plan = createProfilePlan({ identity: id, seed: 'same-seed', worldSeeds: sampleSeeds, memePool: [] });
    assert.ok(plan.sessions.length >= 4 && plan.sessions.length <= 6);
    const imageSessions = plan.sessions.filter(session => session.allowImage);
    assert.equal(imageSessions.length, plan.persona.maxImages);
    assert.ok(plan.persona.maxImages >= 3 && plan.persona.maxImages <= 5);
    const sampleReply: ReplySnapshot = { text: '1. 特殊な現象です。', codeBlocks: [], hasImage: false };
    for (const session of imageSessions) {
      let lastPrompt = session.nextTurn(0)!;
      for (let turn = 1; turn < session.maxTurns; turn++) {
        lastPrompt = session.nextTurn(turn, sampleReply)!;
      }
      assert.equal(lastPrompt.isImage, true, `${id} ${session.protocol} should emit image on final turn`);
      assert.doesNotMatch(lastPrompt.text, /文字や企業ロゴなし|ロゴなし|no logos/i);
    }
    assert.deepEqual(
      plan.sessions.map(session => session.preview().opening),
      createProfilePlan({ identity: id, seed: 'same-seed', worldSeeds: sampleSeeds, memePool: [] })
        .sessions.map(session => session.preview().opening),
    );
  }
});

test('reply analysis and Ulipo censorship inspect actual ChatGPT output and drive distinct follow-ups', () => {
  const replyWithCode: ReplySnapshot = {
    text: 'なるほど。以下がコードです。\n```ts\nfunction convertCoupon(amount: number, day: string) {\n  return new Date(day).getDay() === 1 ? amount * 0.1 + 0.2 : amount;\n}\n```\n一見自然ですが日付境界でズレます。一長一短の設計です。',
    codeBlocks: [{ language: 'ts', code: 'function convertCoupon(amount: number, day: string) {\n  return new Date(day).getDay() === 1 ? amount * 0.1 + 0.2 : amount;\n}' }],
    hasImage: false,
  };
  const analysis = analyzeReply(replyWithCode);
  assert.equal(analysis.firstCode?.identifiers[0], 'convertCoupon');
  assert.equal(analysis.hedgingPhrase, '一長一短');

  const noViolation = checkUlipoRule({ text: 'この仕組みは切手と紙の約束だ。', codeBlocks: [], hasImage: false },
    { kind: 'forbid-char', char: 'の', label: 'no' });
  assert.equal(noViolation.violated, true);
  assert.equal(noViolation.count, 2);

  const katakanaViolation = checkUlipoRule({ text: 'システムとキャッシュを使う設計。', codeBlocks: [], hasImage: false },
    { kind: 'forbid-katakana', label: 'no-kana' });
  assert.equal(katakanaViolation.violated, true);
  assert.deepEqual(katakanaViolation.evidence, ['システム', 'キャッシュ']);

  const persona = derivePersona('auditor-1');
  const trap = createProtocolRun('trap-forge', {
    accountId: 'auditor-1', seed: 's1', sessionIndex: 0, maxTurns: 4, allowImage: true,
    persona, worldSeed: sampleSeeds[0]!, medium: persona.preferredMedia[0]!,
  });
  assert.match(trap.open().text, /国際返信切手券/);
  const turn2 = trap.follow(1, replyWithCode);
  assert.ok(turn2 && turn2.text.includes('convertCoupon'));
  const extracted = trap.extractMeme();
  assert.equal(extracted?.kind, 'trap-code');
  assert.equal(extracted?.generation, 1);

  const mirror = createProtocolRun('adversarial-mirror', {
    accountId: 'auditor-1', seed: 's1', sessionIndex: 1, maxTurns: 3, allowImage: false,
    persona, worldSeed: sampleSeeds[1]!, medium: persona.preferredMedia[1]!,
  });
  mirror.open();
  const scolded = mirror.follow(1, replyWithCode);
  assert.ok(scolded && scolded.text.includes('一長一短'));
});

test('cross-profile meme parasite relays foreign memes, skips own or over-generation memes, and persists JSONL', () => {
  const dir = mkdtempSync('C:/dev/tmp/chatgpt-memes-test-');
  try {
    const file = join(dir, 'memes.jsonl');
    const foreignMeme = createMeme({
      sourceAccountId: 'acct-a',
      generation: 1,
      kind: 'trap-code',
      originTitle: '国際返信切手券',
      snippet: 'function redeem(code: string) { return code.slice(0, 1); }',
      language: 'ts',
    })!;
    const retiredMeme = createMeme({
      sourceAccountId: 'acct-c',
      generation: maxMemeGeneration,
      kind: 'claim',
      originTitle: '古すぎるミーム',
      snippet: '三世代を超えたミームは近親交配を防ぐため再寄生に使われない。',
    })!;
    appendMeme(file, foreignMeme);
    appendMeme(file, retiredMeme);
    const loaded: Meme[] = readMemes(file);
    assert.equal(loaded.length, 2);

    const batchUsed = new Set<string>();
    const planForB = createProfilePlan({ identity: 'acct-b', seed: 'relay', worldSeeds: sampleSeeds, memePool: loaded, batchUsedSources: batchUsed });
    const parasiteSession = planForB.sessions.find(session => session.protocol === 'meme-parasite');
    assert.ok(parasiteSession, 'foreign gen-1 meme should trigger meme-parasite on another account');
    const opening = parasiteSession.nextTurn(0)!;
    assert.ok(opening.text.includes('function redeem'));
    const next = parasiteSession.nextTurn(1, {
      text: '1. サロゲートペアが途中で切れて文字化けします。\n2. 空文字の検証がありません。',
      codeBlocks: [],
      hasImage: false,
    });
    assert.ok(next);
    if (!next.isImage) assert.ok(next.text.includes('サロゲートペア'));
    assert.equal(parasiteSession.extractMeme()?.generation, 2);

    const planForD = createProfilePlan({ identity: 'acct-d', seed: 'relay', worldSeeds: sampleSeeds, memePool: loaded, batchUsedSources: batchUsed });
    assert.equal(planForD.sessions.some(session => session.protocol === 'meme-parasite'), false,
      'the same meme must not be duplicated across multiple profiles in one batch');

    const planForOwner = createProfilePlan({ identity: 'acct-a', seed: 'relay', worldSeeds: sampleSeeds, memePool: loaded });
    assert.equal(planForOwner.sessions.some(session => session.protocol === 'meme-parasite'), false,
      'an account must not parasitize its own meme or a retired max-generation meme');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history avoids reusing previously sent world seeds and memes for the same account', () => {
  const first = createProfilePlan({ identity: 'acct-x', seed: 'same', worldSeeds: sampleSeeds, memePool: [] });
  const used = new Map(first.sessions.map(session => [session.preview().opening.id, 100]));
  const second = createProfilePlan({ identity: 'acct-x', seed: 'same', worldSeeds: sampleSeeds, memePool: [], history: used });
  const firstSources = new Set(first.sessions.map(session => session.preview().source.id));
  const freshCount = second.sessions.filter(session => !firstSources.has(session.preview().source.id)).length;
  assert.ok(freshCount >= Math.min(second.sessions.length, sampleSeeds.length - firstSources.size));
});

test('Wikipedia sampling filters out disambiguation, stubs, people, places, and media titles', async () => {
  const responses: Record<string, unknown> = {
    random: {
      query: {
        pages: [
          { pageid: 1, title: 'ALO', length: 9000, pageprops: { disambiguation: '' } },
          { pageid: 2, title: '北田原町', length: 800, description: '奈良県の町名' },
          { pageid: 3, title: '井上舜三', length: 6000, description: '日本の経営者' },
          { pageid: 4, title: '国際返信切手券', length: 9500, description: '国際郵便の金券' },
          { pageid: 5, title: 'LMS色空間', length: 7200, description: '色空間' },
          { pageid: 6, title: 'おはよう5', length: 5000 },
        ],
      },
    },
    extract: {
      query: {
        pages: [
          { pageid: 4, title: '国際返信切手券', extract: '国際返信切手券（こくさいへんしんきってけん）とは、万国郵便条約に基づき各国の郵便切手と引き換えできる国際的な金券である。国際郵便で返信を求める際に使われる。' },
          { pageid: 5, title: 'LMS色空間', extract: 'LMS色空間は、三種類の人間の錐体細胞の反応にもとづいて表現される色空間である。長波長、中波長、短波長の応答をもとに定義される。' },
          { pageid: 6, title: 'おはよう5', extract: '『おはよう5』は、1995年から1999年まで放送された情報番組である。全国向けに朝のニュースを伝えた。' },
        ],
      },
    },
  };
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.includes('generator=random') ? responses.random : responses.extract;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;

  const seeds = await fetchWikiSeeds(2, { fetch: mockFetch, languages: ['ja'] });
  assert.deepEqual(seeds.map(seed => seed.title), ['国際返信切手券', 'LMS色空間']);
  assert.doesNotMatch(seeds[0]!.summary, /こくさいへんしんきってけん/);
});
