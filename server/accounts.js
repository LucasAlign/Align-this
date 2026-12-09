import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';

// Team members are invited by email address. An invite is a one-time link that
// lets the person choose a password; the same kind of link resets a password.
// Only hashes of invite links, passwords and session tokens are stored.
export const INVITE_DAYS = 7;
export const SESSION_DAYS = 30;
export const MIN_PASSWORD = 10;
const DAY = 24 * 60 * 60 * 1000;

const hashToken = token => createHash('sha256').update(String(token)).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const hashPassword = (password, salt) => scryptSync(password, salt, 64).toString('hex');
const sameHex = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
export const normalizeEmail = value => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const validEmail = email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;

// Public view of a member: never includes hashes.
const view = user => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
  status: user.passwordHash ? 'active' : 'invited',
  invitedAt: user.invitedAt,
  inviteExpires: user.inviteHash ? user.inviteExpires : null,
  activatedAt: user.activatedAt || null,
  lastSignIn: user.lastSignIn || null,
});

export function createAccountTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
}

export function openAccounts(db, now = () => Date.now()) {
  createAccountTables(db);
  const all = table => db.prepare(`SELECT data FROM ${table}`).all().map(row => JSON.parse(row.data));
  const get = (table, id) => {
    const row = db.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id);
    return row ? JSON.parse(row.data) : null;
  };
  const put = (table, item) => db.prepare(`INSERT INTO ${table} VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(item.id, JSON.stringify(item));
  const remove = (table, id) => db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  const byEmail = email => all('users').find(user => user.email === email);
  const byInvite = token => {
    const hash = hashToken(token);
    const user = all('users').find(item => item.inviteHash && sameHex(item.inviteHash, hash));
    return user && user.inviteExpires > now() ? user : null;
  };
  const issueInvite = user => {
    const token = newToken();
    put('users', { ...user, inviteHash: hashToken(token), inviteExpires: now() + INVITE_DAYS * DAY, invitedAt: new Date(now()).toISOString() });
    return { user: view(get('users', user.id)), token };
  };

  return {
    list: () => all('users').map(view).sort((a, b) => a.name.localeCompare(b.name)),
    get: id => {
      const user = get('users', id);
      return user ? view(user) : null;
    },
    invite(input) {
      const name = typeof input?.name === 'string' ? input.name.trim().slice(0, 80) : '';
      const email = normalizeEmail(input?.email);
      if (!name) throw new Error('Enter a name.');
      if (!validEmail(email)) throw new Error('Enter a valid email address.');
      if (byEmail(email)) throw new Error(`${email} is already on the team.`);
      return issueInvite({ id: randomUUID(), name, email, role: 'member', createdAt: new Date(now()).toISOString() });
    },
    // A new link for someone who lost theirs or forgot their password. Their
    // current password keeps working until they choose a new one.
    reinvite(id) {
      const user = get('users', id);
      if (!user) throw new Error('That team member no longer exists.');
      return issueInvite(user);
    },
    remove(id) {
      if (!get('users', id)) throw new Error('That team member no longer exists.');
      for (const session of all('sessions').filter(item => item.userId === id)) remove('sessions', session.id);
      remove('users', id);
    },
    inviteFor: token => {
      const user = token ? byInvite(token) : null;
      return user ? view(user) : null;
    },
    acceptInvite(token, password) {
      const user = token ? byInvite(token) : null;
      if (!user) throw new Error('This invite link has expired or was already used. Ask for a new one.');
      if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw new Error(`Use a password of at least ${MIN_PASSWORD} characters.`);
      if (password.length > 200) throw new Error('Use a password of at most 200 characters.');
      const salt = randomBytes(16).toString('hex');
      const { inviteHash, inviteExpires, ...rest } = user;
      const updated = { ...rest, salt, passwordHash: hashPassword(password, salt), activatedAt: user.activatedAt || new Date(now()).toISOString() };
      put('users', updated);
      // A new password signs out the member's other devices.
      for (const session of all('sessions').filter(item => item.userId === user.id)) remove('sessions', session.id);
      return view(updated);
    },
    verify(email, password) {
      const user = byEmail(normalizeEmail(email));
      // Hash anyway so a wrong email takes as long as a wrong password.
      const actual = hashPassword(String(password || ''), user?.salt || 'no-such-user');
      if (!user?.passwordHash || !sameHex(actual, user.passwordHash)) return null;
      put('users', { ...user, lastSignIn: new Date(now()).toISOString() });
      return view(user);
    },
    startSession(userId, stamp = '') {
      const token = newToken();
      put('sessions', { id: hashToken(token), userId, stamp, expires: now() + SESSION_DAYS * DAY });
      for (const session of all('sessions').filter(item => item.expires <= now())) remove('sessions', session.id);
      return token;
    },
    session(token) {
      if (!token) return null;
      const session = get('sessions', hashToken(token));
      if (!session) return null;
      if (session.expires <= now()) {
        remove('sessions', session.id);
        return null;
      }
      return session;
    },
    endSession: token => {
      if (token) remove('sessions', hashToken(token));
    },
  };
}
