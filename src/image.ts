import { constants, lstatSync } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import type { Locator } from 'playwright';
import { AccessStateError, checkAccessCooldown, deferAccess } from './browser/access.ts';
import { AccessBlockedError, AccountUsageLimitError, emailPattern } from './browser/account.ts';
import { launchProfile } from './browser/chromium.ts';
import { humanClick } from './browser/human.ts';
import { manualVerification } from './browser/notice.ts';
import { isProfileRunning } from './browser/processes.ts';
import { assertIdentity, type Profile } from './browser/profiles.ts';
import { ProfileNotReadyError, runChat, type Chat } from './chat.ts';
import { tempRoot } from './storage/files.ts';
import { tryAcquirePathLock, waitForPathLock } from './storage/lock.ts';

class ImageError extends Error {}

const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'); // signature and IHDR
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex'); // complete IEND
async function savePng(source: string, output: string): Promise<void> {
  const bytes = await readFile(source);
  const invalid = new ImageError('Download is not an intact PNG; no output was written.');
  if (bytes.length < 57 || !bytes.subarray(0, pngHeader.length).equals(pngHeader) ||
      !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20) || !bytes.subarray(-pngEnd.length).equals(pngEnd)) throw invalid;
  let hasPixels = false;
  for (let p = 8; p < bytes.length;) {
    if (p + 12 > bytes.length) throw invalid;
    const length = bytes.readUInt32BE(p), end = p + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(p + 4, end)) !== bytes.readUInt32BE(end)) throw invalid;
    const type = bytes.toString('ascii', p + 4, p + 8);
    if (type === 'IDAT' && length) hasPixels = true;
    if (type === 'IEND' && end + 4 !== bytes.length) throw invalid;
    p = end + 4;
  }
  if (!hasPixels) throw invalid;
  await copyFile(source, output, constants.COPYFILE_EXCL);
}

async function downloadImage(turn: Locator, output: string, artifacts: string): Promise<void> {
  const gallery = turn.getByTestId('generated-image-gallery');
  const preview = gallery.getByTestId('generated-image-preview');
  const timeout = 15_000;
  // The turn state may settle just before the gallery is mounted.
  await preview.first().locator('img').waitFor({ timeout }).catch(() => {});
  if (await gallery.count() !== 1 || await preview.count() !== 1 || await preview.locator('img').count() !== 1) {
    throw new ImageError('The reply does not contain exactly one generated image.');
  }
  const page = turn.page();
  const viewer = page.getByRole('dialog');
  const name = /^(?:(?:download|save)(?: (?:this )?image)?|(?:画像を)?(?:ダウンロード|保存)(?:する)?)$/i;
  const control = viewer.getByRole('button', { name }).or(viewer.getByRole('link', { name }));
  try {
    await humanClick(preview, { timeout });
    await control.waitFor({ state: 'visible', timeout });
  } catch (cause) { throw new ImageError('The generated image viewer did not offer a unique download control.', { cause }); }
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), humanClick(control, { timeout })])
    .catch(cause => { throw new ImageError('The viewer did not start a browser download.', { cause }); });
  const timer = setTimeout(() => { void download.cancel().catch(() => {}); }, 120_000);
  try {
    // A browser download is not necessarily a file on the CLI's filesystem.
    const source = join(artifacts, 'reply.png');
    try { await download.saveAs(source); }
    catch (cause) { throw new ImageError('The browser could not transfer the downloaded image.', { cause }); }
    try { await savePng(source, output); }
    catch (cause) {
      if (cause instanceof ImageError) throw cause;
      throw new ImageError('Could not publish the PNG to a new writable output file.', { cause });
    }
  } finally { clearTimeout(timer); }
}

async function attachReferences(chat: Chat, references: string[]) {
  const { attachments, page, form, guard, hasRequiredPlan, turns, options, actionOptions, waitUntil, readyTimeoutMs } = chat;
  const names = references.map(file => basename(file));
  const readyAttachments = async () => await attachments.count() === names.length &&
    (!names.length || await form.locator('img[alt]').evaluateAll((nodes, expected) => {
      const loaded = nodes.filter((node): node is HTMLImageElement =>
        node instanceof HTMLImageElement && node.complete && node.naturalWidth > 0);
      // The upload UI can add "(1)" before the extension when reusing a filename.
      const matched = expected.map(name => loaded.filter(img =>
        img.alt === name || img.alt.replace(/ ?\(\d+\)(?=\.[^.]+$)/, '') === name));
      return matched.every(matches => matches.length === 1) && new Set(matched.flat()).size === expected.length;
    }, names));
  if (references.length) {
    await guard();
    if (!hasRequiredPlan() || new URL(page.url()).pathname !== '/' || await turns.count() !== 0) {
      throw new ProfileNotReadyError('The verified new chat changed before attaching references.');
    }
    options.beforeRequest?.();
    try {
      const input = form.getByLabel(/^(?:Attach files?|ファイルを添付)$/i);
      await input.setInputFiles(references, actionOptions);
      await waitUntil(readyAttachments, readyTimeoutMs, 'Reference previews');
    } catch (error) {
      if (error instanceof AccessBlockedError || error instanceof AccountUsageLimitError || error instanceof ProfileNotReadyError) throw error;
      throw new ProfileNotReadyError('Could not confirm all reference images in the composer.', { cause: error });
    }
  }
  return readyAttachments;
}

