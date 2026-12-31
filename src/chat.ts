import { randomInt } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { JSHandle, Locator, Page, Response } from 'playwright';
import type { Prompt } from './prompts/generate.ts';
import type { LoginObservation } from './profile-maintenance.ts';
import { AccountUsageLimitError, accessBlock, assertAccess, isLoginSurface, observeAccount,
  type AccessOptions, type ChallengeEvent, type Identity, type Plan } from './browser/account.ts';
import { browseReply, hoverElement, humanClick, pause, typePrompt } from './browser/human.ts';
import { canceledWorkspacePage, classifyProfile, inspectPage } from './browser/inspect.ts';
import { readReasoning, selectMinimum, type Reasoning } from './browser/reasoning.ts';
import { visibleOffer } from './browser/offer.ts';

export class ProfileNotReadyError extends Error {}
export class LoginRequiredError extends ProfileNotReadyError {}
export class AccountMismatchError extends ProfileNotReadyError {
  readonly login: LoginObservation | undefined;
  constructor(message: string, login?: LoginObservation) { super(message); this.login = login; }
}
export class CanceledWorkspaceError extends ProfileNotReadyError {}
export class BusinessAccountError extends Error {
  readonly email: string | undefined;
  constructor(message: string, email?: string) { super(message); this.email = email; }
}

type SelectPrompts = (email: string) => Prompt[] | Promise<Prompt[]>;
class ChatTimeoutError extends Error {}

export interface ChatOptions extends AccessOptions {
  url?: string;
  readyTimeoutMs?: number;
  answerTimeoutMs?: number;
  expectedEmail?: string;
  onIdentity?: (email: string) => void;
  beforeRequest?: () => void;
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
  prepare(chat: Chat): Promise<() => Promise<boolean>>;
  save(chat: Chat, submitted: string): Promise<void>;
}

