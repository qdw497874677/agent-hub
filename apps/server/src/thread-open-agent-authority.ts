import { err, forbidden, ok, THREAD_OPEN_TOOL_SCOPE, THREAD_OPEN_RECEIPT_TOOL_SCOPE, TOOL_SCOPES, type DomainError, type GrantActor, type Principal, type Result, type Session, type ToolContext, type ToolScope } from '@agent-hub/domain';
import type { createThreadOpenAgentEvidence } from '@agent-hub/storage-sqlite';
import type { ThreadOpenActor, ThreadOpenSource } from './thread-open.ts';

type Evidence=ReturnType<typeof createThreadOpenAgentEvidence>;
type Binding=NonNullable<ReturnType<Evidence['binding']>>;
type Active=NonNullable<ReturnType<Evidence['active']>>;
type Agent=Extract<ThreadOpenActor,{kind:'agent'}>;
type SessionRef=Pick<Session,'id'|'taskId'|'workerId'>;

/** All callbacks are server authority, never derived from an MCP payload. */
export function createThreadOpenAgentAuthority(deps:{
  evidence:Evidence;
  policy:{getGlobal():boolean;getPersonal(accountId:string):'inherit'|'disabled'};
  now:()=>number;
  loadPrincipal:(accountId:string)=>Promise<Principal|null>;
  checkBinding:(binding:Binding,deliveryId?:string)=>Promise<Result<()=>boolean,DomainError>>;
  /** Must synchronously prove the current gateway connection and exact active dispatch. */
  currentDispatch:(active:Active)=>boolean;
  /** Pre-issuance protocol eligibility, not a substitute for currentDispatch. */
  supportsStarted?:(workerId:string)=>boolean;
}) {
  const deny=()=>err(forbidden('无法证明当前执行的授权'));
  const enabled=(id:string)=>deps.policy.getGlobal()&&deps.policy.getPersonal(id)==='inherit';
  const validGrant=(id:string,sessionId:string,accountId:string,workerId:string,scope:ToolScope,ctx?:ToolContext)=>{
    const g=deps.evidence.grant(id);
    return !!g && g.sessionId===sessionId && g.workerId===workerId && g.taskId==='' && g.revokedAt===null && g.expiresAt>deps.now() && Array.isArray(g.scopes) && g.scopes.includes(scope) && g.actor?.via==='web' && g.actor.userId===accountId && (!ctx || (ctx.grant.id===g.id && ctx.grant.sessionId===g.sessionId && ctx.grant.workerId===g.workerId && ctx.grant.taskId===null && ctx.grant.tokenHash===g.tokenHash && ctx.grant.scopes.includes(scope) && ctx.grant.actor?.via==='web' && ctx.grant.actor.userId===accountId));
  };
  async function eligible(session:SessionRef,actor?:GrantActor) {
    if(session.taskId!==null || !actor || actor.via!=='web' || !actor.userId || !enabled(actor.userId))return false;
    const version=deps.evidence.version(), b=deps.evidence.binding(String(session.id));
    if(!b||b.accountId!==actor.userId||b.workerId!==session.workerId||!['codex','pi'].includes(b.agentId)||deps.supportsStarted?.(b.workerId)!==true)return false;
    const p=await deps.loadPrincipal(actor.userId);if(!p||p.via||p.user.id!==actor.userId||p.user.disabledAt!==null||p.user.deletedAt!==null)return false;
    const allowed=await deps.checkBinding(b);
    return allowed.ok && allowed.value() && enabled(actor.userId) && deps.supportsStarted?.(b.workerId)===true && deps.evidence.version()===version;
  }
  async function resolve(ctx:ToolContext,key?:string):Promise<Agent|null> {
    const version=deps.evidence.version(), b=deps.evidence.binding(String(ctx.grant.sessionId));
    const scope=key===undefined?THREAD_OPEN_TOOL_SCOPE:THREAD_OPEN_RECEIPT_TOOL_SCOPE;
    if(!b||(key===undefined&&!enabled(b.accountId))||!validGrant(ctx.grant.id,b.sessionId,b.accountId,b.workerId,scope,ctx))return null;
    const live=key===undefined?deps.evidence.active(b.sessionId):null;
    const prior=key===undefined?null:deps.evidence.receipt(b.accountId,b.sessionId,ctx.grant.id,key);
    if(key===undefined && (!live||!deps.currentDispatch(live)))return null;
    if(key!==undefined && !prior)return null;
    const p=await deps.loadPrincipal(b.accountId);
    if(!p||p.via||p.user.id!==b.accountId||p.user.disabledAt!==null||p.user.deletedAt!==null)return null;
    const allowed=await deps.checkBinding(b,live?.deliveryId);
    if(!allowed.ok||!allowed.value()||deps.evidence.version()!==version||(key===undefined&&!enabled(b.accountId))||!validGrant(ctx.grant.id,b.sessionId,b.accountId,b.workerId,scope,ctx)||(live&&!deps.currentDispatch(live)))return null;
    return {kind:'agent',principal:p,sourceSessionId:b.sessionId,sourceTurnId:(live??prior!).turnId,sourceDeliveryId:(live??prior!).deliveryId,grantId:ctx.grant.id};
  }
  async function attestAgent(actor:Agent,source:ThreadOpenSource,operation:'open'|'receipt'|'first-turn'|'dispatch'):Promise<Result<()=>boolean,DomainError>> {
    const version=deps.evidence.version(), b=deps.evidence.binding(actor.sourceSessionId);
    const scope=operation==='receipt'?THREAD_OPEN_RECEIPT_TOOL_SCOPE:THREAD_OPEN_TOOL_SCOPE;
    if(!b||actor.principal.via||b.accountId!==actor.principal.user.id||(operation!=='receipt'&&!enabled(b.accountId))||!validGrant(actor.grantId,b.sessionId,b.accountId,b.workerId,scope)||source.sessionId!==b.sessionId||source.threadId!==b.threadId||source.projectId!==b.projectId||source.workspaceId!==b.workspaceId||source.workerId!==b.workerId||source.root!==b.root||source.agentId!==b.agentId||source.model!==b.model)return deny();
    const live=operation==='receipt'?null:deps.evidence.active(b.sessionId);
    if(operation==='receipt'?!deps.evidence.hasReceipt(b.accountId,b.sessionId,actor.sourceTurnId,actor.sourceDeliveryId,actor.grantId):(!live||live.turnId!==actor.sourceTurnId||live.deliveryId!==actor.sourceDeliveryId||!deps.currentDispatch(live)))return deny();
    const p=await deps.loadPrincipal(b.accountId);
    if(!p||p.via||p.user.id!==b.accountId||p.user.disabledAt!==null||p.user.deletedAt!==null)return deny();
    const allowed=await deps.checkBinding(b,live?.deliveryId);
    if(!allowed.ok)return deny();
    const fence=()=>deps.evidence.version()===version && (operation==='receipt'||enabled(b.accountId)) && validGrant(actor.grantId,b.sessionId,b.accountId,b.workerId,scope) && allowed.value() && source.fence() && (!live||deps.currentDispatch(live));
    return fence()?ok(fence):deny();
  }
  return {
    actorFor:(ctx:ToolContext)=>resolve(ctx),
    receiptActorFor:(ctx:ToolContext,key:string)=>resolve(ctx,key),
    attestAgent,
    extraScopes:async(session:SessionRef,actor?:GrantActor):Promise<readonly ToolScope[]>=>await eligible(session,actor)?[THREAD_OPEN_TOOL_SCOPE,THREAD_OPEN_RECEIPT_TOOL_SCOPE]:[],
    scopeCap:async(session:SessionRef,actor?:GrantActor):Promise<readonly ToolScope[]|null>=>await eligible(session,actor)?null:TOOL_SCOPES.filter(s=>s!==THREAD_OPEN_TOOL_SCOPE)
  };
}
