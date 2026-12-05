import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { openSqliteStore } from './store.ts';
import { createThreadLaunch } from './thread-launch.ts';
import { createSqliteThreadEvents } from './thread-events.ts';
import { createSqliteThreadSteer } from './thread-steer.ts';
import { asSessionId } from '@agent-hub/domain';

test('journal insert cursor is atomic, persistent and tracks original binding, not active binding', () => {
  const dir=mkdtempSync(join(tmpdir(),'thread-events-')); const path=join(dir,'db');
  const store=openSqliteStore(path); const db=store.db;
  try {
    createThreadLaunch(db,()=>{}); let index=createSqliteThreadEvents(db);
    db.exec(`INSERT INTO human_threads VALUES('t','u','p',1);
      INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('a','a','m','root','running',0,1,1,'u','p'),('b','a','m','root','running',0,1,1,'u','p');
      INSERT INTO human_thread_bindings VALUES('ba','t','a','u','p','w','worker','/tmp','a','m','{}'),('bb','t','b','u','p','w','worker','/tmp','a','m','{}');
      INSERT INTO journal VALUES('a',1,'prompt','{"kind":"prompt","text":"A"}',1,1),('b',1,'prompt','{"kind":"prompt","text":"B"}',2,1),('a',2,'text','{"kind":"text","delta":"late A"}',3,1);`);
    const page=index.page('t',0,2); assert.equal(page.hasMore,true); assert.deepEqual(page.rows.map(x=>[x.cursor,x.bindingId,x.sourceSeq]),[[1,'ba',1],[2,'bb',1]]);
    assert.deepEqual(index.page('t',2,10).rows.map(x=>[x.cursor,x.bindingId,x.sourceSeq]),[[3,'ba',2]]);
    db.exec("BEGIN; INSERT INTO journal VALUES('a',3,'text','{}',4,1); ROLLBACK;");
    assert.equal(index.page('t',3,10).rows.length,0);
    db.exec("UPDATE human_thread_bindings SET project_id='drift' WHERE id='ba'");
    assert.throws(()=>db.exec("INSERT INTO journal VALUES('a',3,'text','{}',4,1)"),/thread event binding drift/);
    db.exec("UPDATE human_thread_bindings SET project_id='p' WHERE id='ba'");
    store.close(); const reopened=new DatabaseSync(path);
    try { index=createSqliteThreadEvents(reopened); assert.deepEqual(index.page('t',0,10).rows.map(x=>x.cursor),[1,2,3]); } finally { reopened.close(); }
  } finally { try { store.close(); } catch {} rmSync(dir,{recursive:true,force:true}); }
});

