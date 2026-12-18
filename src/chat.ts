import { basename } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { JSHandle, Locator, Page, Response } from 'playwright';
import type { Prompt } from './prompts/engine.ts';
import type { ReplySnapshot } from './prompts/reply.ts';
import { AccessBlockedError, CloudflareChallengeError, assertAccess, isLoginSurface, observeAccount,
  type AccessOptions, type ChallengeEvent, type Plan } from './browser/account.ts';
import { classifyProfile, inspectPage } from './browser/inspect.ts';

export class ProfileNotReadyError extends Error {}
export class LoginRequiredError extends ProfileNotReadyError {}
export class AccountMismatchError extends ProfileNotReadyError {}
export class BusinessAccountError extends Error {
  readonly email: string | undefined;
  constructor(message: string, email?: string) { super(message); this.email = email; }
}

export interface ChatSession {
  nextTurn(turnIndex: number, lastReply?: ReplySnapshot): Prompt | null | Promise<Prompt | null>;
}

export interface ChatOptions extends AccessOptions {
  url?: string;
  readyTimeoutMs?: number;
  answerTimeoutMs?: number;
  expectedEmail?: string;
  onAccount?: (email: string, personalPlan: Plan['personal']) => void | Promise<void>;
  beforeSend?: () => Promise<void>;
  onEvent?: (event: 'sending' | 'sent' | 'completed', prompt: Prompt, round: number) => void;
}

const stopName = /^(Stop generating|Stop streaming|生成を停止する|生成を停止|停止)$/i;

async function composerText(composer: Locator): Promise<string> {
  return composer.evaluate(element =>
    element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
      ? element.value : element instanceof HTMLElement ? element.innerText : element.textContent ?? '');
}

function hasCompletedReply(
  page: Page,
  prior: JSHandle<Set<Element>> | null,
  submitted: string | null,
): Promise<boolean> {
  return page.evaluate(({ prior, submitted }) => {
    const elements = Array.from(document.querySelectorAll('[data-talvt-turn-state]'));
    const turn = elements.at(-1);
    if (!turn || (prior ? prior.has(turn) : submitted !== null && elements.length !== 1)
        || turn.getAttribute('data-talvt-turn-state') !== 'complete') return false;
    if (submitted !== null) {
      const bubble = turn.querySelector<HTMLElement>('[data-user-message-bubble], [data-message-author-role="user"]');
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
      if (!bubble) return false;
      // Long messages have a localized expand affordance inside the message bubble.
      const actual = normalize(bubble.innerText), expected = normalize(submitted);
      if (actual !== expected && actual !== expected + ' … 展開' && actual !== expected + ' … Expand') return false;
    }
    // Image-only turns can lose their assistant heading when the final gallery replaces the progress UI.
    const gallery = turn.querySelector('[data-testid="generated-image-gallery"]');
    if (!gallery) return turn.querySelector('[data-conversation-role="assistant"]') !== null;
    return Array.from(gallery.querySelectorAll<HTMLImageElement>('[data-testid="generated-image-preview"] img'))
      .some(image => image.complete && image.naturalWidth > 0);
  }, { prior, submitted });
}

async function readReply(page: Page): Promise<ReplySnapshot> {
  return page.evaluate(() => {
    const turn = Array.from(document.querySelectorAll('[data-talvt-turn-state]')).at(-1);
    if (!turn) return { text: '', codeBlocks: [], hasImage: false };
    const hasImage = turn.querySelector('[data-testid="generated-image-gallery"]') !== null;
    const heading = turn.querySelector<HTMLElement>('[data-conversation-role="assistant"]');
    const container = heading?.parentElement ?? turn.querySelector<HTMLElement>('[data-turn-activity-window]');
    if (!container) return { text: '', codeBlocks: [], hasImage };
    const codeBlocks = Array.from(container.querySelectorAll('pre')).map(pre => {
      const code = pre.querySelector('code');
      const target = code ?? pre;
      const langClass = Array.from(target.classList).find(name => name.startsWith('language-'));
      return {
        language: langClass ? langClass.slice('language-'.length) : '',
        code: (target.textContent ?? '').trim(),
      };
    }).filter(block => block.code.length > 0);
    const parts = Array.from(container.children)
      .filter(child => child !== heading)
      .map(child => (child instanceof HTMLElement ? child.innerText : child.textContent ?? '').trim())
      .filter(Boolean);
    const text = parts.join('\n').trim();
    return { text, codeBlocks, hasImage };
  });
}

