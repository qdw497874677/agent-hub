/* In-process integration boundary: genuine auth routes, SQLite collaboration,
 * queue and domain delivery pump; synthetic remote gateway, NOT OCI/Worker
 * isolation, native process, real network, or credential-inheritance proof. */
import { test, expect } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { asAgentId, asTeamId, attemptDelivery, createAccessPolicy, createProject, newWorkspace, ok, seedAccount, type AgentDescriptor, type WorkerCommand } from '@agent-hub/domain';
import { inMemoryAccounts, inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore, createSqliteThreadDrafts, createSqliteThreadTurns, createSqliteThreadCollaboration, createTeamMemberships, createThreadAuthorship, createSqliteThreadSteer, createSqliteThreadApprovalTurnLookup } from '@agent-hub/storage-sqlite';
import { installAuth } from '../apps/server/src/auth.ts';
import { createRequestGuard } from '../apps/server/src/request-guard.ts';
import { createSessionQueue } from '../apps/server/src/session-queue.ts';
import { createThreadLaunchService } from '../apps/server/src/thread-launch.ts';
import { createThreadDispatchService } from '../apps/server/src/thread-dispatch.ts';
import { createThreadCollaborationService } from '../apps/server/src/thread-collaboration.ts';
import { installThreadCollaborationRoutes } from '../apps/server/src/thread-collaboration-routes.ts';
import { installThreadLaunchRoutes } from '../apps/server/src/thread-launch-routes.ts';
import { createThreadTurnsService } from '../apps/server/src/thread-turns.ts';
import { installThreadTurnsRoutes } from '../apps/server/src/thread-turns-routes.ts';
import { createThreadEventsService } from '../apps/server/src/thread-events.ts';
import { installThreadEventsRoutes } from '../apps/server/src/thread-events-routes.ts';
import { createThreadSteerService } from '../apps/server/src/thread-steer.ts';
import { installThreadSteerRoutes } from '../apps/server/src/thread-steer-routes.ts';
import { createThreadApprovalService } from '../apps/server/src/thread-approval.ts';
import { installThreadApprovalRoutes } from '../apps/server/src/thread-approval-routes.ts';
import { findTeamThreadEnvironment, parseTeamThreadEnvironments, teamThreadStart } from '../apps/server/src/team-thread-runtime-policy.ts';

