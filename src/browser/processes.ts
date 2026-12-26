import koffi from 'koffi';
import { isAbsolute, parse, resolve } from 'node:path';
import { edgeExecutable } from './chromium.ts';
import type { Profile } from './profiles.ts';

const kernel = koffi.load('kernel32.dll');
const shell = koffi.load('shell32.dll');
const ntdll = koffi.load('ntdll.dll');
const enumerate = kernel.func('int __stdcall K32EnumProcesses(_Out_ uint32_t *pids, uint32_t bytes, _Out_ uint32_t *used)');
const open = kernel.func('intptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)');
const close = kernel.func('int __stdcall CloseHandle(intptr_t handle)');
const image = kernel.func('int __stdcall QueryFullProcessImageNameW(intptr_t handle, uint32_t flags, _Out_ uint16_t *name, _Inout_ uint32_t *length)');
const query = ntdll.func('uint32_t __stdcall NtQueryInformationProcess(intptr_t handle, uint32_t kind, void *buffer, uint32_t size, _Out_ uint32_t *used)');
const argv = shell.func('void * __stdcall CommandLineToArgvW(str16 command, _Out_ int *count)');
const free = kernel.func('void * __stdcall LocalFree(void *memory)');
const wait = kernel.func('uint32_t __stdcall WaitForSingleObject(intptr_t handle, uint32_t milliseconds)');
const unicode = koffi.struct({ length: 'uint16_t', maximum: 'uint16_t', buffer: 'void *' });
const memory = koffi.struct('MEMORYSTATUSEX', {
  length: 'uint32_t', load: 'uint32_t', totalPhysical: 'uint64_t', availablePhysical: 'uint64_t',
  totalCommit: 'uint64_t', availableCommit: 'uint64_t', totalVirtual: 'uint64_t', availableVirtual: 'uint64_t',
  availableExtended: 'uint64_t',
});
const memoryStatus = kernel.func('int __stdcall GlobalMemoryStatusEx(_Inout_ MEMORYSTATUSEX *state)');

/** Free physical RAM alone can look ample when the Windows commit limit is nearly exhausted. */
export function browserHeadroom(): number {
  const info = { length: koffi.sizeof(memory), availablePhysical: 0, availableCommit: 0 };
  if (!memoryStatus(info)) throw new Error('Cannot check memory before launching Edge.');
  return Math.min(Number(info.availablePhysical), Number(info.availableCommit));
}

/** Use Windows' parser, including its quoting and backslash rules, not shell parsing. */
export function profileDirectory(command: string): string | undefined {
  const count = [0];
  const pointer = argv(command, count);
  if (!pointer) throw new Error('Cannot parse the browser command line; no prompts will be sent.');
  let arguments_: string[];
  try {
    arguments_ = koffi.decode(pointer, 'str16', count[0]!) as string[];
  } finally { free(pointer); }
  // Chromium trims arguments and has a shell-only single-argument mode. Reject those ambiguous forms.
  if (arguments_.some(argument => /^[\s\u0085]|[\s\u0085]$/.test(argument))) return undefined;
  const separator = arguments_.indexOf('--', 1);
  const options = arguments_.slice(1, separator === -1 ? undefined : separator);
  if (options.some(argument => /^(?:--?|\/)single-argument(?:=|$)/i.test(argument))) return undefined;
  const switches = options.map(argument => /^(?:--?|\/)user-data-dir(?:=(.*))?$/i.exec(argument))
    .filter(match => match !== null);
  // Chromium switch values require "=". A missing/empty or duplicate value is not a dedicated directory.
  const directory = switches.length === 1 ? switches[0]![1] : undefined;
  return directory && isAbsolute(directory) && parse(directory).root.length > 1
    ? resolve(directory).toLowerCase() : undefined;
}

function commandLine(handle: number | bigint): string | undefined {
  // A Windows command line is at most 32767 UTF-16 characters, plus the UNICODE_STRING header.
  const buffer = Buffer.alloc(65_536 + koffi.sizeof(unicode));
  const status = query(handle, 60 /* ProcessCommandLineInformation */, buffer, buffer.length, null);
  if (status !== 0) {
    if (wait(handle, status === 0xc000010a ? 500 : 0) === 0) return undefined; // The process exited during enumeration.
    throw new Error('Cannot read a running browser command line.');
  }
  const value = koffi.decode(buffer, unicode) as { length: number; buffer: bigint };
  const offset = Number(value.buffer - koffi.address(buffer));
  if (value.length % 2 || offset < koffi.sizeof(unicode) || offset + value.length > buffer.length) {
    throw new Error('Incomplete browser command line.');
  }
  return buffer.toString('utf16le', offset, offset + value.length);
}

export function isProfileRunning(profile: Profile): boolean {
  const executable = resolve(edgeExecutable()).toLowerCase();
  const directory = resolve(profile.path).toLowerCase();
  let pids = new Uint32Array(256);
  const used = [0];
  for (;;) {
    if (!enumerate(pids, pids.byteLength, used)) throw new Error('Process inventory failed.');
    if (used[0]! < pids.byteLength) break;
    pids = new Uint32Array(pids.length * 2);
  }

  for (const pid of pids.subarray(0, used[0]! / 4)) {
    const handle: number | bigint = open(0x1000 | 0x100000 /* QUERY_LIMITED_INFORMATION | SYNCHRONIZE */, 0, pid);
    if (!handle) continue; // System/protected processes cannot own an automatable dedicated profile.
    try {
      const name = Buffer.alloc(65_536);
      const length = [name.length / 2];
      if (!image(handle, 0, name, length)) continue;
      if (resolve(name.toString('utf16le', 0, length[0]! * 2)).toLowerCase() !== executable) continue;
      const command = commandLine(handle);
      if (command !== undefined && profileDirectory(command) === directory) return true;
    } finally { close(handle); }
  }
  return false;
}

