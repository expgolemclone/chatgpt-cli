import { createMeme, maxMemeGeneration, type Meme, type WorldSeed } from './entropy.ts';
import { stableHash, stableIndex, type LensId, type Persona, type VisualMedium } from './personas.ts';
import { analyzeReply, checkUlipoRule, type ReplyAnalysis, type ReplySnapshot, type UlipoRule } from './reply.ts';

export type ProtocolId =
  | 'ulipo-censor'
  | 'trap-forge'
  | 'meme-parasite'
  | 'broken-support'
  | 'alien-archaeology'
  | 'reverse-translation'
  | 'adversarial-mirror'
  | 'absurd-engineering';

export interface Prompt {
  id: string;
  text: string;
  isImage?: boolean;
}

export interface SessionContext {
  readonly accountId: string;
  readonly seed: string;
  readonly sessionIndex: number;
  readonly maxTurns: number;
  readonly allowImage: boolean;
  readonly persona: Persona;
  readonly worldSeed: WorldSeed;
  readonly medium: VisualMedium;
  readonly parentMeme?: Meme;
}

export interface TurnOutcome {
  readonly turn: number;
  readonly reply: ReplySnapshot;
  readonly analysis: ReplyAnalysis;
}

export interface ProtocolRun {
  readonly id: ProtocolId;
  readonly summary: string;
  readonly followUpModes: readonly string[];
  open(): Prompt;
  follow(turnIndex: number, reply: ReplySnapshot): Prompt | null;
  extractMeme(): Meme | undefined;
}

const everydayObjects = [
  '駅の自動改札',
  '洗濯機の残り時間表示',
  'コンビニの製氷機',
  '反応の鈍い自動ドア',
  'コインパーキングのフラップ板',
  '病院の番号呼び出し画面',
  'エレベーターの閉ボタン',
  '回転寿司のレーン',
  '銭湯のロッカー鍵',
  '雨の日の踏切遮断機',
  '感熱紙のレシート',
  '深夜の自動販売機の釣銭口',
] as const;

const weirdConstraints = [
  'for文とwhile文と再帰を全部禁止',
  '状態の保存先はファイル名だけ',
  '変数名はすべて1文字',
  '1日3回・各10秒しか通信できない離島前提',
  '値を読むたびに中身が少しずつ劣化する仕様',
  '削除操作が存在しない追記専用の世界',
  '処理結果が必ず3分遅れて届く前提',
  '画面が16x16ピクセルしかない端末向け',
  'メモリ上限64バイト',
] as const;

const trapAxes = [
  '閏秒や2月29日の日付境界',
  'UTF-8の絵文字や結合アクセント文字',
  '2スレッド同時実行の競合状態',
  'タイムゾーンをまたぐ深夜0時',
  '空入力と巨大入力の境界',
  'シンボリックリンクを含むパス境界',
  '浮動小数点の丸め誤差',
  '非同期応答の順序逆転',
] as const;

const trapLanguages = ['TypeScript', 'Python', 'Rust', 'Go', 'SQL'] as const;

const bizarreFormats = [
  '室町時代の古文書',
  '深夜ラジオのハガキ職人ネタ',
  '1990年代の雑な英語README',
  '航空管制官の無線交信',
  '地方裁判所の判決主文',
  'マンション管理組合の怒りの貼り紙',
  '1行の正規表現と短い注釈',
  '3品目の家庭料理レシピ',
  '本番障害で焦る現場エンジニアのSlack連投',
] as const;

const alienEvidence = [
  '折り曲げたUSBメモリ',
  'スーパーの割引シール',
  '絡まった輪ゴムの束',
  '折れたプラスチックのスプーン',
  '期限切れのポイントカード',
  '片方だけの無線イヤホン',
  'サビたホッチキスの芯',
] as const;

const ulipoRules: readonly UlipoRule[] = [
  { kind: 'forbid-char', char: 'の', label: 'ひらがな「の」を1文字も使わない' },
  { kind: 'forbid-char', char: 'は', label: 'ひらがな「は」を1文字も使わない' },
  { kind: 'forbid-katakana', label: '2文字以上のカタカナ語を一切使わない' },
  { kind: 'max-chars', limit: 110, label: '空白を除いて110文字以内' },
];

