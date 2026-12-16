import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { openStore, DEFAULT_DISCOVERY } from './store.js';
import { countsAt, loadMap } from '../src/map.js';
import { today } from '../src/model.js';
import { parseCsv } from '../src/csv.js';
import { suggestFromInteractionNotes } from '../src/engage-suggestions.js';

const organization = { name: 'Example Family Support', type: 'Nonprofit', scope: 'Regional', state: 'PA' };
// The client shows one app at a time: each organization with that app's status and history.
const inApp = (snapshot, app) => snapshot.organizations.filter(org => org.campaigns[app]).map(org => ({ ...org, ...org.campaigns[app] }));

test('tracks partner entry, relocation, and exit without double-counting', () => {
  const store = openStore(':memory:');
  const partner = store.organization({ ...organization, app: 'steward', status: 'partnering' });
  assert.deepEqual(countsAt(inApp(store.snapshot(), 'steward'), today()), { PA: 1 });
  store.organization({ ...partner, state: 'OH' }, partner.id);
  assert.deepEqual(countsAt(inApp(store.snapshot(), 'steward'), today()), { OH: 1 });
  store.campaign(partner.id, 'steward', { status: 'potential' });
  assert.deepEqual(countsAt(inApp(store.snapshot(), 'steward'), today()), {});
  store.db.close();
});

test('keeps a separate status and history for each app', () => {
  const store = openStore(':memory:');
  assert.deepEqual(store.snapshot().apps.map(app => app.name), ['Steward', 'Wraparound', 'SBRA collab']);
  const org = store.organization({ ...organization, app: 'steward', status: 'partnering' });
  // Adding the same organization from another app reuses the record.
  const again = store.organization({ ...organization, app: 'wraparound', status: 'unreached' });
  assert.equal(again.id, org.id);
  assert.equal(store.snapshot().organizations.length, 1);
  assert.throws(() => store.organization({ ...organization, app: 'wraparound' }), /already exists/);
  assert.deepEqual(countsAt(inApp(store.snapshot(), 'steward'), today()), { PA: 1 });
  assert.deepEqual(countsAt(inApp(store.snapshot(), 'wraparound'), today()), {});
  assert.equal(inApp(store.snapshot(), 'sbra-collab').length, 0);
  assert.throws(() => store.organization({ ...organization, name: 'Other', app: 'nope' }), /Choose an app/);

  store.entry(org.id, 'contacts', { name: 'Pat Lee' });
  store.entry(org.id, 'notes', { text: 'Steward note', app: 'steward' });
  store.entry(org.id, 'notes', { text: 'Wraparound note', app: 'wraparound' });
  assert.throws(() => store.entry(org.id, 'notes', { text: 'x', app: 'sbra-collab' }), /Add this organization/);
  const contact = store.snapshot().entries.find(entry => entry.section === 'contacts');
  assert.equal(contact.app, undefined);

  assert.deepEqual(store.removeCampaign(org.id, 'wraparound'), { deleted: false });
  assert.deepEqual(store.snapshot().entries.map(entry => entry.text || entry.name).sort(), ['Pat Lee', 'Steward note']);
  assert.deepEqual(store.removeCampaign(org.id, 'steward'), { deleted: true });
  assert.equal(store.snapshot().organizations.length, 0);
  assert.equal(store.snapshot().entries.length, 0);

  const added = store.addApp({ name: 'Engage' });
  assert.equal(added.id, 'engage');
  assert.throws(() => store.addApp({ name: 'engage' }), /already exists/);
  assert.equal(store.snapshot().apps.at(-1).name, 'Engage');
  store.db.close();
});

