import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { AccessBlockedError, assertAccess, type ChallengeEvent } from '../src/browser/account.ts';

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
