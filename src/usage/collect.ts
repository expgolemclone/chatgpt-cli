import { dirname } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { Locator, Page } from 'playwright';
import { checkAccessCooldown, deferAccess } from '../browser/access.ts';
import { AccessBlockedError, accessBlock, assertAccess, emailPattern } from '../browser/account.ts';
import { manualVerification } from '../browser/notice.ts';
import { launchProfile } from '../browser/chromium.ts';
import { inspectPage, type Inspection } from '../browser/inspect.ts';
import type { Profile } from '../browser/profiles.ts';
import type { LoginObservation } from '../profile-maintenance.ts';
import { observeUsage, type Capture, type Snapshot, type User, type Workspace } from './capture.ts';
import { readAdminUsage } from './admin.ts';

const origin = 'https://chatgpt.com';
const usagePath = '/settings/usage';
const personal = /^(?:個人(?:アカウント|用)?|Personal(?: account| workspace)?)$/i;
const profileButton = /プロフィールメニューを開く|Open profile menu/i;
const email = /[^\s@]+@[^\s@]+/;
const normal = (s: string) => s.trim().toLowerCase();

export interface Progress {
  candidate(address: string): void;
  discover(user: User, spaces: Workspace[]): void;
  claim(user: User, space: Workspace): boolean;
  save(user: User, space: Workspace, snapshot: Snapshot): void;
  miss(user: User, space: Workspace, message: string): void;
  verification(deadline?: Date): void;
  note(message: string): void;
}

class VisitError extends Error {}
export function failure(error: unknown): string {
  if (error instanceof VisitError) return error.message;
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return '画面の読み込みがタイムアウト';
    if (/has been closed|browser closed|page crashed/i.test(error.message)) return '読み込み中に専用 Edge が終了しました';
    if (/net::ERR_/.test(error.message)) return '通信に失敗しました';
    if (/^navigation_http_\d+$/.test(error.message)) return '画面の読み込み失敗 · HTTP ' + error.message.slice(-3);
  }
  return '取得失敗';
}

async function activate(element: Locator) {
  await element.evaluate(el => (el as HTMLElement).click());
}

interface Choice { label: string; current: boolean; address: string }
async function switcher(page: Page, user: User) {
  const menus = page.locator('[role="menu"]:visible');
  const profile = page.getByRole('button', { name: profileButton }).last();
  if (new URL(page.url()).pathname === usagePath) {
    await activate(page.locator('button[role=link]').filter({ hasText: /^(?:アプリに戻る|Back to (?:the )?app)$/i }).first());
  }
  await profile.waitFor({ state: 'visible', timeout: 12_000 });
  if (!await menus.count()) {
    await profile.dispatchEvent('pointerdown', { pointerType: 'mouse', button: 0 });
    if (!await menus.first().waitFor({ state: 'visible', timeout: 500 }).then(() => true, () => false)) {
      await activate(profile);
    }
  }
  if (await menus.count() < 2) {
    const trigger = menus.first().locator('[role=menuitem][aria-haspopup=menu]').filter({ hasNotText: /^(Help|ヘルプ)$/i }).first();
    await activate(trigger);
  }
  const items = menus.nth(1).locator('[role=menuitem]');
  await items.first().waitFor({ state: 'visible' });
  const choices: Choice[] = (await items.evaluateAll(elements => elements.map(el => ({
    label: (el as HTMLElement).innerText.trim(), current: el.getAttribute('aria-current') === 'true',
  })))).map(item => ({ ...item, address: normal(item.label.match(email)?.[0] ?? '') }));
  const addresses = [...new Set(choices.map(c => c.address).filter(Boolean))];
  if (addresses.length && !addresses.includes(normal(user.email))) throw new VisitError('切替メニューのアカウントが不一致');
  const choose = (matches: number[]) => {
    if (matches.length !== 1) throw new VisitError('切替先を一意に識別できません');
    const i = matches[0]!;
    return { item: items.nth(i), ...choices[i]! };
  };
  return {
    addresses,
    account: (address: string) => choose(choices.flatMap((c, i) => c.address === address ? [i] : [])),
    workspace: (space: Workspace) => choose(choices.flatMap((c, i) => {
      if (c.address || /^(?:アカウントを追加|ワークスペースを作成|Add account|Create (?:a )?workspace)$/i.test(c.label)) return [];
      return (space.structure === 'personal' ? personal.test(c.label) : c.label === space.name) ? [i] : [];
    })),
  };
}

