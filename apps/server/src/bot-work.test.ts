import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { asLoginId, asTeamId, asUserId, createAccessPolicy, createProject, type Bot, type Principal } from '@agent-hub/domain';
import { inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore, createSqliteBotWork, createSqliteAgentObserve } from '@agent-hub/storage-sqlite';
import { createBotWorkService } from './bot-work.ts';
import { installBotWorkRoutes } from './bot-work-routes.ts';

const person = (id:string):Principal => ({user:{id:asUserId(id),displayName:id,email:`${id}@test.local`,role:'owner',passwordHash:null,
  emailVerifiedAt:1,disabledAt:null,deletedAt:null,createdAt:1,teamId:asTeamId('team'),clusterAdmin:true},loginId:asLoginId(id)});
const alice=person('alice'), bob=person('bob');
const bot:Bot={id:'bot',name:'same',teamId:'team',reuse:'sticky',description:'',ref:{runtime:'fake',model:'m',options:{}},createdAt:1,updatedAt:1};

test('GET uses canonical identity, current permission, direct ownership and exact delivery evidence without writes',async t=>{
  const store=openSqliteStore(':memory:'); t.after(()=>store.close());
  await store.users.save(alice.user); await store.users.save(bob.user); await store.bots.save(bot);
  const makeProject=async(name:string)=>{const r=createProject({name,now:1,teamId:bot.teamId,createdBy:alice.user.id}); assert.ok(r.ok); await store.projects.save(r.value); return r.value;};
  const p=await makeProject('p'), other=await makeProject('other');
  await store.bots.grant({botId:bot.id,projectId:p.id,workspaceId:null,createdAt:1,createdBy:alice.user.id});
  const db=store.db;
  const addSession=(id:string,origin:string|null,botId:string|null,task:string|null=null,createdBy='alice')=>db.prepare(`INSERT INTO sessions
    (id,task_id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,origin_project_id,bot_id,created_by)
    VALUES(?,?,'fake','m','root','done',1,1,?,?,?,?)`).run(id,task,100,origin,botId,createdBy);
  addSession('mine',p.id,bot.id); addSession('theirs',p.id,bot.id,null,'bob');
  addSession('wrong-project',other.id,bot.id); addSession('missing-identity',p.id,null); addSession('same-name',p.id,'different-bot');
  db.exec('PRAGMA foreign_keys=OFF'); addSession('missing-task',p.id,bot.id,'absent'); db.exec('PRAGMA foreign_keys=ON');
  for (const [id,owner] of [['mine','alice'],['theirs','bob']]) db.prepare(`INSERT INTO bot_direct_binding(project_id,bot_id,account_id,session_id,workspace_id,worker_id,root) VALUES(?,?,?,?,?,?,?)`).run(p.id,bot.id,owner!,id!,'ws','worker','/secret');
  const delivery=(id:string,sid:string,state:string)=>db.prepare(`INSERT INTO message_delivery(id,session_id,seq,kind,payload,state,created_at,updated_at) VALUES(?,?,1,'prompt','private',?,1,1)`).run(id,sid,state);
  delivery('d-mine','mine','delivered'); delivery('d-theirs','theirs','sending');
  const insertEnd=(seq:number,key:string|undefined,outcome:string,unknown=false)=>db.prepare('INSERT INTO journal(session_id,seq,type,payload,at) VALUES(?,?,?,?,?)').run('mine',seq,'ended',JSON.stringify({kind:'ended',outcome,...(key?{deliveryId:key}:{}),...(unknown?{outcomeUnknown:true}:{})}),seq);
  insertEnd(2,undefined,'done'); insertEnd(3,'wrong','done');
  const observe=createSqliteAgentObserve(db), records=createSqliteBotWork(db);
  const world=inMemoryDeps();
  const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  const service=createBotWorkService({...world.deps,access,projects:store.projects,sessions:store.sessions,tasks:store.tasks,bots:store.bots},store,records,observe);
  let actor:Principal|null=alice;
  const app=new Hono(); installBotWorkRoutes(app,service,()=>actor);
  const get=()=>app.request(`/api/projects/${p.id}/bots/${bot.id}/work`);
  const before=Number(db.prepare('SELECT total_changes() AS n').get()!.n);
  let response=await get(); assert.equal(response.status,200); assert.equal(response.headers.get('cache-control'),'no-store');
  let body=await response.json() as any;
  assert.deepEqual(body.items.map((x:any)=>x.sessionId),['mine']);
  assert.deepEqual(body.items[0].source,{kind:'direct',id:'mine'}); assert.equal(body.items[0].latestDelivery.outcome,null);
  assert.doesNotMatch(JSON.stringify(body),/theirs|private|secret|same-name|wrong-project/);
  assert.equal(Number(db.prepare('SELECT total_changes() AS n').get()!.n),before);
  insertEnd(4,'d-mine','failed'); response=await get(); body=await response.json(); assert.equal(body.items[0].latestDelivery.outcome,'failed');
  actor=bob; response=await get(); body=await response.json(); assert.deepEqual(body.items.map((x:any)=>x.sessionId),['theirs']);
  actor=null; assert.equal((await get()).status,403);
  actor={...alice,via:{kind:'test'} as never}; assert.equal((await get()).status,403);
  actor=alice; assert.equal((await app.request(`/api/projects/${other.id}/bots/${bot.id}/work`)).status,404);
});

