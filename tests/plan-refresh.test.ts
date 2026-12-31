import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Page, Request, Response } from 'playwright';
import { AccessBlockedError, parsePlan } from '../src/browser/account.ts';
import { AccountMismatchError, BusinessAccountError, CanceledWorkspaceError, ProfileNotReadyError, runChat } from '../src/chat.ts';

const origin = 'https://chatgpt.com';
const accountPath = '/backend-api/accounts/check/refresh';
const body = (plan: string) => ({
  accounts: { default: { account: { account_id: 'personal', structure: 'personal', is_deactivated: false, plan_type: plan } } },
});
const prompt = { id: 'fixture', text: 'fixture message' };

function fixture(overlapAtStartup = false) {
  const emitter = new EventEmitter();
  const frame = {};
  const state: { text: string; sent: number; planRequests: number; composerReads: number; turns: number;
    snapshots: number; disposed: number; instant: boolean | undefined;
    onEditable?: () => void; onComposerRead?: () => void; onTurnsCount?: () => void } = {
      text: '', sent: 0, planRequests: 0, composerReads: 0, turns: 0, snapshots: 0, disposed: 0, instant: true,
    };
  const neutral = {
    or() { return this; }, filter() { return this; }, first() { return this; },
    async isVisible() { return false; }, async count() { return 0; }, async evaluateAll() { return []; },
  };
  let page!: Page;
  const composer = {
    filter() { return this; }, first() { return this; },
    page: () => page,
    async waitFor() {}, async scrollIntoViewIfNeeded() {},
    async boundingBox() { return { x: 120, y: 500, width: 480, height: 60 }; },
    async isVisible() { return true; }, async isEditable() { state.onEditable?.(); return true; },
    async click() {},
    async evaluate() {
      if (state.text) { state.composerReads++; state.onComposerRead?.(); }
      return state.text;
    },
  };
  const send = {
    filter() { return this; }, first() { return this; },
    page: () => page,
    async waitFor() {}, async scrollIntoViewIfNeeded() {},
    async boundingBox() { return { x: 620, y: 510, width: 40, height: 40 }; },
    async isVisible() { return true; }, async isEnabled() { return true; },
    async click() { state.sent++; state.text = ''; },
  };
  const instant = { ...neutral, async isVisible() { return state.instant !== undefined; }, async innerText() { return state.instant ? '即時' : '高'; } };
  const form = {
    filter() { return this; },
    getByRole(_role: string, { name }: { name: RegExp }) {
      return name.test('Send') ? send : name.test('ChatGPT モデルを選択') ? instant : neutral;
    },
  };
  const turns = {
    filter() { return this; },
    async count() { state.onTurnsCount?.(); return state.turns; },
    async evaluateAll() { return true; },
  };
  function start(path: string, workspace = 'personal'): Request {
    if (path.startsWith('/backend-api/accounts/check/')) state.planRequests++;
    const request = {
      url: () => origin + path, isNavigationRequest: () => false, method: () => 'GET',
      headers: () => ({ 'chatgpt-account-id': workspace }),
    } as unknown as Request;
    emitter.emit('request', request);
    return request;
  }
  function fail(request: Request, errorText = 'net::ERR_ABORTED'): void {
    request.failure = () => ({ errorText });
    emitter.emit('requestfailed', request);
  }
  function respond(request: Request, status: number, data: unknown, headers: Record<string, string> = {}): void {
    const response = {
      url: () => request.url(), request: () => request, status: () => status,
      headers: () => headers, ok: () => status >= 200 && status < 300, json: async () => data,
    } as unknown as Response;
    emitter.emit('response', response);
  }
  page = Object.assign(emitter, {
    isClosed: () => false,
    mainFrame: () => frame,
    frames: () => [],
    viewportSize: () => ({ width: 1280, height: 720 }),
    mouse: {
      move: async () => {},
    },
    keyboard: {
      type: async (value: string) => { state.text += value; },
      insertText: async (value: string) => { state.text += value; },
      press: async (key: string) => { if (key === 'Shift+Enter') state.text += '\n'; },
    },
    title: async () => 'ChatGPT',
    url: () => origin + '/',
    getByText: () => neutral,
    getByTestId: () => neutral,
    getByRole: (role: string) => role === 'textbox' ? composer : neutral,
    locator: (selector: string) => selector === 'form' ? form
      : selector === '[data-talvt-turn-state]' ? turns : neutral,
    goto: async () => {
      const identity = start('/backend-api/me');
      const initial = start(accountPath);
      const duplicate = overlapAtStartup && start(accountPath);
      respond(identity, 200, { email: 'fixture@example.test' });
      respond(initial, 200, body('free'));
      if (duplicate) fail(duplicate);
      await Promise.resolve();
    },
    waitForResponse: async () => ({ ok: () => true, status: () => 200 }),
    evaluateHandle: async () => { state.snapshots++; return { dispose: async () => { state.disposed++; } }; },
  }) as unknown as Page;
  return { page, state, start, respond, fail, emitter };
}

