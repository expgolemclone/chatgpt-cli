import { randomUUID } from 'node:crypto';
import type { Page, Route } from 'playwright';
import { availableForVisit } from './access.ts';
import { assertStandardUser, launchProfile } from './chromium.ts';
import { listProfiles, selectProfiles } from './profiles.ts';
import { planPages } from './topics.ts';
import { tryAcquirePathLock } from '../storage/lock.ts';

/** Allow just the planned document. Playwright's normal route.continue() would also follow unlisted redirects. */
export async function visitPages(page: Page, urls: string[], afterVisit?: () => Promise<void>): Promise<string[]> {
  const context = page.context();
  let pending: string | undefined;
  const onlyPlanned = async (route: Route) => {
    const request = route.request();
    if (request.url() !== pending || request.method() !== 'GET' || !request.isNavigationRequest() ||
        request.frame() !== page.mainFrame()) return route.abort('aborted');
    pending = undefined;
    const response = await route.fetch({ maxRedirects: 0, timeout: 12_000 }).catch(() => undefined);
    if (!response) return route.abort('aborted');
    try {
      const headers = response.headers();
      if (response.status() !== 200 || !/^text\/html(?:\s*;|$)/i.test(headers['content-type'] ?? '') ||
          /^attachment/i.test(headers['content-disposition'] ?? '')) return await route.abort('aborted');
      // Display the original HTML without running site scripts, loading third parties or submitting forms.
      await route.fulfill({ response, headers: { ...headers, 'content-security-policy': "default-src 'none'; sandbox" } });
    } finally {
      await response.dispose();
    }
  };

  const visited: string[] = [];
  await context.route('**/*', onlyPlanned);
  try {
    for (const url of urls) {
      pending = url;
      try {
        const response = await page.goto(url, { waitUntil: 'load', timeout: 15_000 });
        if (!pending && response?.ok() && page.url() === url) visited.push(url);
      } catch (error) {
        if (page.isClosed() || !(error instanceof Error) ||
            (error.name !== 'TimeoutError' && !error.message.includes('net::ERR_'))) throw error;
      }
      // Keep the network restriction active while the last article is still on screen.
      await afterVisit?.();
    }
    return visited;
  } finally {
    // The same tab must be able to load ChatGPT and submit requests after browsing.
    await context.unroute('**/*', onlyPlanned);
  }
}

export async function browse(root: string, name?: string, seed: string = randomUUID(), dryRun = false): Promise<void> {
  const profiles = listProfiles(root);
  const selected = selectProfiles(profiles, name);
  if (!selected.length) throw new Error('No dedicated profiles. Run chatgpt-cli login to create one.');
  const pagesById = planPages(profiles, seed);
  const plans = selected.map(profile => ({ profile, pages: pagesById.get(profile.id)! }));
  if (dryRun) {
    console.log(JSON.stringify({
      seed, profiles: plans.map(({ profile, pages }) => ({ name: profile.name, pages })),
    }, null, 2));
    return;
  }

  await assertStandardUser();
  console.log(`Browse seed: ${seed}`);
  let visited = 0, skipped = 0, failed = 0;
  for (const { profile, pages } of plans) {
    const release = await tryAcquirePathLock(profile.path);
    try {
      if (!release || !await availableForVisit(profile)) {
        skipped++;
        console.error(`${profile.name}: skipped because the profile is in use.`);
        continue;
      }
      const urls = pages.map(page => page.url);
      const browser = await launchProfile(profile);
      const loaded = await visitPages(browser.page, urls).finally(browser.close);
      visited += loaded.length;
      for (const url of urls) if (!loaded.includes(url)) console.error(`${profile.name}: skipped ${url}`);
      console.log(`${profile.name}: visited ${loaded.length}/${urls.length} pages.`);
      if (!loaded.length) failed++;
    } catch (error) {
      failed++;
      console.error(`${profile.name}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await release?.();
    }
  }
  console.log(`Browse complete. ${visited} pages visited, ${skipped} profiles skipped, ${failed} failed.`);
  if (failed) process.exitCode = 1;
}
