import type { Locator, Page } from 'playwright';
import { humanClick, humanPress, pause, type InteractionOptions } from './human.ts';

export type Reasoning = 'instant' | 'thinking-off';

const instant = /^(?:(?:GPT[-‑ ]?)?\d+(?:\.\d+)?(?:\s+[A-Za-z]+)?\s*)?(?:即時|Instant)$/i;

function picker(form: Locator): Locator {
  return form.getByRole('button', { name: /^(?:(?:ChatGPT )?モデルを選択|Select (?:ChatGPT )?model)(?:, .+)?$/i })
    .filter({ visible: true });
}

function thinking(form: Locator, pressed?: boolean): Locator {
  return form.getByRole('button', { name: /^(?:思考|Think|Thinking|Think longer)$/i,
    ...(pressed !== undefined && { pressed }) }).filter({ visible: true });
}

export async function readReasoning(form: Locator): Promise<{ minimum: Reasoning; selected: boolean } | undefined> {
  const button = picker(form);
  if (await button.isVisible()) return { minimum: 'instant', selected: instant.test((await button.innerText()).trim()) };
  const toggle = thinking(form);
  if (!await toggle.isVisible()) return undefined;
  const pressed = await toggle.getAttribute('aria-pressed');
  if (pressed !== 'true' && pressed !== 'false') throw new Error('Cannot determine the Thinking setting.');
  return { minimum: 'thinking-off', selected: pressed === 'false' };
}

export async function selectMinimum(page: Page, form: Locator, minimum: Reasoning, options: InteractionOptions): Promise<void> {
  if (minimum === 'thinking-off') {
    // Never click an unpressed toggle, even if it changed since the last read.
    const off = thinking(form, false);
    if (!await off.isVisible()) await humanClick(thinking(form, true), options);
    await off.waitFor({ state: 'visible', ...options });
    return;
  }
  const button = picker(form);
  const power = page.getByRole('menuitem', { name: /^(?:パワー|Power)$/i });
  await humanClick(button, options);
  try {
    // The menu item handles the arrow keys; the nested slider reports the current step.
    const slider = power.locator('[role="slider"][aria-valuemin="0"]');
    const current = await slider.getAttribute('aria-valuenow', options);
    if (!current || !/^\d+$/.test(current)) throw new Error('Cannot determine the current reasoning level.');
    await pause(110, 240, options.signal);
    for (let step = Number(current); step > 0; step--) {
      await humanPress(power, 'ArrowLeft', options);
      await power.locator(`[role="slider"][aria-valuenow="${step - 1}"]`).waitFor({ state: 'attached', ...options });
      if (step > 1) await pause(110, 240, options.signal);
    }
    await pause(110, 240, options.signal);
  } finally {
    await humanPress(page.keyboard, 'Escape', options);
  }
  await power.waitFor({ state: 'hidden', ...options });
  await button.filter({ hasText: instant }).waitFor({ state: 'visible', ...options });
}
