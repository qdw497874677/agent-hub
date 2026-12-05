import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hono } from 'hono';
import { asAgentId, asLoginId, asTeamId, asUserId, asWorkspaceGroupId, createAccessPolicy, createProject, createTask, deriveSession, newWorkspace, ok, type Principal } from '@agent-hub/domain';
import { inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore, createSqliteThreadOrganization, createSqliteThreadTurns } from '@agent-hub/storage-sqlite';
import { createThreadDetailsService, installThreadDetailsRoutes } from './thread-details.ts';

test('an independent Thread invite reveals no project or machine, and revocation removes the details', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'thread-details-reader-'));
  const store = openSqliteStore(join(dir, 'db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner: Principal = { user: { id: asUserId('owner'), displayName:'Owner', email:'owner@test.invalid', role:'owner', passwordHash:null, emailVerifiedAt:1, disabledAt:null, deletedAt:null, createdAt:1, teamId:asTeamId('team'), clusterAdmin:true }, loginId:asLoginId('local') };
  const reader: Principal = { ...owner, user:{ ...owner.user, id:asUserId('reader'), email:'reader@test.invalid', role:'member', teamId:asTeamId('other'), clusterAdmin:false } };
  await store.users.save(owner.user); await store.users.save(reader.user);
  store.db.exec(`INSERT INTO projects(id,name,root_path,created_at,team_id,created_by) VALUES('p','Private','/secret/checkout',1,'team','owner');
    INSERT INTO human_threads VALUES('t','owner','p',1);
    INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('s','agent','model','root','running',0,1,1,'owner','p');
    INSERT INTO human_thread_bindings VALUES('b','t','s','owner','p','w','worker','/secret/checkout','agent','model','{}');
    INSERT INTO human_thread_turns VALUES('turn','t','b','s','d',1);
    INSERT INTO human_thread_launch_receipts VALUES('owner','draft','cmd',1,'t','b','turn','s','d','hash');
    INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES('s',1,'prompt','{"kind":"prompt","text":"hello"}',1,1);`);
  const world = inMemoryDeps();
  const access = createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  const deps = {...world.deps,access,projects:store.projects,sessions:store.sessions};
  let invited = true;
  const canonical = createSqliteThreadOrganization(store.db).canonical;
  let observeRead = () => {};
  const service = createThreadDetailsService(deps, store, {
    current:id=>createSqliteThreadTurns(store.db).byThread(id),
    shared:id=>id==='t', canonical,
    grant:(account,id)=> { observeRead(); return (account==='owner' || account==='reader' && invited) && id==='t' ? {projectId:'p',teamId:'team',canRead:true} : null; },
  });
  const app = new Hono(); installThreadDetailsRoutes(app,service,()=>reader);
  const ownerApp = new Hono(); installThreadDetailsRoutes(ownerApp,service,()=>owner);
  const pinned=(who:'owner'|'reader', binding:string, session:string) => (who==='owner'?ownerApp:app).request('/api/threads/t/details?section=summary',{
    headers:{'x-hub-expected-account':who,'x-hub-expected-binding':binding,'x-hub-expected-session':session},
  });
  let token='';
  const get = (url:string, account='reader', scope=token) => app.request(url, { headers:{'x-hub-expected-account':account,...(scope?{'x-hub-details-scope':scope}:{})} });
  const response = await get('/api/threads/t/details?include=tasks,limits,context,load');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(await response.json(), {subject:{kind:'thread',id:'t'},automationThreadId:'t'});
  const summary=await get('/api/threads/t/details?section=summary');
  assert.equal(summary.status,200);
  const summaryBody=await summary.json() as any; token=summaryBody.detailsScope;
  assert.match(token,/^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(summaryBody).sort(),['automationThreadId','detailsScope','subject']);
  assert.equal(JSON.stringify(summaryBody).includes('/secret/checkout'),false);
  assert.equal((await pinned('owner','b','s')).status,200);
  assert.equal((await pinned('reader','b','s')).status,404);
  assert.equal((await pinned('reader','wrong','wrong')).status,404);
  const invitedRepo=await get('/api/threads/t/details?section=repo&workspaceId=unknown');
  assert.equal(invitedRepo.status,200);
  assert.deepEqual(await invitedRepo.json(),{subject:{kind:'thread',id:'t'},automationThreadId:'t',detailsScope:token,repositories:[]});
  assert.equal((await get('/api/sessions/s/details')).status,404);
  assert.equal((await get('/api/threads/t/details','owner')).status,403);
  // An unrelated event arriving during a read must not masquerade as revocation.
  store.db.exec('CREATE TEMP TABLE unrelated_activity (n INTEGER)');
  let reads = 0;
  observeRead = () => { if (++reads===1) store.db.exec('INSERT INTO unrelated_activity VALUES (1)'); };
  assert.equal((await get('/api/threads/t/details')).status,200);
  // Switch the real current binding after the initial access resolved it. The
  // final access must reject that in-flight response even for a shared reader.
  store.db.exec(`INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('s2','agent','model','root','running',0,1,1,'owner','p');
    INSERT INTO human_thread_bindings VALUES('b2','t','s2','owner','p','w2','worker2','/secret/new','agent','model','{}');
    INSERT INTO human_thread_managed VALUES('t','owner','p','b','turn','s','d',1);`);
  for (const query of ['summary','environment','services','optional&include=context','repo&workspaceId=unknown']) {
    store.db.exec("UPDATE human_thread_managed SET binding_id='b',session_id='s' WHERE thread_id='t'");
    observeRead=()=>{};
    token=(await (await get('/api/threads/t/details?section=summary','reader','')).json() as any).detailsScope;
    reads=0;
    observeRead=()=>{if (++reads===1) store.db.exec("UPDATE human_thread_managed SET binding_id='b2',session_id='s2' WHERE thread_id='t'");};
    assert.equal((await get(`/api/threads/t/details?section=${query}`)).status,404,query);
  }
  observeRead=()=>{};
  assert.equal((await pinned('owner','b','s')).status,404); // first summary, no scope, stale host binding
  assert.equal((await pinned('owner','b2','s')).status,404);
  assert.equal((await pinned('owner','b','s2')).status,404);
  assert.equal((await pinned('owner','b2','s2')).status,200);
  assert.equal((await pinned('reader','b2','s2')).status,404);
  for (const query of ['summary','environment','services','optional&include=context','repo&workspaceId=unknown']) {
    assert.equal((await get(`/api/threads/t/details?section=${query}`)).status,404,query);
  }
  const refreshed=await get('/api/threads/t/details?section=summary','reader','');
  assert.equal(refreshed.status,200);
  const fresh=await refreshed.json() as any;
  assert.notEqual(fresh.detailsScope,token);
  assert.deepEqual(Object.keys(fresh).sort(),['automationThreadId','detailsScope','subject']);
  assert.equal(JSON.stringify(fresh).includes('/secret/new'),false);
  token=fresh.detailsScope;
  assert.equal((await get('/api/threads/t/details?section=services')).status,200);
  assert.equal((await get('/api/threads/t/details?section=services','reader','')).status,400);
  store.db.exec("UPDATE human_thread_managed SET binding_id='b',session_id='s' WHERE thread_id='t'");
  const restored=await get('/api/threads/t/details?section=summary','reader','');
  token=(await restored.json() as any).detailsScope;
  reads = 0;
  observeRead = () => { if (++reads===2) invited=false; };
  assert.equal((await get('/api/threads/t/details')).status,404);
  observeRead = () => {};
  invited = false;
  assert.equal((await get('/api/threads/t/details')).status,404);
  invited = true; reads = 0;
  observeRead = () => { if (++reads===2) store.db.exec("DELETE FROM journal WHERE session_id='s' AND seq=1"); };
  assert.equal(canonical('t','s','p'),true);
  assert.equal((await get('/api/threads/t/details?section=repo&workspaceId=unknown')).status,404);
  assert.equal(canonical('t','s','p'),false);
  observeRead = () => {};
  assert.equal((await get('/api/threads/t/details?section=repo&workspaceId=unknown')).status,404);
});

