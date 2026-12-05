import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { asAgentId, asLoginId, asSessionId, asTeamId, asUserId, createAccessPolicy, createProject, createToolGateway, newWorkspace, ok, withToolAccess, THREAD_OPEN_TOOL_SCOPE, THREAD_OPEN_RECEIPT_TOOL_SCOPE, CAPABILITY_NAMES, capabilityMatrix, available, type Capability, type CapabilityName, type AgentDescriptor, type Principal } from '@agent-hub/domain';
import { inMemoryDeps } from '@agent-hub/domain/testing';
import { WORKER_CAPABILITY_DURABLE_DELIVERY, WORKER_CAPABILITY_SESSION_START_READY } from '@agent-hub/contract';
import { agentToDto } from '@agent-hub/contract/codec';
import { createServerGateway } from '@agent-hub/node-gateway';
import { createSqliteThreadDrafts, createSqliteThreadTurns, createSqliteThreadOrganization, createSqliteThreadCollaboration, createTeamMemberships, createSqliteTurnStarts, openSqliteStore } from '@agent-hub/storage-sqlite';
import { createThreadOpenAgentEvidence, createSqliteThreadToolPolicy } from '@agent-hub/storage-sqlite';
import { createSessionQueue } from './session-queue.ts';
import { createThreadLaunchService } from './thread-launch.ts';
import { createThreadOpenSourcePolicies } from './thread-open-authority.ts';
import { createThreadOpenAgentAuthority } from './thread-open-agent-authority.ts';
import { createThreadOpenRuntimeProof } from './thread-open-runtime-proof.ts';
import { createThreadOpenService } from './thread-open.ts';
import { createThreadOpenForkBridge } from './thread-open-fork.ts';
import { createThreadToolProvider } from './thread-tool-mcp.ts';
import { createMcpServer } from './mcp-server.ts';
import { loadActor } from './role-session.ts';