test('renames and deletes apps, keeping organizations other apps still use', () => {
  const store = openStore(':memory:');
  const shared = store.organization({ ...organization, app: 'steward', status: 'partnering' });
  store.organization({ ...organization, app: 'sbra-collab' });
  const only = store.organization({ ...organization, name: 'Only SBRA', app: 'sbra-collab' });
  store.entry(only.id, 'contacts', { name: 'Sam' });
  store.entry(shared.id, 'tasks', { title: 'SBRA call', priority: 'low', status: 'open', app: 'sbra-collab' });
  store.entry(shared.id, 'tasks', { title: 'Steward call', priority: 'low', status: 'open', app: 'steward' });

  assert.equal(store.updateApp('sbra-collab', { name: 'SBRA Collaborative' }).name, 'SBRA Collaborative');
  assert.throws(() => store.updateApp('steward', { name: 'wraparound' }), /already exists/);
  assert.equal(store.updateApp('steward', { name: 'STEWARD' }).name, 'STEWARD');

  assert.throws(() => store.deleteApp('sbra-collab', { confirm: 'SBRA collab' }), /Type SBRA Collaborative/);
  assert.deepEqual(store.deleteApp('sbra-collab', { confirm: 'SBRA Collaborative' }), { organizationsDeleted: 1 });
  const snapshot = store.snapshot();
  assert.deepEqual(snapshot.apps.map(app => app.id), ['steward', 'wraparound']);
  assert.deepEqual(snapshot.organizations.map(org => [org.name, Object.keys(org.campaigns)]), [[organization.name, ['steward']]]);
  assert.deepEqual(snapshot.entries.map(entry => entry.title), ['Steward call']);

  store.deleteApp('wraparound', { confirm: 'Wraparound' });
  assert.throws(() => store.deleteApp('steward', { confirm: 'STEWARD' }), /at least one app/);
  store.db.close();
});

