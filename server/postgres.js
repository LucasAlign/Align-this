import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createTables } from './store.js';
import { createAccountTables } from './accounts.js';

// When DATABASE_URL is set, PostgreSQL holds the workspace. The app keeps
// working on an in-memory SQLite copy, so the rest of the code is unchanged:
//   1. At startup every row is loaded from PostgreSQL into the copy. If
//      PostgreSQL is empty and the old SQLite file exists, that file is copied
//      in instead and uploaded, which moves existing data across once.
//   2. Triggers record each inserted, changed or deleted row in `_changes`
//      (delete-then-insert, because a trigger's OR REPLACE is overridden by the
//      outer statement's conflict rule).
//   3. flush() writes those rows to PostgreSQL in one transaction. The server
//      flushes before answering each request, and every few seconds for
//      background work such as discovery. Failed writes stay queued and retry.
// Run one server per database: a second server would not see the first one's
// changes until it restarts.

const quote = name => `"${name.replace(/"/g, '""')}"`;
// Parents first, so entries can reference organizations while loading.
const ORDER = ['apps', 'organizations'];

function tablesOf(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_changes'").all()
    .map(({ name }) => {
      const columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all();
      const key = columns.filter(column => column.pk > 0);
      if (key.length !== 1) throw new Error(`Table ${name} needs a single-column primary key to be stored in PostgreSQL.`);
      return { name, columns: columns.map(column => column.name), key: key[0].name };
    })
    .sort((a, b) => (ORDER.includes(b.name) - ORDER.includes(a.name)) || ORDER.indexOf(a.name) - ORDER.indexOf(b.name));
}

function insertRows(db, table, rows) {
  if (!rows.length) return;
  const statement = db.prepare(`INSERT OR REPLACE INTO ${quote(table.name)} (${table.columns.map(quote).join(', ')}) VALUES (${table.columns.map(() => '?').join(', ')})`);
  for (const row of rows) statement.run(...table.columns.map(column => row[column] ?? null));
}

function watch(db, tables) {
  db.exec('CREATE TABLE IF NOT EXISTS _changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, key TEXT NOT NULL, UNIQUE (tbl, key))');
  for (const { name, key } of tables) {
    for (const [event, row] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${quote(`_track_${name}_${event}`)} AFTER ${event} ON ${quote(name)}
        BEGIN
          DELETE FROM _changes WHERE tbl = '${name.replace(/'/g, "''")}' AND key = ${row}.${quote(key)};
          INSERT INTO _changes (tbl, key) VALUES ('${name.replace(/'/g, "''")}', ${row}.${quote(key)});
        END`);
    }
  }
}

// `pool` is a pg Pool (or anything with connect() returning a client with query() and release()).
export async function openMirror({ pool, seedFile, log = console.log }) {
  const db = new DatabaseSync(':memory:');
  createTables(db);
  createAccountTables(db);
  const tables = tablesOf(db);
  for (const table of tables) {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${quote(table.name)} (${table.columns.map(column => `${quote(column)} TEXT`).join(', ')}, PRIMARY KEY (${quote(table.key)}))`);
  }
  let total = 0;
  for (const table of tables) total += Number((await pool.query(`SELECT count(*) AS n FROM ${quote(table.name)}`)).rows[0].n);

  if (total) {
    for (const table of tables) insertRows(db, table, (await pool.query(`SELECT * FROM ${quote(table.name)}`)).rows);
    watch(db, tables);
    log(`Storage: PostgreSQL (${total} rows loaded).`);
  } else {
    watch(db, tables);
    let copied = 0;
    if (seedFile && seedFile !== ':memory:' && existsSync(seedFile)) {
      const source = new DatabaseSync(seedFile, { readOnly: true });
      const present = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
      db.exec('BEGIN');
      for (const table of tables.filter(item => present.has(item.name))) {
        const rows = source.prepare(`SELECT * FROM ${quote(table.name)}`).all();
        insertRows(db, table, rows);
        copied += rows.length;
      }
      db.exec('COMMIT');
      source.close();
    }
    log(copied ? `Storage: PostgreSQL. Copying ${copied} rows from ${seedFile} into it.` : 'Storage: PostgreSQL (new, empty workspace).');
  }

  const byName = new Map(tables.map(table => [table.name, table]));
  async function write() {
    const changes = db.prepare('SELECT seq, tbl, key FROM _changes ORDER BY seq').all();
    if (!changes.length) return 0;
    // Read the rows now; later edits get their own _changes entry and a later flush.
    const work = changes.map(change => {
      const table = byName.get(change.tbl);
      return { change, table, row: db.prepare(`SELECT * FROM ${quote(table.name)} WHERE ${quote(table.key)} = ?`).get(change.key) };
    });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const { change, table, row } of work) {
        if (row) {
          const updates = table.columns.filter(column => column !== table.key).map(column => `${quote(column)} = EXCLUDED.${quote(column)}`);
          await client.query(`INSERT INTO ${quote(table.name)} (${table.columns.map(quote).join(', ')}) VALUES (${table.columns.map((_, i) => `$${i + 1}`).join(', ')})
            ON CONFLICT (${quote(table.key)}) DO ${updates.length ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`, table.columns.map(column => row[column] ?? null));
        } else {
          await client.query(`DELETE FROM ${quote(table.name)} WHERE ${quote(table.key)} = $1`, [change.key]);
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    // Only clear entries that weren't changed again while writing (a new change gets a new seq).
    const clear = db.prepare('DELETE FROM _changes WHERE seq = ?');
    for (const { change } of work) clear.run(change.seq);
    return work.length;
  }

  // Reload tables from PostgreSQL so this server sees what other servers saved
  // (Replit Autoscale runs several). Rows with changes not yet saved here are kept.
  async function reload(names) {
    const fresh = [];
    for (const name of names) fresh.push([byName.get(name), (await pool.query(`SELECT * FROM ${quote(name)}`)).rows]);
    // From here on nothing awaits, so no other request runs in between.
    const last = db.prepare('SELECT coalesce(max(seq), 0) AS n FROM _changes').get().n;
    db.exec('BEGIN');
    try {
      for (const [table, rows] of fresh) {
        const pending = new Set(db.prepare('SELECT key FROM _changes WHERE tbl = ?').all(table.name).map(row => row.key));
        const remove = db.prepare(`DELETE FROM ${quote(table.name)} WHERE ${quote(table.key)} = ?`);
        for (const { key } of db.prepare(`SELECT ${quote(table.key)} AS key FROM ${quote(table.name)}`).all()) {
          if (!pending.has(key)) remove.run(key);
        }
        insertRows(db, table, rows.filter(row => !pending.has(row[table.key])));
      }
      // The reload itself is not a change to save.
      db.prepare('DELETE FROM _changes WHERE seq > ?').run(last);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  let chain = Promise.resolve();
  let failing = false;
  const flush = () => {
    // Start after the previous flush whether or not it failed.
    chain = chain.catch(() => {}).then(write).then(count => {
      if (failing) log(`PostgreSQL is reachable again; saved ${count} queued change(s).`);
      failing = false;
      return count;
    }, error => {
      if (!failing) console.error(`Could not save to PostgreSQL; will keep retrying: ${error.message}`);
      failing = true;
      throw error;
    });
    return chain;
  };
  const pending = () => db.prepare('SELECT count(*) AS n FROM _changes').get().n;
  const timer = setInterval(() => {
    if (pending()) flush().catch(() => {});
  }, 5000);
  timer.unref();
  return { db, flush, pending, reload, close: () => clearInterval(timer) };
}
