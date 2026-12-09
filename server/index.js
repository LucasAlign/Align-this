import { createServer } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { openStore } from './store.js';
import { scheduleDiscovery } from './discovery.js';

const host = process.env.HOST || '127.0.0.1';
const user = process.env.ALIGN_USER?.trim() || '';
const password = process.env.ALIGN_PASSWORD?.trim() || '';
const credentials = user && password ? Buffer.from(`${user}:${password}`).toString('base64') : '';
if (!credentials && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
  throw new Error('Set ALIGN_USER and ALIGN_PASSWORD before binding to a shared interface.');
}
// The session cookie is derived from the credentials, so changing the password signs everyone out.
const session = credentials ? createHmac('sha256', password).update(`align-session:${user}`).digest('hex') : '';
const useSwan = process.env.DISCOVERY_SOURCE === 'swan';
const discoveryEnabled = useSwan || Boolean(process.env.BRAVE_SEARCH_API_KEY);
const hour = Number(process.env.DISCOVERY_HOUR ?? 6);
if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('DISCOVERY_HOUR must be 0–23.');
const filename = process.env.ALIGN_DATABASE === ':memory:' ? ':memory:' : resolve(process.env.ALIGN_DATABASE || 'data/align.sqlite');
if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
const store = openStore(filename);
const frameAncestors = process.env.ALIGN_FRAME_ANCESTORS?.trim() || "'none'";
if (/[;,\r\n]/.test(frameAncestors)) throw new Error('ALIGN_FRAME_ANCESTORS must be a space-separated source list.');
const digest = value => createHash('sha256').update(value).digest();
const assets = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['public/style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['src/app.js', 'text/javascript; charset=utf-8']],
  ['/model.js', ['src/model.js', 'text/javascript; charset=utf-8']],
  ['/engage-labels.js', ['src/engage-labels.js', 'text/javascript; charset=utf-8']],
  ['/engage-suggestions.js', ['src/engage-suggestions.js', 'text/javascript; charset=utf-8']],
  ['/map.js', ['src/map.js', 'text/javascript; charset=utf-8']],
  ['/csv.js', ['src/csv.js', 'text/javascript; charset=utf-8']],
  ['/fireworks.js', ['src/fireworks.js', 'text/javascript; charset=utf-8']],
  ['/score.js', ['src/score.js', 'text/javascript; charset=utf-8']],
  ['/us-states.json', ['public/us-states.json', 'application/json']],
]);

