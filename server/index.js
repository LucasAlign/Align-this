import { createServer } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { openStore } from './store.js';
import { openMirror } from './postgres.js';
import { openAccounts, INVITE_DAYS, MIN_PASSWORD } from './accounts.js';
import { scheduleDiscovery } from './discovery.js';

// A published Replit app must listen on all interfaces.
const host = process.env.HOST || (process.env.REPLIT_DEPLOYMENT ? '0.0.0.0' : '127.0.0.1');
const user = process.env.ALIGN_USER?.trim() || '';
const password = process.env.ALIGN_PASSWORD?.trim() || '';
const credentials = user && password ? Buffer.from(`${user}:${password}`).toString('base64') : '';
if (!credentials && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
  throw new Error('Set ALIGN_USER and ALIGN_PASSWORD before binding to a shared interface.');
}
// ALIGN_USER is the workspace owner, who can invite team members. Changing
// ALIGN_PASSWORD signs the owner out everywhere.
const ownerStamp = credentials ? createHmac('sha256', password).update(`align-owner:${user}`).digest('hex') : '';
const owner = { id: 'owner', name: user || 'Owner', email: '', role: 'owner' };
const useSwan = process.env.DISCOVERY_SOURCE === 'swan';
const discoveryEnabled = useSwan || Boolean(process.env.BRAVE_SEARCH_API_KEY);
const hour = Number(process.env.DISCOVERY_HOUR ?? 6);
if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('DISCOVERY_HOUR must be 0–23.');
const filename = process.env.ALIGN_DATABASE === ':memory:' ? ':memory:' : resolve(process.env.ALIGN_DATABASE || 'data/align.sqlite');
// With DATABASE_URL (Replit's PostgreSQL, for example) the workspace lives in
// PostgreSQL; otherwise in the SQLite file. See server/postgres.js.
const databaseUrl = process.env.DATABASE_URL?.trim();
let mirror = null;
if (databaseUrl) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 3, idleTimeoutMillis: 30_000 });
  pool.on('error', error => console.error(`PostgreSQL connection error: ${error.message}`));
  mirror = await openMirror({ pool, seedFile: filename });
} else if (process.env.REPLIT_DEPLOYMENT) {
  // A published Replit app's files are reset on every restart and publish, so
  // a SQLite file there loses everything. Refuse to start rather than lose work.
  throw new Error('DATABASE_URL is not set. A published Replit app needs its PostgreSQL database: without it, everything saved is lost when the app restarts. Add a database from the Database tool and publish again.');
} else if (filename !== ':memory:') {
  mkdirSync(dirname(filename), { recursive: true });
}
const store = openStore(mirror ? mirror.db : filename);
const accounts = openAccounts(store.db);
if (mirror) await mirror.flush();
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
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
function currentUser(request) {
  if (!credentials) return owner;
  if (same(request.headers.authorization || '', `Basic ${credentials}`)) return owner;
  const session = accounts.session(cookies(request).align_session);
  if (!session) return null;
  if (session.userId === owner.id) return session.stamp === ownerStamp ? owner : null;
  return accounts.get(session.userId);
}
// Behind HTTPS (Replit, a reverse proxy) the cookie must also work when the app is framed by a preview pane.
const sessionCookie = (request, value, maxAge) => `align_session=${value}; Path=/; HttpOnly; Max-Age=${maxAge}; `
  + (request.headers['x-forwarded-proto'] === 'https' ? 'Secure; SameSite=None; Partitioned' : 'SameSite=Strict');
