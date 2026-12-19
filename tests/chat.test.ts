import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { AccessBlockedError, AccountUsageLimitError, assertAccess, type ChallengeEvent } from '../src/browser/account.ts';
import { launchProfile } from '../src/browser/chromium.ts';
import { createProfile } from '../src/browser/profiles.ts';
import { LoginRequiredError, runChat } from '../src/chat.ts';

test('a reused Plus tab starts a fresh chat and resets higher effort before every submission', async () => {
  const directory = mkdtempSync('C:/dev/tmp/chatgpt-instant-');
  try {
    const browser = await launchProfile(createProfile(directory));
    try {
      const { page } = browser;
      const posts: string[] = [];
      const url = 'https://chat.test/';
      await page.route('**/*', route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (path === '/backend-api/me') return route.fulfill({ json: { email: 'user@example.test' } });
        if (path === '/backend-api/accounts/check/test') return route.fulfill({ json: { accounts: {
          default: { account: { account_id: 'home', structure: 'personal', is_deactivated: false, plan_type: 'plus' } },
          work: { account: { account_id: 'work', structure: 'workspace', is_deactivated: false, plan_type: 'team' } },
        } } });
        if (path === '/backend-api/f/conversation') {
          posts.push(request.postData()!);
          return route.fulfill({ json: {} });
        }
        if (path !== '/') return route.abort();
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
          <div><button aria-label="プロフィールメニューを開く"></button><span>Plus</span></div>
          <nav><button data-initial-home-action="new-chat" id="fresh">New chat</button></nav>
          <div id="replies"></div><div id="previous" hidden></div>
          <form>
            <textarea id="draft" aria-label="Ask ChatGPT"></textarea>
            <button type="button" id="effort" aria-label="ChatGPT モデルを選択">高</button>
            <button type="button" id="post">Send</button>
          </form>
          <div role="menuitem" id="power" aria-label="パワー" tabindex="-1" hidden>
            <div id="level" role="slider" aria-valuenow="2" aria-valuemin="0" aria-hidden="true">level</div>
          </div>
          <script>
            fetch('/backend-api/me');
            fetch('/backend-api/accounts/check/test', { headers: { 'chatgpt-account-id': 'home' } });
            window.__metrics = { moves: 0, bareEnter: 0, shiftEnter: 0 };
            document.addEventListener('mousemove', () => { window.__metrics.moves++; });
            draft.addEventListener('keydown', event => {
              if (event.key === 'Enter') {
                if (event.shiftKey) window.__metrics.shiftEnter++;
                else { window.__metrics.bareEnter++; event.preventDefault(); }
              }
            });
            let chat = 1;
            fresh.onclick = () => {
              chat++;
              previous.append(...replies.children);
              history.replaceState({}, '', '/');
            };
            effort.onclick = () => { power.hidden = false; };
            power.onkeydown = event => {
              if (event.key === 'ArrowLeft') level.ariaValueNow = String(Number(level.ariaValueNow) - 1);
              if (event.key === 'Escape') {
                power.hidden = true;
                if (level.ariaValueNow === '0') effort.textContent = '即時';
              }
            };
            post.onclick = async () => {
              await fetch('/backend-api/f/conversation', { method: 'POST', body: [chat, effort.textContent, draft.value].join(':') });
              history.replaceState({}, '', '/c/' + chat);
              draft.value = ''; effort.textContent = '高'; level.ariaValueNow = '2';
              replies.insertAdjacentHTML('beforeend', '<div data-talvt-turn-state="streaming"><p data-conversation-role="assistant">OK</p></div>');
              setTimeout(() => { replies.lastElementChild.dataset.talvtTurnState = 'complete'; }, 250);
            };
          </script>` });
      });
      const first = { id: 'one', text: '確認です.\n```ts\nconst x = 1;\n```' };
      const second = { id: 'two', text: '続きの質問, OK?' };
      const third = { id: 'three', text: 'C' };
      let more = true;
      await runChat(page, () => [first, second], {
        url, pollMs: 50, readyTimeoutMs: 10_000, answerTimeoutMs: 10_000,
        nextSession: async () => {
          if (!more) return;
          more = false;
          return [third];
        },
      });
      assert.deepEqual(posts, [`1:即時:${first.text}`, `1:即時:${second.text}`, `2:即時:${third.text}`]);
      const metrics = await page.evaluate(() => (window as unknown as {
        __metrics: { moves: number; bareEnter: number; shiftEnter: number };
      }).__metrics);
      assert.ok(metrics.moves >= 12, `expected smooth pointer trajectory, saw ${metrics.moves} moves`);
      assert.equal(metrics.bareEnter, 0, 'multiline typing must never press bare Enter');
      assert.equal(metrics.shiftEnter, 3, 'newlines must use Shift+Enter');
      assert.equal(await page.locator('#replies > div').getAttribute('data-talvt-turn-state'), 'complete');

      // A hidden description for other models is not a usage warning for the active chat.
      await page.setContent(`<div role="menu"><div aria-hidden="true"><div data-model-picker-list>
        <span class="sr-only" id="limit">利用上限に達しました</span>
      </div></div></div>`);
      assert.equal(await assertAccess(page, {}), 0);
      await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div role="alert">利用上限に達しました</div>'));
      await assert.rejects(assertAccess(page, {}), AccountUsageLimitError);
      await page.setContent('<div role="alert">You have reached your usage limit</div>');
      const identity = { status: 200, settled: true, validJson: true, email: 'user@example.test' };
      await assert.rejects(assertAccess(page, { identity }), (error: unknown) =>
        error instanceof AccountUsageLimitError && error.email === identity.email);
      await assert.rejects(assertAccess(page, { challenges: new Map([['/', { request: 'document', status: 403 }]]) },
        { challengeTimeoutMs: 0 }), /Cloudflare challenge/);
      await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div role="alert">Too many requests</div>'));
      await assert.rejects(assertAccess(page, {}), (error: unknown) =>
        error instanceof AccessBlockedError && !(error instanceof AccountUsageLimitError));
    } finally { await browser.close(); }
  } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); }
});

test('access checks repeat only a read interrupted by navigation', async () => {
  let failure: Error | undefined = new Error('Execution context was destroyed, most likely because of a navigation');
  let reads = 0;
  const locator = {
    or() { return this; }, filter() { return this; }, first() { return this; },
    async evaluateAll() {
      reads++;
      if (failure) { const error = failure; failure = undefined; throw error; }
      return [];
    },
    async isVisible() { return false; },
  };
  const page = {
    isClosed: () => false, getByText: () => locator, locator: () => locator, frames: () => [], title: async () => 'ChatGPT',
  } as unknown as Page;
  await assertAccess(page, {}, { pollMs: 1, challengeTimeoutMs: 1000 });
  assert.equal(reads, 2);
  failure = new Error('Target page, context or browser has been closed');
  await assert.rejects(assertAccess(page, {}), /Target page, context or browser has been closed/);
});

test('only a stable, unconflicted login surface becomes a confirmed logout', async t => {
  let clock = 0;
  t.mock.method(Date, 'now', () => clock += 10_000);
  for (const mode of ['logged-out', 'pending', 'conflicting', 'transient', 'blocked', 'offsite'] as const) {
    const origin = 'https://chatgpt.com';
    const emitter = new EventEmitter();
    const frame = {};
    let loginReads = 0;
    const neutral = {
      or() { return this; }, filter() { return this; }, first() { return this; }, getByRole() { return this; },
      async isVisible() { return false; }, async evaluateAll() { return []; },
    };
    const login = { ...neutral, async isVisible() { return mode !== 'transient' || loginReads++ === 0; } };
    const page = Object.assign(emitter, {
      url: () => mode === 'offsite' ? 'https://other.invalid/' : origin + '/',
      isClosed: () => false, mainFrame: () => frame, frames: () => [], title: async () => 'ChatGPT',
      getByText: () => neutral, getByTestId: () => neutral, locator: () => neutral,
      getByRole: (role: string, options?: { name?: RegExp }) =>
        (role === 'button' || role === 'link') && options?.name?.source.includes('Log in') ? login : neutral,
      goto: async () => {
        const request = (path: string, navigation = false) => ({ url: () => origin + path, isNavigationRequest: () => navigation });
        const respond = (req: ReturnType<typeof request>, status: number, body: unknown) => emitter.emit('response', {
          url: () => req.url(), request: () => req, status: () => status, frame: () => frame,
          headers: () => ({}), ok: () => status >= 200 && status < 300, json: async () => body,
        });
        respond(request('/', true), mode === 'blocked' ? 403 : 200, {});
        if (mode === 'pending' || mode === 'conflicting' || mode === 'transient') {
          const identity = request('/backend-api/me');
          emitter.emit('request', identity);
          if (mode !== 'pending') {
            respond(identity, 200, { email: 'user@example.test' });
            const plan = request('/backend-api/accounts/check/test');
            emitter.emit('request', plan);
            respond(plan, 200, { accounts: { default: { account: { plan_type: 'free' } } } });
          }
        }
      },
    }) as unknown as Page;
    try {
      await runChat(page, [{ id: 'test', text: 'test' }], { readyTimeoutMs: 15_000, pollMs: 1 });
      assert.fail(`Expected ${mode} to stop before submission`);
    } catch (error) {
      assert.equal(error instanceof LoginRequiredError, mode === 'logged-out', mode);
      if (mode === 'blocked') assert.ok(error instanceof AccessBlockedError);
    }
  }
});

test('a known challenge remains blocking if navigation interrupts page inspection', async () => {
  const locator = {
    or() { return this; }, filter() { return this; }, first() { return this; },
    async evaluateAll() { return []; }, async isVisible() { return false; },
  };
  const page = {
    isClosed: () => false, getByText: () => locator, locator: () => locator,
    title: async () => { throw new Error('Execution context was destroyed during navigation'); },
  } as unknown as Page;
  const challenges: ChallengeEvent[] = [];
  const account = { challenges: new Map([['/backend-api/me', { request: 'identity' as const, status: 403 }]]) };
  await assert.rejects(assertAccess(page, account, {
    pollMs: 1, challengeTimeoutMs: 5, onChallenge: event => { challenges.push(event); },
  }), (error: unknown) => error instanceof AccessBlockedError && /Cloudflare challenge timed out/.test(error.message));
  const timeout = challenges.find(event => event.phase === 'timed-out');
  assert.ok(timeout && timeout.phase === 'timed-out');
  assert.deepEqual(timeout.indicators, ['response', 'page-unavailable']);
  assert.deepEqual(timeout.responses, [{ request: 'identity', status: 403 }]);
  assert.doesNotMatch(JSON.stringify(challenges), /backend-api/);
  await assert.rejects(assertAccess(page, {}, { pollMs: 1, challengeTimeoutMs: 5 }),
    /Page navigation did not settle/);
});
