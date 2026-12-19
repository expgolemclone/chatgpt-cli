import { randomInt } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { Keyboard, Locator, Page } from 'playwright';

export interface InteractionOptions {
  timeout: number;
  signal?: AbortSignal;
}

interface Point {
  x: number;
  y: number;
}

const cursors = new WeakMap<Page, Point>();
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const viewportOf = (page: Page) => page.viewportSize() ?? { width: 1280, height: 720 };
const signalOption = (signal?: AbortSignal) => signal ? { signal } : {};

export async function pause(minMs: number, maxMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const delay = maxMs <= minMs ? minMs : randomInt(minMs, maxMs + 1);
  if (delay > 0) await setTimeout(delay, undefined, signalOption(signal));
}

function currentCursor(page: Page): Point {
  const existing = cursors.get(page);
  if (existing) return existing;
  const { width, height } = viewportOf(page);
  const start = {
    x: randomInt(Math.round(width * 0.2), Math.max(Math.round(width * 0.2) + 1, Math.round(width * 0.7))),
    y: randomInt(Math.round(height * 0.2), Math.max(Math.round(height * 0.2) + 1, Math.round(height * 0.65))),
  };
  cursors.set(page, start);
  return start;
}

export async function moveTo(page: Page, targetX: number, targetY: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const start = currentCursor(page);
  const dx = targetX - start.x;
  const dy = targetY - start.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 2) {
    await page.mouse.move(targetX, targetY);
    cursors.set(page, { x: targetX, y: targetY });
    return;
  }
  const { width, height } = viewportOf(page);
  const bend = Math.min(80, distance * (randomInt(8, 23) / 100)) * (randomInt(2) ? 1 : -1);
  const controlX = clamp((start.x + targetX) / 2 - (dy / distance) * bend, 4, Math.max(4, width - 4));
  const controlY = clamp((start.y + targetY) / 2 + (dx / distance) * bend, 4, Math.max(4, height - 4));
  const steps = clamp(Math.round(distance / 200), 2, 4);
  for (let step = 1; step <= steps; step++) {
    signal?.throwIfAborted();
    const t = step / steps;
    const u = t * t * (3 - 2 * t);
    const inv = 1 - u;
    const jitterX = step === steps ? 0 : (randomInt(-15, 16) / 10);
    const jitterY = step === steps ? 0 : (randomInt(-15, 16) / 10);
    const x = inv * inv * start.x + 2 * inv * u * controlX + u * u * targetX + jitterX;
    const y = inv * inv * start.y + 2 * inv * u * controlY + u * u * targetY + jitterY;
    await page.mouse.move(x, y);
    if (step < steps) await pause(30, 75, signal);
  }
  cursors.set(page, { x: targetX, y: targetY });
}

function pointInBox(width: number, height: number): Point {
  // Triangular distribution centered near the interior avoids dead-center repetition and rounded edges.
  const pick = (span: number) => {
    const ratio = 0.25 + ((randomInt(1000) + randomInt(1000)) / 2000) * 0.5;
    return Math.round(span * ratio * 10) / 10;
  };
  return { x: pick(width), y: pick(height) };
}

export async function hoverElement(locator: Locator, options: InteractionOptions): Promise<Point | undefined> {
  options.signal?.throwIfAborted();
  await locator.waitFor({ state: 'visible', timeout: options.timeout });
  await locator.scrollIntoViewIfNeeded({ timeout: options.timeout });
  const box = await locator.boundingBox({ timeout: options.timeout });
  if (!box || box.width <= 0 || box.height <= 0) return undefined;
  const offset = pointInBox(box.width, box.height);
  await moveTo(locator.page(), box.x + offset.x, box.y + offset.y, options.signal);
  return offset;
}

export async function humanClick(locator: Locator, options: InteractionOptions, hovered?: Point): Promise<void> {
  const position = hovered ?? await hoverElement(locator, options);
  await pause(60, 150, options.signal);
  await locator.click({
    ...options,
    ...(position && { position }),
    delay: randomInt(45, 110),
  });
}

export async function humanPress(target: Locator | Keyboard, key: string, options: InteractionOptions): Promise<void> {
  options.signal?.throwIfAborted();
  const delay = randomInt(35, 90);
  if ('click' in target) {
    await target.press(key, { ...options, delay });
  } else {
    await target.press(key, { delay });
  }
}

const asciiWordRun = /^[A-Za-z0-9 .,?!:;/'()+-]+$/;
const clauseBreak = /[。、.,?!？！]$/;
const maxTypedChars = 240;

async function typeLine(page: Page, line: string, signal?: AbortSignal): Promise<void> {
  const runs = line.match(/[A-Za-z0-9 .,?!:;/'()+-]+|[^A-Za-z0-9 .,?!:;/'()+-]+/g) ?? [];
  for (const run of runs) {
    signal?.throwIfAborted();
    if (asciiWordRun.test(run)) {
      let index = 0;
      while (index < run.length) {
        const size = randomInt(1, 5);
        const chunk = run.slice(index, index + size);
        await page.keyboard.type(chunk, { delay: randomInt(25, 65) });
        index += size;
        if (index < run.length) await pause(25, 85, signal);
      }
      continue;
    }
    let index = 0;
    while (index < run.length) {
      const target = Math.min(run.length, index + randomInt(2, 7));
      let end = target;
      for (let probe = index + 1; probe < target; probe++) {
        if (clauseBreak.test(run.slice(index, probe + 1))) {
          end = probe + 1;
          break;
        }
      }
      const chunk = run.slice(index, end);
      await page.keyboard.insertText(chunk);
      index = end;
      if (index < run.length) {
        if (clauseBreak.test(chunk)) await pause(130, 270, signal);
        else await pause(55, 135, signal);
      }
    }
  }
}

export async function typePrompt(locator: Locator, text: string, options: InteractionOptions): Promise<void> {
  await humanClick(locator, options);
  await pause(90, 200, options.signal);
  const page = locator.page();
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  let inCodeBlock = false;
  let typed = 0;
  for (const [index, line] of lines.entries()) {
    options.signal?.throwIfAborted();
    if (index > 0) {
      // Shift+Enter inserts a newline in both ChatGPT's ProseMirror composer and plain textareas without submitting.
      await page.keyboard.press('Shift+Enter', { delay: randomInt(35, 80) });
      await pause(75, 180, options.signal);
    }
    const fence = /^\s*```/.test(line);
    if (fence) inCodeBlock = !inCodeBlock;
    if (!line) continue;
    if (fence || inCodeBlock || typed >= maxTypedChars) {
      await pause(80, 190, options.signal);
      await page.keyboard.insertText(line);
    } else {
      await typeLine(page, line, options.signal);
      typed += line.length;
    }
  }
  await pause(220, 500, options.signal);
}

export async function browseReply(page: Page, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const { width, height } = viewportOf(page);
  await pause(180, 420, signal);
  const x = randomInt(Math.round(width * 0.25), Math.max(Math.round(width * 0.25) + 1, Math.round(width * 0.72)));
  const y = randomInt(Math.round(height * 0.22), Math.max(Math.round(height * 0.22) + 1, Math.round(height * 0.68)));
  await moveTo(page, x, y, signal);
}
