import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqliteStore } from './store.ts';
import { createSqliteThreadAutomation } from './thread-automation.ts';

test('a due slot and its next time commit atomically and replay identically after reopening', t => {
  const dir=mkdtempSync(join(tmpdir(),'thread-automation-')), path=join(dir,'db');
  const a=openSqliteStore(path), b=openSqliteStore(path);
  t.after(()=>{a.close();b.close();rmSync(dir,{recursive:true,force:true});});
  const first=createSqliteThreadAutomation(a.db), peer=createSqliteThreadAutomation(b.db);
  first.create({id:'schedule',threadId:'thread',creatorId:'alice',name:'daily',prompt:'hello',agentId:'agent',model:'model',cron:'0 9 * * *',timeZone:'UTC',nextRunAt:100});
  assert.equal(first.claim('schedule',100,200,'occurrence-100',100),true);
  assert.equal(peer.claim('schedule',100,200,'other-key',100),false);
  const reopened=openSqliteStore(path);
  try {
    const after=createSqliteThreadAutomation(reopened.db);
    assert.equal(after.get('thread','schedule')?.nextRunAt,200);
    assert.deepEqual(after.pending().map(x=>[x.key,x.scheduleId,x.plannedAt]),[['occurrence-100','schedule',100]]);
    assert.equal(after.claim('schedule',200,300,'occurrence-200',200),false, 'overlap cannot enqueue another execution');
    assert.equal(after.get('thread','schedule')?.nextRunAt,300, 'overlap advances beyond the missed slot');
    assert.equal(after.setEnabled('thread','schedule',false),true);
    assert.deepEqual(after.pending(),[], 'pause fences pending work');
  } finally { reopened.close(); }
});

test('manual retries are caller-specific and pause invalidates old execution revisions',t=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-automation-manual-')),store=openSqliteStore(join(dir,'db'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const rows=createSqliteThreadAutomation(store.db);
  rows.create({id:'s',threadId:'t',creatorId:'creator',name:'n',prompt:'p',agentId:'a',model:'m',cron:'0 9 * * *',timeZone:'UTC',nextRunAt:100});
  assert.equal(rows.manual('t','s','alice','request',20).kind,'claimed');
  assert.equal(rows.manual('t','s','alice','request',21).kind,'replay');
  assert.equal(rows.manual('t','s','bob','request',22).kind,'busy');
  const old=rows.pending()[0]!;
  assert.equal(rows.allowed(old.key),true);
  rows.setEnabled('t','s',false); rows.setEnabled('t','s',true);
  assert.equal(rows.allowed(old.key),false);
  assert.equal(rows.manual('t','s','bob','request',23).kind,'claimed');
  assert.notEqual(rows.pending()[0]!.key,old.key);
  assert.equal(rows.settle(),0);
});
