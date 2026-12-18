import { createHash } from 'node:crypto';

export type VoiceId =
  | 'terse-engineer'
  | 'late-night'
  | 'spec-freak'
  | 'blunt-critic'
  | 'curious-tinker'
  | 'minimalist'
  | 'bilingual-mix'
  | 'deadpan-bureaucracy';

export type LensId =
  | 'inverter'
  | 'constraint-hacker'
  | 'alchemist'
  | 'failure-archaeologist'
  | 'micro-obsessive'
  | 'adversarial-auditor'
  | 'surreal-visualizer'
  | 'social-chaos';

export interface VisualMedium {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
}

export interface OpenIntent {
  readonly topic: string;
  readonly task: string;
  readonly constraint?: string | undefined;
  readonly code?: { readonly language: string; readonly body: string } | undefined;
}

export interface FollowIntent {
  readonly task: string;
  readonly constraint?: string | undefined;
  readonly reference?: string | undefined;
}

export interface VoiceStyle {
  readonly id: VoiceId;
  readonly open: (intent: OpenIntent) => string;
  readonly follow: (intent: FollowIntent) => string;
  readonly scold: (issue: string, retry: string) => string;
  readonly imageRequest: (subject: string, medium: VisualMedium) => string;
}

export interface Persona {
  readonly voice: VoiceId;
  readonly lens: LensId;
  readonly style: VoiceStyle;
  readonly preferredMedia: readonly VisualMedium[];
  readonly sessionTurns: readonly number[];
  readonly maxImages: number;
}

export const visualMedia: readonly VisualMedium[] = [
  {
    id: 'vhs-pause',
    label: '1980s VHS pause',
    prompt: '1980年代の粗いVHSビデオを一時停止した画面、上下にわずかなトラッキングノイズ',
  },
  {
    id: 'evidence-table',
    label: 'police evidence photo',
    prompt: '灰色の無機質な撮影台に置かれた警察の証拠品写真、横に金属製の目盛り定規',
  },
  {
    id: 'xray-scan',
    label: 'medical X-ray',
    prompt: '病院の青暗いX線レントゲン透過写真、内部の歪な構造だけが白く透ける',
  },
  {
    id: 'thermal-cam',
    label: 'thermal imaging',
    prompt: '赤外線サーモグラフィー映像、異常発熱した箇所だけ白く燃えて周囲は深い紫と黒',
  },
  {
    id: 'sem-micro',
    label: 'scanning electron micrograph',
    prompt: '走査型電子顕微鏡のモノクロ超高倍率拡大像、ざらついた微細構造と傷',
  },
  {
    id: 'failed-3d-print',
    label: 'failed 3D print',
    prompt: '3Dプリンタが途中で失敗して樹脂がスパゲッティ状に絡まった作業台の生々しいスマホ写真',
  },
  {
    id: 'museum-storage',
    label: 'museum basement box',
    prompt: '博物館の地下収蔵庫の古い段ボール箱を真上から撮った記録写真、緩衝材に埋もれた奇妙な実物',
  },
  {
    id: 'assembly-diagram',
    label: 'assembly diagram',
    prompt: '白黒の簡潔な線画だけで描かれた家具の組み立て説明書風イラスト、矢印と分解図',
  },
  {
    id: 'cctv-fisheye',
    label: 'CCTV fisheye',
    prompt: '天井隅の防犯カメラから見下ろした荒い魚眼レンズ映像、少し緑がかった蛍光灯',
  },
  {
    id: 'retro-anatomy',
    label: '1970s science textbook diagram',
    prompt: '1970年代の理科図鑑にある少し色褪せたオフセット印刷の断面解剖図',
  },
  {
    id: 'municipal-sign',
    label: 'faded municipal warning sign',
    prompt: '公園や工事現場に長年放置されて日焼けした自治体のチープな注意看板イラスト',
  },
  {
    id: 'resin-specimen',
    label: 'acrylic resin block',
    prompt: '透明なアクリル樹脂キューブの中に気泡ごと閉じ込められた標本のスタジオ撮影',
  },
];

