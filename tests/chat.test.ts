import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { launchProfile } from '../src/browser/edge.ts';
import { createProfile } from '../src/browser/profiles.ts';
import { LoginRequiredError, NonFreeAccountError, ProfileNotReadyError, runChat } from '../src/chat.ts';
import { AccessBlockedError, assertAccess, type ChallengeEvent } from '../src/browser/account.ts';
import { generateBatches, type Prompt } from '../src/prompts/generate.ts';
import { accountCheck, challengeFixture, featurePath, fixture } from './fixtures/chat.ts';

const prompt: Prompt = { id: 'test', text: 'Review this:\n```ts\nconst n = 3;\n```' };

test('access checks ignore conversation text but still detect actual warnings', async () => {
  const temporary = mkdtempSync('C:/dev/tmp/gpt-access-text-test-');
  const edge = await launchProfile(createProfile(temporary));
  try {
    const page = await edge.context.newPage();
    const options = { challengeTimeoutMs: 100, pollMs: 10 };
    await page.setContent(`<!doctype html><title>Notes about Just a moment</title>
      <nav>Too many requests</nav>
      <div role="textbox" contenteditable="true">Verify you are human</div>
      <main><article data-talvt-turn-state="complete">
        <div data-message-author-role="user">You've reached the usage limit</div>
        <div data-message-author-role="assistant">If you have reached your spending limit, stop the trial.
          Verify you are human.</div>
      </article></main>
      <div style="display:none">You've reached the usage limit</div>`);
    await assertAccess(page, {}, options);
    await page.evaluate(() => { document.body.append("You've reached the usage limit"); });
    await assert.rejects(assertAccess(page, {}, options),
      (error: unknown) => error instanceof AccessBlockedError && /Usage limit detected/.test(error.message));
    await page.evaluate(() => { document.body.lastChild?.remove(); });
    await page.evaluate(() => {
      const warning = document.createElement('div');
      warning.setAttribute('role', 'alert');
      warning.textContent = "You've reached the usage limit";
      document.body.append(warning);
    });
    await assert.rejects(assertAccess(page, {}, options),
      (error: unknown) => error instanceof AccessBlockedError && /Usage limit detected/.test(error.message));
    await page.setContent('<!doctype html><title>Just a moment...</title><body>Verify you are human</body>');
    await assert.rejects(assertAccess(page, {}, options),
      (error: unknown) => error instanceof AccessBlockedError && /Cloudflare challenge timed out/.test(error.message));
    await page.setContent('<!doctype html><title>しばらくお待ちください...</title><body>セキュリティ検証を実行しています</body>');
    await assert.rejects(assertAccess(page, {}, options),
      (error: unknown) => error instanceof AccessBlockedError && /Cloudflare challenge timed out/.test(error.message));
    await assert.rejects(assertAccess(page, { block: { status: 429, path: '/backend-api/me' } }, options),
      (error: unknown) => error instanceof AccessBlockedError && /HTTP 429/.test(error.message));
  } finally {
    await edge.close();
    rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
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

test('chat flow uses only a disposable profile and a local HTTP fixture', async t => {
  const sent: string[] = [];
  let mode = 'normal';
  let identityRequests = 0;
  let planRequests = 0;
  let navigations = 0;
  const failures = new Map<string, number>();
  const failedRequests: string[] = [];
  const server = createServer(async (request, response) => {
    const failureStatus = failures.get(request.url ?? '');
    if (mode.startsWith('challenge-') && request.url === '/') {
      response.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' });
      response.end(challengeFixture(mode === 'challenge-stuck' ? undefined : 500));
    } else if (failureStatus !== undefined) {
      failedRequests.push(request.url!);
      response.writeHead(failureStatus, { 'content-type': 'application/json' });
      response.end('{}');
    } else if (request.url === '/backend-api/me') {
      identityRequests++;
      if (mode === 'identity-challenge' && identityRequests === 1) {
        response.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' });
        response.end(challengeFixture());
        return;
      }
      const status = mode === 'identity-unauthorized' || (mode === 'identity-expires' && identityRequests > 1) ? 401 : 200;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ email: 'fixture@example.test' }));
    } else if (request.url?.startsWith(accountCheck)) {
      planRequests++;
      const status = mode === 'plan-unauthorized' ? 401 : 200;
      const planType = mode === 'plan-plus' || (mode === 'plan-expires' && planRequests > 1) ? 'plus' : 'free';
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ accounts: { default: { account: { plan_type: planType } } } }));
    } else if (request.url === '/backend-api/f/conversation') {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      sent.push(body);
      if (mode === 'no-ack') return;
      const status = mode === 'submission-challenge' ? 403 : mode === 'submission-limited' ? 429
        : mode === 'submission-error' ? 500 : 200;
      response.writeHead(status, mode === 'submission-challenge' ? { 'cf-mitigated': 'challenge' } : {});
      response.end('ok');
    } else if (mode === 'auth-login' && request.url === '/') {
      response.writeHead(302, { location: '/auth/login?next=%2F' });
      response.end();
    } else if (request.url?.startsWith('/auth/login')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<h1>ログインまたは新規登録</h1><input type="email" name="username"><button>続ける</button>');
    } else {
      if (request.url === '/') navigations++;
      response.writeHead(mode === 'forbidden' ? 403 : 200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(fixture(mode));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/`;
  const temporary = mkdtempSync('C:/dev/tmp/gpt-message-chat-test-');
  const edge = await launchProfile(createProfile(temporary));
  const { context } = edge;
  const page = await context.newPage();
  page.on('pageerror', error => t.diagnostic(String(error)));
  const options = { url, readyTimeoutMs: 2000, answerTimeoutMs: 2000, pollMs: 20 };
  try {
    await t.test('completes five rallies in one conversation with one native identity and plan check', async () => {
      sent.length = 0; mode = 'normal'; navigations = 0; identityRequests = 0; planRequests = 0;
      const prompts = generateBatches(['a'], 'default-batch')[0]!;
      assert.equal(prompts.length, 5);
      const events: string[] = [];
      await runChat(page, prompts, {
        ...options, onEvent: (event, item) => events.push(`${event}:${item.id}`),
      });
      assert.deepEqual(sent.map(text => text.replace(/\s+/g, ' ')),
        prompts.map(item => item.text.replace(/\s+/g, ' ')));
      assert.deepEqual(events, prompts.flatMap(item => [`sending:${item.id}`, `sent:${item.id}`, `completed:${item.id}`]));
      assert.equal(navigations, 1);
      assert.equal(identityRequests, 1);
      assert.equal(planRequests, 1);
      assert.equal(await page.locator('[data-talvt-turn-state="complete"]').count(), 5);
      assert.equal(await page.locator('[data-conversation-role="assistant"]').count(), 5);
      assert.equal(page.url(), new URL('/c/fixture-conversation', url).href);
    });
    await t.test('rich-text composer normalization works across multiple rounds', async () => {
      sent.length = 0; mode = 'modern';
      await runChat(page, [prompt, { ...prompt, text: 'Next modern question' }], options);
      assert.equal(sent.length, 2);
      assert.equal(sent[0]!.replace(/\s+/g, ' '), prompt.text.replace(/\s+/g, ' '));
      assert.equal(sent[1], 'Next modern question');
    });
    await t.test('waits for Send to become enabled and never submits through a disabled Send control', async () => {
      mode = 'delayed-send'; sent.length = 0;
      await runChat(page, [prompt], options);
      assert.deepEqual(sent, [prompt.text]);
      mode = 'send-disabled'; sent.length = 0;
      await assert.rejects(runChat(page, [prompt], { ...options, readyTimeoutMs: 350 }), /Send control timed out/);
      assert.equal(sent.length, 0);
    });
    await t.test('paid and unconfirmed plans stop without filling, sending, or consuming the send delay', async () => {
      for (const value of ['plan-plus', 'plan-missing', 'plan-unauthorized']) {
        mode = value; sent.length = 0;
        const events: string[] = [];
        let beforeSend = false;
        await assert.rejects(runChat(page, [prompt, prompt], {
          ...options, readyTimeoutMs: 350, beforeSend: async () => { beforeSend = true; },
          onEvent: event => events.push(event),
        }), value === 'plan-plus' ? NonFreeAccountError : ProfileNotReadyError);
        assert.equal(sent.length, 0, value);
        assert.equal(await page.getByRole('textbox').innerText(), '', value);
        assert.equal(beforeSend, false, value);
        assert.deepEqual(events, [], value);
      }
    });
    await t.test('a native plan change or login loss during the same conversation prevents another submission', async () => {
      mode = 'plan-expires'; sent.length = 0; planRequests = 0;
      await assert.rejects(runChat(page, [prompt, prompt], options), NonFreeAccountError);
      assert.deepEqual(sent, [prompt.text]);
      assert.equal(planRequests, 2);
      mode = 'identity-expires'; sent.length = 0; identityRequests = 0;
      await assert.rejects(runChat(page, [prompt, prompt], options), ProfileNotReadyError);
      assert.equal(sent.length, 1);
      assert.equal(identityRequests, 2);
    });
    await t.test('missing or unauthorized native identity never permits submission', async () => {
      for (const value of ['identity-missing', 'identity-unauthorized']) {
        mode = value; sent.length = 0;
        await assert.rejects(runChat(page, [prompt], { ...options, readyTimeoutMs: 350 }), ProfileNotReadyError);
        assert.equal(sent.length, 0, value);
      }
    });
    await t.test('replaces existing drafts without resetting the conversation', async () => {
      mode = 'draft'; sent.length = 0;
      const next = { ...prompt, id: 'next', text: 'Replacement prompt' };
      await runChat(page, [prompt, next], options);
      assert.deepEqual(sent, [prompt.text, next.text]);
    });
    await t.test('logged-out pages are not submitted', async () => {
      for (const value of ['login', 'auth-login']) {
        mode = value; sent.length = 0;
        await assert.rejects(runChat(page, [prompt], options), LoginRequiredError);
        assert.equal(sent.length, 0, value);
      }
    });
    await t.test('feature-specific 403/429 responses do not block chat while chat API blocks do', async () => {
      try {
        mode = 'feature-failure'; sent.length = 0; failedRequests.length = 0;
        failures.set(featurePath, 429);
        failures.set('/backend-api/optional-feature', 403);
        await runChat(page, [prompt], {
          ...options, beforeSend: async () => {
            await page.evaluate(async () => { await fetch('/backend-api/optional-feature'); });
          },
        });
        assert.deepEqual(sent, [prompt.text]);
        assert.equal(failedRequests.filter(path => path === featurePath).length, 2);
        assert.equal(failedRequests.filter(path => path === '/backend-api/optional-feature').length, 1);
        for (const [path, status] of [
          ['/backend-api/f/conversation/prepare', 403],
          ['/backend-api/sentinel/chat-requirements', 429],
        ] as const) {
          mode = 'normal'; sent.length = 0;
          failures.clear(); failures.set(path, status);
          await assert.rejects(runChat(page, [prompt], {
            ...options, beforeSend: async () => {
              await page.evaluate(async path => { await fetch(path); }, path);
            },
          }), (error: unknown) => error instanceof AccessBlockedError && error.message === `HTTP ${status} ${path}`);
          assert.equal(sent.length, 0);
        }
      } finally {
        failures.clear();
      }
    });
    await t.test('Cloudflare interstitials clear automatically without using the composer timeout', async () => {
      for (const value of ['challenge-clears', 'identity-challenge']) {
        mode = value; sent.length = 0; identityRequests = 0; planRequests = 0;
        const challenges: ChallengeEvent[] = [];
        await runChat(page, [prompt], {
          ...options, readyTimeoutMs: 350, onChallenge: event => challenges.push(event),
        });
        assert.deepEqual(sent, [prompt.text], value);
        assert.ok(challenges.some(event => event.phase === 'cleared' && event.elapsedMs > 0), value);
        assert.doesNotMatch(JSON.stringify(challenges), /fixture@example|timezone_offset|Verify you are human/);
      }
    });
    await t.test('unresolved and submission-time Cloudflare challenges never resend', async () => {
      mode = 'challenge-stuck'; sent.length = 0;
      await assert.rejects(runChat(page, [prompt, prompt], {
        ...options, challengeTimeoutMs: 150,
      }), (error: unknown) => error instanceof AccessBlockedError && /Cloudflare challenge timed out/.test(error.message));
      assert.deepEqual(sent, []);
      mode = 'submission-challenge'; sent.length = 0;
      const events: string[] = [];
      await assert.rejects(runChat(page, [prompt, prompt], {
        ...options, challengeTimeoutMs: 150, onEvent: event => events.push(event),
      }), AccessBlockedError);
      assert.deepEqual(sent, [prompt.text]);
      assert.deepEqual(events, ['sending']);
    });
    await t.test('403 documents and visible usage limits stop rather than trying another question', async () => {
      mode = 'forbidden'; sent.length = 0;
      await assert.rejects(runChat(page, [prompt], options), AccessBlockedError);
      assert.equal(sent.length, 0);
      mode = 'limit';
      await assert.rejects(runChat(page, [prompt, prompt], options), AccessBlockedError);
      assert.equal(sent.length, 1);
    });
    await t.test('waits for delayed text and image-only answers, including the last answer', async () => {
      for (const value of ['delayed-answer', 'image-only']) {
        mode = value; sent.length = 0;
        const events: string[] = [];
        await runChat(page, [prompt, { ...prompt, id: 'next', text: 'Next question' }], {
          ...options, onEvent: (event, item) => events.push(`${event}:${item.id}`),
        });
        assert.deepEqual(sent, [prompt.text, 'Next question'], value);
        assert.deepEqual(events, ['sending:test', 'sent:test', 'completed:test', 'sending:next', 'sent:next', 'completed:next'], value);
        assert.equal(await page.locator('[data-talvt-turn-state="complete"]').count(), 2);
        assert.equal(await page.getByTestId('stop-button').count(), 0);
        if (value === 'image-only') {
          assert.equal(await page.locator('[data-conversation-role="assistant"]').count(), 0);
          assert.deepEqual(await page.getByTestId('generated-image-preview').locator('img')
            .evaluateAll(images => images.map(image => (image as HTMLImageElement).naturalWidth)), [1, 1]);
        }
      }
    });
    await t.test('missing or unfinished answers never trigger another prompt even when Stop is absent', async () => {
      for (const value of ['no-answer', 'partial-answer', 'complete-while-stopping', 'image-pending', 'image-broken']) {
        mode = value; sent.length = 0;
        const events: string[] = [];
        await assert.rejects(runChat(page, [prompt, prompt], {
          ...options, answerTimeoutMs: 300, onEvent: event => events.push(event),
        }), /Assistant answer timed out/);
        assert.deepEqual(sent, [prompt.text], value);
        assert.deepEqual(events, ['sending', 'sent'], value);
      }
    });
    await t.test('completes all five rounds when older turns are virtualized out of the DOM', async () => {
      sent.length = 0; mode = 'virtualized';
      const prompts = [
        { id: 'r1', text: 'Round 1' },
        { id: 'r2', text: 'Round 2' },
        { id: 'r3', text: 'Round 2' }, // Identical text to previous turn still requires a newly mounted turn.
        { id: 'r4', text: 'Round 4' },
        { id: 'r5', text: 'Round 5' },
      ];
      const events: string[] = [];
      await runChat(page, prompts, {
        ...options, onEvent: (event, item) => events.push(`${event}:${item.id}`),
      });
      assert.deepEqual(sent, prompts.map(item => item.text));
      assert.deepEqual(events, prompts.flatMap(item => [`sending:${item.id}`, `sent:${item.id}`, `completed:${item.id}`]));
      assert.equal(await page.locator('[data-talvt-turn-state="complete"]').count(), 2);
    });
    await t.test('an old completed turn cannot satisfy the new answer wait', async () => {
      mode = 'no-answer'; sent.length = 0;
      await assert.rejects(runChat(page, [prompt, prompt], {
        ...options, answerTimeoutMs: 250, beforeSend: async () => {
          await page.locator('main').evaluate(element => {
            element.insertAdjacentHTML('afterbegin', '<div data-talvt-turn-state="complete"><h4 data-conversation-role="assistant">Old answer</h4></div>');
          });
        },
      }), /Assistant answer timed out/);
      assert.deepEqual(sent, [prompt.text]);
    });
    await t.test('batch cancellation interrupts answer waiting without another submission', async () => {
      mode = 'generating'; sent.length = 0;
      const controller = new AbortController();
      await assert.rejects(runChat(page, [prompt, prompt], {
        ...options, signal: controller.signal, onEvent: event => {
          if (event === 'sent') controller.abort(new Error('Test batch stopped'));
        },
      }), /Test batch stopped/);
      assert.deepEqual(sent, [prompt.text]);
      const cancelled = new AbortController();
      cancelled.abort();
      sent.length = 0;
      await assert.rejects(runChat(page, [prompt], { ...options, signal: cancelled.signal }), /aborted/i);
      assert.deepEqual(sent, []);
    });
    await t.test('rejected and uncertain submissions stop without resending or trying another prompt', async () => {
      for (const value of ['submission-limited', 'submission-error', 'no-ack']) {
        mode = value; sent.length = 0;
        const events: string[] = [];
        await assert.rejects(runChat(page, [prompt, prompt], {
          ...options, readyTimeoutMs: 350, onEvent: event => events.push(event),
        }), value === 'submission-error' ? /Submission rejected: HTTP 500/
          : value === 'no-ack' ? /Submission acknowledgement failed.*No automatic resend/ : AccessBlockedError);
        assert.equal(sent.length, 1, value);
        assert.deepEqual(events, ['sending'], value);
      }
    });
  } finally {
    await edge.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
