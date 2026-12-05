import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asAgentId, createAccessPolicy, createProject, newWorkspace, ok, seedAccount, type AgentDescriptor, type DomainError, type Result } from '@agent-hub/domain';
import { inMemoryAccounts, inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore, createSqliteThreadDrafts, createSqliteThreadOrganization, createSqliteThreadTurns } from '@agent-hub/storage-sqlite';
import { createSessionQueue } from './session-queue.ts';
import { createThreadLaunchService } from './thread-launch.ts';
import { createThreadProjectScriptsService } from './thread-project-scripts.ts';

function value<T>(r:Result<T,DomainError>):T {assert.ok(r.ok,JSON.stringify(r));return r.value;}

test('fresh proof ignores unrelated writes but revocation and registered path changes block dispatch',async t=>{
  const accounts=inMemoryAccounts(Date.now);
  await seedAccount(accounts,{email:'script@example.test',password:'a password long',role:'owner',displayName:'Script'});
  const user=(await accounts.users.byEmail('script@example.test'))!;
  const dir=mkdtempSync(join(tmpdir(),'scripts-fence-')),store=openSqliteStore(join(dir,'hub.db'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  await store.users.save(user);
  const project=value(createProject({name:'p',now:1,teamId:user.teamId,createdBy:user.id}));await store.projects.save(project);
  const ws=value(newWorkspace({projectId:project.id,workerId:'w1',path:join(dir,'work'),kind:'long_lived',source:'linked',now:1}));await store.workspaces.save(ws);
  const w=inMemoryDeps();w.agents.push({id:asAgentId('fake'),label:'Fake',models:['m1'],defaultModel:'m1',options:[],capabilities:{prompt:{state:'available'}} as AgentDescriptor['capabilities']});
  w.workers.push({workerId:'w1',label:'one',origin:'remote',state:'online',agentIds:['fake'],agentModels:[{agentId:'fake',models:['m1'],defaultModel:'m1',readiness:{state:'ready'}}]});
  const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:w.deps.gateway});
  let mutate=()=>{};let calls=0;
  const gateway={...w.deps.gateway,git:(workerId:string)=>({...w.deps.gateway.git(workerId),
    inspectPlannedWorktree:async()=>{mutate();return ok({topLevel:ws.path,commonDir:ws.path,identity:'proof',oid:'oid',managedRoot:dir});},
    runProjectScript:async()=>{calls++;return ok({exitCode:0,timedOut:false,output:''});}
  })};
  const deps={...w.deps,projects:store.projects,sessions:store.sessions,workspaces:store.workspaces,workspaceGroups:store.workspaceGroups,tasks:store.tasks,access,gateway,queue:createSessionQueue(),now:Date.now};
  const launch=createThreadLaunchService(deps,store,async()=>ok(null)),records=createSqliteThreadTurns(store.db),org=createSqliteThreadOrganization(store.db);
  const body={projectId:project.id,workspaceId:ws.id,workerId:'w1',agentId:'fake',model:'m1',options:{},text:'first',attachmentIds:[]};
  createSqliteThreadDrafts(store.db).put(user.id,'draft',0,body);
  const principal={user,loginId:'login' as never};
  const receipt=value(await launch.launch(principal,{...body,draftId:'draft',commandId:'first',revision:1})).receipt;
  const binding=records.byThread(receipt.threadId)!;
  const service=createThreadProjectScriptsService(deps,store,records,org);
  const before=value(await service.get(principal,'thread',receipt.threadId));
  const saved=value(await service.put(principal,'thread',receipt.threadId,{revision:before.revision,checks:['true']}));
  const target={revision:saved.revision,scriptId:'check-0',workspaceId:ws.id,workerId:'w1',bindingId:binding.bindingId};
  store.db.exec('CREATE TABLE unrelated_test (value TEXT)');
  mutate=()=>{store.db.prepare('INSERT INTO unrelated_test VALUES (?)').run('noise');store.db.prepare('INSERT INTO projects (id,name,root_path,created_at) VALUES (?,?,?,?)').run('unrelated-'+Math.random(),'other','/unrelated',1);};
  assert.equal((await service.run(principal,'thread',receipt.threadId,target)).ok,true);assert.equal(calls,1);
  mutate=()=>{store.db.prepare('UPDATE users SET disabled_at=1 WHERE id=?').run(user.id);};
  assert.equal((await service.run(principal,'thread',receipt.threadId,target)).ok,false);assert.equal(calls,1);
  store.db.prepare('UPDATE users SET disabled_at=NULL WHERE id=?').run(user.id);
  mutate=()=>{store.db.prepare('UPDATE workspaces SET path=? WHERE id=?').run(join(dir,'replacement'),ws.id);};
  assert.equal((await service.run(principal,'thread',receipt.threadId,target)).ok,false);assert.equal(calls,1);
});
