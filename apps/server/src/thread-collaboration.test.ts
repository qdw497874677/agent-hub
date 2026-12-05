import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { installThreadCollaborationRoutes } from './thread-collaboration-routes.ts';
import type { ThreadCollaborationService } from './thread-collaboration.ts';
import { createThreadCollaborationService } from './thread-collaboration.ts';
import { DatabaseSync } from 'node:sqlite';
import { createTeamMemberships, createSqliteThreadCollaboration } from '@agent-hub/storage-sqlite';

test('collaboration routes apply strict DTOs, no-store and recipient approval paths', async()=>{
  const calls:unknown[][]=[];
  const service={
    get:async(...args:unknown[])=>{calls.push(args);return {ok:true,value:{enrolled:false,audience:'project'}};},
    invite:async(...args:unknown[])=>{calls.push(args);return {ok:true,value:{kind:'ok',status:'pending'}};},
    list:async(...args:unknown[])=>{calls.push(args);return {ok:true,value:{invites:[]}};},
    respond:async(...args:unknown[])=>{calls.push(args);return {ok:true,value:{kind:'ok'}};}
  } as unknown as ThreadCollaborationService;
  const app=new Hono();installThreadCollaborationRoutes(app,service,()=>null);
  const read=await app.request('/api/threads/t/collaboration');
  assert.equal(read.status,200);assert.equal(read.headers.get('cache-control'),'no-store');
  const bad=await app.request('/api/threads/t/collaboration/invites',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({extra:true})});
  assert.equal(bad.status,400);assert.equal(calls.length,1);
  const approve=await app.request('/api/me/thread-collaboration/approvals/i/approve',{method:'POST'});
  assert.equal(approve.status,200);assert.deepEqual(calls.at(-1),[null,'i','approve']);
});