function observeChat(page: Page, options: ChatOptions, image: ImageTurn | undefined) {
  const url = options.url ?? 'https://chatgpt.com/';
  const origin = new URL(url).origin;
  const pollMs = options.pollMs ?? 500;
  const readyTimeoutMs = options.readyTimeoutMs ?? 60_000;
  const answerTimeoutMs = options.answerTimeoutMs ?? 600_000;
  const cancellation = options.signal ? { signal: options.signal } : {};
  const actionOptions = { timeout: readyTimeoutMs, ...cancellation };
  const onChallenge = (event: ChallengeEvent): void | Promise<void> => options.onChallenge?.({ ...event, stage: chat.stage });
  const accessOptions = { ...options, onChallenge };
  let expectedEmail = options.expectedEmail?.toLowerCase();
  let initial: Identity | undefined;
  const stopped = page.getByTestId('stop-button').or(page.getByRole('button', { name: stopName })).filter({ visible: true }).first();
  // New chat keeps the previous conversation mounted in a hidden history pane.
  const turns = page.locator('[data-talvt-turn-state]').filter({ visible: true });
  const composer = page.getByRole('textbox', {
    name: /ChatGPT に聞く|Ask anything|Ask ChatGPT|Message ChatGPT/i,
  }).filter({ visible: true }).first();
  const form = page.locator('form').filter({ has: composer });
  const attachments = form.getByRole('button', { name: /^(?:Remove .+|.+ を削除する)$/i });
  const hasDraft = async () => Boolean((await composerText(composer)).trim() || await attachments.count());
  const { account, dispose } = observeAccount(page, origin, onChallenge);

  const hasRequiredPlan = () => {
    const { identity, plan } = account;
    if (!identity?.settled || !identity.email) return false;
    const email = identity.email.toLowerCase();
    initial ??= identity;
    const changed = initial.email?.toLowerCase() !== email || initial.id !== identity.id;
    if (changed || (expectedEmail && email !== expectedEmail)) {
      // Only the initial login can be checked after closing Edge, even if the plan arrives late.
      const userId = !image && !changed && account.navigationStatus === 200 ? identity.id : undefined;
      if (userId && !plan?.settled) return false;
      const login = userId && plan?.status === 200 && plan.sending !== 'unknown'
        ? { email, userId, canceled: plan.sending === 'canceled-workspace' } : undefined;
      throw new AccountMismatchError('Account changed; check the selected profile.', login);
    }
    if (!plan?.settled) return false;
    if (image) {
      const inspection = classifyProfile(account, false);
      if (inspection.status !== 'logged_in') return false;
      if (inspection.state !== 'plus') throw new ProfileNotReadyError('Personal Plus is not confirmed; check the selected account.');
    } else {
      if (plan.sending === 'canceled-workspace') throw new CanceledWorkspaceError('Workspace cancellation confirmed.');
      if (!expectedEmail && (plan.sending === 'business' || plan.sending === 'eligible')) {
        options.onIdentity?.(identity.email);
      }
      if (plan.sending === 'business') {
        throw new BusinessAccountError('Business account detected; this profile will be skipped.', identity.email);
      }
      if (plan.sending !== 'eligible') return false;
    }
    expectedEmail = email;
    return true;
  };
  const seenOffers = new Set<string>();
  const checkOffer = async () => {
    if (image || !options.onOffer || new URL(page.url()).origin !== origin || !hasRequiredPlan()) return false;
    const { identity, plan } = account;
    const offer = await visibleOffer(page, [...seenOffers]);
    if (!offer || !identity?.email || account.identity !== identity || account.plan !== plan || account.block || account.challenges?.size) return false;
    if (seenOffers.has(offer.text)) {
      throw new ProfileNotReadyError('An offer dialog is still open; no automatic action will be taken.');
    }
    seenOffers.add(offer.text);
    await options.onOffer(identity.email, offer.text);
    return true;
  };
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
    if (!image) {
      if (!expectedEmail && await canceledWorkspacePage(page, account)) {
        throw new CanceledWorkspaceError('Workspace cancellation confirmed.');
      }
      hasRequiredPlan();
    }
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
    throw new ChatTimeoutError(`${label} timed out. No automatic resend will be attempted.`);
  };

  const chat = {
    page, options, image, origin, url, readyTimeoutMs, answerTimeoutMs, actionOptions, account, dispose,
    composer, form, attachments, turns, stopped, hasDraft, guard, waitUntil, hasRequiredPlan,
    stage: 'navigation' as NonNullable<ChallengeEvent['stage']>,
    replyComplete: (submitted: string, prior: Turn['priorTurns'] = null) =>
      hasCompletedReply(turns, prior, image ? submitted : null),
  };
  return chat;
}

export type Chat = ReturnType<typeof observeChat>;

async function waitForComposer(chat: Chat) {
  chat.stage = 'readiness';
  const { page, account, composer, stopped, waitUntil, readyTimeoutMs, hasRequiredPlan } = chat;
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
    if (!(error instanceof ChatTimeoutError)) throw error;
    if (chat.image) throw new ProfileNotReadyError('Cannot confirm the signed-in Plus composer; check the selected profile.');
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
  const { identity, plan } = account;
  if (!identity?.email || !plan || !hasRequiredPlan()) {
    throw new ProfileNotReadyError('Account changed while waiting for the composer.');
  }
  return { email: identity.email, personal: plan.personal };
}

interface Turn {
  prompt: Prompt;
  round: number;
  personalPlan: Plan['personal'];
  reasoning: Reasoning | undefined;
  path: string;
  newChat: boolean;
  readyAttachments: () => Promise<boolean>;
  priorTurns: JSHandle<Set<Element>> | null;
}

async function requiredCorrection(chat: Chat, turn: Turn) {
  if (chat.image) return;
  const control = await readReasoning(chat.form);
  // Free may lack a control, but a control disappearing mid-turn is not confirmation.
  if (turn.reasoning && control?.minimum !== turn.reasoning) {
    throw new ProfileNotReadyError('Cannot confirm the reasoning setting; no message will be sent.');
  }
  turn.reasoning = control?.minimum;
  return control?.selected ? undefined : turn.reasoning;
}