test('shared authors: authenticated SQLite FIFO and exact synthetic gateway commands', async () => {
  const dir=mkdtempSync(join(tmpdir(),'shared-writer-seam-'));
  const store=openSqliteStore(join(dir,'hub.db'));
  try {
    const accounts=inMemoryAccounts(Date.now), password='a password long';
    const aResult=await seedAccount(accounts,{email:'owner@example.test',password,role:'owner',displayName:'Owner'});
    const bResult=await seedAccount(accounts,{email:'writer@example.test',password,role:'member',displayName:'Writer'});
    expect(aResult.ok && bResult.ok).toBe(true);
    if(!aResult.ok||!bResult.ok) throw Error('cannot seed accounts');
    const a=aResult.value, otherTeam=asTeamId('team-other');
    const b={...bResult.value,teamId:otherTeam,clusterAdmin:false};
    await accounts.users.save(b);
    const team=await accounts.teams.byId(a.teamId!); if(!team)throw Error('missing seeded team');
    await store.teams.save(team); await store.teams.save({...team,id:otherTeam,ownerId:b.id});
    await store.users.save(a); await store.users.save(b);
    const projectResult=createProject({name:'shared',now:Date.now(),teamId:a.teamId!,createdBy:a.id});
    if(!projectResult.ok)throw Error('project'); const project=projectResult.value; await store.projects.save(project);
    const workspaceResult=newWorkspace({projectId:project.id,teamId:a.teamId!,workerId:'remote-test',path:join(dir,'volume'),kind:'long_lived',source:'linked',now:Date.now()});
    if(!workspaceResult.ok)throw Error('workspace'); const workspace=workspaceResult.value; await store.workspaces.save(workspace);
    const world=inMemoryDeps(), descriptor={id:asAgentId('fake'),label:'Fake',models:['m1'],defaultModel:'m1',options:[],capabilities:{prompt:{state:'available'}} as AgentDescriptor['capabilities']};
    world.agents.push(descriptor);
    world.workers.push({workerId:'remote-test',label:'synthetic',origin:'remote',state:'online',agentIds:['fake'],agentModels:[{agentId:'fake',models:['m1'],defaultModel:'m1',readiness:{state:'ready'}}]});
    const environment={teamId:a.teamId!,projectId:project.id,workspaceId:workspace.id,workerId:'remote-test',workspaceRoot:workspace.path,agentId:'fake',model:'m1',imageId:'fixture-image',volumeName:'fixture-volume'};
    const allowed=parseTeamThreadEnvironments(JSON.stringify([environment]));
    expect(findTeamThreadEnvironment(allowed,{...environment,model:'wrong'})).toBeNull();
    const commands:WorkerCommand[]=[], started=new Map<string,string>(); let steerCalls=0,approvalCalls=0;
    const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
    const deps={...world.deps,projects:store.projects,sessions:store.sessions,workspaces:store.workspaces,tasks:store.tasks,deliveries:store.deliveries,access,queue:createSessionQueue(),now:Date.now,
      gateway:{...world.deps.gateway,
        sessionStartReadiness:(sid:string)=>started.has(sid)?{state:'ready' as const,startAttemptId:started.get(sid)!}:{state:'untracked' as const},
        supportsTurnReceipt:()=>true,supportsTurnApproval:()=>true,
        dispatch:async(command:WorkerCommand)=>{
          if(command.kind==='start_session') {
            const id=command.threadDeliveryId!;
            const wire=store.threadDispatch.isTeamBinding(command.sessionId)?teamThreadStart(command,environment,id):{...command,startAttemptId:'start-original'};
            if(!wire)throw Error('unsafe team start');
            started.set(command.sessionId,wire.startAttemptId!); commands.push(wire); return ok(undefined);
          }
          if(command.kind==='approval')approvalCalls++;
          commands.push(command); return ok(undefined);
        }} };
    const launch=createThreadLaunchService(deps,store,async()=>ok(null),store.threadDispatch.enroll);
    const rows=createSqliteThreadCollaboration(store.db,createTeamMemberships(store.db));
    const runtime=(binding:{threadId:string;projectId:string;workspaceId:string;workerId:string;root:string},agentId:string,model:string)=>{
      const original=rows.binding(binding.threadId);
      return !!original&&original.projectId===binding.projectId&&original.workspaceId===binding.workspaceId&&original.workerId===binding.workerId&&original.root===binding.root&&!!findTeamThreadEnvironment(allowed,{teamId:original.teamId,projectId:binding.projectId,workspaceId:binding.workspaceId,workerId:binding.workerId,workspaceRoot:binding.root,agentId,model});
    };
    const dispatch=createThreadDispatchService(deps,store,launch,store.threadDispatch,{checkProvider:async()=>ok(null),readyDescriptors:async()=>[descriptor],history:store.agentHandoffs.historyFor,targetWindow:async()=>10000,historyPolicy:()=>null,collaboration:{access:rows.access,enrolled:rows.enrolled,canonical:rows.validEnrollment,hasEnvironment:b=>runtime(b,'fake','m1'),teamEnvironment:runtime}});
    const writer={isBound:(id:string)=>!!store.threadLaunch.bySession(id),ownsProject:(id:string)=>id===project.id,requiresReceipt:()=>true,
      startOptions:(id:string,delivery:string)=>store.threadLaunch.ownsDelivery(id,delivery)?store.threadLaunch.bySession(id)?.options??null:null,
      allowDelivery:async(id:string,delivery:string)=>{const binding=store.threadLaunch.bySession(id);if(!binding)throw Error('missing binding');const checked=await dispatch.check(binding,delivery);return checked.ok&&checked.value()?ok(undefined):checked.ok?{ok:false as const,error:{code:'forbidden' as const,message:'denied'}}:checked;}};
    const records=createSqliteThreadTurns(store.db), authors=createThreadAuthorship(store.db);
    const authority={access:rows.access,enrolled:rows.enrolled,canonical:rows.validEnrollment,verifyDelivery:dispatch.check,promptAuthor:authors.get};
    const collab=createThreadCollaborationService(deps,store,records,rows,binding=>runtime(binding,'fake','m1'));
    const eventService=createThreadEventsService(deps,store,store.threadEvents,undefined,authority);
    const steer=createThreadSteerService(deps,store,launch,createSqliteThreadSteer(store.db),{inspectThreadSteer:async()=>true,steerThreadTurn:async()=>{steerCalls++;return 'accepted';}},authority);
    const approval=createThreadApprovalService(deps,store,launch,records,(thread,binding,turn,delivery)=>{
      const row=store.db.prepare('SELECT session_id AS sessionId,seq FROM human_thread_turns WHERE thread_id=? AND binding_id=? AND id=? AND delivery_id=?').get(thread,binding,turn,delivery);
      if(!row)return null; const author=authors.get(thread,binding,String(row.sessionId),Number(row.seq));
      return author&&author.turnId===turn&&author.deliveryId===delivery?{sessionId:String(row.sessionId),accountId:author.id,projectId:author.projectId,seq:author.seq}:null;
    },{
      turnForDelivery:createSqliteThreadApprovalTurnLookup(store.db),
      approvalEvidence:async x=>{
        const active=await store.deliveries.inFlight(x.sessionId);
        const generation=await store.deliveries.dispatchBinding(x.deliveryId);
        return x.approvalId==='approval' && x.sourceSeq===2 && active?.id===x.deliveryId &&
          generation?.workerId===x.workerId && generation?.startAttemptId===x.startAttemptId && generation?.dispatchAttemptId===x.dispatchAttemptId;
      },
    },authority);
    const app=new Hono(),guard=createRequestGuard(['hub']);
    app.use('/api/*',async(c,next)=>{if(c.req.method!=='GET'&&!guard.originAllowed(c.req.header('origin'),new URL(c.req.url).host))return c.json({error:'origin'},403);await next();});
    const {principalOf}=installAuth(app,{accounts});
    installThreadLaunchRoutes(app,launch,principalOf);
    installThreadCollaborationRoutes(app,collab,principalOf);
    installThreadTurnsRoutes(app,createThreadTurnsService(deps,store,launch,records),principalOf,dispatch);
    installThreadEventsRoutes(app,eventService,principalOf); installThreadSteerRoutes(app,steer,principalOf); installThreadApprovalRoutes(app,approval,principalOf);
    function client(){const jar=new Map<string,string>();return async(path:string,method='GET',body?:unknown,sendCsrf=true,sendLength=true)=>{
      const headers:Record<string,string>={'content-type':'application/json'};
      // Exercise both buffered and lengthless requests through the actual size limit.
      if(body!==undefined&&sendLength)headers['content-length']=String(Buffer.byteLength(JSON.stringify(body)));
      if(jar.size)headers.cookie=[...jar].map(([k,v])=>`${k}=${v}`).join('; ');
      if(sendCsrf&&jar.has('hub_csrf'))headers['x-hub-csrf']=jar.get('hub_csrf')!;
      const r=await app.request(`http://hub${path}`,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
      for(const cookie of r.headers.getSetCookie()){const [key,value]=cookie.split(';')[0]!.split('=');if(value)jar.set(key!,value);else jar.delete(key!);}
      return {status:r.status,body:await r.json() as any};
    };}
    const owner=client(), guest=client(), anonymous=client();
    expect((await owner('/api/auth/login','POST',{email:a.email,password})).status).toBe(200);
    expect((await guest('/api/auth/login','POST',{email:b.email,password})).status).toBe(200);
    const body={projectId:project.id,workspaceId:workspace.id,workerId:'remote-test',agentId:'fake',model:'m1',options:{},text:'owner initial',attachmentIds:[]};
    createSqliteThreadDrafts(store.db).put(a.id,'draft',0,body);
    const first=await owner('/api/threads/launch','POST',{...body,draftId:'draft',commandId:'launch',revision:1});
    expect(first.status,JSON.stringify(first.body)).toBe(202);
    const initial=first.body.receipt, base=`/api/threads/${initial.threadId}`;
    expect((await anonymous(base)).status).not.toBe(200);
    const inviteInput={accountId:b.id,scope:'write',expiresAt:Date.now()+60000,version:null,teamId:a.teamId,projectId:project.id};
    const noCsrf=await owner(`${base}/collaboration/invites`,'POST',inviteInput,false);
    expect(noCsrf.status).toBe(403); expect(noCsrf.body.error.message).toContain('CSRF');
    expect(rows.enrolled(initial.threadId)).toBe(false);
    // A lengthless body makes Hono's bodyLimit replace the raw Request. The
    // authenticated principal must survive that replacement on the real route.
    const invite=await owner(`${base}/collaboration/invites`,'POST',inviteInput,true,false);
    expect(invite.status,JSON.stringify(invite.body)).toBe(200); expect(invite.body.status).toBe('pending');
    expect((await guest(`${base}/events`)).status).not.toBe(200);
    expect((await guest(`/api/me/thread-collaboration/invites/${invite.body.id}/accept`,'POST')).status).toBe(200);
    expect(rows.access(b.id,initial.threadId)?.canSend).toBe(true);
    const input={messageId:'writer-1',text:'writer accepted',selection:{agentId:'fake',model:'m1'},disclosure:'only-this'};
    const queued=await guest(`${base}/turns`,'POST',input); expect(queued.status).toBe(202);expect(queued.body.receipt.state).toBe('queued');
    expect((await owner(`${base}/turns/receipts/writer-1`)).body.receipt).toBeNull();
    await dispatch.reconcile(); expect(store.threadDispatch.lookup(b.id,initial.threadId,'writer-1')?.state).toBe('queued');
    const originalDelivery=await store.deliveries.byId(initial.deliveryId);if(!originalDelivery)throw Error('missing original delivery');
    const firstAttempt=await attemptDelivery({...deps,threadWriter:writer},originalDelivery);expect(firstAttempt.ok).toBe(true);
    expect(commands.map(c=>c.kind)).toEqual(['start_session','prompt']);
    expect(commands[1]).toMatchObject({kind:'prompt',sessionId:initial.sessionId,deliveryId:initial.deliveryId,text:'owner initial'});
    expect((await guest(`${base}/steer`)).body.available).toBe(false);
    expect((await guest(`${base}/steer`,'POST',{messageId:'not-mine',text:'steal',selection:input.selection,expectedTurnId:initial.turnId})).status).not.toBe(202);
    store.db.prepare("INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,2,'approval',?,2,1)").run(initial.sessionId,JSON.stringify({kind:'approval',phase:'request',id:'approval',title:'test',expiresAt:Date.now()+60000}));
    store.db.prepare('UPDATE sessions SET last_seq=2 WHERE id=?').run(initial.sessionId);
    const approvalBody={decision:'allow',sourceSeq:2,turnId:initial.turnId,deliveryId:initial.deliveryId};
    expect((await guest(`${base}/bindings/${initial.bindingId}/approvals/approval`,'POST',approvalBody)).status).not.toBe(202);
    expect((await owner(`${base}/bindings/${initial.bindingId}/approvals/approval`,'POST',approvalBody)).status).toBe(202);
    expect(steerCalls).toBe(0);expect(approvalCalls).toBe(1);
    await dispatch.reconcile();expect(store.threadDispatch.lookup(b.id,initial.threadId,'writer-1')?.state).toBe('queued');
    // The test gateway records dispatch; this directly supplies synthetic completion.
    store.db.prepare("UPDATE message_delivery SET state='delivered' WHERE id=?").run(initial.deliveryId);
    store.db.prepare("INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,3,'approval',?,3,1)").run(initial.sessionId,JSON.stringify({kind:'approval',phase:'resolved',id:'approval',decision:'allow'}));
    store.db.prepare("INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,4,'ended',?,4,1)").run(initial.sessionId,JSON.stringify({kind:'ended',outcome:'done',deliveryId:initial.deliveryId}));
    store.db.prepare('UPDATE sessions SET last_seq=4 WHERE id=?').run(initial.sessionId);
    await dispatch.reconcile();
    const granted=await guest(`${base}/turns/receipts/writer-1`);expect(granted.body.receipt.state).toBe('granted');
    const receipt=granted.body.receipt; expect(receipt.sessionId).not.toBe(initial.sessionId);
    const delivery=await store.deliveries.byId(receipt.deliveryId);if(!delivery)throw Error('missing delivery');
    const attempt=await attemptDelivery({...deps,threadWriter:writer},delivery);expect(attempt.ok).toBe(true);
    expect(commands.map(c=>c.kind)).toEqual(['start_session','prompt','approval','start_session','prompt']);
    const start=commands[3]!, prompt=commands[4]!;
    if(start.kind!=='start_session'||prompt.kind!=='prompt')throw Error('unexpected gateway commands');
    expect(start).toMatchObject({kind:'start_session',sessionId:receipt.sessionId,threadDeliveryId:receipt.deliveryId,resume:null,taskId:null,options:{model:'m1'},teamThreadEnvironment:{teamId:a.teamId,projectId:project.id,workspaceId:workspace.id,workerId:'remote-test',agentId:'fake',model:'m1',imageId:'fixture-image',volumeName:'fixture-volume'}});
    expect(prompt).toMatchObject({kind:'prompt',sessionId:receipt.sessionId,deliveryId:receipt.deliveryId,text:'writer accepted',startAttemptId:start.startAttemptId});
    expect(prompt.dispatchAttemptId).toBeTruthy();
    const events=await guest(`${base}/events`);expect(events.status).toBe(200);
    const prompts=events.body.events.filter((x:any)=>x.event.kind==='prompt').map((x:any)=>({text:x.event.text,author:x.event.author}));
    expect(prompts).toEqual([{text:'owner initial',author:{id:a.id,name:a.displayName}},{text:'writer accepted',author:{id:b.id,name:b.displayName}}]);
    expect((await owner(`${base}/events`)).body.events.filter((x:any)=>x.event.kind==='prompt').map((x:any)=>({text:x.event.text,author:x.event.author}))).toEqual(prompts);
    expect((await guest(`${base}/turns`,'POST',input)).body.receipt).toEqual(receipt);
    await dispatch.reconcile();expect(commands).toHaveLength(5);
    // A second queued contribution is cancelled upon actual revocation while the first is held.
    const next=await guest(`${base}/turns`,'POST',{...input,messageId:'writer-revoked',text:'never sent'});expect(next.status).toBe(202);
    const version=rows.access(a.id,initial.threadId)!.version;
    expect((await owner(`${base}/collaboration/members/${b.id}/revoke`,'POST',{version})).status).toBe(200);
    await dispatch.reconcile();
    expect(store.threadDispatch.lookup(b.id,initial.threadId,'writer-revoked')?.state).toBe('not-sent');
    expect(commands).toHaveLength(5);
    expect(commands.filter(c=>c.kind==='prompt'&&c.text==='never sent')).toHaveLength(0);
    expect((await guest(`${base}/events`)).status).not.toBe(200);
    const remaining=await owner(`${base}/events`);
    expect(remaining.status).toBe(200);
    const cancelled=remaining.body.events.filter((e:any)=>e.event.kind==='turn-not-sent');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].event).toEqual({kind:'turn-not-sent',turnId:next.body.receipt.turnId,messageId:'writer-revoked',author:{id:b.id,name:b.displayName},reason:'author-or-environment-unavailable'});
    expect(JSON.stringify(cancelled)).not.toContain('never sent');
    await dispatch.reconcile();
    expect((await owner(`${base}/events?after=${cancelled[0].cursor}`)).body.events).toEqual([]);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});
