import { createHash, randomUUID } from 'node:crypto';
import { asSessionId, conflict, err, forbidden, invalid, ok, type Deps, type DomainError, type Principal, type Result } from '@agent-hub/domain';
import type { SqliteStore } from '@agent-hub/storage-sqlite';
import type { ThreadLaunchService } from './thread-launch.ts';
import type { ThreadOpenForkBridge } from './thread-open-fork.ts';

/** The agent variant is supplied only by a trusted server-side tool adapter. */
export type ThreadOpenActor =
  | {kind:'human';principal:Principal}
  | {kind:'agent';principal:Principal;sourceSessionId:string;sourceTurnId:string;sourceDeliveryId:string;grantId:string};

/** A resolved source is an authorization decision, not an ID supplied by a client. */
export type ThreadOpenSource = {
  projectId:string; sessionId:string; threadId?:string; workspaceId:string;
  workerId:string; root:string; agentId:string; model:string; fence:()=>boolean;
};

export type ThreadOpenSourceRef = {kind:'thread'|'session';id:string};
export type ThreadOpenPolicies = {
  resolveSource:(actor:ThreadOpenActor,source:ThreadOpenSourceRef)=>Promise<ThreadOpenSource|null>;
  attestAgent:(actor:Extract<ThreadOpenActor,{kind:'agent'}>,source:ThreadOpenSource,operation:'open'|'receipt'|'first-turn'|'dispatch')=>Promise<Result<()=>boolean,DomainError>>;
  authorizeTargetRead:(actor:ThreadOpenActor,target:{threadId:string;projectId:string})=>Promise<(()=>boolean)|null>;
  authorizeFirstTurn:(actor:ThreadOpenActor,target:{threadId:string;projectId:string})=>Promise<(()=>boolean)|null>;
};

type Records = SqliteStore['threadLaunch']['open'];
type StoredRecord=NonNullable<ReturnType<Records['byThread']>>;
type FirstAuthor=Parameters<Records['firstTurn']>[0]['author'];
type OpenInput = {requestKey:string;source:ThreadOpenSourceRef;position:'topLevel'|'child';context:{kind:'fresh'}|{kind:'fork';turnId?:string};firstTurn:{kind:'none'}|{kind:'send';text:string};target?:{agentId:string;model?:string};title?:string};
const validId=(s:string)=>/^[a-zA-Z0-9_.:-]{1,128}$/.test(s);
const denied=()=>forbidden('无权访问来源或线程');
const scope=(actor:ThreadOpenActor)=>actor.kind==='human'?'human':JSON.stringify(['agent',actor.sourceSessionId,actor.sourceTurnId,actor.sourceDeliveryId,actor.grantId]);
const digest=(input:OpenInput)=>createHash('sha256').update(JSON.stringify([input.source.kind,input.source.id,input.position,input.context.kind,input.context.kind==='fork'?input.context.turnId??null:null,input.firstTurn.kind,input.firstTurn.kind==='send'?input.firstTurn.text:null,input.target?.agentId??null,input.target?.model??null,input.title??null])).digest('hex');