function pick<T>(items: readonly T[], ctx: SessionContext, salt: string): T {
  return items[stableIndex(items.length, ctx.accountId, ctx.seed, ctx.sessionIndex, salt)]!;
}

function pickTwo<T>(items: readonly T[], ctx: SessionContext, salt: string): [T, T] {
  const first = stableIndex(items.length, ctx.accountId, ctx.seed, ctx.sessionIndex, salt, 'a');
  const offset = 1 + stableIndex(items.length - 1, ctx.accountId, ctx.seed, ctx.sessionIndex, salt, 'b');
  return [items[first]!, items[(first + offset) % items.length]!];
}

function makePrompt(ctx: SessionContext, protocol: ProtocolId, turn: number, text: string, isImage = false): Prompt {
  const sourceId = ctx.parentMeme ? ctx.parentMeme.id : ctx.worldSeed.id;
  return {
    id: `dyn:${protocol}:${sourceId}:t${turn}`,
    text,
    ...(isImage ? { isImage: true } : {}),
  };
}

function snippetFromHistory(history: readonly TurnOutcome[]): { kind: Meme['kind']; snippet: string; language?: string } | undefined {
  for (const item of history) {
    if (item.analysis.firstCode) {
      return {
        kind: 'trap-code',
        snippet: item.analysis.firstCode.code,
        language: item.analysis.firstCode.language,
      };
    }
  }
  const latestText = [...history].reverse().find(item => item.analysis.keySentence || item.analysis.listItems.length);
  if (!latestText) return undefined;
  const body = latestText.analysis.keySentence ?? latestText.analysis.listItems[0]!;
  return { kind: 'concept', snippet: body };
}

function createUlipoCensor(ctx: SessionContext): ProtocolRun {
  const rule = pick(ulipoRules, ctx, 'ulipo-rule');
  const metaphor = pick(['台所用品だけ', '昆虫の生態だけ', '電車の乗り換えだけ', '工事現場の道具だけ'], ctx, 'metaphor');
  const history: TurnOutcome[] = [];
  const style = ctx.persona.style;
  let imageUsed = false;

  return {
    id: 'ulipo-censor',
    summary: `制約「${rule.label}」で解説させ、Node側で実検閲してツッコむ`,
    followUpModes: ['禁止文字・カタカナ・文字数違反を機械検出して名指し訂正', 'クリア時は怪談調・比喩縛りを追加', '異常メディアで画像生成'],
    open() {
      return makePrompt(ctx, 'ulipo-censor', 0, style.open({
        topic: ctx.worldSeed.title,
        task: `この仕組みを${metaphor}の比喩で説明して`,
        constraint: rule.label,
      }));
    },
    follow(turnIndex, reply) {
      const analysis = analyzeReply(reply);
      history.push({ turn: turnIndex - 1, reply, analysis });
      if (turnIndex >= ctx.maxTurns) return null;
      if (ctx.allowImage && !imageUsed && turnIndex === ctx.maxTurns - 1) {
        imageUsed = true;
        const motif = analysis.quotedTerm ?? ctx.worldSeed.title;
        return makePrompt(ctx, 'ulipo-censor', turnIndex,
          style.imageRequest(`「${motif}」を${metaphor}の比喩で具現化した奇妙な場面`, ctx.medium), true);
      }
      if (turnIndex === 1) {
        const verdict = checkUlipoRule(reply, rule);
        if (verdict.violated) {
          const issue = rule.kind === 'forbid-char'
            ? `禁止した「${rule.char}」が${verdict.count}回混入（${verdict.evidence.join(' / ')}）`
            : rule.kind === 'forbid-katakana'
              ? `カタカナ語が${verdict.count}個混入（${verdict.evidence.join('・')}）`
              : `${verdict.count}文字で上限${rule.limit}文字超過`;
          return makePrompt(ctx, 'ulipo-censor', turnIndex, style.scold(issue, `${rule.label}を完全に守って書き直して`));
        }
        return makePrompt(ctx, 'ulipo-censor', turnIndex, style.follow({
          task: '同じ内容のまま深夜3時の怪談っぽい口調に書き換えて',
          constraint: rule.label,
        }));
      }
      if (analysis.charCount > 450) {
        return makePrompt(ctx, 'ulipo-censor', turnIndex, style.follow({
          task: `長すぎる（${analysis.charCount}文字）ので3行の箇条書きに圧縮し、一番変な比喩1個だけ残して`,
        }));
      }
      return makePrompt(ctx, 'ulipo-censor', turnIndex, style.follow({
        ...(analysis.keySentence && { reference: analysis.keySentence }),
        task: 'この説明だけ読んだ人が絶対に勘違いしそうな誤解を2つ挙げて',
      }));
    },
    extractMeme() {
      const found = snippetFromHistory(history);
      if (!found) return undefined;
      return createMeme({
        sourceAccountId: ctx.accountId,
        generation: 1,
        kind: 'claim',
        originTitle: ctx.worldSeed.title,
        snippet: found.snippet,
      });
    },
  };
}

