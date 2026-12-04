import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteThreadOrganization } from './thread-organization.ts';

test('personal organization is isolated, ordered by pinned and actual session timestamp, and transaction-fenced',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT);
      CREATE TABLE human_thread_bindings(id TEXT,thread_id TEXT,account_id TEXT,project_id TEXT,session_id TEXT);
      CREATE TABLE human_thread_managed(thread_id TEXT,binding_id TEXT);
      CREATE TABLE human_thread_launch_receipts(thread_id TEXT,account_id TEXT,turn_id TEXT,binding_id TEXT,session_id TEXT,delivery_id TEXT);
      CREATE TABLE human_thread_turns(id TEXT,thread_id TEXT,binding_id TEXT,session_id TEXT,delivery_id TEXT,seq INTEGER);
      CREATE TABLE sessions(id TEXT,updated_at INTEGER);
      CREATE TABLE journal(session_id TEXT,seq INTEGER,type TEXT);`);
    for(const [id,updated] of [['a',10],['b',20],['c',20]] as const){
      db.prepare('INSERT INTO human_threads VALUES(?,?,?)').run(id,'owner','p');
      db.prepare('INSERT INTO human_thread_bindings VALUES(?,?,?,?,?)').run(`b${id}`,id,'owner','p',`s${id}`);
      db.prepare('INSERT INTO sessions VALUES(?,?)').run(`s${id}`,updated);
      db.prepare('INSERT INTO human_thread_turns VALUES(?,?,?,?,?,?)').run(`t${id}`,id,`b${id}`,`s${id}`,`d${id}`,1);
      db.prepare('INSERT INTO human_thread_launch_receipts VALUES(?,?,?,?,?,?)').run(id,'owner',`t${id}`,`b${id}`,`s${id}`,`d${id}`);
      db.prepare('INSERT INTO journal VALUES(?,?,?)').run(`s${id}`,1,'prompt');
    }
    const s=createSqliteThreadOrganization(db),val={title:'private',pinned:true,archived:false};
    assert.equal(s.put('u','a',val,99,()=>false),null);
    assert.equal(db.prepare('SELECT count(*) n FROM human_thread_organization').get()!.n,0);
    s.put('u','a',val,99,()=>true);
    assert.deepEqual(s.candidates('u','p',false,null).map(x=>x.threadId),['a','c','b']);
    assert.deepEqual(s.candidates('other','p',false,null).map(x=>x.threadId),['c','b','a']);
    assert.deepEqual(s.candidates('u','p',false,{pinned:true,updatedAt:10,threadId:'a'}).map(x=>x.threadId),['c','b']);
    s.put('u','a',{...val,archived:true},100,()=>true);
    assert.deepEqual(s.candidates('u','p',false,null).map(x=>x.threadId),['c','b']);
    assert.deepEqual(s.candidates('u','p',true,null).map(x=>x.threadId),['a']);
    assert.equal(s.get('other','a').title,null);
  } finally {db.close();}
});
