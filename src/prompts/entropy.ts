import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { readRegularFile } from '../storage/files.ts';
import { stableHash } from './personas.ts';

export interface WorldSeed {
  readonly id: string;
  readonly lang: 'ja' | 'en';
  readonly title: string;
  readonly summary: string;
}

export type MemeKind = 'trap-code' | 'concept' | 'claim' | 'artifact';

export interface Meme {
  readonly id: string;
  readonly sourceAccountId: string;
  readonly generation: number;
  readonly kind: MemeKind;
  readonly originTitle: string;
  readonly snippet: string;
  readonly language?: string;
  readonly createdAt: string;
}

export const maxMemeGeneration = 3;
const maxMemeSnippetLength = 480;
const wikiUserAgent = 'chatgpt-cli/2.0 (https://github.com/expgolemclone/chatgpt-cli)';

const jaSkipPattern =
  /曖昧さ回避|一覧|年表|選手|俳優|女優|声優|歌手|アイドル|政治家|実業家|経営者|外交官|活動家|作家|漫画家|小説家|映画監督|アナウンサー|タレント|ミュージシャン|人物|バンド|グループ|軍人|首相|大統領|書記長|皇帝|国王|貴族|画家|作曲家|指揮者|詩人|テレビドラマ|テレビ番組|情報番組|番組宣伝|バラエティ|放送|アニメ|映画|楽曲|シングル|アルバム|ゲームソフト|小説|漫画|メディアミックス|読者参加企画|授賞式|サッカー|野球|プロレス|競馬|競走馬|格闘技|総合格闘技|スポーツクラブ|駅|空港|学校|高校|大学|中学校|小学校|町名|市町村|基礎自治体|行政区画|自治州|コムーネ|の郡|の州|の県|の村|の町|事件|事故|殺人|失踪|選挙|戦争|紛争|虐殺|ナチ|症候群|萎縮症|疾患|障害者|がん|癌/u;

const enSkipPattern =
  /\b(?:disambiguation|list of|footballer|football club|soccer|basketball|baseball|ice hockey|skier|swimmer|boxer|cyclist|athlete|wrestler|fighter|politician|actor|actress|singer|musician|songwriter|novelist|author|painter|engraver|sculptor|composer|director|journalist|diplomat|soldier|general|minister|judge|businessman|entrepreneur|village in|town in|city in|township|county in|municipality in|commune in|parish in|district in|province of|neighborhood|quarter|historic interest|railway station|airport in|school in|university in|album by|song by|single by|film directed|television series|video game|murder of|election|syndrome|disease|cancer|nazi|massacre)\b|\b(?:FC|SC|AFC|UFC)\b/i;

const jaLifeRange = /\d{3,4}年[^。]{0,40}(?:-|–|—|〜)/u;
const enLifeRange = /\(\s*(?:born\b|c\.\s*\d{3,4}|\d{1,2}\s+[A-Z][a-z]+\s+\d{3,4}|[A-Z][a-z]+\s+\d{1,2},?\s+\d{3,4}|\d{4}\s*[–-])/i;

interface WikiMetaPage {
  pageid?: number;
  title?: string;
  length?: number;
  description?: string;
  pageprops?: { disambiguation?: string };
}

interface WikiExtractPage {
  pageid?: number;
  title?: string;
  description?: string;
  extract?: string;
}

function cleanSummary(raw: string, lang: 'ja' | 'en'): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  const trimmed = lang === 'ja'
    ? collapsed.replace(/（[^）]{1,45}）/gu, '').replace(/\s+/g, ' ').trim()
    : collapsed;
  return trimmed.length > 220 ? trimmed.slice(0, 217).trimEnd() + '...' : trimmed;
}

function acceptMeta(page: WikiMetaPage, lang: 'ja' | 'en'): page is WikiMetaPage & { pageid: number; title: string } {
  if (typeof page.pageid !== 'number' || typeof page.title !== 'string' || !page.title.trim()) return false;
  if (page.pageprops?.disambiguation !== undefined) return false;
  if ((page.length ?? 0) < (lang === 'ja' ? 3000 : 4000)) return false;
  if (/^\d{4}年|^\d{4}\s|第\d+回|\(.*(?:映画|漫画|小説|アニメ|楽曲|アルバム|選手|俳優|曖昧さ回避)\)$/.test(page.title)) return false;
  const probe = `${page.title} ${page.description ?? ''}`;
  return !(lang === 'ja' ? jaSkipPattern : enSkipPattern).test(probe);
}

function acceptExtract(page: WikiExtractPage, lang: 'ja' | 'en'): WorldSeed | undefined {
  if (typeof page.pageid !== 'number' || typeof page.title !== 'string') return undefined;
  const extract = typeof page.extract === 'string' ? page.extract.trim() : '';
  if (extract.length < 60) return undefined;
  if (lang === 'ja' && extract.startsWith('『')) return undefined;
  const head = extract.slice(0, 110);
  if ((lang === 'ja' ? jaSkipPattern : enSkipPattern).test(head)) return undefined;
  if ((lang === 'ja' ? jaLifeRange : enLifeRange).test(head)) return undefined;
  const summary = cleanSummary(extract, lang);
  if (summary.length < 40) return undefined;
  const title = page.title.replace(/\s*\([^)]+\)\s*$/, '').trim() || page.title.trim();
  return {
    id: `wiki-${lang}-${page.pageid}`,
    lang,
    title,
    summary,
  };
}