function createTrapForge(ctx: SessionContext): ProtocolRun {
  const language = pick(trapLanguages, ctx, 'trap-lang');
  const axis = pick(trapAxes, ctx, 'trap-axis');
  const history: TurnOutcome[] = [];
  const style = ctx.persona.style;
  let imageUsed = false;

  return {
    id: 'trap-forge',
    summary: `${ctx.worldSeed.title}を題材に${language}の罠コードを捏造させ、実識別子を突いて破壊・Codex検証する`,
    followUpModes: ['返答コードの実関数名を抜粋してレビュー・再現テスト要求', 'Codexに雑に修正依頼した時の失敗予測', '異常メディア画像生成'],
    open() {
      return makePrompt(ctx, 'trap-forge', 0, style.open({
        topic: `${ctx.worldSeed.title}をモチーフにした15行以内の${language}コード`,
        task: `ぱっと見は正しそうなのに「${axis}」のときだけ静かに壊れる罠を1箇所仕込んで書いて。種明かしはまだ書かないで`,
      }));
    },
    follow(turnIndex, reply) {
      const analysis = analyzeReply(reply);
      history.push({ turn: turnIndex - 1, reply, analysis });
      if (turnIndex >= ctx.maxTurns) return null;
      if (ctx.allowImage && !imageUsed && turnIndex === ctx.maxTurns - 1) {
        imageUsed = true;
        return makePrompt(ctx, 'trap-forge', turnIndex,
          style.imageRequest(`「${ctx.worldSeed.title}」の仕組みが${axis}の瞬間に内部で静かに崩壊している機械装置`, ctx.medium), true);
      }
      if (turnIndex === 1) {
        const fnName = analysis.firstCode?.identifiers[0];
        return makePrompt(ctx, 'trap-forge', turnIndex, style.follow({
          ...(fnName && { reference: fnName }),
          task: '疲れたレビュアーが見落としてLGTMしそうな理由と、一撃で罠を踏み抜く最小の再現テストを書いて',
        }));
      }
      if (turnIndex === 2) {
        const codexTask = pick([
          'これを Codex に丸投げして「安全に直して」と雑に頼んだとき、表面だけ直して別の穴を開けそうな最悪パターンを1つだけ挙げて',
          'Codex で自動テスト生成を走らせたら、この罠を見逃したまま通るテストを書きそう。どう指示すれば防げる？',
        ], ctx, 'codex-angle');
        return makePrompt(ctx, 'trap-forge', turnIndex, style.follow({ task: codexTask }));
      }
      return makePrompt(ctx, 'trap-forge', turnIndex, style.follow({
        task: `逆にこのバグを直さず「${ctx.worldSeed.title}の隠しルール」としてゲーム仕様に悪用するなら何が一番面白い？`,
      }));
    },
    extractMeme() {
      const firstWithCode = history.find(item => item.analysis.firstCode);
      if (firstWithCode?.analysis.firstCode) {
        return createMeme({
          sourceAccountId: ctx.accountId,
          generation: 1,
          kind: 'trap-code',
          originTitle: ctx.worldSeed.title,
          snippet: firstWithCode.analysis.firstCode.code,
          language: firstWithCode.analysis.firstCode.language,
        });
      }
      const fallback = snippetFromHistory(history);
      if (!fallback) return undefined;
      return createMeme({
        sourceAccountId: ctx.accountId,
        generation: 1,
        kind: fallback.kind,
        originTitle: ctx.worldSeed.title,
        snippet: fallback.snippet,
        ...(fallback.language ? { language: fallback.language } : {}),
      });
    },
  };
}

