import { randomInt } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { JSHandle, Locator, Page, Response } from 'playwright';
import type { Prompt } from './prompts/generate.ts';
import { AccessBlockedError, AccountUsageLimitError, CloudflareChallengeError, assertAccess, isLoginSurface, observeAccount,
  type AccessOptions, type ChallengeEvent, type Plan } from './browser/account.ts';
import { browseReply, hoverElement, humanClick, pause, typePrompt } from './browser/human.ts';
import { classifyProfile, inspectPage } from './browser/inspect.ts';
import { readReasoning, selectMinimum, type Reasoning } from './browser/reasoning.ts';
import { visibleOffer } from './browser/offer.ts';

export class ProfileNotReadyError extends Error {}
export class LoginRequiredError extends ProfileNotReadyError {}
export class AccountMismatchError extends ProfileNotReadyError {}
export class BusinessAccountError extends Error {
  readonly email: string | undefined;
  constructor(message: string, email?: string) { super(message); this.email = email; }
}

type SelectPrompts = (email: string, personalPlan: Plan['personal']) => Prompt[] | Promise<Prompt[]>;

export interface ChatOptions extends AccessOptions {
  url?: string;
  readyTimeoutMs?: number;
  answerTimeoutMs?: number;
  expectedEmail?: string;
  beforeSend?: () => Promise<void>;
  nextSession?: () => Promise<Prompt[] | undefined>;
  onOffer?: (email: string, text: string) => Promise<void>;
  onEvent?: (event: 'sending' | 'sent' | 'completed', prompt: Prompt, round: number,
    plan: Plan['personal'], reasoning: Reasoning | undefined) => void;
}

const stopName = /^(Stop generating|Stop streaming|生成を停止する|生成を停止|停止)$/i;

async function composerText(composer: Locator): Promise<string> {
  return composer.evaluate(element =>
    element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
      ? element.value : element instanceof HTMLElement ? element.innerText : element.textContent ?? '');
}