const signIn = (request, response, userId, stamp) => response.writeHead(303, {
  'Set-Cookie': sessionCookie(request, accounts.startSession(userId, stamp), 60 * 60 * 24 * 30), Location: '/',
}).end();
// Replit's workspace preview has its own database, separate from the published
// app's, so an invite or reset link made there would never work on the
// published site. Those links are only made by the published app.
const workspacePreview = Boolean(process.env.REPLIT_DEV_DOMAIN) && !process.env.REPLIT_DEPLOYMENT;
const publicUrl = process.env.ALIGN_PUBLIC_URL?.trim().replace(/\/+$/, '') || '';
const linksElsewhere = `Make invite and password reset links on the published site${publicUrl ? ` (${publicUrl})` : ''}, not in the workspace preview. The preview has its own database, so a link made here would not work on the published site.`;
// Invite links use the published address: ALIGN_PUBLIC_URL if set, otherwise
// the address the published site was opened at.
function baseUrl(request) {
  if (publicUrl) return publicUrl;
  const hostHeader = /^[a-z0-9.\-:[\]]+$/i.test(request.headers.host || '') ? request.headers.host : `localhost:${server.address().port}`;
  return `${request.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${hostHeader}`;
}
// Slow down password guessing: 10 failures per address and per email in 15 minutes.
const failures = new Map();
const blocked = keys => keys.some(key => (failures.get(key) || []).filter(time => time > Date.now() - 15 * 60_000).length >= 10);
const fail = keys => keys.forEach(key => failures.set(key, [...(failures.get(key) || []).filter(time => time > Date.now() - 15 * 60_000), Date.now()]));
const page = (title, content) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Align-this</title><link rel="stylesheet" href="/style.css"></head><body><main>${content}</main></body></html>`;
const loginPage = (error = '', email = '') => page('Sign in', `<form class="panel login" method="post" action="/login">
<h1>Sign in</h1><p>Use the email you were invited with, or the owner's username.</p>
<label>Email or username<input name="user" autocomplete="username" value="${escapeHtml(email)}" required autofocus></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<p class="error" role="alert">${escapeHtml(error)}</p><button class="primary">Sign in</button>
<p class="hint">Forgot your password? Ask the workspace owner for a new invite link.</p></form>`);
const invitePage = (member, token, error = '') => member
  ? page('Set your password', `<form class="panel login" method="post" action="/invite">
<h1>Welcome, ${escapeHtml(member.name)}</h1><p>${member.status === 'active' ? 'Choose a new password' : 'Choose a password'} for <strong>${escapeHtml(member.email)}</strong>. You'll use it with this email to sign in to Align-this.</p>
<input type="hidden" name="token" value="${escapeHtml(token)}"><input type="email" name="email" value="${escapeHtml(member.email)}" autocomplete="username" hidden>
<label>Password<input name="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD}" required autofocus></label>
<label>Confirm password<input name="confirm" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD}" required></label>
<p class="hint">At least ${MIN_PASSWORD} characters.</p>
<p class="error" role="alert">${escapeHtml(error)}</p><button class="primary">Set password and sign in</button></form>`)
  : page('Invite expired', `<div class="panel login"><h1>This link has expired</h1>