const options = { url: origin + '/', pollMs: 1, readyTimeoutMs: 100, answerTimeoutMs: 100 };

test('a different account cannot receive a profile batch', async () => {
  const f = fixture();
  await assert.rejects(runChat(f.page, [prompt], { ...options, expectedEmail: 'other@example.test' }), /Account changed/);
  assert.equal(f.state.sent, 0);

  for (const replacement of [undefined, 'old@example.test', 'actual@example.test']) {
    const first = fixture();
    first.page.goto = async () => {
      const req = { url: first.page.url, isNavigationRequest: () => true };
      first.emitter.emit('response', { url: first.page.url, request: () => req, status: () => 200,
        frame: first.page.mainFrame, ok: () => true, headers: () => ({}) });
      first.respond(first.start('/backend-api/me'), 200, { id: 'user-1', email: 'Actual@example.test' });
      const plan = first.start(accountPath);
      first.state.onEditable = () => {
        delete first.state.onEditable;
        if (replacement) first.respond(first.start('/backend-api/me'), 200, { id: 'user-2', email: replacement });
        first.respond(plan, 200, body('free'));
      };
      return null;
    };
    await assert.rejects(runChat(first.page, () => assert.fail('mismatched account selected prompts'), {
      ...options, expectedEmail: 'old@example.test',
    }), error => {
      assert.ok(error instanceof AccountMismatchError);
      assert.deepEqual(error.login, replacement ? undefined : { email: 'actual@example.test', userId: 'user-1', canceled: false });
      return true;
    });
    assert.equal(first.state.sent, 0);
  }
});

test('verified identity selects prompts before filling, and a duplicate can stop before submission', async () => {
  const blocked = fixture();
  await assert.rejects(runChat(blocked.page, email => {
    assert.equal(email, 'fixture@example.test');
    throw new Error('duplicate');
  }, options), /duplicate/);
  assert.equal(blocked.state.sent, 0);
  assert.equal(blocked.state.text, '');

  const selected = fixture();
  selected.state.onEditable = () => {
    delete selected.state.onEditable;
    const pending = selected.start(accountPath);
    setTimeout(() => selected.respond(pending, 200, body('plus')), 10);
  };
  const sent: string[] = [];
  await runChat(selected.page, async email => {
    assert.equal(email, 'fixture@example.test');
    assert.equal(selected.state.text, '');
    return [prompt, { id: 'selected', text: 'account-specific message' }];
  }, { ...options, onEvent: (event, current, round, plan) => {
    assert.equal(plan, 'plus');
    if (event === 'sending') sent.push(`${round}:${current.id}:${selected.state.text}`);
  } });
  assert.equal(selected.state.sent, 2);
  assert.deepEqual(sent, ['1:fixture:fixture message', '2:selected:account-specific message']);
});

test('an image turn requires Plus before attaching and rechecks attachments before the only click', async () => {
  for (const plan of ['free', 'plus']) {
    const f = fixture();
    let prepared = false;
    await assert.rejects(runChat(f.page, {
      prompt,
      async prepare() {
        prepared = true;
        return async () => false;
      },
      async save() { assert.fail('Unexpected save'); },
    }, { ...options, beforeSend: async () => f.respond(f.start(accountPath), 200, body(plan)) }),
    plan === 'free' ? /Personal Plus/ : /attachments changed/);
    assert.equal(prepared, plan === 'plus');
    assert.equal(f.state.sent, 0);
  }
});

