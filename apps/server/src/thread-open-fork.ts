import { asSessionId, conflict, err, forbidden, ok, type Deps, type DomainError, type Result } from '@agent-hub/domain';
import { createSqliteThreadForkRecords, createThreadForkSource, type SqliteStore } from '@agent-hub/storage-sqlite';
import { createThreadForkService, type ForkSource, type ForkTarget, type FrozenFork } from './thread-fork-context.ts';
import { createDurableThreadForkService } from './thread-fork-durable.ts';
import type { ThreadHistoryRecipient } from './thread-history-policy.ts';
import type { ThreadOpenActor, ThreadOpenPolicies, ThreadOpenSourceRef } from './thread-open.ts';

type OpenRecords=SqliteStore['threadLaunch']['open'];
export type ForkCreation=Parameters<OpenRecords['createEmpty']>[0];
export type ForkPersisted=NonNullable<ReturnType<OpenRecords['byThread']>>;
export type ForkFirst=NonNullable<ReturnType<OpenRecords['first']>>;
export type ForkPlan={deliveryText?:string;contextState:'pending'|'portable';fence:()=>boolean;commit:()=>boolean};
type Inputs=Pick<ThreadOpenPolicies,'resolveSource'|'authorizeFirstTurn'|'authorizeTargetRead'|'attestAgent'> & {
  targetWindow(workerId:string,agentId:string,model:string,source?:ForkSource):Promise<number|null>;
  historyPolicy(recipient:ThreadHistoryRecipient):string|null;
};
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const sameRecipient=(f:FrozenFork,t:ForkTarget)=>f.source.agentId===t.agentId&&f.source.model===t.model;
const recipient=(f:FrozenFork,t:ForkTarget):ThreadHistoryRecipient=>({projectId:f.source.projectId,workerId:f.source.workerId,sourceAgentId:f.source.agentId,sourceModel:f.source.model,targetAgentId:t.agentId,targetModel:t.model});
const failure=()=>err(conflict('分叉上下文不可用或授权已变化'));
const consentRequired=()=>err(conflict('历史尚未获本人明确授权：请先创建空线程，再由本人确认来源、边界和接收者'));
const GRANT_MS=15*60*1000;
const target=(c:Pick<ForkCreation,'threadId'|'accountId'|'projectId'|'workerId'|'workspaceId'|'agentId'|'model'>):ForkTarget=>({threadId:c.threadId,ownerId:c.accountId,projectId:c.projectId,workerId:c.workerId,workspaceId:c.workspaceId,agentId:c.agentId,model:c.model});

/** commit runs inside B's admission transaction; false MUST roll back all writes.
 * fence must be checked at transaction entry before any SQL writes, since source
 * authorization fences can depend on SQLite total_changes(). commit thereafter
 * rechecks the evidence and consent itself, without replaying those stale fences. */
