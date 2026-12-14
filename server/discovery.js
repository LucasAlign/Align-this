import { countyForRun, discoverSwan } from './swan-discovery.js';
import { states, today } from '../src/model.js';
import { website, clean, DEFAULT_DISCOVERY, DEFAULT_FOCUSES } from './store.js';

const blocked = /(^|\.)(facebook|instagram|linkedin|yelp|youtube|reddit|wikipedia)\.com$|\.gov$/i;
const regions = Object.entries(states).filter(([code]) => code !== 'DC');
const dayNumber = day => Math.floor(Date.parse(day) / 86_400_000);

// Guesses an app's focus option from search text: the option whose first word
// starts the same way (so "Adoption" matches "adoptive"), "Both"/"All" when
// several match or none do, and blank when the app has no options.
export function guessFocus(text, focuses) {
  const lower = text.toLowerCase();
  const catchAll = focuses.find(option => /^(both|all)$/i.test(option));
  const hits = focuses.filter(option => option !== catchAll && lower.includes(option.toLowerCase().split(/\s+/)[0].slice(0, 5)));
  if (hits.length === 1) return hits[0];
  return catchAll || hits[0] || '';
}

// Guesses an organization type from its name, falling back to the first type
// the app targets.
export function guessType(name, targetTypes = []) {
  if (/church|ministr(y|ies)|parish|chapel|fellowship/i.test(name)) return 'Church';
  if (/chamber|association|alliance|council|network\b|league|guild/i.test(name)) return 'Association';
  if (/agency|department/i.test(name)) return 'Agency';
  if (/\b(inc|llc|ltd|co|company|corp)\b\.?/i.test(name) && !/foundation|nonprofit/i.test(name)) return 'Business';
  return targetTypes[0] || 'Nonprofit';
}

export async function discover({ day, apiKey, topics = DEFAULT_DISCOVERY.topics, keywords = DEFAULT_DISCOVERY.keywords, focuses = DEFAULT_FOCUSES, targetTypes = ['Church', 'Nonprofit'], fetcher = fetch, pause = () => new Promise(resolve => setTimeout(resolve, 1100)) }) {
  const wanted = keywords.map(word => word.toLowerCase());
  const relevant = text => !wanted.length || wanted.some(word => text.toLowerCase().includes(word));
  const batchSize = 5;
  const first = (dayNumber(day) * batchSize) % regions.length;
  const results = new Map();
  for (let offset = 0; offset < batchSize; offset++) {
    const [code, state] = regions[(first + offset) % regions.length];

    for (const topic of topics) {
      const url = new URL('https://api.search.brave.com/res/v1/web/search');
      url.search = new URLSearchParams({ q: `"${state.name}" ${topic}`, count: '10', country: 'us', text_decorations: 'false' });
      const response = await fetcher(url, { headers: { 'X-Subscription-Token': apiKey, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`Search request failed (HTTP ${response.status}).`);
      const body = await response.json();
      for (const hit of body.web?.results || []) {
        const source = website(hit.url);
        const name = clean(hit.profile?.name || hit.title, 180);
        const summary = clean(hit.description, 700);
        if (!source || !name || !relevant(`${name} ${summary}`)) continue;
        const host = new URL(source).hostname.replace(/^www\./, '');
        if (blocked.test(host) || results.has(host)) continue;
        results.set(host, {
          name, source, website: new URL(source).origin, state: code, summary,
          type: guessType(name, targetTypes),
          focus: guessFocus(`${name} ${summary}`, focuses),
          scope: 'Local',
        });
      }
      await pause();
    }
  }
  return [...results.values()];
}

// Runs once per Eastern day per app, after `hour`. An app runs SWAN when it has
// SWAN turned on and the server uses DISCOVERY_SOURCE=swan; otherwise it runs
// a Brave search when an API key is set and the app has topics.
export async function runDiscovery(store, { day, apiKey, useSwan, search = discover, swan = discoverSwan }) {
  for (const app of store.apps()) {
    const settings = app.discovery;
    const viaSwan = useSwan && settings.swan;
    if (!viaSwan && !(apiKey && settings.topics.length)) continue;
    const key = `${day}/${app.id}`;
    if (!store.claimRun(key)) continue;
    try {
      const county = viaSwan ? countyForRun(store.completedDiscoveryRuns('swan', app.id)) : null;
      const candidates = county ? await swan(county) : await search({ day, apiKey, topics: settings.topics, keywords: settings.keywords, focuses: app.focuses, targetTypes: app.targetTypes });
      const added = store.saveCandidates(candidates, app.id);
      store.finishRun(key, { day, app: app.id, status: 'completed', added, source: county ? 'swan' : 'brave', area: county ? county.name + ' County, PA' : 'United States' });
    } catch (error) {
      store.finishRun(key, { day, app: app.id, status: 'failed', error: error.message });
      console.error(`Discovery failed for ${app.name}:`, error.message);
    }
  }
}

export function scheduleDiscovery(store, apiKey, hour = 6, useSwan = false, sync = async () => {}) {
  if (!apiKey && !useSwan) return;
  let running = false;
  async function tick() {
    const localHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
    if (localHour < hour || running) return;
    running = true;
    try {
      await sync();
      await runDiscovery(store, { day: today(), apiKey, useSwan });
    } finally {
      running = false;
    }
  }
  void tick();
  setInterval(tick, 60_000).unref();
}
