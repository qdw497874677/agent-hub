import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createSqliteThreadApprovalTurnLookup} from './thread-approval-source.ts';

test('lookup returns the unique original binding rather than a later agent binding',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE human_threads(id TEXT,account_id TEXT,project_id TEXT);
      CREATE TABLE human_thread_bindings(id TEXT,thread_id TEXT,session_id TEXT,account_id TEXT,project_id TEXT);
      CREATE TABLE human_thread_turns(id TEXT,thread_id TEXT,binding_id TEXT,session_id TEXT,delivery_id TEXT,seq INTEGER);
      INSERT INTO human_threads VALUES('thread','alice','project');
      INSERT INTO human_thread_bindings VALUES('original','thread','session','alice','project'),('later','thread','newsession','alice','project');
      INSERT INTO human_thread_turns VALUES('turn','thread','original','session','delivery',1);`);
    const lookup=createSqliteThreadApprovalTurnLookup(db), before=Number(db.prepare('SELECT total_changes() n').get()!.n);
    assert.deepEqual(lookup('session','delivery'),{threadId:'thread',bindingId:'original',turnId:'turn'});
    assert.equal(lookup('newsession','delivery'),null);assert.equal(lookup('session','unknown'),null);
    assert.equal(lookup('session','x'.repeat(129)),null);assert.equal(Number(db.prepare('SELECT total_changes() n').get()!.n),before);
    db.exec("INSERT INTO human_thread_turns VALUES('turn2','thread','original','session','delivery',2)");
    assert.equal(lookup('session','delivery'),null);
  } finally {db.close();}
});
