import type { Page, Request, Response } from 'playwright';
import { observeAccount, parseIdentity, type AccessOptions } from '../browser/account.ts';

export type Fields = Record<string, unknown>;
export interface User { id: string; name: string; email: string }
export interface Workspace {
  id: string; name: string; structure: string; plan: string; role: string;
  disabled: boolean; subscription: Fields;
}
export interface Snapshot {
  time: number;
  usage: Fields;
  details: Record<string, Fields>;
  overview: string[];
  issues: string[];
}

const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => typeof v === 'string' ? v : '';
const pick = (v: Fields, keys: string[]) => Object.fromEntries(keys.filter(k =>
  Object.hasOwn(v, k) && (v[k] === null || ['string', 'number', 'boolean'].includes(typeof v[k]))).map(k => [k, v[k]]));

export function workspaces(value: unknown): Workspace[] {
  if (!object(value)) return [];
  const entries = Array.isArray(value.accounts)
    ? value.accounts.filter(object).map(account => ({ account: { ...account, account_id: account.id } }))
    : object(value.accounts) ? Object.values(value.accounts) : [];
  const result = new Map<string, Workspace>();
  for (const entry of entries) {
    if (!object(entry) || !object(entry.account)) continue;
    const a = entry.account;
    const id = str(a.account_id);
    if (!id || result.has(id)) continue; // "default" is an alias, not another workspace.
    const entitlement = object(entry.entitlement) ? entry.entitlement : {};
    const previous = object(entry.last_active_subscription) ? entry.last_active_subscription : {};
    result.set(id, {
      id, name: str(a.name) || (a.structure === 'personal' ? 'Personal' : id),
      structure: str(a.structure), plan: str(a.plan_display_name) || str(a.plan_type),
      role: str(a.account_user_role), disabled: a.is_deactivated === true,
      subscription: {
        ...pick(a, ['plan_type', 'workspace_type', 'is_trial', 'is_view_only', 'created_time', 'is_usage_based_seat_enabled']),
        ...pick(entitlement, ['has_active_subscription', 'subscription_plan', 'expires_at', 'renews_at', 'cancels_at',
          'billing_period', 'billing_currency', 'is_active_subscription_gratis', 'is_delinquent', 'grace_period_end_timestamp']),
        ...pick(previous, ['will_renew']),
      },
    });
  }
  return [...result.values()];
}

// Never copy the account payload, payment method, chat titles, URLs, cursors or credentials into the report.
const privateKey = /(?:^|_)(?:id|ids|email|user|auth|authorization|password|secret|token|cookie|session|cursor|url|uri|payment|card|address|title|prompt|description|content|message|link|avatar|picture|phone|api_key)(?:_|$)/i;
const metricLabels = new Set([
  'plan_type', 'premium_exhausted_at', 'available_at', 'type', 'kind', 'heading', 'profile_subtext', 'label',
  'text', 'tone', 'action', 'reason', 'role', 'seat_type', 'trial_expires_at', 'limit_name', 'metered_feature',
  'data_freshness_ts', 'group_by', 'group', 'date', 'skill_name', 'display_name', 'model', 'speed', 'thread_source',
  'turn_trigger', 'surface', 'units', 'window_start', 'as_of', 'client_id', 'balance_unit', 'data_as_of',
  'balance_usage_credits', 'data_status', 'usage_source', 'reasoning_effort', 'plugin_name', 'coverage_start',
  'starts_at', 'ends_at', 'dimension', 'key', 'balance', 'auto_reload_credit_discount_policy', 'status', 'end_date',
  'start_date', 'name', 'marketplace', 'occurred_at', 'currency', 'limit', 'used', 'remaining',
]);
function metrics(value: unknown, field = ''): unknown {
  if (Array.isArray(value)) return value.map(item => metrics(item, field));
  if (typeof value === 'string') {
    return metricLabels.has(field) && value.length < 256 && !/@|https?:|\bBearer\s/i.test(value) ? value : null;
  }
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => ['client_id', 'daily_user_limit'].includes(key) ||
      !privateKey.test(key.replace(/([a-z])([A-Z])/g, '$1_$2')))
    .map(([key, item]) => [key, metrics(item, key)]));
}

const base = '/backend-api/';
export function source(url: URL): string | undefined {
  if (!url.pathname.startsWith(base)) return;
  const path = url.pathname.slice(base.length);
  if (path === 'me' || path.startsWith('accounts/check/') || path === 'accounts/optimized/check' ||
      path === 'wham/accounts/check') return path;
  if (/^accounts\/[^/]+\/remaining_balance$/.test(path)) return 'remaining_balance';
  if (path === 'subscriptions/auto_top_up/settings') return 'auto_top_up';
  if (!/^wham\/(?:usage(?:\/(?:[\w-]+|thread_usage\/query_v2|chatpass\/apps))?|rate-limit-reset-credits(?:\/history)?|analytics\/[\w-]+)$/.test(path)) return;
  const key = path.slice('wham/'.length);
  const query = url.searchParams;
  const range = ['start_date', 'end_date', 'days', 'group_by', 'group'].map(k => query.get(k))
    .filter(v => v && /^[\w-]{1,32}$/.test(v));
  return [key, ...range].join(' ');
}

export class Capture {
  user?: User;
  identityChanged = false;
  selected = '';
  private chat: Workspace[] = [];
  private codex: Workspace[] = [];
  get spaces(): Workspace[] {
    return [...this.chat, ...this.codex.filter(s => !this.chat.some(t => t.id === s.id))];
  }
  pending = 0;
  changed = Date.now();
  private details = new Map<string, Record<string, Fields>>();
  private errors = new Map<string, Set<string>>();
  private latest = new Map<string, number>();
  private balanceHistoryUnavailable = false;

