import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  applyEvent, asAgentId, asLoginId, asSessionId, asTeamId, asUserId, attemptDelivery,
  createAccessPolicy, createProject, err, newWorkspace, ok, promptSessionUseCase, unavailable,
  type AgentDescriptor, type Bot, type DomainError, type Principal, type Result
} from '@agent-hub/domain';
import { inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore, type SqliteStore } from '@agent-hub/storage-sqlite';
import { createBotConversationService } from './bot-conversation.ts';
import { createSessionQueue } from './session-queue.ts';

function value<T>(r: Result<T, DomainError>): T {
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
}
const bot: Bot = {
  id: 'test-bot', name:'reader', teamId:'team', reuse:'sticky', description:'Read the project',
  ref:{runtime:'fake', model:'m1', options:{}}, createdAt:1, updatedAt:1
};
function account(id:string, role:'owner'|'member'): Principal {
  return {user:{id:asUserId(id),displayName:id,email:`${id}@example.test`,role,passwordHash:null,
    emailVerifiedAt:1,disabledAt:null,deletedAt:null,createdAt:1,teamId:asTeamId('team'),clusterAdmin:role==='owner'},loginId:asLoginId(id)};
}
const alice = account('alice','owner'), bob = account('bob','member');
function runtime(store: SqliteStore) {
  const w = inMemoryDeps();
  w.agents.push({id:asAgentId('fake'),label:'test',models:['m1'],defaultModel:'m1',options:[],
    capabilities:{prompt:{state:'available'}} as AgentDescriptor['capabilities']});
  w.workers.push({workerId:'w1',label:'test',origin:'remote',state:'online',agentIds:['fake'],
    agentModels:[{agentId:'fake',models:['m1'],defaultModel:'m1',readiness:{state:'ready'}}]});
  const access = createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:w.deps.gateway});
  const deps = {...w.deps, projects:store.projects, sessions:store.sessions, bots:store.bots, workspaces:store.workspaces,
    tasks:store.tasks, deliveries:store.deliveries, access, queue:createSessionQueue(), now:Date.now};
  const service = createBotConversationService(deps,store);
  return {...w, service, deps:{...deps,botDirect:{
    isBound:(id:string) => !!store.botConversations.bySession(id),
    async allowDelivery(id:string, did:string) {
      const binding = store.botConversations.bySession(id)!;
      const gate = await service.check(binding,did);
      return !gate.ok ? gate : gate.value() ? ok(undefined) : err(unavailable('changed'));
    }
  }}};
}
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'direct-inbox-'));
  const path = join(dir,'hub.db');
  const store = openSqliteStore(path);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  await store.users.save(alice.user); await store.users.save(bob.user);
  await store.bots.save(bot);
  const project = async (name:string) => {
    const p = {...value(createProject({name,now:1,teamId:bot.teamId,createdBy:alice.user.id})),members:[bob.user.id]};
    await store.projects.save(p);
    const workspace = async (label:string,now:number) => {
      const ws = value(newWorkspace({projectId:p.id,workerId:'w1',path:join(dir,name,label),kind:'long_lived',source:'linked',now}));
      assert.equal((await store.workspaces.save(ws)).status,'saved');
      return ws;
    };
    const fallback = await workspace('default',1), selected = await workspace('selected',2);
    const grant = {botId:bot.id,projectId:p.id,workspaceId:selected.id,createdAt:1,createdBy:alice.user.id};
    await store.bots.grant(grant);
    return {p,fallback,selected,grant};
  };
  return {...runtime(store),store,path,project,...await project('project-one')};
}
const counts = (s:SqliteStore) => ['sessions','bot_direct_binding','journal','message_delivery','bot_direct_receipt']
  .map(table=>Number(s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n));

