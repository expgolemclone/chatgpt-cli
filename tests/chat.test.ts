import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { AccessBlockedError, assertAccess, type ChallengeEvent } from '../src/browser/account.ts';
import { LoginRequiredError, runChat } from '../src/chat.ts';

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
      or() { return this; }, filter() { return this; }, first() { return this; },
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
    pollMs: 1, challengeTimeoutMs: 5, onChallenge: event => challenges.push(event),
  }), (error: unknown) => error instanceof AccessBlockedError && /Cloudflare challenge timed out/.test(error.message));
  const timeout = challenges.find(event => event.phase === 'timed-out');
  assert.ok(timeout && timeout.phase === 'timed-out');
  assert.deepEqual(timeout.indicators, ['response', 'page-unavailable']);
  assert.deepEqual(timeout.responses, [{ request: 'identity', status: 403 }]);
  assert.doesNotMatch(JSON.stringify(challenges), /backend-api/);
  await assert.rejects(assertAccess(page, {}, { pollMs: 1, challengeTimeoutMs: 5 }),
    /Page navigation did not settle/);
});
