import { maxMemeGeneration, type Meme, type WorldSeed } from './entropy.ts';
import { derivePersona, stableHash, type Persona } from './personas.ts';
import {
  createProtocolRun,
  orderProtocolsForPersona,
  type Prompt,
  type ProtocolId,
  type ProtocolRun,
} from './protocols.ts';
import type { ReplySnapshot } from './reply.ts';

export type { Prompt } from './protocols.ts';

export interface SessionPreview {
  readonly protocol: ProtocolId;
  readonly maxTurns: number;
  readonly allowImage: boolean;
  readonly medium: string;
  readonly source:
    | { readonly kind: 'wiki'; readonly id: string; readonly lang: 'ja' | 'en'; readonly title: string }
    | { readonly kind: 'meme'; readonly id: string; readonly originTitle: string; readonly generation: number; readonly wikiTitle: string };
  readonly summary: string;
  readonly opening: Prompt;
  readonly followUpModes: readonly string[];
}

export interface SessionDriver {
  readonly protocol: ProtocolId;
  readonly maxTurns: number;
  readonly allowImage: boolean;
  nextTurn(turnIndex: number, lastReply?: ReplySnapshot): Prompt | null;
  extractMeme(): Meme | undefined;
  preview(): SessionPreview;
}

export interface ProfilePlan {
  readonly identity: string;
  readonly persona: Persona;
  readonly sessions: SessionDriver[];
}

function usedSourceIds(history: ReadonlyMap<string, number>): Set<string> {
  const used = new Set<string>();
  for (const promptId of history.keys()) {
    const match = promptId.match(/^dyn:[^:]+:([^:]+):t\d+$/);
    if (match?.[1]) used.add(match[1]);
  }
  return used;
}

function selectWorldSeed(
  worldSeeds: readonly WorldSeed[],
  identity: string,
  runSeed: string,
  sessionIndex: number,
  profileUsed: Set<string>,
  batchUsed: Set<string>,
): WorldSeed {
  if (!worldSeeds.length) throw new Error('At least one world seed is required.');
  const ranked = [...worldSeeds].sort((a, b) => {
    const seenSelf = Number(profileUsed.has(a.id)) - Number(profileUsed.has(b.id));
    if (seenSelf) return seenSelf;
    const seenBatch = Number(batchUsed.has(a.id)) - Number(batchUsed.has(b.id));
    if (seenBatch) return seenBatch;
    return stableHash('seed-pick', identity, runSeed, sessionIndex, a.id)
      .localeCompare(stableHash('seed-pick', identity, runSeed, sessionIndex, b.id));
  });
  const chosen = ranked[0]!;
  profileUsed.add(chosen.id);
  batchUsed.add(chosen.id);
  return chosen;
}

function selectParentMeme(
  memePool: readonly Meme[],
  identity: string,
  runSeed: string,
  sessionIndex: number,
  profileUsed: Set<string>,
  batchUsed: Set<string>,
): Meme | undefined {
  const candidates = memePool.filter(meme =>
    meme.generation < maxMemeGeneration &&
    meme.sourceAccountId !== identity &&
    !profileUsed.has(meme.id) &&
    !batchUsed.has(meme.id));
  if (!candidates.length) return undefined;
  candidates.sort((a, b) => {
    const genOrder = a.generation - b.generation;
    if (genOrder) return genOrder;
    return stableHash('meme-pick', identity, runSeed, sessionIndex, a.id)
      .localeCompare(stableHash('meme-pick', identity, runSeed, sessionIndex, b.id));
  });
  const chosen = candidates[0]!;
  profileUsed.add(chosen.id);
  batchUsed.add(chosen.id);
  return chosen;
}

export interface PlanOptions {
  readonly identity: string;
  readonly seed: string;
  readonly worldSeeds: readonly WorldSeed[];
  readonly memePool: readonly Meme[];
  readonly history?: ReadonlyMap<string, number>;
  readonly batchUsedSources?: Set<string>;
}

