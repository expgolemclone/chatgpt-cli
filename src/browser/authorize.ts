import { checkAccessCooldown } from './access.ts';
import { emailPattern } from './account.ts';
import { openProfile } from './chromium.ts';
import { assertIdentity, listProfiles } from './profiles.ts';
import { isProfileRunning } from './processes.ts';
import { tryAcquirePathLock } from '../storage/lock.ts';
import { verifySingleLogin } from '../usage/collect.ts';

// Only Pi's browser OAuth flows. Never accept general URLs, browser args or directory paths.
function authorizationUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error();
  const url = new URL(value);
  const params = url.searchParams;
  const openai = url.pathname === '/api/accounts/authorize';
  if (url.origin !== 'https://auth.openai.com' || url.username || url.password || url.hash ||
      (!openai && url.pathname !== '/oauth/authorize') ||
      params.get('redirect_uri') !== (openai ? 'http://127.0.0.1:1455/auth/callback' : 'http://localhost:1455/auth/callback') ||
      params.get('response_type') !== 'code' || params.get('code_challenge_method') !== 'S256' ||
      params.get('client_id') !== (openai ? 'dynamic_agent_client' : 'app_EMoamEEZ73f0CkXaXp7hrann') ||
      !params.get('state') || !params.get('code_challenge') ||
      new Set(params.keys()).size !== params.size) throw new Error();
  return url.href;
}

export async function authorizeProfile(root: string) {
  let id: string, name: string, url: string;
  try {
    if (process.stdin.isTTY) throw new Error();
    let input = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) {
      input += chunk;
      if (input.length > 16384) throw new Error();
    }
    const request = JSON.parse(input);
    if (typeof request.name !== 'string' || !emailPattern.test(request.name) ||
        typeof request.id !== 'string' || !/^[0-9a-f]{32}$/.test(request.id)) throw new Error();
    id = request.id;
    name = request.name;
    url = authorizationUrl(request.url);
  } catch {
    throw new Error('Expected a dedicated profile and OpenAI authorization request on stdin.');
  }
  const profile = listProfiles(root).find(p => p.id === id && p.name === name);
  if (!profile) throw new Error('Profile changed. Check the selected login.');
  const release = await tryAcquirePathLock(profile.path);
  if (!release) throw new Error('Profile in use.');
  try {
    checkAccessCooldown(root);
    assertIdentity(profile);
    if (isProfileRunning(profile)) throw new Error('Profile already open.');
    // A directory name or a previous usage report cannot prove who is signed in now.
    if (!await verifySingleLogin(profile, name)) throw new Error('Could not verify a single matching ChatGPT login.');
    checkAccessCooldown(root);
    if (isProfileRunning(profile)) throw new Error('Profile already open.');
    await openProfile(profile, url);
  } finally {
    await release();
  }
}
