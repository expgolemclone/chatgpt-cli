import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Page } from 'playwright';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkAccessCooldown } from '../src/browser/access.ts';
import { launchProfile } from '../src/browser/chromium.ts';
import type { Inspection } from '../src/browser/inspect.ts';
import { createProfile, listProfiles } from '../src/browser/profiles.ts';
import { pruneProfiles } from '../src/browser/prune.ts';
import { readRegularFile, replaceRegularFile } from '../src/storage/files.ts';
import { accountKey } from '../src/storage/history.ts';
import { readAdminUsage } from '../src/usage/admin.ts';
import { Capture, observeUsage, source, workspaces } from '../src/usage/capture.ts';
import { collectSession } from '../src/usage/collect.ts';
import { html, previous, tracker, type Report } from '../src/usage/report.ts';
import { readLedger } from '../src/usage/ledger.ts';
import { syncUsage } from '../src/usage/sync.ts';

const fixtureUser = { id: 'A', email: 'a@example.test', name: '</script><script>throw 1</script>' };
const personal = { account: { structure: 'personal', account_id: 'home', plan_type: 'free', is_deactivated: false } };
const business = { account: { structure: 'workspace', account_id: 'org', plan_type: 'team', name: 'Demo' } };
const mixed = { accounts: { default: personal, home: personal, org: business } };

test('usage verifies both identities, retains independent periods, and removes sensitive fields', () => {
  const c = new Capture();
  c.accept('me', 'org', fixtureUser);
  c.accept('accounts/check/v4', 'org', mixed);
  c.accept('wham/accounts/check', 'org', { accounts: [{ id: 'org' }, { id: 'extra', is_deactivated: true }] });
  assert.deepEqual(c.spaces.map(s => s.id), ['home', 'org', 'extra']);
  c.accept('accounts/optimized/check', 'org', { account_user: { seat_type: 'standard', phone: 'SECRET' } });
  const item = { user_id: 'A', account_id: 'org', email: fixtureUser.email, plan_type: 'team',
    credits: { balance: '0', has_credits: false }, model_usage: { demo: { available: false } } };
  for (const mismatch of [{ account_id: 'home' }, { email: 'b@example.test' }, { user_id: 'B' }]) {
    c.accept('usage', 'org', { ...item, ...mismatch });
    assert.throws(() => c.snapshot([]), /not verified/);
  }
  c.accept('usage', 'org', item, 7);
  c.accept('usage', 'org', { ...item, credits: { balance: 'old' } }, 6);
  c.failed('usage', 'org', 500, 5);
  c.accept('auto_top_up', 'org', { payment_method: 'SECRET', is_enabled: true });
  c.accept('usage/thread_usage/query_v2', 'org', { threads: [{
    thread_id: 'SECRET', title: 'SECRET', weekly_limit_percent: 0.1, customField: 'SECRET', sessionToken: 'SECRET',
    apiKey: 'SECRET', name: 'https://example.test/SECRET', groups: [{ model: 'demo', turns: 0 }],
  }] });
  c.accept('usage/other', 'home', { value: 'wrong workspace' });
  const daily = 'https://chatgpt.com/backend-api/wham/analytics/daily-workspace-usage-counts?start_date=';
  for (const date of ['2026-01-01', '2026-01-24']) {
    const key = source(new URL(daily + date + '&workspace_user=SECRET'))!;
    c.accept(key, 'org', { data: [{ date, totals: { text_total_tokens: 456, access_token: 'SECRET' } }] });
  }
  const snapshot = c.snapshot([]);
  assert.equal(Object.keys(snapshot.details).filter(k => k.startsWith('analytics/')).length, 2);
  assert.deepEqual(snapshot.usage.credits, { balance: '0', has_credits: false });
  assert.match(JSON.stringify(snapshot), /text_total_tokens/);
  assert.match(JSON.stringify(snapshot), /"model":"demo","turns":0/);
  assert.equal(source(new URL('https://chatgpt.com/backend-api/wham/usage/threads/private-id')), undefined);
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET|wrong workspace/);
  c.accept('usage', 'org', { ...item, account_id: 'home' }, 8);
  assert.equal(c.ready, false);
});