test('moves organizations and entries from before apps into Wraparound', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE organizations (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE entries (id TEXT PRIMARY KEY, org TEXT NOT NULL REFERENCES organizations(id), section TEXT NOT NULL, data TEXT NOT NULL);`);
  const legacy = { ...organization, focus: 'Both', id: 'o1', status: 'partnering', history: [{ date: '2026-11-01', state: 'PA', partnering: true }] };
  db.prepare('INSERT INTO organizations VALUES (?, ?)').run('o1', JSON.stringify(legacy));
  db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)').run('e1', 'o1', 'tasks', JSON.stringify({ id: 'e1', org: 'o1', section: 'tasks', title: 'Call' }));
  db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)').run('e2', 'o1', 'contacts', JSON.stringify({ id: 'e2', org: 'o1', section: 'contacts', name: 'Pat' }));
  const store = openStore(db);
  const [org] = store.snapshot().organizations;
  assert.deepEqual(org.campaigns, { wraparound: { status: 'partnering', history: legacy.history, focus: 'Both' } });
  assert.equal(org.status, undefined);
  assert.equal(org.focus, undefined);
  assert.deepEqual(Object.fromEntries(store.snapshot().entries.map(entry => [entry.section, entry.app])), { tasks: 'wraparound', contacts: undefined });
  db.close();
});

test('rejects duplicate imports atomically and preserves profile workflows', () => {
  const store = openStore(':memory:');
  assert.throws(() => store.importOrganizations([organization, organization], 'wraparound'), /already exists/);
  assert.equal(store.snapshot().organizations.length, 0);
  const org = store.organization({ ...organization, app: 'wraparound' });
  const notes = 'We will follow up tomorrow.';
  const suggestion = suggestFromInteractionNotes(notes, '2026-11-24').followUp;
  assert.equal(suggestion.dueDate, '2026-11-25');
  store.entry(org.id, 'interactions', { type: 'meeting', date: today(), subject: 'Intro', notes, app: 'wraparound' });
  const task = store.entry(org.id, 'tasks', { ...suggestion, owner: 'Coordinator', priority: 'high', status: 'open', app: 'wraparound' });
  const completed = store.entry(org.id, 'tasks', { status: 'completed' }, task.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.owner, 'Coordinator');
  assert.equal(completed.app, 'wraparound');
  store.db.close();
});

test('deduplicates discovery runs and approved candidates while preserving provenance', () => {
  const store = openStore(':memory:');
  const day = today();
  assert.equal(store.claimRun(day + '/sbra-collab'), true);
  assert.equal(store.claimRun(day + '/sbra-collab'), false);
  assert.equal(store.claimRun(day + '/steward'), true);
  const first = { ...organization, source: 'https://example.org/program', website: 'https://example.org/' };
  assert.equal(store.saveCandidates([first, { ...first, source: 'https://www.example.org/contact' }], 'sbra-collab'), 1);
  const candidate = store.snapshot().candidates[0];
  assert.equal(candidate.app, 'sbra-collab');
  store.resolveCandidate(candidate.id, 'approve', candidate);
  assert.equal(store.snapshot().organizations[0].source, first.source);
  assert.equal(store.snapshot().organizations[0].campaigns['sbra-collab'].status, 'unreached');
  assert.equal(store.snapshot().candidates.length, 0);
  assert.equal(store.saveCandidates([first], 'sbra-collab'), 0);
  // Another app can still be offered an organization SBRA collab already has.
  assert.equal(store.saveCandidates([first], 'steward'), 1);
  assert.equal(store.snapshot().candidates[0].app, 'steward');
  store.db.close();
});

test('loads geographic geometry for all 50 states and D.C.', async t => {
  const topology = await readFile(new URL('../public/us-states.json', import.meta.url), 'utf8');
  t.mock.method(globalThis, 'fetch', async () => new Response(topology));
  const map = await loadMap();
  assert.equal(new Set(map.map(item => item.code)).size, 51);
  assert.ok(map.every(item => item.path.startsWith('M') && !item.path.includes('NaN')));
});

test('imports quoted commas and newlines from spreadsheet CSV', () => {
  const [org] = parseCsv('name,type,focus,scope,state,summary\r\n"Example, Inc.",Nonprofit,Both,Local,PA,"first\nsecond"\r\n');
  assert.equal(org.name, 'Example, Inc.');
  assert.equal(org.summary, 'first\nsecond');
});

test('daily discovery rotates states and keeps source evidence', async () => {
  const { discover } = await import('./discovery.js');
  const requests = [];
  const fetcher = async (url, options) => {
    assert.equal(options.headers['X-Subscription-Token'], 'test-key');
    requests.push(url.searchParams.get('q'));
    return Response.json({ web: { results: [
      { title: 'Example Foster Care Ministry', url: 'https://fosterministry.example/foster', description: 'Foster families and adoption support' },
      { title: 'No relevance', url: 'https://irrelevant.example/', description: 'General food pantry' },
      { title: 'Foster care page', url: 'https://www.facebook.com/example', description: 'Foster care' },
    ] } });
  };
  const first = await discover({ day: '2026-11-24', apiKey: 'test-key', fetcher, pause: async () => {} });
  const second = await discover({ day: '2026-11-25', apiKey: 'test-key', fetcher, pause: async () => {} });
  // Five states a day, one request per Wraparound topic.
  assert.equal(requests.length, 2 * 5 * DEFAULT_DISCOVERY.topics.length);
  assert.equal(new Set(requests.map(query => query.split('"')[1])).size, 10);
  assert.equal(first.length, 1);
  assert.equal(first[0].type, 'Church');
  assert.equal(first[0].focus, 'Both');
  assert.equal(first[0].source, 'https://fosterministry.example/foster');
  assert.notEqual(first[0].state, second[0].state);
});

test('runs discovery once a day for each app with its own topics', async () => {
  const { runDiscovery } = await import('./discovery.js');
  const store = openStore(':memory:');
  store.updateApp('steward', { discovery: { topics: ['church stewardship ministry'], keywords: ['steward'] } });
  store.updateApp('sbra-collab', { discovery: { topics: [] } });
  const searches = [];
  const search = async ({ topics, keywords }) => {
    searches.push(topics);
    return keywords.includes('steward')
      ? [{ ...organization, name: 'Stewardship Church', source: 'https://steward.example/' }]
      : [{ ...organization, name: 'Foster Ministry', source: 'https://foster.example/' }];
  };
  const swan = async county => [{ ...organization, name: `SWAN ${county.name}`, source: 'https://swan.example/' + county.name }];
  await runDiscovery(store, { day: '2026-12-07', apiKey: 'key', useSwan: false, search, swan });
  await runDiscovery(store, { day: '2026-12-07', apiKey: 'key', useSwan: false, search, swan });
  // Wraparound uses its default topics, Steward its own, and SBRA collab has none yet.
  assert.deepEqual(searches, [['church stewardship ministry'], DEFAULT_DISCOVERY.topics]);
  const { candidates, runs } = store.snapshot();
  assert.deepEqual(candidates.map(item => [item.app, item.name]).sort(), [['steward', 'Stewardship Church'], ['wraparound', 'Foster Ministry']]);
  assert.deepEqual(runs.map(run => [run.app, run.status, run.added]).sort(), [['steward', 'completed', 1], ['wraparound', 'completed', 1]]);
  // With DISCOVERY_SOURCE=swan, Wraparound reads SWAN and needs no API key.
  await runDiscovery(store, { day: '2026-12-08', apiKey: '', useSwan: true, search, swan });
  assert.equal(store.snapshot().candidates.filter(item => item.name.startsWith('SWAN')).length, 1);
  assert.equal(store.completedDiscoveryRuns('swan', 'wraparound'), 1);
  store.db.close();
});

test('gives each app its own focus options and values', async () => {
  const { guessFocus } = await import('./discovery.js');
  const store = openStore(':memory:');
  assert.deepEqual(store.apps().map(app => [app.id, app.focuses]), [
    ['steward', ["Men's ministry", 'Fatherhood', 'Marriage', 'Faith & work']], ['wraparound', ['Foster care', 'Adoption', 'Both']],
    ['sbra-collab', ['Small business member', 'Chamber or association', 'Business support', 'Coworking or incubator']]]);
  // An app with no options ignores a focus rather than rejecting it.
  store.addApp({ name: 'Engage' });
  const org = store.organization({ ...organization, app: 'engage', focus: 'Both' });
  assert.equal(org.campaigns.engage.focus, '');
  store.organization({ ...organization, app: 'steward' });
  store.updateApp('steward', { focuses: ['Giving', 'Budgeting', 'Giving', ''] });
  assert.deepEqual(store.apps()[0].focuses, ['Giving', 'Budgeting']);
  assert.throws(() => store.campaign(org.id, 'steward', { focus: 'Adoption' }), /Choose a focus from Steward's list: Giving, Budgeting/);
  store.campaign(org.id, 'steward', { focus: 'Budgeting' });
  store.campaign(org.id, 'wraparound', { focus: 'Adoption' });
  const { campaigns } = store.snapshot().organizations[0];
  assert.deepEqual([campaigns.steward.focus, campaigns.steward.status], ['Budgeting', 'unreached']);
  assert.deepEqual([campaigns.wraparound.focus, campaigns.wraparound.status], ['Adoption', 'unreached']);
  // Changing status alone keeps the focus.
  store.campaign(org.id, 'steward', { status: 'potential' });
  assert.equal(store.snapshot().organizations[0].campaigns.steward.focus, 'Budgeting');

  const wrap = ['Foster care', 'Adoption', 'Both'];
  assert.equal(guessFocus('Foster families and adoptive parents', wrap), 'Both');
  assert.equal(guessFocus('Foster care ministry', wrap), 'Foster care');
  assert.equal(guessFocus('Adoptive family support', wrap), 'Adoption');
  assert.equal(guessFocus('Food pantry', wrap), 'Both');
  assert.equal(guessFocus('Church budgeting class', ['Giving', 'Budgeting']), 'Budgeting');
  assert.equal(guessFocus('Church', []), '');
  store.db.close();
});

test('starts Steward and Wraparound with settings that fit them, once', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE apps (id TEXT PRIMARY KEY, data TEXT NOT NULL);');
  const original = { topics: ['foster care nonprofit church ministry', 'adoption nonprofit family support agency'], keywords: ['foster care', 'foster family', 'foster families', 'adoption', 'adoptive'], swan: true };
  db.prepare('INSERT INTO apps VALUES (?, ?)').run('steward', JSON.stringify({ id: 'steward', name: 'Steward', order: 0, focuses: [], discovery: { topics: [], keywords: [], swan: false } }));
  db.prepare('INSERT INTO apps VALUES (?, ?)').run('wraparound', JSON.stringify({ id: 'wraparound', name: 'Wraparound', order: 1, focuses: ['Foster care', 'Adoption', 'Both'], discovery: original }));
  db.prepare('INSERT INTO apps VALUES (?, ?)').run('sbra-collab', JSON.stringify({ id: 'sbra-collab', name: 'SBRA collab', order: 2, focuses: ['Custom'], discovery: { topics: ['mine'], keywords: [], swan: false } }));
  const store = openStore(db);
  const [steward, wraparound, sbra] = store.apps();
  assert.deepEqual(steward.targetTypes, ['Church', 'Nonprofit']);
  assert.equal(steward.focuses[0], "Men's ministry");
  assert.ok(steward.discovery.topics.includes("church men's ministry"));
  assert.deepEqual(wraparound.targetTypes, ['Church', 'Nonprofit']);
  assert.ok(wraparound.discovery.keywords.includes('care community'));
  // SBRA collab already had its own settings, so they are kept.
  assert.deepEqual([sbra.targetTypes, sbra.focuses, sbra.discovery.topics], [[], ['Custom'], ['mine']]);
  // Clearing Steward's settings later is respected.
  store.updateApp('steward', { focuses: [], discovery: { topics: [] } });
  assert.deepEqual(openStore(db).apps()[0].focuses, []);
  db.close();
});

test('scores likelihood from fit, reachability and momentum, with overrides', async () => {
  const { scoreOrganization } = await import('../src/score.js');
  const store = openStore(':memory:');
  const app = store.apps()[0];
  const org = store.organization({ ...organization, name: "Grace Church Men's Ministry", type: 'Church', app: 'steward', focus: 'Fatherhood', website: 'https://grace.example/' });
  const view = () => {
    const raw = store.snapshot().organizations.find(item => item.id === org.id);
    return { ...raw, ...raw.campaigns.steward };
  };
  const score = (entries = store.snapshot().entries, day = '2026-12-09') => scoreOrganization({ org: view(), app, entries, today: day });
  // Fit 4 (type 2, focus 1, keyword 1) + website 1.
  assert.equal(score().score, 5);
  store.entry(org.id, 'contacts', { name: 'Pastor Dan', email: 'dan@grace.example' });
  store.entry(org.id, 'interactions', { type: 'meeting', date: '2026-11-30', subject: 'Intro', app: 'steward' });
  store.entry(org.id, 'tasks', { title: 'Send demo', priority: 'high', status: 'open', app: 'steward' });
  store.campaign(org.id, 'steward', { status: 'potential' });
  assert.equal(score().score, 10);
  assert.equal(score(undefined, '2027-06-01').score, 9);
  store.campaign(org.id, 'steward', { status: 'unable_to_sign' });
  assert.equal(score().score, 2);
  store.campaign(org.id, 'steward', { override: { score: 8, reason: 'New pastor' } });
  assert.deepEqual([score().score, score().computed, score().override.reason], [8, 2, 'New pastor']);
  assert.throws(() => store.campaign(org.id, 'steward', { override: { score: 11 } }), /1 to 10/);
  store.campaign(org.id, 'steward', { override: null, status: 'partnering' });
  assert.deepEqual([score().score, score().override], [10, null]);
  const bare = store.organization({ ...organization, name: 'Agency', type: 'Agency', app: 'steward' });
  assert.equal(scoreOrganization({ org: { ...bare, ...store.snapshot().organizations.find(item => item.id === bare.id).campaigns.steward }, app, entries: [], today: '2026-12-09' }).score, 1);
  store.db.close();
});

test('guesses organization types for discovery results', async () => {
  const { guessType } = await import('./discovery.js');
  assert.equal(guessType('Grace Community Church'), 'Church');
  assert.equal(guessType('Greater Reading Chamber Alliance'), 'Association');
  assert.equal(guessType('Smith Plumbing LLC'), 'Business');
  assert.equal(guessType('Hope Foundation Inc.'), 'Nonprofit');
  assert.equal(guessType('Main Street Bakery', ['Business', 'Association']), 'Business');
});

test('team invites set passwords once, expire, and reset sessions', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { openAccounts } = await import('./accounts.js');
  let clock = Date.parse('2026-12-01T12:00:00Z');
  const accounts = openAccounts(new DatabaseSync(':memory:'), () => clock);
  const { user, token } = accounts.invite({ name: 'Bryant', email: ' Bryant@LucasAlign.com ' });
  assert.equal(user.email, 'bryant@lucasalign.com');
  assert.equal(user.status, 'invited');
  assert.throws(() => accounts.invite({ name: 'Again', email: 'bryant@lucasalign.com' }), /already on the team/);
  assert.throws(() => accounts.invite({ name: 'No email', email: 'nope' }), /valid email/);
  assert.equal(accounts.inviteFor('wrong'), null);
  assert.throws(() => accounts.acceptInvite(token, 'short'), /at least 10/);
  assert.equal(accounts.acceptInvite(token, 'correct horse battery').status, 'active');
  assert.throws(() => accounts.acceptInvite(token, 'another password'), /expired or was already used/);
  assert.equal(accounts.verify('BRYANT@lucasalign.com', 'correct horse battery').id, user.id);
  assert.equal(accounts.verify('bryant@lucasalign.com', 'wrong password!'), null);
  assert.equal(accounts.verify('nobody@lucasalign.com', 'correct horse battery'), null);

  const session = accounts.startSession(user.id);
  assert.equal(accounts.session(session).userId, user.id);
  const reset = accounts.reinvite(user.id);
  assert.equal(accounts.verify('bryant@lucasalign.com', 'correct horse battery')?.id, user.id, 'The old password works until a new one is set.');
  accounts.acceptInvite(reset.token, 'a brand new password');
  assert.equal(accounts.session(session), null, 'A new password signs out other sessions.');

  const later = accounts.invite({ name: 'Austin', email: 'austin@lucasalign.com' });
  clock += 8 * 24 * 60 * 60 * 1000;
  assert.equal(accounts.inviteFor(later.token), null, 'Invites expire after 7 days.');
  const kept = accounts.startSession(user.id);
  accounts.remove(user.id);
  assert.equal(accounts.session(kept), null);
  assert.deepEqual(accounts.list().map(item => item.name), ['Austin']);
  assert.ok(!JSON.stringify(accounts.list()).includes('Hash'));
});

test('PostgreSQL mirror records changed rows and writes them in order', async () => {
  const { openMirror } = await import('./postgres.js');
  const queries = [];
  const fake = sql => {
    queries.push(sql);
    return { rows: /count\(\*\)/.test(sql) ? [{ n: 0 }] : [] };
  };
  const pool = { query: async sql => fake(sql), connect: async () => ({ query: async (sql, params) => { fake(sql); queries.push(params); return { rows: /RETURNING/.test(sql) ? [{ version: '1' }] : [] }; }, release() {} }) };
  const mirror = await openMirror({ pool, log: () => {} });
  const store = openStore(mirror.db);
  await mirror.flush();
  assert.equal(mirror.pending(), 0);
  assert.ok(queries.some(sql => typeof sql === 'string' && /^INSERT INTO "apps"/.test(sql)), 'Default apps are uploaded.');
  queries.length = 0;
  const org = store.organization({ name: 'Mirror Church', type: 'Church', scope: 'Local', state: 'PA', app: 'steward' });
  store.removeCampaign(org.id, 'steward');
  assert.equal(mirror.pending(), 1, 'Several changes to one row are sent once.');
  await mirror.flush();
  assert.deepEqual(queries.filter(sql => typeof sql === 'string').map(sql => sql.split(' ').slice(0, 3).join(' ')), ['BEGIN', 'DELETE FROM "organizations"', 'UPDATE "_versions" SET', 'COMMIT']);
  mirror.close();
});

test('servers sharing PostgreSQL see each other\'s invites, passwords, sign-ins and work', async () => {
  const { openMirror } = await import('./postgres.js');
  const { openAccounts } = await import('./accounts.js');
  // A stand-in for PostgreSQL: one SQLite database shared by two servers, as on Replit Autoscale.
  const shared = new DatabaseSync(':memory:');
  const run = (sql, params = []) => {
    const statement = shared.prepare(sql.replace(/\$(\d+)/g, '?$1'));
    if (/^\s*SELECT|RETURNING/i.test(sql)) return { rows: statement.all(...params) };
    statement.run(...params);
    return { rows: [] };
  };
  const pool = { query: async (sql, params) => run(sql, params), connect: async () => ({ query: async (sql, params) => run(sql, params), release() {} }) };
  const boot = async () => {
    const mirror = await openMirror({ pool, log: () => {} });
    const store = openStore(mirror.db);
    const accounts = openAccounts(mirror.db);
    await mirror.flush();
    return { mirror, store, accounts, reload: () => mirror.sync() };
  };
  const a = await boot();
  const b = await boot();
  const { user, token } = a.accounts.invite({ name: 'Jason', email: 'jason@example.com' });
  await a.mirror.flush();
  await b.reload();
  assert.ok(b.accounts.inviteFor(token), 'An invite made on one server works on the other.');
  b.accounts.acceptInvite(token, 'first-password-1');
  await b.mirror.flush();
  const reset = b.accounts.reinvite(user.id).token;
  b.accounts.acceptInvite(reset, 'second-password-2');
  await b.mirror.flush();
  await a.reload();
  assert.ok(a.accounts.verify('jason@example.com', 'second-password-2'), 'A new password works on the other server.');
  assert.equal(a.accounts.verify('jason@example.com', 'first-password-1'), null);
  const session = a.accounts.startSession(user.id);
  await a.mirror.flush();
  await b.reload();
  assert.ok(b.accounts.session(session), 'A sign-in on one server is valid on the other.');
  assert.equal(b.mirror.pending(), 0, 'Reloading is not itself a change to save.');
  assert.equal(await b.reload(), 0, 'Nothing is reloaded when no other server has written.');
  const org = b.store.organization({ name: 'Shared Church', type: 'Church', scope: 'Local', state: 'PA', app: 'steward' });
  await b.mirror.flush();
  assert.equal(await b.reload(), 0, 'A server does not reload its own writes.');
  await a.reload();
  assert.ok(a.store.snapshot().organizations.some(item => item.id === org.id), 'Workspace changes reach the other server.');
  a.accounts.invite({ name: 'Pat', email: 'pat@example.com' });
  await a.reload();
  assert.ok(a.accounts.list().some(item => item.name === 'Pat'), 'Changes not yet saved survive a reload.');
  a.mirror.close();
  b.mirror.close();
});

test('a save that finishes while another request reloads is not undone', async () => {
  const { openMirror } = await import('./postgres.js');
  const shared = new DatabaseSync(':memory:');
  const run = (sql, params = []) => {
    const statement = shared.prepare(sql.replace(/\$(\d+)/g, '?$1'));
    if (/^\s*SELECT|RETURNING/i.test(sql)) return { rows: statement.all(...params) };
    statement.run(...params);
    return { rows: [] };
  };
  // Reading organizations is slow, so a save can finish while the rows are on their way.
  const query = async (sql, params) => {
    const result = run(sql, params);
    await new Promise(resolve => setTimeout(resolve, /SELECT \* FROM "organizations"/.test(sql) ? 30 : 1));
    return result;
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const boot = async () => {
    const mirror = await openMirror({ pool, log: () => {} });
    const store = openStore(mirror.db);
    await mirror.flush();
    return { mirror, store };
  };
  const a = await boot();
  const b = await boot();
  b.store.organization({ name: 'From B', type: 'Church', scope: 'Local', state: 'PA', app: 'steward' });
  await b.mirror.flush();
  const reload = a.mirror.sync();
  a.store.organization({ name: 'Saved on A', type: 'Church', scope: 'Local', state: 'PA', app: 'steward' });
  await a.mirror.flush();
  await reload;
  assert.deepEqual(a.store.snapshot().organizations.map(item => item.name).sort(), ['From B', 'Saved on A']);
  a.mirror.close();
  b.mirror.close();
});

test('imports a staff contact and an open task so a researched prospect scores 8', async () => {
  const { scoreOrganization } = await import('../src/score.js');
  const store = openStore(':memory:');
  const rows = parseCsv(`name,type,focus,scope,state,city,website,email,summary,contactName,contactRole,contactEmail,contactPhone,task
"Iron Men Ministry",Nonprofit,Men's ministry,Local,TX,Austin,https://iron.example/,office@iron.example,Men's ministry for fathers,Sam Cole,Director,sam@iron.example,512-555-0100,Initial outreach`);
  const [org] = store.importOrganizations(rows, 'steward');
  const snapshot = store.snapshot();
  assert.deepEqual(snapshot.entries.map(item => [item.section, item.name || item.title]).sort(), [['contacts', 'Sam Cole'], ['tasks', 'Initial outreach']]);
  const app = snapshot.apps.find(item => item.id === 'steward');
  const view = { ...snapshot.organizations[0], ...snapshot.organizations[0].campaigns.steward };
  assert.equal(scoreOrganization({ org: view, app, entries: snapshot.entries, today: today() }).score, 8);
  assert.equal(snapshot.entries.find(item => item.section === 'tasks').app, 'steward');
  // Adding the same organization to another app doesn't repeat its contact.
  store.importOrganizations(rows.map(row => ({ ...row, focus: '', task: '' })), 'wraparound');
  assert.equal(store.snapshot().entries.filter(item => item.org === org.id && item.section === 'contacts').length, 1);
});