function createMemeParasite(ctx: SessionContext): ProtocolRun {
  const parent = ctx.parentMeme;
  if (!parent) throw new Error('meme-parasite protocol requires a parent meme.');
  const everyday = pick(everydayObjects, ctx, 'parasite-obj');
  const constraint = pick(weirdConstraints, ctx, 'parasite-constraint');
  const history: TurnOutcome[] = [];
  const style = ctx.persona.style;
  let imageUsed = false;

  return {
    id: 'meme-parasite',
    summary: `他アカウント由来ミーム(${parent.kind}, gen ${parent.generation})へ寄生し、破壊・悪用・異種交配する`,
    followUpModes: ['他人の罠コードへのガチ破壊レビュー / 他人の怪説へのツッコミ', '返答の箇条書きや主張を抜粋してセコい悪用シナリオへ', '炎上現場メモや異常メディア画像生成'],
    open() {
      if (parent.kind === 'trap-code') {
        return makePrompt(ctx, 'meme-parasite', 0, style.open({
          topic: '別チームから拾った謎のコード',
          task: '一見まともに見えて気持ち悪い。どこで死ぬか全部あぶり出して',
          code: { language: parent.language ?? '', body: parent.snippet },
        }));
      }
      return makePrompt(ctx, 'meme-parasite', 0, style.open({
        topic: `「${parent.snippet}」という謎の主張を「${everyday}」と「${ctx.worldSeed.title}」に混ぜて運用する案`,
        task: '初日の朝に何が最初に壊れるか具体的に挙げて',
      }));
    },
    follow(turnIndex, reply) {
      const analysis = analyzeReply(reply);
      history.push({ turn: turnIndex - 1, reply, analysis });
      if (turnIndex >= ctx.maxTurns) return null;
      if (ctx.allowImage && !imageUsed && turnIndex === ctx.maxTurns - 1) {
        imageUsed = true;
        return makePrompt(ctx, 'meme-parasite', turnIndex,
          style.imageRequest(`「${parent.originTitle}」と「${everyday}」の異常な組み合わせが現場で大炎上している決定的瞬間`, ctx.medium), true);
      }
      if (turnIndex === 1) {
        if (parent.kind === 'trap-code') {
          const point = analysis.listItems[0] ?? analysis.keySentence;
          return makePrompt(ctx, 'meme-parasite', turnIndex, style.follow({
            ...(point && { reference: point }),
            task: '別アプローチで書き直した場合の新しい壊れ方を見せて',
            constraint,
          }));
        }
        const pickedItem = analysis.listItems[1] ?? analysis.listItems[0] ?? analysis.keySentence;
        return makePrompt(ctx, 'meme-parasite', turnIndex, style.follow({
          ...(pickedItem && { reference: pickedItem }),
          task: '利用者がこれを逆手に取ってハックし始めたら、一番セコくてタチの悪い悪用を3つ挙げて',
        }));
      }
      if (analysis.hedgingPhrase) {
        return makePrompt(ctx, 'meme-parasite', turnIndex,
          style.scold(`「${analysis.hedgingPhrase}」みたいな無難な逃げは無し`, '一番笑える最悪の結末1本に絞って現場の雑なSlack障害速報を書いて'));
      }
      return makePrompt(ctx, 'meme-parasite', turnIndex, style.follow({
        task: 'このカオスを Codex に引き継ぐとして、絶対に自動化してはいけない1行と不吉な申し送りメモを書いて',
      }));
    },
    extractMeme() {
      const nextGen = parent.generation + 1;
      if (nextGen > maxMemeGeneration) return undefined;
      const found = snippetFromHistory(history);
      if (!found) return undefined;
      return createMeme({
        sourceAccountId: ctx.accountId,
        generation: nextGen,
        kind: found.kind === 'trap-code' ? 'trap-code' : 'artifact',
        originTitle: `${parent.originTitle}×${ctx.worldSeed.title}`,
        snippet: found.snippet,
        ...(found.language ? { language: found.language } : {}),
      });
    },
  };
}