test('admin throttling is isolated from ChatGPT and stops new admin visits until Retry-After', async () => {
  const f = fixture();
  const browser = {
    async openBackgroundTab() {
      visits++;
      const events = new EventEmitter();
      return Object.assign(events, {
        goto: async () => {
          events.emit('response', {
            url: () => 'https://admin.openai.com/api/workspaces/org/billing', status: () => 429,
            headers: () => ({ 'retry-after': '7200' }),
          });
        },
        close: async () => {},
      }) as unknown as Page;
    },
  };
  const owner = { ...workspaces(mixed)[1]!, role: 'account-owner' };
  let visits = 0;
  try {
    assert.equal(await readAdminUsage(f.temporary, browser, { ...owner, role: 'standard-user' }, () => {}), undefined);
    const started = Date.now();
    const denied = await readAdminUsage(f.temporary, browser, owner, () => {});
    assert.match(String(denied?.status), /429/);
    assert.doesNotThrow(() => checkAccessCooldown(f.root));
    assert.throws(() => checkAccessCooldown(join(f.temporary, 'admin-access'), started + 7_000_000), /cooldown/);
    await readAdminUsage(f.temporary, browser, owner, () => {});
    assert.equal(visits, 1);
  } finally { f.dispose(); }
});

test('the switcher visits both logins, separates a shared team and restores each original workspace', async () => {
  const f = fixture();
  const changes: string[] = [];
  const report: Report = { started: 1, updated: 2, finished: false, notices: [], rows: [],
    profiles: [{ name: 'test', state: 'running', notes: [] }], unmatched: [] };
  try {
    const browser = await launchProfile(f.profiles[0]!);
    try {
      await browser.page.context().route('**/*', route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== 'https://chatgpt.com') return route.abort();
        if (req.isNavigationRequest()) {
          const id = url.searchParams.get('login') ?? 'a';
          const ws = url.searchParams.get('ws') ?? 'home-a';
          const other = id === 'a' ? 'b' : 'a';
          changes.push(id + ':' + ws);
          return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
            <main>Usage limits · 100% left</main>
            <button role="link" onclick="history.replaceState(null,'','/')">Back to app</button>
            <button aria-label="Open profile menu" onpointerdown="document.querySelector('#m').hidden=false">Menu</button>
            <div role="menu" id="m" hidden><button role="menuitem" aria-haspopup="menu"
              onclick="document.querySelector('#sub').hidden=false">Switch</button></div>
            <div role="menu" id="sub" hidden>
              <button role="menuitem">${id}@example.test</button>
              <button role="menuitem" aria-current="${ws === 'org'}" onclick="location.href='/?login=${id}&ws=org'">Demo</button>
              <button role="menuitem" aria-current="${ws !== 'org'}" onclick="location.href='/?login=${id}&ws=home-${id}'">Personal account</button>
              <button role="menuitem" onclick="location.href='/?login=${other}&ws=home-${other}'">${other}@example.test</button>
            </div>
            <script>
              window.onhashchange = () => history.replaceState(null, '', '/settings/usage');
              for (const p of ['me','accounts/check/test','accounts/optimized/check','wham/accounts/check','wham/usage',
                'wham/rate-limit-reset-credits','wham/analytics/daily-workspace-usage-counts']) {
                fetch('/backend-api/'+p,{ headers: {'chatgpt-account-id':'${ws}','test-login':'${id}'} });
              }
            </script>` });
        }
        const headers = req.headers();
        const id = headers['test-login'];
        const workspace = headers['chatgpt-account-id'];
        const user = { id, email: id + '@example.test' };
        if (url.pathname === '/backend-api/me') return route.fulfill({ json: user });
        if (url.pathname.includes('/accounts/check/')) return route.fulfill({ json: { accounts: {
          default: { account: { ...personal.account, account_id: 'home-' + id } },
          ...(workspace !== 'org' && { org: { ...business, entitlement: { has_active_subscription: true } } }),
        } } });
        if (url.pathname.endsWith('/wham/accounts/check')) {
          return route.fulfill({ json: { accounts: [{ ...business.account, id: 'org' }] } });
        }
        if (url.pathname === '/backend-api/wham/usage') return route.fulfill({ json: {
          user_id: id, email: user.email, account_id: workspace, credits: { balance: id === 'a' ? '0' : '8' },
        } });
        return route.fulfill({ json: {} });
      });
      await collectSession(f.root, browser, tracker(report, report.profiles[0]!, new Map(), () => {}), new AbortController().signal);
      assert.deepEqual(changes, ['a:home-a', 'a:org', 'a:home-a', 'b:home-b', 'b:org', 'b:home-b', 'a:home-a']);
      assert.equal(report.rows.length, 4);
      assert.deepEqual(report.rows.filter(r => r.space.id === 'org').map(r => r.data?.usage.credits),
        [{ balance: '0' }, { balance: '8' }]);
      assert.ok(report.rows.every(r => r.state === 'done'));
      assert.ok(report.rows.filter(r => r.space.id === 'org').every(r => r.space.subscription.has_active_subscription));

      // The two ranges overlap and can contain the same number of active days.
      const details = report.rows[0]!.data!.details;
      for (const [start, turns] of [['01', 56], ['24', 0]] as const) {
        details['analytics/daily-workspace-usage-counts 2026-01-' + start + ' 2026-01-30 day'] = {
          data: [{ date: '2026-01-30', totals: { turns } }],
        };
      }
      report.finished = true;
      const { page } = browser;
      await page.setContent(html(report));
      const plans = page.locator('tr.data .tag');
      assert.deepEqual(await plans.allTextContents(), ['Business', 'Business']);
      await page.selectOption('#plan', 'Free');
      assert.deepEqual(await plans.allTextContents(), ['Free', 'Free']);
      await page.selectOption('#plan', 'all');
      assert.equal(await plans.count(), 4);
      await page.selectOption('#order', 'turns');
      const first = page.locator('tr.data').first();
      assert.match(await first.innerText(), /56 ターン/);
      await page.selectOption('#period', '7');
      assert.match(await first.innerText(), /0 ターン/);
      assert.match(await page.locator('tr.data').last().innerText(), /ー ターン/);
    } finally { await browser.close(); }
  } finally { f.dispose(); }
});

test('remaining tokens use the tighter current allowance per member, independent of filters and credits', async () => {
  const f = fixture();
  try {
    const browser = await launchProfile(f.profiles[0]!);
    try {
      const { page } = browser;
      const time = Date.UTC(2026, 0, 30);
      await page.clock.install({ time: time - 60_000 });
      await page.clock.pauseAt(time);
      const window = (seconds: number, used: number, until = 60) =>
        ({ limit_window_seconds: seconds, used_percent: used, reset_at: time / 1000 + until });
      const member = (id: string, plan: string, rate_limit: object): Report['rows'][number] => ({
        user: { ...fixtureUser, id, email: id + '@example.test' },
        space: { ...workspaces(mixed)[1]!, plan }, state: 'done', profiles: [],
        data: { time, issues: [], overview: [], details: { remaining_balance: { balance: 999 } },
          usage: { plan_type: plan, rate_limit, rate_limit_reset_credits: { available_count: 2 } } },
      });
      const standard = { primary_window: window(18000, 90, 2), secondary_window: window(604800, 0) };
      const report: Report = { started: time, updated: time, finished: true, profiles: [], unmatched: [], notices: [], rows: [
        member('a', 'team', standard),
        member('b', 'team', { primary_window: window(18000, 0, 90), secondary_window: window(604800, 0, 90), limit_reached: true }),
        member('c', 'plus', { primary_window: window(18000, 0), secondary_window: window(604800, 99) }),
        member('d', 'prolite', { primary_window: window(604800, 99) }),
        { ...member('e', 'team', standard), state: 'failed' },
        member('f', 'plus', { primary_window: window(18000, 0) }),
        member('g', 'free', standard),
      ] };
      await page.setContent(html(report));
      const total = page.locator('#available');
      const amounts = page.locator('tr.data td:nth-child(4) b');
      assert.equal(await total.textContent(), '約 960万');
      assert.deepEqual(await amounts.allTextContents(), ['約 600万', '約 220万', '約 140万', '0', 'ー', 'ー']);
      await page.selectOption('#plan', 'Plus');
      assert.deepEqual(await amounts.allTextContents(), ['約 140万', 'ー']);
      await page.clock.fastForward(2000);
      assert.equal(await total.textContent(), '約 740万');
      await page.selectOption('#plan', 'Business');
      assert.match(await page.locator('#by-plan').innerText(), /Business Standard\s+0/);
      assert.deepEqual(await amounts.allTextContents(), ['0', 'ー', 'ー']);
      assert.equal(await page.locator('tr.data td:nth-child(4) small').innerText(), '再取得待ち');
      await page.clock.fastForward(60_000);
      assert.equal(await total.textContent(), '0');
      await page.clock.fastForward(30_000);
      assert.equal(await total.textContent(), 'ー');

      // Only the 7-day model mix should affect the projection, not the displayed activity period.
      const row = member('h', 'team', { primary_window: window(18000, 0, 300), secondary_window: window(604800, 0, 300) });
      const daily = (input: number, cached: number) => ({ data: ['2026-01-28', '2026-01-29'].map(date => ({
        date, models: [{ model: 'gpt-6.3-astra', uncached_text_input_tokens: input, cached_text_input_tokens: cached, text_output_tokens: 0 }],
      })) });
      row.data!.details = {
        'usage/daily-workspace-user-token-usage-breakdown 2026-01-01 2026-01-30 day': daily(0, 20_000_000),
        'usage/daily-workspace-user-token-usage-breakdown 2026-01-24 2026-01-30 day': daily(20_000_000, 0),
      };
      await page.goto('about:blank');
      await page.setContent(html({ ...report, rows: [row] }));
      assert.equal(await total.textContent(), '約 214万');
      await page.selectOption('#period', '7');
      assert.equal(await total.textContent(), '約 214万');
    } finally { await browser.close(); }
  } finally { f.dispose(); }
});

test('a delayed response cannot cross navigation to another login on the same workspace', async () => {
  const events = new EventEmitter();
  const frame = {};
  const page = Object.assign(events, { mainFrame: () => frame }) as unknown as Page;
  const observation = observeUsage(page, 'https://chatgpt.com');
  const request = { isNavigationRequest: () => false, url: () => 'https://chatgpt.com/backend-api/wham/usage',
    headers: () => ({ 'chatgpt-account-id': 'org' }) };
  let resolve!: (value: object) => void;
  const promise = new Promise<object>(done => { resolve = done; });
  events.emit('request', request);
  events.emit('response', { request: () => request, ok: () => true, json: () => promise });
  const first = observation.current;
  events.emit('request', { isNavigationRequest: () => true, frame: () => frame, url: () => 'https://chatgpt.com/' });
  const current = observation.current;
  current.accept('me', 'org', fixtureUser);
  current.accept('accounts/check/v4', 'org', mixed);
  current.accept('accounts/optimized/check', 'org', {});
  resolve({ user_id: 'A', email: fixtureUser.email, account_id: 'org' });
  await promise;
  assert.notEqual(first, current);
  assert.equal(first.pending, 0);
  assert.equal(current.ready, false);
  observation.dispose();
  assert.equal(events.listenerCount('request'), 0);
});

test('usage handles shared workspaces per login, coalesces duplicate profiles, and marks old values as stale', () => {
  const report: Report = { started: 1, updated: 2, finished: false, notices: [], rows: [],
    profiles: ['first', 'second'].map(name => ({ name, state: 'running', notes: [] })), unmatched: [] };
  const candidates = new Map([[accountKey(fixtureUser.email), 'A'], [accountKey('other@example.test'), 'other']]);
  const current = report.profiles[0]!;
  let updates = 0;
  const first = tracker(report, current, candidates, force => { if (force) updates++; });
  first.verification(new Date(1234));
  first.verification(new Date(1234));
  assert.equal(updates, 1);
  assert.equal(current.verifyBy, 1234);
  first.verification();
  assert.equal(updates, 2);
  assert.equal(current.verifyBy, undefined);
  assert.deepEqual(current.notes, []);
  const second = tracker(report, report.profiles[1]!, candidates, () => {});
  const spaces = workspaces(mixed);
  const org = spaces[1]!;
  const userB = { id: 'B', email: 'b@example.test', name: 'B' };
  first.discover(fixtureUser, spaces);
  second.discover(fixtureUser, spaces);
  second.discover(userB, [org]);
  assert.equal(report.rows.length, 3);
  assert.deepEqual(report.unmatched, ['other']);
  assert.equal(first.claim(fixtureUser, org), true);
  assert.equal(second.claim(fixtureUser, org), false);
  assert.equal(second.claim(userB, org), true);
  first.save(fixtureUser, org, { usage: {}, overview: [], details: {}, issues: [], time: 123 });
  const output = html(report);
  assert.ok(!output.includes(fixtureUser.name));
  const saved = previous(output);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.state, 'previous');
  assert.equal(saved[0]!.data?.time, 123);
  assert.equal(saved[0]!.user.name, fixtureUser.name);
  assert.deepEqual(saved[0]!.profiles, ['first', 'second']);
  assert.throws(() => previous('<html>private report</html>'), /Refusing/);
});

const fixtureCsv = 'kind,value,state\nemail,a@example.test,無料\nemail,other@example.test,不明\ncard,1234,使用済み\nphone,0123456789,使用中\n';
const inspection = (email_address: string | null = 'a@example.test', state: Inspection['state'] = 'plus',
  status: Inspection['status'] = 'logged_in', reason = 'confirmed'): Inspection => ({ email_address, state, status, reason });
const unknown = () => inspection(null, '不明', 'unknown', 'fixture');

function fixture() {
  const temporary = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-usage-test-`);
  const root = join(temporary, 'profiles');
  const ledger = join(temporary, 'private-data', 'ledger.csv');
  mkdirSync(join(temporary, 'private-data'));
  writeFileSync(ledger, fixtureCsv);
  const profiles = [createProfile(root), createProfile(root)];
  for (const profile of profiles) writeFileSync(join(profile.path, 'cookies.txt'), 'existing browser data');
  return { temporary, root, ledger, profiles, dispose: () => rmSync(temporary, { recursive: true, force: true }) };
}

test('standard CSV parsing preserves unrelated quoted and multiline fields and validates the email inventory', () => {
  const f = fixture();
  try {
    writeFileSync(f.ledger, '\uFEFFkind,value,state\r\nemail,a@example.test,不明\r\ncard,"12,34","line one\nline two"\r\n');
    assert.deepEqual(readLedger(f.ledger).rows, [
      { kind: 'email', value: 'a@example.test', state: '不明' },
      { kind: 'card', value: '12,34', state: 'line one\nline two' },
    ]);
    for (const contents of [
      '', 'email,state\na@example.test,plus\n', fixtureCsv + 'email,A@example.test,plus\n',
      'kind,value,state\nemail,invalid,plus\n', 'kind,value,state\nemail,a@example.test,pro\n',
      'kind,value,state\ncard,,不明\n', 'kind,value,state\ncard,1234\n',
      'kind,value,state\ncard,"unfinished,不明\n',
    ]) {
      writeFileSync(f.ledger, contents);
      assert.throws(() => readLedger(f.ledger));
    }
    const missing = join(f.temporary, 'missing.csv');
    assert.throws(() => readLedger(missing), /existing ledger/);
    const link = join(f.temporary, 'linked');
    symlinkSync(join(f.temporary, 'private-data'), link, 'junction');
    assert.throws(() => readLedger(join(link, 'ledger.csv')), /unlinked/);
  } finally { f.dispose(); }
});

test('atomic file replacement rejects concurrent edits instead of clobbering them', () => {
  const f = fixture();
  try {
    const before = readRegularFile(f.ledger);
    writeFileSync(f.ledger, fixtureCsv + 'card,5678,未使用\n');
    assert.throws(() => replaceRegularFile(f.ledger, 'must not be written', before), /changed during/);
    assert.equal(readFileSync(f.ledger, 'utf8'), fixtureCsv + 'card,5678,未使用\n');
  } finally { f.dispose(); }
});

test('confirmed identity updates only its email row and moves browser data without changing its identity', async () => {
  const f = fixture();
  try {
    const first = f.profiles[0]!;
    const second = f.profiles[1]!;
    const results = await syncUsage(f.root, f.ledger, first.name, async () => inspection());
    assert.equal(results[0]!.updated, true);
    assert.equal(results[0]!.renamed, true);
    const renamed = join(f.root, 'a@example.test');
    assert.equal(results[0]!.profile.path, renamed);
    assert.equal(results[0]!.profile.name, 'a@example.test');
    assert.equal(readFileSync(join(renamed, '.chatgpt-cli-id'), 'utf8'), first.id);
    assert.equal(readFileSync(join(renamed, 'cookies.txt'), 'utf8'), 'existing browser data');
    assert.equal(existsSync(first.path), false);
    assert.equal(existsSync(second.path), true);
    assert.deepEqual(readLedger(f.ledger).rows, [
      { kind: 'email', value: 'a@example.test', state: 'plus' },
      ...readLedgerFromFixture().slice(1),
    ]);
    await syncUsage(f.root, f.ledger, second.name, async () => inspection('b@example.test', '無料'));
    assert.equal(readLedger(f.ledger).rows.at(-1)!.value, 'b@example.test');
    assert.equal(readFileSync(join(f.root, 'b@example.test', 'cookies.txt'), 'utf8'), 'existing browser data');
    const before = readFileSync(f.ledger, 'utf8');
    const unchanged = await syncUsage(f.root, f.ledger, 'a@example.test', async () => inspection());
    assert.equal(unchanged[0]!.updated, false);
    assert.equal(unchanged[0]!.renamed, false);
    assert.equal(readFileSync(f.ledger, 'utf8'), before);
  } finally { f.dispose(); }
});

function readLedgerFromFixture() {
  return [
    { kind: 'email', value: 'a@example.test', state: '無料' },
    { kind: 'email', value: 'other@example.test', state: '不明' },
    { kind: 'card', value: '1234', state: '使用済み' },
    { kind: 'phone', value: '0123456789', state: '使用中' },
  ];
}

test('logged-out and unknown profiles never rewrite inferred plans, and unconfirmed plans remain unknown', async () => {
  const f = fixture();
  try {
    const first = f.profiles[0]!;
    for (const status of ['logged_out', 'unknown'] as const) {
      await syncUsage(f.root, f.ledger, first.name, async () => inspection(null, '不明', status));
      assert.equal(readFileSync(f.ledger, 'utf8'), fixtureCsv);
      assert.equal(existsSync(first.path), true);
    }
    await syncUsage(f.root, f.ledger, first.name, async () => inspection('a@example.test', '不明'));
    assert.equal(readLedger(f.ledger).rows[0]!.state, '不明');
    assert.equal(readLedger(f.ledger).rows[1]!.state, '不明');
    assert.equal(existsSync(join(f.root, 'a@example.test')), true);
  } finally { f.dispose(); }
});

test('collisions, invalid inspections, duplicate emails, and changed identities fail before ledger changes', async () => {
  for (const scenario of ['collision', 'identity', 'duplicate', 'invalid-state', 'invalid-status',
    '../outside@example.test', 'bad:email@example.test', 'a@example.test.', 'invalid']) {
    const f = fixture();
    try {
      const first = f.profiles[0]!;
      if (scenario === 'collision') mkdirSync(join(f.root, 'a@example.test'));
      if (scenario === 'duplicate') writeFileSync(f.ledger, fixtureCsv + 'email,A@example.test,plus\n');
      const before = readFileSync(f.ledger, 'utf8');
      await assert.rejects(syncUsage(f.root, f.ledger, first.name, async () => {
        if (scenario === 'identity') writeFileSync(join(first.path, '.chatgpt-cli-id'), '0'.repeat(32));
        if (scenario === 'invalid-state') return { ...inspection(), state: 'pro' } as unknown as Inspection;
        if (scenario === 'invalid-status') return { ...inspection(), status: 'invalid' } as unknown as Inspection;
        return inspection(scenario.includes('@') || scenario === 'invalid' ? scenario : 'a@example.test');
      }));
      assert.equal(readFileSync(f.ledger, 'utf8'), before);
      assert.equal(existsSync(first.path), true);
    } finally { f.dispose(); }
  }
});

test('access rejection and cooldown stop the whole collection without retrying or contacting later profiles', async () => {
  for (const reason of ['identity_http_403', 'plan_http_429', 'access_cooldown_until_later', 'access_blocked']) {
    const f = fixture();
    try {
      const calls: string[] = [];
      await assert.rejects(syncUsage(f.root, f.ledger, undefined, async profile => {
        calls.push(profile.path);
        return { ...unknown(), reason };
      }), /Remaining profiles were not contacted/);
      assert.equal(calls.length, 1);
      assert.equal(readFileSync(f.ledger, 'utf8'), fixtureCsv);
      assert.equal(listProfiles(f.root).length, 2);
    } finally { f.dispose(); }
  }
});

test('sync and prune run concurrently across profiles while serializing ledger updates and same-profile access', async () => {
  const f = fixture();
  let resume!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const first = syncUsage(f.root, f.ledger, f.profiles[0]!.name, async () => {
    entered();
    await waiting;
    throw new Error('fixture inspection failure');
  });
  try {
    await started;
    const third = createProfile(f.root);

    const [secondSync, thirdSync, pruned, fullSync] = await Promise.all([
      syncUsage(f.root, f.ledger, f.profiles[1]!.name, async () => inspection('second@example.test', 'plus')),
      syncUsage(f.root, f.ledger, third.name, async () => inspection('third@example.test', '無料')),
      (async () => {
        const items = [];
        for await (const item of pruneProfiles(f.root, async () => false, async () => unknown())) items.push(item);
        return items;
      })(),
      syncUsage(f.root, f.ledger, undefined, async () => unknown()),
    ]);
    assert.equal(secondSync[0]!.renamed, true);
    assert.equal(thirdSync[0]!.renamed, true);
    assert.ok(pruned.some(item => item.profile.id === f.profiles[0]!.id && item.reason === 'profile_in_use'));
    assert.ok(fullSync.some(item => item.profile.id === f.profiles[0]!.id && item.reason === 'profile_in_use'));
    const emails = new Map(readLedger(f.ledger).rows.filter(row => row.kind === 'email').map(row => [row.value, row.state]));
    assert.equal(emails.get('second@example.test'), 'plus');
    assert.equal(emails.get('third@example.test'), '無料');

    const queued = syncUsage(f.root, f.ledger, f.profiles[0]!.name, async () => inspection('first@example.test', 'plus'));
    await new Promise(resolve => setTimeout(resolve, 150));
    resume();
    await assert.rejects(first, /fixture inspection failure/);
    const next = await queued;
    assert.equal(next.length, 1);
    assert.equal(next[0]!.profile.name, 'first@example.test');
    assert.equal(readLedger(f.ledger).rows.find(row => row.value === 'first@example.test')?.state, 'plus');
  } finally {
    resume();
    await first.catch(() => {});
    f.dispose();
  }
});

test('sync validates empty collections, unmarked profiles, and ledger location', async () => {
  const f = fixture();
  try {
    const empty = join(f.temporary, 'empty');
    mkdirSync(empty);
    assert.deepEqual(await syncUsage(empty, f.ledger), []);
    mkdirSync(join(empty, 'unmarked'));
    await assert.rejects(syncUsage(empty, f.ledger, 'unmarked'), /No profile named/);
    const unsafeLedger = join(f.root, 'ledger.csv');
    writeFileSync(unsafeLedger, fixtureCsv);
    await assert.rejects(syncUsage(f.root, unsafeLedger), /outside/);
  } finally { f.dispose(); }
});

