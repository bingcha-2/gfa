/** Single-account OAuth check against an already-open local AdsPower profile. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const help = `Usage: pnpm google:tokens:local [--inspect] [--wait-ms 180000]

Reads .env, overridden by .env.local. Requires ADSPOWER_HOST, ADSPOWER_API_KEY,
GOOGLE_RT_TEST_PROFILE_ID and GOOGLE_RT_TEST_EMAIL. Open the selected profile
manually first. --inspect checks the connection without starting Google auth.

GOOGLE_RT_LOCAL_PROFILE=antigravity (default): existing project desktop client,
with only openid/email/profile permissions. This does not grant OAuthLogin or
payment permissions. GOOGLE_RT_LOCAL_PROFILE=custom uses GOOGLE_TOKEN_CLIENT_ID,
GOOGLE_TOKEN_CLIENT_SECRET, GOOGLE_TOKEN_REDIRECT_URI and GOOGLE_TOKEN_SCOPES.

Complete Google's consent in the new browser tab. Verified AK/RT files are saved
under ignored data/google-token-exports/. Existing browser sessions stay open.`;

function options(args) {
  const result = { inspect: false, waitMs: 180000 };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--inspect') result.inspect = true;
    else if (args[i] === '--wait-ms') result.waitMs = Number(args[++i]);
    else throw new Error('Unknown option. Use --help.');
  }
  if (!Number.isInteger(result.waitMs) || result.waitMs < 1000 || result.waitMs > 300000) throw new Error('--wait-ms must be an integer between 1000 and 300000');
  return result;
}

let page;
let secrets = [];
function safeError(error) {
  let value = String(error?.message || error);
  for (const secret of secrets) if (secret) value = value.split(secret).join('[REDACTED]');
  return value.replace(/https?:\/\/\S+/g, '[URL]').replace(/1\/\/[\w-]+|ya29\.[\w.-]+/g, '[TOKEN]').slice(0, 400);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) { console.log(help); return; }
  const { inspect, waitMs } = options(args);
  const req = createRequire(path.join(root, 'apps/worker/package.json'));
  const dotenv = req('dotenv');
  const env = {};
  for (const name of ['.env', '.env.local']) {
    const filename = path.join(root, name);
    if (fs.existsSync(filename)) Object.assign(env, dotenv.parse(fs.readFileSync(filename)));
  }
  const apiKey = env.ADSPOWER_API_KEY?.trim();
  secrets = [apiKey];
  const base = new URL(env.ADSPOWER_HOST || 'http://127.0.0.1:50325');
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) || base.username || base.password || base.search || base.hash) throw new Error('ADSPOWER_HOST must be a local HTTP address');
  const profileId = env.GOOGLE_RT_TEST_PROFILE_ID?.trim();
  const email = (env.GOOGLE_RT_TEST_EMAIL || '').trim().toLowerCase();
  if (!apiKey || !profileId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Fill the local AdsPower key, explicit profile ID and test email in .env.local');

  // local-active is usable for manually opened profiles even when listing all
  // saved profiles is unavailable on the AdsPower subscription.
  const activeUrl = new URL('/api/v1/browser/local-active', base);
  activeUrl.searchParams.set('api_key', apiKey);
  const response = await fetch(activeUrl, { headers: { Authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(10000) });
  const active = await response.json();
  if (!response.ok || active.code !== 0) throw new Error(`AdsPower connection failed (HTTP ${response.status}, code ${active.code})`);
  const selected = active.data?.list?.find(item => item.user_id === profileId);
  if (!selected?.ws?.puppeteer) throw new Error('Manually open the configured test profile in local AdsPower first');
  const browser = await req('playwright').chromium.connectOverCDP(selected.ws.puppeteer, { timeout: 15000 });
  const context = browser.contexts()[0];
  if (!context) throw new Error('No browser context available');
  console.log(JSON.stringify({ stage: 'connected', profileId, manuallyOpened: true }));
  if (inspect) return;

  let shared;
  try { shared = req('@gfa/shared'); } catch { throw new Error('Build @gfa/shared before running this command'); }
  const profile = env.GOOGLE_RT_LOCAL_PROFILE || 'antigravity';
  let config;
  if (profile === 'antigravity') {
    for (const key of ['ROSETTA_CLIENT_ID', 'ROSETTA_CLIENT_SECRET']) if (env[key]) process.env[key] = env[key];
    let credentials;
    try { credentials = req(path.join(root, 'apps/server/dist/leasing/rosetta/google-api.js')).resolveOAuthCredentials(); }
    catch { throw new Error('Build @gfa/server before using the existing Antigravity client'); }
    config = { profile, ...credentials, redirectUri: 'http://127.0.0.1:19876/oauth-callback', scope: 'openid email profile' };
  } else if (profile === 'custom') {
    config = {
      profile, clientId: env.GOOGLE_TOKEN_CLIENT_ID?.trim(), clientSecret: env.GOOGLE_TOKEN_CLIENT_SECRET?.trim(),
      redirectUri: env.GOOGLE_TOKEN_REDIRECT_URI?.trim() || 'http://127.0.0.1:19876/oauth-callback',
      scope: [...new Set(['openid', 'email', 'profile', ...(env.GOOGLE_TOKEN_SCOPES || '').split(/\s+/).filter(Boolean)])].join(' '),
    };
  } else throw new Error('GOOGLE_RT_LOCAL_PROFILE must be antigravity or custom');
  secrets.push(config.clientSecret);
  if (!config.clientId) throw new Error('OAuth client ID is required');
  const redirect = new URL(config.redirectUri);
  if (redirect.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(redirect.hostname) || redirect.username || redirect.password || redirect.search || redirect.hash) throw new Error('OAuth redirect must be an HTTP loopback address without query or fragment');
  const state = shared.googleOAuthRandom();
  const verifier = shared.googleOAuthRandom();
  let code, callbackError;
  page = await context.newPage();
  await page.route(url => url.origin === redirect.origin && url.pathname === redirect.pathname, async route => {
    if (!route.request().isNavigationRequest() || route.request().frame() !== page.mainFrame()) { await route.abort(); return; }
    const callback = new URL(route.request().url());
    if (callback.searchParams.getAll('state').length !== 1 || callback.searchParams.get('state') !== state) callbackError = 'OAuth state mismatch';
    else if (callback.searchParams.has('error')) callbackError = 'Google rejected or cancelled authorization';
    else if (callback.searchParams.getAll('code').length === 1 && callback.searchParams.get('code')) code = callback.searchParams.get('code');
    else callbackError = 'Google returned no authorization code';
    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" }, body: '<!doctype html><meta charset="utf-8"><title>GFA OAuth</title><p>Google 已返回授权结果，正在本机验证。</p>' });
  });
  const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authorization.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code', scope: config.scope, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state, code_challenge: await shared.googleOAuthChallenge(verifier), code_challenge_method: 'S256', login_hint: email });
  console.log(JSON.stringify({ stage: 'complete_google_consent', profile, requestedScope: config.scope, waitSeconds: waitMs / 1000, loginCompatibility: 'not_tested', paymentCompatibility: 'not_tested' }));
  const deadline = Date.now() + waitMs;
  await page.goto(authorization.href, { waitUntil: 'domcontentloaded', timeout: Math.min(waitMs, 45000) }).catch(() => {});
  while (!code && !callbackError && Date.now() < deadline) {
    if (page.isClosed()) throw new Error('Authorization tab was closed');
    let current;
    try { current = new URL(page.url()); } catch {}
    if (current?.origin === 'https://accounts.google.com' && /\/signin\/oauth\/error/.test(current.pathname)) {
      const errors = await page.evaluate(() => [...new Set((document.body.innerText || '').match(/invalid_scope|invalid_request|unauthorized_client|deleted_client|access_denied|redirect_uri_mismatch|org_internal/g) || [])]);
      throw new Error(`Google rejected authorization${errors.length ? ': ' + errors.join(', ') : ''}`);
    }
    await page.waitForTimeout(Math.min(500, Math.max(0, deadline - Date.now())));
  }
  if (callbackError) throw new Error(callbackError);
  if (!code) throw new Error('Google consent timed out; no token exported');
  const initial = await shared.requestGoogleToken(config, { code, codeVerifier: verifier }, email);
  code = undefined;
  if (!initial.refresh_token) throw new Error('Google returned no refresh token');
  const renewed = await shared.requestGoogleToken(config, { refreshToken: initial.refresh_token }, email);
  if (!renewed.refresh_token) throw new Error('Refresh verification returned no refresh token');
  const exportRoot = path.join(root, 'data/google-token-exports');
  fs.mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
  const directory = fs.mkdtempSync(path.join(exportRoot, 'google-oauth-'));
  const rtPath = path.join(directory, 'refresh-tokens.json');
  const pairPath = path.join(directory, 'token-pair.json');
  fs.writeFileSync(rtPath, JSON.stringify([{ email: renewed.email, refresh_token: renewed.refresh_token, aux_email: 'null' }], null, 2), { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(pairPath, JSON.stringify({ ...renewed, refresh_verified_at: Date.now(), login_status: 'not_tested', payment_status: 'not_tested' }, null, 2), { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ stage: 'verified', refreshVerified: true, actualScope: renewed.scope, rtPath, pairPath, accessTokenExpiresAt: renewed.expires_at, loginCompatibility: 'not_tested', paymentCompatibility: 'not_tested' }));
}

try { await main(); }
catch (error) { console.error(safeError(error)); process.exitCode = 1; }
finally {
  if (page) await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
  // Closing a CDP-connected Browser can close the user's remote browser. Exit
  // drops only this process's connection and leaves AdsPower/pages running.
  setTimeout(() => process.exit(process.exitCode || 0), 100);
}
