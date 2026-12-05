import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { asLoginId, asTeamId, asUserId, createAccessPolicy, type Principal } from '@agent-hub/domain';
import { inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore, createSqliteThreadEvents } from '@agent-hub/storage-sqlite';
import { createThreadEventsService } from './thread-events.ts';
import { installThreadEventsRoutes } from './thread-events-routes.ts';

const alice:Principal={user:{id:asUserId('u'),displayName:'U',email:'u@example.invalid',role:'owner',passwordHash:null,emailVerifiedAt:1,disabledAt:null,deletedAt:null,createdAt:1,teamId:asTeamId('team'),clusterAdmin:true},loginId:asLoginId('login')};
type Action={bindingId:string;approvalId:string;turnId:string;deliveryId:string;sourceSeq:number};
type Page={events:{cursor:number;bindingId?:string;sourceSeq?:number;agentId:string;model:string;event:Record<string,unknown>;action?:Action}[];nextCursor:number;hasMore:boolean};

test('authorized multi-binding pages, late event, deny and revocation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-events-view-')); const store=openSqliteStore(join(dir,'db'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  await store.users.save(alice.user);
  const index=createSqliteThreadEvents(store.db);
  store.db.exec(`INSERT INTO projects(id,name,root_path,created_at,team_id,created_by) VALUES('p','P','/synthetic',1,'team','u');
    INSERT INTO human_threads VALUES('t','u','p',1);
    INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('a','agent-a','model-a','root','running',0,1,1,'u','p'),('b','agent-b','model-b','root','running',0,1,1,'u','p');
    INSERT INTO human_thread_bindings VALUES('ba','t','a','u','p','w','worker','/tmp','agent-a','model-a','{}'),('bb','t','b','u','p','w','worker','/tmp','agent-b','model-b','{}');
    INSERT INTO human_thread_turns VALUES('turn','t','ba','a','delivery',1);
    INSERT INTO human_thread_launch_receipts VALUES('u','draft','command',1,'t','ba','turn','a','delivery','hash');
    INSERT INTO journal VALUES('a',1,'prompt','{"kind":"prompt","text":"A","author":{"secret":"hidden"}}',1,1),('b',1,'prompt','{"kind":"prompt","text":"B"}',2,1),('a',2,'approval','{"kind":"approval","phase":"request","id":"unsafe","title":"review"}',3,1);`);
  const world=inMemoryDeps(); const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  const deps={...world.deps,access,projects:store.projects,sessions:store.sessions};
  const service=createThreadEventsService(deps,store,index); let principal:Principal|null=alice;
  const app=new Hono(); installThreadEventsRoutes(app,service,()=>principal);
  const get=(query='')=>app.request(`/api/threads/t/events${query}`);
  const res=await get('?limit=2'); assert.equal(res.status,200); assert.equal(res.headers.get('cache-control'),'no-store');
  const first=await res.json() as Page; assert.equal(first.nextCursor,2); assert.equal(first.hasMore,true); assert.deepEqual(first.events.map(e=>[e.bindingId,e.sourceSeq,e.agentId,e.model]),[['ba',1,'agent-a','model-a'],['bb',1,'agent-b','model-b']]);
  assert.deepEqual(first.events[0]!.event,{kind:'prompt',text:'A'});
  const second=await (await get('?after=2')).json() as Page; assert.equal(second.nextCursor,3); assert.equal(second.hasMore,false); assert.equal(second.events[0]!.bindingId,undefined); assert.equal(second.events[0]!.sourceSeq,undefined); assert.deepEqual(second.events[0]!.event,{kind:'approval',phase:'request',title:'review'});
  assert.equal((await get('?limit=101')).status,400);
  principal={...alice,user:{...alice.user,id:asUserId('other')}}; assert.equal((await get()).status,404);
  principal=alice; store.db.exec("UPDATE sessions SET origin_project_id='other' WHERE id='a'"); assert.equal((await get('?after=1')).status,404);
  store.db.exec("UPDATE sessions SET origin_project_id='p' WHERE id='a'; UPDATE users SET disabled_at=1 WHERE id='u'"); assert.equal((await get()).status,404);
});

