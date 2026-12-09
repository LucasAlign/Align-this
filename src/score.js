// Likelihood score (1–10) for an organization in one app. It adds up three
// parts so the number is explainable, and a manual override always wins.
//   Fit (4):          type is one the app targets (2), focus set (1),
//                     name or details mention the app's discovery keywords (1)
//   Reachability (3): a staff contact (1), an email or phone (1), a website (1)
//   Momentum (3):     interaction in the last 90 days (1), an open task (1),
//                     status is Potential (1)
// Partners score 10; "Unable to sign" is capped at 2.

const DAY = 86_400_000;

export function scoreOrganization({ org, app, entries, today }) {
  const own = entries.filter(entry => entry.org === org.id);
  const contacts = own.filter(entry => entry.section === 'contacts');
  const text = `${org.name} ${org.summary || ''}`.toLowerCase();
  const keywords = (app.discovery?.keywords || []).map(word => word.toLowerCase());
  const recent = own.some(entry => entry.section === 'interactions' && entry.date &&
    (Date.parse(today) - Date.parse(entry.date)) / DAY <= 90);
  const check = (label, earned, points = 1) => ({ label, points: earned ? points : 0, max: points });
  const parts = [
    { name: 'Fit', items: [
      check(app.targetTypes?.length ? `${org.type} is a type ${app.name} targets` : `No target types set for ${app.name}`, app.targetTypes?.includes(org.type), 2),
      check(org.focus ? `Focus: ${org.focus}` : 'Focus not set', Boolean(org.focus)),
      check(keywords.length ? 'Mentions a discovery keyword' : 'No discovery keywords set', keywords.some(word => text.includes(word))),
    ] },
    { name: 'Reachability', items: [
      check('Has a staff contact', contacts.length > 0),
      check('Has an email or phone', Boolean(org.email || org.phone || contacts.some(contact => contact.email || contact.phone))),
      check('Has a website', Boolean(org.website)),
    ] },
    { name: 'Momentum', items: [
      check('Interaction in the last 90 days', recent),
      check('Open follow-up task', own.some(entry => entry.section === 'tasks' && entry.status !== 'completed')),
      check('Status is Potential', org.status === 'potential'),
    ] },
  ];
  const total = parts.flatMap(part => part.items).reduce((sum, item) => sum + item.points, 0);
  let computed = Math.max(1, Math.min(10, total));
  let note = '';
  if (org.status === 'partnering') { computed = 10; note = 'Already a partner'; }
  if (org.status === 'unable_to_sign') { computed = Math.min(computed, 2); note = 'Unable to sign, capped at 2'; }
  const override = org.scoreOverride || null;
  return { score: override ? override.score : computed, computed, override, note, parts };
}

export const scoreLevel = score => score >= 8 ? 'green' : score >= 5 ? 'amber' : '';

export function scoreSummary(result) {
  const lines = result.parts.map(part => `${part.name} ${part.items.reduce((sum, item) => sum + item.points, 0)}/${part.items.reduce((sum, item) => sum + item.max, 0)}`);
  if (result.note) lines.push(result.note);
  if (result.override) lines.push(`Set by hand to ${result.override.score}${result.override.reason ? ': ' + result.override.reason : ''} (calculated ${result.computed})`);
  return lines.join(' · ');
}
