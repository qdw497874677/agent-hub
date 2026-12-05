import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteStore } from './store.ts';
import { migrateLegacyThreads, lookupLegacyThread, lookupLegacyThreadById } from './thread-migration.ts';

const root = tmpdir();
function fixture() {
  const dir = mkdtempSync(join(root, 'thread-migration-'));
  const path = join(dir, 'old.sqlite');
  openSqliteStore(path).close();
  const db = new DatabaseSync(path);
  db.exec(`INSERT INTO users(id,email,display_name,role,created_at) VALUES('u','u@example.invalid','U','member',1);
    INSERT INTO projects(id,name,root_path,created_at) VALUES('p','P','/synthetic',1);
    INSERT INTO tasks(id,project_id,title,status,created_at,updated_at) VALUES('t','p','T','active',1,1);
    INSERT INTO workspaces(id,project_id,path,kind,source,state,created_at,updated_at) VALUES('w','p','/synthetic','long_lived','linked','ready',1,1);
    INSERT INTO project_workspaces(project_id,workspace_id,linked_at) VALUES('p','w',1);
    INSERT INTO sessions(id,task_id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,workspace_id,origin_project_id)
      VALUES ('human','t','a','m','root','running',3,1,1,'u','w','p'), ('coordinator',NULL,'a','m','root','running',1,1,1,'u','w','p'), ('unknown','t','a','m','root','running',0,1,1,'u','w','p'), ('bot','t','a','m','root','running',0,1,1,'u','w','p');
    UPDATE sessions SET bot_id='b' WHERE id='bot';
    INSERT INTO workspace_coordinator VALUES('p','w','coordinator',1);
    INSERT INTO human_prompt_receipt VALUES('human','msg','u','hash',1,1,'delivery');
    INSERT INTO human_prompt_receipt VALUES('bot','msg','u','hash',1,1,'delivery2');
    INSERT INTO journal VALUES('human',1,'prompt','secret',1,1),('human',3,'delta','secret2',2,1),('coordinator',1,'prompt','x',1,1);`);
  return { dir, path, db };
}