// For profile maintenance and OAuth handoff, with all involved directories locked.
// Use a new observation: neither a historical report nor the first selected
// login tells us whether a profile also contains someone else's session.
export async function verifySingleLogin(profile: Profile, expectedEmail: string, expectCanceled = false) {
  const root = dirname(profile.path);
  checkAccessCooldown(root);
  const browser = await launchProfile(profile);
  const { page } = browser;
  page.setDefaultTimeout(5000);
  const options = manualVerification(browser);
  const usage = observeUsage(page, origin, options.onChallenge);
  const { account } = usage;
  try {
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    const inspection = await inspectPage(page, account, origin, options, expectedEmail);
    const capture = usage.current;
    const { user } = capture;
    const { identity, plan } = account;
    if (inspection.status !== 'logged_in' || !user || identity?.id !== user.id || normal(user.email) !== normal(expectedEmail) ||
        !plan?.settled || plan.status !== 200 || plan.sending === 'unknown' ||
        (plan.sending === 'canceled-workspace') !== expectCanceled) return;
    const menu = await switcher(page, user);
    await assertAccess(page, account, options);
    const spaces = capture.spaces.map(space => space.id).sort();
    if (usage.current !== capture || capture.identityChanged || capture.user !== user ||
        identity !== account.identity || plan !== account.plan || !spaces.length ||
        menu.addresses.length !== 1 || menu.addresses[0] !== normal(user.email)) return;
    return { user: user.id, spaces };
  } catch (error) {
    const blocked = accessBlock(account, 'profile check', error);
    if (blocked) {
      await deferAccess(root, blocked.retryAt);
      throw blocked;
    }
    throw error;
  } finally {
    usage.dispose();
    await browser.close();
  }
}

type Login = { user: User; capture: Capture };
type Selection = Login & { space: Workspace };

async function readUsage(page: Page, c: Capture, guard: () => void, signal: AbortSignal): Promise<Snapshot> {
  if (new URL(page.url()).pathname !== usagePath) {
    if (new URL(page.url()).pathname !== '/') throw new VisitError('使用状況の画面を開けません');
    await page.evaluate(() => { location.hash = 'settings/Usage'; });
  }
  const main = page.locator('main');
  const analytics = main.getByRole('button', { name: /^(?:利用状況分析|分析|Analytics)$/i });
  const onUsagePage = () => new URL(page.url()).pathname === usagePath;
  const loading = /読み込(?:み中|んで)|\bloading\b/i;
  const deadline = Date.now() + 10_000;
  let lines: string[] = [];
  // Read the overview after its asynchronous cards settle, before changing tabs.
  while (Date.now() < deadline) {
    guard();
    if (onUsagePage() && c.ready && await main.count() === 1 &&
        (c.has('rate-limit-reset-credits') || c.has('usage/plan_limit_history'))) {
      lines = (await main.innerText()).split('\n').map(s => s.trim()).filter(Boolean);
      if (lines.length && !lines.some(s => loading.test(s))) break;
    }
    await setTimeout(100, undefined, { signal });
  }
  if (!c.ready) throw new VisitError('本人と利用枠の照合が未完了');
  const overview = lines.filter(s => !loading.test(s) && !/@|https?:|[•*]{3}|支払方法|payment method/i.test(s));
  const hasAnalytics = onUsagePage() && await analytics.isVisible();
  if (hasAnalytics) {
    guard();
    await activate(analytics);
    const periods = main.locator('button').filter({ hasText: /^30\s*(?:日間|日|days|d)$/i });
    if (await periods.first().waitFor({ state: 'attached', timeout: 1800 }).then(() => true, () => false)) {
      await periods.evaluateAll(elements => elements.forEach(el => (el as HTMLElement).click()));
    }
  }
  const clicked = Date.now();
  while (Date.now() - clicked < 6500) {
    guard();
    if (!c.pending && Date.now() - Math.max(clicked, c.changed) > 250 &&
        (c.has('analytics/daily-workspace-usage-counts') || Date.now() - clicked > 2000)) break;
    await setTimeout(100, undefined, { signal });
  }
  const snapshot = c.snapshot(overview);
  if (c.pending) snapshot.issues.push('詳細の読み込み未完了');
  if (hasAnalytics && !c.has('analytics/daily-workspace-usage-counts')) snapshot.issues.push('日別実績を未取得');
  if (!overview.length || lines.some(s => loading.test(s))) snapshot.issues.push('概要の読込未完了');
  return snapshot;
}