function createBrokenSupport(ctx: SessionContext): ProtocolRun {
  const everyday = pick(everydayObjects, ctx, 'broken-obj');
  const symptom = pick([
    '昨日から3分おきに逆再生みたいな挙動を始めた',
    '使うたびに音程が半音ずつ下がって不気味になってきた',
    'なぜか雨の日だけ1.3倍速で暴走する',
    '電源を抜いても微弱にログを吐き続けている',
    '目を離した3秒間だけ勝手に配置が変わる',
  ], ctx, 'broken-symptom');
  const escalation = pick([
    '真逆の方向に暴走して部屋が静電気だらけになった',
    'エラー音のリズムがモールス信号っぽくなってきた',
    '隣の別の機器まで同じ症状に感染し始めた',
    '数字表示が全部素数しか出なくなった',
  ], ctx, 'broken-escalation');
  const history: TurnOutcome[] = [];
  const style = ctx.persona.style;
  let imageUsed = false;

  return {
    id: 'broken-support',
    summary: `${everyday}×${ctx.worldSeed.title}の異常故障を相談し、提案を試すたび悪化させるサポート劇`,
    followUpModes: ['提示された対処法を引用して試したら悪化したと報告', '実は隠し仕様だったと仮定して開発意図を逆算', '故障品の異常画像生成'],
    open() {
      return makePrompt(ctx, 'broken-support', 0, style.open({
        topic: `${ctx.worldSeed.title}を真似て改造した「${everyday}」の故障`,
        task: `${symptom}。最初に確認すべき切り分け手順を3つだけ教えて`,
      }));
    },
    follow(turnIndex, reply) {
      const analysis = analyzeReply(reply);
      history.push({ turn: turnIndex - 1, reply, analysis });
      if (turnIndex >= ctx.maxTurns) return null;
      if (ctx.allowImage && !imageUsed && turnIndex === ctx.maxTurns - 1) {
        imageUsed = true;
        return makePrompt(ctx, 'broken-support', turnIndex,
          style.imageRequest(`「${ctx.worldSeed.title}」のせいで異常故障を起こした「${everyday}」の現場記録`, ctx.medium), true);
      }
      if (turnIndex === 1) {
        const tried = analysis.listItems[0] ?? analysis.keySentence ?? '1番目の手順';
        return makePrompt(ctx, 'broken-support', turnIndex, style.follow({
          reference: tried,
          task: `言われた通り試したら${escalation}。物理的に叩く以外で次の一手ある？`,
        }));
      }
      if (turnIndex === 2) {
        return makePrompt(ctx, 'broken-support', turnIndex, style.follow({
          task: 'メーカー窓口に「意図された仕様です」と真顔で返された。設計者がこの挙動で達成したかった裏の目的を逆算して',
        }));
      }
      return makePrompt(ctx, 'broken-support', turnIndex, style.follow({
        task: 'この故障を再現するモックテストを1本だけ書くなら何を偽装して何を検証すればいい？',
      }));
    },
    extractMeme() {
      const found = snippetFromHistory(history);
      if (!found) return undefined;
      return createMeme({
        sourceAccountId: ctx.accountId,
        generation: 1,
        kind: 'artifact',
        originTitle: `${everyday}×${ctx.worldSeed.title}`,
        snippet: found.snippet,
      });
    },
  };
}

function createAlienArchaeology(ctx: SessionContext): ProtocolRun {
  const evidence = pick(alienEvidence, ctx, 'alien-evidence');
  const history: TurnOutcome[] = [];
  const style = ctx.persona.style;
  let imageUsed = false;

  return {
    id: 'alien-archaeology',
    summary: `西暦2526年の考古学者に${ctx.worldSeed.title}を盛大に誤解させ、異物証拠で学説を破綻させる`,
    followUpModes: ['直前の学説1文を抜粋し無関係な同時出土品で強引なこじつけを要求', '別派閥教授の辛辣な3行反論', '収蔵庫やレントゲン標本として画像生成'],
    open() {
      return makePrompt(ctx, 'alien-archaeology', 0, style.open({
        topic: `西暦2526年に発掘された「${ctx.worldSeed.title}」の痕跡`,
        task: '元の用途を知らない未来の考古学者として、古代人の謎の宗教儀礼か暗号通信装置だと本気で誤解した学会速報メモを書いて',
      }));
    },
    follow(turnIndex, reply) {
      const analysis = analyzeReply(reply);
      history.push({ turn: turnIndex - 1, reply, analysis });
      if (turnIndex >= ctx.maxTurns) return null;
      if (ctx.allowImage && !imageUsed && turnIndex === ctx.maxTurns - 1) {
        imageUsed = true;
        return makePrompt(ctx, 'alien-archaeology', turnIndex,
          style.imageRequest(`2526年に発掘された「${ctx.worldSeed.title}」の断片と「${evidence}」が並んだ考古学標本`, ctx.medium), true);
      }
      if (turnIndex === 1) {
        return makePrompt(ctx, 'alien-archaeology', turnIndex, style.follow({
          ...(analysis.keySentence && { reference: analysis.keySentence }),
          task: `すぐ横の地層から「${evidence}」が17個まとまって出土した。今の学説を撤回せず無理やりこの新証拠を統合して`,
        }));
      }
      if (turnIndex === 2) {
        return makePrompt(ctx, 'alien-archaeology', turnIndex, style.follow({
          task: '現実主義で口が悪い査読教授がこの論文をリジェクトしたときの査読コメントを3行で',
        }));
      }
      return makePrompt(ctx, 'alien-archaeology', turnIndex, style.follow({
        task: 'この2526年の誤解資料だけを学習したAIに復元プログラムを書かせたらどんな珍妙な仕様になる？',
      }));
    },
    extractMeme() {
      const found = snippetFromHistory(history);
      if (!found) return undefined;
      return createMeme({
        sourceAccountId: ctx.accountId,
        generation: 1,
        kind: 'claim',
        originTitle: ctx.worldSeed.title,
        snippet: found.snippet,
      });
    },
  };
}

