#!/usr/bin/env node
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs, type ParseArgsOptionDescriptor } from 'node:util';
import { assertStandardUser, openProfile } from './browser/chromium.ts';
import type { Inspection } from './browser/inspect.ts';
import { createProfile, listAllProfiles, listProfiles, profileRoot, type Profile } from './browser/profiles.ts';
import { browsers, defaultBrowser, type BrowserName } from './browser/browsers.ts';

const flags = {
  profile: { type: 'string', metavar: 'NAME', description: 'Use one name from chatgpt-cli profiles.' },
  browser: { type: 'string', metavar: 'BROWSER', description: `Use brave, edge, or chrome. Default: ${defaultBrowser}.` },
  'dry-run': { type: 'boolean', description: 'Preview profiles and prompts without opening browsers or writing files.' },
  seed: { type: 'string', metavar: 'TEXT', description: 'Reproduce a preview while profiles and send history are unchanged.' },
  reference: { type: 'string', multiple: true, metavar: 'IMAGE', description: 'Attach a local PNG, JPEG, or WebP. Repeat for more images.' },
  notify: { type: 'boolean', description: 'Show an error dialog when opening fails.' },
  help: { type: 'boolean', short: 'h', description: 'Show this help.' },
} as const;

type Option = ParseArgsOptionDescriptor & { description: string; metavar?: string };
type Values = {
  [K in keyof typeof flags]?: (typeof flags)[K] extends { type: 'boolean' } ? boolean
    : (typeof flags)[K] extends { multiple: true } ? string[] : string;
};
interface Command {
  description: string;
  options?: Record<string, Option>;
  args?: string[];
  requireProfile?: boolean;
  subcommands?: Record<string, Command>;
  notes?: string;
  run: (root: string, values: Values, args: string[], browser: BrowserName) => void | Promise<void>;
}

const noProfiles = 'No dedicated profiles. Run chatgpt-cli login to create one.';

function describeInspection(inspection: Inspection): string {
  if (inspection.status === 'logged_out') return 'Signed out.';
  if (inspection.status === 'unknown') return `Could not confirm sign-in (${inspection.reason}).`;
  const plan = inspection.state === 'plus' ? 'Plus' : inspection.state === '無料' ? 'Free' : 'unknown plan';
  return `Signed in as ${inspection.email_address} (${plan}).`;
}

async function confirmDeletion(profile: Profile): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  const cancel = new AbortController();
  const onClose = () => cancel.abort();
  terminal.once('close', onClose);
  const timeout = setTimeout(() => cancel.abort(), 60_000);
  try {
    const answer = await terminal.question(
      `Signed out ${profile.name}. Delete the entire ${browsers[profile.browser].name} profile? Type delete within 60 seconds to confirm: `,
      { signal: cancel.signal });
    return answer.trim() === 'delete';
  } catch (error) {
    if (cancel.signal.aborted) throw new Error('Confirmation timed out or input closed. Remaining profiles were not contacted.');
    throw error;
  } finally {
    clearTimeout(timeout);
    terminal.off('close', onClose);
    terminal.close();
  }
}