<p>Invite links work once and expire after ${INVITE_DAYS} days. Ask the workspace owner to send you a new one.</p><a class="button" href="/">Go to sign in</a></div>`);

const server = createServer(async (request, response) => {
  if (mirror) {
    // Save this request's changes to PostgreSQL before answering it.
    const end = response.end.bind(response);
    response.end = (...args) => {
      mirror.flush().catch(() => {}).finally(() => end(...args));
      return response;
    };
    // Another copy of the server (Replit Autoscale runs several) may have saved changes.
    await mirror.sync().catch(error => console.error(`Could not read changes from PostgreSQL: ${error.message}`));
  }
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', `default-src 'self'; frame-ancestors ${frameAncestors}; base-uri 'none'; form-action 'self'`);
  response.setHeader('Referrer-Policy', 'no-referrer');
  const url = new URL(request.url, 'http://localhost');
  const path = url.pathname;
  const sameSite = request.headers['sec-fetch-site'] !== 'cross-site';
  if (path === '/invite' && request.method === 'GET') {
    const token = url.searchParams.get('token') || '';
    const member = accounts.inviteFor(token);
    response.writeHead(member ? 200 : 410, { 'Content-Type': 'text/html; charset=utf-8' }).end(invitePage(member, token));
    return;
  }
  if (path === '/invite' && request.method === 'POST' && sameSite) {
    const form = new URLSearchParams(await text(request));
    const token = form.get('token') || '';
    const member = accounts.inviteFor(token);
    try {
      if (member && form.get('password') !== form.get('confirm')) throw new Error("The passwords didn't match.");
      const activated = accounts.acceptInvite(token, form.get('password'));
      console.log(`${activated.email} set a password.`);
      signIn(request, response, activated.id);
    } catch (error) {
      response.writeHead(member ? 400 : 410, { 'Content-Type': 'text/html; charset=utf-8' }).end(invitePage(member, token, error.message));
    }
    return;
  }
  const me = currentUser(request);
  if (!me) {
    if (path === '/style.css' && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(await readFile(new URL('../public/style.css', import.meta.url)));
      return;
    }
    if (path === '/login' && request.method === 'POST' && sameSite) {
      const form = new URLSearchParams(await text(request));
      const name = form.get('user')?.trim() || '';
      const keys = [`ip:${request.socket.remoteAddress}`, `user:${name.toLowerCase()}`];
      if (blocked(keys)) {
        response.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage('Too many attempts. Wait 15 minutes and try again.', name));
        return;
      }
      if (same(name, user) & same(form.get('password')?.trim() || '', password)) return signIn(request, response, owner.id, ownerStamp);
      const member = accounts.verify(name, form.get('password'));
      if (member) return signIn(request, response, member.id);
      fail(keys);
      console.log(`Sign-in failed for "${name}".`);
      response.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage('That email or username and password did not match.', name));
      return;
    }
    if (path.startsWith('/api')) {
      response.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Sign in again to continue.' }));
      return;
    }
    response.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage());
    return;
  }
  if (path === '/logout' && request.method === 'POST' && sameSite) {
    accounts.endSession(cookies(request).align_session);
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
    const ownerOnly = () => {
      if (me.role !== 'owner') throw Object.assign(new Error('Only the workspace owner can manage the team.'), { status: 403 });
    };
    const linksHere = () => {
      if (workspacePreview) throw Object.assign(new Error(linksElsewhere), { status: 409 });
    };
    const withLink = ({ user: member, token }) => ({ user: member, link: `${baseUrl(request)}/invite?token=${token}`, expiresInDays: INVITE_DAYS });
    if (path === '/api/users' && method === 'GET') {
      ownerOnly();
      return json(200, accounts.list());
    }
    // Everything in the workspace except accounts and sign-ins, as one JSON file.
    if (path === '/api/backup' && method === 'GET') {
      ownerOnly();
      const tables = ['apps', 'organizations', 'entries', 'candidates', 'discovery_runs'];
      const backup = { savedAt: new Date().toISOString(), tables: Object.fromEntries(tables.map(name => [name, store.db.prepare(`SELECT * FROM ${name}`).all()])) };
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="align-this-backup-${backup.savedAt.slice(0, 10)}.json"` }).end(JSON.stringify(backup));
      return;
    }
    if (path === '/api' && method === 'GET') return json(200, { ...store.snapshot(), me: { name: me.name, email: me.email, role: me.role }, linksElsewhere: workspacePreview ? linksElsewhere : '', discoveryEnabled, discoverySource: useSwan ? "swan" : "brave", braveConfigured: Boolean(process.env.BRAVE_SEARCH_API_KEY), discoveryHour: hour });
    if (!['POST', 'PUT', 'DELETE'].includes(method) || !path.startsWith('/api/')) return json(404, { error: 'Not found.' });
    if (request.headers['sec-fetch-site'] === 'cross-site' || !/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) {
      return json(415, { error: 'Use a same-origin JSON request.' });
    }
    const input = (await body(request)) ?? {};
    if (path === '/api/organizations' && method === 'POST') return json(201, store.organization(input));
    if (path === '/api/import' && method === 'POST' && Array.isArray(input?.rows) && input.rows.length <= 1000) return json(201, store.importOrganizations(input.rows, input.app));
    if (path === '/api/apps' && method === 'POST') return json(201, store.addApp(input));
    if (path === '/api/users' && method === 'POST') {
      ownerOnly();
      linksHere();
      return json(201, withLink(accounts.invite(input)));
    }
    const [, , resource, id, section, entryId, ...extra] = path.split('/');
    if (extra.length) return json(404, { error: 'Not found.' });
    if (resource === 'users' && id && section === 'invite' && !entryId && method === 'POST') {
      ownerOnly();
      linksHere();
      return json(200, withLink(accounts.reinvite(id)));
    }
    if (resource === 'users' && id && !section && method === 'DELETE') {
      ownerOnly();
      accounts.remove(id);
      return json(200, { ok: true });
    }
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
    return json(error.status || 400, { error: error.message });
  }
});
server.listen(Number(process.env.PORT || 3000), host, () => {
  console.log(`Align-this listening on http://${host}:${server.address().port}`);
  const workspace = store.snapshot();
  console.log(`Workspace: ${workspace.organizations.length} organizations, ${workspace.entries.length} notes, contacts and tasks.`);
  console.log(credentials ? `Sign-in required: owner username "${user}", ${accounts.list().filter(item => item.status === 'active').length} team member(s) with passwords.` : 'Sign-in disabled (local only).');
});

// Save anything still queued before the process stops (a redeploy, for example).
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    if (mirror?.pending()) await mirror.flush().catch(() => {});
    process.exit(0);
  });
}

scheduleDiscovery(store, process.env.BRAVE_SEARCH_API_KEY, hour, useSwan, async () => {
  // Check what other copies saved first, so two copies don't run the same day's discovery.
  if (mirror) await mirror.sync();
});
