import { states, types, scopes, today } from './model.js';
import { ENGAGEMENT_STATUS as statuses, ENGAGEMENT_STATUS_ORDER as statusOrder, INTERACTION_TYPE as interactions, TASK_PRIORITY as priorities, TASK_STATUS as taskStatuses } from './engage-labels.js';
import { suggestFromInteractionNotes } from './engage-suggestions.js';
import { countsAt, loadMap } from './map.js';
import { createFireworks } from './fireworks.js';
import { scoreOrganization, scoreLevel, scoreSummary } from './score.js';
import { csvFields, downloadCsv, parseCsv } from './csv.js';

const app = document.querySelector('#app');
const dialog = document.querySelector('#editor');
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const options = (items, selected) => items.map(item => {
  const [value, label] = Array.isArray(item) ? item : [item, item];
  return `<option value="${escape(value)}"${selected === value ? ' selected' : ''}>${escape(label)}</option>`;
}).join('');
const enumOptions = object => Object.entries(object).map(([key, item]) => [key, item.label]);
const statusOptions = statusOrder.map(key => [key, statuses[key].label]);
const stateOptions = Object.entries(states).map(([code, state]) => [code, state.name]).sort((a, b) => a[1].localeCompare(b[1]));
const filter = { q: '', state: '', type: '', status: '', focus: '', sort: 'score' };
// `raw` is the whole workspace; `data` is the selected app's view of it, where
// each organization carries that app's status and history.
let raw = { apps: [], organizations: [], entries: [], candidates: [], runs: [] };
let data = raw;
let appId = localStorage.getItem('align.app') || '';
let map = [];
let mapError = '';
let dateIndex = null;
let playback;
let selectedSection = 'Overview';
let selectedId;
let taskFilter = 'open';
let signupFilter = 'All';

async function request(path = '', method = 'GET', body) {
  const response = await fetch('/api' + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (response.status === 401) location.reload();
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || 'The workspace could not be reached.');
  }
  return response.json();
}

const badge = item => `<span class="badge ${item?.variant || ''}">${escape(item?.label || '')}</span>`;
const orgLink = org => `<a href="#organization/${escape(org.id)}">${escape(org.name)}</a>`;
const textField = (key, label, value = '', type = 'text', required = false) => `<label>${label}<input name="${key}" type="${type}" value="${escape(value)}"${required ? ' required' : ''}></label>`;
const selectField = (key, label, items, value) => `<label>${label}<select name="${key}">${options(items, value)}</select></label>`;
const area = (key, label, value) => `<label class="wide">${label}<textarea name="${key}" rows="4">${escape(value)}</textarea></label>`;
const empty = message => `<p class="empty">${message}</p>`;
const button = (action, label, extra = '') => `<button type="button" data-action="${action}" ${extra}>${label}</button>`;
const headline = (title, description, actions = '') => `<div class="heading"><div><h1>${title}</h1><p>${description}</p></div><div class="actions">${actions}</div></div>`;
const lastContact = id => data.entries.filter(entry => entry.org === id && entry.section === 'interactions').map(entry => entry.date).sort().at(-1);
const orgById = id => data.organizations.find(org => org.id === id);
const appName = (id = appId) => raw.apps.find(item => item.id === id)?.name || '';
const appLabel = () => escape(appName());
const currentApp = () => raw.apps.find(item => item.id === appId);
const scoreOf = org => scoreOrganization({ org, app: currentApp(), entries: data.entries, today: today() });
const scoreBadge = result => `<span class="score ${scoreLevel(result.score)}" title="${escape(scoreSummary(result))}">${result.score}${result.override ? '*' : ''}</span>`;
const appFocuses = () => raw.apps.find(item => item.id === appId)?.focuses || [];
// Keep a value that was removed from the app's list selectable until it is changed.
const focusOptions = current => [['', 'Not set'], ...appFocuses(), ...(current && !appFocuses().includes(current) ? [current] : [])];
function derive() {
  data = {
    ...raw,
    organizations: raw.organizations.filter(org => org.campaigns[appId]).map(org => ({ ...org, ...org.campaigns[appId] })),
    entries: raw.entries.filter(entry => !entry.app || entry.app === appId),
    candidates: raw.candidates.filter(item => item.app === appId),
    runs: raw.runs.filter(run => run.app === appId).slice(0, 14),
  };
}
const getEntries = section => data.entries.filter(entry => entry.section === section);
const openTasks = () => getEntries('tasks').filter(task => task.status !== 'completed');
const overdue = task => task.status !== 'completed' && task.dueDate && task.dueDate < today();
function mapDates() {
  const events = data.organizations.flatMap(org => org.history.some(row => row.partnering) ? org.history.map(event => event.date) : []);
  if (events.length) {
    const first = new Date(events.sort()[0]);
    first.setUTCDate(first.getUTCDate() - 1);
    events.push(first.toISOString().slice(0, 10));
  }
  return [...new Set([...events, today()])].sort();
}

// As in Engage's county map: stacked copies of the outline, each nudged down a little,
// give the map a thin extruded edge, and a soft shadow underneath makes it float.
const SLAB_LAYERS = 14;
const SLAB_STEP = 1.4;
const SLAB_TOP = [190, 207, 196];
const SLAB_BOTTOM = [128, 152, 138];
const slabColor = i => `rgb(${SLAB_TOP.map((c, k) => Math.round(c + (SLAB_BOTTOM[k] - c) * i / (SLAB_LAYERS - 1))).join(' ')})`;
function mapSlab() {
  const outline = map.map(({ path }) => path).join('');
  const layers = Array.from({ length: SLAB_LAYERS }, (_, i) => SLAB_LAYERS - 1 - i)
    .map(i => `<path d="${outline}" fill="${slabColor(i)}" stroke="${slabColor(i)}" transform="translate(0 ${((i + 1) * SLAB_STEP).toFixed(1)})"></path>`).join('');
  return `<defs><radialGradient id="map-shadow"><stop offset="0" stop-color="#182b25" stop-opacity=".26"></stop><stop offset="1" stop-color="#182b25" stop-opacity="0"></stop></radialGradient></defs>
    <ellipse class="map-shadow" cx="450" cy="600" rx="440" ry="42" fill="url(#map-shadow)"></ellipse><g class="map-slab" aria-hidden="true">${layers}</g>`;
}