const commands: Record<string, Command> = {
  login: {
    description: 'Create one profile and open its browser for manual sign-in.',
    options: { profile: flags.profile },
    notes: 'Use --profile to reopen an existing profile instead of creating a new one.',
    async run(root, { profile: name }, _args, browser) {
      await assertStandardUser();
      const { tryAcquirePathLock, waitForPathLock } = await import('./storage/lock.ts');
      let profile: Profile;
      let releaseProfile: (() => Promise<void>) | undefined;
      if (name === undefined) {
        const releaseRoot = await waitForPathLock(root);
        try {
          profile = createProfile(root, browser);
          releaseProfile = await tryAcquirePathLock(profile.path);
        } finally {
          await releaseRoot();
        }
        releaseProfile ??= await waitForPathLock(profile.path);
      } else {
        profile = listProfiles(root, name, browser)[0]!;
        releaseProfile = await waitForPathLock(profile.path);
      }
      try {
        await openProfile(profile, 'https://chatgpt.com/');
      } finally {
        await releaseProfile();
      }
      console.log(`Opened ${profile.name}. Sign in to ChatGPT in ${browsers[browser].name}.`);
    },
  },
  open: {
    description: 'Open all browser profiles at ChatGPT Usage, or open one Plus profile.',
    options: { profile: flags.profile },
    async run(root, { profile: name }) {
      const profiles = listAllProfiles(dirname(root), name);
      if (!profiles.length) console.log(noProfiles);
      const { tryAcquirePathLock, waitForPathLock } = await import('./storage/lock.ts');
      for (const profile of profiles) {
        const release = name === undefined
          ? await tryAcquirePathLock(profile.path)
          : await waitForPathLock(profile.path);
        if (!release) {
          console.error(`${profile.browser}/${profile.name}: skipped because another chatgpt-cli command is using this profile.`);
          continue;
        }
        try {
          if (name === undefined && !lstatSync(profile.path, { throwIfNoEntry: false })) continue;
          await openProfile(profile, 'https://chatgpt.com/#settings/Usage');
          console.log(`Opened ${profile.browser}/${profile.name}.`);
        } finally {
          await release();
        }
      }
    },
    subcommands: {
      plus: {
        description: 'Open one profile after confirming its current personal Plus plan.',
        options: { notify: flags.notify },
        notes: 'Checks closed profiles across all browsers. Existing browser windows are not closed.',
        async run(root) {
          await assertStandardUser();
          const { openPlusProfile } = await import('./browser/plus.ts');
          const profile = await openPlusProfile(dirname(root));
          console.log(`Opened ${profile.browser}/${profile.name}.`);
        },
      },
    },
  },
  profiles: {
    description: 'List profile names, or check, sync, or prune them.',
    notes: 'Only marked profiles in the selected dedicated browser collection are used.',
    run(root, _values, _args, browser) {
      const profiles = listProfiles(root, undefined, browser);
      console.log(profiles.length ? profiles.map(profile => profile.name).join('\n') : noProfiles);
    },
    subcommands: {
      check: {
        description: 'Check one profile for sign-in and its personal plan.',
        options: { profile: flags.profile },
        requireProfile: true,
        notes: 'Use a non-elevated terminal and close the dedicated browser profile first. The displayed plan is personal; send checks all workspaces.',
        async run(root, { profile: name }, _args, browser) {
          await assertStandardUser();
          const profile = listProfiles(root, name, browser)[0]!;
          const { waitForPathLock } = await import('./storage/lock.ts');
          const { isProfileRunning } = await import('./browser/processes.ts');
          const { inspectProfile } = await import('./browser/inspect.ts');
          const release = await waitForPathLock(profile.path);
          try {
            const inspection = isProfileRunning(profile)
              ? { status: 'unknown' as const, email_address: null, state: '不明' as const, reason: 'profile_in_use' }
              : await inspectProfile(profile);
            console.log(`${profile.name}: ${describeInspection(inspection)}`);
          } finally {
            await release();
          }
        },
      },
      sync: {
        description: 'Update a private CSV and name confirmed profiles after their email address.',
        args: ['ACCOUNTS.csv'],
        options: { profile: flags.profile },
        notes: 'Use an existing CSV with kind,value,state columns and a non-elevated terminal. Close the selected browser profiles first.',
        async run(root, { profile: name }, [ledger], browser) {
          await assertStandardUser();
          const { syncUsage } = await import('./usage/sync.ts');
          const results = await syncUsage(root, ledger!, name, undefined, browser);
          if (!results.length) console.log(noProfiles);
          for (const result of results) {
            const updates = [result.updated && 'Ledger updated.', result.renamed && 'Profile renamed.'].filter(Boolean);
            console.log([`${result.profile.name}: ${describeInspection(result)}`, ...updates].join(' '));
          }
        },
      },
      prune: {
        description: 'Check profiles and ask before deleting each signed-out profile.',
        notes: 'Use a non-elevated interactive terminal and close dedicated browser windows. Each profile is checked once; confirming deletion does not contact ChatGPT again.',
        async run(root, _values, _args, browser) {
          await assertStandardUser();
          if (!process.stdin.isTTY || !process.stdout.isTTY) {
            throw new Error('Prune requires an interactive terminal for per-profile confirmation.');
          }
          const { pruneProfiles } = await import('./browser/prune.ts');
          for await (const { profile, status, action, reason } of pruneProfiles(root, confirmDeletion, undefined, browser)) {
            const label = action === 'deleted' ? 'Deleted' : 'Kept';
            const state = status === 'logged_in' ? 'signed in' : status === 'logged_out' ? 'signed out' : 'unknown';
            console.log(`${label} ${profile.name} (${state}: ${reason}).`);
          }
        },
      },
    },
  },
  send: {
    description: 'Send scheduled prompt batches to signed-in Free profiles.',
    options: { 'dry-run': flags['dry-run'], profile: flags.profile, seed: flags.seed },
    notes: [
      'Start with --dry-run. A live send visits all browsers; close dedicated profile windows before sending.',
      'It visits Free profiles in 5 loops, with 5 rounds per visit and at least 30 seconds (plus jitter) between profile visits and submissions.',
      'Confirmed signed-out profiles are deleted, including their browser data. In-use and uncertain profiles are kept.',
      'Non-free profiles are checked for sign-in but never sent messages. Any paid workspace makes a profile non-free for send.',
      'Uses a non-elevated terminal. Checks challenges without interacting with verification controls.',
      'Stops on five consecutive Cloudflare challenge responses or other unresolved access or session failures.',
    ].join('\n'),
    async run(root, { profile: name, seed, 'dry-run': dryRun }) {
      const { send } = await import('./send.ts');
      await send(root, name, seed, dryRun);
    },
  },
  image: {
    description: 'Generate one PNG from a UTF-8 brief using a Plus profile.',
    args: ['BRIEF.txt', 'NEW.png'],
    options: { profile: flags.profile, reference: flags.reference },
    requireProfile: true,
    notes: 'Use a non-elevated terminal. Sign in to personal Plus and close the browser profile. Paths are relative to the current directory. Success prints only the PNG path.',
    async run(root, { profile: name, reference }, [brief, output], browser) {
      await assertStandardUser();
      const profile = listProfiles(root, name, browser)[0]!;
      const { generateImage } = await import('./image.ts');
      console.log(await generateImage(profile, brief!, output!, reference));
    },
  },
};

