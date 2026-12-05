import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { JournalEntry } from '@agent-hub/domain';
import { createThreadForkService, type ThreadForkAdapters, type ForkSource, type ForkTarget } from './thread-fork-context.ts';

test('portable handoff uses one task payload, owner history only, live permission and no unknown fallback', async () => {
  const source: ForkSource = {projectId:'p',threadId:'source',bindingId:'b',sessionId:'s',ownerId:'owner',workerId:'w',workspaceId:'ws',root:'/work',agentId:'a',model:'m'};
  const target: ForkTarget = {threadId:'target',ownerId:'owner',projectId:'p',workerId:'w',workspaceId:'ws',agentId:'a',model:'m'};
  const boundary = {sessionId:'s',turn:2,promptSeq:4,endedSeq:6,deliveryId:'d2',outcome:'done' as const};
  const entries: JournalEntry[] = [
    {seq:1,at:0,event:{kind:'prompt',text:'allowed',promptActor:'account',author:{id:'owner',name:'Owner'}}},
    {seq:2,at:0,event:{kind:'ended',deliveryId:'d1',outcome:'done'}},
    {seq:4,at:0,event:{kind:'prompt',text:'secret',promptActor:'account',author:{id:'other',name:'Other'}}},
    {seq:5,at:0,event:{kind:'text',delta:'private reply',firstOutputDeliveryId:'d2',textOrigin:'main_assistant'}},
    {seq:6,at:0,event:{kind:'ended',deliveryId:'d2',outcome:'done'}},
  ];
  let allowed=true, attempt:'none'|'unsupported'|'unknown'|'native'='unsupported';
  const deps: ThreadForkAdapters<string,string> = {
    async resolve() { return source; }, async resolveFrozen() { return source; },
    async authorize() { return allowed; }, latest() { return boundary; }, turn() { return boundary; }, byTurnId(_session,id) { return id==='turn-2'?boundary:null; },
    async window(actualTarget,actualSource) { assert.deepEqual(actualTarget,target); assert.deepEqual(actualSource,source); return 16000; }, async attempt() { return attempt; },
    async history() { return {entries,deliveries:[{sessionId:'s',promptSeq:1,deliveryId:'d1',ended:{seq:2,outcome:'done'}},{sessionId:'s',promptSeq:4,deliveryId:'d2',ended:{seq:6,outcome:'done'}}]}; },
  };
  const svc=createThreadForkService(deps), frozen=await svc.freeze('actor','source'); assert.ok(frozen);
  assert.equal(await svc.freeze('actor','source','missing'),null);
  assert.deepEqual(await svc.freeze('actor','source','turn-2'),frozen);
  const prepared=await svc.prepare('actor',frozen,target,'new task'); assert.equal(prepared.kind,'portable');
  if(prepared.kind!=='portable') throw new Error('expected portable');
  assert.match(prepared.deliveryText,/allowed/); assert.match(prepared.deliveryText,/new task/);
  assert.doesNotMatch(prepared.deliveryText,/secret|private reply/);
  assert.equal(await svc.guard('actor',frozen,target,'new task',prepared.historyHash,prepared.deliveryText),true);
  allowed=false; assert.equal(await svc.guard('actor',frozen,target,'new task',prepared.historyHash,prepared.deliveryText),false);
  allowed=true; attempt='unknown'; assert.equal((await svc.prepare('actor',frozen,target,'new task')).kind,'unknown');
  attempt='unsupported'; assert.equal((await svc.prepare('actor',frozen,{...target,workerId:'other'},'new task')).kind,'unavailable');
  const restarted=createThreadForkService(deps);
  assert.equal(await restarted.guard('actor',frozen,target,'new task',prepared.historyHash,prepared.deliveryText),true);
});