async function text(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2_000_000) throw new Error('The request is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}
const body = async request => {
  const raw = await text(request);
  return raw ? JSON.parse(raw) : null;
};

const same = (a, b) => timingSafeEqual(digest(a), digest(b));
const cookies = request => Object.fromEntries((request.headers.cookie || '').split(';').map(part => part.trim().split('=')));
const signedIn = request => same(request.headers.authorization || '', `Basic ${credentials}`) || same(cookies(request).align_session || '', session);
// Behind HTTPS (Replit, a reverse proxy) the cookie must also work when the app is framed by a preview pane.
const sessionCookie = (request, value, maxAge) => `align_session=${value}; Path=/; HttpOnly; Max-Age=${maxAge}; `
  + (request.headers['x-forwarded-proto'] === 'https' ? 'Secure; SameSite=None; Partitioned' : 'SameSite=Strict');
const loginPage = (error = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Align-this</title><link rel="stylesheet" href="/style.css"></head><body><main><form class="panel login" method="post" action="/login">
<h1>Sign in</h1><p>Use the workspace login set in ALIGN_USER and ALIGN_PASSWORD.</p>
<label>Username<input name="user" autocomplete="username" required autofocus></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<p class="error" role="alert">${error}</p><button class="primary">Sign in</button></form></main></body></html>`;

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', `default-src 'self'; frame-ancestors ${frameAncestors}; base-uri 'none'; form-action 'self'`);
  const path = new URL(request.url, 'http://localhost').pathname;
  if (credentials && !signedIn(request)) {
    if (path === '/style.css' && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(await readFile(new URL('../public/style.css', import.meta.url)));
      return;
    }
    if (path === '/login' && request.method === 'POST' && request.headers['sec-fetch-site'] !== 'cross-site') {
      const form = new URLSearchParams(await text(request));
      if (same(form.get('user')?.trim() || '', user) & same(form.get('password')?.trim() || '', password)) {
        response.writeHead(303, { 'Set-Cookie': sessionCookie(request, session, 60 * 60 * 24 * 30), Location: '/' }).end();
        return;
      }
      console.log(`Sign-in failed for user "${form.get('user') || ''}".`);
      response.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage('That username and password did not match.'));
      return;
    }
    if (path.startsWith('/api')) {
      response.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Sign in again to continue.' }));
      return;
    }
    response.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage());
    return;
  }
  if (path === '/logout' && request.method === 'POST') {
    response.writeHead(303, { 'Set-Cookie': sessionCookie(request, '', 0), Location: '/' }).end();
    return;
  }
  const json = (code, data) => response.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  const method = request.method;
  try {
    if (method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      const data = await readFile(new URL(`../${file}`, import.meta.url));
      response.writeHead(200, { 'Content-Type': type }).end(data);
      return;
    }
    if (path === '/api' && method === 'GET') return json(200, { ...store.snapshot(), discoveryEnabled, discoverySource: useSwan ? "swan" : "brave", braveConfigured: Boolean(process.env.BRAVE_SEARCH_API_KEY), discoveryHour: hour });
    if (!['POST', 'PUT', 'DELETE'].includes(method) || !path.startsWith('/api/')) return json(404, { error: 'Not found.' });
    if (request.headers['sec-fetch-site'] === 'cross-site' || !/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) {
      return json(415, { error: 'Use a same-origin JSON request.' });
    }
    const input = (await body(request)) ?? {};
    if (path === '/api/organizations' && method === 'POST') return json(201, store.organization(input));
    if (path === '/api/import' && method === 'POST' && Array.isArray(input?.rows) && input.rows.length <= 1000) return json(201, store.importOrganizations(input.rows, input.app));
    if (path === '/api/apps' && method === 'POST') return json(201, store.addApp(input));
    const [, , resource, id, section, entryId, ...extra] = path.split('/');
    if (extra.length) return json(404, { error: 'Not found.' });
    if (resource === 'apps' && id && !section && method === 'PUT') return json(200, store.updateApp(id, input));
    if (resource === 'apps' && id && !section && method === 'DELETE') return json(200, store.deleteApp(id, input));
    if (resource === 'organizations' && id && section === 'campaigns' && entryId) {
      if (method === 'PUT') return json(200, store.campaign(id, entryId, input));
      if (method === 'DELETE') return json(200, store.removeCampaign(id, entryId));
    }
    if (resource === 'organizations' && id) {
      if (!section && method === 'PUT') return json(200, store.organization(input, id));
      if (section && !entryId && method === 'POST') return json(201, store.entry(id, section, input));
      if (entryId && method === 'PUT') return json(200, store.entry(id, section, input, entryId));
      if (entryId && method === 'DELETE') return json(200, { deleted: store.deleteEntry(id, section, entryId).changes });
    }
    if (resource === 'candidates' && id && !section && method === 'POST' && ['approve', 'dismiss'].includes(input.action)) {
      store.resolveCandidate(id, input.action, input);
      return json(200, { ok: true });
    }
    return json(404, { error: 'Not found.' });
  } catch (error) {
    return json(400, { error: error.message });
  }
});
server.listen(Number(process.env.PORT || 3000), host, () => {
  console.log(`Align-this listening on http://${host}:${server.address().port}`);
  console.log(credentials ? `Sign-in required: username "${user}".` : 'Sign-in disabled (local only).');
});

scheduleDiscovery(store, process.env.BRAVE_SEARCH_API_KEY, hour, useSwan);