function mapPanel() {
  const dates = mapDates();
  const index = Math.min(dateIndex ?? dates.length - 1, dates.length - 1);
  const date = dates[index];
  const counts = countsAt(data.organizations, date);
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const paths = map.map(({ code, path }) => {
    const count = counts[code] || 0;
    const level = count > 9 ? 4 : count > 4 ? 3 : count > 1 ? 2 : count;
    const label = `${states[code].name}: ${count} active partners`;
    return `<a href="#directory" data-action="state" data-state="${code}" aria-label="${label}" aria-pressed="${filter.state === code}"><title>${label}</title><path class="level-${level}" d="${path}"></path></a>`;
  }).join('');
  return `<section class="panel map-panel">
    <div class="panel-head"><div><h2>U.S. partner growth</h2><p>Select a state to explore organizations.</p></div><div class="map-total"><strong>${total}</strong> active partners</div></div>
    ${map.length ? `<svg class="map" viewBox="-62 8 1025 650" role="group" aria-label="United States map by active partners">${mapSlab()}<g class="map-top">${paths}</g></svg>` : empty(mapError || 'Loading state boundaries…')}
    <div class="map-controls">${button('play', playback ? 'Pause' : 'Play history', dates.length < 2 ? 'disabled' : '')}
      <label>As of <strong>${date}</strong><input aria-label="Partner history date" id="history" type="range" min="0" max="${dates.length - 1}" value="${index}" ${dates.length < 2 ? 'disabled' : ''}></label>
      <div class="legend" aria-label="Active partners by state">${['0', '1', '2–4', '5–9', '10+'].map((label, i) => `<span><i class="level-${i}"></i>${label}</span>`).join('')}</div>
    </div>
  </section>`;
}

function filteredOrganizations() {
  const query = filter.q.trim().toLowerCase();
  return data.organizations.filter(org => (!filter.state || org.state === filter.state) &&
    (!filter.type || org.type === filter.type) && (!filter.focus || org.focus === filter.focus) &&
    (!filter.status || org.status === filter.status) &&
    (!query || [org.name, org.city, org.state, org.summary].some(text => text.toLowerCase().includes(query))))
    .map(org => ({ ...org, score: scoreOf(org) }))
    .sort((a, b) => filter.sort === 'contact' ? (lastContact(b.id) || '').localeCompare(lastContact(a.id) || '')
      : filter.sort === 'score' ? b.score.score - a.score.score || a.name.localeCompare(b.name) : a.name.localeCompare(b.name));
}

const alsoIn = org => {
  const others = raw.apps.filter(item => item.id !== appId && org.campaigns[item.id]).map(item => item.name);
  return others.length ? ` · Also ${escape(others.join(', '))}` : '';
};

function directoryTable() {
  const rows = filteredOrganizations();
  return rows.length ? `<div class="table-wrap"><table><thead><tr><th>Organization</th><th title="Likelihood, 10 = most likely">Score</th><th>Type</th>${appFocuses().length ? '<th>Focus</th>' : ''}<th>Status</th><th>Last contact</th></tr></thead><tbody>
    ${rows.map(org => `<tr><td>${orgLink(org)}<small>${escape([org.city, org.state].filter(Boolean).join(', '))} · ${escape(org.scope)}${alsoIn(org)}</small></td><td>${scoreBadge(org.score)}</td><td>${escape(org.type)}</td>${appFocuses().length ? `<td>${escape(org.focus)}</td>` : ''}<td>${badge(statuses[org.status])}</td><td>${lastContact(org.id) || 'Never'}</td></tr>`).join('')}</tbody></table></div>` : empty(data.organizations.length ? 'No organizations match these filters.' : `Add an organization you're marketing ${appLabel()} to, import a CSV, or review candidates from Discovery.`);
}

function directory() {
  return headline(`${appLabel()} outreach`, `Track the organizations you're marketing ${appLabel()} to across the United States.`, button('new-org', 'Add organization', 'class="primary"')) +
    `<div class="metrics"><a href="#directory" data-action="partners"><strong>${data.organizations.filter(org => org.status === 'partnering').length}</strong> Partner organizations</a>
    <a href="#tasks" data-action="open-tasks"><strong>${openTasks().length}</strong> Open tasks</a>
    <a href="#tasks" data-action="overdue"><strong>${openTasks().filter(overdue).length}</strong> Overdue follow-ups</a></div>
    <div id="map-panel">${mapPanel()}</div>
    <section class="panel directory"><div class="panel-head"><h2>Organizations</h2><div class="actions">${button('import', 'Import CSV')} ${button('export', 'Export CSV')}</div></div>
    <div class="filters">
      <label>Search<input data-filter="q" type="search" placeholder="Name, city, or program" value="${escape(filter.q)}"></label>
      ${[['state','State',stateOptions], ['type','Type',types], ...(appFocuses().length ? [['focus','Focus',appFocuses()]] : []), ['status','Status',statusOptions], ['sort','Sort by',[['score','Score'],['name','Name'],['contact','Last contact']]]].map(([key, label, items]) => `<label>${label}<select data-filter="${key}">${options(key === 'sort' ? items : [['','All'], ...items], filter[key])}</select></label>`).join('')}
    </div><div id="directory-table">${directoryTable()}</div></section>`;
}

function organizationFields(org = {}, { status: includeStatus = false, focus: includeFocus = false } = {}) {
  return textField('name', 'Organization name', org.name, 'text', true) + selectField('type', 'Type', types, org.type) +
    (includeFocus && appFocuses().length ? selectField('focus', `Focus in ${appLabel()}`, focusOptions(org.focus), org.focus || '') : '') +
    selectField('scope', 'Scope', scopes, org.scope) +
    selectField('state', 'State', [['','Choose state'], ...stateOptions], org.state) + textField('city', 'City', org.city) +
    textField('address', 'Street address', org.address) + textField('website', 'Website', org.website, 'url') +
    textField('email', 'Email', org.email, 'email') + textField('phone', 'Phone', org.phone, 'tel') +
    (includeStatus ? selectField('status', `Status in ${appLabel()}`, statusOptions, org.status || 'unreached') : '') +
    area('summary', 'Program details', org.summary);
}

const sections = { 'Staff / Contacts': 'contacts', Interactions: 'interactions', Tasks: 'tasks', Notes: 'notes', Signups: 'signups' };
const sectionLabels = { contacts: 'contact', interactions: 'interaction', tasks: 'task', notes: 'note', signups: 'signup' };