test('section reads isolate slow repositories, reject arbitrary targets and recheck revocation', {timeout:3000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'thread-details-sections-'));
  const store = openSqliteStore(join(dir, 'db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner: Principal = { user: { id: asUserId('owner'), displayName:'Owner', email:'owner@test.invalid', role:'owner', passwordHash:null, emailVerifiedAt:1, disabledAt:null, deletedAt:null, createdAt:1, teamId:asTeamId('team'), clusterAdmin:true }, loginId:asLoginId('local') };
  await store.users.save(owner.user);
  const world = inMemoryDeps();
  const projectResult = createProject({name:'p', now:1, createdBy:owner.user.id, teamId:owner.user.teamId}); assert.ok(projectResult.ok);
  const project = projectResult.value; await world.deps.projects.save(project);
  const task = createTask({projectId:project.id,title:'task',now:1}); assert.ok(task.ok); await world.deps.tasks.save(task.value);
  const groupId=asWorkspaceGroupId('group');
  const spaces = await Promise.all(['slow','fast'].map(async name => {
    const w=newWorkspace({projectId:project.id,workerId:null,path:`/fixture/${name}`,groupId,kind:'temporary',source:'worktree',ownerTaskId:task.value.id,now:1}); assert.ok(w.ok); await world.deps.workspaces.save(w.value); return w.value;
  }));
  const members=spaces.map((w,i)=>({workspaceId:w.id,name:i?'fast':'slow',repoId:null,state:'ready' as const,error:null}));
  await world.deps.workspaceGroups.save({id:groupId,projectId:project.id,workerId:null,root:'/fixture',members,state:'ready',ownerTaskId:null,createdAt:1,error:null});
  const made=deriveSession({task:task.value,agentId:asAgentId('test'),model:'m',now:1,createdBy:owner.user.id,groupId}); assert.ok(made.ok); await world.deps.sessions.save(made.value);
  let release!:()=>void; const slow=new Promise<void>(resolve=>{release=resolve});
  let entered!:()=>void; const started=new Promise<void>(resolve=>{entered=resolve});
  const calls:string[]=[];
  const files={context:async()=>{calls.push('context'); return ok({sessionId:made.value.id,root:'/fixture',workerId:null,sessionBase:null,otherProjectSessions:0,group:{root:'/fixture',members},member:null});},changes:async(_a:unknown,_s:unknown,_b:unknown,_t:unknown,id:string)=>{calls.push(`changes:${id}`);return ok({files:[]});},compareBranch:async()=>{throw new Error('unexpected compare');}};
  let failFast=false;
  const git={state:async(_a:unknown,_s:unknown,id:string)=>{calls.push(`git:${id}`);if(id===spaces[0]!.id){entered();await slow;}if(id===spaces[1]!.id && failFast) throw new Error('git failed');return ok({isGit:true,branch:'main',repo:null,pullRequests:[]});}};
  const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  const workspaces={...world.deps.workspaces,byId:async(id:typeof spaces[number]['id'])=>{calls.push(`workspace:${id}`);return world.deps.workspaces.byId(id);},linksOf:async(id:typeof spaces[number]['id'])=>{calls.push(`links:${id}`);return world.deps.workspaces.linksOf(id);}};
  const service=createThreadDetailsService({...world.deps,access,workspaces},store,{current:()=>undefined,canonical:()=>false,shared:()=>false,grant:()=>null,files:files as never,git:git as never});
  const app=new Hono(); installThreadDetailsRoutes(app,service,()=>owner);
  let token='';
  const get=(query='')=>app.request(`/api/sessions/${made.value.id}/details${query}`,{headers:{'x-hub-expected-account':'owner',...(token?{'x-hub-details-scope':token}:{})}});
  const summary=await get('?section=summary'); assert.equal(summary.status,200); assert.ok(!calls.some(c=>c==='context' || c.startsWith('git:')));
  token=(await summary.json() as any).detailsScope;
  const environment=await get('?section=environment'); assert.equal(environment.status,200);
  const env=await environment.json() as any; assert.deepEqual(env.repoTargets,members.map(({workspaceId,name})=>({workspaceId,name}))); assert.equal(env.repositories,undefined);
  calls.length=0;
  assert.equal((await get('?section=services')).status,200);
  assert.equal((await get('?section=optional&include=tasks,context,load')).status,200);
  assert.ok(!calls.some(c=>c.startsWith('git:')));
  calls.length=0;
  const blocked=get(`?section=repo&workspaceId=${spaces[0]!.id}`); await started;
  calls.length=0;
  const fast=await get(`?section=repo&workspaceId=${spaces[1]!.id}`); assert.equal(fast.status,200);
  assert.deepEqual((await fast.json() as any).repositories.map((r:any)=>r.workspaceId),[spaces[1]!.id]);
  assert.equal(calls.filter(c=>c==='context').length,0);
  assert.ok(!calls.includes(`workspace:${spaces[0]!.id}`)); assert.ok(!calls.includes(`links:${spaces[0]!.id}`));
  calls.length=0;
  const unknown=await get('?section=repo&workspaceId=unknown'); assert.equal(unknown.status,200);
  assert.deepEqual(await unknown.json(),{subject:{kind:'session',id:made.value.id},detailsScope:token,repositories:[]});
  assert.ok(!calls.some(c=>c==='context' || c.startsWith('git:') || c.startsWith('changes:')));
  await store.users.save({...owner.user,disabledAt:2}); release(); assert.equal((await blocked).status,404);
  await store.users.save(owner.user);
  const legacy=await get(); assert.equal(legacy.status,200); assert.equal((await legacy.json() as any).repositories.length,2);
  // A workspace disappearing while its Worker is in flight must discard the
  // stale projection without turning a still-authorized subject into a 404.
  let releaseAgain!:()=>void; const slowAgain=new Promise<void>(resolve=>{releaseAgain=resolve});
  let enteredAgain!:()=>void; const startedAgain=new Promise<void>(resolve=>{enteredAgain=resolve});
  const oldState=git.state;
  git.state=async(a,s,id)=>{ if(id===spaces[0]!.id) { calls.push(`git:${id}`); enteredAgain(); await slowAgain; return ok({isGit:true,branch:'main',repo:null,pullRequests:[]}); } return oldState(a,s,id); };
  const disappearing=get(`?section=repo&workspaceId=${spaces[0]!.id}`); await startedAgain;
  await world.deps.workspaces.save({...spaces[0]!,state:'removed',updatedAt:2});
  releaseAgain(); const emptied=await disappearing; assert.equal(emptied.status,200);
  assert.deepEqual(await emptied.json(),{subject:{kind:'session',id:made.value.id},detailsScope:token,repositories:[]});
  await world.deps.workspaces.save({...spaces[0]!,updatedAt:3}); git.state=oldState;
  await world.deps.workspaces.save({...spaces[1]!,state:'removed',updatedAt:2});
  calls.length=0;
  const missing=await get(`?section=repo&workspaceId=${spaces[1]!.id}`);
  assert.equal(missing.status,200); assert.deepEqual(await missing.json(),{subject:{kind:'session',id:made.value.id},detailsScope:token,repositories:[]});
  assert.ok(!calls.some(c=>c==='context' || c.startsWith('git:') || c.startsWith('changes:')));
  await world.deps.workspaces.save({...spaces[1]!,updatedAt:3});
  failFast=true;
  assert.equal((await get(`?section=repo&workspaceId=${spaces[1]!.id}`)).status,500);
  assert.equal((await get(`?section=repo&workspaceId=${spaces[0]!.id}`)).status,200);
  assert.equal((await get('?section=bad')).status,400);
  assert.equal((await get('?section=repo')).status,400);
});