function hasCompletedReply(
  turns: Locator,
  prior: JSHandle<Set<Element>> | null,
  submitted: string | null,
): Promise<boolean> {
  return turns.evaluateAll((elements, { prior, submitted }) => {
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

interface ImageTurn {
  prompt: Prompt;
  expectedEmail?: string;
  references?: string[];
  save: (turn: Locator) => Promise<void>;
}

/** Select the entire text session once, after the browser confirms the account. */
export async function runChat(page: Page, request: Prompt[] | SelectPrompts | ImageTurn, options: ChatOptions = {}): Promise<void> {
  const image = 'save' in request ? request : undefined;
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
  const seenOffers = new Set<string>();
  const checkOffer = async () => {
    if (image || !options.onOffer || new URL(page.url()).origin !== origin || !hasRequiredPlan()) return false;
    const { identity, plan } = account;
    const offer = await visibleOffer(page, [...seenOffers]);
    if (!offer || account.identity !== identity || account.plan !== plan || account.block || account.challenges?.size) return false;
    if (seenOffers.has(offer.text)) {
      throw new ProfileNotReadyError('An offer dialog is still open; no automatic action will be taken.');
    }
    seenOffers.add(offer.text);
    await options.onOffer(identity!.email!, offer.text);
    return true;
  };
  const stopped = page.getByTestId('stop-button').or(page.getByRole('button', { name: stopName })).filter({ visible: true }).first();
  // New chat keeps the previous conversation mounted in a hidden history pane.
  const turns = page.locator('[data-talvt-turn-state]').filter({ visible: true });
  const checkPage = async () => {
    options.signal?.throwIfAborted();
    let pausedMs: number;
    try {
      pausedMs = await assertAccess(page, account, accessOptions);
    } catch (error) {
      // A quota notice can itself contain a trial. Never lose the account cooldown.
      if (error instanceof AccountUsageLimitError) await checkOffer().catch(() => {});
      throw error;
    }
    if (await isLoginSurface(page, origin)) {
      const inspection = await inspectPage(page, account, origin,
        { ...accessOptions, readyTimeoutMs: Math.min(readyTimeoutMs, 15_000) }, expectedEmail);
      if (inspection.status === 'logged_out') throw new LoginRequiredError('Login required; manual login is needed.');
      if (inspection.status !== 'logged_in') throw new ProfileNotReadyError(`Cannot confirm sign-in: ${inspection.reason}.`);
    }
    if (new URL(page.url()).origin !== origin) throw new ProfileNotReadyError('Chat origin changed; check the selected profile.');
    if (!image && account.identity?.settled && account.identity.email && account.plan?.settled &&
        account.plan.sending === 'business') throw businessAccount();
    return pausedMs;
  };
  const guard = async () => {
    let pausedMs = await checkPage();
    // A user may have changed the account, draft or chat while reviewing an offer.
    for (;;) {
      const started = Date.now();
      if (!await checkOffer()) return pausedMs;
      pausedMs += Date.now() - started + await checkPage();
    }
  };
  const waitUntil = async (condition: () => Promise<boolean>, timeout: number, label: string) => {
    let deadline = Date.now() + timeout;
    do {
      deadline += await guard();
      if (await condition()) return;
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
    const form = page.locator('form').filter({ has: composer });
    const attachments = form.getByRole('button', { name: /^(?:Remove .+|.+ を削除する)$/i });
    const hasDraft = async () => Boolean((await composerText(composer)).trim() || await attachments.count());
    const waitForComposer = async () => {
      stage = 'readiness';
      const readiness = { signedIn: false, planConfirmed: false, composerVisible: false, composerEditable: false, generating: false };
      try {
        await waitUntil(async () => {
          readiness.composerVisible = await composer.isVisible();
          readiness.composerEditable = readiness.composerVisible && await composer.isEditable();
          readiness.generating = await stopped.isVisible();
          // DOM reads can overlap a native refresh. Select prompts only from a settled account.
          readiness.signedIn = Boolean(account.identity?.email);
          readiness.planConfirmed = hasRequiredPlan();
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
    };
    let lastChatPath = '/';
    let sessionIndex = 0;
    const rounds = async function* () {
      if (typeof request !== 'function') {
        yield* (Array.isArray(request) ? request : [request.prompt]).entries();
        return;
      }
      await waitForComposer();
      const sessionPlan = account.plan!.personal;
      yield* (await request(account.identity!.email!, sessionPlan)).entries();
      const newChat = page.locator('nav button[data-initial-home-action="new-chat"]').filter({ visible: true });
      while (options.nextSession && await newChat.isVisible()) {
        const next = await options.nextSession();
        if (!next) return;
        await waitForComposer();
        if (account.plan?.personal !== sessionPlan || await hasDraft() || new URL(page.url()).pathname !== lastChatPath) {
          throw new ProfileNotReadyError('The chat changed before starting a new conversation.');
        }
        await humanClick(newChat, actionOptions);
        await waitUntil(async () => new URL(page.url()).pathname === '/' && await turns.count() === 0,
          readyTimeoutMs, 'Empty new chat');
        sessionIndex++;
        yield* next.entries();
      }
    };
    for await (const [index, currentPrompt] of rounds()) {
      // Pace before editing. Identity, workspace and the composer can all change while waiting.
      await options.beforeSend?.();
      await waitForComposer();
      stage = 'submission';
      const personalPlan = account.plan!.personal;
      const newChat = Boolean(image) || ((personalPlan === 'plus' || sessionIndex > 0) && index === 0);
      const chatChanged = () => new URL(page.url()).pathname !== (newChat ? '/' : lastChatPath);
      let reasoning: Reasoning | undefined = !image && personalPlan === 'plus' ? 'instant' : undefined;
      const requiredCorrection = async () => {
        if (image) return;
        const control = await readReasoning(form);
        // Free may lack a control, but a control that disappears mid-turn is not confirmation.
        if (reasoning && control?.minimum !== reasoning) {
          throw new ProfileNotReadyError('Cannot confirm the reasoning setting; no message will be sent.');
        }
        reasoning = control?.minimum;
        return control?.selected ? undefined : reasoning;
      };
      const correctReasoning = async (minimum: Reasoning) => {
        try {
          await selectMinimum(page, form, minimum, actionOptions);
        } catch (error) {
          await guard();
          throw new ProfileNotReadyError('Could not select minimum reasoning; no message will be sent.', { cause: error });
        }
      };
      const references = image?.references ?? [];
      const names = references.map(file => basename(file));
      const readyAttachments = async () => await attachments.count() === names.length &&
        (!names.length || await form.locator('img[alt]').evaluateAll((nodes, expected) => {
          const loaded = nodes.filter((node): node is HTMLImageElement =>
            node instanceof HTMLImageElement && node.complete && node.naturalWidth > 0);
          // The upload UI can add "(1)" before the extension when reusing a filename.
          const matched = expected.map(name => loaded.filter(img =>
            img.alt === name || img.alt.replace(/ ?\(\d+\)(?=\.[^.]+$)/, '') === name));
          return matched.every(matches => matches.length === 1) && new Set(matched.flat()).size === expected.length;
        }, names));
      if (await hasDraft() || chatChanged() || (newChat && await turns.count() !== 0)) {
        throw new ProfileNotReadyError('Expected an empty composer in the same chat; leave any existing draft untouched.');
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
      if (!image) {
        const correction = await requiredCorrection();
        if (correction) await correctReasoning(correction);
        await guard();
        if (await hasDraft() || chatChanged()) {
          throw new ProfileNotReadyError('Composer changed while checking reasoning; no message will be sent.');
        }
        if (!hasRequiredPlan() || account.plan?.personal !== personalPlan) {
          throw new ProfileNotReadyError('Account or workspace changed before filling; no message will be sent.');
        }
      }
      await typePrompt(composer, currentPrompt.text, actionOptions);
      // The rich-text editor normalizes paragraphs/blank lines during typing. Compare its
      // post-input state, not the original plain text, to detect later manual edits.
      const filledText = await composerText(composer);
      if (!filledText.trim()) throw new ProfileNotReadyError('Composer is empty after filling.');
      const send = form.getByRole('button', { name: /^(Send|Send message|Send prompt|送信)$/i })
        .filter({ visible: true });
      await waitUntil(async () => await send.isVisible() && await send.isEnabled(), readyTimeoutMs, 'Send control');
      let sendPosition = await hoverElement(send, actionOptions);
      await pause(60, 150, options.signal);
      let priorTurns = null as JSHandle<Set<Element>> | null;
      const preflight = async () => {
        let correction: Reasoning | undefined;
        try {
          await waitUntil(async () => {
            const { identity, plan } = account;
            if (identity && !identity.settled) return false;
            if (!identity?.email) {
              throw new ProfileNotReadyError('Native login identity is no longer confirmed; no message will be sent.');
            }
            if (!hasRequiredPlan()) {
              if (plan?.settled) throw new ProfileNotReadyError('Required account plan is no longer confirmed; no message will be sent.');
              return false;
            }
            if (plan?.personal !== personalPlan) {
              throw new ProfileNotReadyError('Personal plan changed before sending; no message will be sent.');
            }
            if ((await composerText(composer)).replaceAll('\r\n', '\n') !== filledText.replaceAll('\r\n', '\n')) {
              throw new ProfileNotReadyError('Composer changed before sending; no message will be sent.');
            }
            const count = await turns.count();
            if (chatChanged() || (newChat && count !== 0) || !await readyAttachments() || !await send.isEnabled()) {
              throw new ProfileNotReadyError('Chat or attachments changed before submission.');
            }
            await priorTurns?.dispose();
            priorTurns = count > 0
              ? await page.evaluateHandle(() => new Set(Array.from(document.querySelectorAll('[data-talvt-turn-state]'))))
              : null;
            correction = await requiredCorrection();
            // Repeat the whole preflight if a native refresh overlapped any DOM read.
            return !account.block && !account.challengeLimit && !account.challenges?.size &&
              account.identity === identity && account.plan === plan;
          }, readyTimeoutMs, 'Required account plan');
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Required account plan timed out')) {
            throw new ProfileNotReadyError('Required account plan is no longer confirmed; no message will be sent.', { cause: error });
          }
          throw error;
        }
        return correction;
      };
      try {
        const correction = await preflight();
        if (correction) {
          // Repair once outside the readiness timer, then recheck everything before the only click.
          await correctReasoning(correction);
          sendPosition = await hoverElement(send, actionOptions);
          if (await preflight()) throw new ProfileNotReadyError('Reasoning changed again; no message will be sent.');
        }
        options.onEvent?.('sending', currentPrompt, index + 1, personalPlan, reasoning);
        let acknowledgement: Response;
        try {
          // UI updates are optimistic. Confirm server acceptance separately from answer completion.
          [acknowledgement] = await Promise.all([
            page.waitForResponse(response => {
              const target = new URL(response.url());
              return target.origin === origin && target.pathname === '/backend-api/f/conversation' &&
                response.request().method() === 'POST';
            }, actionOptions),
            send.click({
              ...actionOptions,
              ...(sendPosition && { position: sendPosition }),
              delay: randomInt(45, 110),
            }), // Never retry an uncertain submission.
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
        options.onEvent?.('sent', currentPrompt, index + 1, personalPlan, reasoning);
        await waitUntil(async () => !(await stopped.isVisible()) && hasCompletedReply(turns, priorTurns, image ? filledText : null),
          answerTimeoutMs, 'Assistant answer');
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
          return hasRequiredPlan() && !(await stopped.isVisible()) && hasCompletedReply(turns, null, filledText);
        }, readyTimeoutMs, 'Saved image reply');
        await guard();
        if (!hasRequiredPlan()) throw new ProfileNotReadyError('Account can no longer be confirmed.');
        await image.save(turns.last());
      }
      lastChatPath = new URL(page.url()).pathname;
      options.onEvent?.('completed', currentPrompt, index + 1, personalPlan, reasoning);
      if (!image) await browseReply(page, options.signal);
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (account.block) throw new AccessBlockedError(account.block, { cause: error });
    if (account.challengeLimit) throw account.challengeLimit;
    if (error instanceof AccessBlockedError && !(error instanceof AccountUsageLimitError)) throw error;
    if (account.challenges?.size) {
      throw new CloudflareChallengeError(`Cloudflare challenge prevented ${stage}. Stopping the batch.`, { cause: error });
    }
    throw error;
  } finally {
    dispose();
  }
}
