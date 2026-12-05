import { asProjectId, asSessionId, authorizeProject, authorizeSession, conflict, err, forbidden, invalid, newId, ok, type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore, createSqliteThreadTurns } from '@agent-hub/storage-sqlite';
import type { ThreadLaunchService } from './thread-launch.ts';
import { loadActor } from './role-session.ts';
import type { ThreadCollaboration } from './thread-events.ts';

export type ThreadApprovalInput = { decision:'allow'|'deny'; sourceSeq:number; turnId:string; deliveryId:string };
export type ThreadApprovalSource = (threadId:string, bindingId:string, turnId:string, deliveryId:string) => {sessionId:string; projectId:string; accountId:string; seq:number; originalLaunch?:true} | null;
export type ThreadApprovalActionLookup = {
  turnForDelivery(sessionId:string,deliveryId:string): {threadId:string;bindingId:string;turnId:string} | null;
  /** Must attest this exact journal occurrence against the current Worker and its runtime; never infer from event order. */
  approvalEvidence(input:{sessionId:string;approvalId:string;sourceSeq:number;deliveryId:string;startAttemptId:string;dispatchAttemptId:string;workerId:string}):Promise<boolean>;
};
const validId=(id:string)=>/^[a-zA-Z0-9_.:-]{1,128}$/.test(id);
const denied=()=>forbidden('无权访问此线程');
const changed=()=>conflict('批准请求或回合已变化');