test('approval action requires owner, independent exact live proof and a fresh authorization fence',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-action-view-')); const store=openSqliteStore(join(dir,'db'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const reader:Principal={...alice,user:{...alice.user,id:asUserId('reader'),email:'reader@example.invalid'}};
  await store.users.save(alice.user); await store.users.save(reader.user);
  const index=createSqliteThreadEvents(store.db);
  store.db.exec(`INSERT INTO projects(id,name,root_path,created_at,team_id,created_by) VALUES('p','P','/synthetic',1,'team','u');
    INSERT INTO human_threads VALUES('t','u','p',1);
    INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('s','a','m','root','running',0,1,1,'u','p');
    INSERT INTO human_thread_bindings VALUES('b','t','s','u','p','w','worker','/tmp','a','m','{}');
    INSERT INTO human_thread_turns VALUES('turn-root','t','b','s','delivery-root',1);
    INSERT INTO human_thread_launch_receipts VALUES('u','draft','command',1,'t','b','turn-root','s','delivery-root','hash');
    INSERT INTO journal VALUES('s',1,'approval','{"kind":"approval","phase":"request","id":"approval-secret","title":"review"}',1,1),('s',2,'approval','{"kind":"approval","phase":"resolved","id":"resolved-secret"}',2,1);`);
  const world=inMemoryDeps(); const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  const deps={...world.deps,access,projects:store.projects,sessions:store.sessions};
  let mode:'pending'|'stale'|'wrong'|'throw'|'revoke'='pending'; let calls=0;
  const actionFor=async (_:Principal,source:{threadId:string;bindingId:string;sessionId:string;sourceSeq:number;approvalId:string}):Promise<Action|null>=>{
    calls++; assert.deepEqual(source,{threadId:'t',bindingId:'b',sessionId:'s',sourceSeq:1,approvalId:'approval-secret'});
    if (mode==='revoke') store.db.exec("UPDATE users SET disabled_at=1 WHERE id='u'");
    if (mode==='throw') throw new Error('proof unavailable');
    if (mode==='stale') return null;
    return {bindingId:'b',approvalId:mode==='wrong'?'other':source.approvalId,turnId:'turn',deliveryId:'delivery',sourceSeq:1};
  };
  const service=createThreadEventsService(deps,store,index,{actionFor});
  const owner=await service.events(alice,'t',0,10); assert.ok(owner); assert.deepEqual(owner.events[0]!.action,{bindingId:'b',approvalId:'approval-secret',turnId:'turn',deliveryId:'delivery',sourceSeq:1});
  assert.equal(owner.events[1]!.action,undefined); assert.equal(calls,1);
  const shared=await service.events(reader,'t',0,10); assert.ok(shared); assert.equal(shared.events[0]!.action,undefined); assert.equal(calls,1); assert.ok(!JSON.stringify(shared).includes('approval-secret'));
  mode='stale'; const stale=await service.events(alice,'t',0,10); assert.ok(stale); assert.equal(stale.events[0]!.action,undefined); assert.ok(!JSON.stringify(stale).includes('approval-secret'));
  mode='wrong'; const wrong=await service.events(alice,'t',0,10); assert.ok(wrong); assert.equal(wrong.events[0]!.action,undefined);
  mode='throw'; const unavailable=await service.events(alice,'t',0,10); assert.ok(unavailable); assert.equal(unavailable.events[0]!.action,undefined); assert.ok(!JSON.stringify(unavailable).includes('approval-secret'));
  const withoutVerifier=await createThreadEventsService(deps,store,index).events(alice,'t',0,10); assert.ok(withoutVerifier); assert.equal(withoutVerifier.events[0]!.action,undefined);
  mode='revoke'; assert.equal(await service.events(alice,'t',0,10),null);
});

test('long thread pages authorize exact sources including late old events and lookahead',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-many-bindings-')); const store=openSqliteStore(join(dir,'db'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});}); await store.users.save(alice.user);
  const index=createSqliteThreadEvents(store.db);
  store.db.exec("INSERT INTO projects(id,name,root_path,created_at,team_id,created_by) VALUES('p','P','/synthetic',1,'team','u'); INSERT INTO human_threads VALUES('t','u','p',1)");
  const session=store.db.prepare("INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES(?,'a','m','root','running',0,1,1,'u','p')");
  const binding=store.db.prepare("INSERT INTO human_thread_bindings VALUES(?,'t',?,'u','p','w','worker','/tmp','a','m','{}')");
  const journal=store.db.prepare("INSERT INTO journal VALUES(?,1,'text',?,1,1)");
  for(let i=0;i<102;i++){session.run(`s${i}`);binding.run(`b${i}`,`s${i}`);journal.run(`s${i}`,JSON.stringify({kind:'text',delta:`message ${i}`}));}
  store.db.exec("INSERT INTO human_thread_turns VALUES('turn','t','b0','s0','delivery',1); INSERT INTO human_thread_launch_receipts VALUES('u','draft','command',1,'t','b0','turn','s0','delivery','hash'); INSERT INTO journal VALUES('s1',2,'text','{\"kind\":\"text\",\"delta\":\"late\"}',2,1)");
  const world=inMemoryDeps();const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  let denied=''; const sessions={...store.sessions,byId:async (id:Parameters<typeof store.sessions.byId>[0])=>String(id)===denied?null:store.sessions.byId(id)};
  const service=createThreadEventsService({...world.deps,access,projects:store.projects,sessions},store,index);
  const first=await service.events(alice,'t',0,100);assert.ok(first);assert.equal(first.events.length,100);assert.equal(first.hasMore,true);
  const last=await service.events(alice,'t',100,100);assert.ok(last);assert.deepEqual(last.events.map(e=>e.cursor),[101,102,103]); assert.equal(last.events[2]!.bindingId,'b1');
  denied='s1';assert.equal(await service.events(alice,'t',100,100),null);
  denied='s100';assert.equal(await service.events(alice,'t',0,100),null);
  denied='s0';assert.equal(await service.events(alice,'t',103,100),null);
});