function entryFields(section, entry = {}) {
  switch (section) {
    case 'contacts': return textField('name', 'Name', entry.name, 'text', true) + textField('role', 'Role', entry.role) +
      textField('email', 'Email', entry.email, 'email') + textField('phone', 'Phone', entry.phone, 'tel');
    case 'interactions': return selectField('type', 'Interaction type', enumOptions(interactions), entry.type || 'meeting') +
      textField('date', 'Date', entry.date || today(), 'date', true) + textField('subject', 'Subject', entry.subject, 'text', true) +
      area('notes', 'Notes', entry.notes) + (entry.id ? '' : '<label class="wide inline"><input name="suggest" type="checkbox" checked> Review suggested follow-up after saving</label>');
    case 'tasks': return textField('title', 'Task', entry.title, 'text', true) + textField('owner', 'Assigned to', entry.owner) +
      textField('dueDate', 'Due date', entry.dueDate, 'date') + selectField('priority', 'Priority', enumOptions(priorities), entry.priority || 'medium') +
      selectField('status', 'Status', enumOptions(taskStatuses), entry.status || 'open');
    case 'notes': return area('text', 'Note', entry.text);
    case 'signups': return textField('name', 'Name', entry.name, 'text', true) + textField('email', 'Email', entry.email, 'email') +
      textField('interest', 'Interest', entry.interest) + selectField('status', 'Status', ['New', 'Needs follow-up', 'Connected'], entry.status);
  }
}

function entryList(entries, section, showOrg = false) {
  if (!entries.length) return empty(`No ${section} to show.`);
  return `<div class="entries">${entries.map(entry => {
    const title = entry.name || entry.subject || entry.title || 'Note';
    const metadata = {
      contacts: [entry.role, entry.email, entry.phone],
      interactions: [interactions[entry.type]?.label, entry.date],
      tasks: [entry.owner, entry.dueDate && `Due ${entry.dueDate}`, priorities[entry.priority]?.label, overdue(entry) ? 'Overdue' : taskStatuses[entry.status]?.label],
      notes: [entry.createdOn],
      signups: [entry.email, entry.interest, entry.status],
    }[section].filter(Boolean).map(escape).join(' · ');
    return `<article><div><h3>${escape(title)}</h3><p>${showOrg ? orgLink(orgById(entry.org)) + (metadata ? ' · ' : '') : ''}${metadata}</p>${entry.notes || entry.text ? `<p class="note">${escape(entry.notes || entry.text)}</p>` : ''}</div>
      <div class="actions">${section === 'tasks' && entry.status !== 'completed' ? button('complete-task', 'Complete', `data-id="${entry.id}"`) : ''}${button('edit-entry','Edit',`data-id="${entry.id}"`)}${showOrg ? '' : button('delete-entry','Remove',`data-id="${entry.id}"`)}</div></article>`;
  }).join('')}</div>`;
}