async function correctReasoning(chat: Chat, minimum: Reasoning) {
  const { page, form, actionOptions, guard } = chat;
  try {
    await selectMinimum(page, form, minimum, actionOptions);
  } catch (error) {
    await guard();
    throw new ProfileNotReadyError('Could not select minimum reasoning; no message will be sent.', { cause: error });
  }
}

async function prepareText(chat: Chat, turn: Turn) {
  const { page, account, guard, hasDraft, hasRequiredPlan } = chat;
  const correction = await requiredCorrection(chat, turn);
  if (correction) await correctReasoning(chat, correction);
  await guard();
  if (await hasDraft() || new URL(page.url()).pathname !== turn.path) {
    throw new ProfileNotReadyError('Composer changed while checking reasoning; no message will be sent.');
  }
  if (!hasRequiredPlan() || account.plan?.personal !== turn.personalPlan) {
    throw new ProfileNotReadyError('Account or workspace changed before filling; no message will be sent.');
  }
}

async function preflight(chat: Chat, turn: Turn, send: Locator, filledText: string) {
  const { page, composer, turns, account, waitUntil, readyTimeoutMs, hasRequiredPlan } = chat;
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
      if (plan?.personal !== turn.personalPlan) {
        throw new ProfileNotReadyError('Personal plan changed before sending; no message will be sent.');
      }
      if ((await composerText(composer)).replaceAll('\r\n', '\n') !== filledText.replaceAll('\r\n', '\n')) {
        throw new ProfileNotReadyError('Composer changed before sending; no message will be sent.');
      }
      const count = await turns.count();
      if (new URL(page.url()).pathname !== turn.path || (turn.newChat && count !== 0) || !await turn.readyAttachments() || !await send.isEnabled()) {
        throw new ProfileNotReadyError('Chat or attachments changed before submission.');
      }
      await turn.priorTurns?.dispose();
      turn.priorTurns = count > 0
        ? await page.evaluateHandle(() => new Set(Array.from(document.querySelectorAll('[data-talvt-turn-state]'))))
        : null;
      correction = await requiredCorrection(chat, turn);
      // Repeat the whole preflight if a native refresh overlapped any DOM read.
      return !account.block && !account.challengeLimit && !account.challenges?.size &&
        account.identity === identity && account.plan === plan;
    }, readyTimeoutMs, 'Required account plan');
  } catch (error) {
    if (error instanceof ChatTimeoutError) {
      throw new ProfileNotReadyError('Required account plan is no longer confirmed; no message will be sent.', { cause: error });
    }
    throw error;
  }
  return correction;
}

function emit(chat: Chat, turn: Turn, event: 'sending' | 'sent' | 'completed') {
  chat.options.onEvent?.(event, turn.prompt, turn.round, turn.personalPlan, turn.reasoning);
}

async function submit(chat: Chat, turn: Turn, filledText: string) {
  const { page, form, options, origin, actionOptions, guard, waitUntil, readyTimeoutMs } = chat;
  const send = form.getByRole('button', { name: /^(Send|Send message|Send prompt|送信)$/i })
    .filter({ visible: true });
  await waitUntil(async () => await send.isVisible() && await send.isEnabled(), readyTimeoutMs, 'Send control');
  let sendPosition = await hoverElement(send, actionOptions);
  await pause(60, 150, options.signal);
  const correction = await preflight(chat, turn, send, filledText);
  if (correction) {
    // Repair once, then check everything again before the only click.
    await correctReasoning(chat, correction);
    sendPosition = await hoverElement(send, actionOptions);
    if (await preflight(chat, turn, send, filledText)) throw new ProfileNotReadyError('Reasoning changed again; no message will be sent.');
  }
  options.beforeRequest?.();
  emit(chat, turn, 'sending');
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
  chat.stage = 'answer';
  emit(chat, turn, 'sent');
  await waitUntil(async () => !(await chat.stopped.isVisible()) && chat.replyComplete(filledText, turn.priorTurns),
    chat.answerTimeoutMs, 'Assistant answer');
}

