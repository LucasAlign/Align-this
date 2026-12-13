import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { states, types, scopes, today } from '../src/model.js';
import { ENGAGEMENT_STATUS_ORDER, INTERACTION_TYPE, TASK_PRIORITY, TASK_STATUS } from '../src/engage-labels.js';

const fields = {
  contacts: ['name', 'role', 'email', 'phone'],
  interactions: ['type', 'date', 'subject', 'notes'],
  tasks: ['title', 'owner', 'dueDate', 'priority', 'status'],
  notes: ['text'],
  signups: ['name', 'email', 'interest', 'status'],
};

export function clean(value, limit = 4000) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

export function website(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

// Each app (Steward, Wraparound, ...) markets to organizations independently.
// An organization is stored once; its per-app status and partner history live
// in organization.campaigns[appId], and per-app entries carry an `app` field.
// Contacts are people at the organization, so they are shared across apps.
const DEFAULT_APPS = [['steward', 'Steward'], ['wraparound', 'Wraparound'], ['sbra-collab', 'SBRA collab']];
const LEGACY_APP = 'wraparound';
const SHARED_SECTIONS = new Set(['contacts']);

// Each app has its own discovery search topics and, optionally, words a result
// must mention to be kept. Wraparound starts with the original foster care and
// adoption searches and the Pennsylvania SWAN directory; other apps start empty.
// Wraparound helps churches and nonprofits build care communities that wrap
// around foster and adoptive families.
export const DEFAULT_DISCOVERY = {
  topics: ['foster care ministry church', 'foster adoptive family support nonprofit', 'church care community foster families', 'wraparound support foster families'],
  keywords: ['foster care', 'foster family', 'foster families', 'foster parents', 'adoption', 'adoptive', 'kinship', 'wraparound', 'care community', 'orphan care'],
  swan: true,
};
// Wraparound's settings before its targeting was refined; replaced once if unchanged.
const ORIGINAL_DISCOVERY = {
  topics: ['foster care nonprofit church ministry', 'adoption nonprofit family support agency'],
  keywords: ['foster care', 'foster family', 'foster families', 'adoption', 'adoptive'],
  swan: true,
};
const EMPTY_DISCOVERY = { topics: [], keywords: [], swan: false };
// Each app lists its own focus options. Wraparound keeps the original ones;
// an app with no options doesn't use the field.
export const DEFAULT_FOCUSES = ['Foster care', 'Adoption', 'Both'];
// Steward markets an accountability app to Christian men's ministries. These
// starting settings are applied once, the first time scoring settings are added,
// and only if Steward's focus and discovery are still empty.
const STEWARD_DEFAULTS = {
  focuses: ["Men's ministry", 'Fatherhood', 'Marriage', 'Faith & work'],
  discovery: {
    topics: ["church men's ministry", "Christian men's ministry fatherhood", 'Christian businessmen fellowship', "men's accountability group church"],
    keywords: ["men's ministry", "men's ministries", 'mens ministry', 'fatherhood', 'fathers', 'husbands', 'manhood', 'businessmen', 'business men', 'accountability'],
    swan: false,
  },
  targetTypes: ['Church', 'Nonprofit'],
};
// SBRA collab is a modern chamber of commerce: a directory, feed and networking
// hub that helps small businesses thrive. It targets small businesses and the
// chambers, associations and support groups that gather them.
const SBRA_DEFAULTS = {
  focuses: ['Small business member', 'Chamber or association', 'Business support', 'Coworking or incubator'],
  discovery: {
    topics: ['chamber of commerce small business', 'small business networking group', 'small business development center', 'coworking space entrepreneurs'],
    keywords: ['small business', 'chamber', 'business association', 'networking', 'entrepreneur', 'business owners', 'coworking', 'incubator', 'main street'],
    swan: false,
  },
  targetTypes: ['Business', 'Association', 'Nonprofit'],
};
const typeList = value => types.filter(type => Array.isArray(value) && value.includes(type));
const focusList = value => [...new Set((Array.isArray(value) ? value : []).map(item => clean(item, 60)).filter(Boolean))].slice(0, 12);
function discoverySettings(input) {
  const lines = (value, max, limit) => (Array.isArray(value) ? value : []).map(item => clean(item, limit)).filter(Boolean).slice(0, max);
  return { topics: lines(input?.topics, 4, 120), keywords: lines(input?.keywords, 20, 60), swan: input?.swan === true };
}

const normalize = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const domain = url => url ? new URL(url).hostname.replace(/^www\./, '') : '';
function validDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}

