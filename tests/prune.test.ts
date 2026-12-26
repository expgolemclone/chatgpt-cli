import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Inspection } from '../src/browser/inspect.ts';
import { createProfile } from '../src/browser/profiles.ts';
import { pruneProfiles } from '../src/browser/prune.ts';
import { acquirePathLock, isLockedError } from '../src/storage/lock.ts';

test('prune fails closed for linked directories, archive roots, and changed profile identities', async () => {
  const temporary = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-prune-safety-`);
  try {
    const root = join(temporary, 'profiles');
    const profile = createProfile(root);
    const archive = createProfile(join(root, 'archive'));
    const linked = join(temporary, 'linked');
    symlinkSync(root, linked, 'junction');
    const neverInspect = async (): Promise<Inspection> => { throw new Error('Unexpected inspection'); };
    const confirm = async () => true;
    await assert.rejects(pruneProfiles(linked, confirm, neverInspect).next(), /unlinked/);
    await assert.rejects(pruneProfiles(join(root, 'archive'), confirm, neverInspect).next(), /Archived profiles/);
    await assert.rejects(pruneProfiles(root, async () => {
      writeFileSync(join(profile.path, '.chatgpt-cli-id'), '0'.repeat(32));
      return true;
    }, async () => ({ status: 'logged_out', email_address: null, state: '不明', reason: 'fixture' })).next(), /identity changed/);
    assert.equal(existsSync(profile.path), true);
    assert.equal(existsSync(archive.path), true);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('prune requires confirmation for each signed-out profile, never for signed-in or uncertain profiles', async () => {
  const temporary = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-prune-decisions-`);
  try {
    for (const [name, status, confirmed] of [
      ['signed-in', 'logged_in', true], ['uncertain', 'unknown', true],
      ['declined', 'logged_out', false], ['confirmed', 'logged_out', true],
    ] as const) {
      const root = join(temporary, name);
      const profile = createProfile(root);
      const emailPath = join(root, `${name}@example.test`);
      renameSync(profile.path, emailPath);
      let confirmations = 0;
      let inspections = 0;
      const inspection: Inspection = { status, email_address: status === 'logged_in' ? 'user@example.test' : null,
        state: '不明', reason: 'fixture' };
      const results = [];
      for await (const result of pruneProfiles(root, async candidate => {
        confirmations++;
        assert.equal(inspections, 1);
        assert.equal(candidate.path, emailPath);
        await assert.rejects(acquirePathLock(candidate.path), isLockedError);
        return confirmed;
      }, async () => {
        inspections++;
        return inspection;
      })) results.push(result);
      const deleted = status === 'logged_out' && confirmed;
      assert.equal(results.length, 1);
      assert.equal(results[0]!.action, deleted ? 'deleted' : 'keep');
      assert.equal(results[0]!.reason, status === 'logged_out' && !confirmed ? 'not_confirmed' : 'fixture');
      assert.equal(inspections, 1);
      assert.equal(confirmations, status === 'logged_out' ? 1 : 0);
      assert.equal(existsSync(emailPath), !deleted);
      const release = await acquirePathLock(emailPath);
      await release();
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('CLI inspects once and applies the current confirmation without opening a browser', () => {
  const temporary = mkdtempSync(`${process.env.DEV_ROOT}/tmp/chatgpt-prune-cli-`);
  try {
    const preload = join(temporary, 'preload.mjs');
    const inspection = `
      import { appendFileSync } from 'node:fs';
      export { inspectProfiles, profileInUse } from ${JSON.stringify(new URL('../src/browser/inspect.ts', import.meta.url).href)};
      export async function inspectProfile(profile) {
        appendFileSync(process.env.FIXTURE_INSPECTIONS, profile.name + '\\n');
        return { status: 'logged_out', email_address: null, state: '不明', reason: 'fixture' };
      }
    `;
    writeFileSync(preload, `
      import { registerHooks } from 'node:module';
      Object.defineProperty(process.stdin, 'isTTY', { value: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true });
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === './inspect.ts' && context.parentURL === ${JSON.stringify(new URL('../src/browser/prune.ts', import.meta.url).href)}) {
            return { url: 'fixture:inspect', shortCircuit: true };
          }
          return next(specifier, context);
        },
        load(url, context, next) {
          return url === 'fixture:inspect' ? { format: 'module', shortCircuit: true, source: ${JSON.stringify(inspection)} }
            : next(url, context);
        },
      });
    `);
    const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    for (const [name, answer, expected] of [
      ['confirmed', 'delete\n', 'deleted'], ['declined', 'no\n', 'kept'], ['closed', '', 'closed'],
    ] as const) {
      const localAppData = join(temporary, name, 'localappdata');
      const root = join(localAppData, 'chatgpt-cli', 'edge-profiles');
      const profile = createProfile(root);
      const target = join(root, 'user@example.test');
      renameSync(profile.path, target);
      const calls = join(temporary, name, 'inspections.txt');
      const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, cli, 'profiles', 'prune'], {
        encoding: 'utf8', input: answer, timeout: 15_000,
        env: { ...process.env, LOCALAPPDATA: localAppData, FIXTURE_INSPECTIONS: calls },
      });
      assert.equal(child.error, undefined, child.stdout + child.stderr);
      assert.equal(child.status, expected === 'closed' ? 1 : 0, child.stdout + child.stderr);
      assert.equal(readFileSync(calls, 'utf8'), 'user@example.test\n');
      assert.match(child.stdout, /Signed out user@example\.test\..*Type delete/);
      if (expected === 'closed') assert.match(child.stderr, /Confirmation timed out or input closed/);
      else assert.match(child.stdout, expected === 'deleted' ? /Deleted user@example\.test/ : /not_confirmed/);
      assert.equal(existsSync(target), expected !== 'deleted');
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