test('an in-flight native plan refresh resolves before a single submission for both Free and Plus', async () => {
  for (const planType of ['free', 'plus'] as const) {
    const f = fixture();
    const events: string[] = [];
    if (planType === 'free') f.state.instant = undefined;
    await runChat(f.page, [prompt], {
      ...options,
      beforeSend: async () => {
        assert.equal(f.state.text, '', 'Pacing must not leave a filled draft in the browser.');
        const pending = f.start(accountPath);
        setTimeout(() => f.respond(pending, 200, body(planType)), 20);
      },
      onEvent: (event, _prompt, _round, _plan, reasoning) => {
        assert.equal(reasoning, planType === 'plus' ? 'instant' : undefined);
        events.push(event);
      },
    });
    assert.equal(f.state.sent, 1, planType);
    assert.equal(f.state.planRequests, 2, 'The runner must not initiate another plan request.');
    assert.deepEqual(events, ['sending', 'sent', 'completed']);
  }
});

test('active Business membership blocks personal Free and Plus before filling and on a late refresh', async () => {
  for (const type of ['free', 'plus']) {
    const mixed = { accounts: {
      ...body(type).accounts,
      work: { account: { account_id: 'work', structure: 'workspace', is_deactivated: false, plan_type: 'team' } },
    } };
    for (const late of [false, true]) {
      const f = fixture();
      f.state.onTurnsCount = () => {
        if (late && f.state.text) f.respond(f.start(accountPath), 200, mixed);
      };
      await assert.rejects(runChat(f.page, [prompt], {
        ...options,
        beforeSend: async () => f.respond(f.start(accountPath), 200, late ? body(type) : mixed),
      }), BusinessAccountError);
      assert.equal(f.state.text, late ? prompt.text : '');
      assert.equal(f.state.sent, 0);
    }
  }
});

test('only a verified workspace cancellation takes precedence over other Business memberships', async () => {
  const account = { account_id: 'old', structure: 'workspace', is_deactivated: true, plan_type: 'team' };
  const entitlement = { has_active_subscription: false };
  const subscription = { will_renew: false, cancellation_outcome: 'deactivate' };
  const canceled = { account, entitlement, last_active_subscription: subscription };
  const active = { account: { ...account, account_id: 'active', is_deactivated: false } };
  const mixed = (old: unknown) => ({ accounts: { ...body('free').accounts, active, old } });

  assert.deepEqual(parsePlan({ accounts: { ...body('plus').accounts, canceled } }),
    { personal: 'plus', sending: 'canceled-workspace' });
  for (const old of [
    { ...canceled, account: { ...account, structure: 'personal' } },
    { ...canceled, account: { ...account, is_deactivated: false } },
    { ...canceled, entitlement: { has_active_subscription: true } },
    { ...canceled, last_active_subscription: { ...subscription, will_renew: true } },
    { ...canceled, last_active_subscription: { will_renew: false } },
    { account, entitlement }, { account, last_active_subscription: subscription },
  ]) assert.equal(parsePlan(mixed(old)).sending, 'business');

  for (const [mode, expected] of [
    ['confirmed', CanceledWorkspaceError], ['mismatch', AccountMismatchError],
    ['blocked', AccessBlockedError], ['superseded', BusinessAccountError],
  ] as const) {
    const f = fixture();
    await assert.rejects(runChat(f.page, () => [prompt], {
      ...options, beforeSend: async () => {
        if (mode === 'mismatch') f.respond(f.start('/backend-api/me'), 200, { email: 'other@example.test' });
        f.respond(f.start(accountPath), 200, mixed(canceled));
        if (mode === 'blocked') f.respond(f.start('/backend-api/sentinel/test'), 403, {});
        if (mode === 'superseded') f.respond(f.start(accountPath), 200, mixed({ account }));
      },
    }), expected, mode);
    assert.equal(f.state.sent, 0);
    assert.equal(f.state.text, '');
  }
});