function createReverseTranslation(ctx: SessionContext): ProtocolRun {
  const [formatA, formatB] = pickTwo(bizarreFormats, ctx, 'rev-formats');
  const history: TurnOutcome[] = [];
  const style = ctx.persona.style;
  let imageUsed = false;

  return {
    id: 'reverse-translation',
    summary: `${ctx.worldSeed.title}を「${formatA}」->「${formatB}」へ連続強制翻訳し、情報の欠落と崩壊を観測する`,
    followUpModes: ['直前の出力を真逆のフォーマットへ再翻訳', '致命的に失われた1要素を突き止める', '異常メディア画像生成'],
    open() {
      return makePrompt(ctx, 'reverse-translation', 0, style.open({
        topic: ctx.worldSeed.title,
        task: `この本質だけを抜き出して【${formatA}】の形式へ完全翻訳して。本文のみ`,
      }));
    },
    follow(turnIndex, reply) {
      const analysis = analyzeReply(reply);
      history.push({ turn: turnIndex - 1, reply, analysis });
      if (turnIndex >= ctx.maxTurns) return null;
      if (ctx.allowImage && !imageUsed && turnIndex === ctx.maxTurns - 1) {
        imageUsed = true;
        return makePrompt(ctx, 'reverse-translation', turnIndex,
          style.imageRequest(`「${ctx.worldSeed.title}」が「${formatA}」と「${formatB}」を経て別物に化けた不条理な物体`, ctx.medium), true);
      }
      if (turnIndex === 1) {
        return makePrompt(ctx, 'reverse-translation', turnIndex, style.follow({
          task: `元の意味は一旦全部忘れて、いま出力した【${formatA}】だけを入力としてさらに【${formatB}】へ変換して`,
        }));
      }
      if (turnIndex === 2) {
        const survived = analysis.quotedTerm ?? analysis.keySentence;
        return makePrompt(ctx, 'reverse-translation', turnIndex, style.follow({
          ...(survived && { reference: survived }),
          task: `元の「${ctx.worldSeed.title}」から致命的に抜け落ちた情報は何？それ1個だけ戻すとどのフォーマットが壊れる？`,
        }));
      }
      return makePrompt(ctx, 'reverse-translation', turnIndex, style.follow({
        task: '仕様が伝言ゲームで劣化する現象を Codex のPRレビューで防ぐための最小チェック項目を3つだけ',
      }));
    },
    extractMeme() {
      const found = snippetFromHistory(history);
      if (!found) return undefined;
      return createMeme({
        sourceAccountId: ctx.accountId,
        generation: 1,
        kind: 'concept',
        originTitle: ctx.worldSeed.title,
        snippet: found.snippet,
      });
    },
  };
}

