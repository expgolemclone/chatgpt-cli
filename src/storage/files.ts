import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, parse } from 'node:path';

export const absoluteDirectory = (path: string) =>
  isAbsolute(path) && (process.platform !== 'win32' || parse(path).root.length > 1);

export function tempRoot(): string {
  const root = process.env.DEV_ROOT;
  if (!root || !absoluteDirectory(root)) {
    throw new Error('DEV_ROOT must be an absolute directory.');
  }
  const path = join(root, 'tmp');
  mkdirSync(path, { recursive: true });
  return path;
}

export function readRegularFile(path: string): string | undefined {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Metadata must be a regular file.');
  return readFileSync(path, 'utf8');
}

export function replaceRegularFile(path: string, contents: string, expected: string | undefined): void {
  // A staging directory inside the profile root would be visible to concurrent profile listings.
  const staged = join(dirname(path), `.chatgpt-${randomUUID()}.tmp`);
  const fd = openSync(staged, 'wx');
  try {
    try { writeFileSync(fd, contents); } finally { closeSync(fd); }
    if (readRegularFile(path) !== expected) throw new Error('File changed during the operation.');
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}
