import { asProjectId, asSessionId, authorizeProject, authorizeSession, type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore } from '@agent-hub/storage-sqlite';
import { loadActor } from './role-session.ts';

/** Source-resource authority is independent from Thread invitations and runtime readiness. */
export function createThreadAutomationSourceAuthority(input:{deps:Pick<Deps,'access'|'projects'|'sessions'|'now'>;store:Pick<SqliteStore,'users'|'access'|'threadLaunch'>;records:SqliteStore['threadDispatch'];automation:ReturnType<typeof import('@agent-hub/storage-sqlite')['createSqliteThreadAutomation']>;collaboration:{enrolled(threadId:string):boolean;canonical(threadId:string):boolean;access(accountId:string,threadId:string):{canRead:boolean;canSend:boolean;canManage:boolean;archived:boolean}|null}}) {
  const {deps,store,records,automation,collaboration}=input;
  return async (principal:Principal,threadId:string)=>{
    const denied={metadata:false,history:false,manage:false,run:false};
    if(principal.via||!deps.access)return denied;
    const version=automation.version(),actor=await loadActor(store.users,store.access,principal.user.id,'thread-automation');
    const original=automation.original(threadId),active=records.managed(threadId)?records.activeBinding(threadId):original;
    if(!actor||!original||!active||active.projectId!==original.projectId)return denied;
    const enrolled=collaboration.enrolled(threadId),team=enrolled?collaboration.access(actor.user.id,threadId):null;
    if(enrolled&&(!collaboration.canonical(threadId)||!team?.canRead))return denied;
    const project=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(original.projectId)),'session.read');
    if(!project.ok)return denied;
    const sourceProject=project.value;
    const sessions=await Promise.all([original,active].map(b=>deps.sessions.byId(asSessionId(b.sessionId))));
    if(sessions.some(s=>!s||s.originProjectId!==original.projectId))return denied;
    async function permits(permission:'session.read'|'session.prompt'|'session.continue') {
      for(const session of sessions)if(!(await authorizeSession(deps.access,actor,sourceProject,session,permission)).ok)return false;
      return true;
    }
    const history=await permits('session.read');
    const manage=history&&(enrolled?!!team?.canManage&&!team.archived:actor.user.id===original.accountId);
    const run=manage&&(!enrolled||!!team?.canSend)&&await permits('session.prompt')&&await permits('session.continue');
    const expiresAt=Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
    if(version!==automation.version()||deps.now()>=expiresAt)return denied;
    return {metadata:true,history,manage,run,expiresAt,historySessionIds:history?[original.sessionId,active.sessionId]:[]};
  };
}