test('group provenance is unique and current; task artifacts are exact, short and read-only; delivery states and unknown stay distinct',async t=>{
  const store=openSqliteStore(':memory:'); t.after(()=>store.close()); await store.users.save(alice.user); await store.bots.save(bot);
  const made=createProject({name:'project',now:1,teamId:bot.teamId,createdBy:alice.user.id}); assert.ok(made.ok); const p=made.value;
  await store.projects.save(p); await store.bots.grant({botId:bot.id,projectId:p.id,workspaceId:null,createdAt:1,createdBy:alice.user.id});
  const db=store.db;
  db.prepare("INSERT INTO tasks(id,project_id,title,status,created_at,updated_at) VALUES('task',?,'private title','open',1,1)").run(p.id);
  const session=(id:string,task:string|null=null)=>db.prepare(`INSERT INTO sessions(id,task_id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,origin_project_id,bot_id,created_by)
    VALUES(?,?,'fake','m','root','done',1,1,1,?,?,'alice')`).run(id,task,p.id,bot.id);
  for (const id of ['group','ambiguous','queued','sending','held','unknown','wrong']) session(id);
  session('task-session','task');
  const group=(id:string)=>db.prepare('INSERT INTO agent_groups(id,project_id,doc,created_at) VALUES(?,?,?,1)').run(id,p.id,JSON.stringify({id,projectId:p.id,name:'unrelated same name'}));
  group('g1'); group('g2');
  const link=(g:string,s:string)=>db.prepare('INSERT INTO agent_group_sessions(group_id,role,session_id) VALUES(?,?,?)').run(g,s,s);
  link('g1','group'); link('g1','ambiguous'); link('g2','ambiguous');
  const artifact=(id:string,s:string,task:string,label:string)=>db.prepare('INSERT INTO artifacts(id,session_id,task_id,path,bytes,label,created_at) VALUES(?,?,?,?,0,?,1)').run(id,s,task,'/private/path',label);
  artifact('a','task-session','task','report.txt'); artifact('b','task-session','task','/secret.txt'); artifact('c','task-session','task','long\nname');
  const delivery=(id:string,state:string)=>db.prepare(`INSERT INTO message_delivery(id,session_id,seq,kind,payload,state,created_at,updated_at) VALUES(?,?,1,'prompt','secret',?,1,1)`).run(`d-${id}`,id,state);
  for (const state of ['queued','sending','held']) delivery(state,state);
  delivery('unknown','delivered'); delivery('wrong','delivered');
  const end=(id:string,key:string,extra:object={})=>db.prepare('INSERT INTO journal(session_id,seq,type,payload,at) VALUES(?,2,?,?,2)').run(id,'ended',JSON.stringify({kind:'ended',deliveryId:key,outcome:'done',...extra}));
  end('unknown','d-unknown',{outcomeUnknown:true}); end('wrong','different');
  const observe=createSqliteAgentObserve(db),records=createSqliteBotWork(db),world=inMemoryDeps();
  const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  const service=createBotWorkService({...world.deps,access,projects:store.projects,sessions:store.sessions,tasks:store.tasks,bots:store.bots},store,records,observe);
  const app=new Hono(); installBotWorkRoutes(app,service,()=>alice);
  const before=Number(db.prepare('SELECT total_changes() AS n').get()!.n);
  const response=await app.request(`/api/projects/${p.id}/bots/${bot.id}/work`); assert.equal(response.status,200);
  const body=await response.json() as any; const get=(id:string)=>body.items.find((x:any)=>x.sessionId===id);
  assert.deepEqual(get('group').source,{kind:'group',id:'g1',label:'unrelated same name'}); assert.deepEqual(get('ambiguous').source,{kind:'session',id:'ambiguous'});
  assert.deepEqual(get('task-session').source,{kind:'task',id:'task',label:'private title'}); assert.deepEqual(get('task-session').artifacts,[{id:'a',label:'report.txt'}]);
  for (const state of ['queued','sending','held']) assert.equal(get(state).latestDelivery.state,state);
  assert.equal(get('unknown').latestDelivery.outcome,'unknown'); assert.equal(get('wrong').latestDelivery.outcome,null);
  assert.doesNotMatch(JSON.stringify(body),/secret/);
  assert.equal(Number(db.prepare('SELECT total_changes() AS n').get()!.n),before);
});