test('bindings with preexisting history and pre-install bindings are never silently indexed', () => {
  const dir=mkdtempSync(join(tmpdir(),'thread-events-')); const store=openSqliteStore(join(dir,'db')); const db=store.db;
  try {
    createThreadLaunch(db,()=>{});
    // Simulate a database from before event tracking was installed, regardless of store composition.
    db.exec('DROP TRIGGER IF EXISTS human_thread_event_track_binding');
    db.exec(`INSERT INTO human_threads VALUES('t','u','p',1); INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('a','a','m','root','running',0,1,1,'u','p'),('b','a','m','root','running',0,1,1,'u','p');
      INSERT INTO human_thread_bindings VALUES('ba','t','a','u','p','w','worker','/tmp','a','m','{}'); INSERT INTO journal VALUES('b',1,'text','{}',1,1);`);
    const index=createSqliteThreadEvents(db);
    db.exec(`INSERT INTO human_thread_bindings VALUES('bb','t','b','u','p','w','worker','/tmp','a','m','{}'); INSERT INTO journal VALUES('a',1,'text','{}',1,1),('b',2,'text','{}',2,1);`);
    assert.equal(index.bindings('t',['ba','bb']),null); assert.equal(index.page('t',0,10).rows.length,0);
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('accepted steer facts enter shared cursor exactly once, without journal or delivery mutations',()=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-steer-events-')); const path=join(dir,'db'); const store=openSqliteStore(path);const db=store.db;
  try {
    let index=createSqliteThreadEvents(db);
    const target={turnId:'turn',sessionId:asSessionId('s'),workerId:'worker',startAttemptId:'start',dispatchAttemptId:'attempt',deliveryId:'delivery',agentId:'a',model:'m'};
    const claim={accountId:'u',threadId:'t',messageId:'msg',text:'supplement',target};
    const hash=createHash('sha256').update(JSON.stringify([claim.accountId,claim.threadId,claim.messageId,claim.text,claim.target])).digest('hex');
    db.exec(`INSERT INTO human_threads VALUES('t','u','p',1); INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('s','a','m','root','running',0,1,1,'u','p');
      INSERT INTO human_thread_bindings VALUES('b','t','s','u','p','w','worker','/tmp','a','m','{}');
      INSERT INTO journal VALUES('s',1,'prompt','{"kind":"prompt","text":"initial"}',1,1);
      INSERT INTO human_thread_turns VALUES('turn','t','b','s','delivery',1);
      INSERT INTO human_thread_launch_receipts VALUES('u','draft','command',1,'t','b','turn','s','delivery','hash');`);
    db.prepare("INSERT INTO human_thread_steer_receipts VALUES('t','u','msg','turn',?,?,'supplement','unknown',2)").run(hash,JSON.stringify(target));
    assert.deepEqual(index.page('t',0,10).rows.map(r=>r.cursor),[1]);
    db.exec("INSERT INTO human_thread_steer_receipts VALUES('t','u','pending','turn','hash','{\"sessionId\":\"s\",\"turnId\":\"turn\"}','pending','unknown',2)");
    assert.throws(()=>db.exec("INSERT INTO human_thread_steer_facts VALUES('t','pending','turn','s','pending',3)"));
    assert.equal(index.page('t',0,10).rows.length,1);
    const before=db.prepare('SELECT * FROM journal').all();
    const steers=createSqliteThreadSteer(db);assert.equal(steers.finish(claim,'accepted',3)?.state,'accepted');assert.equal(steers.finish(claim,'accepted',3)?.state,'accepted');
    db.exec("INSERT INTO journal VALUES('s',2,'text','{\"kind\":\"text\",\"delta\":\"after\"}',4,1)");
    const rows=index.page('t',0,10).rows; assert.deepEqual(rows.map(r=>[r.cursor,r.type]),[[1,'prompt'],[2,'steer'],[3,'text']]);
    assert.equal(rows[1]!.sourceSeq,undefined); assert.equal(rows[1]!.bindingId,'b'); assert.equal(rows[1]!.payload,'supplement');
    assert.deepEqual(db.prepare('SELECT * FROM journal WHERE seq=1').all(),before);
    assert.throws(()=>db.exec("INSERT INTO human_thread_steer_facts VALUES('t','msg','turn','s','supplement',3)"));
    index=createSqliteThreadEvents(db); assert.deepEqual(index.page('t',0,10).rows.map(r=>r.cursor),[1,2,3]);
    db.exec(`INSERT INTO human_thread_turns VALUES('turn2','t','b','s','delivery2',2);
      INSERT INTO human_thread_intents(thread_id,ordinal,account_id,project_id,message_id,turn_id,delivery_id,text,agent_id,model,disclosure,semantic_hash,state,binding_id,session_id,seq)
        VALUES('t',1,'other','p','next','turn2','delivery2','next','a','m','{}','hash','completed','b','s',2);
      INSERT INTO human_thread_steer_receipts VALUES('t','other','shared','turn2','hash','{"sessionId":"s","turnId":"turn2"}','shared','accepted',5);
      INSERT INTO human_thread_steer_facts VALUES('t','shared','turn2','s','shared',5);`);
    assert.deepEqual(index.page('t',0,10).rows.map(r=>r.type),['prompt','steer','text','steer']);
    db.exec("UPDATE human_thread_steer_receipts SET account_id='u' WHERE message_id='shared'");
    assert.throws(()=>index.page('t',0,10),/thread steer fact missing/);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('existing staged journal cursor lineage is copied unchanged before steer allocation',()=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-clock-upgrade-'));const store=openSqliteStore(join(dir,'db'));const db=store.db;
  try {
    db.exec(`DROP TRIGGER human_thread_event_clock_journal; DROP TRIGGER human_thread_event_clock_steer;
      DROP TABLE human_thread_event_clock; DROP TABLE human_thread_event_clock_init;
      INSERT INTO human_threads VALUES('t','u','p',1);
      INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('s','a','m','root','running',0,1,1,'u','p');
      INSERT INTO human_thread_bindings VALUES('b','t','s','u','p','w','worker','/tmp','a','m','{}');
      INSERT INTO journal VALUES('s',1,'text','{"kind":"text","delta":"first"}',1,1);
      INSERT INTO journal VALUES('s',2,'text','{"kind":"text","delta":"second"}',2,1);`);
    let index=createSqliteThreadEvents(db); assert.deepEqual(index.page('t',0,10).rows.map(r=>r.cursor),[1,2]);
    db.exec(`INSERT INTO human_thread_turns VALUES('turn','t','b','s','delivery',1);
      INSERT INTO human_thread_launch_receipts VALUES('u','draft','command',1,'t','b','turn','s','delivery','hash');
      INSERT INTO human_thread_steer_receipts VALUES('t','u','msg','turn','hash','{"sessionId":"s","turnId":"turn"}','text','accepted',3);
      INSERT INTO human_thread_steer_facts VALUES('t','msg','turn','s','text',4);
      INSERT INTO journal VALUES('s',3,'text','{"kind":"text","delta":"late"}',5,1);`);
    index=createSqliteThreadEvents(db);assert.deepEqual(index.page('t',0,10).rows.map(r=>[r.cursor,r.type]),[[1,'text'],[2,'text'],[3,'steer'],[4,'text']]);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});
