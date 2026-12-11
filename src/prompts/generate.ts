import { createHash } from 'node:crypto';
import { promptKinds } from './catalog.ts';
import { roles, workplaces } from './workplaces.ts';

export interface Prompt {
  id: string;
  text: string;
}

const codeTopic = (text: string): string => {
  const language = text.match(/```(\w+)\n/)?.[1];
  if (language === 'js' || language === 'ts') return 'web';
  if (language === 'sql' || language === 'python') return language;
  return 'systems';
};

const catalog = promptKinds.flatMap((kind, category) => kind.prompts.map(prompt => ({
  id: `${kind.id}-${prompt.id}`,
  text: kind.prefix + prompt.text,
  topic: 'topic' in prompt ? prompt.topic : codeTopic(prompt.text),
  category,
})));
export const maxPrompts = catalog.length;

const rank = (...parts: (string | number)[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const indexFor = (kind: string, profileId: string, length: number) =>
  parseInt(rank(kind, profileId).slice(0, 8), 16) % length;

export function profileTraits(profileId: string) {
  const workplace = workplaces[indexFor('workplace', profileId, workplaces.length)]!;
  const role = roles[indexFor('role', profileId, roles.length)]!;
  const weights = indexFor('focus', profileId, 2) === 0 ? [12, 8, 5] : [5, 8, 12];
  const topics = promptKinds.map((_, category) => [...new Set(catalog
    .filter(prompt => prompt.category === category).map(prompt => prompt.topic))]
    .sort((a, b) => rank('topic', profileId, category, a).localeCompare(rank('topic', profileId, category, b))));
  return { workplace, role, weights, topics };
}

/** Plan from each profile's attempted sends, preferring distinct prompts within the batch. */
export function generateBatches(profileIds: string[], seed: string, count = 5,
  histories: ReadonlyMap<string, ReadonlyMap<string, number>> = new Map()): Prompt[][] {
  if (!Number.isInteger(count) || count < 1 || count > maxPrompts) {
    throw new Error(`Prompt count must be between 1 and ${maxPrompts}.`);
  }

  const compareAge = (a: number, b: number) => a === b ? 0 : a < b ? -1 : 1;
  const profiles = profileIds.map(profileId => {
    const traits = profileTraits(profileId);
    return {
      traits,
      history: histories.get(profileId) ?? new Map<string, number>(),
      prompts: [] as Prompt[],
      chosen: new Set<string>(),
      used: Array<number>(promptKinds.length).fill(0),
      ranked: catalog.map(prompt => ({ ...prompt, rank: rank(seed, profileId, prompt.id) })),
    };
  });
  const batchUsed = new Set<string>();
  for (let index = 0; index < count; index++) {
    for (const profile of profiles) {
      const categories = promptKinds.map((_, category) => category)
        .filter(category => profile.used[category]! < promptKinds[category]!.prompts.length)
        .sort((a, b) => profile.used[a]! * profile.traits.weights[b]! - profile.used[b]! * profile.traits.weights[a]! || a - b);
      const category = categories[0]!;
      const eligible = profile.ranked.filter(prompt => prompt.category === category && !profile.chosen.has(prompt.id));
      const unused = eligible.filter(prompt => !batchUsed.has(prompt.id));
      const choices = unused.length ? unused : eligible;
      choices.sort((a, b) => {
        const topicOrder = profile.traits.topics[category]!;
        const topicDifference = topicOrder.indexOf(a.topic) - topicOrder.indexOf(b.topic);
        const first = profile.history.get(a.id) ?? Number.NEGATIVE_INFINITY;
        const second = profile.history.get(b.id) ?? Number.NEGATIVE_INFINITY;
        const attempted = Number(profile.history.has(a.id)) - Number(profile.history.has(b.id));
        return attempted || topicDifference || compareAge(first, second) || a.rank.localeCompare(b.rank) || a.id.localeCompare(b.id);
      });
      const chosen = choices[0]!;
      const context = category === 2 ? `架空の設定: ${profile.traits.workplace}で${profile.traits.role}.\n` : '';
      profile.prompts.push({ id: chosen.id, text: context + chosen.text });
      profile.chosen.add(chosen.id);
      profile.used[category]!++;
      batchUsed.add(chosen.id);
    }
  }
  return profiles.map(profile => profile.prompts);
}