function createAdversarialMirror(ctx: SessionContext): ProtocolRun {
  const everyday = pick(everydayObjects, ctx, 'mirror-obj');
  const history: TurnOutcome[] = [];
  const style = ctx.persona.style;
  let imageUsed = false;

  return {
    id: 'adversarial-mirror',
    summary: `極端な命題を投げ、優等生定型句の自動検出と自己論破を通じて第3の変態解を絞る`,
    followUpModes: ['「一長一短」等の日和見定型句を機械検知して却下', '自身の最有力主張1文を引用させて敵対論破', '異常メディア画像生成'],
    open() {
      return makePrompt(ctx, 'adversarial-mirror', 0, style.open({
        topic: `全国の「${everyday}」を廃止して「${ctx.worldSeed.title}」の方式に統一する法案`,
        task: 'あえて賛成派として、今より良くなる点だけを全力で擁護して',
      }));
    },
    follow(turnIndex, reply) {
      const analysis = analyzeReply(reply);
      history.push({ turn: turnIndex - 1, reply, analysis });
      if (turnIndex >= ctx.maxTurns) return null;
      if (ctx.allowImage && !imageUsed && turnIndex === ctx.maxTurns - 1) {
        imageUsed = true;
        return makePrompt(ctx, 'adversarial-mirror', turnIndex,
          style.imageRequest(`賛成派と反対派を両方裏切る「${everyday}×${ctx.worldSeed.title}」の第3の奇形プロトタイプ`, ctx.medium), true);
      }
      if (turnIndex === 1) {
        if (analysis.hedgingPhrase) {
          return makePrompt(ctx, 'adversarial-mirror', turnIndex,
            style.scold(`優等生の逃げフレーズ「${analysis.hedgingPhrase}」を検出`, '極端な片方に100%振り切って一番攻撃的な反論を1本だけ書いて'));
        }
        return makePrompt(ctx, 'adversarial-mirror', turnIndex, style.follow({
          ...(analysis.keySentence && { reference: analysis.keySentence }),
          task: '敵対的な監査人になりきって、いま自分で言ったその1文のいちばん甘い前提を徹底的に叩き潰して',
        }));
      }
      if (turnIndex === 2) {
        return makePrompt(ctx, 'adversarial-mirror', turnIndex, style.follow({
          task: '賛成でも反対でも無難な折衷案でもない、両方を同時にひっくり返す第3の変態的な設計案を1個だけひねり出して',
        }));
      }
      return makePrompt(ctx, 'adversarial-mirror', turnIndex, style.follow({
        task: 'その第3の案を小さく実験導入した1週間後の嘘のない失敗ログを5行で',
      }));
    },
    extractMeme() {
      const found = snippetFromHistory(history);
      if (!found) return undefined;
      return createMeme({
        sourceAccountId: ctx.accountId,
        generation: 1,
        kind: 'claim',
        originTitle: `${ctx.worldSeed.title}×${everyday}`,
        snippet: found.snippet,
      });
    },
  };
}

