import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright';
import type { AccessOptions, ChallengeEvent } from './account.ts';

export function manualVerification(browser: { onChallenge(event: ChallengeEvent): Promise<void> },
  report?: AccessOptions['onChallenge']) {
  return {
    manualVerificationMs: 5 * 60_000,
    onChallenge: async (event: ChallengeEvent) => {
      await report?.(event);
      await browser.onChallenge(event);
    },
  };
}

function startNotice(kind: 'Verification' | 'Offer', env: NodeJS.ProcessEnv) {
  return execFile('mise.exe', ['exec', '--', 'pwsh', '-NoProfile', '-NonInteractive', '-STA',
    '-File', fileURLToPath(new URL('./notice.ps1', import.meta.url)), kind], {
    windowsHide: true, env: { ...process.env, ...env },
  }, kind === 'Verification' ? error => {
    if (error) console.error('Could not display the verification notice.');
  } : undefined);
}

export function showVerificationNotice(deadline: string): () => void {
  const notice = startNotice('Verification', { CHATGPT_CLI_DEADLINE: deadline });
  return () => notice.stdin?.end();
}

// The window is non-activating. Restore only this Edge session, and only on the user's request.
export async function showOfferNotice(page: Page, profile: string, text: string,
  setWindow: (state: 'normal' | 'minimized') => Promise<void>): Promise<void> {
  const notice = startNotice('Offer', { CHATGPT_CLI_PROFILE: profile, CHATGPT_CLI_OFFER: text });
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