test('accepted steer projection keeps original binding and turn, with current source ACL',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-steer-view-'));const store=openSqliteStore(join(dir,'db'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  await store.users.save(alice.user);const index=createSqliteThreadEvents(store.db);
  store.db.exec(`INSERT INTO projects(id,name,root_path,created_at,team_id,created_by) VALUES('p','P','/synthetic',1,'team','u');
    INSERT INTO human_threads VALUES('t','u','p',1);
    INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('s','a','m','root','running',0,1,1,'u','p');
    INSERT INTO human_thread_bindings VALUES('b','t','s','u','p','w','worker','/tmp','a','m','{}');
    INSERT INTO human_thread_turns VALUES('turn','t','b','s','delivery',1);
    INSERT INTO human_thread_launch_receipts VALUES('u','draft','command',1,'t','b','turn','s','delivery','hash');
    INSERT INTO human_thread_steer_receipts VALUES('t','u','msg','turn','hash','{"sessionId":"s","turnId":"turn"}','adjust','accepted',2);
    INSERT INTO human_thread_steer_facts VALUES('t','msg','turn','s','adjust',3);`);
  const world=inMemoryDeps();const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  let revoked=false;const sessions={...store.sessions,byId:async (id:Parameters<typeof store.sessions.byId>[0])=>revoked?null:store.sessions.byId(id)};
  const service=createThreadEventsService({...world.deps,access,projects:store.projects,sessions},store,index);
  const result=await service.events(alice,'t',0,10);assert.ok(result); assert.deepEqual(result.events[0],{cursor:1,bindingId:'b',sessionId:'s',turnId:'turn',messageId:'msg',at:3,agentId:'a',model:'m',event:{kind:'steer',text:'adjust'}});
  store.db.exec(`INSERT INTO journal VALUES('s',1,'steer','{"kind":"steer","text":"forged"}',4,1)`);
  const forged=await service.events(alice,'t',1,10);assert.ok(forged);assert.deepEqual(forged.events[0]!.event,{kind:'unavailable'});
  revoked=true;assert.equal(await service.events(alice,'t',0,10),null);
});

test('shared read is a fresh independent grant and canonical account prompt carries author',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-shared-view-'));const store=openSqliteStore(join(dir,'db'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  await store.users.save(alice.user);const index=createSqliteThreadEvents(store.db);
  store.db.exec(`INSERT INTO projects(id,name,root_path,created_at,team_id,created_by) VALUES('p','P','/synthetic',1,'team','u'); INSERT INTO human_threads VALUES('t','u','p',1);
    INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('s','a','m','root','running',0,1,1,'u','p');
    INSERT INTO human_thread_bindings VALUES('b','t','s','u','p','w','worker','/tmp','a','m','{}'); INSERT INTO human_thread_turns VALUES('turn','t','b','s','delivery',1);
    INSERT INTO human_thread_launch_receipts VALUES('u','draft','command',1,'t','b','turn','s','delivery','hash');
    INSERT INTO journal VALUES('s',1,'prompt','{"kind":"prompt","text":"hello","promptActor":"account","author":{"id":"author","name":"Actual","extra":"secret"}}',1,1);`);
  const world=inMemoryDeps(),access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  let allowed=true,missing=false,canonical=true,canonicalCalls=0,expireCanonical=false;const collaboration={enrolled:()=>true,canonical:()=>canonical&&(!expireCanonical||++canonicalCalls===1),access:()=>missing?null:({canRead:allowed,canSend:false,canManage:false,stewardId:'other',teamId:'team',projectId:'p',audience:'project' as const,archived:false}),promptAuthor:()=>({id:'author',name:'Actual'})};
  const service=createThreadEventsService({...world.deps,access,projects:store.projects,sessions:store.sessions},store,index,undefined,collaboration);
  const result=await service.events(alice,'t',0,10);assert.ok(result);assert.deepEqual(result.events[0]!.event.author,{id:'author',name:'Actual'});
  missing=true;assert.equal(await service.events(alice,'t',0,10),null);missing=false;
  allowed=false;assert.ok(await service.events(alice,'t',0,10));
  canonical=false;assert.equal(await service.events(alice,'t',0,10),null);
  canonical=true;expireCanonical=true;assert.equal(await service.events(alice,'t',0,10),null);assert.ok(canonicalCalls>=2);
});
