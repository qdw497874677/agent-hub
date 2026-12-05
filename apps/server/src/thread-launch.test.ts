import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { asAgentId, asLoginId, asSessionId, asTeamId, asUserId, createAccessPolicy, createProject, newWorkspace, ok, startCommand,
  type AgentDescriptor, type DomainError, type Principal, type Result } from '@agent-hub/domain';
import { inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore, createSqliteThreadDrafts, type SqliteStore } from '@agent-hub/storage-sqlite';
import { createSessionQueue } from './session-queue.ts';
import { createThreadLaunchService } from './thread-launch.ts';
import { installThreadLaunchRoutes } from './thread-launch-routes.ts';
import { Hono } from 'hono';

function value<T>(r:Result<T,DomainError>):T { assert.ok(r.ok,JSON.stringify(r)); return r.value; }
const alice:Principal={user:{id:asUserId('alice'),displayName:'Alice',email:'alice@example.test',role:'owner',passwordHash:null,emailVerifiedAt:1,disabledAt:null,deletedAt:null,createdAt:1,teamId:asTeamId('team'),clusterAdmin:true},loginId:asLoginId('alice')};
function runtime(store:SqliteStore) {
  const w=inMemoryDeps();
  w.agents.push({id:asAgentId('fake'),label:'Fake',models:['m1'],defaultModel:'m1',options:[],capabilities:{prompt:{state:'available'}} as AgentDescriptor['capabilities']});
  w.workers.push({workerId:'w1',label:'one',origin:'remote',state:'online',agentIds:['fake'],agentModels:[{agentId:'fake',models:['m1'],defaultModel:'m1',readiness:{state:'ready'}}]});
  const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:w.deps.gateway});
  const deps={...w.deps,projects:store.projects,sessions:store.sessions,workspaces:store.workspaces,tasks:store.tasks,access,queue:createSessionQueue(),now:Date.now};
  return {...w,service:createThreadLaunchService(deps,store,async()=>ok(null))};
}
async function fixture(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'thread-launch-'));
  const path=join(dir,'hub.db'); const store=openSqliteStore(path);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  await store.users.save(alice.user);
  const p=value(createProject({name:'p',now:1,teamId:'team',createdBy:alice.user.id})); await store.projects.save(p);
  const ws=value(newWorkspace({projectId:p.id,workerId:'w1',path:join(dir,'work'),kind:'long_lived',source:'linked',now:1}));
  assert.equal((await store.workspaces.save(ws)).status,'saved');
  const body={projectId:p.id,workspaceId:ws.id,workerId:'w1',agentId:'fake',model:'m1',options:{},text:'hello',attachmentIds:[]};
  const drafts=createSqliteThreadDrafts(store.db);
  return {store,path,p,ws,body,drafts,...runtime(store)};
}
const counts=(s:SqliteStore)=>['human_threads','human_thread_bindings','human_thread_turns','sessions','journal','message_delivery','human_thread_launch_receipts'].map(t=>Number(s.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get()!.n));