// The workspace tables. Every table has a single text primary key and text
// columns, which lets server/postgres.js mirror them without knowing the model.
export function createTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY, org TEXT NOT NULL REFERENCES organizations(id), section TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS entries_org ON entries(org, section);
    CREATE TABLE IF NOT EXISTS candidates (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS discovery_runs (day TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS apps (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
}

export function openStore(filename) {
  const db = filename instanceof DatabaseSync ? filename : new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
  `);
  createTables(db);
  const read = (table, id) => JSON.parse(db.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id)?.data || 'null');
  const list = table => db.prepare(`SELECT data FROM ${table}`).all().map(row => JSON.parse(row.data));
  const put = (table, item) => db.prepare(`INSERT INTO ${table} VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(item.id, JSON.stringify(item));
  const transaction = work => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  const apps = () => list('apps').sort((a, b) => a.order - b.order);
  const app = id => {
    const item = read('apps', clean(id, 80));
    if (!item) throw new Error('Choose an app.');
    return item.id;
  };
  const status = value => {
    const result = value || 'unreached';
    if (!ENGAGEMENT_STATUS_ORDER.includes(result)) throw new Error('Choose a valid status.');
    return result;
  };
  const mark = (org, appId, value) => {
    const campaign = org.campaigns[appId];
    if (campaign?.status === value) return;
    org.campaigns[appId] = { ...campaign, status: value, history: [...campaign?.history || [], { date: today(), state: org.state, partnering: value === 'partnering' }] };
  };
  const focus = (appId, value) => {
    const options = read('apps', appId).focuses;
    const result = clean(value, 60);
    if (!result || !options.length) return '';
    if (!options.includes(result)) throw new Error(`Choose a focus from ${read('apps', appId).name}'s list: ${options.join(', ')}.`);
    return result;
  };

  transaction(() => {
    if (!apps().length) DEFAULT_APPS.forEach(([id, name], order) => put('apps', { id, name, order }));
    for (const item of apps().filter(entry => !entry.discovery)) {
      put('apps', { ...item, discovery: structuredClone(item.id === LEGACY_APP ? DEFAULT_DISCOVERY : EMPTY_DISCOVERY) });
    }
    for (const item of apps().filter(entry => !entry.focuses)) put('apps', { ...item, focuses: item.id === LEGACY_APP ? [...DEFAULT_FOCUSES] : [] });
    for (const item of apps().filter(entry => !entry.targetTypes)) {
      const untouched = !item.focuses.length && !item.discovery.topics.length;
      const defaults = { steward: STEWARD_DEFAULTS, 'sbra-collab': SBRA_DEFAULTS }[item.id];
      if (defaults && untouched) put('apps', { ...item, ...structuredClone(defaults) });
      else if (item.id === LEGACY_APP) {
        const unchanged = JSON.stringify(item.discovery) === JSON.stringify(ORIGINAL_DISCOVERY);
        put('apps', { ...item, targetTypes: ['Church', 'Nonprofit'], discovery: unchanged ? structuredClone(DEFAULT_DISCOVERY) : item.discovery });
      } else put('apps', { ...item, targetTypes: [] });
    }
    for (const item of list('candidates').filter(entry => !entry.app)) put('candidates', { ...item, app: LEGACY_APP });
    // Organizations from before apps existed belong to Wraparound.
    for (const org of list('organizations').filter(item => !item.campaigns)) {
      const { status: legacy = 'unreached', history = [], ...rest } = org;
      put('organizations', { ...rest, campaigns: { [LEGACY_APP]: { status: legacy, history } } });
    }
    for (const row of db.prepare('SELECT data FROM entries').all()) {
      const item = JSON.parse(row.data);
      if (!item.app && !SHARED_SECTIONS.has(item.section)) {
        db.prepare('UPDATE entries SET data=? WHERE id=?').run(JSON.stringify({ ...item, app: LEGACY_APP }), item.id);
      }
    }
    // Focus used to be one value per organization; it moves to each app whose
    // options include it.
    const options = Object.fromEntries(apps().map(item => [item.id, item.focuses]));
    for (const org of list('organizations').filter(item => Object.hasOwn(item, 'focus'))) {
      const { focus: legacy, ...rest } = org;
      for (const [appId, entry] of Object.entries(rest.campaigns)) {
        if (options[appId]?.includes(legacy) && !entry.focus) entry.focus = legacy;
      }
      put('organizations', rest);
    }
  });

  // Creating an organization adds it to input.app. If it already exists
  // (same name and location) but not in that app, it is added to the app.
  function organization(input, id) {
    const previous = id ? read('organizations', id) : null;
    if (id && !previous) throw new Error('Organization not found.');
    const name = clean(input.name, 200);
    const state = clean(input.state, 2).toUpperCase();
    if (!name || !Object.hasOwn(states, state) || !types.includes(input.type) ||
      !scopes.includes(input.scope)) throw new Error('Enter a name, U.S. state, type, and scope.');
    const appId = id ? null : app(input.app);
    const initial = id ? null : status(input.status);
    const initialFocus = id ? '' : focus(appId, input.focus);
    const site = website(input.website);
    if (input.website && !site) throw new Error('Enter a valid HTTP or HTTPS website.');
    const duplicate = list('organizations').find(item => item.id !== id &&
      normalize(item.name) === normalize(name) && item.state === state &&
      (!item.city || !input.city || normalize(item.city) === normalize(input.city)));
    if (duplicate && appId && !duplicate.campaigns[appId]) {
      mark(duplicate, appId, initial);
      duplicate.campaigns[appId].focus = initialFocus;
      put('organizations', duplicate);
      return duplicate;
    }
    if (duplicate) throw new Error('An organization with this name and location already exists.');
    const campaigns = structuredClone(previous?.campaigns || {});
    const item = {
      id: id || randomUUID(), name, state, campaigns,
      type: input.type, scope: input.scope, website: site,
      city: clean(input.city, 120), address: clean(input.address, 300),
      email: clean(input.email, 250), phone: clean(input.phone, 60),
      summary: clean(input.summary), source: previous?.source || website(input.source),
      discoveredOn: previous?.discoveredOn || (validDate(clean(input.discoveredOn)) ? input.discoveredOn : ''),
    };
    if (appId) {
      mark(item, appId, initial);
      item.campaigns[appId].focus = initialFocus;
    }
    // A move is recorded in every app's history so each map follows it.
    if (previous && previous.state !== state) {
      for (const campaign of Object.values(campaigns)) campaign.history.push({ date: today(), state, partnering: campaign.status === 'partnering' });
    }
    put('organizations', item);
    return item;
  }

  // Sets an organization's status and/or focus in an app, adding it to the app
  // if needed.
  function campaign(orgId, appId, input) {
    const org = read('organizations', orgId);
    if (!org) throw new Error('Organization not found.');
    const id = app(appId);
    mark(org, id, status(input.status ?? org.campaigns[id]?.status));
    if (input.focus !== undefined) org.campaigns[id].focus = focus(id, input.focus);
    if (input.override === null) delete org.campaigns[id].scoreOverride;
    if (input.override) {
      const score = Number(input.override.score);
      if (!Number.isInteger(score) || score < 1 || score > 10) throw new Error('Choose a score from 1 to 10.');
      org.campaigns[id].scoreOverride = { score, reason: clean(input.override.reason, 200), date: today() };
    }
    else org.campaigns[id].focus ??= '';
    put('organizations', org);
    return org;
  }

  // Removing an organization from its last app deletes it entirely.
  function removeCampaign(orgId, appId) {
    const org = read('organizations', orgId);
    if (!org?.campaigns[appId]) throw new Error('This organization is not in that app.');
    delete org.campaigns[appId];
    db.prepare("DELETE FROM entries WHERE org=? AND json_extract(data, '$.app')=?").run(orgId, appId);
    if (Object.keys(org.campaigns).length) {
      put('organizations', org);
      return { deleted: false };
    }
    db.prepare('DELETE FROM entries WHERE org=?').run(orgId);
    db.prepare('DELETE FROM organizations WHERE id=?').run(orgId);
    return { deleted: true };
  }

  function addApp(input) {
    const name = appName(input);
    const existing = apps();
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'app';
    let id = base;
    for (let n = 2; read('apps', id); n++) id = `${base}-${n}`;
    const item = { id, name, order: Math.max(-1, ...existing.map(entry => entry.order)) + 1, discovery: structuredClone(EMPTY_DISCOVERY), focuses: [], targetTypes: [] };
    put('apps', item);
    return item;
  }

  function appName(input, id) {
    const name = clean(input.name, 60);
    if (!name) throw new Error('Enter an app name.');
    if (apps().some(item => item.id !== id && normalize(item.name) === normalize(name))) throw new Error('That app already exists.');
    return name;
  }

  function updateApp(id, input) {
    const item = read('apps', app(id));
    if (input.name !== undefined) item.name = appName(input, item.id);
    if (input.discovery !== undefined) item.discovery = discoverySettings(input.discovery);
    if (input.focuses !== undefined) item.focuses = focusList(input.focuses);
    if (input.targetTypes !== undefined) item.targetTypes = typeList(input.targetTypes);
    put('apps', item);
    return item;
  }

  // Deleting an app removes its statuses and entries; organizations that were
  // only in that app are deleted with their contacts. The caller must repeat
  // the app's name, since this cannot be undone.
  function deleteApp(id, input) {
    const item = read('apps', app(id));
    if (clean(input?.confirm, 60) !== item.name) throw new Error(`Type ${item.name} to confirm.`);
    if (apps().length === 1) throw new Error('Keep at least one app.');
    let organizationsDeleted = 0;
    db.prepare("DELETE FROM entries WHERE json_extract(data, '$.app')=?").run(item.id);
    for (const org of list('organizations').filter(entry => entry.campaigns[item.id])) {
      delete org.campaigns[item.id];
      if (Object.keys(org.campaigns).length) {
        put('organizations', org);
      } else {
        db.prepare('DELETE FROM entries WHERE org=?').run(org.id);
        db.prepare('DELETE FROM organizations WHERE id=?').run(org.id);
        organizationsDeleted++;
      }
    }
    db.prepare("DELETE FROM candidates WHERE json_extract(data, '$.app')=?").run(item.id);
    db.prepare('DELETE FROM apps WHERE id=?').run(item.id);
    return { organizationsDeleted };
  }

  function entry(org, section, input, id) {
    const owner = read('organizations', org);
    if (!owner || !Object.hasOwn(fields, section)) throw new Error('Invalid profile section.');
    const previous = id && db.prepare('SELECT data FROM entries WHERE id=? AND org=? AND section=?').get(id, org, section);
    if (id && !previous) throw new Error('Entry not found.');
    const appId = SHARED_SECTIONS.has(section) ? undefined : previous ? JSON.parse(previous.data).app : clean(input.app, 80);
    if (!SHARED_SECTIONS.has(section) && !owner.campaigns[appId]) throw new Error('Add this organization to the app first.');
    const values = Object.fromEntries(fields[section].map(key => [key, clean(input[key] ?? (previous ? JSON.parse(previous.data)[key] : ''))]));
    if (!values[fields[section][0]]) throw new Error('Fill in the required field.');
    if (section === 'interactions' && (!Object.hasOwn(INTERACTION_TYPE, values.type) || !validDate(values.date) || !values.subject)) throw new Error('Enter a valid interaction type, date, and subject.');
    if (section === 'tasks' && (!Object.hasOwn(TASK_PRIORITY, values.priority) || !Object.hasOwn(TASK_STATUS, values.status) || (values.dueDate && !validDate(values.dueDate)))) throw new Error('Enter a valid task priority, status, and due date.');
    if (section === 'signups' && !['New', 'Needs follow-up', 'Connected'].includes(values.status)) throw new Error('Choose a signup status.');
    const item = { ...values, id: id || randomUUID(), org, section, app: appId, createdOn: previous ? JSON.parse(previous.data).createdOn : today() };
    db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(item.id, org, section, JSON.stringify(item));
    return item;
  }

  return {
    db,
    snapshot: () => ({
      apps: apps(),
      organizations: list('organizations'),
      entries: list('entries'),
      candidates: list('candidates').filter(item => item.status === 'pending'),
      runs: db.prepare('SELECT data FROM discovery_runs ORDER BY day DESC LIMIT 100').all().map(row => JSON.parse(row.data))
        .map(run => ({ ...run, day: run.day.slice(0, 10), app: run.app || LEGACY_APP })),
    }),
    organization: (input, id) => transaction(() => organization(input, id)),
    campaign: (org, appId, value) => transaction(() => campaign(org, appId, value)),
    removeCampaign: (org, appId) => transaction(() => removeCampaign(org, appId)),
    addApp: input => transaction(() => addApp(input)),
    apps,
    updateApp: (id, input) => transaction(() => updateApp(id, input)),
    deleteApp: (id, input) => transaction(() => deleteApp(id, input)),
    entry,
    deleteEntry: (org, section, id) => db.prepare('DELETE FROM entries WHERE org=? AND section=? AND id=?').run(org, section, id),
    // A row may also name a staff contact (contactName, contactRole,
    // contactEmail, contactPhone) and an open follow-up task (task) for the app.
    importOrganizations: (rows, appId) => transaction(() => {
      const isProspectList = rows.length > 0 && rows.every(row =>
        ['confirmed', 'updated', 'unverified', 'drop'].includes(row?.verification));
      const imported = [];
      for (const row of rows) {
        if (isProspectList && row.verification === 'drop') continue;
        if (isProspectList && list('organizations').some(item => item.campaigns[appId] &&
          normalize(item.name) === normalize(clean(row.name, 200)) &&
          item.state === clean(row.state, 2).toUpperCase() &&
          (!item.city || !row.city || normalize(item.city) === normalize(clean(row.city, 120))))) continue;

        const org = organization({ ...row, app: appId });
        imported.push(org);
        if (isProspectList) {
          const sources = clean(row.verifiedSources);
          const note = [clean(row.notes), sources && `Sources: ${sources}`].filter(Boolean).join('\n');
          if (note) entry(org.id, 'notes', { text: note, app: appId });
          if (!['confirmed', 'updated'].includes(row.verification) || !clean(row.contactName)) continue;
        }
        const contact = { name: row.contactName, role: row.contactRole, email: row.contactEmail, phone: row.contactPhone };
        const known = list('entries').some(item => item.org === org.id && item.section === 'contacts' && normalize(item.name) === normalize(clean(contact.name)));
        if (clean(contact.name) && !known) entry(org.id, 'contacts', contact);
        const reachable = org.website && [org.email, org.phone, contact.email, contact.phone].some(value => clean(value));
        if (clean(row.task) && (!isProspectList || reachable)) {
          entry(org.id, 'tasks', { title: row.task, priority: 'medium', status: 'open', app: appId });
        }
      }
      return imported;
    }),
    resolveCandidate: (id, action, input) => transaction(() => {
      const candidate = read('candidates', id);
      if (!candidate || candidate.status !== 'pending') throw new Error('Candidate already reviewed.');
      if (action === 'approve') organization({ ...input, app: candidate.app, status: 'unreached', source: candidate.source, discoveredOn: candidate.discoveredOn });
      candidate.status = action === 'approve' ? 'approved' : 'dismissed';
      put('candidates', candidate);
    }),
    // Candidates are kept per app: an organization another app already has can
    // still be suggested, but not one this app has or was already shown.
    saveCandidates: (candidates, appId) => transaction(() => {
      app(appId);
      const items = [...list('organizations').filter(org => org.campaigns[appId]), ...list('candidates').filter(item => item.app === appId)];
      const keyOf = item => domain(item.website || (item.source?.includes('/swan/organization/') ? '' : item.source));
      const known = new Set(items.map(keyOf).filter(Boolean));
      const sources = new Set(items.map(item => item.source));
      const nameKey = item => item.state + normalize(item.name.replace(/\b(inc|incorporated|llc|corp)\.?$/i, '').replace(/\bservices\b/gi, 'service'));
      const names = new Set(items.map(nameKey));
      let added = 0;
      for (const item of candidates) {
        const key = keyOf(item);
        if (!item.source || sources.has(item.source) || names.has(nameKey(item)) || (key && known.has(key))) continue;
        if (key) known.add(key);
        sources.add(item.source);
        names.add(nameKey(item));
        put('candidates', { ...item, id: randomUUID(), app: appId, status: 'pending', discoveredOn: today() });
        added++;
      }
      return added;
    }),
    completedDiscoveryRuns: (source, appId) => db.prepare(`
      SELECT count(*) AS count FROM discovery_runs
      WHERE json_extract(data, '$.status') = 'completed' AND json_extract(data, '$.source') = ?
        AND coalesce(json_extract(data, '$.app'), ?) = ?
    `).get(source, LEGACY_APP, appId).count,
    // Runs are keyed by "day/app"; rows from before apps are keyed by day alone.
    claimRun: key => {
      const startedAt = new Date().toISOString();
      const staleBefore = new Date(Date.now() - 20 * 60_000).toISOString();
      return db.prepare(`
        INSERT INTO discovery_runs VALUES (?, ?)
        ON CONFLICT(day) DO UPDATE SET data=excluded.data
        WHERE json_extract(discovery_runs.data, '$.status') = 'running'
          AND coalesce(json_extract(discovery_runs.data, '$.startedAt'), '') < ?
      `).run(key, JSON.stringify({ day: key.slice(0, 10), app: key.split('/')[1], status: 'running', startedAt }), staleBefore).changes > 0;
    },
    finishRun: (key, run) => db.prepare('UPDATE discovery_runs SET data=? WHERE day=?').run(JSON.stringify(run), key),
  };
}
