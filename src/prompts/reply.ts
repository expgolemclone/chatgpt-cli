export interface CodeBlock {
  readonly language: string;
  readonly code: string;
}

export interface ReplySnapshot {
  readonly text: string;
  readonly codeBlocks: readonly CodeBlock[];
  readonly hasImage: boolean;
}

export interface ReplyAnalysis {
  readonly charCount: number;
  readonly hasImage: boolean;
  readonly firstCode: (CodeBlock & { readonly identifiers: readonly string[]; readonly lineCount: number }) | undefined;
  readonly listItems: readonly string[];
  readonly keySentence: string | undefined;
  readonly hedgingPhrase: string | undefined;
  readonly quotedTerm: string | undefined;
}

const fillerPrefix =
  /^(?:はい|ええ|なるほど|承知|了解|わかりました|面白い|いいですね|素晴らしい|いい質問|それでは|以下|まず|結論から言うと|まとめると|つまり|要するに|sure|certainly|here(?:'s| is| are)|great question|interesting|in summary|overall)/iu;

const hedgingPatterns: readonly RegExp[] = [
  /一長一短/u,
  /バランスが(?:重要|大切)/u,
  /ケースバイケース/u,
  /状況(?:によって|に応じて)異なり/u,
  /総合的に判断/u,
  /適切に(?:設計|管理|対応)/u,
  /どちらにもメリット/u,
  /一概には言え/u,
  /\bdepends on the (?:context|use case|situation)\b/i,
  /\bbalance between\b/i,
  /\bpros and cons\b/i,
];

const identifierPattern =
  /\b(?:function|class|def|fn|func|struct|type|interface)\s+([A-Za-z_][A-Za-z0-9_]{1,32})|\b(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]{1,32})\s*=/g;

const ignoreIdentifiers = new Set(['main', 'test', 'data', 'result', 'value', 'item', 'index', 'temp', 'error']);

export function extractIdentifiers(code: string): string[] {
  const names: string[] = [];
  for (const match of code.matchAll(identifierPattern)) {
    const candidate = match[1] ?? match[2];
    if (candidate && !ignoreIdentifiers.has(candidate) && !names.includes(candidate)) {
      names.push(candidate);
      if (names.length >= 6) break;
    }
  }
  return names;
}

function stripCodeFences(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ');
}

function normalizeProse(text: string): string {
  return stripCodeFences(text).replace(/\r\n/g, '\n').trim();
}

export function extractListItems(prose: string): string[] {
  const items: string[] = [];
  for (const line of prose.split('\n')) {
    const match = line.match(/^\s*(?:[-*・•]|\d+[.)、])\s+(.+)$/u);
    if (!match) continue;
    const cleaned = match[1]!.replace(/\*\*/g, '').replace(/`/g, '').trim();
    if (cleaned.length >= 8) items.push(cleaned.slice(0, 90));
  }
  return items;
}

export function extractKeySentence(prose: string): string | undefined {
  const sentences = prose
    .split(/(?<=[。！？.!?])\s+|\n+/u)
    .map(part => part.replace(/^\s*(?:[#>*\-・•]+|\d+[.)])\s*/u, '').replace(/\*\*/g, '').trim())
    .filter(part => part.length >= 18 && part.length <= 140 && !fillerPrefix.test(part));
  if (!sentences.length) return undefined;
  const ranked = [...sentences].sort((a, b) => {
    const score = (value: string) => {
      let points = Math.min(value.length, 85);
      if (/[「」『』`"']/.test(value)) points += 25;
      if (/\d/.test(value)) points += 15;
      if (/ため|から|原因|破綻|失敗|仕様|構造|限界|問題|矛盾|崩れ/.test(value)) points += 20;
      return points;
    };
    return score(b) - score(a);
  });
  const top = ranked[0]!;
  return top.length > 95 ? top.slice(0, 92).trimEnd() + '...' : top;
}

export function extractQuotedTerm(prose: string): string | undefined {
  const match = prose.match(/[「『]([^「」『』\n]{2,24})[」』]|`([A-Za-z0-9_./:-]{2,32})`|\*\*([^*\n]{2,24})\*\*/u);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

export function analyzeReply(reply: ReplySnapshot): ReplyAnalysis {
  const prose = normalizeProse(reply.text);
  const rawCode = reply.codeBlocks.find(block => block.code.trim().length >= 16);
  const firstCode = rawCode
    ? {
      language: rawCode.language,
      code: rawCode.code.trim(),
      identifiers: extractIdentifiers(rawCode.code),
      lineCount: rawCode.code.trim().split('\n').length,
    }
    : undefined;
  const hedgingMatch = hedgingPatterns.map(pattern => prose.match(pattern)?.[0]).find(Boolean);
  return {
    charCount: prose.length,
    hasImage: reply.hasImage,
    firstCode,
    listItems: extractListItems(prose),
    keySentence: extractKeySentence(prose),
    hedgingPhrase: hedgingMatch,
    quotedTerm: extractQuotedTerm(prose),
  };
}

export type UlipoRule =
  | { readonly kind: 'forbid-char'; readonly char: string; readonly label: string }
  | { readonly kind: 'forbid-katakana'; readonly label: string }
  | { readonly kind: 'max-chars'; readonly limit: number; readonly label: string };

export interface ConstraintCheck {
  readonly violated: boolean;
  readonly count: number;
  readonly evidence: readonly string[];
}

export function checkUlipoRule(reply: ReplySnapshot, rule: UlipoRule): ConstraintCheck {
  const prose = normalizeProse(reply.text);
  if (rule.kind === 'forbid-char') {
    const hits: string[] = [];
    let count = 0;
    for (let index = 0; index < prose.length; index++) {
      if (prose[index] !== rule.char) continue;
      count++;
      if (hits.length < 3) {
        const start = Math.max(0, index - 3);
        const end = Math.min(prose.length, index + 4);
        const snippet = prose.slice(start, end).replace(/\s+/g, '');
        if (snippet && !hits.includes(snippet)) hits.push(snippet);
      }
    }
    return { violated: count > 0, count, evidence: hits };
  }
  if (rule.kind === 'forbid-katakana') {
    const words = [...new Set([...prose.matchAll(/[ァ-ヶー]{2,}/gu)].map(match => match[0]))];
    return { violated: words.length > 0, count: words.length, evidence: words.slice(0, 4) };
  }
  const length = [...prose.replace(/\s+/g, '')].length;
  return { violated: length > rule.limit, count: length, evidence: [`${length}文字`] };
}