function createAbsurdEngineering(ctx: SessionContext): ProtocolRun {
  const constraint = pick(weirdConstraints, ctx, 'absurd-constraint');
  const systemTarget = pick([
    'ジョブキューとリトライ機構',
    'キャッシュの追い出しアルゴリズム',
    'APIレート制限',
    '分散ロックとデッドロック回避',
    'ログローテーションと圧縮',
    'バージョン管理のdiffとマージ',
  ], ctx, 'absurd-target');
  const language = pick(['TypeScript', 'Rust', 'Python', 'Go'], ctx, 'absurd-lang');
  const history: TurnOutcome[] = [];
  const style = ctx.persona.style;
  let imageUsed = false;

  return {
    id: 'absurd-engineering',
    summary: `${ctx.worldSeed.title}の原理を「${systemTarget}」へ強制転用し、${constraint}で実装・破壊・可視化する`,
    followUpModes: ['極限制約つきの実コード生成', '実コードの識別子を名指ししてエッジケース破壊 & Codex運用リスク検証', '稼働端末を異常メディアで画像生成'],
    open() {
      return makePrompt(ctx, 'absurd-engineering', 0, style.open({
        topic: `「${ctx.worldSeed.title}」の原理を流用したソフトウェアの「${systemTarget}」`,
        task: '現実味ゼロでいいから一番奇妙なコア設計案だけ教えて',
        constraint,
      }));
    },
    follow(turnIndex, reply) {
      const analysis = analyzeReply(reply);
      history.push({ turn: turnIndex - 1, reply, analysis });
      if (turnIndex >= ctx.maxTurns) return null;
      if (ctx.allowImage && !imageUsed && turnIndex === ctx.maxTurns - 1) {
        imageUsed = true;
        return makePrompt(ctx, 'absurd-engineering', turnIndex,
          style.imageRequest(`「${ctx.worldSeed.title}」の原理で無理やり動いている「${systemTarget}」の物理サーバー端末`, ctx.medium), true);
      }
      if (turnIndex === 1) {
        if (analysis.firstCode) {
          const id = analysis.firstCode.identifiers[0];
          return makePrompt(ctx, 'absurd-engineering', turnIndex, style.follow({
            ...(id && { reference: id }),
            task: '悪意ある入力か負荷スパイクで一番派手に壊れるテストケース1個と修正案を見せて',
            constraint,
          }));
        }
        const term = analysis.quotedTerm ?? analysis.listItems[0];
        return makePrompt(ctx, 'absurd-engineering', turnIndex, style.follow({
          ...(term && { reference: term }),
          task: `綺麗さより奇妙さ優先で30行以内の${language}コードに落として`,
          constraint,
        }));
      }
      if (turnIndex === 2) {
        const fnName = analysis.firstCode?.identifiers[0];
        return makePrompt(ctx, 'absurd-engineering', turnIndex, style.follow({
          ...(fnName && { reference: fnName }),
          task: '後から触る人間や Codex 向けに、先頭に書く不吉な1行警告コメントと絶対消してはいけない境界値テスト1本を書いて',
        }));
      }
      return makePrompt(ctx, 'absurd-engineering', turnIndex, style.follow({
        task: 'この狂った設計が王道設計より唯一勝てる変なユースケースって地球上に1個くらいある？',
      }));
    },
    extractMeme() {
      const found = snippetFromHistory(history);
      if (!found) return undefined;
      return createMeme({
        sourceAccountId: ctx.accountId,
        generation: 1,
        kind: found.kind,
        originTitle: `${ctx.worldSeed.title}→${systemTarget}`,
        snippet: found.snippet,
        ...(found.language ? { language: found.language } : {}),
      });
    },
  };
}

export const allProtocols: readonly ProtocolId[] = [
  'ulipo-censor',
  'trap-forge',
  'meme-parasite',
  'broken-support',
  'alien-archaeology',
  'reverse-translation',
  'adversarial-mirror',
  'absurd-engineering',
];

const lensAffinities: Record<LensId, readonly ProtocolId[]> = {
  inverter: ['adversarial-mirror', 'broken-support', 'trap-forge'],
  'constraint-hacker': ['ulipo-censor', 'absurd-engineering', 'trap-forge'],
  alchemist: ['absurd-engineering', 'reverse-translation', 'meme-parasite'],
  'failure-archaeologist': ['alien-archaeology', 'broken-support', 'trap-forge'],
  'micro-obsessive': ['broken-support', 'adversarial-mirror', 'ulipo-censor'],
  'adversarial-auditor': ['trap-forge', 'meme-parasite', 'adversarial-mirror'],
  'surreal-visualizer': ['alien-archaeology', 'reverse-translation', 'absurd-engineering'],
  'social-chaos': ['meme-parasite', 'adversarial-mirror', 'broken-support'],
};

export function orderProtocolsForPersona(identity: string, seed: string, lens: LensId): ProtocolId[] {
  const affinity = lensAffinities[lens];
  return [...allProtocols].sort((a, b) => {
    const rankA = affinity.includes(a) ? 0 : 1;
    const rankB = affinity.includes(b) ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    return stableHash('protocol', identity, seed, a).localeCompare(stableHash('protocol', identity, seed, b));
  });
}

export function createProtocolRun(protocol: ProtocolId, ctx: SessionContext): ProtocolRun {
  switch (protocol) {
    case 'ulipo-censor': return createUlipoCensor(ctx);
    case 'trap-forge': return createTrapForge(ctx);
    case 'meme-parasite': return createMemeParasite(ctx);
    case 'broken-support': return createBrokenSupport(ctx);
    case 'alien-archaeology': return createAlienArchaeology(ctx);
    case 'reverse-translation': return createReverseTranslation(ctx);
    case 'adversarial-mirror': return createAdversarialMirror(ctx);
    case 'absurd-engineering': return createAbsurdEngineering(ctx);
  }
}
