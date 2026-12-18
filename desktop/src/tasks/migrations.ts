import type { DatabaseSync } from 'node:sqlite'

// 只增表，旧版 messages 的字段、密文和用户版本号保持不动。
export function migrate(db: DatabaseSync) {
  db.exec('SAVEPOINT cw_migration')
  try {
    db.exec('CREATE TABLE IF NOT EXISTS cw_meta(name TEXT PRIMARY KEY,value BLOB NOT NULL)')
    const version = db.prepare("SELECT value FROM cw_meta WHERE name='version'").get()?.value
    if (version === undefined) {
      db.exec(`
      CREATE TABLE cw_profiles(scope TEXT PRIMARY KEY, room TEXT, peer TEXT, body BLOB NOT NULL);
      CREATE INDEX cw_room ON cw_profiles(room,peer);
      CREATE TABLE cw_contexts(scope TEXT NOT NULL, id TEXT NOT NULL, body BLOB NOT NULL,
        PRIMARY KEY(scope,id));
      CREATE TABLE cw_tasks(scope TEXT NOT NULL, id TEXT NOT NULL, context TEXT NOT NULL, work_item TEXT NOT NULL,
        revision INTEGER NOT NULL, updated INTEGER NOT NULL, state TEXT NOT NULL, body BLOB NOT NULL,
        PRIMARY KEY(scope,id));
      CREATE INDEX cw_page ON cw_tasks(scope,updated DESC,id DESC);
      CREATE INDEX cw_focus ON cw_tasks(scope,work_item,updated DESC,id DESC);
      CREATE INDEX cw_by_context ON cw_tasks(scope,context,updated DESC,id DESC);
      CREATE TABLE cw_messages(scope TEXT NOT NULL, id TEXT NOT NULL, task TEXT NOT NULL,
        digest TEXT NOT NULL, revision INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY(scope,id));
      CREATE INDEX cw_rounds ON cw_messages(scope,task,revision);
      CREATE TABLE cw_operations(scope TEXT NOT NULL,id TEXT NOT NULL, message TEXT NOT NULL,
        body BLOB NOT NULL,PRIMARY KEY(scope,id), UNIQUE(scope,message));
      CREATE TABLE cw_legacy_links(room TEXT NOT NULL, legacy TEXT NOT NULL, scope TEXT NOT NULL,
        task TEXT, operation TEXT NOT NULL, revision INTEGER, PRIMARY KEY(room,legacy));
      CREATE INDEX cw_link_scope ON cw_legacy_links(scope);
      CREATE TABLE cw_events(scope TEXT NOT NULL, task TEXT NOT NULL, seq INTEGER NOT NULL,
        body BLOB NOT NULL, PRIMARY KEY(scope,task,seq));
      CREATE TABLE cw_artifacts(scope TEXT NOT NULL, task TEXT NOT NULL,id TEXT NOT NULL,
        body BLOB NOT NULL, PRIMARY KEY(scope,task,id));
      INSERT INTO cw_meta VALUES('version',1);
      `)
    } else if (version !== 1) {
      throw Error('不支持的任务库版本')
    }
    db.exec('RELEASE cw_migration')
  } catch (error) {
    db.exec('ROLLBACK TO cw_migration; RELEASE cw_migration')
    throw error
  }
}
