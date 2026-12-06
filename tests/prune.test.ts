import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Inspection } from '../src/browser/inspect.ts';
import { createProfile } from '../src/browser/profiles.ts';
import { pruneProfiles } from '../src/browser/prune.ts';

test('prune fails closed for linked directories, archive roots, and changed profile identities', async () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-prune-safety-');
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
      writeFileSync(join(profile.path, '.gpt-usage-id'), '0'.repeat(32));
      return true;
    }, async () => ({ status: 'logged_out', email_address: null, state: '不明', reason: 'fixture' })).next(), /identity changed/);
    assert.equal(existsSync(profile.path), true);
    assert.equal(existsSync(archive.path), true);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('prune requires confirmation for each signed-out profile, never for signed-in or uncertain profiles', async () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-prune-decisions-');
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
      const inspection: Inspection = { status, email_address: status === 'logged_in' ? 'user@example.test' : null,
        state: '不明', reason: 'fixture' };
      const preview = [];
      for await (const result of pruneProfiles(root, undefined, async () => inspection)) preview.push(result);
      assert.equal(preview[0]!.action, status === 'logged_out' ? 'would-delete' : 'keep');
      assert.equal(existsSync(emailPath), true);
      const results = [];
      for await (const result of pruneProfiles(root, async candidate => {
        confirmations++;
        assert.equal(candidate.path, emailPath);
        return confirmed;
      }, async () => inspection)) results.push(result);
      const deleted = status === 'logged_out' && confirmed;
      assert.equal(results.length, 1);
      assert.equal(results[0]!.action, deleted ? 'deleted' : 'keep');
      assert.equal(results[0]!.reason, status === 'logged_out' && !confirmed ? 'not_confirmed' : 'fixture');
      assert.equal(confirmations, status === 'logged_out' ? 1 : 0);
      assert.equal(existsSync(emailPath), !deleted);
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
