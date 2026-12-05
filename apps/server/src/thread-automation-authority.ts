import { asProjectId, asSessionId, authorizeProject, authorizeSession, type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore } from '@agent-hub/storage-sqlite';
import { loadActor } from './role-session.ts';

/** Collaboration invitations are not a substitute for independent project/session rights. */
export function createThreadAutomationAuthority(input:{deps:Pick<Deps,'access'|'projects'|'sessions'|'now'>;store:Pick<SqliteStore,'users'|'access'|'threadLaunch'>;records:SqliteStore['threadDispatch'];collaboration:{enrolled(threadId:string):boolean;canonical(threadId:string):boolean;access(accountId:string,threadId:string):{canRead:boolean;canSend:boolean;canManage:boolean;archived:boolean}|null}}) {
  const {deps,store,records,collaboration}=input;
  return async (principal:Principal,threadId:string):Promise<boolean>=>{
    if(principal.via||!deps.access||!collaboration.enrolled(threadId)||!collaboration.canonical(threadId))return false;
    const version=store.threadLaunch.version(),actor=await loadActor(store.users,store.access,principal.user.id,'thread-automation');
    const authority=collaboration.access(principal.user.id,threadId),original=records.originalBinding(threadId),current=records.activeBinding(threadId);
    if(!actor||!authority?.canRead||!authority.canSend||!authority.canManage||authority.archived||!original||!current||original.threadId!==threadId||current.threadId!==threadId||original.projectId!==current.projectId)return false;
    const project=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(original.projectId)),'session.read');if(!project.ok)return false;
    for(const binding of [original,current]) {
      const session=await deps.sessions.byId(asSessionId(binding.sessionId));
      if(!session||session.id!==binding.sessionId||session.originProjectId!==original.projectId)return false;
      for(const permission of ['session.prompt','session.continue'] as const)if(!(await authorizeSession(deps.access,actor,project.value,session,permission)).ok)return false;
    }
    const fresh=collaboration.access(principal.user.id,threadId);
    return version===store.threadLaunch.version()&&deps.now()<Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity))&&collaboration.enrolled(threadId)&&collaboration.canonical(threadId)&&!!fresh?.canRead&&fresh.canSend&&fresh.canManage&&!fresh.archived;
  };
}
