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
  const state: { text: string; sent: number; planRequests: number; composerReads: number; turns: number;
    snapshots: number; disposed: number; onComposerRead?: () => void; onTurnsCount?: () => void } = {
      text: '', sent: 0, planRequests: 0, composerReads: 0, turns: 0, snapshots: 0, disposed: 0,
    };
  const neutral = {
    or() { return this; }, filter() { return this; }, first() { return this; },
    async isVisible() { return false; }, async evaluateAll() { return []; },
  };
  const composer = {
    filter() { return this; }, first() { return this; },
    async isVisible() { return true; }, async isEditable() { return true; },
    async fill(value: string) { state.text = value; },
    async evaluate() { state.composerReads++; state.onComposerRead?.(); return state.text; },
  };
  const send = {
    filter() { return this; }, first() { return this; },
    async isVisible() { return true; }, async isEnabled() { return true; },
    async click() { state.sent++; },
  };
  const form = { filter() { return this; }, getByRole() { return neutral; } };
  const turns = { async count() { state.onTurnsCount?.(); return state.turns; } };
  function start(path: string): Request {
    if (path.startsWith('/backend-api/accounts/check/')) state.planRequests++;
    const request = {
      url: () => origin + path, isNavigationRequest: () => false, method: () => 'GET',
    } as unknown as Request;
    emitter.emit('request', request);
    return request;
  }
  function respond(request: Request, status: number, data: unknown, headers: Record<string, string> = {}): void {
    const response = {
      url: () => request.url(), request: () => request, status: () => status,
      headers: () => headers, ok: () => status >= 200 && status < 300, json: async () => data,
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
    evaluateHandle: async () => { state.snapshots++; return { dispose: async () => { state.disposed++; } }; },
  }) as unknown as Page;
  return { page, state, start, respond };
}

const options = { url: origin + '/', pollMs: 1, readyTimeoutMs: 100, answerTimeoutMs: 100 };

test('a different account cannot receive a profile batch', async () => {
  const f = fixture();
  await assert.rejects(runChat(f.page, [prompt], { ...options, expectedEmail: 'other@example.test' }), /Account changed/);
  assert.equal(f.state.sent, 0);
});

test('verified identity selects prompts before filling, and a duplicate can stop before submission', async () => {
  const blocked = fixture();
  await assert.rejects(runChat(blocked.page, [prompt], { ...options, onAccount: email => {
    assert.equal(email, 'fixture@example.test');
    throw new Error('duplicate');
  } }), /duplicate/);
  assert.equal(blocked.state.sent, 0);
  assert.equal(blocked.state.text, '');

  const selected = fixture();
  await runChat(selected.page, [prompt], { ...options, onAccount: (_email, prompts) => {
    prompts.splice(0, 1, { id: 'selected', text: 'account-specific message' });
  } });
  assert.equal(selected.state.sent, 1);
  assert.equal(selected.state.text, 'account-specific message');
});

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

test('a refresh started during the final composer read must settle before submission', async () => {
  const f = fixture();
  let refreshed = false;
  f.state.onComposerRead = () => {
    if (f.state.composerReads !== 2) return;
    const pending = f.start(accountPath);
    setTimeout(() => { refreshed = true; f.respond(pending, 200, body('free')); }, 20);
  };
  await runChat(f.page, [prompt], { ...options, onEvent: event => {
    if (event === 'sending') assert.equal(refreshed, true);
  } });
  assert.equal(f.state.sent, 1);
  assert.equal(f.state.planRequests, 2);
});

test('a late paid, invalid, or absent refresh never authorizes submission', async () => {
  for (const value of ['paid', 'invalid', 'absent'] as const) {
    const f = fixture();
    f.state.onComposerRead = () => {
      if (f.state.composerReads !== 2) return;
      const pending = f.start(accountPath);
      if (value !== 'absent') setTimeout(() => f.respond(pending, 200, value === 'paid' ? body('plus') : {}), 20);
    };
    await assert.rejects(runChat(f.page, [prompt], options),
      value === 'paid' ? NonFreeAccountError : ProfileNotReadyError, value);
    assert.equal(f.state.sent, 0, value);
  }
});

test('a turn snapshot taken during a plan refresh is replaced before submission', async () => {
  const f = fixture();
  f.state.turns = 1;
  let refreshed = false;
  f.state.onTurnsCount = () => {
    if (f.state.planRequests !== 1) return;
    const pending = f.start(accountPath);
    setTimeout(() => { refreshed = true; f.respond(pending, 200, body('free')); }, 20);
  };
  await runChat(f.page, [prompt], { ...options, onEvent: event => {
    if (event === 'sending') {
      assert.equal(refreshed, true);
      assert.equal(f.state.snapshots, 2);
      assert.equal(f.state.disposed, 1);
    }
  } });
  assert.equal(f.state.sent, 1);
  assert.equal(f.state.disposed, 2);
});

test('a late access block while collecting prior turns prevents submission', async () => {
  for (const status of [403, 429]) {
    const f = fixture();
    f.state.onTurnsCount = () => {
      delete f.state.onTurnsCount;
      f.respond(f.start('/backend-api/sentinel/test'), status, {});
    };
    await assert.rejects(runChat(f.page, [prompt], options), AccessBlockedError);
    assert.equal(f.state.sent, 0, String(status));
  }
});

test('a late challenge blocks submission until a native response clears it', async () => {
  const f = fixture();
  let cleared = false;
  f.state.onTurnsCount = () => {
    delete f.state.onTurnsCount;
    const request = f.start('/backend-api/sentinel/test');
    f.respond(request, 403, {}, { 'cf-mitigated': 'challenge' });
    setTimeout(() => { cleared = true; f.respond(f.start('/backend-api/sentinel/test'), 200, {}); }, 20);
  };
  await runChat(f.page, [prompt], { ...options, onEvent: event => {
    if (event === 'sending') assert.equal(cleared, true);
  } });
  assert.equal(f.state.sent, 1);
});

test('an identity refresh during the final composer read must settle before submission', async () => {
  const f = fixture();
  let refreshed = false;
  f.state.onComposerRead = () => {
    if (f.state.composerReads !== 2) return;
    const pending = f.start('/backend-api/me');
    f.respond(pending, 200, new Promise(resolve => setTimeout(() => {
      refreshed = true;
      resolve({ email: 'fixture@example.test' });
    }, 20)));
  };
  await runChat(f.page, [prompt], { ...options, onEvent: event => {
    if (event === 'sending') assert.equal(refreshed, true);
  } });
  assert.equal(f.state.sent, 1);
});

test('an account switch during the final composer read never sends to the new account', async () => {
  const f = fixture();
  f.state.onComposerRead = () => {
    if (f.state.composerReads === 2) {
      f.respond(f.start('/backend-api/me'), 200, { email: 'other@example.test' });
    }
  };
  await assert.rejects(runChat(f.page, [prompt], options), ProfileNotReadyError);
  assert.equal(f.state.sent, 0);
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
