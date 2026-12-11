import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateBatches } from '../src/prompts/generate.ts';
import { fixture } from './fixtures/chat.ts';
import { createNamedProfile } from './fixtures/profiles.ts';
import { sendPacingFixture } from './fixtures/send-pacing.ts';

interface Scenario {
  names: string[];
  visits: string[];
  status: number;
  skipped?: string[];
  failed?: string[];
  stopped?: boolean;
}

const allVisits = (...names: string[]) => Array.from({ length: 5 }, (_, session) =>
  names.map(name => `${name}:${session + 1}`)).flat();

test('five round-robin loops finish five rounds per session, skip non-free and initial signed-out accounts, and stop on failures', async t => {
  const temporary = mkdtempSync('C:/dev/tmp/gpt-message-profiles-test-');
  try {
    const preload = join(temporary, 'fixture.mjs');
    writeFileSync(preload, `
      import ${JSON.stringify(new URL('./fixtures/send-lock.mjs', import.meta.url).href)};
      import assert from 'node:assert/strict';
      import { basename, join } from 'node:path';
      import { existsSync, readFileSync } from 'node:fs';
      import { chromium } from ${JSON.stringify(import.meta.resolve('playwright'))};
      import { listProfiles, profileRoot } from ${JSON.stringify(new URL('../src/browser/profiles.ts', import.meta.url).href)};
      const visits = new Map();
      const connect = chromium.connectOverCDP.bind(chromium);
      chromium.connectOverCDP = async (endpoint, options) => {
        const port = new URL(endpoint).port;
        const directory = listProfiles(profileRoot()).map(profile => profile.path)
          .find(path => existsSync(join(path, 'DevToolsActivePort')) &&
            readFileSync(join(path, 'DevToolsActivePort'), 'utf8').split(/\\r?\\n/)[0] === port);
        assert.ok(directory, 'CDP must attach only to a marked profile.');
        const name = basename(directory).replace(/^\\d+-/, '');
        const visit = (visits.get(name) ?? 0) + 1;
        visits.set(name, visit);
        const details = { profile: name, session: visit };
        let round = 0;
        const browser = await connect(endpoint, options);
        const context = browser.contexts()[0];
        const startupPage = context.pages()[0];
        const newPageSession = context.newCDPSession.bind(context);
        context.newCDPSession = async (...args) => {
          const stage = args[0] === startupPage ? 'startup' : 'chat';
          const pageSession = await newPageSession(...args);
          const send = pageSession.send.bind(pageSession);
          pageSession.send = async (...command) => {
            const result = await send(...command);
            if (command[0] === 'Browser.setWindowBounds') {
              assert.equal(command[1].bounds.windowState, 'minimized');
              console.log(JSON.stringify({ event: 'fixture-window-minimized', ...details, stage }));
            }
            return result;
          };
          return pageSession;
        };
        await context.route('**/*', async route => {
          try {
            const target = new URL(route.request().url());
            if (target.origin !== 'https://chatgpt.com') return await route.abort();
            if (target.pathname === '/backend-api/me') {
              if (name === 'waiting') {
                await new Promise(resolve => context.once('close', resolve));
                return;
              }
              return await route.fulfill({ json: { email: 'fixture@example.test' } });
            }
            if (target.pathname.startsWith('/backend-api/accounts/check/')) {
              return await route.fulfill({ json: { accounts: { default: { account: { plan_type: name === 'paid' ? 'plus' : 'free' } } } } });
            }
            if (target.pathname === '/backend-api/f/conversation') {
              console.log(JSON.stringify({ event: 'fixture-submitted', ...details, round: ++round }));
              return await route.fulfill({ status: 200, body: 'ok' });
            }
            if (route.request().isNavigationRequest()) {
              if (!target.search) console.log(JSON.stringify({ event: 'fixture-navigated', ...details }));
              const login = name === 'login' || (name === 'late-login' && visit === 2);
              return await route.fulfill({ status: name === 'blocked' ? 403 : 200,
                contentType: 'text/html; charset=utf-8', body: (login
                  ? ${JSON.stringify(fixture('login'))} : ${JSON.stringify(fixture('normal'))})
                  .replaceAll('fixture-conversation', name + '-' + visit) });
            }
            return await route.abort();
          } catch (error) {
            if (!String(error).includes('Target page, context or browser has been closed')) throw error;
          }
        });
        context.on('close', () => console.log(JSON.stringify({ event: 'fixture-profile-closed', ...details })));
        console.log(JSON.stringify({ event: 'fixture-profile-opened', ...details }));
        return browser;
      };
    `);
    const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    const scenarios: Scenario[] = [
      { names: ['free-a', 'free-b', 'paid', 'login'],
        visits: ['free-a:1', 'free-b:1', 'paid:1', 'login:1', ...allVisits('free-a', 'free-b').slice(2)],
        status: 0, skipped: ['paid:1', 'login:1'] },
      { names: ['late-login', 'free'], visits: ['late-login:1', 'free:1', 'late-login:2'],
        status: 1, failed: ['late-login:2'], stopped: true },
      { names: ['blocked', 'waiting'], visits: ['blocked:1'], status: 1, failed: ['blocked:1'], stopped: true },
    ];
    for (const [index, scenario] of scenarios.entries()) {
      await t.test(scenario.names.join(', '), () => {
        const localAppData = join(temporary, String(index), 'localappdata');
        const root = join(localAppData, 'chatgpt-cli', 'profiles');
        const profiles = scenario.names.map((name, order) => createNamedProfile(root, `${order + 1}-${name}`));
        const planned = generateBatches(profiles.map(profile => profile.id), 'fixture', 25);
        const pacing = join(temporary, String(index), 'pacing.mjs');
        writeFileSync(pacing, sendPacingFixture());
        const result = spawnSync(process.execPath, ['--import', pathToFileURL(pacing).href,
          '--import', pathToFileURL(preload).href, cli, 'send', '--seed', 'fixture'], {
          encoding: 'utf8', timeout: 180_000,
          env: { ...process.env, LOCALAPPDATA: localAppData },
        });
        assert.equal(result.error, undefined, result.stdout + result.stderr);
        assert.equal(result.status, scenario.status, result.stdout + result.stderr);
        assert.match(result.stderr, /Warning: send closes open Edge windows/);
        const records = result.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
        const nameOf = (record: { profile: string }) => record.profile.replace(/^\d+-/, '');
        const visitOf = (record: { profile: string; session: number }) => `${nameOf(record)}:${record.session}`;
        const visitsFor = (event: string) => records.filter(record => record.event === event).map(visitOf);
        const skipped = scenario.skipped ?? [];
        const failed = scenario.failed ?? [];
        const completedVisits = scenario.visits.filter(visit => !skipped.includes(visit) && !failed.includes(visit));
        assert.deepEqual(visitsFor('session-started'), scenario.visits);
        assert.deepEqual(visitsFor('fixture-profile-opened'), scenario.visits);
        assert.deepEqual(visitsFor('fixture-profile-closed'), scenario.visits);
        assert.deepEqual(records.filter(record => record.event === 'fixture-window-minimized')
          .map(record => `${visitOf(record)}:${record.stage}`),
        scenario.visits.flatMap(visit => [`${visit}:startup`, `${visit}:chat`]));
        assert.deepEqual(visitsFor('fixture-navigated'), scenario.visits);
        for (const visit of scenario.visits) {
          const minimized = records.findIndex(record => record.event === 'fixture-window-minimized' &&
            visitOf(record) === visit && record.stage === 'chat');
          const navigated = records.findIndex(record => record.event === 'fixture-navigated' && visitOf(record) === visit);
          assert.ok(minimized >= 0 && minimized < navigated);
        }
        assert.deepEqual(visitsFor('profile-skipped'), skipped);
        assert.deepEqual(visitsFor('profile-failed'), failed);
        assert.deepEqual(visitsFor('session-completed'), completedVisits);
        assert.deepEqual(visitsFor('profile-completed'), completedVisits.filter(visit => visit.endsWith(':5')));
        const attempts = scenario.visits.flatMap(visit => Array.from({ length: completedVisits.includes(visit) ? 5 : 0 },
          (_, round) => `${visit}:${round + 1}`));
        for (const event of ['sending', 'fixture-submitted', 'sent', 'completed']) {
          assert.deepEqual(records.filter(record => record.event === event).map(record => `${visitOf(record)}:${record.round}`),
            attempts, result.stdout + result.stderr);
        }
        for (const record of records.filter(record => record.event === 'sending')) {
          const profile = scenario.names.indexOf(nameOf(record));
          assert.equal(record.promptId, planned[profile]![(record.session - 1) * 5 + record.round - 1]!.id);
        }
        for (const record of records.filter(record => record.event === 'completed')) {
          assert.equal(new URL(record.url).pathname, `/c/${nameOf(record)}-${record.session}`);
        }
        // Every subsequent profile visit waits 30-45s after the previous Edge browser closed.
        const starts = records.map((record, position) => ({ record, position }))
          .filter(({ record }) => record.event === 'session-started');
        for (let visitIndex = 1; visitIndex < starts.length; visitIndex++) {
          const previousStart = starts[visitIndex - 1]!.position;
          const currentStart = starts[visitIndex]!.position;
          const closed = records.slice(previousStart, currentStart).findLastIndex(record => record.event === 'fixture-profile-closed');
          assert.ok(closed >= 0);
          const closedPosition = previousStart + closed;
          const visitDelays = records.slice(closedPosition + 1, currentStart).filter(record => record.event === 'fixture-send-delay');
          assert.equal(visitDelays.length, 1, `Expected one inter-visit delay before ${visitOf(starts[visitIndex]!.record)}`);
          const delay = visitDelays[0]!;
          assert.ok(delay.delay >= 29_500 && delay.delay <= 45_000, `Unexpected inter-visit delay: ${delay.delay}`);
        }
        let previous = -1;
        for (const [position, record] of records.entries()) {
          if (record.event !== 'sending') continue;
          if (previous >= 0) {
            const delays = records.slice(previous + 1, position).filter(record => record.event === 'fixture-send-delay');
            assert.ok(delays.length >= 1);
            for (const delay of delays) assert.ok(delay.delay > 0 && delay.delay <= 45_000);
          }
          previous = position;
        }
        assert.equal(records.filter(record => record.event === 'batch-stopped').length, scenario.stopped ? 1 : 0);
        const stopped = records.findIndex(record => record.event === 'batch-stopped');
        if (stopped >= 0) {
          assert.equal(visitOf(records[stopped]), failed.at(-1));
          assert.equal(records.slice(stopped).some(record => ['sending', 'fixture-submitted', 'session-started'].includes(record.event)), false);
        }
        assert.equal(records.at(-1).event, 'finished');
        assert.equal(records.at(-1).success, scenario.status === 0);
        const persisted = readFileSync(records.find(record => record.event === 'started').logFile, 'utf8')
          .trim().split('\n').map(line => JSON.parse(line));
        assert.deepEqual(persisted, records.filter(record => !record.event.startsWith('fixture-')));
        assert.deepEqual(readdirSync(join(localAppData, 'chatgpt-cli')).sort(), ['logs', 'profiles']);
      });
    }
    await t.test('explicit --profile still fails when the selected profile requires login', () => {
      const localAppData = join(temporary, 'explicit-login', 'localappdata');
      const root = join(localAppData, 'chatgpt-cli', 'profiles');
      const profile = createNamedProfile(root, '1-login');
      const pacing = join(temporary, 'explicit-login', 'pacing.mjs');
      writeFileSync(pacing, sendPacingFixture());
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(pacing).href,
        '--import', pathToFileURL(preload).href, cli, 'send', '--profile', profile.name, '--seed', 'fixture'], {
        encoding: 'utf8', timeout: 60_000, env: { ...process.env, LOCALAPPDATA: localAppData },
      });
      assert.equal(result.error, undefined, result.stdout + result.stderr);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /Sign in with chatgpt-cli login --profile "1-login"/);
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
