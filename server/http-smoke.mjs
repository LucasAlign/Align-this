import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, ['server/index.js'], {
  env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ALIGN_DATABASE: ':memory:', BRAVE_SEARCH_API_KEY: '', ALIGN_USER: 'owner', ALIGN_PASSWORD: 'smoke-password', ALIGN_PUBLIC_URL: '' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
try {
  let output = '';
  while (!/listening on/.test(output)) output += (await once(child.stdout, 'data'))[0];
  const base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base, 'The server should announce its bound port.');
  const ownerAuth = { Authorization: 'Basic ' + Buffer.from('owner:smoke-password').toString('base64') };
  async function json(path, method = 'GET', body, auth = ownerAuth) {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(body) });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  const org = await json('/api/organizations', 'POST', { name: 'Smoke Test', type: 'Church', focus: 'Fatherhood', scope: 'Local', state: 'NC', app: 'steward', status: 'partnering' });
  const task = await json('/api/organizations/' + org.id + '/tasks', 'POST', { title: 'Call back', priority: 'medium', status: 'open', app: 'steward' });
  await json('/api/organizations/' + org.id + '/tasks/' + task.id, 'PUT', { status: 'completed' });
  const snapshot = await json('/api');
  assert.equal(snapshot.organizations[0].campaigns.steward.history[0].partnering, true);
  await json('/api/organizations/' + org.id + '/campaigns/wraparound', 'PUT', { status: 'potential' });
  assert.equal((await json('/api')).organizations[0].campaigns.wraparound.status, 'potential');
  await json('/api/apps/wraparound', 'PUT', { name: 'Wrap' });
  await json('/api/apps/wraparound', 'DELETE', { confirm: 'Wrap' });
  assert.deepEqual((await json('/api')).apps.map(app => app.id), ['steward', 'sbra-collab']);
  assert.equal(snapshot.entries[0].status, 'completed');
  for (const path of ['/', '/app.js', '/map.js', '/style.css', '/us-states.json']) assert.ok((await fetch(base + path, { headers: ownerAuth })).ok);

  // Owner invites a member, who sets a password from the link and signs in.
  assert.equal((await fetch(base + '/api')).status, 401);
  const invite = await json('/api/users', 'POST', { name: 'James', email: 'James@Example.com' });
  assert.equal(invite.user.email, 'james@example.com');
  const link = new URL(invite.link);
  assert.equal((await fetch(base + link.pathname + link.search)).status, 200);
  const form = (fields, path) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
  assert.equal((await form({ token: link.searchParams.get('token'), password: 'short', confirm: 'short' }, '/invite')).status, 400);
  const accepted = await form({ token: link.searchParams.get('token'), password: 'a-long-password', confirm: 'a-long-password' }, '/invite');
  assert.equal(accepted.status, 303);
  const cookie = { Cookie: accepted.headers.get('set-cookie').split(';')[0] };
  const memberView = await json('/api', 'GET', undefined, cookie);
  assert.deepEqual(memberView.me, { name: 'James', email: 'james@example.com', role: 'member' });
  assert.equal((await fetch(base + '/api/users', { headers: cookie })).status, 403);
  assert.equal((await fetch(base + link.pathname + link.search)).status, 410, 'An invite link works once.');
  assert.equal((await form({ user: 'JAMES@example.com', password: 'wrong-password' }, '/login')).status, 401);
  const signedIn = await form({ user: 'JAMES@example.com', password: 'a-long-password' }, '/login');
  assert.equal(signedIn.status, 303);
  await json('/api/users/' + invite.user.id, 'DELETE', {});
  assert.equal((await fetch(base + '/api', { headers: cookie })).status, 401, 'Removing a member signs them out.');
  console.log('HTTP workflow, asset and invite smoke checks passed.');
} finally {
  child.kill();
}
