import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, Response } from 'playwright';
import { checkAccessCooldown, deferAccess } from '../browser/access.ts';
import { assertProfileDirectory } from '../browser/profiles.ts';
import type { Fields, Workspace } from './capture.ts';

const admin = 'https://admin.openai.com';

/** The owner console is separate from a member's allowance. Never request its APIs or read payment details. */
export async function readAdminUsage(base: string, browser: { openBackgroundTab(): Promise<Page> }, space: Workspace,
  guard: () => void): Promise<Fields | undefined> {
  if (space.structure !== 'workspace' || !['account-owner', 'account-admin'].includes(space.role)) return;
  const result: Fields = {};
  if (!/^[a-z0-9-]+$/i.test(space.id)) return { status: '所属 ID 未確認' };
  const path = '/workspace/' + space.id;
  // The Admin Console has its own permission boundary and access restrictions.
  const directory = join(base, 'admin-access');
  let page: Page | undefined;
  let block: { status: number; retryAt: number } | undefined;
  let denied = 0;
  const watch = (response: Response) => {
    const url = new URL(response.url());
    if (url.origin !== admin) return;
    const status = response.status();
    const headers = response.headers();
    if (status === 429 || headers['cf-mitigated'] === 'challenge' || status === 403 && headers['retry-after']) {
      const retry = headers['retry-after'] ?? '';
      const retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
      block = { status, retryAt: Math.max(block?.retryAt ?? 0, Number.isFinite(retryAt) ? retryAt : 0) };
    } else if ((status === 401 || status === 403) && (url.pathname.startsWith(path) ||
        /billing|credits|analytics|observability/.test(url.pathname))) denied = status;
  };
  try {
    for (const section of ['billing', 'analytics/credits', 'analytics']) {
      guard();
      if (existsSync(directory)) checkAccessCooldown(directory);
      if (!page) {
        page = await browser.openBackgroundTab();
        page.on('response', watch);
      }
      const expected = path + '/' + section;
      await page.goto(admin + expected, { waitUntil: 'domcontentloaded', timeout: 12_000 });
      const until = Date.now() + 6000;
      while (Date.now() < until && !block && !denied) {
        guard();
        const url = new URL(page.url());
        if (url.origin !== admin || url.pathname !== expected) return { ...result, status: '管理画面の認証または所属先を確認できません' };
        // Only collect numeric labels on the usage cards. Do not collect member directories or invoices.
        const lines = await page.locator('main').evaluateAll(elements => elements.flatMap(el =>
          (el as HTMLElement).innerText.split('\n').map(s => s.trim()).filter(s =>
            s.length < 160 && /\d/.test(s) && /credits?|usage|tokens?|balance|limit|spend|messages?|クレジット|使用量|利用状況|トークン|残高|上限|消費|メッセージ/i.test(s)
            && !/@|https?:|[•*]{3}|支払|payment|card|invoice|請求書|カード/i.test(s))));
        if (lines.length) {
          result[section] = [...new Set(lines)];
          break;
        }
        await page.waitForTimeout(200);
      }
      if (block) return { ...result, status: '管理画面のアクセス制限 · HTTP ' + block.status };
      if (denied) return { ...result, status: '管理画面を参照できません · HTTP ' + denied };
      if (!result[section]) result[section] = '集計値なし';
    }
    return result;
  } catch (error) {
    const status = error instanceof Error && error.message.startsWith('access_cooldown_until_')
      ? '管理画面はアクセス制限中 · ' + error.message.slice('access_cooldown_until_'.length)
      : '管理画面を読み込めません';
    return { ...result, status };
  } finally {
    page?.off('response', watch);
    await page?.close().catch(() => {});
    if (block) {
      assertProfileDirectory(directory, false);
      mkdirSync(directory, { recursive: true });
      await deferAccess(directory, block.retryAt);
    }
  }
}