test('same key: all five durable writes roll back together; SQLite reload returns original acceptance without another frame', async t => {
  const f = await fixture(t);
  const send = () => f.service.send(alice,f.p.id,bot.id,'first','hello');
  const view = value(await f.service.view(alice,f.p.id,bot.id,'first'));
  assert.deepEqual(view,{canSend:true,placement:{workerId:'w1',workspaceId:f.selected.id},sessionId:null,receipt:null});
  assert.deepEqual(counts(f.store),[0,0,0,0,0]);
  assert.deepEqual(f.dispatched,[]);
  f.store.db.exec("CREATE TEMP TRIGGER refuse_receipt BEFORE INSERT ON bot_direct_receipt BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  await assert.rejects(send,/test rollback/);
  assert.deepEqual(counts(f.store),[0,0,0,0,0]);
  assert.deepEqual(f.frames,[]);
  f.store.db.exec('DROP TRIGGER refuse_receipt');
  const [a,b] = (await Promise.all([send(),send()])).map(value);
  assert.ok(a && b); assert.deepEqual(b,a); assert.deepEqual(counts(f.store),[1,1,1,1,1]);
  assert.deepEqual(f.dispatched,[]);
  assert.equal(f.frames.length,1);
  const freshStore = openSqliteStore(f.path);
  try {
    const fresh = runtime(freshStore);
    assert.deepEqual(value(await fresh.service.view(alice,f.p.id,bot.id,'first')).receipt,a);
    assert.deepEqual(value(await fresh.service.send(alice,f.p.id,bot.id,'first','hello')),a);
    const mismatch = await fresh.service.send(alice,f.p.id,bot.id,'first','other');
    assert.ok(!mismatch.ok && mismatch.error.code==='conflict');
    assert.deepEqual(counts(freshStore),[1,1,1,1,1]);
    assert.deepEqual(fresh.frames,[]); assert.deepEqual(fresh.dispatched,[]);
    assert.equal((await freshStore.deliveries.byId(a.deliveryId))?.attempt,0);
  } finally { freshStore.close(); }
});

test('two people, two projects, same Bot: separate taskless sessions; grant directory takes priority; other tuple has no receipt', async t => {
  const f = await fixture(t);
  const second = await f.project('project-two');
  await f.store.bots.grant({...second.grant,workspaceId:null});
  const bindings = new Set();
  for (const actor of [alice,bob]) for (const project of [f,second]) {
    assert.equal(value(await f.service.view(actor,project.p.id,bot.id,'one')).receipt,null);
    const [a,b] = (await Promise.all(['one','two'].map(id=>f.service.send(actor,project.p.id,bot.id,id,`text ${id}`)))).map(value);
    assert.ok(a && b);
    assert.deepEqual([a.sessionId,a.seq,b.seq],[b.sessionId,1,2]);
    const sid = asSessionId(a.sessionId);
    const saved = await f.store.sessions.byId(sid);
    assert.ok(saved);
    assert.deepEqual([saved.createdBy,saved.taskId,saved.originProjectId,saved.botId,saved.workspaceId,saved.workerId],
      [actor.user.id,null,project.p.id,bot.id,project === f ? project.selected.id : project.fallback.id,'w1']);
    assert.deepEqual((await f.store.deliveries.pendingFor(sid)).map(d=>d.id),[a.deliveryId,b.deliveryId]);
    bindings.add(sid);
  }
  assert.equal(bindings.size,4);
  assert.deepEqual(counts(f.store),[4,4,8,8,8]);
  assert.deepEqual(f.dispatched,[]);
});

test('busy policy window fails closed after bounded retries; same intent can be readmitted once stable', async t => {
  const f = await fixture(t);
  // A different connection changes unrelated state during each async policy lookup.
  const writer = openSqliteStore(f.path);
  try {
    writer.db.exec('CREATE TABLE unrelated_counter(n INTEGER); INSERT INTO unrelated_counter VALUES(0)');
    let passes = 0, busy = true;
    const service = createBotConversationService({...f.deps,bots:{...f.store.bots,
      async grantsOf(id:string) {
        if (busy) { writer.db.exec('UPDATE unrelated_counter SET n=n+1'); passes++; }
        return f.store.bots.grantsOf(id);
      }
    }},f.store);
    const send = () => service.send(bob,f.p.id,bot.id,'original','message');
    const blocked = await send();
    assert.ok(!blocked.ok && blocked.error.code==='conflict');
    assert.equal(passes,4);
    assert.deepEqual(counts(f.store),[0,0,0,0,0]);
    busy = false;
    const receipt = value(await send());
    assert.deepEqual(counts(f.store),[1,1,1,1,1]);
    // A visible, already accepted intent is a read even if placement is no longer writable.
    await f.store.bots.grant({...f.grant,workspaceId:f.fallback.id});
    assert.deepEqual(value(await send()),receipt);
    assert.deepEqual(f.dispatched,[]);
  } finally {writer.close();}
});

for (const loss of ['grant','directory','new-workspace','project-membership','viewer','disabled','worker'] as const) {
  test(`live gate fences ${loss}: queued input stays unsent, existing binding cannot take generic or internal prompts`, async t => {
    const f = await fixture(t);
    const accepted = value(await f.service.send(bob,f.p.id,bot.id,'one','original'));
    const binding = f.store.botConversations.bySession(accepted.sessionId)!;
    const head = (await f.store.deliveries.pendingFor(accepted.sessionId))[0]!;
    const checkedBefore = value(await f.service.check(binding,head.id));
    assert.ok(checkedBefore());
    switch (loss) {
      case 'grant': await f.store.bots.revoke(bot.id,f.p.id); break;
      case 'directory': await f.store.workspaces.save({...f.selected,path:join(f.selected.path!,'elsewhere')}); break;
      case 'new-workspace': await f.store.bots.grant({...f.grant,workspaceId:f.fallback.id}); break;
      case 'project-membership': await f.store.projects.save({...f.p,members:[]}); break;
      case 'viewer': await f.store.users.save({...bob.user,role:'viewer'}); break;
      case 'disabled': await f.store.users.save({...bob.user,disabledAt:2}); break;
      case 'worker': await f.store.workspaces.save({...f.selected,workerId:'w2'}); break;
    }
    assert.equal(checkedBefore(),false);
    assert.equal((await f.service.check(binding,head.id)).ok,false);
    assert.equal((await f.service.send(bob,f.p.id,bot.id,'two','new')).ok,false);
    assert.equal((await promptSessionUseCase(f.deps,{sessionId:accepted.sessionId,text:'generic/internal'})).ok,false);
    assert.equal((await attemptDelivery(f.deps,head)).ok,false);
    assert.equal((await f.store.deliveries.byId(head.id))?.state,'undelivered');
    assert.deepEqual(f.dispatched,[]); assert.deepEqual(counts(f.store),[1,1,1,1,1]);
  });
}

for (const reset of ['regrant','recreate'] as const) {
  test(`${reset}: the same Bot ID and same grant timestamp do not reauthorize an old runtime or pending receipt`, async t => {
    const f = await fixture(t);
    const send = (id:string) => f.service.send(bob,f.p.id,bot.id,id,'same');
    const old = value(await send('old'));
    const oldBinding = f.store.botConversations.bySession(old.sessionId)!;
    await f.store.bots.grant(f.grant); // Idempotent PUT is not revocation.
    assert.equal(value(await f.service.view(bob,f.p.id,bot.id)).sessionId,old.sessionId);
    assert.deepEqual(value(await send('old')),old);
    if (reset==='regrant') await f.store.bots.revoke(bot.id,f.p.id);
    else { await f.store.bots.remove(bot.id); await f.store.bots.save(bot); }
    await f.store.bots.grant(f.grant);
    assert.equal(value(await f.service.view(bob,f.p.id,bot.id)).sessionId,null);
    assert.ok(f.store.botConversations.bySession(old.sessionId)); // reverse guard survives
    assert.equal((await f.service.check(oldBinding,old.deliveryId)).ok,false);
    const staleReplay = await send('old');
    assert.ok(!staleReplay.ok && staleReplay.error.code==='conflict');
    assert.equal((await promptSessionUseCase(f.deps,{sessionId:old.sessionId,text:'bypass'})).ok,false);
    assert.equal((await attemptDelivery(f.deps,(await f.store.deliveries.byId(old.deliveryId))!)).ok,false);
    assert.equal((await f.store.deliveries.byId(old.deliveryId))?.state,'undelivered');
    assert.equal((await f.store.sessions.eventsAfter(asSessionId(old.sessionId),0)).length,1);
    const next = value(await send('new-intent'));
    assert.notEqual(next.sessionId,old.sessionId);
    assert.deepEqual(counts(f.store),[2,2,2,2,2]);
    assert.deepEqual(f.dispatched,[]);
  });
}

for (const end of ['absent','unknown','genuine'] as const) {
  test(`interrupted direct turn with ${end} matching ended: durable fold, journal replay, SSE and receipt agree`, async t => {
    const f = await fixture(t);
    const send = (id:string) => f.service.send(alice,f.p.id,bot.id,id,`message ${id}`);
    const a = value(await send('A'));
    const sid = asSessionId(a.sessionId);
    assert.ok(await f.store.deliveries.claimSend(a.deliveryId,2));
    if (end !== 'absent') {
      const event = {kind:'ended' as const, outcome:'interrupted' as const,deliveryId:a.deliveryId,...(end==='unknown'?{outcomeUnknown:true as const}:{})};
      const prior = (await f.store.sessions.byId(sid))!;
      await f.store.sessions.append(applyEvent(prior,event,3),event,3);
    }
    await f.store.sessions.markInterrupted(sid,4);
    const interrupted = (await f.store.sessions.byId(sid))!;
    const b = value(await send('B'));
    const row = (await f.store.sessions.eventsAfter(sid,b.seq-1))[0]!;
    const expected = end==='genuine' ? 'running' : 'interrupted';
    assert.equal(row.event.kind,'prompt');
    assert.equal('queuedBehindInterrupted' in row.event,end!=='genuine');
    assert.equal(applyEvent(interrupted,row.event,5).status,expected);
    assert.deepEqual(f.frames.at(-1),{sessionId:sid,seq:b.seq,event:row.event,status:expected});
    assert.equal((await f.store.sessions.byId(sid))?.status,expected);
    assert.deepEqual(value(await send('B')),b);
    assert.equal(f.frames.length,2);
    assert.equal((await f.store.deliveries.byId(a.deliveryId))?.state,'sending');
    assert.deepEqual(f.dispatched,[]);
  });
}
