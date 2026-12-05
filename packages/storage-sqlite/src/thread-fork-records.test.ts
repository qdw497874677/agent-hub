import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSqliteThreadForkRecords, type FrozenForkRecord, type ForkTargetRecord } from './thread-fork-records.ts';

const frozen:FrozenForkRecord={source:{projectId:'p',threadId:'source',sessionId:'s',ownerId:'u',workerId:'w',workspaceId:'ws',root:'/root',agentId:'a',model:'m'},boundary:{sessionId:'s',turn:1,promptSeq:1,endedSeq:3,deliveryId:'d',outcome:'done'}};
const target:ForkTargetRecord={threadId:'t',ownerId:'u',projectId:'p',workerId:'w',workspaceId:'ws',agentId:'other',model:'m2'};

test('durable consent is bound to exact target, terminal boundary, recipient policy and time',()=>{
  const db=new DatabaseSync(':memory:'), store=createSqliteThreadForkRecords(db), yes=()=>true;
  assert.equal(store.create(frozen,target,yes),true);
  assert.equal(store.consent(frozen,target,'u','policy-v1',100,200,yes),true);
  assert.equal(store.allows(frozen,target,'u','policy-v1',99),false);
  assert.equal(store.allows(frozen,target,'u','policy-v1',100),true);
  assert.equal(store.allows(frozen,target,'u','policy-v1',200),false);
  assert.equal(store.allows(frozen,{...target,threadId:'other'},'u','policy-v1',150),false);
  assert.equal(store.allows({...frozen,boundary:{...frozen.boundary,endedSeq:4}},target,'u','policy-v1',150),false);
  assert.equal(store.allows(frozen,target,'u','policy-v2',150),false);
  assert.equal(store.consent(frozen,target,'other','policy-v1',100,200,yes),false);
  store.revoke('t','u',151); assert.equal(store.allows(frozen,target,'u','policy-v1',151),false);
  db.close();
});

test('unknown native claim survives cold restart and forbids repeat and portable fallback',()=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-fork-')), path=join(dir,'test.sqlite');
  try {
    let db=new DatabaseSync(path), store=createSqliteThreadForkRecords(db);
    assert.equal(store.create(frozen,target,()=>true),true);
    assert.equal(store.claimNative(frozen,target,'attempt',()=>true),true); db.close();
    db=new DatabaseSync(path); store=createSqliteThreadForkRecords(db);
    assert.equal(store.read('t')?.state,'native-unknown');
    assert.equal(store.claimNative(frozen,target,'again',()=>true),false);
    assert.equal(store.claimPortable(frozen,target,'a'.repeat(64),()=>true),false);
    assert.equal(store.settleNative('t','wrong',{kind:'unsupported'}),false);
    assert.equal(store.settleNative('t','attempt',{kind:'unsupported'}),true);
    assert.equal(store.claimPortable(frozen,target,'a'.repeat(64),()=>true),true);
    assert.equal(store.claimPortable(frozen,target,'a'.repeat(64),()=>true),false); db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
