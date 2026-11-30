import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Page, Request, Response } from 'playwright';
import { AccessBlockedError } from '../src/browser/account.ts';
import { NonFreeAccountError, ProfileNotReadyError, runChat } from '../src/chat.ts';

const origin = 'https://chatgpt.com';
const accountPath = '/backend-api/accounts/check/refresh';
const body = (plan: string) => ({ accounts: { default: { account: { plan_type: plan } } } });
const prompt = { id: 'fixture', text: 'fixture message' };

function fixture() {
  const emitter = new EventEmitter();
  const frame = {};
  const state = { text: '', sent: 0, planRequests: 0 };
  const neutral = {
    or() { return this; }, filter() { return this; }, first() { return this; },
    async isVisible() { return false; }, async evaluateAll() { return []; },
  };
  const composer = {
    filter() { return this; }, first() { return this; },
    async isVisible() { return true; }, async isEditable() { return true; },
    async fill(value: string) { state.text = value; }, async evaluate() { return state.text; },
  };
  const send = {
    filter() { return this; }, first() { return this; },
    async isVisible() { return true; }, async isEnabled() { return true; },
    async click() { state.sent++; },
  };
  const form = { filter() { return this; }, getByRole() { return neutral; } };
  const turns = { async count() { return 0; } };
  function start(path: string): Request {
    if (path.startsWith('/backend-api/accounts/check/')) state.planRequests++;
    const request = {
      url: () => origin + path, isNavigationRequest: () => false, method: () => 'GET',
    } as unknown as Request;
    emitter.emit('request', request);
    return request;
  }
  function respond(request: Request, status: number, data: unknown): void {
    const response = {
      url: () => request.url(), request: () => request, status: () => status,
      headers: () => ({}), ok: () => status >= 200 && status < 300, json: async () => data,
    } as unknown as Response;
    emitter.emit('response', response);
  }
  const page = Object.assign(emitter, {
    isClosed: () => false,
    mainFrame: () => frame,
    frames: () => [],
    title: async () => 'ChatGPT',
    url: () => origin + '/',
    getByText: () => neutral,
    getByTestId: () => neutral,
    getByRole: (role: string, options?: { name?: RegExp }) => role === 'textbox' ? composer
      : role === 'button' && options?.name?.source.includes('Send prompt') ? send : neutral,
    locator: (selector: string) => selector === 'form' ? form
      : selector === '[data-talvt-turn-state]' ? turns : neutral,
    goto: async () => {
      respond(start('/backend-api/me'), 200, { email: 'fixture@example.test' });
      respond(start(accountPath), 200, body('free'));
      await Promise.resolve();
    },
    waitForResponse: async () => ({ ok: () => true, status: () => 200 }),
    evaluate: async () => true,
  }) as unknown as Page;
  return { page, state, start, respond };
}

const options = { url: origin + '/', pollMs: 1, readyTimeoutMs: 100, answerTimeoutMs: 100 };

test('an in-flight native plan refresh resolves before a single submission', async () => {
  const f = fixture();
  const events: string[] = [];
  await runChat(f.page, [prompt], {
    ...options,
    beforeSend: async () => {
      const pending = f.start(accountPath);
      setTimeout(() => f.respond(pending, 200, body('free')), 20);
    },
    onEvent: event => events.push(event),
  });
  assert.equal(f.state.sent, 1);
  assert.equal(f.state.planRequests, 2, 'The runner must not initiate another plan request.');
  assert.deepEqual(events, ['sending', 'sent', 'completed']);
});

test('a pending refresh never authorizes paid, unauthorized, invalid, or absent plan evidence', async () => {
  for (const value of ['paid', 'unauthorized', 'invalid', 'absent'] as const) {
    const f = fixture();
    const events: string[] = [];
    await assert.rejects(runChat(f.page, [prompt], {
      ...options,
      beforeSend: async () => {
        const pending = f.start(accountPath);
        if (value !== 'absent') setTimeout(() => f.respond(pending, value === 'unauthorized' ? 401 : 200,
          value === 'paid' ? body('plus') : {}), 20);
      },
      onEvent: event => events.push(event),
    }), value === 'paid' ? NonFreeAccountError : ProfileNotReadyError, value);
    assert.equal(f.state.sent, 0, value);
    assert.deepEqual(events, [], value);
  }
});

test('an older free response cannot authorize submission while the latest plan is pending', async () => {
  const f = fixture();
  await assert.rejects(runChat(f.page, [prompt], {
    ...options,
    beforeSend: async () => {
      const older = f.start(accountPath);
      const latest = f.start(accountPath);
      setTimeout(() => f.respond(older, 200, body('free')), 10);
      setTimeout(() => f.respond(latest, 200, body('plus')), 25);
    },
  }), NonFreeAccountError);
  assert.equal(f.state.sent, 0);
  assert.equal(f.state.planRequests, 3);
});

test('access blocks, identity loss, and composer changes during a pending refresh prevent submission', async () => {
  for (const value of ['blocked', 'identity', 'edited'] as const) {
    const f = fixture();
    await assert.rejects(runChat(f.page, [prompt], {
      ...options,
      beforeSend: async () => {
        const pending = f.start(accountPath);
        setTimeout(() => {
          if (value === 'edited') f.state.text = 'Changed by user';
          if (value === 'identity') f.respond(f.start('/backend-api/me'), 401, {});
          f.respond(pending, value === 'blocked' ? 403 : 200, body('free'));
        }, 20);
      },
    }), value === 'blocked' ? AccessBlockedError : ProfileNotReadyError, value);
    assert.equal(f.state.sent, 0, value);
  }
});