test('additive, bounded, idempotent migration preserves origin records and cursor assignments', () => {
  const { dir, db } = fixture();
  try {
    const before = db.prepare('SELECT * FROM journal ORDER BY session_id,seq').all();
    const beforeSessions = db.prepare('SELECT * FROM sessions ORDER BY id').all();
    const beforeDeliveries = db.prepare('SELECT * FROM message_delivery ORDER BY id').all();
    const check = migrateLegacyThreads(db, { apply: false, chunkSize: 1 });
    assert.equal(check.aliasesAdded, 2); assert.equal(check.cursorsAdded, 3);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='legacy_thread_alias'").get()!.n, 0);
    const first = migrateLegacyThreads(db, { apply: true, chunkSize: 1 });
    assert.equal(first.aliasesAdded, 2); assert.equal(first.cursorsAdded, 3);
    const a = lookupLegacyThread(db, 'human'); const b = lookupLegacyThread(db, 'coordinator');
    assert.match(a!.threadId, /^thread_[0-9a-f-]{36}$/); assert.notEqual(a!.threadId, b!.threadId);
    assert.equal(lookupLegacyThread(db, 'unknown'), null); assert.equal(lookupLegacyThread(db, 'bot'), null);
    const cursors = db.prepare('SELECT * FROM legacy_thread_cursor ORDER BY session_id,seq').all();
    const second = migrateLegacyThreads(db, { apply: true, chunkSize: 1 });
    assert.equal(second.aliasesAdded, 0); assert.equal(second.cursorsAdded, 0);
    db.exec("INSERT INTO journal VALUES('human',2,'delta','late',3,1),('human',4,'end','x',4,1)");
    const delta = migrateLegacyThreads(db, { apply: true, chunkSize: 1 }); assert.equal(delta.cursorsAdded, 2);
    for (const c of cursors) assert.deepEqual(db.prepare('SELECT * FROM legacy_thread_cursor WHERE session_id=? AND seq=?').get(c.session_id!, c.seq!), c);
    assert.equal(db.prepare("SELECT cursor FROM legacy_thread_cursor WHERE session_id='human' AND seq=2").get()!.cursor, 3);
    assert.deepEqual(db.prepare('SELECT * FROM journal WHERE seq != 2 AND NOT (session_id=\'human\' AND seq=4) ORDER BY session_id,seq').all(), before);
    assert.deepEqual(db.prepare('SELECT * FROM sessions ORDER BY id').all(), beforeSessions);
    assert.deepEqual(db.prepare('SELECT * FROM message_delivery ORDER BY id').all(), beforeDeliveries);
    db.exec("UPDATE sessions SET group_id='group' WHERE id='human'");
    assert.equal(lookupLegacyThread(db, 'human'), null);
    assert.equal(migrateLegacyThreads(db, { apply: true }).aliasesAdded, 0);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('separately evidenced sessions of the same task remain distinct', () => {
  const { dir, db } = fixture();
  try {
    db.exec(`INSERT INTO sessions(id,task_id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,workspace_id,origin_project_id)
      VALUES ('delegated','t','a','m','root','running',1,1,1,'u','w','p');
      INSERT INTO human_prompt_receipt VALUES('delegated','msg','u','hash',1,1,'delivery3');
      INSERT INTO journal VALUES('delegated',1,'prompt','private',1,1);`);
    const result = migrateLegacyThreads(db, { apply: true });
    assert.equal(result.aliasesAdded, 3);
    assert.notEqual(lookupLegacyThread(db, 'human')!.threadId, lookupLegacyThread(db, 'delegated')!.threadId);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('CLI requires explicit existing db, check is read-only, apply is repeatable', () => {
  const { dir, path, db } = fixture(); db.close();
  const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/migrate-threads.ts', ...args], { encoding: 'utf8' });
  try {
    assert.notEqual(run().status, 0);
    const missing = join(dir, 'missing.sqlite'); assert.notEqual(run('--database', missing).status, 0); assert.equal(existsSync(missing), false);
    const before = new DatabaseSync(path, { readOnly: true }); const schema = before.prepare('SELECT sql FROM sqlite_master ORDER BY name').all(); before.close();
    const files = readdirSync(dir).sort();
    const check = run('--database', path); assert.equal(check.status, 0, check.stderr); assert.equal(JSON.parse(check.stdout).aliasesAdded, 2);
    assert.deepEqual(readdirSync(dir).sort(), files);
    const after = new DatabaseSync(path, { readOnly: true }); assert.deepEqual(after.prepare('SELECT sql FROM sqlite_master ORDER BY name').all(), schema); after.close();
    assert.notEqual(run('--database', path, '--apply').status, 0);
    const first = run('--database', path, '--apply', '--offline'); assert.equal(first.status, 0, first.stderr); assert.equal(JSON.parse(first.stdout).aliasesAdded, 2);
    const second = run('--database', path, '--apply', '--offline'); assert.equal(second.status, 0, second.stderr); assert.equal(JSON.parse(second.stdout).aliasesAdded, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('empty and incompatible schemas skip without schema writes', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const result = migrateLegacyThreads(db, { apply: true });
    assert.equal(result.skipped.missingSchema, 1);
    assert.equal(result.aliasesAdded, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get()!.n, 0);
  } finally { db.close(); }
});

test('missing alias avoids reading evidence for an unindexed session', () => {
  const { dir, db } = fixture();
  try {
    migrateLegacyThreads(db, { apply: true });
    db.setAuthorizer((action, table) => {
      if (action === 20 && table !== 'legacy_thread_alias' && table !== 'sqlite_master') throw new Error(`unexpected evidence read: ${table}`);
      return 0;
    });
    assert.equal(lookupLegacyThread(db, 'unknown'), null);
  } finally { db.setAuthorizer(null); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('explicit exclusions, shared scope, and changed ownership fail closed', () => {
  const { dir, db } = fixture();
  try {
    db.exec(`UPDATE workspaces SET group_id='group' WHERE id='w'`);
    const shared = migrateLegacyThreads(db, { apply: false });
    assert.equal(shared.aliasesAdded, 0);
    db.exec("UPDATE workspaces SET group_id=NULL WHERE id='w'");
    db.exec("INSERT INTO trigger_run(id,binding_id,external_id,catchup,state,session_id,text,created_at,updated_at) VALUES('r','binding','x',0,'done','human','x',1,1)");
    assert.equal(migrateLegacyThreads(db, { apply: false }).aliasesAdded, 1);
    db.exec("DELETE FROM trigger_run WHERE id='r'");
    migrateLegacyThreads(db, { apply: true });
    db.exec("UPDATE sessions SET created_by='other' WHERE id='human'");
    assert.equal(lookupLegacyThread(db, 'human'), null);
    assert.equal(migrateLegacyThreads(db, { apply: true }).skipped.drift, 1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('provenance, role and dispatch markers override human receipt; drift blocks check', () => {
  const { dir, path, db } = fixture();
  try {
    migrateLegacyThreads(db, { apply: true });
    db.exec("INSERT INTO agent_spawns VALUES('human','p','helper','coordinator','trace',1)");
    assert.equal(lookupLegacyThread(db, 'human'), null);
    assert.equal(migrateLegacyThreads(db, { apply: false }).skipped.drift, 1);
    const check = spawnSync(process.execPath, ['scripts/migrate-threads.ts', '--database', path, '--check'], { encoding: 'utf8' });
    assert.notEqual(check.status, 0);
    db.exec("DELETE FROM agent_spawns WHERE session_id='human'; INSERT INTO session_provenance VALUES('human','prov','t','agent','b','B','bot',NULL,NULL,'{}',0,1)");
    assert.equal(lookupLegacyThread(db, 'human'), null);
    db.exec("DELETE FROM session_provenance WHERE session_id='human'; INSERT INTO session_provenance VALUES('human','prov','t','api_token','u','U','api',NULL,NULL,'{}',0,1)");
    assert.equal(lookupLegacyThread(db, 'human'), null);
    db.exec("DELETE FROM session_provenance WHERE session_id='human'; UPDATE projects SET deleted_at=1 WHERE id='p'");
    assert.equal(lookupLegacyThread(db, 'human'), null);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('orphan aliases and cursors are counted as drift', () => {
  const { dir, db } = fixture();
  try {
    migrateLegacyThreads(db, { apply: true });
    db.exec("DELETE FROM journal WHERE session_id='human' AND seq=1");
    assert.equal(migrateLegacyThreads(db, { apply: false }).skipped.drift, 1);
    assert.equal(lookupLegacyThread(db, 'human'), null);
    db.exec("DELETE FROM sessions WHERE id='human'");
    assert.ok(migrateLegacyThreads(db, { apply: false }).skipped.drift >= 1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('cursor collision is not ignored and does not renumber existing origin', () => {
  const { dir, db } = fixture();
  try {
    migrateLegacyThreads(db, { apply: true });
    const old = db.prepare("SELECT * FROM legacy_thread_cursor WHERE session_id='human' ORDER BY seq").all();
    db.exec("INSERT INTO legacy_thread_cursor VALUES('human',99,3); INSERT INTO journal VALUES('human',2,'delta','x',1,1)");
    // Orphan origins block further assignments rather than silently appearing healthy.
    const blocked = migrateLegacyThreads(db, { apply: true });
    assert.equal(blocked.skipped.orphanCursors, 1);
    assert.equal(db.prepare("SELECT cursor FROM legacy_thread_cursor WHERE session_id='human' AND seq=2").get(), undefined);
    for (const row of old) assert.deepEqual(db.prepare('SELECT * FROM legacy_thread_cursor WHERE session_id=? AND seq=?').get(row.session_id!, row.seq!), row);
    assert.throws(() => db.exec("INSERT INTO legacy_thread_cursor VALUES('human',100,1)"));
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('real dispatch marker is reported as read-only skip, not permission', () => {
  const { dir, db } = fixture();
  try {
    db.exec(`INSERT INTO task_dispatch(id,task_id,account_id,project_id,title,goal,human,state,session_id,notified,created_at,updated_at)
      VALUES('dispatch','t','u','p','x','x',1,'running','human',0,1,1)`);
    const result = migrateLegacyThreads(db, { apply: true });
    assert.equal(result.skipped.delegatedOrDispatch, 3);
    assert.equal(lookupLegacyThread(db, 'human'), null);
    assert.notEqual(lookupLegacyThread(db, 'coordinator'), null);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('positively attributed workspace delegation is an independent read-only alias and fails closed on drift', () => {
  const { dir, db } = fixture();
  try {
    db.exec(`INSERT INTO workspaces(id,project_id,path,kind,source,state,created_at,updated_at,owner_task_id,base_workspace_id) VALUES('tw','p','/synthetic/worktree','temporary','linked','ready',1,1,'t','w');
      INSERT INTO sessions(id,task_id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,workspace_id,origin_project_id)
      VALUES ('execution','t','a','m','root','running',0,1,1,'u','tw','p');
      INSERT INTO workspace_delegation(id,account_id,coordinator_session_id,mode,request_key,request_fingerprint,project_id,task_id,repo_id,repo_url,worker_id,base_branch,base_sha,instructions,execution_session_id,worktree_path,branch,state,created_at,updated_at)
      VALUES ('d','u','coordinator','direct','r','f','p','t','repo','url','worker','main','sha','instructions','execution','/synthetic','branch','running',1,1);`);
    migrateLegacyThreads(db, { apply: true });
    const alias = lookupLegacyThread(db, 'execution');
    assert.equal(alias?.provenance, 'human-delegation');
    assert.notEqual(alias?.threadId, lookupLegacyThread(db, 'coordinator')?.threadId);
    db.exec("UPDATE workspaces SET base_workspace_id=NULL WHERE id='tw'");
    assert.equal(lookupLegacyThread(db, 'execution'), null);
    db.exec("UPDATE workspaces SET base_workspace_id='w' WHERE id='tw'; UPDATE sessions SET bot_id='bot' WHERE id='execution'");
    assert.equal(lookupLegacyThread(db, 'execution'), null);
    db.exec("UPDATE sessions SET bot_id=NULL WHERE id='execution'");
    db.exec("UPDATE workspace_delegation SET account_id='other' WHERE id='d'");
    assert.equal(lookupLegacyThread(db, 'execution'), null);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('bot v2 chat and work references exclude new aliases, including archived chats and work tasks', () => {
  for (const marker of ['chat', 'archived-chat', 'work-session', 'work-task']) {
    const { dir, db } = fixture();
    try {
      // Synthetic v2 evidence only: no bot store or external data is needed.
      db.exec(`DROP TABLE IF EXISTS bot_chats; DROP TABLE IF EXISTS bot_work;
        CREATE TABLE bot_chats(session_id TEXT, archived_at INTEGER);
        CREATE TABLE bot_work(session_id TEXT, task_id TEXT);`);
      if (marker === 'chat' || marker === 'archived-chat') {
        db.prepare('INSERT INTO bot_chats VALUES (?,?)').run('human', marker === 'chat' ? null : 1);
      } else if (marker === 'work-session') {
        db.exec("INSERT INTO bot_work VALUES ('human','unrelated')");
      } else {
        db.exec("INSERT INTO bot_work VALUES ('unrelated','t')");
      }
      const check = migrateLegacyThreads(db, { apply: false });
      assert.equal(check.aliasesAdded, 1, marker);
      const applied = migrateLegacyThreads(db, { apply: true });
      assert.equal(applied.aliasesAdded, 1, marker);
      assert.equal(lookupLegacyThread(db, 'human'), null, marker);
      assert.notEqual(lookupLegacyThread(db, 'coordinator'), null, marker);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('bot v2 evidence added after alias creation blocks both lookup directions and migration', () => {
  for (const marker of ['chat', 'archived-chat', 'work-session', 'work-task']) {
    const { dir, db } = fixture();
    try {
      db.exec(`DROP TABLE IF EXISTS bot_chats; DROP TABLE IF EXISTS bot_work;
        CREATE TABLE bot_chats(session_id TEXT, archived_at INTEGER);
        CREATE TABLE bot_work(session_id TEXT, task_id TEXT);`);
      migrateLegacyThreads(db, { apply: true });
      const alias = lookupLegacyThread(db, 'human')!;
      assert.ok(alias, marker);
      if (marker === 'chat' || marker === 'archived-chat') {
        db.prepare('INSERT INTO bot_chats VALUES (?,?)').run('human', marker === 'chat' ? null : 1);
      } else if (marker === 'work-session') {
        db.exec("INSERT INTO bot_work VALUES ('human','unrelated')");
      } else {
        db.exec("INSERT INTO bot_work VALUES ('unrelated','t')");
      }
      assert.equal(lookupLegacyThread(db, 'human'), null, marker);
      assert.equal(lookupLegacyThreadById(db, alias.threadId), null, marker);
      assert.equal(migrateLegacyThreads(db, { apply: false }).skipped.drift, 1, marker);
      assert.equal(migrateLegacyThreads(db, { apply: true }).skipped.drift, 1, marker);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('optional bot v2 schema is backward compatible and malformed present tables fail closed', () => {
  const { dir, db } = fixture();
  try {
    db.exec('DROP TABLE IF EXISTS bot_chats; DROP TABLE IF EXISTS bot_work');
    assert.equal(migrateLegacyThreads(db, { apply: true }).aliasesAdded, 2);
    const alias = lookupLegacyThread(db, 'human')!;
    assert.ok(alias);
    for (const [table, ddl] of [
      ['bot_chats', 'CREATE TABLE bot_chats(id TEXT)'],
      ['bot_work', 'CREATE TABLE bot_work(session_id TEXT)'],
      ['bot_chats', 'CREATE VIEW bot_chats AS SELECT id AS session_id FROM sessions']
    ] as const) {
      db.exec(ddl);
      assert.equal(lookupLegacyThread(db, 'human'), null, table);
      assert.equal(lookupLegacyThreadById(db, alias.threadId), null, table);
      assert.equal(migrateLegacyThreads(db, { apply: false }).skipped.missingSchema, 1, table);
      assert.equal(migrateLegacyThreads(db, { apply: true }).skipped.missingSchema, 1, table);
      db.exec(`DROP ${ddl.startsWith('CREATE VIEW') ? 'VIEW' : 'TABLE'} ${table}`);
      assert.notEqual(lookupLegacyThread(db, 'human'), null, table);
    }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