// Reopen the saved conversation with a GET before downloading. Never resubmit a prompt.
async function saveReply(chat: Chat, submitted: string, output: string, artifacts: string) {
  const { page, origin, options, actionOptions, waitUntil, readyTimeoutMs, hasRequiredPlan, stopped, guard, turns } = chat;
  const saved = new URL(page.url());
  if (saved.origin !== origin || !/^\/c\/[a-z0-9-]+$/i.test(saved.pathname)) {
    throw new ProfileNotReadyError('Cannot identify the saved image conversation.');
  }
  options.beforeRequest?.();
  await page.goto(origin + saved.pathname, { waitUntil: 'domcontentloaded', ...actionOptions });
  await waitUntil(async () => {
    if (new URL(page.url()).pathname !== saved.pathname) throw new ProfileNotReadyError('Saved conversation changed.');
    return hasRequiredPlan() && !(await stopped.isVisible()) && chat.replyComplete(submitted);
  }, readyTimeoutMs, 'Saved image reply');
  await guard();
  if (!hasRequiredPlan()) throw new ProfileNotReadyError('Account can no longer be confirmed.');
  options.beforeRequest?.();
  await downloadImage(turns.last(), output, artifacts);
}

export async function generateImage(profile: Profile, promptFile: string, destination: string, referenceFiles: string[] = []): Promise<string> {
  let state = 'Not sent';
  let hint = 'Choose a readable, nonempty UTF-8 brief file.';
  try {
    const brief = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(resolve(promptFile))).trim();
    if (!brief || brief.includes('\0')) throw new ImageError(hint);
    hint = 'Use distinct readable PNG, JPEG, or WebP files for --reference.';
    const references = referenceFiles.map(file => resolve(file));
    if (new Set(references.map(file => basename(file).toLowerCase())).size !== references.length) throw new ImageError(hint);
    for (const file of references) {
      if (!/\.(png|jpe?g|webp)$/i.test(file) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new ImageError(hint);
      await access(file, constants.R_OK);
    }
    hint = 'Choose a new writable .png output path.';
    const output = resolve(destination);
    if (extname(output).toLowerCase() !== '.png' || lstatSync(output, { throwIfNoEntry: false })) throw new ImageError(hint);
    hint = 'Check the selected profile with chatgpt-cli profiles.';
    const releaseProfile = await waitForPathLock(profile.path);
    let releaseOutput: (() => Promise<void>) | undefined;
    try {
      assertIdentity(profile);
      const root = dirname(profile.path);
      checkAccessCooldown(root);
      if (!lstatSync(join(profile.path, 'Local State'), { throwIfNoEntry: false })?.isFile()) {
        throw new ImageError('Sign in first with chatgpt-cli login --profile NAME, then close the browser.');
      }
      if (isProfileRunning(profile)) throw new ImageError('Close the selected dedicated browser profile before running image.');
      hint = 'Choose a new writable .png output path.';
      const parent = dirname(output);
      await mkdir(parent, { recursive: true });
      await access(parent, constants.W_OK);
      releaseOutput = await tryAcquirePathLock(join(await realpath(parent), basename(output)));
      if (!releaseOutput) throw new ImageError('Another image command is using this output path.');
      if (lstatSync(output, { throwIfNoEntry: false })) throw new ImageError(hint);
      hint = 'Check that the dedicated browser profile is closed and available to the current user.';
      const artifacts = await mkdtemp(join(tempRoot(), 'chatgpt-image-'));
      try {
        const browser = await launchProfile(profile, artifacts);
        try {
          hint = 'Check the signed-in Plus account and the new chat.';
          await runChat(browser.page, {
            prompt: { id: 'image', text: `Generate exactly one image from this brief:\n\n${brief}` },
            prepare: chat => attachReferences(chat, references),
            save: (chat, submitted) => saveReply(chat, submitted, output, artifacts),
          }, {
            ...(emailPattern.test(profile.name) && { expectedEmail: profile.name }),
            ...manualVerification(browser),
            beforeRequest: () => checkAccessCooldown(root),
            onEvent: event => {
              if (event === 'sending') { state = 'Submission unconfirmed'; hint = 'No confirmed acknowledgement.'; }
              if (event === 'sent') { state = 'Sent'; hint = 'Could not confirm the completed image reply.'; }
              if (event === 'completed') { state = 'PNG saved'; hint = 'Check the saved file and close the dedicated profile.'; }
            },
          });
        } catch (error) {
          if (error instanceof AccessBlockedError) {
            const until = await deferAccess(root, error.retryAt);
            hint = `Access is restricted until ${until}. Check ChatGPT manually.`;
          }
          throw error;
        } finally { await browser.close(); }
      } finally { await rm(artifacts, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    } finally {
      await Promise.all([releaseOutput?.(), releaseProfile()]);
    }
    return output;
  } catch (error) {
    // Do not print browser call logs, signed URLs or prompt contents.
    const reason = error instanceof ImageError || error instanceof ProfileNotReadyError ||
      error instanceof AccountUsageLimitError || error instanceof AccessStateError ? error.message : hint;
    throw new Error(`${state}: ${reason}${state === 'Sent' || state === 'Submission unconfirmed' ? ' Check chat history before retrying.' : ''}`, { cause: error });
  }
}
