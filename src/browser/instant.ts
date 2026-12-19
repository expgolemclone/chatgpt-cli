import type { Locator, Page } from 'playwright';
import { humanClick, humanPress, pause } from './human.ts';

const instant = /^(?:(?:GPT[-‑ ]?)?\d+(?:\.\d+)?(?:\s+[A-Za-z]+)?\s*)?(?:即時|Instant)$/i;

function picker(form: Locator): Locator {
  return form.getByRole('button', { name: /^(?:(?:ChatGPT )?モデルを選択|Select (?:ChatGPT )?model)(?:, .+)?$/i })
    .filter({ visible: true });
}

export async function isInstant(form: Locator): Promise<boolean> {
  const button = picker(form);
  return await button.isVisible() && instant.test((await button.innerText()).trim());
}

export async function selectInstant(page: Page, form: Locator, options: { timeout: number; signal?: AbortSignal }): Promise<void> {
  if (await isInstant(form)) return;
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
