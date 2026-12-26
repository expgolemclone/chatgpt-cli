import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AccessStateError, availableForVisit, checkAccessCooldown, deferAccess } from '../browser/access.ts';
import { AccessBlockedError, emailPattern } from '../browser/account.ts';
import { openUsageReport } from '../browser/chromium.ts';
import { assertProfileDirectory, listProfiles, type Profile } from '../browser/profiles.ts';
import { accountKey, readSendHistory } from '../storage/history.ts';
import { readRegularFile, replaceRegularFile } from '../storage/files.ts';
import { tryAcquirePathLock } from '../storage/lock.ts';
import type { Snapshot, User, Workspace } from './capture.ts';
import { collectProfile, failure, type Progress } from './collect.ts';
import { readLedger } from './ledger.ts';

interface Row {
  user: User; space: Workspace; profiles: string[];
  state: 'previous' | 'waiting' | 'loading' | 'done' | 'disabled' | 'failed';
  data?: Snapshot;
}
interface Visit {
  name: string; state: 'waiting' | 'running' | 'done' | 'busy' | 'failed' | 'stopped';
  notes: string[];
}
export interface Report {
  started: number; updated: number; finished: boolean;
  profiles: Visit[]; rows: Row[]; unmatched: string[]; notices: string[];
}

const template = readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8');
const marker = '<script id="report" type="application/json">';
export function html(report: Report): string {
  return template.replace(marker, () => marker + JSON.stringify(report).replaceAll('<', '\\u003c'));
}

export function previous(contents?: string): Row[] {
  if (!contents) return [];
  const start = contents.indexOf(marker);
  if (start !== -1) {
    const from = start + marker.length;
    const data = JSON.parse(contents.slice(from, contents.indexOf('</script>', from))) as Report;
    if (Array.isArray(data.rows)) return data.rows.filter(r => r.data && r.user?.id && r.space?.id)
      .map(r => ({ ...r, state: 'previous' }));
  }
  throw new Error('Refusing to overwrite an unrecognized usage.html.');
}

async function inventory(base: string, profiles: Profile[], notices: string[]) {
  const candidates = new Map<string, string>();
  const add = (email: string) => candidates.set(accountKey(email), email);
  for (const p of profiles) if (emailPattern.test(p.name)) add(p.name);
  const { REPOMAP_ROOT: root, REPOMAP_PROFILE: machine } = process.env;
  if (root && machine) {
    try {
      const { repositoryPath } = await import(pathToFileURL(join(root, 'repomap.mjs')).href);
      const repo = await repositoryPath(root, machine, 'expgolemclone/chatgpt-accounts');
      for (const entry of readLedger(join(repo, 'data', 'usage.csv')).rows) {
        if (entry.kind === 'email' && entry.state !== 'なし') add(entry.value);
      }
    } catch { notices.push('アカウント台帳を照合できません'); }
  } else notices.push('アカウント台帳の配置が未設定です');
  try {
    const { latestById } = readSendHistory(join(base, 'logs'));
    for (const profile of profiles) {
      const id = latestById.get(profile.id)?.accountId;
      if (id && !candidates.has(id)) candidates.set(id, profile.name + ' · 履歴 ' + id.slice(0, 8));
    }
  } catch { notices.push('過去のアカウント履歴を照合できません'); }
  return candidates;
}

export function tracker(report: Report, visit: Visit, candidates: Map<string, string>, update: () => void): Progress {
  const lookup = (user: User, space: Workspace) =>
    report.rows.find(r => r.user.id === user.id && r.space.id === space.id)!;
  return {
    candidate(address) {
      if (!report.rows.some(r => r.state !== 'previous' && r.user.email.toLowerCase() === address)) {
        candidates.set(accountKey(address), address);
        report.unmatched = [...candidates.values()];
      }
    },
    discover(user, spaces) {
      candidates.delete(accountKey(user.email));
      report.unmatched = [...candidates.values()];
      for (const space of spaces) {
        let row = lookup(user, space);
        if (!row || row.state === 'previous') {
          if (!row) {
            row = { user, space, profiles: [], state: 'waiting' };
            report.rows.push(row);
          }
          Object.assign(row, { user, space, profiles: [], state: space.disabled ? 'disabled' : 'waiting' });
        }
        if (!row.profiles.includes(visit.name)) row.profiles.push(visit.name);
      }
      update();
    },
    claim(user, space) {
      const row = lookup(user, space);
      if (row.state !== 'waiting') return false;
      row.state = 'loading';
      update();
      return true;
    },
    save(user, space, data) {
      Object.assign(lookup(user, space), { user, space, data, state: 'done' });
      update();
    },
    miss(user, space, message) {
      lookup(user, space).state = 'failed';
      visit.notes.push(space.name + ': ' + message);
      update();
    },
    note(message) { visit.notes.push(message); },
  };
}

