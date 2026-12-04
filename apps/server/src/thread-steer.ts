import { asProjectId, asSessionId, authorizeProject, authorizeSession, conflict, err, forbidden, invalid, ok, type Deps, type Principal, type SessionId, type ThreadSteerTarget } from '@agent-hub/domain';
import type { SqliteStore, ThreadSteerStore } from '@agent-hub/storage-sqlite';
import type { ThreadLaunchService } from './thread-launch.ts';
import { loadActor } from './role-session.ts';

export type ThreadSteerPort={inspectThreadSteer?(input:ThreadSteerTarget):Promise<boolean>;steerThreadTurn?(input:ThreadSteerTarget & {messageId:string;text:string}):Promise<'accepted'|'not_sent'|'unknown'>};
export type ThreadSteerInput={messageId:string;text:string;selection:{agentId:string;model:string};expectedTurnId:string};
const id=(s:string)=>typeof s==='string'&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(s);
const denied=()=>forbidden('无权访问此线程');
const changed=()=>conflict('线程或授权已变化，请重试');
const nativeTarget=(t:ThreadSteerTarget & {turnId:string}):ThreadSteerTarget=>({sessionId:t.sessionId as SessionId,workerId:t.workerId,startAttemptId:t.startAttemptId,dispatchAttemptId:t.dispatchAttemptId,deliveryId:t.deliveryId,agentId:t.agentId,model:t.model});

export function createThreadSteerService(deps:Pick<Deps,'access'|'projects'|'sessions'|'now'>,store:Pick<SqliteStore,'users'|'access'|'threadLaunch'|'threadDispatch'>,launch:ThreadLaunchService,steers:ThreadSteerStore,port:ThreadSteerPort) {
  async function read(p:Principal|null,threadId:string) {
    if(!p||p.via||!deps.access||!store.threadDispatch.managed(threadId))return err(denied());
    const version=store.threadLaunch.version(),actor=await loadActor(store.users,store.access,p.user.id,'thread-steer'),binding=store.threadDispatch.activeBinding(threadId);
    if(!actor||!binding||actor.user.id!==binding.accountId)return err(denied());
    const project=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(binding.projectId)),'session.read');if(!project.ok)return err(denied());
    const session=await deps.sessions.byId(asSessionId(binding.sessionId));
    if(!session||session.originProjectId!==binding.projectId||!(await authorizeSession(deps.access,actor,project.value,session,'session.read')).ok)return err(denied());
    const expires=Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
    const fence=()=>store.threadLaunch.version()===version&&deps.now()<expires;
    if(!fence())return err(changed());
    return ok({actor,binding,project:project.value,session,fence});
  }
  async function inspect(target:ThreadSteerTarget) {try{return !!port.inspectThreadSteer&&!!port.steerThreadTurn&&await port.inspectThreadSteer(target);}catch{return false;}}
  return {
    async status(p:Principal|null,threadId:string) {
      if(!id(threadId))return err(invalid('线程 ID 不合法'));
      const r=await read(p,threadId);if(!r.ok)return r;
      const t=steers.target(r.value.actor.user.id,threadId);if(!t)return ok({available:false as const});
      const permitted=await authorizeSession(deps.access!,r.value.actor,r.value.project,r.value.session,'session.prompt');
      const check=permitted.ok?await launch.check(r.value.binding,t.deliveryId):null;
      const available=!!check?.ok&&check.value()&&await inspect(nativeTarget(t));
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
      const accountId=r.value.actor.user.id,prior=steers.lookup(accountId,threadId,input.messageId);
      if(prior) {
        const t=prior.target;
        if(t.turnId!==input.expectedTurnId||t.agentId!==input.selection.agentId||t.model!==input.selection.model)return err(changed());
        const check=steers.claim({accountId,threadId,messageId:input.messageId,text:input.text,target:t},deps.now(),r.value.fence);
        return check.kind==='replay'?ok({receipt:check.receipt}):err(changed());
      }
      const target=steers.target(accountId,threadId);
      if(!target||target.turnId!==input.expectedTurnId||target.agentId!==input.selection.agentId||target.model!==input.selection.model)return err(changed());
      if(!(await authorizeSession(deps.access!,r.value.actor,r.value.project,r.value.session,'session.prompt')).ok)return err(denied());
      const checked=await launch.check(r.value.binding,target.deliveryId);
      if(!checked.ok||!checked.value()||!await inspect(nativeTarget(target))||!r.value.fence())return err(changed());
      const claim={accountId,threadId,messageId:input.messageId,text:input.text,target};
      const result=steers.claim(claim,deps.now(),()=>r.value.fence()&&checked.value());
      if(result.kind==='replay')return ok({receipt:result.receipt});
      if(result.kind!=='claimed')return err(changed());
      // Reauthorize after the durable claim, immediately before handing the exact fence to Worker.
      const fresh=await read(p,threadId);
      if(!fresh.ok || !(await authorizeSession(deps.access!,fresh.value.actor,fresh.value.project,fresh.value.session,'session.prompt')).ok) return ok({receipt:steers.finish(claim,'not_sent',deps.now())??result.receipt});
      const freshCheck=await launch.check(fresh.value.binding,target.deliveryId);
      if(!freshCheck.ok||!freshCheck.value()||!await inspect(nativeTarget(target))||!fresh.value.fence()||JSON.stringify(steers.target(accountId,threadId))!==JSON.stringify(target))return ok({receipt:steers.finish(claim,'not_sent',deps.now())??result.receipt});
      // No automatic retry: a crash or exception after this durable claim stays unknown.
      let outcome:'accepted'|'not_sent'|'unknown'='unknown';
      try {outcome=await port.steerThreadTurn!({...nativeTarget(target),messageId:input.messageId,text:input.text});}catch{/* unknown */}
      const receipt=outcome==='unknown'?result.receipt:steers.finish(claim,outcome,deps.now())??result.receipt;
      return ok({receipt});
    }
  };
}
export type ThreadSteerService=ReturnType<typeof createThreadSteerService>;