/** One isolated, locked Edge profile. Only the site's own menus change account and workspace. */
export async function collectProfile(profile: Profile, progress: Progress, stop: AbortController) {
  const browser = await launchProfile(profile).catch(() => { throw new VisitError('専用 Edge を起動できません'); });
  let collected = false;
  try {
    const result = await collectSession(profile, browser, progress, stop.signal);
    collected = true;
    return result;
  } catch (error) {
    // Stop other workers before waiting for the owned browser to exit.
    if (error instanceof AccessBlockedError) stop.abort();
    throw error;
  } finally {
    try { await browser.close(); }
    catch {
      const message = '専用 Edge の終了を確認できません';
      if (collected) throw new VisitError(message);
      progress.note(message);
    }
  }
}

type BrowserSession = Awaited<ReturnType<typeof launchProfile>>;

function observeSession(root: string, browser: BrowserSession, progress: Progress, signal: AbortSignal) {
  const { page } = browser;
  page.setDefaultTimeout(5000);
  const options = { ...manualVerification(browser, event => {
    if (event.phase === 'waiting' && event.verifyBy) progress.verification(event.verifyBy);
    if (event.phase === 'cleared') progress.verification();
  }), readingUsage: true, signal };
  const usage = observeUsage(page, origin, options.onChallenge);
  const { account } = usage;
  const guard = () => {
    signal.throwIfAborted();
    checkAccessCooldown(root);
    if (account.block || account.challengeLimit) throw accessBlock(account, 'usage', null)!;
    if (new URL(page.url()).origin !== origin) throw new VisitError('ログインが必要です');
  };
  const requireLogin = (result: Inspection): Login => {
    if (result.status === 'logged_out') throw new VisitError('未ログイン');
    guard();
    const capture = usage.current;
    const { user } = capture;
    if (result.status !== 'logged_in' || !user || result.email_address !== user.email) {
      throw new VisitError('ログインまたは所属先を確認できません');
    }
    return { user, capture };
  };
  const selection = async ({ user, capture }: Login): Promise<Selection> => {
    const deadline = Date.now() + 3000;
    while (!capture.active && Date.now() < deadline) {
      guard();
      await setTimeout(100, undefined, { signal });
    }
    const { active } = capture;
    if (capture !== usage.current || capture.user?.id !== user.id || capture.user.email !== user.email || !active) {
      throw new VisitError('ログインまたは所属先を確認できません');
    }
    return { user, space: active, capture };
  };
  const change = async (entry: { item: Locator; label: string }, address: string, id?: string) => {
    guard();
    const before = usage.current;
    if ((await entry.item.innerText()).trim() !== entry.label) throw new VisitError('切替メニューが変化しました');
    const [navigation] = await Promise.all([
      page.waitForEvent('framenavigated', {
        predicate: frame => frame === page.mainFrame() && usage.current !== before, timeout: 20_000,
      }),
      activate(entry.item),
    ]);
    await navigation.waitForLoadState('domcontentloaded', { timeout: 20_000 });
    const next = await selection(requireLogin(await inspectPage(page, account, origin, options)));
    if (normal(next.user.email) !== address || (id && next.space.id !== id)) throw new VisitError('切替先の照合に失敗');
    return next;
  };
  return { root, browser, page, progress, options, usage, guard, requireLogin, selection, change };
}

type Session = ReturnType<typeof observeSession>;

async function readMembership(session: Session, current: Selection): Promise<Snapshot | undefined> {
  const { root, browser, page, options, usage, progress, guard } = session;
  const { user, space, capture } = current;
  const [snapshot, admin] = await Promise.allSettled([
    readUsage(page, capture, guard, options.signal),
    readAdminUsage(dirname(root), browser, space, guard, options.signal),
  ]);
  guard();
  await assertAccess(page, usage.account, options);
  guard();
  if (admin.status === 'rejected') throw admin.reason;
  if (snapshot.status === 'rejected') {
    const error = snapshot.reason;
    if (error instanceof VisitError || error instanceof Error && error.name === 'TimeoutError') {
      progress.miss(user, space, failure(error));
      return;
    }
    throw error;
  }
  if (capture !== usage.current || capture.selected !== space.id || !capture.ready ||
      capture.user?.id !== user.id || usage.account.identity?.email !== user.email) {
    throw new VisitError('読込中にアカウントが変化しました');
  }
  if (admin.value) snapshot.value.details.admin = admin.value;
  return snapshot.value;
}