test('the deactivation page needs both a canceled subscription and a live confirmation when /me returns 402', async () => {
  for (const mode of ['confirmed', 'no-dialog', 'wrong-path', 'not-canceled', 'named', 'server-error']) {
    const f = fixture();
    const { page } = f;
    const button = { first() { return this; }, isVisible: async () => mode !== 'no-dialog' };
    const originalRole = page.getByRole;
    page.getByRole = ((role, options) => role === 'dialog' ? { getByRole: () => button }
      : originalRole(role, options)) as Page['getByRole'];
    page.url = () => origin + (mode === 'wrong-path' ? '/' : '/workspace/deactivated');
    page.goto = async () => {
      const req = { url: page.url, isNavigationRequest: () => true };
      f.emitter.emit('response', { url: page.url, request: () => req, status: () => 200, frame: page.mainFrame,
        ok: () => true, headers: () => ({}) } as unknown as Response);
      f.respond(f.start('/backend-api/me'), mode === 'server-error' ? 500 : 402, {});
      f.respond(f.start(accountPath), 200, { accounts: { old: {
        account: { structure: 'workspace', is_deactivated: true },
        entitlement: { has_active_subscription: false },
        last_active_subscription: { will_renew: false, cancellation_outcome: mode === 'not-canceled' ? null : 'deactivate' },
      } } });
      return null;
    };
    await assert.rejects(runChat(page, [prompt], { ...options, ...(mode === 'named' && { expectedEmail: 'a@example.test' }) }),
      error => (error instanceof CanceledWorkspaceError) === (mode === 'confirmed'), mode);
    assert.equal(f.state.sent, 0);
  }
});

test('a missing Plus picker, a disappearing Free picker and a changed plan never authorize a send', async () => {
  for (const mode of ['missing', 'disappeared', 'plan']) {
    const f = fixture();
    if (mode === 'missing') f.state.instant = undefined;
    f.state.onComposerRead = () => {
      if (f.state.composerReads !== 2) return;
      if (mode === 'plan') f.respond(f.start(accountPath), 200, body('free'));
      else f.state.instant = undefined;
    };
    await assert.rejects(runChat(f.page, [prompt], {
      ...options,
      beforeSend: async () => f.respond(f.start(accountPath), 200, body(mode === 'disappeared' ? 'free' : 'plus')),
    }), ProfileNotReadyError);
    assert.equal(f.state.sent, 0);
  }
});

test('a Plus follow-up cannot be filled into a different conversation while pacing', async () => {
  const f = fixture();
  await assert.rejects(runChat(f.page, [prompt, prompt], {
    ...options,
    beforeSend: async () => {
      if (f.state.sent) f.page.url = () => origin + '/c/other';
      else f.respond(f.start(accountPath), 200, body('plus'));
    },
    onEvent: event => {
      if (event === 'sent') f.page.url = () => origin + '/c/first';
    },
  }), ProfileNotReadyError);
  assert.equal(f.state.sent, 1);
  assert.equal(f.state.text, '');
});

test('an aborted duplicate waits for the overlapping native check, even during body parsing', async () => {
  for (const abortAt of ['before-response', 'during-body', 'after-body'] as const) {
    const f = fixture(true);
    let aborted = false;
    let parsed = false;
    await runChat(f.page, [prompt], {
      ...options,
      beforeSend: async () => {
        const first = f.start(accountPath);
        const duplicate = f.start(accountPath);
        const abort = () => { aborted = true; f.fail(duplicate); };
        if (abortAt === 'before-response') abort();
        f.respond(first, 200, new Promise(resolve => setTimeout(() => {
          parsed = true;
          resolve(body('free'));
        }, 10)));
        if (abortAt === 'during-body') abort();
        if (abortAt === 'after-body') setTimeout(abort, 20);
      },
      onEvent: event => {
        if (event === 'sending') assert.ok(aborted && parsed, abortAt);
      },
    });
    assert.equal(f.state.sent, 1);
    assert.equal(f.state.planRequests, 4);
  }
});