function codeBlock(code?: OpenIntent['code']): string {
  return code ? `\n\`\`\`${code.language}\n${code.body}\n\`\`\`` : '';
}

const voiceStyles: Record<VoiceId, VoiceStyle> = {
  'terse-engineer': {
    id: 'terse-engineer',
    open: ({ topic, task, constraint, code }) =>
      [topic, task, constraint ? `縛り: ${constraint}` : ''].filter(Boolean).join('\n') + codeBlock(code),
    follow: ({ reference, task, constraint }) =>
      [reference ? `>> ${reference}` : '', task, constraint ? `制約維持: ${constraint}` : ''].filter(Boolean).join('\n'),
    scold: (issue, retry) => `条件違反。\n${issue}\n${retry}`,
    imageRequest: (subject, medium) => `画像を1枚生成して\n被写体: ${subject}\nテイスト: ${medium.prompt}`,
  },
  'late-night': {
    id: 'late-night',
    open: ({ topic, task, constraint, code }) =>
      `夜中にふと思ったんだけど、${topic}。\n${task}${constraint ? `（ただし${constraint}で）` : ''}` + codeBlock(code),
    follow: ({ reference, task, constraint }) =>
      `${reference ? `さっきの「${reference}」で思ったんだけど、` : 'なるほどねー、じゃあさ、'}${task}${constraint ? `。${constraint}は守ってね` : ''}`,
    scold: (issue, retry) => `ちょい待ちw ${issue}\nもう一回、${retry}`,
    imageRequest: (subject, medium) => `これ実際に画像生成して見てみたいんだけど、${subject}を${medium.prompt}みたいな感じで描いてみて`,
  },
  'spec-freak': {
    id: 'spec-freak',
    open: ({ topic, task, constraint, code }) => [
      `対象: ${topic}`,
      `要求: ${task}`,
      ...(constraint ? [`制約: ${constraint}`] : []),
      '条件: 一般論と前置きを省略',
    ].join('\n') + codeBlock(code),
    follow: ({ reference, task, constraint }) => [
      ...(reference ? [`参照箇所: ${reference}`] : []),
      `追加要求: ${task}`,
      ...(constraint ? [`継続制約: ${constraint}`] : []),
    ].join('\n'),
    scold: (issue, retry) => `検証NG: ${issue}\n再提出条件: ${retry}`,
    imageRequest: (subject, medium) => `画像生成仕様:\n- 被写体: ${subject}\n- 媒体: ${medium.prompt}\n- 出力: 1枚`,
  },
  'blunt-critic': {
    id: 'blunt-critic',
    open: ({ topic, task, constraint, code }) =>
      `${topic}の話。${task}${constraint ? `。逃げ道なしで「${constraint}」を守れ` : ''}。前置きは要らない。` + codeBlock(code),
    follow: ({ reference, task, constraint }) =>
      `${reference ? `「${reference}」が甘すぎる。` : 'きれいごとすぎ。'}${task}${constraint ? `（${constraint}は崩すな）` : ''}。`,
    scold: (issue, retry) => `守れてない。${issue} 言い訳せず${retry}。`,
    imageRequest: (subject, medium) => `${subject}の画像を1枚生成して。見栄えのいい絵は不要、${medium.prompt}で。`,
  },
  'curious-tinker': {
    id: 'curious-tinker',
    open: ({ topic, task, constraint, code }) =>
      `${topic}でちょっと変な実験したい！${task}${constraint ? ` ちなみに縛りは「${constraint}」ね` : ''}。` + codeBlock(code),
    follow: ({ reference, task, constraint }) =>
      `おお面白い！${reference ? `特に「${reference}」のとこ、` : ''}${task}${constraint ? `（${constraint}のまま！）` : ''}`,
    scold: (issue, retry) => `あー惜しい、引っかかった！${issue} もう一回${retry}`,
    imageRequest: (subject, medium) => `これ画像にしてみよう！${subject}を「${medium.prompt}」で1枚生成して`,
  },
  minimalist: {
    id: 'minimalist',
    open: ({ topic, task, constraint, code }) =>
      `${topic}。${task}${constraint ? `。制約: ${constraint}` : ''}。` + codeBlock(code),
    follow: ({ reference, task }) =>
      `${reference ? `「${reference}」について。` : ''}${task}。`,
    scold: (issue, retry) => `${issue} やり直し: ${retry}。`,
    imageRequest: (subject, medium) => `${subject}の画像を生成。${medium.prompt}。`,
  },
  'bilingual-mix': {
    id: 'bilingual-mix',
    open: ({ topic, task, constraint, code }) =>
      `Random idea on ${topic}: ${task}${constraint ? ` / hard constraint: ${constraint}` : ''}. No fluff.` + codeBlock(code),
    follow: ({ reference, task, constraint }) =>
      `${reference ? `Looking at "${reference}", ` : 'Next step: '}${task}${constraint ? ` (keep: ${constraint})` : ''}.`,
    scold: (issue, retry) => `Rule broken: ${issue} Retry cleanly — ${retry}.`,
    imageRequest: (subject, medium) => `Generate an image of ${subject}. Visual style: ${medium.prompt}.`,
  },
  'deadpan-bureaucracy': {
    id: 'deadpan-bureaucracy',
    open: ({ topic, task, constraint, code }) =>
      `件名: ${topic}に関する照会\n${task}${constraint ? `\nなお「${constraint}」を厳守されたい。` : '\n簡潔に回答されたい。'}` + codeBlock(code),
    follow: ({ reference, task, constraint }) =>
      `追加照会${reference ? `（対象: ${reference}）` : ''}。\n${task}${constraint ? `\n条件「${constraint}」は継続とする。` : ''}`,
    scold: (issue, retry) => `不備通知: ${issue}\n至急、${retry}。`,
    imageRequest: (subject, medium) => `添付資料用の画像を1点生成されたい。被写体は「${subject}」、表現形式は${medium.prompt}とする。`,
  },
};

