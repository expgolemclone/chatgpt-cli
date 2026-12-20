import { createHash } from 'node:crypto';
import { catalog, companies } from './catalog.ts';

export interface Prompt {
  id: string;
  text: string;
}

const rank = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const groups = catalog.map(({ topic, team, includeSize, cases }) => ({
  team, includeSize,
  cases: Object.entries(cases).map(([name, questions]) => {
    const id = `${topic}:${name}`;
    return { id, prompts: questions.map((text, index) => ({ id: `${id}:${index + 1}`, text })) };
  }),
}));
export const sessionCount = groups.length;

/** Rotate the entire case if any of its questions was attempted, even in an interrupted session. */
export function generateSessions(identity: string, seed: string, history: ReadonlyMap<string, number> = new Map(),
  usedCases = new Set<string>()): Prompt[][] {
  const company = companies[parseInt(rank('company', identity).slice(0, 8), 16) % companies.length]!;
  return groups.map(group => {
    const choices = group.cases.map(item => ({
      ...item,
      last: Math.max(...item.prompts.map(prompt => history.get(prompt.id) ?? -Infinity)),
      used: usedCases.has(item.id),
      rank: rank(seed, identity, item.id),
    }));
    choices.sort((a, b) => {
      if (a.last !== b.last) return a.last - b.last;
      return Number(a.used) - Number(b.used) || a.rank.localeCompare(b.rank);
    });
    const chosen = choices[0]!;
    usedCases.add(chosen.id);
    const size = group.includeSize ? `従業員${company.employees}人の` : '';
    const context = `架空のケース: ${size}${company.industry}の${group.team}. この会話ではテキストのみで回答してください.\n`;
    return chosen.prompts.map(({ id, text }, index) => ({ id, text: index === 0 ? context + text : text }));
  });
}