export interface FetchWikiOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  languages?: readonly ('ja' | 'en')[];
}

async function fetchJson(
  url: string,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, {
    headers: { 'user-agent': wikiUserAgent, accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Wikipedia API failed: HTTP ${response.status}`);
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Wikipedia API returned invalid JSON.');
  }
  return data as Record<string, unknown>;
}

async function sampleLanguage(
  lang: 'ja' | 'en',
  targetCount: number,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
  seen: Set<string>,
): Promise<WorldSeed[]> {
  const base = `https://${lang}.wikipedia.org/w/api.php`;
  const results: WorldSeed[] = [];
  for (let attempt = 0; attempt < 4 && results.length < targetCount; attempt++) {
    const metaUrl = `${base}?action=query&format=json&formatversion=2&generator=random&grnnamespace=0&grnfilterredir=nonredirects&grnlimit=50&prop=description|pageprops|info`;
    const meta = await fetchJson(metaUrl, fetchImpl, timeoutMs);
    const pages = ((meta.query as { pages?: WikiMetaPage[] } | undefined)?.pages ?? [])
      .filter(page => acceptMeta(page, lang))
      .sort((a, b) => (b.length ?? 0) - (a.length ?? 0))
      .slice(0, 16);
    if (!pages.length) continue;
    const ids = pages.map(page => page.pageid).join('|');
    const extractUrl = `${base}?action=query&format=json&formatversion=2&pageids=${ids}&prop=extracts|description&exintro=1&explaintext=1&exsentences=2`;
    const detailed = await fetchJson(extractUrl, fetchImpl, timeoutMs);
    for (const page of (detailed.query as { pages?: WikiExtractPage[] } | undefined)?.pages ?? []) {
      const seed = acceptExtract(page, lang);
      if (!seed || seen.has(seed.id)) continue;
      seen.add(seed.id);
      results.push(seed);
      if (results.length >= targetCount) break;
    }
  }
  return results;
}

/** Sample high-signal concepts from live Japanese and English Wikipedia random APIs. */
export async function fetchWikiSeeds(count: number, options: FetchWikiOptions = {}): Promise<WorldSeed[]> {
  if (!Number.isInteger(count) || count < 1) throw new Error('Seed count must be a positive integer.');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const languages = options.languages ?? ['ja', 'en'];
  const seen = new Set<string>();
  const jaTarget = languages.includes('ja') && languages.includes('en')
    ? Math.max(1, Math.ceil(count * 0.75))
    : languages.includes('ja') ? count : 0;
  const enTarget = languages.includes('en') ? Math.max(0, count - jaTarget) : 0;
  const batches = await Promise.all([
    jaTarget > 0 ? sampleLanguage('ja', jaTarget, fetchImpl, timeoutMs, seen) : Promise.resolve([]),
    enTarget > 0 ? sampleLanguage('en', enTarget, fetchImpl, timeoutMs, seen) : Promise.resolve([]),
  ]);
  const combined = batches.flat();
  if (!combined.length) throw new Error('Wikipedia API returned no usable concepts.');
  return combined;
}

const memeKinds = new Set<string>(['trap-code', 'concept', 'claim', 'artifact']);

export function readMemes(filePath: string): Meme[] {
  const raw = readRegularFile(filePath);
  if (raw === undefined) return [];
  const memes: Meme[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { throw new Error(`Invalid meme pool JSONL: ${filePath}`); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid meme record in ${filePath}`);
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.id !== 'string' || !record.id ||
        typeof record.sourceAccountId !== 'string' || !record.sourceAccountId ||
        typeof record.generation !== 'number' || !Number.isInteger(record.generation) || record.generation < 1 ||
        typeof record.kind !== 'string' || !memeKinds.has(record.kind) ||
        typeof record.originTitle !== 'string' || !record.originTitle ||
        typeof record.snippet !== 'string' || !record.snippet.trim() ||
        typeof record.createdAt !== 'string') {
      throw new Error(`Invalid meme fields in ${filePath}`);
    }
    memes.push({
      id: record.id,
      sourceAccountId: record.sourceAccountId,
      generation: record.generation,
      kind: record.kind as MemeKind,
      originTitle: record.originTitle,
      snippet: record.snippet,
      ...(typeof record.language === 'string' && record.language ? { language: record.language } : {}),
      createdAt: record.createdAt,
    });
  }
  return memes.slice(-240);
}

export function createMeme(input: {
  sourceAccountId: string;
  generation: number;
  kind: MemeKind;
  originTitle: string;
  snippet: string;
  language?: string;
}): Meme | undefined {
  if (input.generation > maxMemeGeneration) return undefined;
  const snippet = input.snippet.trim().slice(0, maxMemeSnippetLength).trim();
  if (snippet.length < 16) return undefined;
  const createdAt = new Date().toISOString();
  const id = `meme-${stableHash(input.sourceAccountId, input.kind, input.originTitle, snippet).slice(0, 12)}`;
  return {
    id,
    sourceAccountId: input.sourceAccountId,
    generation: input.generation,
    kind: input.kind,
    originTitle: input.originTitle,
    snippet,
    ...(input.language ? { language: input.language } : {}),
    createdAt,
  };
}

export function appendMeme(filePath: string, meme: Meme): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(meme) + '\n', 'utf8');
}