test('atomic first launch, semantic replay across connections and restart; reads do not create or dispatch',async t=>{
  const f=await fixture(t);
  assert.deepEqual(value(await f.service.receipt(alice,'draft')),{receipt:null});
  assert.deepEqual(counts(f.store),[0,0,0,0,0,0,0]);
  assert.equal(f.drafts.put('alice','draft',0,f.body).kind,'saved');
  const peer=openSqliteStore(f.path); t.after(()=>peer.close());
  const other=runtime(peer);
  const send=(commandId:string)=>({draftId:'draft',commandId,revision:1,...f.body});
  const [a,b]=await Promise.all([f.service.launch(alice,send('a')),other.service.launch(alice,send('b'))]);
  const r=value(a).receipt; assert.deepEqual(value(b).receipt,r);
  assert.match(r.threadId,/^thread_/);
  assert.deepEqual(counts(f.store),[1,1,1,1,1,1,1]);
  const provenance=f.store.db.prepare('SELECT * FROM session_provenance WHERE session_id=?').get(r.sessionId)!;
  assert.equal(provenance.actor_kind,'user'); assert.equal(provenance.actor_id,'alice'); assert.equal(provenance.backfilled,0);
  const audit=f.store.db.prepare("SELECT * FROM audit_log WHERE action='session.created' AND target=?").get(r.sessionId)!;
  assert.match(String(audit.detail),new RegExp(String(provenance.id))); assert.doesNotMatch(String(audit.detail),/hello/);
  assert.equal(f.frames.length+other.frames.length,1);
  assert.deepEqual(f.dispatched,[]); assert.deepEqual(other.dispatched,[]);
  assert.equal(f.drafts.get('alice','draft')?.acceptedRevision,1);
  assert.equal(f.drafts.put('alice','draft',1,{...f.body,text:'new text'}).kind,'saved');
  assert.deepEqual(value(await other.service.receipt(alice,'draft')).receipt,r);
  assert.deepEqual(value(await other.service.launch(alice,send('c'))).receipt,r);
  const binding=f.store.threadLaunch.bySession(r.sessionId); assert.ok(binding);
  assert.equal((await f.service.check(binding,'unowned')).ok,false);
  const valid=value(await f.service.check(binding,r.deliveryId)); assert.equal(valid(),true);
  const session=await f.store.sessions.byId(asSessionId(r.sessionId)); assert.ok(session && session.workerId);
  const start=startCommand({...session,workerId:session.workerId},binding.root,null);
  assert.equal(f.service.matchesStart(binding,start),true);
  assert.equal(f.service.matchesStart(binding,{...start,agentId:'wrong'}),false);
  assert.equal(f.service.matchesStart(binding,{...start,options:{...start.options,model:'wrong'}}),false);
  const conflict=await other.service.launch(alice,{...send('d'),text:'different'});
  assert.ok(!conflict.ok && conflict.error.code==='conflict');
  assert.equal(f.drafts.get('alice','draft')?.body.text,'new text');
  assert.deepEqual(counts(peer),[1,1,1,1,1,1,1]);
  assert.equal(Number(f.store.db.prepare("SELECT count(*) n FROM audit_log WHERE action='session.created' AND target=?").get(r.sessionId)!.n),1);
  const reopened=openSqliteStore(f.path); try { const fresh=runtime(reopened); assert.deepEqual(value(await fresh.service.receipt(alice,'draft')).receipt,r); assert.deepEqual(fresh.dispatched,[]); assert.equal((await reopened.deliveries.byId(r.deliveryId))?.attempt,0); } finally { reopened.close(); }
});

test('a late transaction failure rolls back session, turn, delivery and draft marker',async t=>{
  const f=await fixture(t);
  f.drafts.put('alice','draft',0,f.body);
  f.store.db.exec("CREATE TRIGGER fail_thread_receipt BEFORE INSERT ON human_thread_launch_receipts BEGIN SELECT RAISE(ABORT, 'simulated crash'); END");
  await assert.rejects(f.service.launch(alice,{draftId:'draft',commandId:'first',revision:1,...f.body}),/simulated crash/);
  assert.deepEqual(counts(f.store),[0,0,0,0,0,0,0]);
  assert.equal(Number(f.store.db.prepare('SELECT count(*) n FROM session_provenance').get()!.n),0);
  assert.equal(Number(f.store.db.prepare("SELECT count(*) n FROM audit_log WHERE action='session.created'").get()!.n),0);
  assert.equal(f.drafts.get('alice','draft')?.acceptedRevision,null);
  f.store.db.exec('DROP TRIGGER fail_thread_receipt');
  const accepted=value(await f.service.launch(alice,{draftId:'draft',commandId:'retry',revision:1,...f.body}));
  assert.equal(accepted.receipt.commandId,'retry');
  assert.deepEqual(counts(f.store),[1,1,1,1,1,1,1]);
});