export async function usageReport(root: string, open: boolean): Promise<void> {
  const profiles = listProfiles(root);
  if (!profiles.length) throw new Error('No dedicated profiles. Run chatgpt-cli login to create one.');
  const base = dirname(root);
  assertProfileDirectory(base, true);
  const file = join(base, 'usage.html');
  const release = await tryAcquirePathLock(file);
  if (!release) {
    console.log('Usage collection is already running: ' + file);
    if (open && readRegularFile(file)) await openUsageReport(file);
    return;
  }
  try {
    let contents = readRegularFile(file);
    const report: Report = {
      started: Date.now(), updated: 0, finished: false, rows: previous(contents),
      profiles: profiles.map(p => ({ name: p.name, state: 'waiting', notes: [] })), unmatched: [], notices: [],
    };
    const update = (force = false) => {
      if (!force && Date.now() - report.updated < 1500) return;
      report.updated = Date.now();
      const next = html(report);
      replaceRegularFile(file, next, contents);
      contents = next;
    };
    update(true);
    console.log(file);
    if (open) {
      try { await openUsageReport(file); }
      catch { report.notices.push('表示用の Edge を起動できません. HTML を直接開いてください'); }
    }
    const candidates = await inventory(base, profiles, report.notices);
    report.unmatched = [...candidates.values()];
    const stop = new AbortController();
    const { browserHeadroom } = await import('../browser/processes.ts');
    const gib = 1024 ** 3;
    const workers = Math.min(profiles.length, 5, Math.max(1, Math.floor((browserHeadroom() / gib - 1) / 1.5)));
    // Start large memberships first. History only orders the queue, never decides who is included.
    const queue = profiles.map((p, index) => ({
      index, size: report.rows.filter(r => r.profiles.includes(p.name)).length,
    })).sort((a, b) => b.size - a.size);
    let index = 0;
    async function worker() {
      while (!stop.signal.aborted && index < profiles.length) {
        const i = queue[index++]!.index;
        const profile = profiles[i]!;
        const visit = report.profiles[i]!;
        visit.state = 'running';
        let unlock;
        try {
          checkAccessCooldown(root);
          unlock = await tryAcquirePathLock(profile.path);
          // No send/browse pacing. Only unrelated profiles can be visited concurrently.
          if (!unlock || !await availableForVisit(profile)) {
            visit.state = 'busy';
            continue;
          }
          checkAccessCooldown(profile.path);
          stop.signal.throwIfAborted();
          if (browserHeadroom() < 1.5 * gib) {
            visit.state = 'stopped';
            report.notices.push('メモリ不足のため新しい Edge の起動を中止しました');
            return;
          }
          await collectProfile(profile, tracker(report, visit, candidates, update), stop);
          visit.state = 'done';
        } catch (error) {
          visit.state = 'failed';
          if (error instanceof AccessBlockedError) {
            visit.notes.push('アクセス制限で停止しました');
            const until = await deferAccess(root, error.retryAt);
            report.notices.push('アクセス制限で停止. 再開可能時刻 ' + until);
          } else if (error instanceof AccessStateError) {
            visit.notes.push(error.message);
            try { checkAccessCooldown(root); } catch { stop.abort(); report.notices.push(error.message); }
          } else if (stop.signal.aborted) visit.state = 'stopped';
          else visit.notes.push(failure(error));
        } finally {
          await unlock?.();
          update();
        }
      }
    }
    const results = await Promise.allSettled(Array.from({ length: workers }, worker));
    for (const v of report.profiles) if (v.state === 'waiting' || v.state === 'running') v.state = 'stopped';
    report.rows = report.rows.filter(r => r.state !== 'previous' ||
      report.profiles.some(p => p.state !== 'done' && r.profiles.includes(p.name)));
    for (const row of report.rows) if (row.state === 'waiting' || row.state === 'loading') row.state = 'failed';
    report.finished = true;
    update(true);
    const rejected = results.find(r => r.status === 'rejected');
    if (rejected) throw rejected.reason;
    const done = report.rows.filter(r => r.state === 'done');
    const users = new Set(done.map(r => r.user.id)).size;
    const failed = report.profiles.filter(p => p.state !== 'done').length;
    const partial = done.filter(r => r.data?.issues.length || r.data?.details.admin?.status).length;
    console.log(`${users} accounts, ${done.length}/${report.rows.length} memberships, ${failed} unavailable profiles, ` +
      `${partial} with incomplete details, ${report.unmatched.length} unconfirmed candidates, ` +
      `${Math.round((report.updated - report.started) / 1000)}s.`);
    if (failed || report.rows.some(r => r.state === 'failed')) process.exitCode = 1;
  } finally {
    await release();
  }
}