/** Explicit source records are distinct from draft launches. Fork remains unavailable until its policy is installed. */
export function createThreadOpenService(records:Records,policies:ThreadOpenPolicies,now:()=>number,launch:Pick<ThreadLaunchService,'prepareOpen'|'placement'|'resolveOpenModel'>,stream:Pick<Deps,'stream'>['stream'],fork?:ThreadOpenForkBridge) {
  async function sourceFor(actor:ThreadOpenActor,source:ThreadOpenSourceRef,operation:'open'|'receipt'|'first-turn') {
    if (actor.kind==='human' && actor.principal.via) return null;
    if (actor.kind==='agent' && (source.kind!=='session'||source.id!==actor.sourceSessionId)) return null;
    const value=await policies.resolveSource(actor,source);
    if (!value || (source.kind==='thread' && value.threadId!==source.id) || (source.kind==='session' && value.sessionId!==source.id)) return null;
    if (actor.kind==='agent') {
      const attested=await policies.attestAgent(actor,value,operation);
      if (!attested.ok || !attested.value() || !value.fence()) return null;
      return {...value,fence:()=>value.fence()&&attested.value()};
    }
    return value.fence()?value:null;
  }
  function receipt(record:StoredRecord) {
    const first=records.first(record.threadId);
    return {threadId:record.threadId,position:record.position,contextState:record.contextKind==='fork'?(fork?.contextState(record.threadId)??'unavailable' as const):'fresh' as const,...(first?{firstTurn:{turnId:first.turnId,deliveryId:first.deliveryId,state:'accepted' as const}}:{})};
  }
  function author(actor:ThreadOpenActor):FirstAuthor { return actor.kind==='human'?{kind:'human',id:actor.principal.user.id}:{kind:'agent',id:actor.principal.user.id,sourceSessionId:actor.sourceSessionId,sourceTurnId:actor.sourceTurnId,sourceDeliveryId:actor.sourceDeliveryId,grantId:actor.grantId}; }
  function firstHash(messageId:string,text:string,a:FirstAuthor) {return createHash('sha256').update(JSON.stringify([messageId,text,a])).digest('hex');}
  async function prepare(actor:ThreadOpenActor,record:StoredRecord,messageId:string,text:string,fence:()=>boolean) {
    const result=await launch.prepareOpen(actor.principal,{text,projectId:record.projectId,workspaceId:record.workspaceId,workerId:record.workerId,agentId:record.agentId,model:record.model,options:{},attachmentIds:[]});
    if (!result.ok) return result;
    if (result.value.root!==record.root || !fence()) return err(conflict('落点或授权已变化'));
    const event=actor.kind==='human'?{kind:'prompt' as const,text,promptActor:'account' as const,clientMessageId:messageId,author:{id:actor.principal.user.id,name:actor.principal.user.displayName}}:{kind:'prompt' as const,text,promptActor:'system' as const,clientMessageId:messageId};
    return ok({threadId:record.threadId,accountId:record.accountId,bindingId:`binding_${randomUUID()}`,session:result.value.session,turnId:`turn_${randomUUID()}`,deliveryId:`dlv_${randomUUID()}`,messageId,text,author:author(actor),event,now:now(),fence});
  }
  function publish(r:ReturnType<Records['firstTurn']>) { if (r.kind==='accepted') stream.publish({sessionId:asSessionId(r.receipt.sessionId),seq:r.seq,event:r.event,status:r.status}); }
  return {
    async open(actor:ThreadOpenActor,input:OpenInput) {
      if (!validId(input.requestKey)||!validId(input.source.id)||(input.title!==undefined && input.title.length>200)) return err(invalid('创建参数不合法'));
      if (input.context.kind==='fork' && !fork) return err(conflict('该创建模式尚未启用'));
      if (input.firstTurn.kind==='send' && (!input.firstTurn.text.trim()||input.firstTurn.text.length>32000)) return err(invalid('首条消息不合法'));
      const source=await sourceFor(actor,input.source,'open');
      if (!source) return err(denied());
      const hash=digest(input), prior=records.find(actor.principal.user.id,scope(actor),input.source,input.requestKey);
      if (prior) {
        const readable=await policies.authorizeTargetRead(actor,prior);
        if (!readable || !readable() || prior.projectId!==source.projectId || prior.sourceSessionId!==source.sessionId || prior.sourceThreadId!==(source.threadId??null) || !source.fence()) return err(denied());
        return prior.semanticHash===hash?ok({receipt:receipt(prior)}):err(conflict('请求键已用于不同创建意图'));
      }
      if (input.position==='child'&&!source.threadId) return err(conflict('来源没有可验证的父线程'));
      const agentId=input.target?.agentId??source.agentId;
      let model=input.target?.model;
      if (!model && agentId!==source.agentId) {const resolved=await launch.resolveOpenModel(source.workerId,agentId);if(!resolved.ok)return resolved;model=resolved.value;}
      const creation={accountId:actor.principal.user.id,actorScope:scope(actor),requestKey:input.requestKey,source:input.source,sourceSessionId:source.sessionId,sourceThreadId:source.threadId??null,threadId:`thread_${randomUUID()}`,projectId:source.projectId,workspaceId:source.workspaceId,workerId:source.workerId,root:source.root,agentId,model:model??source.model,position:input.position,contextKind:input.context.kind,...(input.title===undefined?{}:{title:input.title}),semanticHash:hash,now:now(),fence:source.fence};
      const placement=await launch.placement(actor.principal,{...creation,text:'',options:{},attachmentIds:[]});
      if (!placement.ok) return placement;
      if (placement.value.root!==creation.root || !source.fence()) return err(conflict('落点或授权已变化'));
      const plan=input.context.kind==='fork'?await fork!.plan(actor,input.source,creation,{...(input.context.turnId?{turnId:input.context.turnId}:{}),...(input.firstTurn.kind==='send'?{text:input.firstTurn.text}:{})}):null;
      if (plan && !plan.ok) return plan;
      const forkPlan=plan?.ok?plan.value:null;
      const fencedCreation={...creation,fence:()=>source.fence() && (!forkPlan || forkPlan.fence()),...(forkPlan?{commit:forkPlan.commit}:{})};
      if (input.firstTurn.kind==='send') {
        const write=await policies.authorizeFirstTurn(actor,creation);
        if (!write) return err(denied());
        const prepared=await prepare(actor,{...creation,createdAt:creation.now,parentThreadId:input.position==='child'?source.threadId??null:null},input.requestKey,input.firstTurn.text,()=>source.fence()&&write()&&(!forkPlan||forkPlan.fence()));
        if (!prepared.ok) return prepared;
        const admitted=records.createWithFirst(fencedCreation,{...prepared.value,...(forkPlan?.deliveryText?{deliveryText:forkPlan.deliveryText}:{})});
        if (admitted.kind==='accepted' && 'event' in admitted) { publish(admitted); return ok({receipt:receipt(records.byThread(creation.threadId)!)}); }
        if (admitted.kind==='replay' && 'record' in admitted) {
          const readable=await policies.authorizeTargetRead(actor,admitted.record);
          if (readable?.() && source.fence() && admitted.record.projectId===source.projectId && admitted.record.sourceSessionId===source.sessionId && admitted.record.sourceThreadId===(source.threadId??null)) return ok({receipt:receipt(admitted.record)});
        }
        return err(conflict('创建意图或授权已变化'));
      }
      const result=records.createEmpty(fencedCreation);
      if (result.kind==='replay') {
        const prior=result.record, readable=await policies.authorizeTargetRead(actor,prior);
        if (!readable || !readable() || !source.fence() || prior.projectId!==source.projectId || prior.sourceSessionId!==source.sessionId || prior.sourceThreadId!==(source.threadId??null)) return err(denied());
      }
      return result.kind==='accepted'||result.kind==='replay'?ok({receipt:receipt(result.record)}):err(conflict('创建意图或授权已变化'));
    },
    async receipt(actor:ThreadOpenActor,requestKey:string,sourceRef:ThreadOpenSourceRef) {
      if (!validId(requestKey)||!validId(sourceRef.id)) return err(invalid('收据参数不合法'));
      const source=await sourceFor(actor,sourceRef,'receipt');
      if (!source) return err(denied());
      const prior=records.find(actor.principal.user.id,scope(actor),sourceRef,requestKey);
      if (prior) {
        const readable=await policies.authorizeTargetRead(actor,prior);
        if (!readable || !readable() || prior.projectId!==source.projectId || prior.sourceSessionId!==source.sessionId || prior.sourceThreadId!==(source.threadId??null)) return err(denied());
      }
      if (!source.fence()) return err(conflict('授权已变化'));
      return ok({receipt:prior?receipt(prior):null});
    },
    async consentFork(actor:ThreadOpenActor,threadId:string) {
      if (!validId(threadId)||!fork) return err(conflict('分叉上下文不可用'));
      const record=records.byThread(threadId);
      if (!record || record.contextKind!=='fork') return err(denied());
      return fork.consent(actor,threadId);
    },
    async firstTurn(actor:ThreadOpenActor,threadId:string,input:{messageId:string;text:string}) {
      if (!validId(threadId)||!validId(input.messageId)||!input.text.trim()||input.text.length>32000) return err(invalid('首条消息不合法'));
      const record=records.byThread(threadId); if (!record || record.accountId!==actor.principal.user.id) return err(denied());
      const source=await sourceFor(actor,record.source,'first-turn');
      const allowed=await policies.authorizeFirstTurn(actor,record);
      if (!source || !allowed || source.projectId!==record.projectId || source.sessionId!==record.sourceSessionId || (source.threadId??null)!==record.sourceThreadId) return err(denied());
      const fence=()=>source.fence()&&allowed();
      const previous=records.first(threadId);
      if (previous) {
        const readable=await policies.authorizeTargetRead(actor,record);
        if (!readable?.() || !fence()) return err(denied());
        return previous.semanticHash===firstHash(input.messageId,input.text,author(actor))?ok({receipt:{threadId,turnId:previous.turnId,deliveryId:previous.deliveryId,state:'accepted' as const}}):err(conflict('首轮已被占用'));
      }
      if (record.contextKind==='fork'&&!fork) return err(conflict('分叉上下文不可用'));
      const plan=record.contextKind==='fork'?await fork!.planFirst(actor,record,input.text):null;
      if (plan&&!plan.ok) return plan;
      const forkPlan=plan?.ok?plan.value:null;
      const prepared=await prepare(actor,record,input.messageId,input.text,()=>fence()&&(!forkPlan||forkPlan.fence())); if (!prepared.ok) return prepared;
      const admitted=records.firstTurn({...prepared.value,...(forkPlan?{deliveryText:forkPlan.deliveryText,commit:forkPlan.commit}:{})});
      if (admitted.kind==='accepted') publish(admitted);
      if (admitted.kind==='accepted'||admitted.kind==='replay') return ok({receipt:{threadId,turnId:admitted.receipt.turnId,deliveryId:admitted.receipt.deliveryId,state:'accepted' as const}});
      return err(conflict('首轮已被占用或授权已变化'));
    },
    async firstTurnReceipt(actor:ThreadOpenActor,threadId:string,messageId:string) {
      if (!validId(threadId)||!validId(messageId)) return err(invalid('收据参数不合法'));
      const record=records.byThread(threadId); if (!record) return err(denied());
      const source=await sourceFor(actor,record.source,'receipt');
      const readable=await policies.authorizeTargetRead(actor,record);
      if (!source || !readable?.() || !source.fence() || source.projectId!==record.projectId || source.sessionId!==record.sourceSessionId || (source.threadId??null)!==record.sourceThreadId) return err(denied());
      const first=records.first(threadId);
      return ok({receipt:first?.messageId===messageId?{threadId,turnId:first.turnId,deliveryId:first.deliveryId,state:'accepted' as const}:null});
    }
  };
}
export type ThreadOpenService=ReturnType<typeof createThreadOpenService>;