test('bounded response never reveals filtered rows or count and applies session.read per session',async t=>{
  const store=openSqliteStore(':memory:'); t.after(()=>store.close());
  const member={...bob,user:{...bob.user,role:'member' as const,clusterAdmin:false}};
  await store.users.save(alice.user); await store.users.save(member.user); await store.bots.save(bot);
  const made=createProject({name:'project',now:1,teamId:bot.teamId,createdBy:alice.user.id}); assert.ok(made.ok);
  const p={...made.value,members:[member.user.id]}; await store.projects.save(p);
  await store.bots.grant({botId:bot.id,projectId:p.id,workspaceId:null,createdAt:1,createdBy:alice.user.id});
  const db=store.db;
  const add=db.prepare(`INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,origin_project_id,bot_id,created_by)
    VALUES(?,'fake','m','root','done',0,1,?,?,? ,?)`);
  for(let i=0;i<45;i++) add.run(`owned-${String(i).padStart(2,'0')}`,i,p.id,bot.id,'bob');
  // Unknown/foreign sessions sort ahead of the permitted ones and cannot appear as labels/counts.
  add.run('secret-other-owner',999,p.id,bot.id,'alice');
  const world=inMemoryDeps();
  const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  const service=createBotWorkService({...world.deps,access,projects:store.projects,sessions:store.sessions,tasks:store.tasks,bots:store.bots},store,createSqliteBotWork(db),createSqliteAgentObserve(db));
  const app=new Hono(); installBotWorkRoutes(app,service,()=>member);
  const response=await app.request(`/api/projects/${p.id}/bots/${bot.id}/work`); const body=await response.json() as any;
  assert.equal(response.status,200); assert.deepEqual(Object.keys(body),['items']); assert.equal(body.items.length,30);
  assert.ok(body.items.every((x:any)=>x.sessionId.startsWith('owned-'))); assert.doesNotMatch(JSON.stringify(body),/secret-other-owner/);
  assert.deepEqual(body.items.map((x:any)=>x.sessionId),Array.from({length:30},(_,i)=>`owned-${String(44-i).padStart(2,'0')}`));
  db.prepare(`INSERT INTO agent_messages(id,trace_id,depth,project_id,kind,from_session_id,on_behalf_of,to_address,body,status,created_at,updated_at,deadline_at) VALUES('ask','trace',0,?,'ask','owned-00','bob','role:x','private','awaiting_approval',1,1,?)`).run(p.id,Date.now()+60_000);
  db.prepare('INSERT INTO journal(session_id,seq,type,payload,at) VALUES(?,1,?,?,1)').run('owned-00','approval',JSON.stringify({kind:'approval',phase:'request',id:'r',expiresAt:Date.now()+60_000}));
  const summary=await (await app.request(`/api/projects/${p.id}/bot-work-summary`)).json() as any;
  assert.equal(summary.items[0].sessionId,'owned-00'); assert.deepEqual(summary.items[0].pending,['runtime']);
  const work=await (await app.request(`/api/projects/${p.id}/bots/${bot.id}/work`)).json() as any;
  assert.equal(work.items.length,30); assert.equal(work.items[0].sessionId,summary.items[0].sessionId);
  assert.deepEqual(work.items[0].pending,['runtime']);
  assert.deepEqual(work.items.slice(1).map((x:any)=>x.sessionId),Array.from({length:29},(_,i)=>`owned-${String(44-i).padStart(2,'0')}`));
});