/** Build a dynamic, reply-driven session plan for one profile or verified account. */
export function createProfilePlan(options: PlanOptions): ProfilePlan {
  const { identity, seed, worldSeeds, memePool } = options;
  const persona = derivePersona(identity);
  const profileUsed = usedSourceIds(options.history ?? new Map());
  const batchUsed = options.batchUsedSources ?? new Set<string>();
  const protocolOrder = orderProtocolsForPersona(identity, seed, persona.lens);
  const sessionCount = persona.sessionTurns.length;
  const imageSlots = new Set(
    persona.sessionTurns
      .map((turns, index) => ({ turns, index }))
      .sort((a, b) => b.turns - a.turns || a.index - b.index)
      .slice(0, persona.maxImages)
      .map(item => item.index),
  );
  let nonParasiteCursor = 0;
  let parasiteSlots = 0;

  const sessions: SessionDriver[] = [];
  for (let sessionIndex = 0; sessionIndex < sessionCount; sessionIndex++) {
    const maxTurns = persona.sessionTurns[sessionIndex]!;
    const medium = persona.preferredMedia[sessionIndex % persona.preferredMedia.length]!;
    const worldSeed = selectWorldSeed(worldSeeds, identity, seed, sessionIndex, profileUsed, batchUsed);
    const allowImage = imageSlots.has(sessionIndex);

    // Reserve non-parasite fallback protocol upfront; parasite activates if a foreign meme is available.
    const nonParasiteProtocols = protocolOrder.filter(id => id !== 'meme-parasite');
    const baseProtocol = nonParasiteProtocols[nonParasiteCursor++ % nonParasiteProtocols.length]!;
    const prefersParasite = protocolOrder.indexOf('meme-parasite') <= 3 ? sessionIndex >= 1 : sessionIndex >= 2;
    const canTryParasite = prefersParasite && parasiteSlots < 2;
    if (canTryParasite) parasiteSlots++;

    let activeRun: ProtocolRun | undefined;
    let activeMeme: Meme | undefined;
    const resolveRun = (): ProtocolRun => {
      if (activeRun) return activeRun;
      const parentMeme = canTryParasite
        ? selectParentMeme(memePool, identity, seed, sessionIndex, profileUsed, batchUsed)
        : undefined;
      activeMeme = parentMeme;
      const chosenProtocol: ProtocolId = parentMeme ? 'meme-parasite' : baseProtocol;
      activeRun = createProtocolRun(chosenProtocol, {
        accountId: identity,
        seed,
        sessionIndex,
        maxTurns,
        allowImage,
        persona,
        worldSeed,
        medium,
        ...(parentMeme ? { parentMeme } : {}),
      });
      return activeRun;
    };

    sessions.push({
      get protocol() { return resolveRun().id; },
      maxTurns,
      allowImage,
      nextTurn(turnIndex, lastReply) {
        if (turnIndex < 0 || turnIndex >= maxTurns) return null;
        const run = resolveRun();
        if (turnIndex === 0) return run.open();
        if (!lastReply) return null;
        return run.follow(turnIndex, lastReply);
      },
      extractMeme() {
        return activeRun?.extractMeme();
      },
      preview() {
        const run = resolveRun();
        const opening = run.open();
        return {
          protocol: run.id,
          maxTurns,
          allowImage,
          medium: medium.label,
          source: activeMeme
            ? {
              kind: 'meme',
              id: activeMeme.id,
              originTitle: activeMeme.originTitle,
              generation: activeMeme.generation,
              wikiTitle: worldSeed.title,
            }
            : {
              kind: 'wiki',
              id: worldSeed.id,
              lang: worldSeed.lang,
              title: worldSeed.title,
            },
          summary: run.summary,
          opening,
          followUpModes: run.followUpModes,
        };
      },
    });
  }

  return { identity, persona, sessions };
}

export function requiredWorldSeedCount(profileCount: number): number {
  return Math.max(8, Math.min(48, profileCount * 4));
}