async function sendTurn(chat: Chat, prompt: Prompt, round: number, path: string, fresh: boolean) {
  const { page, options, image, composer, actionOptions, hasDraft, turns, attachments } = chat;
  // Pace before editing. Reconfirm the identity, workspace and composer after waiting.
  await options.beforeSend?.();
  const { personal: personalPlan } = await waitForComposer(chat);
  chat.stage = 'submission';
  const newChat = fresh || (personalPlan === 'plus' && round === 1);
  const turn: Turn = {
    prompt, round, personalPlan, path, newChat, priorTurns: null,
    reasoning: !image && personalPlan === 'plus' ? 'instant' : undefined,
    readyAttachments: async () => await attachments.count() === 0,
  };
  if (await hasDraft() || new URL(page.url()).pathname !== path || (newChat && await turns.count() !== 0)) {
    throw new ProfileNotReadyError('Expected an empty composer in the same chat; leave any existing draft untouched.');
  }
  if (image) turn.readyAttachments = await image.prepare(chat);
  else await prepareText(chat, turn);
  await typePrompt(composer, prompt.text, actionOptions);
  // The rich-text editor normalizes paragraphs/blank lines during typing. Compare its
  // post-input state, not the original plain text, to detect later manual edits.
  const filledText = await composerText(composer);
  if (!filledText.trim()) throw new ProfileNotReadyError('Composer is empty after filling.');
  try {
    await submit(chat, turn, filledText);
  } finally {
    await turn.priorTurns?.dispose().catch(() => {});
  }
  if (image) await image.save(chat, filledText);
  const completedPath = new URL(page.url()).pathname;
  emit(chat, turn, 'completed');
  if (!image) await browseReply(page, options.signal);
  return completedPath;
}

async function textSessions(chat: Chat, request: Prompt[] | SelectPrompts) {
  const { page, options, hasDraft, actionOptions, waitUntil, turns, readyTimeoutMs } = chat;
  let prompts: Prompt[];
  let sessionPlan: Plan['personal'] | undefined;
  if (typeof request === 'function') {
    const initial = await waitForComposer(chat);
    sessionPlan = initial.personal;
    prompts = await request(initial.email);
  } else prompts = request;
  let path = '/';
  let fresh = false;
  for (;;) {
    for (const [index, prompt] of prompts.entries()) {
      path = await sendTurn(chat, prompt, index + 1, path, fresh && index === 0);
    }
    if (!sessionPlan || !options.nextSession) return;
    const newChat = page.locator('nav button[data-initial-home-action="new-chat"]').filter({ visible: true });
    if (!await newChat.isVisible()) return;
    const next = await options.nextSession();
    if (!next) return;
    const { personal } = await waitForComposer(chat);
    if (personal !== sessionPlan || await hasDraft() || new URL(page.url()).pathname !== path) {
      throw new ProfileNotReadyError('The chat changed before starting a new conversation.');
    }
    options.beforeRequest?.();
    await humanClick(newChat, actionOptions);
    await waitUntil(async () => new URL(page.url()).pathname === '/' && await turns.count() === 0,
      readyTimeoutMs, 'Empty new chat');
    prompts = next;
    path = '/';
    fresh = true;
  }
}

export async function runChat(page: Page, request: Prompt[] | SelectPrompts | ImageTurn, options: ChatOptions = {}): Promise<void> {
  const chat = observeChat(page, options, 'save' in request ? request : undefined);
  try {
    options.signal?.throwIfAborted();
    options.beforeRequest?.();
    await page.goto(chat.url, { waitUntil: 'domcontentloaded', ...chat.actionOptions });
    if ('save' in request) await sendTurn(chat, request.prompt, 1, '/', true);
    else await textSessions(chat, request);
  } catch (error) {
    options.signal?.throwIfAborted();
    throw accessBlock(chat.account, chat.stage, error) ?? error;
  } finally {
    chat.dispose();
  }
}