export function createThreadApprovalService(
  deps:Pick<Deps,'access'|'projects'|'sessions'|'deliveries'|'queue'|'gateway'|'now'>,
  store:Pick<SqliteStore,'users'|'access'|'threadLaunch'|'audit'>,
  launch:ThreadLaunchService,
  records:Pick<ReturnType<typeof createSqliteThreadTurns>,'byThread'>,
  source:ThreadApprovalSource,
  actionLookup?:ThreadApprovalActionLookup,
  collaboration?:ThreadCollaboration & {verifyDelivery?:ThreadLaunchService['check']}
) {
  type Query={threadId:string;bindingId:string;sessionId?:string;approvalId:string;sourceSeq:number;turnId:string;deliveryId:string};
  async function resolve(principal:Principal|null,q:Query) {
    const {threadId,bindingId,approvalId,sourceSeq,turnId,deliveryId}=q;
    if (!validId(threadId) || !validId(bindingId) || !validId(turnId) || !validId(deliveryId)
      || !approvalId || approvalId.length>256 || !Number.isSafeInteger(sourceSeq) || sourceSeq<1) return err(invalid('批准参数不合法'));
    if (!principal || principal.via || !deps.access || !deps.deliveries) return err(denied());
    const initial=records.byThread(threadId);
    if (!initial || initial.bindingId!==bindingId || (q.sessionId!==undefined && q.sessionId!==initial.sessionId)) return err(denied());
    const enrolled=collaboration?.enrolled(threadId)??false;
    const grant=collaboration?.access(principal.user.id,threadId)??null;
    if(enrolled!==!!grant || (enrolled&&!collaboration?.canonical(threadId)))return err(denied());
    if (grant ? !grant.canRead||!grant.canSend||grant.archived : initial.accountId!==principal.user.id) return err(denied());
    let proof:ReturnType<ThreadApprovalSource>;
    try { proof=source(threadId,bindingId,turnId,deliveryId); } catch { return err(changed()); }
    if (!proof || proof.sessionId!==initial.sessionId || proof.projectId!==initial.projectId || proof.accountId!==principal.user.id || !Number.isSafeInteger(proof.seq) || proof.seq>=sourceSeq) return err(changed());
    const original=!!grant && proof.originalLaunch===true && principal.user.id===initial.accountId;
    const version=store.threadLaunch.version();
    const actor=await loadActor(store.users,store.access,principal.user.id,'thread-approval');
    if (!actor) return err(denied());
    const actualProject=await deps.projects.byId(asProjectId(initial.projectId));
    if(!actualProject||actualProject.id!==initial.projectId||actualProject.deletedAt!=null||(grant&&(grant.projectId!==initial.projectId||grant.teamId!==actualProject.teamId||grant.audience!=='project')))return err(denied());
    const project=grant&&!original?ok(actualProject):await authorizeProject(deps.access,actor,actualProject,'session.read');
    if (!project.ok) return project;
    const session=await deps.sessions.byId(asSessionId(initial.sessionId));
    if (!session || session.originProjectId!==initial.projectId) return err(denied());
    if(!grant||original){const allowed=await authorizeSession(deps.access,actor,project.value,session,'session.prompt');if(!allowed.ok)return allowed;}
    const check=original?ok(()=>true):await (grant ? collaboration?.verifyDelivery?.(initial,deliveryId) : launch.check(initial,deliveryId)); if (!check) return err(denied()); if (!check.ok) return check;
    const events=await deps.sessions.eventsAfter(session.id,0 as never);
    const matching=events.filter(e=>e.event.kind==='approval' && e.event.id===approvalId);
    if (matching.length!==1 || matching[0]!.seq!==sourceSeq || matching[0]!.event.kind!=='approval'
      || matching[0]!.event.phase!=='request' || typeof matching[0]!.event.expiresAt!=='number' || matching[0]!.event.expiresAt<=deps.now()) return err(changed());
    const delivery=await deps.deliveries.inFlight(initial.sessionId);
    const dispatch=await deps.deliveries.dispatchBinding(deliveryId);
    if (!delivery || delivery.id!==deliveryId || !dispatch || dispatch.workerId!==initial.workerId
      || !dispatch.startAttemptId || !dispatch.dispatchAttemptId || !deps.gateway.supportsTurnApproval?.(session.id,initial.workerId,dispatch.startAttemptId)) return err(changed());
    const expires=Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
    const currentGrant=()=>{const fresh=collaboration?.access(principal.user.id,threadId)??null;return (collaboration?.enrolled(threadId)??false)===enrolled&&(!enrolled||!!collaboration?.canonical(threadId))&&(grant ? !!fresh&&fresh.canRead&&fresh.canSend&&!fresh.archived&&fresh.projectId===initial.projectId&&fresh.teamId===actualProject.teamId&&fresh.audience==='project' : !fresh);};
    const currentProof=()=>{try {const p=source(threadId,bindingId,turnId,deliveryId);return !!p&&p.sessionId===proof!.sessionId&&p.projectId===proof!.projectId&&p.accountId===principal.user.id&&p.seq===proof!.seq&&p.originalLaunch===proof!.originalLaunch;} catch {return false;}};
    const currentOriginalAuthority=async()=>{if(!original)return true;const a=await loadActor(store.users,store.access,principal.user.id,'thread-approval');if(!a||deps.now()>=Math.min(Infinity,...(a.grants??[]).map(g=>g.expiresAt??Infinity)))return false;const p=await authorizeProject(deps.access!,a,await deps.projects.byId(asProjectId(initial.projectId)),'session.read');if(!p.ok||p.value.id!==initial.projectId||p.value.deletedAt!=null||p.value.teamId!==actualProject.teamId)return false;const s=await deps.sessions.byId(asSessionId(initial.sessionId));return !!s&&s.originProjectId===initial.projectId&&(await authorizeSession(deps.access!,a,p.value,s,'session.prompt')).ok;};
    const currentBinding=()=>{const b=records.byThread(threadId);return !!b&&b.threadId===initial.threadId&&b.bindingId===bindingId&&b.sessionId===initial.sessionId&&b.projectId===initial.projectId&&b.accountId===initial.accountId&&b.workerId===initial.workerId&&b.workspaceId===initial.workspaceId&&b.root===initial.root&&b.agentId===initial.agentId&&b.model===initial.model;};
    if (store.threadLaunch.version()!==version || deps.now()>=expires || !check.value() || !currentGrant() || !currentProof() || !currentBinding() || matching[0]!.event.expiresAt<=deps.now()) return err(changed());
    return ok({initial,actor,project:project.value,session,dispatch,version,check:check.value,currentGrant,currentProof,currentBinding,currentOriginalAuthority,expires,requestExpires:matching[0]!.event.expiresAt});
  }
  return {
    async respond(principal:Principal|null,threadId:string,bindingId:string,approvalId:string,input:ThreadApprovalInput) {
      if (!validId(threadId) || !validId(bindingId) || !validId(input.turnId) || !validId(input.deliveryId)
        || !approvalId || approvalId.length>256 || !Number.isSafeInteger(input.sourceSeq) || input.sourceSeq<1
        || (input.decision!=='allow' && input.decision!=='deny')) return err(invalid('批准参数不合法'));
      if (!principal || principal.via || !deps.access || !deps.deliveries) return err(denied());
      const initial=records.byThread(threadId);
      if (!initial || initial.bindingId!==bindingId) return err(denied());
      return deps.queue.run(initial.sessionId,async()=>{
        const authority=await resolve(principal,{threadId,bindingId,sessionId:initial.sessionId,approvalId,...input});
        if (!authority.ok) return authority;
        const {initial:binding,actor,project,session,dispatch,version,check,currentGrant,currentProof,currentBinding,currentOriginalAuthority,expires}=authority.value;
        try { if(!actionLookup || !await actionLookup.approvalEvidence({sessionId:binding.sessionId,approvalId,sourceSeq:input.sourceSeq,deliveryId:input.deliveryId,startAttemptId:dispatch.startAttemptId!,dispatchAttemptId:dispatch.dispatchAttemptId!,workerId:binding.workerId}) || !await currentOriginalAuthority())return err(changed()); } catch {return err(changed());}
        const latest=await deps.sessions.eventsAfter(session.id,0 as never);
        const requests=latest.filter(e=>e.event.kind==='approval' && e.event.id===approvalId);
        const active=await deps.deliveries!.inFlight(binding.sessionId);
        const current=await deps.deliveries!.dispatchBinding(input.deliveryId);
        if (requests.length!==1 || requests[0]!.seq!==input.sourceSeq || requests[0]!.event.kind!=='approval'
          || requests[0]!.event.phase!=='request' || typeof requests[0]!.event.expiresAt!=='number'
          || requests[0]!.event.expiresAt<=deps.now() || active?.id!==input.deliveryId || !current
          || current.workerId!==dispatch.workerId || current.startAttemptId!==dispatch.startAttemptId
          || current.dispatchAttemptId!==dispatch.dispatchAttemptId || !deps.gateway.supportsTurnApproval?.(session.id,binding.workerId,dispatch.startAttemptId)) return err(changed());
        if (store.threadLaunch.version()!==version || deps.now()>=expires || !check() || !currentGrant() || !currentProof() || !currentBinding() || requests[0]!.event.expiresAt<=deps.now()) return err(changed());
        const sent=await deps.gateway.dispatch({kind:'approval',sessionId:session.id,approvalId,decision:input.decision,
          author:{id:actor.user.id,name:actor.user.displayName || actor.user.email},
          expectedTurnApproval:{deliveryId:input.deliveryId,startAttemptId:dispatch.startAttemptId,dispatchAttemptId:dispatch.dispatchAttemptId}});
        if (!sent.ok) return sent;
        await store.audit.append({id:newId(),actorId:actor.user.id,actorEmail:actor.user.email,action:'session.approval.respond',target:session.id,
          detail:`Thread approval forwarded (${input.decision}); runtime outcome unknown`,at:deps.now(),teamId:project.teamId??null});
        return ok({requested:true as const});
      });
    },
    async actionFor(principal:Principal|null,input:{threadId:string;bindingId:string;sessionId:string;sourceSeq:number;approvalId:string}) {
      if (!actionLookup || !principal || principal.via || !validId(input.threadId) || !validId(input.bindingId)
        || !validId(input.sessionId) || !input.approvalId || input.approvalId.length>256 || !Number.isSafeInteger(input.sourceSeq) || input.sourceSeq<1 || !deps.deliveries) return null;
      try {
        const active=await deps.deliveries.inFlight(input.sessionId); if (!active || !validId(active.id)) return null;
        const turn=actionLookup.turnForDelivery(input.sessionId,active.id);
        if (!turn || turn.threadId!==input.threadId || turn.bindingId!==input.bindingId || !validId(turn.turnId)) return null;
        const q={...input,turnId:turn.turnId,deliveryId:active.id};
        const auth=await resolve(principal,q); if (!auth.ok) return null;
        const {initial,dispatch,session,version,check,currentGrant,currentProof,currentBinding,currentOriginalAuthority,expires,requestExpires}=auth.value;
        const evidence=await actionLookup.approvalEvidence({sessionId:input.sessionId,approvalId:input.approvalId,sourceSeq:input.sourceSeq,deliveryId:active.id,startAttemptId:dispatch.startAttemptId!,dispatchAttemptId:dispatch.dispatchAttemptId!,workerId:initial.workerId});
        if (!evidence || !await currentOriginalAuthority()) return null;
        const latest=await deps.sessions.eventsAfter(session.id,input.sourceSeq as never);
        const current=await deps.deliveries.inFlight(input.sessionId), currentDispatch=await deps.deliveries.dispatchBinding(active.id);
        if (latest.some(e=>e.event.kind==='approval' && e.event.id===input.approvalId) || current?.id!==active.id || !currentDispatch
          || currentDispatch.workerId!==dispatch.workerId || currentDispatch.startAttemptId!==dispatch.startAttemptId || currentDispatch.dispatchAttemptId!==dispatch.dispatchAttemptId
          || !deps.gateway.supportsTurnApproval?.(session.id,initial.workerId,dispatch.startAttemptId!) || store.threadLaunch.version()!==version
          || !check() || !currentGrant() || !currentProof() || !currentBinding() || deps.now()>=expires || deps.now()>=requestExpires) return null;
        return {bindingId:input.bindingId,approvalId:input.approvalId,turnId:turn.turnId,deliveryId:active.id,sourceSeq:input.sourceSeq};
      } catch { return null; }
    }
  };
}
export type ThreadApprovalService=ReturnType<typeof createThreadApprovalService>;