export function createThreadOpenForkBridge(store:Pick<SqliteStore,'db'|'sessions'|'threadLaunch'|'agentHandoffs'>,deps:Pick<Deps,'now'>,policies:Inputs) {
  const records=createSqliteThreadForkRecords(store.db), evidence=createThreadForkSource(store.db);
  const policy=(f:FrozenFork,t:ForkTarget)=>sameRecipient(f,t)?'same-recipient':policies.historyPolicy(recipient(f,t));
  async function resolve(actor:ThreadOpenActor,ref:ThreadOpenSourceRef):Promise<{source:ForkSource;fence:()=>boolean}|null> {
    if(actor.principal.via)return null;
    if(actor.kind==='agent'&&(ref.kind!=='session'||ref.id!==actor.sourceSessionId))return null;
    const r=await policies.resolveSource(actor,ref);
    if(!r||!r.fence()||(ref.kind==='thread'?r.threadId!==ref.id:r.sessionId!==ref.id))return null;
    const session=await store.sessions.byId(asSessionId(r.sessionId));
    if(!session||session.createdBy!==actor.principal.user.id||session.workerId!==r.workerId||session.workspaceId!==r.workspaceId||session.agentId!==r.agentId||session.model!==r.model)return null;
    const b=store.threadLaunch.bySession(r.sessionId);
    if(ref.kind==='thread'&&(!b||b.threadId!==r.threadId||b.accountId!==actor.principal.user.id))return null;
    if(b&&(b.threadId!==r.threadId||b.accountId!==actor.principal.user.id))return null;
    if(b&&(b.projectId!==r.projectId||b.workerId!==r.workerId||b.workspaceId!==r.workspaceId||b.root!==r.root||b.agentId!==r.agentId||b.model!==r.model))return null;
    const source:ForkSource={projectId:r.projectId,...(r.threadId?{threadId:r.threadId}:{}),...(b?{bindingId:b.bindingId}:{}),sessionId:r.sessionId,ownerId:actor.principal.user.id,workerId:r.workerId,workspaceId:r.workspaceId,root:r.root,agentId:r.agentId,model:r.model};
    if(actor.kind==='agent') {
      const attested=await policies.attestAgent(actor,r,'open');
      if(!attested.ok||!attested.value()||!r.fence())return null;
      return {source,fence:()=>r.fence()&&attested.value()};
    }
    return r.fence()?{source,fence:r.fence}:null;
  }
  const refOf=(actor:ThreadOpenActor,s:ForkSource):ThreadOpenSourceRef=>actor.kind==='agent'||!s.threadId?{kind:'session',id:s.sessionId}:{kind:'thread',id:s.threadId};
  async function authority(actor:ThreadOpenActor,f:FrozenFork,t:ForkTarget,existing:boolean,operation:'open'|'first-turn'|'dispatch'='first-turn') {
    if(actor.principal.via||actor.principal.user.id!==f.source.ownerId||t.ownerId!==f.source.ownerId)return null;
    const r=await resolve(actor,refOf(actor,f.source)); if(!r||!same(r.source,f.source))return null;
    let attested=()=>true;
    if(actor.kind==='agent') {
      const source=await policies.resolveSource(actor,refOf(actor,f.source));
      if(!source)return null;
      const a=await policies.attestAgent(actor,source,operation);if(!a.ok||!a.value())return null;attested=a.value;
    }
    const write=await policies.authorizeFirstTurn(actor,t),read=existing?await policies.authorizeTargetRead(actor,t):()=>true;
    if(!write||!read||!r.fence()||!write()||!read())return null;
    return ()=>r.fence()&&write()&&read()&&attested();
  }
  const common={...evidence,history:(s:string,c:number)=>store.agentHandoffs.historyFor(s,c),window:(t:ForkTarget,s:ForkSource)=>policies.targetWindow(t.workerId,t.agentId,t.model,s)};
  function durable(fence:()=>boolean) {
    return createDurableThreadForkService<ThreadOpenActor,ThreadOpenSourceRef>(records,{...common,
      resolve:async(a,r)=>(await resolve(a,r))?.source??null,
      resolveFrozen:async(a,s)=>(await resolve(a,refOf(a,s)))?.source??null,
      access:async()=>fence(),fence:()=>fence(),policy:(f,t)=>policies.historyPolicy(recipient(f,t)),
    },deps.now);
  }
  const validStored=(c:ForkPersisted,f:FrozenFork,t:ForkTarget)=>same(target(c),t)&&c.sourceSessionId===f.source.sessionId&&c.sourceThreadId===(f.source.threadId??null)&&c.root===f.source.root;
  return {
    async plan(actor:ThreadOpenActor,sourceRef:ThreadOpenSourceRef,creation:ForkCreation,options:{turnId?:string;text?:string}):Promise<Result<ForkPlan,DomainError>> {
      const base=durable(()=>true),f=await base.freeze(actor,sourceRef,options.turnId),t=target(creation);
      if(!f||creation.sourceSessionId!==f.source.sessionId||creation.sourceThreadId!==(f.source.threadId??null)||creation.root!==f.source.root||!same(creation.source,sourceRef))return failure();
      const fence=await authority(actor,f,t,false,'open'),p=policy(f,t);
      if(!fence||!creation.fence()||t.projectId!==f.source.projectId||t.workerId!==f.source.workerId||t.workspaceId!==f.source.workspaceId)return failure();
      const explicit=actor.kind==='human'&&sameRecipient(f,t);
      if(!p)return failure();
      if(!explicit&&actor.kind==='human'&&options.text!==undefined)return consentRequired();
      const preview=createThreadForkService<ThreadOpenActor,ThreadOpenSourceRef>({...common,
        resolve:async(a,r)=>(await resolve(a,r))?.source??null,resolveFrozen:async(a,s)=>(await resolve(a,refOf(a,s)))?.source??null,
        authorize:async()=>fence()&&creation.fence()&&policy(f,t)===p,attempt:async()=> 'none',
      });
      // Agent requests await separate human consent. Do not read or compose
      // history until the persisted target is explicitly authorized.
      const projection=options.text===undefined||!explicit?null:await preview.prepare(actor,f,t,options.text);
      if(explicit&&options.text!==undefined&&projection?.kind!=='portable')return failure();
      const live=()=>fence()&&creation.fence()&&policy(f,t)===p&&base.revalidate(f);
      if(!live())return failure();
      let used=false;
      return ok({...(projection?.kind==='portable'?{deliveryText:projection.deliveryText}:{}),contextState:projection?.kind==='portable'?'portable':'pending',fence:live,commit:()=>{
        if(used||!store.db.isTransaction||policy(f,t)!==p||!base.revalidate(f))return false;
        used=true;
        if(!records.create(f,t,()=>true))return false;
        if(explicit) { const now=deps.now(); if(!records.consent(f,t,f.source.ownerId,p!,now,now+GRANT_MS,()=>true))return false; }
        return projection?.kind!=='portable'||records.claimPortable(f,t,projection.historyHash,()=>true);
      }});
    },
    async planFirst(actor:ThreadOpenActor,c:ForkPersisted,text:string):Promise<Result<ForkPlan,DomainError>> {
      const r=records.read(c.threadId); if(!r||!validStored(c,r.frozen,r.target))return failure();
      const fence=await authority(actor,r.frozen,r.target,true,'first-turn'); if(!fence)return failure();
      const svc=durable(fence),p=await svc.prepare(actor,r.frozen,r.target,text);
      if(p.kind!=='portable')return consentRequired();
      const live=()=>svc.commitFence(actor,r.frozen,r.target);
      if(!live())return failure();
      let used=false;
      return ok({deliveryText:p.deliveryText,contextState:'portable',fence:live,commit:()=>{
        if(used||!store.db.isTransaction||!svc.revalidate(r.frozen))return false;
        const current=policy(r.frozen,r.target);
        if(!current||!records.allows(r.frozen,r.target,r.frozen.source.ownerId,current,deps.now()))return false;
        used=true;return records.claimPortable(r.frozen,r.target,p.historyHash,()=>true);
      }});
    },
    async guardFirst(actor:ThreadOpenActor,c:ForkPersisted,first:ForkFirst,actualPayloadText:string):Promise<Result<()=>boolean,DomainError>> {
      const r=records.read(c.threadId); if(!r||!r.payloadHash||!validStored(c,r.frozen,r.target)||first.threadId!==c.threadId||first.accountId!==c.accountId)return failure();
      const fence=await authority(actor,r.frozen,r.target,true,'dispatch'); if(!fence)return failure();
      const row=store.db.prepare("SELECT payload FROM journal WHERE session_id=? AND seq=? AND type='prompt'").get(first.sessionId,first.seq);
      let text:unknown; try {text=JSON.parse(String(row?.payload)).text;}catch{return failure();} if(typeof text!=='string')return failure();
      const svc=durable(fence); if(!await svc.guard(actor,r.frozen,r.target,text,r.payloadHash,actualPayloadText))return failure();
      return ok(()=>svc.dispatchFence(actor,r.frozen,r.target,r.payloadHash!));
    },
    contextState(threadId:string) {const r=records.read(threadId);return !r?null:r.state==='native-unknown'||r.state==='native'?'unknown' as const:r.state==='portable'?'portable' as const:'pending' as const;},
    async consentInfo(actor:ThreadOpenActor,threadId:string) {
      const c=store.threadLaunch.open.byThread(threadId),r=records.read(threadId);
      if(actor.kind!=='human'||!c||!r||!validStored(c,r.frozen,r.target))return failure();
      const fence=await authority(actor,r.frozen,r.target,true);if(!fence||!durable(fence).revalidate(r.frozen))return failure();
      const p=policy(r.frozen,r.target);
      return ok({threadId,source:{threadId:r.frozen.source.threadId??null,sessionId:r.frozen.source.sessionId,turn:r.frozen.boundary.turn,endedSeq:r.frozen.boundary.endedSeq,agentId:r.frozen.source.agentId,model:r.frozen.source.model},target:{agentId:r.target.agentId,model:r.target.model},allowedByPolicy:!!p,consent:p&&records.allows(r.frozen,r.target,r.frozen.source.ownerId,p,deps.now())?'granted' as const:'required' as const,contextState:r.state});
    },
    /** Explicit separate human action on an already persisted exact target. */
    async consent(actor:ThreadOpenActor,threadId:string):Promise<Result<{approved:true},DomainError>> {
      const c=store.threadLaunch.open.byThread(threadId),r=records.read(threadId); if(actor.kind!=='human'||!c||!r||!validStored(c,r.frozen,r.target))return failure();
      const fence=await authority(actor,r.frozen,r.target,true); if(!fence)return err(forbidden('无权授权此分叉'));
      const now=deps.now();return await durable(fence).consent(actor,r.frozen,r.target,now+GRANT_MS)?ok({approved:true}):failure();
    },
    native(threadId:string) {const state=records.read(threadId)?.state;return state==='native-unknown'||state==='native'?'unknown' as const:'unsupported' as const;},
  };
}
export type ThreadOpenForkBridge=ReturnType<typeof createThreadOpenForkBridge>;
