import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

// Local SQLite adapter exercises the same SQL as D1; production uses env.DB.
export function localD1(filename = ':memory:') {
  const sqlite = new DatabaseSync(filename);
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec('CREATE TABLE IF NOT EXISTS _local_migrations (name TEXT PRIMARY KEY)');
  for (const name of fs.readdirSync('drizzle').filter(name => name.endsWith('.sql')).sort()) {
    if (!sqlite.prepare('SELECT name FROM _local_migrations WHERE name = ?').get(name)) {
      sqlite.exec('BEGIN');
      try {
        sqlite.exec(fs.readFileSync(`drizzle/${name}`, 'utf8'));
        sqlite.prepare('INSERT INTO _local_migrations (name) VALUES (?)').run(name);
        sqlite.exec('COMMIT');
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    }
  }
  const db = {
    sqlite,
    prepare(sql) {
      const query = sqlite.prepare(sql);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return query.get(...args) || null; },
        async all() { return { results: query.all(...args), success: true }; },
        async run() { const result = query.run(...args); return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } }; },
      };
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.all());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
  return db;
}