test('rejects stale, wrong project/worker and unsupported attachments without writes',async t=>{
  const f=await fixture(t);
  f.drafts.put('alice','draft',0,f.body);
  const send={draftId:'draft',commandId:'a',revision:1,...f.body};
  for (const input of [{...send,revision:0},{...send,text:'different'},{...send,workerId:'wrong'},{...send,projectId:'wrong'},{...send,attachmentIds:['file']}]) {
    const r=await f.service.launch(alice,input); assert.equal(r.ok,false);
  }
  f.drafts.put('alice','draft',1,{...f.body,text:'newer'});
  const stale=await f.service.launch(alice,send); assert.equal(stale.ok,false);
  assert.deepEqual(counts(f.store),[0,0,0,0,0,0,0]);
  assert.equal(f.drafts.get('alice','draft')?.body.text,'newer');
});

test('requires positive exact model advertisement and readiness',async t=>{
  const f=await fixture(t);
  f.drafts.put('alice','draft',0,f.body);
  const send={draftId:'draft',commandId:'a',revision:1,...f.body};
  const index=f.workers.findIndex(w=>w.workerId==='w1'); const worker=f.workers[index]!;
  f.workers[index]={...worker,agentModels:[]};
  assert.equal((await f.service.launch(alice,send)).ok,false);
  f.workers[index]={...worker,agentModels:[{agentId:'fake',models:['m1'],defaultModel:'m1'}]};
  assert.equal((await f.service.launch(alice,send)).ok,false);
  f.workers[index]={...worker,agentModels:[{agentId:'fake',models:['other'],defaultModel:'other',readiness:{state:'ready'}}]};
  assert.equal((await f.service.launch(alice,send)).ok,false);
  assert.equal((await f.service.launch(alice,{...send,model:''})).ok,false);
  assert.deepEqual(counts(f.store),[0,0,0,0,0,0,0]);
});

test('refuses unproven options without consuming the draft or creating any launch effects',async t=>{
  const f=await fixture(t);
  const body={...f.body,options:{mode:'arbitrary'}};
  assert.equal(f.drafts.put('alice','options',0,body).kind,'saved');
  const result=await f.service.launch(alice,{draftId:'options',commandId:'first',revision:1,...body});
  assert.ok(!result.ok && result.error.code==='invalid');
  assert.deepEqual(counts(f.store),[0,0,0,0,0,0,0]);
  assert.deepEqual(f.drafts.get('alice','options')?.body,body);
  assert.equal(f.drafts.get('alice','options')?.acceptedRevision,null);
  assert.deepEqual(f.frames,[]); assert.deepEqual(f.dispatched,[]);
  const accepted=f.drafts.put('alice','options',1,f.body);
  assert.equal(accepted.kind,'saved');
  assert.ok((await f.service.launch(alice,{draftId:'options',commandId:'second',revision:2,...f.body})).ok);
});

test('delivery remains authorized after the server records model in session options',async t=>{
  const f=await fixture(t);
  f.drafts.put('alice','draft',0,f.body);
  const r=value(await f.service.launch(alice,{draftId:'draft',commandId:'first',revision:1,...f.body})).receipt;
  const binding=f.store.threadLaunch.bySession(r.sessionId)!;
  const session=await f.store.sessions.byId(asSessionId(r.sessionId)); assert.ok(session);
  await f.store.sessions.save({...session,options:{...session.options,model:session.model}});
  const checked=await f.service.check(binding,r.deliveryId);
  assert.ok(checked.ok,JSON.stringify(checked));
  assert.equal(checked.value(),true);
  const rehost=startCommand({...session,workerId:session.workerId!},binding.root,null);
  assert.equal(f.service.matchesStart(binding,rehost),true);
  assert.equal(f.service.matchesStart(binding,{...rehost,options:{model:binding.model}}),true);
  assert.equal(f.service.matchesStart(binding,{...rehost,options:{model:binding.model,evil:'yes'}}),false);
  await f.store.sessions.save({...session,options:{model:session.model,effort:'default',mode:'build'}});
  assert.equal((await f.service.check(binding,r.deliveryId)).ok,false);
  await f.store.sessions.save({...session,options:{model:session.model,effort:'high',mode:'build'}});
  assert.equal((await f.service.check(binding,r.deliveryId)).ok,false);
  await f.store.sessions.save({...session,options:{model:'other'}});
  assert.equal((await f.service.check(binding,r.deliveryId)).ok,false);
  await f.store.sessions.save({...session,options:{model:session.model,unexpected:'value'}});
  assert.equal((await f.service.check(binding,r.deliveryId)).ok,false);
  await f.store.sessions.save({...session,options:{model:session.model}});
  const fence=value(await f.service.check(binding,r.deliveryId));
  assert.equal(fence(),true);
  // Characterize the current conservative whole-DB fence; an unrelated edit
  // invalidates it as well. Do not weaken this without an authority snapshot.
  f.drafts.put('alice','unrelated',0,f.body);
  assert.equal(fence(),false);
  const revokedFence=value(await f.service.check(binding,r.deliveryId));
  await f.store.users.save({...alice.user,disabledAt:Date.now()});
  assert.equal(revokedFence(),false);
  assert.equal((await f.service.check(binding,r.deliveryId)).ok,false);
});