async function visitAccount(session: Session, first: Selection) {
  const { page, progress, guard, change, usage } = session;
  const { user } = first;
  const address = normal(user.email);
  const spaces = [first.space, ...first.capture.spaces.filter(s => s.id !== first.space.id)];
  progress.discover(user, spaces);
  let current = first;
  let switched = false;
  let menu: Awaited<ReturnType<typeof switcher>> | undefined;
  try {
    for (const space of spaces) {
      if (space.disabled || !progress.claim(user, space)) continue;
      guard();
      if (space.id !== current.space.id) {
        menu ??= await switcher(page, user);
        if (!menu.workspace(current.space).current) throw new VisitError('選択中の所属先が不一致');
        let target;
        try { target = menu.workspace(space); } catch (error) {
          progress.miss(user, space, failure(error));
          continue;
        }
        switched = true;
        menu = undefined;
        current = await change(target, address, space.id);
      }
      if (current.user.id !== user.id) throw new VisitError('アカウントが変化しました');
      const data = await readMembership(session, current);
      if (!data) continue;
      // The second membership list can arrive after the initial identity and plan.
      const more = current.capture.spaces.filter(s => !spaces.some(known => known.id === s.id));
      if (more.length) {
        progress.discover(user, more);
        spaces.push(...more);
      }
      // Some switches only return the compact Codex list. Preserve the full membership
      // observed for this same login and workspace earlier in the current visit.
      const active = current.capture.active!;
      const samePlan = active.subscription.plan_type === space.subscription.plan_type;
      const complete = samePlan && !Object.hasOwn(active.subscription, 'has_active_subscription') &&
        Object.hasOwn(space.subscription, 'has_active_subscription');
      progress.save(user, complete ? space : active, data);
    }
    menu ??= await switcher(page, user);
    return menu.addresses.filter(a => a !== address);
  } finally {
    if (switched && usage.current.selected !== first.space.id) {
      try {
        guard();
        const back = menu ?? await switcher(page, user);
        await change(back.workspace(first.space), address, first.space.id);
      } catch (error) {
        progress.note('元のワークスペースへの復元を確認できません');
        throw error;
      }
    }
  }
}

async function restoreAccount(session: Session, initial: Selection) {
  const { usage, guard, page, progress, change } = session;
  const user = usage.current.user;
  if (user?.id === initial.user.id) return;
  try {
    guard();
    if (!user) throw new VisitError('アカウント不明');
    const back = await switcher(page, user);
    const address = normal(initial.user.email);
    const restored = await change(back.account(address), address);
    if (restored.user.id !== initial.user.id) throw new VisitError('切替先の照合に失敗');
    if (restored.space.id !== initial.space.id) {
      const choices = await switcher(page, restored.user);
      await change(choices.workspace(initial.space), address, initial.space.id);
    }
  } catch (error) {
    progress.note('元のアカウントへの復元を確認できません');
    throw error;
  }
}

export async function collectSession(profile: Profile, browser: BrowserSession, progress: Progress,
  signal: AbortSignal): Promise<LoginObservation | 'canceled-workspace' | 'logged-out'> {
  const root = dirname(profile.path);
  const session = observeSession(root, browser, progress, signal);
  const { page, usage, options, requireLogin, selection, change, guard } = session;
  const { account } = usage;
  try {
    signal.throwIfAborted();
    checkAccessCooldown(root);
    await page.goto(origin + usagePath, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    // Only the original login can authorize deletion. A canceled workspace may have no selectable usage page.
    const inspection = await inspectPage(page, account, origin, options);
    if (usage.current.identityChanged) throw new VisitError('読込中にアカウントが変化しました');
    if (inspection.status === 'logged_out') return 'logged-out';
    if (inspection.status === 'canceled_workspace' && !emailPattern.test(profile.name)) return 'canceled-workspace';
    const login = requireLogin(inspection);
    const { email, id: userId } = login.user;
    const mismatch = emailPattern.test(profile.name) && normal(profile.name) !== normal(email);
    const sending = account.plan?.settled && account.plan.status === 200 ? account.plan.sending : 'unknown';
    if (sending === 'canceled-workspace') {
      progress.discover(login.user, []);
      // No workspace selection is needed. Maintenance must confirm this login in a new Edge process.
      return mismatch ? { email, userId, canceled: true } : 'canceled-workspace';
    }
    const initial = await selection(login);
    const others = await visitAccount(session, initial);
    for (const address of others) if (emailPattern.test(address)) progress.candidate(address);
    for (const other of others) {
      guard();
      const menu = await switcher(page, initial.user);
      const entry = menu.account(other);
      try {
        const next = await change(entry, other);
        await visitAccount(session, next);
      } finally {
        await restoreAccount(session, initial);
      }
    }
    return mismatch && !others.length && sending !== 'unknown' ? { email, userId, canceled: false } : { email };
  } catch (error) {
    if (signal.aborted && !account.block && !account.challengeLimit) signal.throwIfAborted();
    throw accessBlock(account, 'usage', error) ?? error;
  } finally {
    usage.dispose();
  }
}
