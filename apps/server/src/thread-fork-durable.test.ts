import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { asLoginId, asTeamId, asUserId, type Principal } from '@agent-hub/domain';
import { createSqliteThreadForkRecords } from '@agent-hub/storage-sqlite';
import { createDurableThreadForkService, type DurableForkPolicies } from './thread-fork-durable.ts';
import type { ForkActor, ForkSource, ForkTarget } from './thread-fork-context.ts';

const principal:Principal={user:{id:asUserId('u'),displayName:'U',email:'u@example.test',role:'owner',passwordHash:null,emailVerifiedAt:1,disabledAt:null,deletedAt:null,createdAt:1,teamId:asTeamId('team'),clusterAdmin:true},loginId:asLoginId('u')};
const human:ForkActor={kind:'human',principal}, agent:ForkActor={kind:'agent',principal};
const source:ForkSource={projectId:'p',threadId:'source',sessionId:'s',ownerId:'u',workerId:'w',workspaceId:'ws',root:'/work',agentId:'a',model:'m'};
const target:ForkTarget={threadId:'target',ownerId:'u',projectId:'p',workerId:'w',workspaceId:'ws',agentId:'other',model:'m2'};
const boundary={sessionId:'s',turn:1,promptSeq:1,endedSeq:3,deliveryId:'d',outcome:'done' as const};

test('durable service enforces human consent, live policy, exact boundary and queued payload guard',async()=>{
  const db=new DatabaseSync(':memory:'), records=createSqliteThreadForkRecords(db); let time=100, authorized=true, policy:string|null='revision';
  const policies:DurableForkPolicies<ForkActor,string>={
    async resolve() {return source;},async resolveFrozen() {return source;}, latest(){return boundary;},turn(){return boundary;},byTurnId(_s,id){return id==='turn'?boundary:null;},
    async access(){return authorized;},fence(){return authorized;},policy(){return policy;},async window(){return 16000;},
    async history(){return {entries:[{seq:1,at:0,event:{kind:'prompt',text:'prior',promptActor:'account',author:{id:'u',name:'U'}}},{seq:3,at:0,event:{kind:'ended',deliveryId:'d',outcome:'done'}}],deliveries:[{sessionId:'s',promptSeq:1,deliveryId:'d',ended:{seq:3,outcome:'done'}}]};},
  };
  const svc=createDurableThreadForkService(records,policies,()=>time), frozen=await svc.freeze(human,'source','turn'); assert.ok(frozen);
  assert.equal(svc.revalidate(frozen),true); assert.equal(records.create(frozen,target,()=>svc.revalidate(frozen)),true);
  assert.equal(await svc.consent(agent,frozen,target,200),false);
  assert.equal((await svc.prepare(human,frozen,target,'task')).kind,'unavailable');
  assert.equal(await svc.consent(human,frozen,target,200),true);
  const p=await svc.prepare(human,frozen,target,'task'); assert.equal(p.kind,'portable'); if(p.kind!=='portable')throw new Error();
  assert.equal(await svc.guard(human,frozen,target,'task',p.historyHash,p.deliveryText),false);
  assert.equal(svc.commitFence(human,frozen,target),true);
  assert.equal(records.claimPortable(frozen,target,p.historyHash,()=>svc.commitFence(human,frozen,target)),true);
  assert.equal(svc.commitFence(human,frozen,target),false);
  assert.equal(svc.dispatchFence(human,frozen,target,p.historyHash),true);
  assert.equal(await svc.guard(human,frozen,target,'task',p.historyHash,p.deliveryText),true);
  assert.equal(await svc.guard(human,frozen,target,'task',p.historyHash,p.deliveryText+'x'),false);
  policy=null; assert.equal(svc.dispatchFence(human,frozen,target,p.historyHash),false); assert.equal(await svc.guard(human,frozen,target,'task',p.historyHash,p.deliveryText),false);
  policy='revision'; authorized=false; assert.equal(await svc.guard(human,frozen,target,'task',p.historyHash,p.deliveryText),false);
  authorized=true; time=200; assert.equal(await svc.guard(human,frozen,target,'task',p.historyHash,p.deliveryText),false);
  db.close();
});