function optionName(name: string, option: Option): string {
  return `--${name}${option.metavar ? ' ' + option.metavar : ''}`;
}

function usage(name: string, command: Command): string {
  const args = [name, ...(command.args ?? [])];
  if (command.requireProfile) args.push(optionName('profile', flags.profile));
  if (command.options && Object.keys(command.options).some(key => key !== 'profile' || !command.requireProfile)) {
    args.push('[options]');
  }
  return 'Usage: chatgpt-cli ' + args.join(' ');
}

function helpList(entries: [string, string][]): string[] {
  const width = Math.max(...entries.map(([name]) => name.length));
  return entries.map(([name, description]) => `  ${name.padEnd(width)}  ${description}`);
}

async function main([first, ...args]: string[]): Promise<void> {
  if (first === undefined || first === '--help' || first === '-h') {
    if (args.length) throw new Error('Run chatgpt-cli COMMAND --help for command help.');
    console.log([
      'Usage: chatgpt-cli COMMAND [options]', '',
      ...helpList(Object.entries(commands).map(([name, command]) => [name, command.description])),
      '', 'Start with chatgpt-cli login. Run chatgpt-cli COMMAND --help for options.',
    ].join('\n'));
    return;
  }
  if (!Object.hasOwn(commands, first)) throw new Error(`Unknown command: ${first}. Run chatgpt-cli --help.`);
  let command = commands[first]!;
  let name = first;
  const operation = args[0];
  if (command.subcommands && operation && !operation.startsWith('-')) {
    if (!Object.hasOwn(command.subcommands, operation)) {
      throw new Error(`Unknown ${name} command: ${operation}. Run chatgpt-cli ${name} --help.`);
    }
    command = command.subcommands[operation]!;
    name += ' ' + operation;
    args = args.slice(1);
  }
  const options: Record<string, Option> = { ...command.options,
    ...(['open', 'open plus', 'send'].includes(name) ? {} : { browser: flags.browser }), help: flags.help };
  const invalid = (message: string) => new Error(`${message}\nRun chatgpt-cli ${name} --help for usage.`);
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : String(error));
  }
  const { positionals, tokens } = parsed;
  const values = parsed.values as Values;
  if (values.help) {
    console.log([
      usage(name, command), '', command.description,
      ...(command.subcommands ? ['', 'Commands:',
        ...helpList(Object.entries(command.subcommands).map(([key, subcommand]) => [key, subcommand.description]))] : []),
      '', 'Options:', ...helpList(Object.entries(options).map(([key, option]) => [optionName(key, option), option.description])),
      ...(command.notes ? ['', command.notes] : []),
    ].join('\n'));
    return;
  }
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name) && !options[token.name]?.multiple) throw invalid(`Use --${token.name} only once.`);
    if (token.value !== undefined && !token.value.trim()) throw invalid(`--${token.name} requires a nonempty value.`);
    seen.add(token.name);
  }
  if (positionals.length !== (command.args?.length ?? 0) || positionals.some(arg => !arg.trim()) ||
      (command.requireProfile && values.profile === undefined)) {
    throw invalid(usage(name, command));
  }
  if (process.platform !== 'win32') throw new Error('This command requires Windows.');
  const browser = values.browser ?? defaultBrowser;
  if (!Object.hasOwn(browsers, browser)) throw invalid(`Unknown browser: ${browser}. Use brave, edge, or chrome.`);
  await command.run(profileRoot(browser as BrowserName), values, positionals, browser as BrowserName);
}

const arguments_ = process.argv.slice(2);
main(arguments_).catch(async error => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
  if (process.platform === 'win32' && arguments_[0] === 'open' && arguments_[1] === 'plus' && arguments_.includes('--notify')) {
    const { default: koffi } = await import('koffi');
    const messageBox = koffi.load('user32.dll').func('int __stdcall MessageBoxW(void *owner, str16 text, str16 caption, uint32 type)');
    messageBox(null, message, 'ChatGPT Plus', 0x10 | 0x10000);
  }
});
