import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { profileDirectory, terminateProfiles } from '../src/browser/processes.ts';
import { browserExecutable } from '../src/browser/browsers.ts';
import { createProfile } from '../src/browser/profiles.ts';

const executable = browserExecutable('brave');
const profilePath = "C:\\dedicated profiles\\日本語's account@example.test";
const command = (arguments_: string) => '"' + executable + '" ' + arguments_;
const matches = (commandLine: string) => profileDirectory(commandLine) === resolve(profilePath).toLowerCase();

test('Windows parsing identifies complete directories with spaces, Unicode, escaped quotes, and long arguments', () => {
  for (const arguments_ of [
    '"--user-data-dir=' + profilePath + '" --new-window https://chatgpt.com/',
    '--user-data-dir="' + profilePath + '" --new-window',
    '"--user-data-dir=' + profilePath.toUpperCase().replaceAll('\\', '/') + '"',
    '--features=' + 'x'.repeat(900) + ' "--user-data-dir=' + profilePath + '"',
    '"--user-data-dir=' + profilePath + '" --type=renderer',
    '"--user-data-dir=' + profilePath + '" --title="escaped \\"quote\\""',
    '-USER-DATA-DIR="' + profilePath + '"',
    '/user-data-dir="' + profilePath + '"',
    '"--user-data-dir=' + profilePath + '" -- --user-data-dir=C:\\different',
  ]) assert.equal(matches(command(arguments_)), true, arguments_);
  assert.equal(profileDirectory(command('--user-data-dir=C:\\dedicated\\account@example.test')),
    'c:\\dedicated\\account@example.test');
});

test('Windows parsing rejects ordinary profiles, ambiguous switches, URL lookalikes, and positional arguments', () => {
  for (const arguments_ of [
    '', '--new-window https://chatgpt.com/',
    '"--user-data-dir=' + profilePath + '-other"',
    '"--user-data-dir=' + profilePath + '\\nested"',
    '"--user-data-dir=C:\\dedicated profiles"',
    '"--user-data-dir=relative"',
    '"--user-data-dir=' + profilePath + '" "--user-data-dir=' + profilePath + '"',
    '"--user-data-dir=' + profilePath + '" --user-data-dir=C:\\different',
    '"--user-data-dir=' + profilePath + '" -USER-DATA-DIR=C:\\different',
    '"--user-data-dir=' + profilePath + '" /user-data-dir=C:\\different',
    '"--user-data-dir=' + profilePath + '" --user-data-dir=',
    '"--user-data-dir=' + profilePath + '" --user-data-dir',
    '--user-data-dir "' + profilePath + '"',
    '-- "--user-data-dir=' + profilePath + '"',
    '--single-argument "--user-data-dir=' + profilePath + '"',
    '"--user-data-dir=' + profilePath + '" " --user-data-dir= "',
    '"--user-data-dir=' + profilePath + '" "\u0085--user-data-dir=\u0085"',
    '" --user-data-dir=' + profilePath + '"',
    '"https://example.test/ --user-data-dir=' + profilePath + ' other"',
    '"https://example.test/ --user-data-dir=C:\\dedicated other"',
    '"--user-data-dir=\\"' + profilePath + '\\""',
  ]) assert.equal(matches(command(arguments_)), false, arguments_);
  assert.equal(profileDirectory(command('"https://example.test/ --user-data-dir=C:\\dedicated other"')), undefined);
  assert.equal(profileDirectory(command('--user-data-dir=\\dedicated')), undefined,
    'Drive-relative roots cannot be resolved using a different process working directory.');
});