test('project summary prioritizes actionable persisted approvals, excludes revoked bots and foreign direct sessions without writes',async t=>{
  const store=openSqliteStore(':memory:'); t.after(()=>store.close());
  await store.users.save(alice.user); await store.users.save(bob.user);
  const bot2={...bot,id:'bot2',name:'bot2'}, revoked={...bot,id:'revoked',name:'revoked'};
  for (const b of [bot,bot2,revoked]) await store.bots.save(b);
  const made=createProject({name:'project',now:1,teamId:bot.teamId,createdBy:alice.user.id}); assert.ok(made.ok); const p=made.value;
  const other=createProject({name:'other',now:1,teamId:bot.teamId,createdBy:alice.user.id}); assert.ok(other.ok);
  await store.projects.save(p); await store.projects.save(other.value);
  for (const b of [bot,bot2]) await store.bots.grant({botId:b.id,projectId:p.id,workspaceId:null,createdAt:1,createdBy:alice.user.id});
  const db=store.db;
  const session=(id:string,botId:string,at:number,projectId:string=p.id,owner='alice')=>db.prepare(`INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,origin_project_id,bot_id,created_by)
    VALUES(?,'fake','m','root','done',0,1,?,?,?,?)`).run(id,at,projectId,botId,owner);
  session('recent','bot',90); session('pending','bot',80); session('second','bot2',70);
  session('revoked-session','revoked',200); session('foreign-project','bot',210,other.value.id);
  session('foreign-direct','bot',220,p.id,'bob');
  db.prepare(`INSERT INTO bot_direct_binding(project_id,bot_id,account_id,session_id,workspace_id,worker_id,root) VALUES(?,?,?,?,?,?,?)`).run(p.id,'bot','bob','foreign-direct','ws','worker','/secret');
  const msg=db.prepare(`INSERT INTO agent_messages(id,trace_id,depth,project_id,kind,from_session_id,on_behalf_of,to_address,body,status,created_at,updated_at,deadline_at) VALUES(?,?,0,?,'ask',?,'alice','role:x','private','awaiting_approval',1,1,?)`);
  msg.run('expired','t',p.id,'recent',100); msg.run('active','t',p.id,'pending',200); msg.run('foreign','t',other.value.id,'recent',200);
  const event=(seq:number,phase:string,id:string,expiresAt?:number)=>db.prepare('INSERT INTO journal(session_id,seq,type,payload,at) VALUES(?,?,?,?,?)').run('pending',seq,'approval',JSON.stringify({kind:'approval',phase,id,expiresAt,title:'private'}),seq);
  event(1,'request','a',200); event(2,'resolved','a'); event(3,'request','b',200); event(4,'request','b',200);
  const world=inMemoryDeps({now:()=>100});
  const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  const service=createBotWorkService({...world.deps,access,projects:store.projects,sessions:store.sessions,tasks:store.tasks,bots:store.bots},store,createSqliteBotWork(db),createSqliteAgentObserve(db));
  let actor:Principal|null=alice; const app=new Hono(); installBotWorkRoutes(app,service,()=>actor);
  const before=Number(db.prepare('SELECT total_changes() AS n').get()!.n);
  let response=await app.request(`/api/projects/${p.id}/bot-work-summary`); assert.equal(response.status,200); assert.equal(response.headers.get('cache-control'),'no-store');
  let body=await response.json() as any;
  assert.deepEqual(body.items,[{botId:'bot',sessionId:'pending',sourceKind:'session',state:null,outcome:null,pending:['spawn','runtime']},
    {botId:'bot2',sessionId:'second',sourceKind:'session',state:null,outcome:null,pending:[]}]);
  assert.doesNotMatch(JSON.stringify(body),/private|foreign|revoked/);
  const work=await (await app.request(`/api/projects/${p.id}/bots/bot/work`)).json() as any;
  assert.deepEqual(work.items.find((x:any)=>x.sessionId==='pending').pending,['spawn','runtime']);
  assert.equal(Number(db.prepare('SELECT total_changes() AS n').get()!.n),before);
  db.prepare("DELETE FROM bot_grants WHERE bot_id='bot' AND project_id=?").run(p.id);
  body=await (await app.request(`/api/projects/${p.id}/bot-work-summary`)).json() as any;
  assert.deepEqual(body.items.map((x:any)=>x.botId),['bot2']);
  db.prepare("DELETE FROM bot_grants WHERE bot_id='bot2' AND project_id=?").run(p.id);
  body=await (await app.request(`/api/projects/${p.id}/bot-work-summary`)).json() as any;
  assert.deepEqual(body,{items:[]});
  actor=null; assert.equal((await app.request(`/api/projects/${p.id}/bot-work-summary`)).status,403);
});
