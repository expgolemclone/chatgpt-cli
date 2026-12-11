import type { BrowserContext } from 'playwright';
import { accountCheck, fixture, fixturePng } from './chat.ts';

function savedReply(text: string, mode: string): string {
  const bytes = Buffer.from(fixturePng, 'base64');
  if (mode === 'invalid') bytes[44] = bytes[44]! ^ 1; // Corrupt IDAT, keep the signature and IEND.
  const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<!doctype html><button>Download image</button><main data-talvt-turn-state="complete">
    <div data-user-message-bubble>${escape(mode === 'changed-reply' ? 'A different brief' : text)}</div>
    <div data-testid="generated-image-gallery">
      <button data-testid="generated-image-preview" onclick="document.querySelector('dialog').showModal()"><img alt="Generated image" src="data:image/png;base64,${fixturePng}"></button>
    </div></main>
    <dialog><a download="fixture.png" href="data:image/png;base64,${bytes.toString('base64')}">Download image</a></dialog>
    <script>fetch('/backend-api/me'); fetch('${accountCheck}');</script>`;
}

/** All page requests are local fixtures, including the download. No requests are forwarded. */
export async function serveImageFixture(context: BrowserContext, mode: string, submitted: (text: string) => void, origin = 'https://chatgpt.com'): Promise<void> {
  let identities = 0;
  let saved: string | undefined;
  const html = fixture(mode === 'invalid' ? 'image-invalid-download' : mode.startsWith('image-refs') ? mode : 'image-download');
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/backend-api/me') return route.fulfill({
      status: 200,
      json: { email: ++identities > 1 && mode === 'saved-switch' ? 'other@example.test' : 'plus@example.test' },
    });
    if (url.pathname === accountCheck) {
      return route.fulfill({ json: { accounts: { default: { account: {
        structure: 'personal', is_deactivated: false, plan_type: 'plus',
      } } } } });
    }
    if (url.pathname === '/backend-api/f/conversation' && request.method() === 'POST') {
      const body = request.postData() ?? '';
      submitted(body);
      saved = mode.startsWith('image-refs') ? JSON.parse(body).text : body;
      return route.fulfill({ status: 200, body: 'fixture' });
    }
    if (url.pathname === '/c/fixture-conversation' && request.isNavigationRequest() && request.method() === 'GET' && saved !== undefined) {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: savedReply(saved, mode) });
    }
    if (url.pathname === '/' && request.isNavigationRequest()) {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    }
    return route.abort();
  });
}
