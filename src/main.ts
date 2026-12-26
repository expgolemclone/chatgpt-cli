#!/usr/bin/env node
import { lstatSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { parseArgs, type ParseArgsOptionDescriptor } from 'node:util';
import { assertStandardUser, openProfile } from './browser/chromium.ts';
import type { Inspection } from './browser/inspect.ts';
import { createProfile, listProfiles, profileRoot, type Profile } from './browser/profiles.ts';

const flags = {
  profile: { type: 'string', metavar: 'NAME', description: 'Use one name from chatgpt-cli profiles.' },
  all: { type: 'boolean', description: 'Browse all available dedicated Edge profiles.' },
  'no-open': { type: 'boolean', description: 'Write the dashboard without opening its Edge window.' },
  'dry-run': { type: 'boolean', description: 'Preview the plan without opening browsers or writing files.' },
  seed: { type: 'string', metavar: 'TEXT', description: 'Reproduce a preview with unchanged inputs.' },
  'with-browse': { type: 'boolean', description: 'Visit 3-5 public pages once per profile before opening ChatGPT.' },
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
  run: (root: string, values: Values, args: string[]) => void | Promise<void>;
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
      `Signed out ${profile.name}. Delete the entire Edge profile? Type delete within 60 seconds to confirm: `,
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
    description: 'Create a dedicated Edge profile for manual sign-in.',
    options: { profile: flags.profile },
    notes: 'Use --profile to reopen an existing profile instead of creating a new one.',
    async run(root, { profile: name }) {
      await assertStandardUser();
      const { checkAccessCooldown } = await import('./browser/access.ts');
      const { tryAcquirePathLock, waitForPathLock } = await import('./storage/lock.ts');
      let profile: Profile;
      let releaseProfile: (() => Promise<void>) | undefined;
      if (name === undefined) {
        const releaseRoot = await waitForPathLock(root);
        try {
          if (lstatSync(root, { throwIfNoEntry: false })) checkAccessCooldown(root);
          profile = createProfile(root);
          releaseProfile = await tryAcquirePathLock(profile.path);
        } finally {
          await releaseRoot();
        }
        releaseProfile ??= await waitForPathLock(profile.path);
      } else {
        profile = listProfiles(root, name)[0]!;
        releaseProfile = await waitForPathLock(profile.path);
      }
      try {
        checkAccessCooldown(root);
        await openProfile(profile, 'https://chatgpt.com/');
      } finally {
        await releaseProfile();
      }
      console.log(`Opened ${profile.name}. Sign in to ChatGPT in Edge.`);
    },
  },
  open: {
    description: 'Open dedicated Edge profiles at ChatGPT Usage, or open one Plus profile.',
    options: { profile: flags.profile },
    async run(root, { profile: name }) {
      const profiles = listProfiles(root, name);
      if (!profiles.length) console.log(noProfiles);
      const { tryAcquirePathLock, waitForPathLock } = await import('./storage/lock.ts');
      for (const profile of profiles) {
        const release = name === undefined
          ? await tryAcquirePathLock(profile.path)
          : await waitForPathLock(profile.path);
        if (!release) {
          console.error(`${profile.name}: skipped because another chatgpt-cli command is using this profile.`);
          continue;
        }
        try {
          if (name === undefined && !lstatSync(profile.path, { throwIfNoEntry: false })) continue;
          await openProfile(profile, 'https://chatgpt.com/#settings/Usage');
          console.log(`Opened ${profile.name}.`);
        } finally {
          await release();
        }
      }
    },
    subcommands: {
      plus: {
        description: 'Open one profile after confirming its current personal Plus plan.',
        options: { notify: flags.notify },
        notes: 'Checks closed Edge profiles only. Waits 30-50 seconds between visits, including before reopening the verified profile.',
        async run(root) {
          await assertStandardUser();
          const { openPlusProfile } = await import('./browser/plus.ts');
          const profile = await openPlusProfile(root);
          console.log(`Opened ${profile.name}.`);
        },
      },
    },
  },
  usage: {
    description: 'Collect ChatGPT and Codex usage for every signed-in account and workspace into one local HTML dashboard.',
    options: { 'no-open': flags['no-open'] },
    notes: [
      'Use a non-elevated terminal. Busy profiles are reported, not closed. Running usage again opens the current report.',
      'Reads Usage and Analytics in up to five dedicated Edge profiles at once. Restores the initial selection after switching.',
      'The private report in %LOCALAPPDATA%/chatgpt-cli/usage.html includes email addresses, usage and plan details.',
    ].join('\n'),
    async run(root, { 'no-open': noOpen }) {
      await assertStandardUser();
      const { usageReport } = await import('./usage/report.ts');
      await usageReport(root, !noOpen);
    },
  },
  profiles: {
    description: 'List profile names, or browse, check, sync, or prune them.',
    notes: 'Only marked profiles in the dedicated Edge collection are used.',
    run(root) {
      const profiles = listProfiles(root);
      console.log(profiles.length ? profiles.map(profile => profile.name).join('\n') : noProfiles);
    },
    subcommands: {
      browse: {
        description: 'Visit 3-5 public pages per dedicated Edge profile without using search engines.',
        options: { profile: flags.profile, all: flags.all, 'dry-run': flags['dry-run'], seed: flags.seed },
        notes: [
          'Use --profile NAME or --all to browse. --dry-run alone previews all profiles.',
          'The same --seed and profile collection reproduce the preview. Sites are drawn without replacement while enough topics remain.',
          'Visits change Edge browsing history. In-use profiles, redirects and unavailable pages are skipped.',
        ].join('\n'),
        async run(root, { profile: name, all, 'dry-run': dryRun, seed }) {
          if (all && name) throw new Error('Use either --profile NAME or --all, not both.');
          if (!dryRun && !all && !name) throw new Error('Use --profile NAME or --all to browse, or --dry-run to preview.');
          const { browse } = await import('./browser/browse.ts');
          await browse(root, name, seed, dryRun);
        },
      },
      check: {
        description: 'Check one profile for sign-in and its personal plan.',
        options: { profile: flags.profile },
        requireProfile: true,
        notes: 'Use a non-elevated terminal and close the dedicated browser profile first. The displayed plan is personal; send checks all workspaces.',
        async run(root, { profile: name }) {
          await assertStandardUser();
          const profile = listProfiles(root, name)[0]!;
          const { waitForPathLock } = await import('./storage/lock.ts');
          const { isProfileRunning } = await import('./browser/processes.ts');
          const { inspectProfile, profileInUse } = await import('./browser/inspect.ts');
          const release = await waitForPathLock(profile.path);
          try {
            const inspection = isProfileRunning(profile) ? profileInUse : await inspectProfile(profile);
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
        async run(root, { profile: name }, [ledger]) {
          await assertStandardUser();
          const { syncUsage } = await import('./usage/sync.ts');
          const results = await syncUsage(root, ledger!, name);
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
        async run(root) {
          await assertStandardUser();
          if (!process.stdin.isTTY || !process.stdout.isTTY) {
            throw new Error('Prune requires an interactive terminal for per-profile confirmation.');
          }
          const { pruneProfiles } = await import('./browser/prune.ts');
          for await (const { profile, status, action, reason } of pruneProfiles(root, confirmDeletion)) {
            const label = action === 'deleted' ? 'Deleted' : 'Kept';
            const state = status === 'logged_in' ? 'signed in' : status === 'logged_out' ? 'signed out' : 'unknown';
            console.log(`${label} ${profile.name} (${state}: ${reason}).`);
          }
        },
      },
    },
  },
  send: {
    description: 'Send fictional enterprise case studies to signed-in Free and Plus profiles.',
    options: { 'dry-run': flags['dry-run'], profile: flags.profile, seed: flags.seed, 'with-browse': flags['with-browse'] },
    notes: [
      'Start with --dry-run. Close dedicated Edge profile windows before sending.',
      '--with-browse changes Edge history before live account checks. Unavailable pages are skipped. If none load, that profile will not send.',
      'Each profile gets 5 sessions of 5 questions on engineering, data systems, Codex, API costs, and ChatGPT Business. Visits and submissions are spaced by at least 30 seconds plus jitter.',
      'Confirmed signed-out profiles are deleted, including their browser data. In-use and uncertain profiles are kept.',
      'Only personal Free and Plus accounts without an active Business, Team or Enterprise workspace are eligible, even with --profile.',
      'Before each message, select Instant or turn off Thinking on Free. Free without a control uses its default. Unconfirmed settings stop that profile.',
      'A new trial or discount pauses sending for 60 seconds. Review in Edge to stay paused until you continue. The same offer is shown once per account per 24 hours.',
      'Collection runs defer Business and mismatched profiles for 24 hours. An explicit --profile NAME checks live before sending.',
      'Uses a non-elevated terminal. When a verification control appears, you have up to 5 minutes to complete it in Edge. The notification shows the deadline.',
      'Profile failures are not retried. Other profiles continue. Any failure results in exit code 1 after the summary.',
      'A usage limit pauses only that account for 30 minutes, including explicit --profile sends.',
      'HTTP 403/429 and request throttling stop all sends. Cloudflare verification stops all sends if unresolved or challenged five times in a row.',
      'Shared access blocks last at least 30 minutes, longer if requested by the server.',
    ].join('\n'),
    async run(root, { profile: name, seed, 'dry-run': dryRun, 'with-browse': withBrowse }) {
      const { send } = await import('./send.ts');
      await send(root, name, seed, dryRun, withBrowse);
    },
  },
  image: {
    description: 'Generate one PNG from a UTF-8 brief using a Plus profile.',
    args: ['BRIEF.txt', 'NEW.png'],
    options: { profile: flags.profile, reference: flags.reference },
    requireProfile: true,
    notes: 'Use a non-elevated terminal. Sign in to personal Plus and close the browser profile. Paths are relative to the current directory. Success prints only the PNG path.',
    async run(root, { profile: name, reference }, [brief, output]) {
      await assertStandardUser();
      const profile = listProfiles(root, name)[0]!;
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
  const options: Record<string, Option> = { ...command.options, help: flags.help };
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
  await command.run(profileRoot(), values, positionals);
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