const voiceOrder: readonly VoiceId[] = [
  'terse-engineer',
  'late-night',
  'spec-freak',
  'blunt-critic',
  'curious-tinker',
  'minimalist',
  'bilingual-mix',
  'deadpan-bureaucracy',
];

const lensOrder: readonly LensId[] = [
  'inverter',
  'constraint-hacker',
  'alchemist',
  'failure-archaeologist',
  'micro-obsessive',
  'adversarial-auditor',
  'surreal-visualizer',
  'social-chaos',
];

export function stableHash(...parts: (string | number)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function stableIndex(length: number, ...parts: (string | number)[]): number {
  return parseInt(stableHash(...parts).slice(0, 8), 16) % length;
}

export function derivePersona(identity: string): Persona {
  const voice = voiceOrder[stableIndex(voiceOrder.length, 'voice', identity)]!;
  const lens = lensOrder[stableIndex(lensOrder.length, 'lens', identity)]!;
  const preferredMedia = [...visualMedia].sort((a, b) =>
    stableHash('medium', identity, a.id).localeCompare(stableHash('medium', identity, b.id)));
  const sessionCount = 4 + stableIndex(3, 'session-count', identity); // 4..6 sessions
  const sessionTurns = Array.from({ length: sessionCount }, (_, index) =>
    2 + stableIndex(4, 'session-turns', identity, index)); // 2..5 turns each
  const maxImages = Math.min(sessionCount, 3 + stableIndex(3, 'max-images', identity)); // 3..5 images per run
  return {
    voice,
    lens,
    style: voiceStyles[voice],
    preferredMedia,
    sessionTurns,
    maxImages,
  };
}