// Independent source turns keep the full matrix within the production quota.
for (const position of ['topLevel','child'] as const) for (const context of ['fresh','fork'] as const)
test(`real MCP and live worker receipt: ${position} × ${context}, first-turn and revocation`,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-agent-integration-')),store=openSqliteStore(':memory:');
  const starts=createSqliteTurnStarts(store.db);
  const node=createServerGateway({token:null,authenticate:async({workerId})=>({ok:true,via:'credential',enrollment:{workerId,enrolledBy:'test',createdAt:1}}),onHello:()=>{},onEvent:()=>{},onAgentSession:()=>{},onOptions:()=>{},onStatus:()=>{},onWorkerGone:()=>{},onTurnStarted:async(...args)=>starts.record(...args),onTurnReceipt:async()=>true,onTurnReceiptRefused:async()=>true},{echoMs:0});
  const server=createServer();server.on('upgrade',(request,socket,head)=>node.handleUpgrade(request,socket,head));
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const socket=new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);const frames:Array<Record<string,unknown>>=[];
  socket.on('message',raw=>frames.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
  t.after(async()=>{socket.close();node.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();rmSync(dir,{recursive:true,force:true});});
  const wait=async(fn:()=>boolean)=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,5));}assert.fail('timed out waiting for worker event');};
  const workerAgent={id:asAgentId('codex'),label:'Codex',models:['m1'],defaultModel:'m1',options:[],capabilities:capabilityMatrix(Object.fromEntries(CAPABILITY_NAMES.map(name=>[name,available])) as Record<CapabilityName,Capability>)};
  socket.send(JSON.stringify({type:'hello',workerId:'w1',label:'w1',origin:'remote',agents:[agentToDto(workerAgent)],roots:[],sessions:[],turnStartedAgents:['codex'],capabilities:['turn_receipt_v1','turn_started_v1',WORKER_CAPABILITY_DURABLE_DELIVERY,WORKER_CAPABILITY_SESSION_START_READY]}));
  await wait(()=>frames.some(f=>f.kind==='welcome'));
  const alice:Principal={user:{id:asUserId('alice'),displayName:'Alice',email:'alice@example.test',role:'owner',passwordHash:null,emailVerifiedAt:1,disabledAt:null,deletedAt:null,createdAt:1,teamId:asTeamId('team'),clusterAdmin:true},loginId:asLoginId('alice')};await store.users.save(alice.user);
  const project=createProject({name:'p',now:1,teamId:'team',createdBy:alice.user.id});assert.ok(project.ok);await store.projects.save(project.value);
  const ws=newWorkspace({projectId:project.value.id,workerId:'w1',path:join(dir,'work'),kind:'long_lived',source:'linked',now:1});assert.ok(ws.ok);await store.workspaces.save(ws.value);
  const mem=inMemoryDeps();mem.agents.push({id:asAgentId('codex'),label:'Codex',models:['m1'],defaultModel:'m1',options:[],capabilities:{prompt:{state:'available'}} as AgentDescriptor['capabilities']});mem.workers.push({workerId:'w1',label:'w1',origin:'remote',state:'online',agentIds:['codex'],agentModels:[{agentId:'codex',models:['m1'],defaultModel:'m1',readiness:{state:'ready'}}]});
  const access=createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:mem.deps.gateway});
  const deps={...mem.deps,projects:store.projects,sessions:store.sessions,workspaces:store.workspaces,tasks:store.tasks,access,queue:createSessionQueue(),now:Date.now};
  const launch=createThreadLaunchService(deps,store,async()=>ok(null)),turns=createSqliteThreadTurns(store.db),organization=createSqliteThreadOrganization(store.db),collab=createSqliteThreadCollaboration(store.db,createTeamMemberships(store.db));
  const body={projectId:project.value.id,workspaceId:ws.value.id,workerId:'w1',agentId:'codex',model:'m1',options:{},text:'first',attachmentIds:[]};createSqliteThreadDrafts(store.db).put('alice','draft',0,body);
  const launched=await launch.launch(alice,{...body,draftId:'draft',commandId:'first',revision:1});assert.ok(launched.ok);const r=launched.value.receipt,sessionId=asSessionId(r.sessionId),session=await store.sessions.byId(sessionId);assert.ok(session);
  // A completed earlier turn supplies a stable fork boundary; the current human
  // prompt is a distinct live dispatch and never itself masquerades as history.
  store.db.prepare("UPDATE message_delivery SET state='delivered',attempt=1 WHERE id=?").run(r.deliveryId);
  store.db.prepare("INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,2,'ended',?,2,1)").run(sessionId,JSON.stringify({kind:'ended',deliveryId:r.deliveryId,outcome:'done'}));
  store.db.prepare("INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,3,'prompt',?,3,2)").run(sessionId,JSON.stringify({kind:'prompt',text:'current',promptActor:'account',author:{id:'alice',name:'Alice'}}));
  store.db.prepare("INSERT INTO message_delivery(id,session_id,seq,kind,payload,state,attempt,created_at,updated_at) VALUES('current-delivery',?,3,'prompt',?,'queued',0,3,3)").run(sessionId,JSON.stringify({text:'current',parts:[]}));
  store.db.prepare("INSERT INTO human_thread_turns(id,thread_id,binding_id,session_id,delivery_id,seq) VALUES('current-turn',?,?,?,'current-delivery',3)").run(r.threadId,r.bindingId,sessionId);
  store.db.prepare("INSERT INTO human_thread_turn_receipts(account_id,thread_id,message_id,turn_id,semantic_hash) VALUES('alice',?,'current-message','current-turn','fixture')").run(r.threadId);
  const evidence=createThreadOpenAgentEvidence(store.db),policy=createSqliteThreadToolPolicy(store.db);
  const authority=createThreadOpenAgentAuthority({evidence,policy,now:Date.now,loadPrincipal:id=>loadActor(store.users,store.access,id,'thread-tool'),checkBinding:launch.check,currentDispatch:createThreadOpenRuntimeProof(node.gateway),supportsStarted:(worker,agent)=>node.gateway.supportsWorkerTurnStarted?.(worker,agent)===true});
  const sources=createThreadOpenSourcePolicies(deps,store,launch,{turns,organization,shared:collab.enrolled});
  const policies={...sources,attestAgent:authority.attestAgent,targetWindow:async()=>16000,historyPolicy:()=>null};
  const fork=createThreadOpenForkBridge(store,deps,policies);
  const service=createThreadOpenService(store.threadLaunch.open,policies,Date.now,launch,deps.stream,fork);
  const provider=createThreadToolProvider({actorFor:authority.actorFor,receiptActorFor:authority.receiptActorFor,open:service.open,receipt:service.receipt,continueFirst:service.continueFirst});
  let gatewayNow=Date.now();
  let tokenNumber=0;
  const gateway=createToolGateway({now:()=>gatewayNow,toolGrants:store.toolGrants,tokens:{issue:()=>{const token=`token-${++tokenNumber}`;return {token,hash:token};},hashOf:token=>token},providers:[provider],scopeCap:authority.scopeCap});
  const grantActor={userId:'alice',via:'web' as const};assert.deepEqual(await authority.extraScopes(session,grantActor),[THREAD_OPEN_TOOL_SCOPE,THREAD_OPEN_RECEIPT_TOOL_SCOPE]);
  const issued=await gateway.issue(session,await authority.extraScopes(session,grantActor),grantActor);assert.ok(issued.grant.scopes.includes(THREAD_OPEN_TOOL_SCOPE));
  assert.ok((await node.gateway.dispatch({kind:'start_session',sessionId,workerId:'w1',taskId:null,agentId:'codex',workspaceRoot:ws.value.path!,origin:{kind:'derive'},resume:null,options:{},startAttemptId:'start'})).ok);
  socket.send(JSON.stringify({type:'session_start_result',sessionId,startAttemptId:'start',state:'ready'}));await wait(()=>node.gateway.sessionStartReadiness!(sessionId,'w1').state==='ready');
  assert.ok(await store.deliveries.claimSend('current-delivery',Date.now(),{workerId:'w1',startAttemptId:'start',dispatchAttemptId:'dispatch',afterSeq:3}));
  assert.ok((await node.gateway.dispatch({kind:'prompt',sessionId,text:'current',parts:[],deliveryId:'current-delivery',startAttemptId:'start',dispatchAttemptId:'dispatch'})).ok);
  const active=evidence.active(sessionId);assert.ok(active);assert.equal(createThreadOpenRuntimeProof(node.gateway)(active),false);
  socket.send(JSON.stringify({type:'turn_started_v1',sessionId,startAttemptId:'start',dispatchAttemptId:'dispatch',deliveryId:'current-delivery',startedAt:Date.now()}));await wait(()=>createThreadOpenRuntimeProof(node.gateway)(active));
  const mcp=createMcpServer(gateway,issued.grant),[serverTransport,clientTransport]=InMemoryTransport.createLinkedPair();await mcp.connect(serverTransport);const client=new Client({name:'integration',version:'1'});await client.connect(clientTransport);t.after(()=>client.close());
  assert.ok((await client.listTools()).tools.some(tool=>tool.name==='thread_open'));
  const args={requestKey:'child-one',position:'child',context:{kind:'fresh'},firstTurn:{kind:'send',text:'child instruction'}};
  const result=await client.callTool({name:'thread_open',arguments:args});assert.equal(result.isError,undefined,JSON.stringify(result));
  const receipt=(result.structuredContent as {receipt:{threadId:string;firstTurn:{deliveryId:string}}}).receipt;assert.ok(receipt.firstTurn.deliveryId);
  const record=store.threadLaunch.open.byThread(receipt.threadId);assert.equal(record?.parentThreadId,r.threadId);const first=store.threadLaunch.open.first(receipt.threadId);assert.equal(first?.authorKind,'agent');assert.equal(first?.grantId,issued.grant.id);assert.equal(first?.sourceDeliveryId,'current-delivery');
  for(const firstTurn of ['none','send'] as const) {
    gatewayNow+=60_001; // Separate real per-minute windows, no production limit change.
    const key=`matrix-${position}-${context}-${firstTurn}`;
    const opened=await client.callTool({name:'thread_open',arguments:{requestKey:key,position,context:{kind:context},firstTurn:firstTurn==='none'?{kind:'none'}:{kind:'send',text:'matrix instruction'}}});
    assert.equal(opened.isError,undefined,`${key}: ${JSON.stringify(opened)}`);
    const item=(opened.structuredContent as {receipt:{threadId:string;firstTurn?:{deliveryId:string};firstTurnPending?:string}}).receipt;
    const row=store.threadLaunch.open.byThread(item.threadId)!;assert.equal(row.parentThreadId,position==='child'?r.threadId:null);
    if(context==='fork' && firstTurn==='send') {
      assert.equal(item.firstTurnPending,'consent');assert.equal(store.threadLaunch.open.first(item.threadId),null);
      assert.equal((await client.callTool({name:'thread_continue_first',arguments:{requestKey:key}})).isError,true);
      assert.equal((await service.consentFork({kind:'human',principal:alice},item.threadId)).ok,true);
      assert.equal(store.threadLaunch.open.first(item.threadId),null,'approval alone must not dispatch');
      const continued=await client.callTool({name:'thread_continue_first',arguments:{requestKey:key}});assert.equal(continued.isError,undefined,`${key}: ${JSON.stringify(continued)}`);
      const admitted=store.threadLaunch.open.first(item.threadId);assert.equal(admitted?.grantId,issued.grant.id);assert.equal(admitted?.sourceDeliveryId,'current-delivery');
    } else assert.equal(!!store.threadLaunch.open.first(item.threadId),firstTurn==='send');
  }
  for(const disable of [()=>policy.setPersonal('alice','disabled'),()=>policy.setGlobal(false)]) {
    disable();assert.deepEqual(await authority.extraScopes(session,grantActor),[]);
    assert.equal((await client.callTool({name:'thread_open',arguments:{...args,requestKey:'disabled'}})).isError,true);
    assert.equal((await client.callTool({name:'thread_continue_first',arguments:{requestKey:'child-one'}})).isError,true);
    const read=await client.callTool({name:'thread_open_receipt',arguments:{requestKey:'child-one'}});assert.equal(read.isError,undefined,JSON.stringify(read));assert.equal((read.structuredContent as {receipt:{threadId:string}}).receipt.threadId,receipt.threadId);
    assert.equal((await client.callTool({name:'thread_open_receipt',arguments:{requestKey:'unknown'}})).isError,true);
    assert.deepEqual(gateway.list((await gateway.authenticate(issued.token))!).map(tool=>tool.name),['thread.open_receipt']);
    policy.setPersonal('alice','inherit');policy.setGlobal(true);
  }
  await gateway.revoke(session);assert.equal((await client.callTool({name:'thread_open',arguments:{...args,requestKey:'child-two'}})).isError,true);
  assert.equal((await client.callTool({name:'thread_open_receipt',arguments:{requestKey:'child-one'}})).isError,true);
  policy.setGlobal(false);
  await withToolAccess(gateway,{url:'http://fixture',transport:'relay'}, {kind:'start_session',sessionId,workerId:'w1',taskId:null,agentId:'codex',workspaceRoot:ws.value.path!,origin:{kind:'derive'},resume:null,options:{},startAttemptId:'new-start'},grantActor,{extraScopes:({session,actor})=>authority.extraScopes(session,actor)});
  const disabledGrant=await gateway.authenticate('token-2');assert.ok(disabledGrant);assert.ok(!disabledGrant.scopes.includes(THREAD_OPEN_TOOL_SCOPE));assert.ok(!disabledGrant.scopes.includes(THREAD_OPEN_RECEIPT_TOOL_SCOPE));
});