test('OpenCode restricted runtime defaults remain reports, not start options',async t=>{
  const f=await fixture(t);
  f.agents.push({id:asAgentId('opencode'),label:'OpenCode',models:['m1'],defaultModel:'m1',options:[],capabilities:{prompt:{state:'available'}} as AgentDescriptor['capabilities']});
  const i=f.workers.findIndex(w=>w.workerId==='w1'),w=f.workers[i]!;
  f.workers[i]={...w,agentIds:[...(w.agentIds??[]),'opencode'],agentModels:[...(w.agentModels??[]),{agentId:'opencode',models:['m1'],defaultModel:'m1',readiness:{state:'ready'}}]};
  const body={...f.body,agentId:'opencode'}; f.drafts.put('alice','opencode',0,body);
  const r=value(await f.service.launch(alice,{draftId:'opencode',commandId:'first',revision:1,...body})).receipt;
  const binding=f.store.threadLaunch.bySession(r.sessionId)!,session=await f.store.sessions.byId(asSessionId(r.sessionId)); assert.ok(session&&session.workerId);
  await f.store.sessions.save({...session,options:{model:'m1',effort:'default',mode:'build'}});
  assert.ok((await f.service.check(binding,r.deliveryId)).ok);
  await f.store.sessions.save({...session,options:{model:'m1',effort:'default',mode:'danger'}});
  assert.equal((await f.service.check(binding,r.deliveryId)).ok,false);
  assert.equal(f.service.matchesStart(binding,{...startCommand({...session,workerId:session.workerId},binding.root,null),options:{model:'m1',effort:'default',mode:'build'}}),false);
});

test('Codex reported effective settings are restricted and never become start authority',async t=>{
  const f=await fixture(t);
  f.agents.push({id:asAgentId('codex'),label:'Codex',models:['gpt-6.1-sol'],defaultModel:'gpt-6.1-sol',options:[],capabilities:{prompt:{state:'available'}} as AgentDescriptor['capabilities']});
  const i=f.workers.findIndex(w=>w.workerId==='w1'), w=f.workers[i]!;
  f.workers[i]={...w,agentIds:[...(w.agentIds??[]),'codex'],agentModels:[...(w.agentModels??[]),{agentId:'codex',models:['gpt-6.1-sol'],defaultModel:'gpt-6.1-sol',readiness:{state:'ready'}}]};
  const body={...f.body,agentId:'codex',model:'gpt-6.1-sol'}; f.drafts.put('alice','codex',0,body);
  const r=value(await f.service.launch(alice,{draftId:'codex',commandId:'first',revision:1,...body})).receipt;
  const binding=f.store.threadLaunch.bySession(r.sessionId)!, session=await f.store.sessions.byId(asSessionId(r.sessionId)); assert.ok(session&&session.workerId);
  const report={model:'gpt-6.1-sol',effort:'low',approval:'on-request',sandbox:'workspace-write'};
  await f.store.sessions.save({...session,options:report});
  assert.ok((await f.service.check(binding,r.deliveryId)).ok);
  await f.store.sessions.save({...session,options:{...report,effort:'high',approval:'untrusted',sandbox:'read-only'}});
  assert.ok((await f.service.check(binding,r.deliveryId)).ok);
  for(const bad of [{...report,model:'other'},{...report,approval:'never'},{...report,sandbox:'danger-full-access'},{...report,yolo:true},{...report,effort:'x'.repeat(200)}]) {
    await f.store.sessions.save({...session,options:bad}); assert.equal((await f.service.check(binding,r.deliveryId)).ok,false);
  }
  assert.equal(f.service.matchesStart(binding,{...startCommand({...session,workerId:session.workerId},binding.root,null),options:report}),false);
});

