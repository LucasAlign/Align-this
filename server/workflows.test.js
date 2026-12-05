import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from './store.js';
import { countsAt, loadMap } from '../src/map.js';
import { today } from '../src/model.js';
import { parseCsv } from '../src/csv.js';
import { suggestFromInteractionNotes } from '../src/engage-suggestions.js';

const organization = { name: 'Example Family Support', type: 'Nonprofit', focus: 'Both', scope: 'Regional', state: 'PA' };
// The client shows one app at a time: each organization with that app's status and history.
const inApp = (snapshot, app) => snapshot.organizations.filter(org => org.campaigns[app]).map(org => ({ ...org, ...org.campaigns[app] }));

test('tracks partner entry, relocation, and exit without double-counting', () => {
  const store = openStore(':memory:');
  const partner = store.organization({ ...organization, app: 'steward', status: 'partnering' });
  assert.deepEqual(countsAt(inApp(store.snapshot(), 'steward'), today()), { PA: 1 });
  store.organization({ ...partner, state: 'OH' }, partner.id);
  assert.deepEqual(countsAt(inApp(store.snapshot(), 'steward'), today()), { OH: 1 });
  store.campaign(partner.id, 'steward', 'potential');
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

  assert.equal(store.renameApp('sbra-collab', { name: 'SBRA Collaborative' }).name, 'SBRA Collaborative');
  assert.throws(() => store.renameApp('steward', { name: 'wraparound' }), /already exists/);
  assert.equal(store.renameApp('steward', { name: 'STEWARD' }).name, 'STEWARD');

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
  const legacy = { ...organization, id: 'o1', status: 'partnering', history: [{ date: '2026-11-01', state: 'PA', partnering: true }] };
  db.prepare('INSERT INTO organizations VALUES (?, ?)').run('o1', JSON.stringify(legacy));
  db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)').run('e1', 'o1', 'tasks', JSON.stringify({ id: 'e1', org: 'o1', section: 'tasks', title: 'Call' }));
  db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)').run('e2', 'o1', 'contacts', JSON.stringify({ id: 'e2', org: 'o1', section: 'contacts', name: 'Pat' }));
  const store = openStore(db);
  const [org] = store.snapshot().organizations;
  assert.deepEqual(org.campaigns, { wraparound: { status: 'partnering', history: legacy.history } });
  assert.equal(org.status, undefined);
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
  assert.equal(store.claimRun(day), true);
  assert.equal(store.claimRun(day), false);
  const first = { ...organization, source: 'https://example.org/program', website: 'https://example.org/' };
  assert.equal(store.saveCandidates([first, { ...first, source: 'https://www.example.org/contact' }]), 1);
  const candidate = store.snapshot().candidates[0];
  store.resolveCandidate(candidate.id, 'approve', { ...candidate, app: 'sbra-collab' });
  assert.equal(store.snapshot().organizations[0].source, first.source);
  assert.equal(store.snapshot().organizations[0].campaigns['sbra-collab'].status, 'unreached');
  assert.equal(store.snapshot().candidates.length, 0);
  assert.equal(store.saveCandidates([first]), 0);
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
  assert.equal(requests.length, 20);
  assert.equal(new Set(requests.map(query => query.split('"')[1])).size, 10);
  assert.equal(first.length, 1);
  assert.equal(first[0].type, 'Church');
  assert.equal(first[0].focus, 'Both');
  assert.equal(first[0].source, 'https://fosterministry.example/foster');
  assert.notEqual(first[0].state, second[0].state);
});
