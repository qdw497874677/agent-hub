import { asProjectId, asSessionId, authorizeProject, authorizeSession, conflict, err, forbidden, invalid, ok, type Deps, type Principal, type SessionId, type ThreadSteerTarget } from '@agent-hub/domain';
import type { SqliteStore, ThreadSteerStore } from '@agent-hub/storage-sqlite';
import type { ThreadLaunchService } from './thread-launch.ts';
import { loadActor } from './role-session.ts';
import type { ThreadCollaboration } from './thread-events.ts';

export type ThreadSteerPort={inspectThreadSteer?(input:ThreadSteerTarget):Promise<boolean>;steerThreadTurn?(input:ThreadSteerTarget & {messageId:string;text:string}):Promise<'accepted'|'not_sent'|'unknown'>};
export type ThreadSteerInput={messageId:string;text:string;selection:{agentId:string;model:string};expectedTurnId:string};
const id=(s:string)=>typeof s==='string'&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(s);
const denied=()=>forbidden('无权访问此线程');
const changed=()=>conflict('线程或授权已变化，请重试');
const nativeTarget=(t:ThreadSteerTarget & {turnId:string}):ThreadSteerTarget=>({sessionId:t.sessionId as SessionId,workerId:t.workerId,startAttemptId:t.startAttemptId,dispatchAttemptId:t.dispatchAttemptId,deliveryId:t.deliveryId,agentId:t.agentId,model:t.model});