test('differing simultaneous payloads admit exactly one and preserve the frozen draft',async t=>{
  const f=await fixture(t);
  f.drafts.put('alice','draft',0,f.body);
  const peer=openSqliteStore(f.path); t.after(()=>peer.close());
  const second=runtime(peer);
  const base={draftId:'draft',commandId:'first',revision:1,...f.body};
  const [a,b]=await Promise.all([f.service.launch(alice,base),second.service.launch(alice,{...base,commandId:'second',text:'different'})]);
  assert.ok(a.ok); assert.ok(!b.ok && b.error.code==='conflict');
  assert.deepEqual(counts(f.store),[1,1,1,1,1,1,1]);
  assert.deepEqual(f.dispatched,[]); assert.deepEqual(second.dispatched,[]);
});

test('HTTP validates input and receipt visibility is owner scoped',async t=>{
  const f=await fixture(t);
  f.drafts.put('alice','draft',0,f.body);
  const app=new Hono(); let principal:Principal|null=alice;
  installThreadLaunchRoutes(app,f.service,()=>principal);
  const post=(body:unknown)=>app.request('/api/threads/launch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const input={draftId:'draft',commandId:'first',revision:1,...f.body};
  assert.equal((await post({...input,unexpected:'content'})).status,400);
  assert.equal((await post({...input,attachmentIds:['x']})).status,400);
  assert.equal((await post({...input,options:{flag:true}})).status,400);
  assert.equal((await post({...input,text:'x'.repeat(140000)})).status,413);
  assert.equal((await post(input)).status,202);
  const get=()=>app.request('/api/me/thread-drafts/draft/launch');
  const r=await get(); assert.equal(r.status,200); assert.equal(r.headers.get('cache-control'),'no-store');
  assert.ok((await r.json() as {receipt:unknown}).receipt);
  principal=null; assert.equal((await get()).status,403);
  principal={...alice,via:{kind:'bot'} as never}; assert.equal((await get()).status,403);
  assert.deepEqual(counts(f.store),[1,1,1,1,1,1,1]);
});

test('streamed launch bounds the body and keeps the original request principal',async t=>{
  const f=await fixture(t); f.drafts.put('alice','draft',0,f.body);
  const app=new Hono(); const authorized=new WeakSet<Request>();
  installThreadLaunchRoutes(app,f.service,c=>authorized.has(c.req.raw)?alice:null);
  function request(content:string) {
    const bytes=new TextEncoder().encode(content);
    const stream=new ReadableStream<Uint8Array>({start(c){for(let i=0;i<bytes.length;i+=1024)c.enqueue(bytes.subarray(i,i+1024));c.close();}});
    const req=new Request('http://localhost/api/threads/launch',{method:'POST',headers:{'content-type':'application/json'},body:stream,duplex:'half'} as RequestInit);
    authorized.add(req); return app.fetch(req);
  }
  const input={draftId:'draft',commandId:'first',revision:1,...f.body};
  const oversize=await request(JSON.stringify({...input,text:'x'.repeat(140000)}));
  assert.equal(oversize.status,413); assert.equal(oversize.headers.get('cache-control'),'no-store');
  assert.deepEqual(counts(f.store),[0,0,0,0,0,0,0]);
  assert.equal((await request(JSON.stringify(input))).status,202);
});