function profile(org) {
  if (!org) return '<p>Organization not found. <a href="#directory">Back to directory</a></p>';
  const inApp = Boolean(org.campaigns[appId]);
  // Contacts are shared; everything else belongs to the selected app.
  const tabs = inApp ? Object.keys(sections) : ['Staff / Contacts'];
  if (!inApp && selectedSection !== 'Overview' && !tabs.includes(selectedSection)) selectedSection = 'Overview';
  const section = sections[selectedSection];
  const chips = raw.apps.filter(item => org.campaigns[item.id]).map(item => button('switch-app',
    `${escape(item.name)} · ${escape(statuses[org.campaigns[item.id].status].label)}`, `data-value="${escape(item.id)}" aria-pressed="${item.id === appId}"`)).join('');
  const details = [['Address', [org.address, org.city, org.state].filter(Boolean).join(', ')], ['Website', org.website], ['Email', org.email], ['Phone', org.phone], ['Last contact', lastContact(org.id) || 'Never'], ['Discovered', org.discoveredOn], ['Source', org.source]];
  return `<a class="back" href="#directory">← Directory</a>` + headline(escape(org.name), escape([org.type, org.focus, org.scope, states[org.state].name].filter(Boolean).join(' · ')),
    button('edit-org', 'Edit profile') + (inApp ? button('log', 'Log interaction', 'class="primary"') : '')) +
    `<div class="app-chips" aria-label="Apps marketed to this organization">${chips}</div>
    ${inApp ? `<div class="profile-status"><label>Status in ${appLabel()}<select id="org-status">${options(statusOptions, org.status)}</select></label>${appFocuses().length ? `<label>Focus in ${appLabel()}<select id="org-focus">${options(focusOptions(org.focus), org.focus || '')}</select></label>` : ''}${button('remove-from-app', `Remove from ${appLabel()}`)}</div>`
      + scorePanel(org)
      : `<section class="panel not-in-app"><p>You aren't marketing ${appLabel()} to ${escape(org.name)} yet.</p>${button('add-to-app', `Add to ${appLabel()}`, 'class="primary"')}</section>`}
    <div class="tabs" aria-label="Profile sections">${['Overview', ...tabs].map(label => button('section', label, `data-section="${label}" aria-pressed="${selectedSection === label}"`)).join('')}</div>
    <section class="panel"><div class="panel-head"><h2>${selectedSection}</h2>${section ? button('new-entry', 'Add ' + sectionLabels[section], `data-section="${section}" class="primary"`) : ''}</div>
      ${section ? entryList(getEntries(section).filter(entry => entry.org === org.id).reverse(), section) :
        `<dl>${details.filter(([, value]) => value).map(([label, value]) => `<div><dt>${label}</dt><dd>${['Website','Source'].includes(label) ? `<a href="${escape(value)}" target="_blank" rel="noopener noreferrer">${escape(value)}</a>` : escape(value)}</dd></div>`).join('')}</dl>
        ${org.summary ? `<p class="note">${escape(org.summary)}</p>` : ''}`}
    </section>`;
}

function scorePanel(org) {
  const result = scoreOf(org);
  const items = result.parts.map(part => `<div><h3>${part.name} <span>${part.items.reduce((sum, item) => sum + item.points, 0)}/${part.items.reduce((sum, item) => sum + item.max, 0)}</span></h3><ul>${part.items.map(item =>
    `<li class="${item.points ? 'earned' : ''}">${item.points ? '✓' : '○'} ${escape(item.label)}${item.max > 1 ? ` (${item.max} pts)` : ''}</li>`).join('')}</ul></div>`).join('');
  return `<section class="panel score-panel"><div class="panel-head"><div><h2>Likelihood ${scoreBadge(result)} <small>out of 10</small></h2>
    <p>${result.override ? `Set by hand${result.override.reason ? ': ' + escape(result.override.reason) : ''}. Calculated score: ${result.computed}.` : result.note ? escape(result.note) + '.' : `How likely ${escape(org.name)} is to take up ${appLabel()}, from fit, reachability, and momentum.`}</p></div>
    <div class="actions">${button('override-score', result.override ? 'Change score' : 'Adjust score')}${result.override ? button('clear-override', 'Use calculated score') : ''}</div></div>
    <div class="score-parts">${items}</div></section>`;
}

function tasksPage() {
  const rows = taskFilter === 'all' ? getEntries('tasks') : taskFilter === 'overdue' ? openTasks().filter(overdue) : openTasks();
  rows.sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999'));
  return headline('Follow-ups', `Review open, overdue, and completed ${appLabel()} outreach tasks.`) +
    `<section class="panel"><div class="tabs">${[['open','Open'],['overdue','Overdue'],['all','All']].map(([value,label]) => button('task-filter', label, `data-value="${value}" aria-pressed="${taskFilter === value}"`)).join('')}</div>${entryList(rows, 'tasks', true)}</section>`;
}

function signupsPage() {
  const rows = getEntries('signups').filter(entry => signupFilter === 'All' || entry.status === signupFilter);
  return headline('Signups', `View ${appLabel()} signup interests and follow-up status across organizations.`, button('export-signups', 'Export CSV')) +
    `<section class="panel"><div class="tabs">${['All','New','Needs follow-up','Connected'].map(label => button('signup-filter', label, `data-value="${label}" aria-pressed="${signupFilter === label}"`)).join('')}</div>${entryList(rows, 'signups', true)}</section>`;
}

function reportRows() {
  const counts = countsAt(data.organizations, today());
  return stateOptions.map(([code, state]) => ({
    state, organizations: data.organizations.filter(org => org.state === code).length, partners: counts[code] || 0,
    interactions: getEntries('interactions').filter(entry => orgById(entry.org)?.state === code).length,
    openTasks: openTasks().filter(entry => orgById(entry.org)?.state === code).length,
  })).filter(row => row.organizations);
}

function reportsPage() {
  const rows = reportRows();
  return headline('Outreach reports', `Compare ${appLabel()} outreach and partnerships by state.`, button('export-report', 'Export CSV')) +
    `<section class="panel"><h2>State totals</h2>${rows.length ? `<div class="table-wrap"><table><thead><tr><th>State</th><th>Organizations</th><th>Active partners</th><th>Interactions</th><th>Open tasks</th></tr></thead><tbody>${rows.map(row => `<tr>${Object.values(row).map(value => `<td>${escape(value)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : empty('State totals will appear when organizations are added.')}</section>`;
}

function discoveryPage() {
  const settings = raw.apps.find(item => item.id === appId)?.discovery || { topics: [], keywords: [] };
  const viaSwan = data.discoverySource === 'swan' && settings.swan;
  const ready = viaSwan || (data.braveConfigured && settings.topics.length);
  const status = !data.discoveryEnabled
    ? 'Set DISCOVERY_SOURCE=swan or configure BRAVE_SEARCH_API_KEY on the server to enable daily discovery.'
    : ready ? `Runs daily at ${String(data.discoveryHour).padStart(2,'0')}:00 Eastern. Review candidates before adding them to ${appLabel()} outreach.`
    : settings.topics.length ? `${appLabel()} has search topics, but searching needs BRAVE_SEARCH_API_KEY on the server.`
    : `Discovery isn't set up for ${appLabel()} yet. Add search topics to start finding organizations.`;
  const summary = [
    settings.topics.length && `<div><dt>Searches</dt><dd>${settings.topics.map(escape).join(' · ')}</dd></div>`,
    settings.keywords.length && `<div><dt>Must mention</dt><dd>${settings.keywords.map(escape).join(' · ')}</dd></div>`,
    viaSwan && '<div><dt>Directory</dt><dd>Pennsylvania SWAN adoption network</dd></div>',
  ].filter(Boolean).join('');
  return headline(`${appLabel()} discovery`, status, button('discovery-settings', 'Discovery settings', ready ? '' : 'class="primary"')) +
    (summary ? `<section class="panel"><h2>What ${appLabel()} looks for</h2><dl>${summary}</dl></section>` : '') +
    `<section class="panel"><h2>Review queue</h2>${data.candidates.length ? `<div class="entries">${data.candidates.map(item => `<article><div><h3>${escape(item.name)}</h3><p>${states[item.state].name} · Found ${item.discoveredOn}</p><p>${escape(item.summary)}</p><a href="${escape(item.source)}" target="_blank" rel="noopener noreferrer">View source</a></div><div class="actions">${button('approve','Review',`data-id="${item.id}" class="primary"`)}${button('dismiss','Dismiss',`data-id="${item.id}"`)}</div></article>`).join('')}</div>` : empty('No candidates waiting for review.')}</section>
    <section class="panel"><h2>Run history</h2>${data.runs.length ? `<ul>${data.runs.map(run => `<li>${run.day} · ${escape(run.status)}${run.area ? ' · ' + escape(run.area) : ''}${run.added !== undefined ? ` · ${run.added} new candidates` : ''}${run.error ? ` · ${escape(run.error)}` : ''}</li>`).join('')}</ul>` : empty('No discovery runs yet.')}</section>`;
}

function discoverySettings(item, back) {
  const settings = item.discovery;
  const lines = (key, label, values, hint) => `<label class="wide">${label}<textarea name="${key}" rows="4">${escape(values.join('\n'))}</textarea><small>${hint}</small></label>`;
  edit(`${escape(item.name)} discovery`,
    `<p class="wide">Discovery searches the web once a day, five states at a time, and queues what it finds for you to review in ${escape(item.name)}.</p>` +
    lines('topics', 'Search topics', settings.topics, 'One per line, up to 4. Each is searched with a state name, e.g. "Ohio church stewardship ministry".') +
    lines('keywords', 'Keep results that mention', settings.keywords, 'One word or phrase per line, up to 20. Leave blank to keep every result.') +
    (data.discoverySource === 'swan' ? `<label class="wide inline"><input name="swan" type="checkbox"${settings.swan ? ' checked' : ''}> Also check the Pennsylvania SWAN adoption network directory</label>` : ''),
    async values => {
      const split = text => (text || '').split('\n').map(line => line.trim()).filter(Boolean);
      const discovery = { topics: split(values.topics), keywords: split(values.keywords), swan: data.discoverySource === 'swan' ? values.swan === 'on' : settings.swan };
      if (discovery.topics.length > 4) throw new Error('Use at most 4 search topics.');
      await request('/apps/' + item.id, 'PUT', { discovery });
      return back;
    }, 'Save');
}

function render() {
  const [page, id] = (location.hash.slice(1) || 'directory').split('/');
  if (id !== selectedId) selectedSection = 'Overview';
  selectedId = id;
  if (page !== 'directory' && playback) {
    clearInterval(playback);
    playback = null;
  }
  const views = { directory, tasks: tasksPage, signups: signupsPage, reports: reportsPage, discovery: discoveryPage };
  app.innerHTML = page === 'organization' ? profile(orgById(id) || raw.organizations.find(org => org.id === id)) : (views[page] || directory)();
  document.querySelectorAll('nav a').forEach(link => {
    if (link.hash === '#' + (page === 'organization' ? 'directory' : page)) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  });
  setTimeout(celebrateNext, 300);
}

function refreshMap() {
  const panel = document.querySelector('#map-panel');
  if (panel) panel.innerHTML = mapPanel();
}

// As in Engage: organizations that newly became partners are celebrated over
// their state on the map. A large jump is a first load or an import, not a
// single change, so it is skipped.
let celebrations = [];
let celebrating = false;
let fireworks;
const partnerIds = () => new Set(data.organizations.filter(org => org.status === 'partnering').map(org => org.id));

function setData(next, initial = false) {
  const before = partnerIds();
  raw = next;
  if (!raw.apps.some(item => item.id === appId)) {
    // Open the first app that has organizations, so existing work is visible.
    appId = (raw.apps.find(item => raw.organizations.some(org => org.campaigns[item.id])) || raw.apps[0])?.id || '';
    initial = true;
  }
  derive();
  renderSwitcher();
  renderAccount();
  const fresh = [...partnerIds()].filter(id => !before.has(id));
  if (!initial && fresh.length && fresh.length <= 3) celebrations.push(...fresh);
}

function celebrateNext() {
  const svg = document.querySelector('.map');
  if (celebrating || !celebrations.length || !svg || dialog.open || playback || (dateIndex ?? Infinity) < mapDates().length - 1) return;
  const org = orgById(celebrations.shift());
  if (!org || org.status !== 'partnering') return celebrateNext();
  celebrating = true;
  const area = svg.getBoundingClientRect();
  const shape = svg.querySelector(`.map-top a[data-state="${org.state}"]`)?.getBoundingClientRect();
  const x = shape ? shape.left + shape.width / 2 : area.left + area.width / 2;
  const y = shape ? shape.top + shape.height / 2 : area.top + area.height / 2;
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    fireworks ||= createFireworks();
    fireworks.launch(x, y, Math.min(area.bottom, window.innerHeight));
  }
  const cheer = document.createElement('div');
  cheer.className = 'cheer';
  cheer.setAttribute('role', 'status');
  cheer.append(Object.assign(document.createElement('strong'), { textContent: org.name }), ` is now a ${appName()} partner 🎉`);
  cheer.style.top = `${Math.max(12, area.top + 8)}px`;
  document.body.append(cheer);
  setTimeout(() => {
    cheer.remove();
    celebrating = false;
    celebrateNext();
  }, 4200);
}

function renderSwitcher() {
  document.querySelector('#app-switch').innerHTML = raw.apps.map(item =>
    `<button type="button" data-action="switch-app" data-value="${escape(item.id)}" aria-pressed="${item.id === appId}">${escape(item.name)}</button>`).join('') +
    '<button type="button" data-action="add-app" aria-label="Add app" title="Add app">+</button>' +
    '<button type="button" data-action="manage-apps" aria-label="Manage apps" title="Manage apps">⋯</button>';
}

function switchApp(id) {
  if (!raw.apps.some(item => item.id === id)) return;
  appId = id;
  localStorage.setItem('align.app', id);
  celebrations = [];
  clearInterval(playback);
  playback = null;
  dateIndex = null;
  filter.focus = '';
  derive();
  renderSwitcher();
  render();
}

async function refresh(initial = false) {
  setData(await request(), initial);
  render();
}

function edit(title, fields, save, label = 'Save') {
  if (dialog.open) dialog.close();
  dialog.innerHTML = `<form><div class="panel-head"><h2>${title}</h2><button type="button" data-close aria-label="Close">×</button></div>
    <div class="fields">${fields}</div><p class="error" role="alert"></p><div class="actions end"><button type="button" data-close>Cancel</button><button class="primary" type="submit">${label}</button></div></form>`;
  dialog.setAttribute('aria-label', title);
  const form = dialog.querySelector('form');
  dialog.querySelectorAll('[data-close]').forEach(control => control.addEventListener('click', () => dialog.close()));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = event.submitter;
    submit.disabled = true;
    try {
      const next = await save(Object.fromEntries(new FormData(form)));
      dialog.close();
      try {
        await refresh();
      } catch {
        reportError('The change was saved, but the workspace could not refresh. Reload the page.');
      }
      next?.();
    } catch (error) {
      form.querySelector('.error').textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  dialog.showModal();
}

function editOrg(org) {
  edit(org ? 'Edit organization' : `Add organization to ${appLabel()}`, organizationFields(org, org ? {} : { status: true, focus: true }), async values => {
    await request(org ? '/organizations/' + org.id : '/organizations', org ? 'PUT' : 'POST', { ...values, app: appId });
  });
}

function editEntry(org, section, entry) {
  const label = sectionLabels[section];
  edit(entry?.id ? 'Edit ' + label : 'Add ' + label, entryFields(section, entry), async values => {
    await request(`/organizations/${org}/${section}${entry?.id ? '/' + entry.id : ''}`, entry?.id ? 'PUT' : 'POST', { ...values, app: appId });
    if (section === 'interactions' && values.suggest) {
      const suggestion = suggestFromInteractionNotes(values.notes, today()).followUp;
      if (suggestion) return () => editEntry(org, 'tasks', suggestion);
    }
  });
}

function reportError(message) {
  let notice = document.querySelector('#notice');
  if (!notice) {
    notice = document.createElement('p');
    notice.id = 'notice';
    notice.className = 'error';
    notice.setAttribute('role', 'alert');
    app.prepend(notice);
  }
  notice.textContent = message;
}

function setDirectoryFilter(key, value) {
  filter[key] = value;
  const input = document.querySelector(`[data-filter="${key}"]`);
  if (input) input.value = value;
  const table = document.querySelector('#directory-table');
  if (table) table.innerHTML = directoryTable();
}

app.addEventListener('input', event => {
  const input = event.target;
  if (input.dataset.filter === 'q') setDirectoryFilter('q', input.value);
  if (input.id === 'history') {
    dateIndex = Number(input.value);
    const panel = document.querySelector('#map-panel');
    const existing = input;
    refreshMap();
    // Keep the active range control in place while the user drags it.
    const replacement = panel.querySelector('#history');
    replacement.replaceWith(existing);
    existing.focus();
  }
});

app.addEventListener('change', async event => {
  const input = event.target;
  try {
    if (input.dataset.filter && input.dataset.filter !== 'q') {
      setDirectoryFilter(input.dataset.filter, input.value);
      if (input.dataset.filter === 'state') refreshMap();
    }
    if (input.id === 'org-status' || input.id === 'org-focus') {
      const org = orgById(selectedId);
      await request(`/organizations/${org.id}/campaigns/${appId}`, 'PUT', { [input.id === 'org-status' ? 'status' : 'focus']: input.value });
      await refresh();
    }
  } catch (error) {
    if (input.id === 'org-status') input.value = orgById(selectedId)?.status;
    if (input.id === 'org-focus') input.value = orgById(selectedId)?.focus || '';
    reportError(error.message);
  }
});

app.addEventListener('click', async event => {
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const { action, id, section, state, value } = control.dataset;
  const entry = data.entries.find(item => item.id === id);
  const org = orgById(selectedId) || raw.organizations.find(item => item.id === selectedId);
  try {
    switch (action) {
      case 'switch-app': switchApp(value); break;
      case 'state':
        event.preventDefault();
        setDirectoryFilter('state', filter.state === state ? '' : state);
        refreshMap();
        document.querySelector('.directory').scrollIntoView({ block: 'start' });
        break;
      case 'play': {
        if (playback) {
          clearInterval(playback);
          playback = null;
        } else {
          dateIndex = 0;
          playback = setInterval(() => {
            if (++dateIndex >= mapDates().length - 1) {
              clearInterval(playback);
              playback = null;
            }
            refreshMap();
          }, 850);
        }
        refreshMap();
        break;
      }
      case 'partners':
        event.preventDefault();
        setDirectoryFilter('status', filter.status === 'partnering' ? '' : 'partnering');
        document.querySelector('.directory').scrollIntoView({ block: 'start' });
        break;
      case 'open-tasks': taskFilter = 'open'; break;
      case 'overdue': taskFilter = 'overdue'; break;
      case 'task-filter': taskFilter = value; render(); break;
      case 'signup-filter': signupFilter = value; render(); break;
      case 'section': selectedSection = section; render(); break;
      case 'discovery-settings': discoverySettings(raw.apps.find(item => item.id === appId)); break;
      case 'new-org': editOrg(); break;
      case 'override-score': {
        const current = scoreOf(org);
        edit('Adjust score', `<p class="wide">Set ${escape(org.name)}'s ${appLabel()} score by hand when you know something the calculation doesn't. The calculated score is ${current.computed}.</p>` +
          textField('score', 'Score (1–10)', current.override?.score ?? current.computed, 'number', true) + textField('reason', 'Reason', current.override?.reason),
          async values => {
            await request(`/organizations/${org.id}/campaigns/${appId}`, 'PUT', { override: { score: Number(values.score), reason: values.reason } });
          }, 'Save score');
        break;
      }
      case 'clear-override':
        await request(`/organizations/${org.id}/campaigns/${appId}`, 'PUT', { override: null });
        await refresh();
        break;
      case 'add-to-app':
        await request(`/organizations/${selectedId}/campaigns/${appId}`, 'PUT', { status: 'unreached' });
        await refresh();
        break;
      case 'remove-from-app': {
        const only = Object.keys(org.campaigns).length === 1;
        edit(`Remove from ${appLabel()}`, `<p class="wide">Remove ${escape(org.name)} from ${appLabel()}? Its ${appLabel()} status, interactions, tasks, notes, and signups will be deleted.${only ? ` It isn't in any other app, so the organization and its contacts will be deleted too.` : ''}</p>`, async () => {
          const result = await request(`/organizations/${org.id}/campaigns/${appId}`, 'DELETE');
          if (result.deleted) return () => { location.hash = '#directory'; };
        }, 'Remove');
        break;
      }
      case 'edit-org': editOrg(org); break;
      case 'log': editEntry(org.id, 'interactions'); break;
      case 'new-entry': editEntry(org.id, section); break;
      case 'edit-entry': editEntry(entry.org, entry.section, entry); break;
      case 'complete-task':
        await request(`/organizations/${entry.org}/tasks/${entry.id}`, 'PUT', { status: 'completed' });
        await refresh();
        break;
      case 'delete-entry':
        edit('Remove ' + sectionLabels[entry.section], '<p class="wide">Remove this entry from the organization profile?</p>', async () => {
          await request(`/organizations/${entry.org}/${entry.section}/${entry.id}`, 'DELETE');
        }, 'Remove');
        break;
      case 'export': downloadCsv(`${appId}-organizations.csv`, [...csvFields, 'score'], filteredOrganizations().map(org => ({ ...org, score: org.score.score }))); break;
      case 'export-report': downloadCsv(`${appId}-outreach-by-state.csv`, ['state','organizations','partners','interactions','openTasks'], reportRows()); break;
      case 'export-signups': downloadCsv(`${appId}-signups.csv`, ['organization','name','email','interest','status'], getEntries('signups').map(item => ({ ...item, organization: orgById(item.org).name }))); break;
      case 'import':
        edit('Import organizations', `<p class="wide">Organizations are added to ${appLabel()}. Use a CSV with columns name, type, scope, and state, plus an optional focus column${appFocuses().length ? ` using ${escape(appFocuses().join(', '))}` : ''}. Optional columns contactName, contactRole, contactEmail, and contactPhone add a staff contact, and task adds an open follow-up task. Use two-letter state codes and the same type and scope values as the organization form.</p><label class="wide">CSV file<input name="file" type="file" accept=".csv,text/csv" required></label>`, async ({ file }) => {
          if (file.size > 1_000_000) throw new Error('Choose a file smaller than 1 MB.');
          const rows = parseCsv(await file.text());
          if (!rows.length) throw new Error('The file contains no organizations.');
          await request('/import', 'POST', { app: appId, rows });
        }, 'Import');
        break;
      case 'approve': {
        const candidate = data.candidates.find(item => item.id === id);
        edit('Review discovered organization', organizationFields(candidate, { focus: true }), async values => {
          await request('/candidates/' + id, 'POST', { ...values, action: 'approve', app: appId });
        }, `Add to ${appLabel()} as unreached`);
        break;
      }
      case 'dismiss':
        edit('Dismiss candidate', '<p class="wide">Remove this candidate from the review queue?</p>', async () => {
          await request('/candidates/' + id, 'POST', { action: 'dismiss' });
        }, 'Dismiss');
        break;
    }
  } catch (error) {
    reportError(error.message);
  }
});

window.addEventListener('hashchange', () => {
  render();
  window.scrollTo(0, 0);
});
document.querySelector('#app-switch').addEventListener('click', event => {
  const control = event.target.closest('[data-action]');
  if (control?.dataset.action === 'switch-app') switchApp(control.dataset.value);
  if (control?.dataset.action === 'manage-apps') manageApps();
  if (control?.dataset.action === 'add-app') {
    edit('Add app', `<p class="wide">Each app has its own outreach list, statuses, and follow-ups. Organizations and their contacts are shared.</p>${textField('name', 'App name', '', 'text', true)}`, async values => {
      const added = await request('/apps', 'POST', values);
      return () => switchApp(added.id);
    }, 'Add app');
  }
});
function renderAccount() {
  const me = raw.me;
  document.querySelector('#account').innerHTML = me ? `${me.role === 'owner' ? button('team', 'Team') : ''}
    <span class="who" title="${escape(me.email || 'Workspace owner')}">${escape(me.name)}</span>
    <form method="post" action="/logout"><button>Sign out</button></form>` : '';
}

const inviteEmail = (member, link, days) => {
  const first = member.name.split(/\s+/)[0];
  const subject = 'Your invite to Align-this';
  const body = `Hi ${first},\n\nYou're invited to Align-this, Lucas Align's outreach workspace for Steward, Wraparound and SBRA collab.\n\nOpen this link to choose your password (it works once and expires in ${days} days):\n${link}\n\nAfter that, sign in with ${member.email} and your password.\n`;
  return `mailto:${encodeURIComponent(member.email).replace("%40", "@")}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
};
const linkRow = ({ user: member, link, expiresInDays }) => `<article><div><h3>${escape(member.name)}</h3><p>${escape(member.email)}</p>
  <input class="invite-link" readonly value="${escape(link)}" aria-label="Invite link for ${escape(member.name)}"></div>
  <div class="actions">${button('copy-link', 'Copy link')}<a class="button primary" href="${escape(inviteEmail(member, link, expiresInDays))}" target="_blank" rel="noopener">Email invite</a></div></article>`;

async function manageTeam(links = []) {
  const members = await request('/users');
  if (dialog.open) dialog.close();
  const when = value => value ? new Date(value).toLocaleDateString() : '';
  dialog.innerHTML = `<div class="panel-head"><h2>Team</h2><button type="button" data-close aria-label="Close">×</button></div>
    ${links.length ? `<section class="new-links"><h3>Send ${links.length === 1 ? 'this link' : 'these links'}</h3>
      <p>Each link lets one person choose a password. It works once and expires in ${links[0].expiresInDays} days. <strong>Email invite</strong> opens your email app with a message ready to send; or copy the link and send it yourself.</p>
      <div class="entries">${links.map(linkRow).join('')}</div></section>` : ''}
    <div class="entries">
      <article><div><h3>${escape(raw.me.name)} <span class="badge green">Owner</span></h3><p>Signs in with ALIGN_USER and ALIGN_PASSWORD. Can invite and remove people.</p></div></article>
      ${raw.linksElsewhere ? `<p class="error" role="alert">${escape(raw.linksElsewhere)}</p>` : ''}
      ${members.map(member => `<article><div><h3>${escape(member.name)} ${member.status === 'active' ? '<span class="badge">Active</span>' : '<span class="badge amber">Invited</span>'}</h3>
        <p>${escape(member.email)}${member.status === 'active' ? (member.lastSignIn ? ` · last signed in ${when(member.lastSignIn)}` : ` · joined ${when(member.activatedAt)}`) : member.inviteExpires > Date.now() ? ` · invite expires ${when(member.inviteExpires)}` : ' · invite expired'}</p></div>
        <div class="actions">${raw.linksElsewhere ? '' : button('reinvite', member.status === 'active' ? 'Password reset link' : 'New invite link', `data-value="${escape(member.id)}"`)}${button('remove-member', 'Remove', `data-value="${escape(member.id)}" data-name="${escape(member.name)}"`)}</div></article>`).join('')}
    </div>
    <div class="actions end"><a class="button" href="/api/backup" download>Download backup</a>${raw.linksElsewhere ? '' : button('invite', 'Invite people', 'class="primary"')}</div>`;
  dialog.setAttribute('aria-label', 'Team');
  dialog.showModal();
}

function invitePeople() {
  edit('Invite people', `<p class="wide">Team members can see and change everything in every app. Only you can invite or remove people.</p>
    <label class="wide">People<textarea name="people" rows="5" placeholder="James, james@example.com" required></textarea><small>One person per line: name, then email.</small></label>`, async values => {
    const people = values.people.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
      const match = line.match(/^(.*?)[\s,;<]+([^\s,;<>]+@[^\s,;<>]+)>?$/);
      if (!match || !match[1].trim()) throw new Error(`Write "name, email" on each line. Check: ${line}`);
      return { name: match[1].trim().replace(/[,;]$/, ''), email: match[2] };
    });
    if (people.length > 20) throw new Error('Invite at most 20 people at a time.');
    const links = [];
    for (const person of people) {
      try {
        links.push(await request('/users', 'POST', person));
      } catch (error) {
        if (links.length) {
          // Show the links already made so they aren't lost.
          return () => manageTeam(links).then(() => reportError(`${error.message} The people before it were invited.`));
        }
        throw error;
      }
    }
    return () => manageTeam(links);
  }, 'Create invite links');
}

document.querySelector('#account').addEventListener('click', event => {
  if (event.target.closest('[data-action=team]')) manageTeam().catch(error => reportError(error.message));
});

function manageApps() {
  if (dialog.open) dialog.close();
  dialog.innerHTML = `<div class="panel-head"><h2>Manage apps</h2><button type="button" data-close aria-label="Close">×</button></div>
    <div class="entries">${raw.apps.map(item => {
      const count = raw.organizations.filter(org => org.campaigns[item.id]).length;
      return `<article><div><h3>${escape(item.name)}</h3><p>${count} organization${count === 1 ? '' : 's'}</p></div>
        <div class="actions">${button('app-scoring', 'Scoring', `data-value="${escape(item.id)}"`)}${button('app-focus', 'Focus', `data-value="${escape(item.id)}"`)}${button('app-discovery', 'Discovery', `data-value="${escape(item.id)}"`)}${button('rename-app', 'Rename', `data-value="${escape(item.id)}"`)}${button('delete-app', 'Delete', `data-value="${escape(item.id)}"${raw.apps.length === 1 ? ' disabled title="Keep at least one app"' : ''}`)}</div></article>`;
    }).join('')}</div>
    <div class="actions end">${button('add-app', 'Add app', 'class="primary"')}</div>`;
  dialog.setAttribute('aria-label', 'Manage apps');
  dialog.showModal();
}

function scoringSettings(item) {
  edit(`${escape(item.name)} scoring`,
    `<p class="wide">Organizations of these types get 2 fit points in ${escape(item.name)}'s score. Fit also counts a focus from ${escape(item.name)}'s list and a mention of its discovery keywords.</p>` +
    types.map(type => `<label class="inline"><input type="checkbox" name="type-${type}"${item.targetTypes?.includes(type) ? ' checked' : ''}> ${type}</label>`).join(''),
    async values => {
      await request('/apps/' + item.id, 'PUT', { targetTypes: types.filter(type => values['type-' + type] === 'on') });
      return manageApps;
    }, 'Save');
}

function focusSettings(item) {
  edit(`${escape(item.name)} focus options`,
    `<p class="wide">Focus describes what an organization is interested in for ${escape(item.name)}, such as a program or service. Leave the list empty if ${escape(item.name)} doesn't need it; the field is then hidden.</p>
    <label class="wide">Options<textarea name="focuses" rows="5">${escape(item.focuses.join('\n'))}</textarea><small>One per line, up to 12. Name one "Both" or "All" to use it when several apply. Removing an option keeps it on organizations that already use it until you change them.</small></label>`,
    async values => {
      const focuses = values.focuses.split('\n').map(line => line.trim()).filter(Boolean);
      if (focuses.length > 12) throw new Error('Use at most 12 focus options.');
      await request('/apps/' + item.id, 'PUT', { focuses });
      return manageApps;
    }, 'Save');
}

function renameApp(item) {
  edit(`Rename ${escape(item.name)}`, textField('name', 'App name', item.name, 'text', true), async values => {
    await request('/apps/' + item.id, 'PUT', values);
    return manageApps;
  }, 'Rename');
}

function deleteApp(item) {
  const name = escape(item.name);
  const orgs = raw.organizations.filter(org => org.campaigns[item.id]);
  const only = orgs.filter(org => Object.keys(org.campaigns).length === 1).length;
  const entries = raw.entries.filter(entry => entry.app === item.id).length;
  edit(`Delete ${name}`, `<p class="wide">This permanently deletes ${name} and its status for ${orgs.length} organization${orgs.length === 1 ? '' : 's'}${entries ? `, plus ${entries} ${entries === 1 ? 'entry' : 'entries'} (interactions, tasks, notes, and signups)` : ''}.${only ? ` ${only} organization${only === 1 ? ' is' : 's are'} only in ${name} and will be deleted with ${only === 1 ? 'its' : 'their'} contacts.` : ' Organizations stay in your other apps.'}</p>
    <label class="wide"><span>Type <strong>${name}</strong> to confirm</span><input name="confirm" autocomplete="off" required></label>`, async values => {
    await request('/apps/' + item.id, 'DELETE', values);
    return manageApps;
  }, 'Delete app');
}

dialog.addEventListener('click', event => {
  const control = event.target.closest('[data-action]');
  const item = raw.apps.find(entry => entry.id === control?.dataset.value);
  if (event.target.closest('[data-close]') && !dialog.querySelector('form')) dialog.close();
  if (control?.dataset.action === 'rename-app') renameApp(item);
  if (control?.dataset.action === 'app-discovery') discoverySettings(item, manageApps);
  if (control?.dataset.action === 'app-focus') focusSettings(item);
  if (control?.dataset.action === 'app-scoring') scoringSettings(item);
  if (control?.dataset.action === 'delete-app') deleteApp(item);
  if (control?.dataset.action === 'invite') invitePeople();
  if (control?.dataset.action === 'copy-link') {
    const input = control.closest('article').querySelector('.invite-link');
    input.select();
    navigator.clipboard?.writeText(input.value).then(() => { control.textContent = 'Copied'; }, () => { document.execCommand('copy'); control.textContent = 'Copied'; });
  }
  if (control?.dataset.action === 'reinvite') {
    request('/users/' + control.dataset.value + '/invite', 'POST', {}).then(result => manageTeam([result])).catch(error => reportError(error.message));
  }
  if (control?.dataset.action === 'remove-member') {
    const name = control.dataset.name;
    edit(`Remove ${escape(name)}`, `<p class="wide">${escape(name)} will be signed out and can no longer sign in. Their work in the workspace stays. You can invite them again later.</p>`, async () => {
      await request('/users/' + control.dataset.value, 'DELETE', {});
      return () => manageTeam();
    }, 'Remove');
  }
  if (control?.dataset.action === 'add-app') document.querySelector('#app-switch [data-action=add-app]').click();
});
dialog.addEventListener('close', () => setTimeout(celebrateNext, 300));
refresh(true).catch(error => reportError(error.message));
loadMap().then(result => { map = result; refreshMap(); setTimeout(celebrateNext, 300); }).catch(error => { mapError = error.message; refreshMap(); });

setInterval(async () => {
  if (location.hash !== '#discovery' || dialog.open) return;
  try {
    const next = await request();
    if (location.hash === '#discovery' && !dialog.open &&
      JSON.stringify([next.candidates, next.runs]) !== JSON.stringify([raw.candidates, raw.runs])) {
      setData(next);
      render();
    }
  } catch {
    // Keep the current results visible during transient connection failures.
  }
}, 30_000);