export function createThreadSteerService(deps:Pick<Deps,'access'|'projects'|'sessions'|'now'>,store:Pick<SqliteStore,'users'|'access'|'threadLaunch'|'threadDispatch'>,launch:ThreadLaunchService,steers:ThreadSteerStore,port:ThreadSteerPort,collaboration?:ThreadCollaboration & {verifyDelivery?:ThreadLaunchService['check']}) {
  async function read(p:Principal|null,threadId:string) {
    if(!p||p.via||!deps.access||!store.threadDispatch.managed(threadId))return err(denied());
    const version=store.threadLaunch.version(),actor=await loadActor(store.users,store.access,p.user.id,'thread-steer'),binding=store.threadDispatch.activeBinding(threadId);
    if(!actor||!binding)return err(denied());
    const enrolled=collaboration?.enrolled(threadId)??false;
    const grant=collaboration?.access(actor.user.id,threadId)??null;
    if(enrolled!==!!grant || (enrolled&&!collaboration?.canonical(threadId)))return err(denied());
    if(grant?!grant.canRead:actor.user.id!==binding.accountId)return err(denied());
    const actualProject=await deps.projects.byId(asProjectId(binding.projectId));
    if(!actualProject||actualProject.id!==binding.projectId||actualProject.deletedAt!=null||(grant&&(grant.projectId!==binding.projectId||grant.teamId!==actualProject.teamId||grant.audience!=='project')))return err(denied());
    const project=grant?ok(actualProject):await authorizeProject(deps.access,actor,actualProject,'session.read');if(!project.ok)return err(denied());
    const session=await deps.sessions.byId(asSessionId(binding.sessionId));
    if(!session||session.originProjectId!==binding.projectId||(!grant&&!(await authorizeSession(deps.access,actor,project.value,session,'session.read')).ok))return err(denied());
    const expires=Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
    const validGrant=(fresh:ReturnType<ThreadCollaboration['access']>)=>!!fresh&&fresh.canRead&&fresh.projectId===binding.projectId&&fresh.teamId===actualProject.teamId&&fresh.audience==='project';
    const fence=()=>{const fresh=collaboration?.access(actor.user.id,threadId)??null;const current=store.threadDispatch.activeBinding(threadId);return !!current&&current.threadId===binding.threadId&&current.bindingId===binding.bindingId&&current.sessionId===binding.sessionId&&current.projectId===binding.projectId&&current.accountId===binding.accountId&&current.workerId===binding.workerId&&current.workspaceId===binding.workspaceId&&current.root===binding.root&&current.agentId===binding.agentId&&current.model===binding.model&&store.threadLaunch.version()===version&&deps.now()<expires&&(collaboration?.enrolled(threadId)??false)===enrolled&&(!enrolled||!!collaboration?.canonical(threadId))&&(grant?validGrant(fresh):!fresh);};
    const canSend=()=>{const fresh=collaboration?.access(actor.user.id,threadId)??null;return (collaboration?.enrolled(threadId)??false)===enrolled&&(!enrolled||!!collaboration?.canonical(threadId))&&(grant?validGrant(fresh)&&!!fresh?.canSend&&!fresh.archived:!fresh&&actor.user.id===binding.accountId);};
    const permitted=async()=>!!grant||(await authorizeSession(deps.access!,actor,project.value,session,'session.prompt')).ok;
    const verify=(deliveryId:string)=>grant?collaboration?.verifyDelivery?.(binding,deliveryId):launch.check(binding,deliveryId);
    if(!fence())return err(changed());
    return ok({actor,binding,project:project.value,session,fence,canSend,verify,permitted});
  }
  async function inspect(target:ThreadSteerTarget) {try{return !!port.inspectThreadSteer&&!!port.steerThreadTurn&&await port.inspectThreadSteer(target);}catch{return false;}}
  return {
    async status(p:Principal|null,threadId:string) {
      if(!id(threadId))return err(invalid('线程 ID 不合法'));
      const r=await read(p,threadId);if(!r.ok)return r;
      if(!r.value.canSend())return ok({available:false as const});
      const t=steers.target(r.value.actor.user.id,threadId);if(!t)return ok({available:false as const});
      const permitted=await r.value.permitted();
      const check=permitted?await r.value.verify(t.deliveryId):null;
      const available=!!check?.ok&&check.value()&&await inspect(nativeTarget(t))&&r.value.canSend()&&JSON.stringify(steers.target(r.value.actor.user.id,threadId))===JSON.stringify(t);
      if(!r.value.fence())return err(changed());
      const current=steers.target(r.value.actor.user.id,threadId);
      return available&&JSON.stringify(current)===JSON.stringify(t)?ok({available:true as const,turnId:t.turnId,agentId:t.agentId,model:t.model}):ok({available:false as const});
    },
    async receipt(p:Principal|null,threadId:string,messageId:string) {
      if(!id(threadId)||!id(messageId))return err(invalid('ID 不合法'));
      const r=await read(p,threadId);if(!r.ok)return r;
      const prior=steers.lookup(r.value.actor.user.id,threadId,messageId);
      return r.value.fence()?ok({receipt:prior?.receipt??null}):err(changed());
    },
    async send(p:Principal|null,threadId:string,input:ThreadSteerInput) {
      if(!id(threadId)||!input||!id(input.messageId)||!id(input.expectedTurnId)||!input.selection||!id(input.selection.agentId)||typeof input.selection.model!=='string'||!input.selection.model.trim()||input.selection.model.length>512||typeof input.text!=='string'||!input.text.trim()||input.text.length>32000||Buffer.byteLength(input.text)>65536)return err(invalid('消息参数不合法'));
      const r=await read(p,threadId);if(!r.ok)return r;
      if(!r.value.canSend())return err(denied());
      const accountId=r.value.actor.user.id,prior=steers.lookup(accountId,threadId,input.messageId);
      if(prior) {
        const t=prior.target;
        if(t.turnId!==input.expectedTurnId||t.agentId!==input.selection.agentId||t.model!==input.selection.model)return err(changed());
        const check=steers.claim({accountId,threadId,messageId:input.messageId,text:input.text,target:t},deps.now(),r.value.fence);
        return check.kind==='replay'?ok({receipt:check.receipt}):err(changed());
      }
      const target=steers.target(accountId,threadId);
      if(!target||target.turnId!==input.expectedTurnId||target.agentId!==input.selection.agentId||target.model!==input.selection.model)return err(changed());
      if(!await r.value.permitted())return err(denied());
      const checked=await r.value.verify(target.deliveryId);
      if(!checked?.ok||!checked.value()||!await inspect(nativeTarget(target))||!r.value.fence()||!r.value.canSend())return err(changed());
      const claim={accountId,threadId,messageId:input.messageId,text:input.text,target};
      const result=steers.claim(claim,deps.now(),()=>r.value.fence()&&r.value.canSend()&&checked.value());
      if(result.kind==='replay')return ok({receipt:result.receipt});
      if(result.kind!=='claimed')return err(changed());
      // Reauthorize after the durable claim, immediately before handing the exact fence to Worker.
      const fresh=await read(p,threadId);
      if(!fresh.ok || !fresh.value.canSend() || !await fresh.value.permitted()) return ok({receipt:steers.finish(claim,'not_sent',deps.now())??result.receipt});
      const freshCheck=await fresh.value.verify(target.deliveryId);
      if(!freshCheck?.ok||!freshCheck.value()||!await inspect(nativeTarget(target))||!fresh.value.fence()||!fresh.value.canSend()||JSON.stringify(steers.target(accountId,threadId))!==JSON.stringify(target))return ok({receipt:steers.finish(claim,'not_sent',deps.now())??result.receipt});
      // No automatic retry: a crash or exception after this durable claim stays unknown.
      let outcome:'accepted'|'not_sent'|'unknown'='unknown';
      try {outcome=await port.steerThreadTurn!({...nativeTarget(target),messageId:input.messageId,text:input.text});}catch{/* unknown */}
      const receipt=outcome==='unknown'?result.receipt:steers.finish(claim,outcome,deps.now())??result.receipt;
      return ok({receipt});
    }
  };
}
export type ThreadSteerService=ReturnType<typeof createThreadSteerService>;
