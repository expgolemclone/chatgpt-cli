import { runtimeCases } from './runtime.ts';
import { dataCases } from './data.ts';
import { codexCases } from './codex.ts';
import { apiCases } from './api.ts';
import { businessCases } from './business.ts';

export const companies = [
  { employees: 6800, industry: '製造会社' },
  { employees: 12500, industry: '金融機関' },
  { employees: 4200, industry: '物流会社' },
  { employees: 18600, industry: '通信会社' },
  { employees: 8500, industry: 'SIer' },
  { employees: 30000, industry: '小売会社' },
] as const;

interface CaseGroup {
  topic: string;
  team: string;
  includeSize: boolean;
  cases: Record<string, readonly [string, string, string, string, string]>;
}

export const catalog: CaseGroup[] = [
  { topic: 'runtime', team: '開発基盤チーム', includeSize: false, cases: runtimeCases },
  { topic: 'data', team: 'SREチーム', includeSize: false, cases: dataCases },
  { topic: 'codex', team: '開発部門', includeSize: true, cases: codexCases },
  { topic: 'api', team: 'DX推進室', includeSize: false, cases: apiCases },
  { topic: 'business', team: 'IT企画部', includeSize: true, cases: businessCases },
];