  accept(key: string, workspace: string, data: unknown, sequence = 0): void {
    if (!object(data)) return this.failed(key, workspace, 0, sequence);
    if (!this.isCurrent(key, workspace, sequence)) return;
    if (key === 'me') {
      if (this.user && (this.user.id !== data.id || this.user.email !== data.email)) {
        this.identityChanged = true;
        this.details.clear();
        this.selected = '';
        this.chat = [];
        this.codex = [];
      }
      delete this.user;
      const { email } = parseIdentity(data);
      if (str(data.id) && email) this.user = { id: str(data.id), name: str(data.name), email };
      return;
    }
    if (key.startsWith('accounts/check/')) {
      this.chat = workspaces(data);
      return;
    }
    if (key === 'wham/accounts/check') {
      this.codex = workspaces(data);
      return;
    }
    if (!workspace) return;
    if (key === 'accounts/optimized/check') {
      this.selected = workspace;
      if (!object(data.account_user)) return;
      data = pick(data.account_user, ['role', 'seat_type', 'is_trial', 'trial_expires_at']);
    } else if (key === 'auto_top_up') {
      data = pick(data, ['is_enabled', 'recharge_threshold', 'recharge_target', 'recharge_monthly_limit',
        'recharge_monthly_remaining', 'auto_reload_credit_discount_policy']);
    } else if (key === 'usage') {
      if (data.account_id !== workspace) {
        delete this.details.get(workspace)?.usage;
        return;
      }
      this.selected ||= workspace;
    }
    if (!this.details.has(workspace)) this.details.set(workspace, {});
    this.details.get(workspace)![key] = data as Fields;
    this.changed = Date.now();
  }

  private isCurrent(key: string, workspace: string, sequence: number): boolean {
    const event = key === 'me' || key.startsWith('accounts/') || key === 'wham/accounts/check' ? key : workspace + ':' + key;
    if ((this.latest.get(event) ?? -1) > sequence) return false;
    this.latest.set(event, sequence);
    return true;
  }

  failed(key: string, workspace: string, status: number, sequence: number): void {
    if (!this.isCurrent(key, workspace, sequence)) return;
    if (key === 'me') delete this.user;
    if (!workspace) return;
    if (key === 'usage') delete this.details.get(workspace)?.usage;
    if (status === 404 && key.startsWith('usage/plan_limit_balance_history')) {
      this.balanceHistoryUnavailable = true;
      return;
    }
    if (!this.errors.has(workspace)) this.errors.set(workspace, new Set());
    this.errors.get(workspace)!.add(key + ': ' + (status ? 'HTTP ' + status : '読込失敗'));
  }

  get active() { return this.spaces.find(s => s.id === this.selected); }
  get ready() {
    const usage = this.details.get(this.selected)?.usage;
    return !!(this.active && this.user && usage && usage.account_id === this.selected &&
      this.user.id === usage.user_id && this.user.email.toLowerCase() === str(usage.email).toLowerCase());
  }
  has(prefix: string) {
    return Object.keys(this.details.get(this.selected) ?? {}).some(k => k.startsWith(prefix));
  }

  snapshot(overview: string[]): Snapshot {
    if (!this.ready) throw new Error('Usage identity was not verified.');
    const { usage, ...details } = this.details.get(this.selected)!;
    const summary = Object.fromEntries(Object.entries(usage!).filter(([key]) =>
      !['account_id', 'user_id', 'email', 'rate_limit_upsell'].includes(key)));
    const issues = [...this.errors.get(this.selected) ?? []];
    if (this.balanceHistoryUnavailable && !this.has('usage/plan_limit_history')) issues.push('利用枠履歴: HTTP 404');
    return {
      time: Date.now(), usage: metrics(summary) as Fields,
      details: Object.fromEntries(Object.entries(details).map(([key, data]) => [key, metrics(data) as Fields])),
      overview, issues,
    };
  }
}

/** Bind responses at request time so that late bodies cannot leak across a switch, even to the same workspace. */
export function observeUsage(page: Page, origin: string, onChallenge?: AccessOptions['onChallenge']) {
  let current = new Capture();
  let sequence = 0;
  const pending = new WeakMap<Request, { capture: Capture; key: string; workspace: string; seq: number }>();
  const request = (req: Request, url: URL) => {
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) current = new Capture();
    if (url.origin !== origin) return;
    const key = source(url);
    if (!key) return;
    const workspace = req.headers()['chatgpt-account-id'] ?? '';
    if (key === 'remaining_balance' && url.pathname.split('/')[3] !== workspace) return;
    pending.set(req, { capture: current, key, workspace, seq: ++sequence });
    current.pending++;
  };
  const failed = (req: Request) => {
    const item = pending.get(req);
    if (!item) return;
    pending.delete(req);
    item.capture.pending--;
    if (req.failure()?.errorText !== 'net::ERR_ABORTED') item.capture.failed(item.key, item.workspace, 0, item.seq);
  };
  const response = async (res: Response, json: () => Promise<unknown>) => {
    const req = res.request();
    const item = pending.get(req);
    if (!item) return;
    pending.delete(req);
    const { capture, key, workspace, seq } = item;
    try {
      if (current !== capture) return;
      if (res.ok()) capture.accept(key, workspace, await json(), seq);
      else capture.failed(key, workspace, res.status(), seq);
    } catch {
      capture.failed(key, workspace, 0, seq);
    } finally {
      capture.pending--;
    }
  };
  const { account, dispose } = observeAccount(page, origin, onChallenge, { source, request, failed, response });
  return { account, dispose, get current() { return current; } };
}