test('termination validates identities and excludes normal browser data before touching browsers', async () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-termination-boundary-');
  try {
    const profile = createProfile(join(temporary, 'profiles'));
    writeFileSync(join(profile.path, '.gpt-usage-id'), '0'.repeat(32));
    await assert.rejects(terminateProfiles([profile]), /identity changed/);
    await assert.rejects(terminateProfiles([{ ...profile, name: 'normal',
      path: join(process.env.LOCALAPPDATA!, 'Microsoft', 'Edge', 'User Data') }]), /Normal Edge/);
    await assert.rejects(terminateProfiles([{ ...profile, name: 'normal',
      path: join(process.env.LOCALAPPDATA!, 'BraveSoftware', 'Brave-Browser', 'User Data') }]), /Normal Brave/);
    assert.deepEqual(await terminateProfiles([]), []);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('a non-Brave executable with the selected directory in its command line is never terminated', async () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-termination-executable-');
  const profile = createProfile(join(temporary, 'profiles'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)',
    '--', '--user-data-dir=' + profile.path], { stdio: 'ignore' });
  await once(child, 'spawn');
  try {
    assert.deepEqual(await terminateProfiles([profile]), []);
    assert.doesNotThrow(() => process.kill(child.pid!, 0));
  } finally {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('a growing or failed native inventory cannot cause partial discovery or termination', () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-termination-inventory-');
  try {
    const profile = createProfile(join(temporary, 'profiles'));
    const script = [
      'import assert from "node:assert/strict";',
      'import koffi from ' + JSON.stringify(import.meta.resolve('koffi')) + ';',
      'const sizes = [];',
      'const load = koffi.load;',
      'koffi.load = name => {',
      '  const library = load(name);',
      '  if (name !== "kernel32.dll") return library;',
      '  const func = library.func.bind(library);',
      '  return { ...library, func(definition) {',
      '    if (definition.includes("K32EnumProcesses")) return (pids, bytes, used) => {',
      '      sizes.push(bytes); used[0] = bytes; return sizes.length === 1 ? 1 : 0;',
      '    };',
      '    if (definition.includes("OpenProcess") || definition.includes("TerminateProcess")) {',
      '      return () => { throw new Error("Discovery or termination must not run."); };',
      '    }',
      '    return func(definition);',
      '  } };',
      '};',
      'const { terminateProfiles } = await import(' + JSON.stringify(new URL('../src/browser/processes.ts', import.meta.url).href) + ');',
      'await assert.rejects(terminateProfiles(' + JSON.stringify([profile]) + '), /Process inventory failed/);',
      'assert.deepEqual(sizes, [1024, 2048]);',
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('termination waits for a child already tearing down when TerminateProcess fails before exit', () => {
  const temporary = mkdtempSync('C:/dev/tmp/chatgpt-termination-rundown-');
  try {
    const profile = createProfile(join(temporary, 'profiles'));
    const script = [
      'import assert from "node:assert/strict";',
      'import koffi from ' + JSON.stringify(import.meta.resolve('koffi')) + ';',
      'const executable = ' + JSON.stringify(executable) + ';',
      'const command = `"${executable}" "--user-data-dir=' + profile.path.replaceAll('\\', '\\\\') + '" --type=renderer`;',
      'let enumerated = 0, waitCalls = 0;',
      'const load = koffi.load;',
      'koffi.load = name => {',
      '  const library = load(name);',
      '  const func = library.func.bind(library);',
      '  if (name === "kernel32.dll") return { ...library, func(definition) {',
      '    if (definition.includes("K32EnumProcesses")) return (pids, _bytes, used) => {',
      '      if (++enumerated === 1) { pids[0] = 4242; used[0] = 4; } else { used[0] = 0; }',
      '      return 1;',
      '    };',
      '    if (definition.includes("OpenProcess")) return () => 1234;',
      '    if (definition.includes("CloseHandle")) return () => 1;',
      '    if (definition.includes("QueryFullProcessImageNameW")) return (_h, _f, buffer, length) => {',
      '      Buffer.from(executable, "utf16le").copy(Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength));',
      '      length[0] = executable.length; return 1;',
      '    };',
      '    if (definition.includes("TerminateProcess")) return () => 0;',
      '    if (definition.includes("WaitForSingleObject")) return () => ++waitCalls >= 4 ? 0 : 258;',
      '    return func(definition);',
      '  } };',
      '  if (name === "ntdll.dll") return { ...library, func(definition) {',
      '    if (definition.includes("NtQueryInformationProcess")) return (_h, _k, buffer) => {',
      '      const bytes = Buffer.from(command, "utf16le");',
      '      const header = 16;',
      '      bytes.copy(buffer, header);',
      '      buffer.writeUInt16LE(bytes.length, 0);',
      '      buffer.writeUInt16LE(bytes.length, 2);',
      '      buffer.writeBigUInt64LE(koffi.address(buffer) + BigInt(header), 8);',
      '      return 0;',
      '    };',
      '    return func(definition);',
      '  } };',
      '  return library;',
      '};',
      'const { terminateProfiles } = await import(' + JSON.stringify(new URL('../src/browser/processes.ts', import.meta.url).href) + ');',
      'const terminated = await terminateProfiles(' + JSON.stringify([profile]) + ');',
      'assert.deepEqual(terminated.map(item => item.pid), [4242]);',
      'assert.ok(waitCalls >= 4);',
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
