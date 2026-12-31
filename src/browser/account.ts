import { setTimeout } from 'node:timers/promises';
import type { Page, Request, Response } from 'playwright';
import { parseRetryAfter } from './access.ts';

interface HttpBlock { status: number; path: string; retryAt?: number }
export class AccessBlockedError extends Error {
  readonly retryAt: number | undefined;
  constructor(reason: string | HttpBlock, options?: ErrorOptions) {
    super(typeof reason === 'string' ? reason : `HTTP ${reason.status} ${reason.path}`, options);
    if (typeof reason !== 'string') this.retryAt = reason.retryAt;
  }
}
export class AccountUsageLimitError extends Error {
  readonly email: string | undefined;
  constructor(email?: string) {
    super('Account usage limit detected.');
    this.email = email;
  }
}
export class CloudflareChallengeError extends AccessBlockedError {}
const loginName = /^(?:Log in(?: or sign up)?|Log back in|Sign in(?: again)?|ログイン(?:または新規登録)?|再度?ログイン|サインイン)$/i;
const chatgptOrigin = 'https://chatgpt.com';
const authOrigins = new Set(['https://auth.openai.com', 'https://auth0.openai.com']);
const chatgptLoginPath = /^\/auth\/login(?:\/|$)/i;
const authLoginPath = /^\/(?:log-in(?:-[a-z-]+)?|login|u\/login(?:\/|$)|authorize\/login(?:\/|$))/i;
const loginHeading = /^(?:Log in(?: or sign up)?|Sign in|Welcome back|Choose an account|ログイン(?:または新規登録)?|サインイン|おかえりなさい|アカウントを選択)$/i;
const authContinueName = /^(?:Continue(?: with .+)?|.+ で続ける|続ける)$/i;
export const emailPattern = /^[^@\s]+@[^@\s]+$/;
const usageLimitText = /you(?:(?:'|’)?ve| have) (?:reached|hit).{0,80}(?:limit|maximum)|usage limit|利用制限に達|上限に達/i;
const throttleText = /too many requests|\brate[ -]?limit(?:s|ed|ing)?\b|リクエストが多すぎ|レート制限/i;
const challengeText = /verify (?:that )?you are human|verifying (?:that )?you are human|checking your browser|performing security verification|人間であることを確認|セキュリティ検証を実行|ブラウザを確認|接続のセキュリティを確認/i;
const challengeTitle = /^(?:just a moment\.{0,3}|attention required!?(?:\s*\|.*)?|しばらくお待ちください(?:\.{0,3}|\u2026)?|ご注意ください(?:[!\uFF01]?(?:\s*\|.*)?)?)$/i;
const accessText = new RegExp(`${throttleText.source}|${usageLimitText.source}|${challengeText.source}`, 'i');
// The collapsed model list contains a static, screen-reader-only usage-limit description.
const nonNoticeContent = '[data-talvt-turn-state], [data-message-author-role], [data-user-message-bubble], [role="textbox"], nav, aside, ' +
  '[role="menu"] [aria-hidden="true"] [data-model-picker-list] > span.sr-only[id]:not([role]):not([aria-live])';

export function isAllowedOrigin(url: string, origin: string): boolean {
  let target: URL;
  try { target = new URL(url); } catch { return false; }
  return target.origin === origin || (origin === chatgptOrigin && authOrigins.has(target.origin));
}

export function isLoginUrl(url: string, origin: string): boolean {
  let target: URL;
  try { target = new URL(url); } catch { return false; }
  if (target.origin === origin) return chatgptLoginPath.test(target.pathname);
  return origin === chatgptOrigin && authOrigins.has(target.origin) && authLoginPath.test(target.pathname);
}

function loginControl(page: Page) {
  return page.getByRole('button', { name: loginName }).or(page.getByRole('link', { name: loginName }))
    .filter({ visible: true }).first();
}

function loginPageControl(page: Page) {
  return page.getByRole('heading', { name: loginHeading })
    .or(page.locator('input[name="username"], input[name="email"], input[type="email"]'))
    .or(page.getByRole('button', { name: authContinueName }))
    .filter({ visible: true }).first();
}

export async function isLoginSurface(page: Page, origin: string): Promise<boolean> {
  if (await loginControl(page).isVisible()) return true;
  if (typeof page.url !== 'function' || !isLoginUrl(page.url(), origin)) return false;
  return await loginPageControl(page).isVisible();
}

export interface ChallengeResponse {
  request: 'document' | 'identity' | 'plan' | 'conversation' | 'sentinel' | 'usage';
  status: number;
}
type ChallengeIndicator = 'response' | 'text' | 'title' | 'iframe' | 'page-unavailable';
export type ChallengeEvent = (
  | { phase: 'response'; response: ChallengeResponse }
  | { phase: 'waiting' | 'cleared' | 'timed-out'; indicators: ChallengeIndicator[];
      responses: ChallengeResponse[]; elapsedMs: number; verifyBy?: Date }
) & { stage?: 'navigation' | 'readiness' | 'submission' | 'answer' };

export interface AccessOptions {
  readingUsage?: boolean;
  challengeTimeoutMs?: number;
  manualVerificationMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onChallenge?: (event: ChallengeEvent) => void | Promise<void>;
}

export interface Identity {
  status: number | null; settled: boolean; validJson: boolean; email: string | null; id?: string;
}
export interface Plan {
  status: number; settled: boolean;
  personal: '無料' | 'plus' | '不明';
  sending: 'unknown' | 'eligible' | 'business' | 'canceled-workspace';
}
export interface Account {
  identity?: Identity; plan?: Plan;
  navigationStatus?: number;
  challenges?: Map<string, ChallengeResponse>;
  challengeLimit?: CloudflareChallengeError;
  block?: HttpBlock;
}

/** An interrupted navigation or a closed tab must not hide a known access block. */
export function accessBlock(account: Account, stage: string, error: unknown): AccessBlockedError | undefined {
  if (account.block) return new AccessBlockedError(account.block, { cause: error });
  if (account.challengeLimit) return account.challengeLimit;
  if (error instanceof AccessBlockedError) return error;
  if (account.challenges?.size) {
    return new CloudflareChallengeError(`Cloudflare challenge prevented ${stage}. Stopping the batch.`, { cause: error });
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseIdentity(value: unknown): Pick<Identity, 'validJson' | 'email' | 'id'> {
  if (!record(value)) return { validJson: false, email: null };
  return {
    validJson: true,
    email: typeof value.email === 'string' && emailPattern.test(value.email) ? value.email : null,
    ...(typeof value.id === 'string' && value.id.trim() && { id: value.id }),
  };
}

const isBusinessAccount = (account: Record<string, unknown>): boolean =>
  account.structure === 'workspace' ||
  (typeof account.plan_type === 'string' && /^(?:team|business|enterprise)$/i.test(account.plan_type));

// A deactivated membership alone is not proof of cancellation. A scheduled cancellation can still be active.
function isCanceledWorkspace(entry: unknown): boolean {
  if (!record(entry)) return false;
  const { account, entitlement, last_active_subscription: subscription } = entry;
  return record(account) && account.structure === 'workspace' && account.is_deactivated === true &&
    record(entitlement) && entitlement.has_active_subscription === false &&
    record(subscription) && subscription.will_renew === false && subscription.cancellation_outcome === 'deactivate';
}

export function parsePlan(value: unknown, selectedId?: string): Pick<Plan, 'personal' | 'sending'> {
  const result: Pick<Plan, 'personal' | 'sending'> = { personal: '不明', sending: 'unknown' };
  if (!record(value) || !record(value.accounts)) return result;
  const entries = Object.values(value.accounts);
  const accounts = entries.map(entry => record(entry) && record(entry.account) ? entry.account : {})
    .filter(account => account.is_deactivated !== true);
  if (entries.some(isCanceledWorkspace)) result.sending = 'canceled-workspace';
  else if (accounts.some(isBusinessAccount)) result.sending = 'business';
  const entry = value.accounts.default;
  if (!record(entry) || !record(entry.account) || entry.account.structure !== 'personal' ||
      entry.account.is_deactivated !== false) return result;
  const personal = entry.account;
  result.personal = personal.plan_type === 'free' ? '無料' : personal.plan_type === 'plus' ? 'plus' : '不明';
  // Personal plan reporting is independent of membership. Sending requires a personal-only account.
  if (result.sending !== 'unknown' || result.personal === '不明' || (selectedId && selectedId !== personal.account_id)) return result;
  if (accounts.every(account => account.structure === 'personal' &&
      (account.plan_type === 'free' || account.plan_type === 'plus'))) result.sending = 'eligible';
  return result;
}

interface UsageObserver {
  source(url: URL): string | undefined;
  request(request: Request, url: URL): void;
  failed(request: Request): void;
  response(response: Response, json: () => Promise<unknown>): Promise<void>;
}

/** Observe normal application responses once. Only usage collection needs the additional data. */
export function observeAccount(page: Page, origin: string, onChallenge?: AccessOptions['onChallenge'],
  usage?: UsageObserver): { account: Account; dispose: () => void } {
  const account: Account = {};
  let identityRevision = 0;
  const pendingPlans: Request[] = [];
  let planIdentityRevision = 0;
  let overlappingPlan: Plan | undefined;
  let consecutiveChallenges = 0;
  const identityPath = '/backend-api/me';
  const planPath = '/backend-api/accounts/check/';
  let latestIdentityRequest: Request | undefined;
  const onRequest = (request: Request) => {
    const target = new URL(request.url());
    usage?.request(request, target);
    if (target.origin !== origin) return;
    if (target.pathname.startsWith(planPath)) {
      const previous = pendingPlans.at(-1);
      if (previous && (planIdentityRevision !== identityRevision || previous.url() !== request.url() ||
          previous.method() !== 'GET' || request.method() !== 'GET' ||
          previous.headers()['chatgpt-account-id'] !== request.headers()['chatgpt-account-id'])) {
        pendingPlans.length = 0;
      }
      planIdentityRevision = identityRevision;
      pendingPlans.push(request);
      overlappingPlan = undefined;
      delete account.plan;
    }
    if (target.pathname === identityPath) {
      // The initial identity lookup can run alongside the initial plan checks.
      if (latestIdentityRequest) identityRevision++;
      latestIdentityRequest = request;
      // An identity request without a response is not evidence of being signed out.
      account.identity = { status: null, settled: false, validJson: false, email: null };
    }
  };
  const onRequestFailed = (request: Request) => {
    usage?.failed(request);
    const index = pendingPlans.indexOf(request);
    if (index < 0) return;
    // The app can cancel a duplicate GET when its concurrent check wins. Never
    // reuse a plan that was already available before the refresh started.
    if (request.failure()?.errorText !== 'net::ERR_ABORTED' || planIdentityRevision !== identityRevision) {
      pendingPlans.splice(0, index + 1);
      overlappingPlan = undefined;
      return;
    }
    pendingPlans.splice(index, 1);
    if (!pendingPlans.length && overlappingPlan) account.plan = overlappingPlan;
  };
  const onResponse = (response: Response) => {
    const target = new URL(response.url());
    const sameOrigin = target.origin === origin;
    const allowedAuth = origin === chatgptOrigin && authOrigins.has(target.origin);
    if (!sameOrigin && !allowedAuth) return;
    const request = response.request();
    const identityRequest = sameOrigin && target.pathname === identityPath;
    const planRequest = sameOrigin && target.pathname.startsWith(planPath);
    const chatRequest = sameOrigin && /^\/backend-api\/(?:f\/conversation|sentinel)(?:\/|$)/.test(target.pathname);
    const mainDocument = request.isNavigationRequest() && response.frame() === page.mainFrame();
    if (!sameOrigin && !mainDocument) return;
    const status = response.status();
    if (mainDocument) {
      account.navigationStatus = status;
      latestIdentityRequest = undefined;
      identityRevision++;
      pendingPlans.length = 0;
      overlappingPlan = undefined;
      delete account.identity;
      delete account.plan;
    }
    const usageRequest = sameOrigin && usage?.source(target) !== undefined;
    if (mainDocument || identityRequest || planRequest || chatRequest || usageRequest) {
      const headers = response.headers();
      const challenged = headers['cf-mitigated'] === 'challenge';
      if (challenged) {
        const request: ChallengeResponse['request'] = mainDocument ? 'document' : identityRequest ? 'identity'
          : planRequest ? 'plan' : usageRequest ? 'usage'
          : target.pathname.startsWith('/backend-api/f/conversation') ? 'conversation' : 'sentinel';
        const challenge = { request, status };
        (account.challenges ??= new Map()).set(target.pathname, challenge);
        if (++consecutiveChallenges >= 5) {
          account.challengeLimit ??= new CloudflareChallengeError('Cloudflare challenge detected 5 consecutive times. Stopping the batch.');
        }
        onChallenge?.({ phase: 'response', response: challenge });
      } else if (response.ok()) {
        if (mainDocument) account.challenges?.clear();
        else account.challenges?.delete(target.pathname);
        if (!account.challenges?.size) consecutiveChallenges = 0;
      }
      if ((status === 403 || status === 429) && (!challenged || headers['retry-after'])) {
        const retryAt = Math.max(account.block?.retryAt ?? 0, parseRetryAfter(headers['retry-after']));
        account.block = { status, path: target.pathname, retryAt };
      }
    }
    let body: Promise<unknown> | undefined;
    const json = () => body ??= response.json();
    if (usageRequest) void usage?.response(response, json);
    if (identityRequest && request === latestIdentityRequest) {
      const revision = identityRevision;
      const identity: Identity = { status, settled: status !== 200, validJson: false, email: null };
      account.identity = identity;
      if (status === 200) void json().then(value => {
        if (identityRevision === revision) Object.assign(identity, parseIdentity(value));
      }).catch(() => {}).finally(() => { identity.settled = true; });
    }
    if (planRequest) {
      const index = pendingPlans.indexOf(request);
      if (index < 0) return;
      // A response supersedes all older requests, even if its body is invalid.
      pendingPlans.splice(0, index + 1);
      const plan: Plan = { status, settled: status !== 200, personal: '不明', sending: 'unknown' };
      if (pendingPlans.length) overlappingPlan = plan;
      else account.plan = plan;
      if (status === 200) void json().then(value => {
        Object.assign(plan, parsePlan(value, request.headers()['chatgpt-account-id']));
      }).catch(() => {}).finally(() => { plan.settled = true; });
    }
  };
  page.on('request', onRequest);
  page.on('requestfailed', onRequestFailed);
  page.on('response', onResponse);
  return { account, dispose: () => {
    identityRevision++;
    page.off('request', onRequest);
    page.off('requestfailed', onRequestFailed);
    page.off('response', onResponse);
  } };
}

export async function assertAccess(page: Page, account: Account, options: AccessOptions = {}): Promise<number> {
  let waitingSince: number | undefined;
  let verifyBy: number | undefined;
  let lastSnapshot: string | undefined;
  const timeout = options.challengeTimeoutMs ?? 120_000;
  for (;;) {
    options.signal?.throwIfAborted();
    if (account.block) throw new AccessBlockedError(account.block);
    if (account.challengeLimit) throw account.challengeLimit;
    let snapshot: { indicators: ChallengeIndicator[]; responses: ChallengeResponse[] } | undefined;
    try {
      if (page.isClosed()) throw new Error('Automation tab was closed. No retry will be attempted.');
      const notices = await page.getByText(accessText).or(page.locator('body')).filter({ visible: true }).evaluateAll((elements, excluded) =>
        elements.map(element => {
          if (element.closest(excluded)) return '';
          if (!element.querySelector(excluded)) return element instanceof HTMLElement ? element.innerText : element.textContent ?? '';
          // The body itself may contain a warning as a direct text node alongside the conversation.
          return Array.from(element.childNodes).filter(node => node.nodeType === Node.TEXT_NODE)
            .map(node => node.textContent).join(' ');
        }), nonNoticeContent);
      // Usage headings and exhausted allowances are data, not a rejected request.
      const throttle = options.readingUsage
        ? /too many requests|rate[ -]?limit(?:ed|ing| exceeded)|リクエストが多すぎ|レート制限に達/i : throttleText;
      if (notices.some(text => throttle.test(text))) throw new AccessBlockedError('Request rate limited. Stopping the batch.');
      const indicators: ChallengeIndicator[] = [];
      const responses = [...(account.challenges?.values() ?? [])];
      if (responses.length) indicators.push('response');
      if (notices.some(text => challengeText.test(text))) indicators.push('text');
      if (challengeTitle.test((await page.title()).trim())) indicators.push('title');
      for (const frame of page.frames()) {
        if (frame !== page.mainFrame() && /^https:\/\/challenges\.cloudflare\.com(?::443)?\//i.test(frame.url())) {
          try {
            if (await (await frame.frameElement()).isVisible()) {
              indicators.push('iframe');
              break;
            }
          } catch (error) {
            if (!frame.isDetached()) throw error;
          }
        }
      }
      // An unresolved challenge or HTTP rejection takes precedence over a quota notice.
      if (account.block || account.challengeLimit || (!indicators.length && account.challenges?.size)) continue;
      if (!options.readingUsage && !indicators.length && notices.some(text => usageLimitText.test(text))) {
        throw new AccountUsageLimitError(account.identity?.settled ? account.identity.email ?? undefined : undefined);
      }
      snapshot = { indicators, responses };
    } catch (error) {
      // A challenge can navigate during these reads. Only repeat the reads, never a submission.
      if (!(error instanceof Error) || !error.message.includes('Execution context was destroyed')) {
        if (lastSnapshot === undefined || error instanceof AccessBlockedError || error instanceof AccountUsageLimitError) throw error;
        throw new CloudflareChallengeError('Cloudflare verification was interrupted. Stopping the batch.', { cause: error });
      }
      const responses = [...(account.challenges?.values() ?? [])];
      if (responses.length) snapshot = { indicators: ['response', 'page-unavailable'], responses };
      else if (lastSnapshot !== undefined) snapshot = { indicators: ['page-unavailable'], responses };
    }
    if (snapshot && !snapshot.indicators.length) {
      if (waitingSince === undefined) return 0;
      const elapsedMs = Date.now() - waitingSince;
      if (lastSnapshot !== undefined) await options.onChallenge?.({ phase: 'cleared', ...snapshot, elapsedMs });
      return elapsedMs;
    }
    const now = Date.now();
    waitingSince ??= now;
    if (snapshot) {
      // Redrawing the verification control must not restart the user's clock.
      const elapsedMs = now - waitingSince;
      if (options.manualVerificationMs !== undefined && elapsedMs < timeout && snapshot.indicators.includes('iframe')) {
        verifyBy ??= now + options.manualVerificationMs;
      }
      const signature = JSON.stringify(snapshot);
      if (signature !== lastSnapshot) {
        await options.onChallenge?.({ phase: 'waiting', ...snapshot, elapsedMs,
          ...(verifyBy !== undefined && { verifyBy: new Date(verifyBy) }) });
        lastSnapshot = signature;
      }
    }
    const remaining = (verifyBy ?? waitingSince + timeout) - Date.now();
    if (remaining <= 0) {
      if (!snapshot) throw new Error('Page navigation did not settle. No retry will be attempted.');
      await options.onChallenge?.({ phase: 'timed-out', ...snapshot, elapsedMs: Date.now() - waitingSince });
      throw new CloudflareChallengeError('Cloudflare challenge timed out. Stopping the batch.');
    }
    await setTimeout(Math.min(options.pollMs ?? 500, remaining), undefined, options.signal ? { signal: options.signal } : {});
  }
}