interface ImageTurn {
  prompt: Prompt;
  expectedEmail?: string;
  references?: string[];
  save: (turn: Locator) => Promise<void>;
}

/** Free batches and single Plus images share one guarded submission and acknowledgement path. */
export async function runChat(page: Page, request: Prompt[] | ChatSession | ImageTurn, options: ChatOptions = {}): Promise<void> {
  const image = !Array.isArray(request) && 'save' in request ? request : undefined;
  const session = !Array.isArray(request) && 'nextTurn' in request ? request : undefined;
  const nextPrompt = async (index: number, lastReply?: ReplySnapshot): Promise<Prompt | null> => {
    if (image) return index === 0 ? image.prompt : null;
    if (session) return session.nextTurn(index, lastReply);
    return (request as Prompt[])[index] ?? null;
  };
  const url = options.url ?? 'https://chatgpt.com/';
  const origin = new URL(url).origin;
  const pollMs = options.pollMs ?? 500;
  const readyTimeoutMs = options.readyTimeoutMs ?? 60_000;
  const answerTimeoutMs = options.answerTimeoutMs ?? 600_000;
  const cancellation = options.signal ? { signal: options.signal } : {};
  const actionOptions = { timeout: readyTimeoutMs, ...cancellation };
  let stage: NonNullable<ChallengeEvent['stage']> = 'navigation';
  const onChallenge = (event: ChallengeEvent) => options.onChallenge?.({ ...event, stage });
  const accessOptions = { ...options, onChallenge };
  const { account, dispose } = observeAccount(page, origin, onChallenge);
  let expectedEmail = (image?.expectedEmail ?? options.expectedEmail)?.toLowerCase();
  const businessAccount = () => new BusinessAccountError('Business account detected; this profile will be skipped.',
    account.identity?.settled ? account.identity.email ?? undefined : undefined);
  const hasRequiredPlan = () => {
    if (!image) {
      if (!account.identity?.settled) return false;
      const email = account.identity.email?.toLowerCase();
      if (!email) return false;
      if (expectedEmail && email !== expectedEmail) throw new AccountMismatchError('Account changed; check the selected profile.');
      if (account.plan?.settled && account.plan.sending === 'business') throw businessAccount();
      if (!account.plan?.settled || account.plan.sending !== 'eligible') return false;
      expectedEmail = email;
      return true;
    }
    const inspection = classifyProfile(account, false); // guard separately rejects a visible login control.
    if (inspection.status !== 'logged_in' || !account.plan?.settled) return false;
    const email = inspection.email_address!.toLowerCase();
    if (expectedEmail && email !== expectedEmail) throw new AccountMismatchError('Account changed; check the selected profile.');
    if (inspection.state !== 'plus') throw new ProfileNotReadyError('Personal Plus is not confirmed; check the selected account.');
    expectedEmail = email; // Pin even an explicitly selected profile with a non-email directory name.
    return true;
  };
  const stopped = page.getByTestId('stop-button').or(page.getByRole('button', { name: stopName })).first();
  const turns = page.locator('[data-talvt-turn-state]');
  const guard = async () => {
    options.signal?.throwIfAborted();
    const pausedMs = await assertAccess(page, account, accessOptions);
    if (await isLoginSurface(page, origin)) {
      const inspection = await inspectPage(page, account, origin,
        { ...accessOptions, readyTimeoutMs: Math.min(readyTimeoutMs, 15_000) }, expectedEmail);
      if (inspection.status === 'logged_out') throw new LoginRequiredError('Login required; manual login is needed.');
      if (inspection.status !== 'logged_in') throw new ProfileNotReadyError(`Cannot confirm sign-in: ${inspection.reason}.`);
    }
    if (image && new URL(page.url()).origin !== origin) throw new ProfileNotReadyError('Chat origin changed; check the selected profile.');
    if (!image && account.identity?.settled && account.identity.email && account.plan?.settled &&
        account.plan.sending === 'business') throw businessAccount();
    return pausedMs;
  };
  const waitUntil = async (condition: () => Promise<boolean>, timeout: number, label: string) => {
    let deadline = Date.now() + timeout;
    do {
      deadline += await guard();
      if (await condition()) return deadline;
      await setTimeout(pollMs, undefined, cancellation);
    } while (Date.now() < deadline);
    throw new Error(`${label} timed out. No automatic resend will be attempted.`);
  };

  try {
    options.signal?.throwIfAborted();
    await page.goto(url, { waitUntil: 'domcontentloaded', ...actionOptions });
    const composer = page.getByRole('textbox', {
      name: /ChatGPT に聞く|Ask anything|Ask ChatGPT|Message ChatGPT/i,
    }).filter({ visible: true }).first();
    let lastReply: ReplySnapshot | undefined;
    for (let index = 0; ; index++) {
      let prompt: Prompt | null = null;
      if (index > 0) {
        prompt = await nextPrompt(index, lastReply);
        if (!prompt) break;
      }
      stage = 'readiness';
      const readiness = { signedIn: false, planConfirmed: false, composerVisible: false, composerEditable: false, generating: false };
      try {
        await waitUntil(async () => {
          readiness.signedIn = Boolean(account.identity?.email);
          readiness.planConfirmed = hasRequiredPlan();
          readiness.composerVisible = await composer.isVisible();
          readiness.composerEditable = readiness.composerVisible && await composer.isEditable();
          readiness.generating = await stopped.isVisible();
          return readiness.signedIn && readiness.planConfirmed && readiness.composerEditable && !readiness.generating;
        }, readyTimeoutMs, 'Signed-in composer');
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Signed-in composer timed out')) {
          if (image) throw new ProfileNotReadyError('Cannot confirm the signed-in Plus composer; check the selected profile.');
          let composerDetails = {};
          if (!readiness.composerVisible) {
            const [visibleTextboxes, accessibleTextboxes, visibleDialogs] = await Promise.all([
              page.locator('textarea, [role="textbox"], [contenteditable="true"]').filter({ visible: true }).count(),
              page.getByRole('textbox').filter({ visible: true }).count(),
              page.getByRole('dialog').filter({ visible: true }).count(),
            ]);
            composerDetails = { visibleTextboxes, accessibleTextboxes, visibleDialogs };
          }
          throw new ProfileNotReadyError(`${error.message} Readiness: ${JSON.stringify({ ...readiness, ...composerDetails })}`);
        }
        throw error;
      }
      if (index === 0) {
        if (!image) await options.onAccount?.(account.identity!.email!, account.plan?.personal ?? '不明');
        prompt = await nextPrompt(0, undefined);
        if (!prompt) break;
      }
      const currentPrompt = prompt!;
      stage = 'submission';
      const references = image?.references ?? [];
      const names = references.map(file => basename(file));
      const form = page.locator('form').filter({ has: composer });
      const attachments = form.getByRole('button', { name: /^(?:Remove .+|.+ を削除する)$/i });
      const readyAttachments = async () => await attachments.count() === names.length &&
        (!names.length || await form.locator('img[alt]').evaluateAll((nodes, expected) => {
          const loaded = nodes.filter((node): node is HTMLImageElement =>
            node instanceof HTMLImageElement && node.complete && node.naturalWidth > 0);
          // The upload UI can add "(1)" before the extension when reusing a filename.
          const matched = expected.map(name => loaded.filter(img =>
            img.alt === name || img.alt.replace(/ ?\(\d+\)(?=\.[^.]+$)/, '') === name));
          return matched.every(matches => matches.length === 1) && new Set(matched.flat()).size === expected.length;
        }, names));
      if (image && (await turns.count() !== 0 || new URL(page.url()).pathname !== '/' || (await composerText(composer)).trim() || await attachments.count())) {
        throw new ProfileNotReadyError('Expected an empty new chat; leave any existing draft untouched.');
      }
      if (references.length) {
        try {
          const input = form.getByLabel(/^(?:Attach files?|ファイルを添付)$/i);
          await guard();
          if (!hasRequiredPlan() || new URL(page.url()).pathname !== '/' || await turns.count() !== 0) {
            throw new ProfileNotReadyError('The verified new chat changed before attaching references.');
          }
          await input.setInputFiles(references, actionOptions);
          await waitUntil(readyAttachments, readyTimeoutMs, 'Reference previews');
        } catch (error) {
          if (error instanceof AccessBlockedError || error instanceof ProfileNotReadyError) throw error;
          throw new ProfileNotReadyError('Could not confirm all reference images in the composer.', { cause: error });
        }
      }
      await composer.fill(currentPrompt.text, actionOptions);
      // The rich-text editor normalizes paragraphs/blank lines during fill. Compare its
      // post-fill state, not the original plain text, to detect later manual edits.
      const filledText = await composerText(composer);
      if (!filledText.trim()) throw new ProfileNotReadyError('Composer is empty after filling.');
      const send = page.getByRole('button', { name: /^(Send|Send message|Send prompt|送信)$/i })
        .filter({ visible: true }).first();
      await waitUntil(async () => await send.isVisible() && await send.isEnabled(), readyTimeoutMs, 'Send control');
      await options.beforeSend?.();
      let priorTurns: JSHandle<Set<Element>> | null = null;
      try {
        try {
          let deadline = Date.now() + readyTimeoutMs;
          for (;;) {
            deadline = await waitUntil(async () => {
              if (account.identity && !account.identity.settled) return false;
              if (!account.identity?.email) {
                throw new ProfileNotReadyError('Native login identity is no longer confirmed; no message will be sent.');
              }
              if (!hasRequiredPlan()) {
                if (account.plan?.settled) throw new ProfileNotReadyError('Required account plan is no longer confirmed; no message will be sent.');
                return false;
              }
              if ((await composerText(composer)).replaceAll('\r\n', '\n') !== filledText.replaceAll('\r\n', '\n')) {
                throw new ProfileNotReadyError('Composer changed before sending; no message will be sent.');
              }
              if (image && (new URL(page.url()).pathname !== '/' || await turns.count() !== 0 ||
                  !await readyAttachments() || !await send.isEnabled())) {
                throw new ProfileNotReadyError('Chat or attachments changed before submission.');
              }
              // The native identity or plan can refresh during any of the reads above.
              return Boolean(account.identity?.email) && hasRequiredPlan();
            }, Math.max(0, deadline - Date.now()), 'Required account plan');
            await priorTurns?.dispose();
            priorTurns = await turns.count() > 0
              ? await page.evaluateHandle(() => new Set(Array.from(document.querySelectorAll('[data-talvt-turn-state]'))))
              : null;
            if (!account.block && !account.challengeLimit && !account.challenges?.size &&
                account.identity?.email && hasRequiredPlan()) break;
          }
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Required account plan timed out')) {
            throw new ProfileNotReadyError('Required account plan is no longer confirmed; no message will be sent.', { cause: error });
          }
          throw error;
        }
        options.onEvent?.('sending', currentPrompt, index + 1);
        let acknowledgement: Response;
        try {
          // UI updates are optimistic. Confirm server acceptance separately from answer completion.
          [acknowledgement] = await Promise.all([
            page.waitForResponse(response => {
              const target = new URL(response.url());
              return target.origin === origin && target.pathname === '/backend-api/f/conversation' &&
                response.request().method() === 'POST';
            }, actionOptions),
            send.click(actionOptions), // Never retry an uncertain submission.
          ]);
        } catch (error) {
          await guard();
          throw new Error(`Submission acknowledgement failed. No automatic resend will be attempted. ${String(error)}`);
        }
        await guard();
        if (!acknowledgement.ok()) {
          throw new Error(`Submission rejected: HTTP ${acknowledgement.status()}. No automatic resend will be attempted.`);
        }
        stage = 'answer';
        options.onEvent?.('sent', currentPrompt, index + 1);
        await waitUntil(async () => !(await stopped.isVisible()) && hasCompletedReply(page, priorTurns, image ? filledText : null),
          answerTimeoutMs, 'Assistant answer');
        if (!image) lastReply = await readReply(page);
      } finally {
        await priorTurns?.dispose().catch(() => {});
      }
      if (image) {
        // The streamed preview can look complete before its download viewer is usable.
        // Open the saved conversation with a GET; never submit the prompt again.
        const saved = new URL(page.url());
        if (saved.origin !== origin || !/^\/c\/[a-z0-9-]+$/i.test(saved.pathname)) {
          throw new ProfileNotReadyError('Cannot identify the saved image conversation.');
        }
        await page.goto(origin + saved.pathname, { waitUntil: 'domcontentloaded', ...actionOptions });
        await waitUntil(async () => {
          if (new URL(page.url()).pathname !== saved.pathname) throw new ProfileNotReadyError('Saved conversation changed.');
          return hasRequiredPlan() && !(await stopped.isVisible()) && hasCompletedReply(page, null, filledText);
        }, readyTimeoutMs, 'Saved image reply');
        await guard();
        if (!hasRequiredPlan()) throw new ProfileNotReadyError('Account can no longer be confirmed.');
        await image.save(turns.last());
      }
      options.onEvent?.('completed', currentPrompt, index + 1);
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof AccessBlockedError) throw error;
    if (account.block) throw new AccessBlockedError(account.block, { cause: error });
    if (account.challengeLimit) throw account.challengeLimit;
    if (account.challenges?.size) {
      throw new CloudflareChallengeError(`Cloudflare challenge prevented ${stage}. Stopping the batch.`, { cause: error });
    }
    throw error;
  } finally {
    dispose();
  }
}