test('authenticated Hono seam keeps pending content hidden and lists accepted shares across accounts',async()=>{
  const db=new DatabaseSync(':memory:');try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT,team_id TEXT,role TEXT,disabled_at INTEGER,deleted_at INTEGER);
      CREATE TABLE teams(id TEXT PRIMARY KEY);CREATE TABLE team_roles(id TEXT PRIMARY KEY,team_id TEXT,permissions TEXT);
      CREATE TABLE projects(id TEXT PRIMARY KEY,team_id TEXT,deleted_at INTEGER);CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT);
      CREATE TABLE human_thread_managed(thread_id TEXT,account_id TEXT,project_id TEXT,binding_id TEXT,session_id TEXT,turn_id TEXT,delivery_id TEXT,ordinal INTEGER);
      CREATE TABLE human_thread_bindings(id TEXT,thread_id TEXT,account_id TEXT,project_id TEXT,session_id TEXT,root TEXT,workspace_id TEXT,worker_id TEXT);
      CREATE TABLE human_thread_turns(id TEXT,thread_id TEXT,binding_id TEXT,session_id TEXT,delivery_id TEXT);
      CREATE TABLE human_thread_launch_receipts(account_id TEXT,thread_id TEXT,binding_id TEXT,turn_id TEXT,session_id TEXT,delivery_id TEXT);
      CREATE TABLE human_thread_intents(thread_id TEXT,ordinal INTEGER,account_id TEXT,turn_id TEXT,delivery_id TEXT,binding_id TEXT,session_id TEXT,state TEXT);
      CREATE TABLE sessions(id TEXT,origin_project_id TEXT,created_by TEXT,bot_id TEXT,group_id TEXT,task_id TEXT);
      INSERT INTO teams VALUES('A'),('B');INSERT INTO users VALUES('owner','o@x','A','admin',NULL,NULL),('guest','g@x','B','member',NULL,NULL),('outsider','x@x','B','member',NULL,NULL);
      INSERT INTO projects VALUES('p','A',NULL);INSERT INTO human_threads VALUES('t','owner','p');
      INSERT INTO human_thread_managed VALUES('t','owner','p','b','s','turn','d',0);INSERT INTO human_thread_bindings VALUES('b','t','owner','p','s','/registered','w','worker');INSERT INTO sessions VALUES('s','p','owner',NULL,NULL,NULL);
      INSERT INTO human_thread_turns VALUES('turn','t','b','s','d');INSERT INTO human_thread_launch_receipts VALUES('owner','t','b','turn','s','d');`);
    const membership=createTeamMemberships(db),storage=createSqliteThreadCollaboration(db,membership);
    const users={byId:async(id:string)=>{const u=db.prepare('SELECT * FROM users WHERE id=?').get(id);return u?{id:u.id,email:u.email,teamId:u.team_id,role:u.role,disabledAt:u.disabled_at,deletedAt:u.deleted_at}:null;}};
    let projectReadable=false,sessionReadable=false,oldReadable=false,mutateDuringRead=false;
    const deps={access:{context:async()=>({hubTeamId:null,settings:{membersCanAddMachines:true}})},projects:{byId:async()=>projectReadable?{id:'p',teamId:'A',createdBy:'owner',members:[],deletedAt:null}:null},sessions:{byId:async(id:string)=>{if(mutateDuringRead){mutateDuringRead=false;db.prepare("UPDATE users SET email=email WHERE id='owner'").run();}return sessionReadable&&(id!=='s'||oldReadable)?{id,originProjectId:'p',createdBy:'owner'}:null;}},now:()=>10};
    const store={users,access:{grants:{activeFor:async()=>[]}}};
    const records={byThread:()=>({threadId:'t',projectId:'p',sessionId:String(db.prepare("SELECT session_id FROM human_thread_managed WHERE thread_id='t'").get()!.session_id)})};
    const service=createThreadCollaborationService(deps as never,store as never,records as never,storage,()=>true);
    const app=new Hono();installThreadCollaborationRoutes(app,service,(c:any)=>({user:{id:c.req.header('x-account')},loginId:'test'} as never));
    const req=(id:string,path:string,method='GET',body?:unknown)=>app.request(path,{method,headers:{'x-account':id,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    const body={accountId:'guest',scope:'write',expiresAt:100,version:null,teamId:'A',projectId:'p'};
    assert.equal((await req('owner','/api/threads/t/collaboration/invites','POST',body)).status,403);
    assert.equal(storage.enrolled('t'),false);assert.deepEqual(storage.shared('guest'),[]);assert.deepEqual(storage.pending('guest',10),[]);
    assert.equal((await req('owner','/api/threads/t/collaboration')).status,403);
    projectReadable=true;
    assert.equal((await req('owner','/api/threads/t/collaboration/invites','POST',body)).status,403);
    assert.equal(storage.enrolled('t'),false);sessionReadable=true;
    db.exec(`INSERT INTO sessions VALUES('s2','p','owner',NULL,NULL,NULL);
      INSERT INTO human_thread_bindings VALUES('b2','t','owner','p','s2','/registered','w','worker');
      INSERT INTO human_thread_turns VALUES('turn2','t','b2','s2','d2');
      INSERT INTO human_thread_intents VALUES('t',1,'owner','turn2','d2','b2','s2','completed');
      UPDATE human_thread_managed SET binding_id='b2',session_id='s2',turn_id='turn2',delivery_id='d2',ordinal=1 WHERE thread_id='t';`);
    assert.equal((await req('owner','/api/threads/t/collaboration/invites','POST',body)).status,403);
    assert.equal(storage.enrolled('t'),false);assert.deepEqual(storage.shared('guest'),[]);
    oldReadable=true;mutateDuringRead=true;
    assert.equal((await req('owner','/api/threads/t/collaboration/invites','POST',body)).status,409);
    assert.equal(storage.enrolled('t'),false);
    const sent=await req('owner','/api/threads/t/collaboration/invites','POST',body);
    assert.equal(sent.status,200);const invitation=await sent.json() as {id:string};
    assert.deepEqual(await (await req('owner','/api/me/thread-collaboration/threads')).json(),{threads:[{threadId:'t',teamId:'A',scope:'write'}]});
    const ownerMetadata=await (await req('owner','/api/threads/t/collaboration')).json() as {canTransfer:boolean};assert.equal(ownerMetadata.canTransfer,true);
    assert.deepEqual(await (await req('guest',`/api/me/thread-collaboration/invites/${invitation.id}`)).json(),{id:invitation.id,teamId:'A',decision:'pending'});
    assert.equal((await req('outsider',`/api/me/thread-collaboration/invites/${invitation.id}`)).status,403);
    assert.equal((await req('outsider',`/api/me/thread-collaboration/approvals/${invitation.id}`)).status,403);
    assert.equal((await req('guest','/api/threads/t/collaboration')).status,403);
    assert.deepEqual(await (await req('guest','/api/me/thread-collaboration/threads')).json(),{threads:[]});
    assert.equal((await req('outsider',`/api/me/thread-collaboration/invites/${invitation.id}/accept`,'POST')).status,403);
    const accepted=await req('guest',`/api/me/thread-collaboration/invites/${invitation.id}/accept`,'POST');
    assert.deepEqual(await accepted.json(),{kind:'ok',threadId:'t'});
    assert.deepEqual(await (await req('guest',`/api/me/thread-collaboration/invites/${invitation.id}`)).json(),{id:invitation.id,teamId:'A',decision:'accepted'});
    assert.deepEqual(await (await req('owner',`/api/me/thread-collaboration/approvals/${invitation.id}`)).json(),{id:invitation.id,teamId:'A',decision:'approved'});
    assert.deepEqual(await (await req('guest','/api/me/thread-collaboration/threads')).json(),{threads:[{threadId:'t',teamId:'A',scope:'write'}]});
    oldReadable=false;
    const metadata=await (await req('guest','/api/threads/t/collaboration')).json() as any;
    assert.deepEqual(metadata.environment,{state:'available',root:'/registered'});assert.equal(metadata.members,undefined);assert.equal(metadata.canTransfer,false);
    const noProof=createThreadCollaborationService(deps as never,store as never,records as never,storage);
    const hidden=await noProof.get({user:{id:'guest'},loginId:'test'} as never,'t');
    assert.equal(hidden.ok,true);if(hidden.ok)assert.deepEqual(hidden.value.environment,{state:'unavailable'});
    assert.equal((await req('outsider','/api/threads/t/collaboration')).status,403);
    membership.revoke('guest','A',11);membership.grant('guest','A','member',12);
    assert.deepEqual(await (await req('guest','/api/me/thread-collaboration/threads')).json(),{threads:[]});
    assert.equal((await req('guest','/api/threads/t/collaboration')).status,403);
  }finally{db.close();}
});
