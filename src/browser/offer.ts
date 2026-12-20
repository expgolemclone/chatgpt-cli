import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright';

const surfaces = [
  'dialog', '[role="dialog"]', '[role="alertdialog"]', '[aria-modal="true"]', '[role="alert"]', '[role="status"]', '[role="banner"]',
  '[data-testid*="offer" i]', '[data-testid*="promo" i]', '[data-testid*="banner" i]',
  'button', '[role="button"]', 'a', '[role="link"]', '[role="menuitem"]',
].join(', ');

// Inspect ChatGPT controls, not the conversation, draft, or links to past chats.
export async function visibleOffer(page: Page, seen: string[] = []): Promise<{ text: string; modal: boolean } | undefined> {
  const badges = page.getByText(/^(?:Free offer|Free trial|無料オファー|無料トライアル)$/i);
  return page.locator(surfaces).or(badges).filter({ visible: true }).evaluateAll((elements, seen) => {
    const content = '[data-talvt-turn-state], [data-message-author-role], [data-conversation-role], [data-user-message-bubble], ' +
      '[role="textbox"], textarea, [contenteditable="true"], a[href*="/c/"], [data-testid^="history-item"]';
    const dialog = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
    const benefit = new RegExp([
      /\bfree (?:offer|trial|\d+[- ](?:day|week|month) trial)\b/,
      /\b(?:special|limited[- ]time|exclusive) offer\b/,
      /\b(?:try|get|claim|upgrade to) (?:chatgpt )?(?:plus|pro|go) (?:for )?(?:free|\$0(?:\.00)?)\b/,
      /\b(?:day|week|month|year)s? of (?:chatgpt )?(?:plus|pro|go) (?:for )?free\b/,
      /\b(?:day|week|month|year)s? (?:for )?free\b|\bfree for (?:\d+|one|a) (?:day|week|month|year)s?\b/,
      /\d+\s*%\s*(?:off\b|オフ|割引)|\bsave\s+\d+\s*%/,
      /(?:期間限定|特別)(?:の)?(?:割引|オファー|特典)|半額|初月\s*(?:は|が)?\s*(?:0\s*円|¥0)/,
      /無料\s*(?:の)?(?:オファー|トライアル|体験|お試し|特典)|無料で\s*(?:お試し|試す|(?:ChatGPT )?(?:Plus|Pro|Go))/,
      /(?:Plus|Pro|Go)\s*(?:を|が)?\s*無料|(?:初月|\d+\s*(?:日|週間|[ヶヵかカ]?月|年))\s*(?:間|分)?(?:が|は)?\s*無料/,
    ].map(pattern => pattern.source).join('|'), 'i');
    let banner;
    for (const element of elements) {
      if (!(element instanceof HTMLElement) || element.closest(content + ', [aria-hidden="true"], .sr-only') ||
          element.querySelector(content) || !element.checkVisibility({ opacityProperty: true })) continue;
      for (const label of [element.innerText, element.getAttribute('aria-label'), element.title]) {
        if (!label) continue;
        const text = label.normalize('NFKC').replace(/\s+/g, ' ').trim();
        const match = text.search(benefit);
        if (match < 0 || /\bno free (?:trial|offer)\b|無料(?:体験|トライアル)(?:はありません|なし)/i.test(text)) continue;
        const modal = !!element.closest(dialog);
        const start = text.length > 240 ? Math.max(0, match - 60) : 0;
        const offer = { text: text.slice(start, start + 240), modal };
        if (modal) return offer;
        if (!seen.includes(offer.text)) banner ??= offer;
        break;
      }
    }
    return banner;
  }, seen);
}

// The window is non-activating. Restore only this Edge session, and only on the user's request.
export async function showOfferNotice(page: Page, profile: string, text: string,
  setWindow: (state: 'normal' | 'minimized') => Promise<void>): Promise<void> {
  const notice = execFile('mise.exe', ['exec', '--', 'pwsh', '-NoProfile', '-NonInteractive', '-STA',
    '-File', fileURLToPath(new URL('./offer.ps1', import.meta.url))], {
    windowsHide: true, env: { ...process.env, CHATGPT_CLI_PROFILE: profile, CHATGPT_CLI_OFFER: text },
  });
  const dismiss = () => notice.stdin?.end();
  page.once('close', dismiss);
  let reviewing = false;
  const review = async () => {
    for await (const command of createInterface({ input: notice.stdout! })) {
      if (command !== 'review' || reviewing) continue;
      await setWindow('normal');
      reviewing = true;
    }
  };
  try {
    const [[code]] = await Promise.all([once(notice, 'close'), review()]);
    if (code !== 0) throw new Error('Could not display the ChatGPT offer window.');
  } finally {
    page.off('close', dismiss);
    dismiss();
    if (reviewing && !page.isClosed()) await setWindow('minimized');
  }
}