/** Explicit-open gate. A corrupt explicit record is denied, never passed to legacy launch. */
export function createThreadOpenDispatchGate(store:Pick<SqliteStore,'threadLaunch'>,policies:ThreadOpenPolicies,loadActivePrincipal:(accountId:string)=>Promise<Principal|null>,launch:Pick<ThreadLaunchService,'check'>,fork?:ThreadOpenForkBridge) {
  const records=store.threadLaunch;
  return async function authorizeDispatch(binding:NonNullable<ReturnType<typeof records.bySession>>,deliveryId:string):Promise<{kind:'not-applicable'}|{kind:'denied'}|{kind:'allowed';fence:()=>boolean}> {
    const record=records.open.byThread(binding.threadId);
    if (!record) return records.open.hasExplicit(binding.threadId)?{kind:'denied'}:{kind:'not-applicable'};
    const first=records.open.first(binding.threadId);
    if (!first || first.bindingId!==binding.bindingId || first.sessionId!==binding.sessionId || first.accountId!==binding.accountId || !records.ownsDelivery(binding.sessionId,deliveryId)) return {kind:'denied'};
    // Later canonical turns have their own admission/author checks and do not
    // inherit the creator's or first author's delegated authority.
    if (first.deliveryId!==deliveryId) {
      const later=await launch.check(binding,deliveryId);
      if (!later.ok) return {kind:'denied'};
      const fence=()=>!!records.open.first(binding.threadId) && records.ownsDelivery(binding.sessionId,deliveryId) && later.value();
      return fence()?{kind:'allowed',fence}:{kind:'denied'};
    }
    const principal=await loadActivePrincipal(record.accountId);
    if (!principal || principal.via || principal.user.id!==record.accountId) return {kind:'denied'};
    let actor:ThreadOpenActor={kind:'human',principal};
    if (first.authorKind==='agent') {
      if (!first.sourceSessionId||!first.sourceTurnId||!first.sourceDeliveryId||!first.grantId) return {kind:'denied'};
      actor={kind:'agent',principal,sourceSessionId:first.sourceSessionId,sourceTurnId:first.sourceTurnId,sourceDeliveryId:first.sourceDeliveryId,grantId:first.grantId};
    } else if (first.authorKind!=='human') return {kind:'denied'};
    const source=await policies.resolveSource(actor,record.source);
    if (!source || source.projectId!==record.projectId || source.sessionId!==record.sourceSessionId || (source.threadId??null)!==record.sourceThreadId || (record.source.kind==='thread' && record.source.id!==source.threadId) || (record.source.kind==='session' && record.source.id!==source.sessionId)) return {kind:'denied'};
    let attest=()=>true;
    if (actor.kind==='agent') {
      if (record.source.kind!=='session' || record.source.id!==actor.sourceSessionId) return {kind:'denied'};
      const a=await policies.attestAgent(actor,source,'dispatch'); if (!a.ok) return {kind:'denied'}; attest=a.value;
    }
    const allowed=await policies.authorizeFirstTurn(actor,record);
    const placement=await launch.check(binding,deliveryId);
    if (!allowed || !placement.ok) return {kind:'denied'};
    if (record.contextKind==='fork'&&!fork) return {kind:'denied'};
    const guarded=record.contextKind==='fork'?await fork!.guardFirst(actor,record,first,first.deliveryText):null;
    if (guarded&&!guarded.ok) return {kind:'denied'};
    const fence=()=>{
      const current=records.open.byThread(binding.threadId), evidence=records.open.first(binding.threadId);
      return !!current && !!evidence && evidence.bindingId===binding.bindingId && evidence.sessionId===binding.sessionId && evidence.semanticHash===first.semanticHash && evidence.deliveryText===first.deliveryText && records.ownsDelivery(binding.sessionId,deliveryId) && source.fence() && attest() && allowed() && placement.value() && (!guarded || (guarded.ok && guarded.value()));
    };
    return fence()?{kind:'allowed',fence}:{kind:'denied'};
  };
}