test('an aborted or failed check cannot revive stale, unrelated, or superseded eligible evidence', async () => {
  for (const mode of ['stale', 'other-url', 'other-workspace', 'identity-refresh', 'network-error', 'business', 'invalid'] as const) {
    const f = fixture();
    await assert.rejects(runChat(f.page, [prompt], {
      ...options,
      beforeSend: async () => {
        const first = f.start(accountPath);
        if (mode === 'stale') f.respond(first, 200, body('free'));
        const latest = f.start(mode === 'other-url' ? accountPath + '?different=1' : accountPath,
          mode === 'other-workspace' ? 'work' : 'personal');
        if (mode !== 'stale') f.respond(first, 200, body(mode === 'business' ? 'business' : 'free'));
        if (mode === 'identity-refresh') f.respond(f.start('/backend-api/me'), 200, { email: 'fixture@example.test' });
        if (mode === 'invalid') f.respond(latest, 200, {});
        f.fail(latest, mode === 'network-error' ? 'net::ERR_FAILED' : 'net::ERR_ABORTED');
      },
    }), mode === 'business' ? BusinessAccountError : ProfileNotReadyError, mode);
    assert.equal(f.state.sent, 0, mode);
  }
});

test('a pending refresh never authorizes business, unauthorized, invalid, or absent plan evidence', async () => {
  for (const value of ['business', 'unauthorized', 'invalid', 'absent'] as const) {
    const f = fixture();
    const events: string[] = [];
    await assert.rejects(runChat(f.page, [prompt], {
      ...options,
      beforeSend: async () => {
        const pending = f.start(accountPath);
        if (value !== 'absent') setTimeout(() => f.respond(pending, value === 'unauthorized' ? 401 : 200,
          value === 'business' ? body('team') : {}), 20);
      },
      onEvent: event => events.push(event),
    }), value === 'business' ? BusinessAccountError : ProfileNotReadyError, value);
    assert.equal(f.state.sent, 0, value);
    assert.deepEqual(events, [], value);
  }
});

test('an older eligible response cannot authorize submission while the latest plan is pending', async () => {
  const f = fixture();
  await assert.rejects(runChat(f.page, [prompt], {
    ...options,
    beforeSend: async () => {
      const older = f.start(accountPath);
      const latest = f.start(accountPath);
      setTimeout(() => f.respond(older, 200, body('plus')), 10);
      setTimeout(() => f.respond(latest, 200, body('business')), 25);
    },
  }), BusinessAccountError);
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

test('a late business, invalid, or absent refresh never authorizes submission', async () => {
  for (const value of ['business', 'invalid', 'absent'] as const) {
    const f = fixture();
    f.state.onComposerRead = () => {
      if (f.state.composerReads !== 2) return;
      const pending = f.start(accountPath);
      if (value !== 'absent') setTimeout(() => f.respond(pending, 200, value === 'business' ? body('team') : {}), 20);
    };
    await assert.rejects(runChat(f.page, [prompt], options),
      value === 'business' ? BusinessAccountError : ProfileNotReadyError, value);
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

test('a late access block prevents submission and preserves the server retry time', async () => {
  const until = new Date(Date.now() + 2 * 60 * 60_000).toUTCString();
  for (const status of [403, 429]) {
    const f = fixture();
    const start = Date.now();
    f.state.onTurnsCount = () => {
      delete f.state.onTurnsCount;
      f.respond(f.start('/backend-api/sentinel/test'), status, {}, status === 403
        ? { 'cf-mitigated': 'challenge', 'retry-after': until } : { 'retry-after': '7200' });
    };
    await assert.rejects(runChat(f.page, [prompt], options), (error: unknown) =>
      error instanceof AccessBlockedError && (status === 403 ? error.retryAt === Date.parse(until)
        : (error.retryAt ?? 0) >= start + 7_200_000));
    assert.equal(f.state.sent, 0, String(status));
  }
});

test('a shared block during editing prevents both the submission event and the click', async () => {
  const f = fixture();
  const events: string[] = [];
  await assert.rejects(runChat(f.page, [prompt], {
    ...options,
    beforeRequest() { if (f.state.text) throw new Error('cooling down'); },
    onEvent: event => { events.push(event); },
  }), /cooling down/);
  assert.equal(f.state.sent, 0);
  assert.deepEqual(events, []);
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
