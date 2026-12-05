import { asProjectId, asSessionId, authorizeProject, authorizeSession, err, forbidden, isUsable, ok, projectOfSessionOrigin, usableByProject, type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore, createSqliteThreadOrganization, createSqliteThreadTurns } from '@agent-hub/storage-sqlite';
import type { ThreadLaunchService } from './thread-launch.ts';
import type { ThreadOpenActor, ThreadOpenSourceRef } from './thread-open.ts';
import { loadActor } from './role-session.ts';

type Sources = {
  turns: ReturnType<typeof createSqliteThreadTurns>;
  organization: ReturnType<typeof createSqliteThreadOrganization>;
  /** Collaboration enrollment is not personal session authority. */
  shared: (threadId:string)=>boolean;
};
const denied=()=>forbidden('无权访问来源或线程');
const scope=(actor:ThreadOpenActor)=>actor.kind==='human'?'human':JSON.stringify(['agent',actor.sourceSessionId,actor.sourceTurnId,actor.sourceDeliveryId,actor.grantId]);

/** Local authority decisions are fenced at the transaction boundary. No source grants target access. */
export function createThreadOpenSourcePolicies(deps:Deps,store:SqliteStore,launch:Pick<ThreadLaunchService,'placement'>,sources:Sources) {
  async function actorFor(principal:Principal|null) {
    if(!principal || principal.via || !deps.access)return null;
    return loadActor(store.users,store.access,principal.user.id,'thread-open');
  }
  function fence(version:string,actor:Principal) {
    const expires=Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
    return ()=>store.threadLaunch.version()===version && Date.now()<expires && deps.now()<expires;
  }
  async function resolveSource(subject:ThreadOpenActor,ref:ThreadOpenSourceRef) {
    const version=store.threadLaunch.version(), actor=await actorFor(subject.principal);
    if(!actor || !deps.access)return null;
    const binding=ref.kind==='thread'?sources.turns.byThread(ref.id):store.threadLaunch.bySession(ref.id);
    if(ref.kind==='thread' && (!binding || binding.threadId!==ref.id))return null;
    if(binding && (sources.shared(binding.threadId) || store.threadDispatch.isTeamBinding(binding.sessionId) || !sources.organization.canonical(binding.threadId,binding.sessionId,binding.projectId)))return null;
    const session=await deps.sessions.byId(asSessionId(binding?.sessionId??ref.id));
    if(!session || session.botId || session.groupId || store.threadDispatch.isTeamBinding(session.id) || !session.workspaceId || !session.workerId || !session.agentId || !session.model)return null;
    const project=await projectOfSessionOrigin(deps,session);
    if(!project || project.deletedAt!==null || (binding && binding.projectId!==project.id) || !(await authorizeSession(deps.access,actor,project,session,'session.read')).ok)return null;
    const ws=await deps.workspaces.byId(session.workspaceId);
    if(!ws || ws.kind!=='long_lived' || ws.groupId || !ws.path || !isUsable(ws) || !(await usableByProject(deps,ws,project.id)))return null;
    const workers=await deps.gateway.status();
    if((ws.workerId??workers.find(w=>w.origin==='local')?.workerId)!==session.workerId)return null;
    if(binding && (binding.workspaceId!==session.workspaceId || binding.workerId!==session.workerId || binding.root!==ws.path || binding.agentId!==session.agentId || binding.model!==session.model))return null;
    const valid=fence(version,actor);
    if(!valid())return null;
    return {projectId:project.id,sessionId:session.id,...(binding?{threadId:binding.threadId}:{}),workspaceId:session.workspaceId,workerId:session.workerId,root:ws.path,agentId:session.agentId,model:session.model,fence:valid};
  }
  async function target(subject:ThreadOpenActor,target:{threadId:string;projectId:string},write:boolean) {
    const version=store.threadLaunch.version(),actor=await actorFor(subject.principal);
    if(!actor || !deps.access || (write && actor.user.emailVerifiedAt===null))return null;
    const record=store.threadLaunch.open.byThread(target.threadId);
    if(record && (record.projectId!==target.projectId || record.accountId!==actor.user.id || (subject.kind==='agent' && record.actorScope!==scope(subject))))return null;
    if(!record && (!write || store.threadLaunch.open.hasExplicit(target.threadId) || store.db.prepare('SELECT 1 FROM human_threads WHERE id=?').get(target.threadId)))return null;
    const project=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(target.projectId)),write?'session.create':'session.read');
    if(!project.ok)return null;
    if(record) {
      if(sources.shared(record.threadId))return null;
      const binding=sources.turns.byThread(record.threadId);
      if(binding) {
        if(binding.accountId!==actor.user.id || binding.projectId!==record.projectId || store.threadDispatch.isTeamBinding(binding.sessionId) || !sources.organization.canonical(binding.threadId,binding.sessionId,binding.projectId))return null;
        const session=await deps.sessions.byId(asSessionId(binding.sessionId));
        if(!session || !(await authorizeSession(deps.access,actor,project.value,session,write?'session.prompt':'session.read')).ok)return null;
      } else if(!sources.turns.isEmpty(record.threadId))return null;
    }
    const valid=fence(version,actor);
    return valid()?valid:null;
  }
  async function getEmpty(principal:Principal|null,threadId:string) {
    if(!principal)return err(denied());
    const version=store.threadLaunch.version(),actor=await actorFor(principal),record=store.threadLaunch.open.byThread(threadId);
    if(!actor || !record || record.accountId!==actor.user.id || !deps.access || sources.shared(threadId) || !sources.turns.isEmpty(threadId))return err(denied());
    const project=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(record.projectId)),'session.read');
    if(!project.ok)return err(denied());
    // This is a read only: placement performs checks, never creates execution resources.
    const allowed=actor.user.emailVerifiedAt!==null && (await authorizeProject(deps.access,actor,project.value,'session.create')).ok;
    const source=allowed?await resolveSource({kind:'human',principal},record.source):null;
    const matchesSource=!!source && source.projectId===record.projectId && source.sessionId===record.sourceSessionId && (source.threadId??null)===record.sourceThreadId;
    const placement=matchesSource?await launch.placement(actor,{projectId:record.projectId,workspaceId:record.workspaceId,workerId:record.workerId,agentId:record.agentId,model:record.model,options:{},text:'',attachmentIds:[]}):null;
    const valid=fence(version,actor);
    if(!valid() || !sources.turns.isEmpty(threadId))return err(denied());
    const pending=store.threadLaunch.open.pendingFirst(threadId),hasPending=store.threadLaunch.open.hasPending(threadId);
    return ok({thread:{threadId,projectId:record.projectId,state:'empty' as const,agentId:record.agentId,model:record.model,canSend:!hasPending && !!placement?.ok && !!source?.fence() && placement.value.root===record.root,...(pending?{pendingAgentFirst:true as const}:{}),...(record.contextKind==='fork'?{context:'fork' as const}:{}),...(record.title===undefined?{}:{title:record.title})}});
  }
  return {resolveSource,authorizeTargetRead:(actor:ThreadOpenActor,t:{threadId:string;projectId:string})=>target(actor,t,false),authorizeFirstTurn:(actor:ThreadOpenActor,t:{threadId:string;projectId:string})=>target(actor,t,true),getEmpty};
}
