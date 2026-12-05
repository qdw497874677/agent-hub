import type { DatabaseSync } from 'node:sqlite';
import { asSessionId, asWorkspaceId, authorizeProject, authorizeSession, authorizeWorker, conflict, err, forbidden, groupMemberRoot, groupSessionRoot, invalid, isUsable, normalizeChecks, normalizePath, ok, projectOfSessionOrigin, WORKSPACE_GROUP_NAME, type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore, createSqliteThreadTurns } from '@agent-hub/storage-sqlite';
import type { ThreadCollaboration } from './thread-events.ts';
import { loadActor } from './role-session.ts';

/** Revisions cover every writer of projects.checks, including older project APIs. */
export function initializeProjectScriptRevisions(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_script_revision (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO project_script_revision SELECT id, 1 FROM projects;
    CREATE TRIGGER IF NOT EXISTS project_script_revision_insert AFTER INSERT ON projects BEGIN
      INSERT OR IGNORE INTO project_script_revision VALUES (NEW.id, 1);
    END;
    CREATE TRIGGER IF NOT EXISTS project_script_revision_update AFTER UPDATE OF checks ON projects WHEN OLD.checks IS NOT NEW.checks BEGIN
      INSERT INTO project_script_revision VALUES (NEW.id, 2) ON CONFLICT(project_id) DO UPDATE SET revision=revision+1;
    END;`);
}

type Target={revision:number;scriptId:string;workerId:string;workspaceId:string;bindingId?:string};
type Kind='thread'|'session';
const id=(s:string)=>/^[a-zA-Z0-9_.:-]{1,128}$/.test(s);
const denied=()=>forbidden('无权访问项目脚本');
const changed=()=>conflict('脚本、授权或工作空间已变化，请刷新后重试');

export function createThreadProjectScriptsService(deps:Pick<Deps,'access'|'projects'|'sessions'|'workspaces'|'workspaceGroups'|'tasks'|'gateway'|'now'|'plannedWorktreeGuard'>, store:Pick<SqliteStore,'db'|'users'|'access'|'threadLaunch'>, records:ReturnType<typeof createSqliteThreadTurns>, canonical:{canonical(threadId:string,sessionId:string,projectId:string):boolean}, collaboration?:ThreadCollaboration) {
  initializeProjectScriptRevisions(store.db);
  const revision=(projectId:string)=>Number(store.db.prepare('SELECT revision FROM project_script_revision WHERE project_id=?').get(projectId)?.revision ?? 0);
  async function access(principal:Principal|null,kind:Kind,key:string) {
    if(!principal||principal.via||!deps.access||!id(key))return err(denied());
    const before=store.threadLaunch.version();
    const actor=await loadActor(store.users,store.access,principal.user.id,'project-scripts');
    if(!actor)return err(denied());
    const binding=kind==='thread'?records.byThread(key):undefined;
    if(kind==='thread'&&(!binding||!canonical.canonical(key,binding.sessionId,binding.projectId)))return err(denied());
    if(kind==='session'&&store.threadLaunch.bySession(key))return err(denied());
    const session=await deps.sessions.byId(asSessionId(binding?.sessionId??key));
    if(!session)return err(denied());
    const project=await projectOfSessionOrigin(deps,session);
    if(!project||project.deletedAt!=null||(binding&&project.id!==binding.projectId))return err(denied());
    let shared=false;
    if(binding&&collaboration?.enrolled(key)) {
      const grant=collaboration.access(actor.user.id,key);
      if(!collaboration.canonical(key)||!grant||!grant.canRead||grant.teamId!==project.teamId||grant.projectId!==project.id||grant.audience!=='project')return err(denied());
      shared=true;
    }
    if(!shared&&!(await authorizeSession(deps.access,actor,project,session,'session.read')).ok)return err(denied());
    const canConfigure=(await authorizeProject(deps.access,actor,project,'project.update')).ok;
    const canRun=(await authorizeProject(deps.access,actor,project,'project.scripts.run')).ok;
    if(!canConfigure&&!canRun)return err(denied());
    const expires=Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
    const fence=()=>before===store.threadLaunch.version()&&deps.now()<expires;
    if(!fence())return err(changed());
    return ok({actor,project,session,binding,canConfigure,canRun,fence});
  }
  async function get(principal:Principal|null,kind:Kind,key:string) {
    const result=await access(principal,kind,key); if(!result.ok)return result;
    const {project,canConfigure,canRun,fence}=result.value;
    const rev=revision(project.id);
    if(!rev||!fence())return err(changed());
    return ok({revision:rev,scripts:project.checks.map((command,index)=>({id:`check-${index}`,label:`检查 ${index+1}`,...(canConfigure?{command}:{})})),canConfigure,canRun});
  }
  async function put(principal:Principal|null,kind:Kind,key:string,input:{revision:number;checks:unknown}) {
    if(!Number.isSafeInteger(input.revision)||input.revision<1)return err(invalid('版本不合法'));
    const normalized=normalizeChecks(input.checks); if(!normalized.ok)return normalized;
    const result=await access(principal,kind,key); if(!result.ok)return result;
    const {project,canConfigure,fence}=result.value;
    if(!canConfigure)return err(denied());
    if(!fence()||revision(project.id)!==input.revision)return err(changed());
    // No await between the final fence, compare-and-swap and revision read.
    const updated=store.db.prepare('UPDATE projects SET checks=? WHERE id=? AND EXISTS (SELECT 1 FROM project_script_revision WHERE project_id=? AND revision=?)').run(JSON.stringify(normalized.value),project.id,project.id,input.revision);
    if(Number(updated.changes)!==1)return err(changed());
    return ok({revision:revision(project.id),scripts:normalized.value.map((command,index)=>({id:`check-${index}`,label:`检查 ${index+1}`,command})),canConfigure:true,canRun:result.value.canRun});
  }
  async function admit(principal:Principal|null,kind:Kind,key:string,input:Target) {
    if(!Number.isSafeInteger(input.revision)||input.revision<1||!/^check-[0-4]$/.test(input.scriptId)||!id(input.workerId)||!id(input.workspaceId)||(kind==='thread'?!input.bindingId||!id(input.bindingId):input.bindingId!==undefined))return err(invalid('脚本目标不合法'));
    const result=await access(principal,kind,key); if(!result.ok)return result;
    const {actor,project,session,binding,canRun,fence}=result.value;
    if(!canRun)return err(denied());
    const command=project.checks[Number(input.scriptId.slice(6))];
    if(!command||revision(project.id)!==input.revision || (binding&&(binding.bindingId!==input.bindingId||binding.workerId!==input.workerId)))return err(changed());
    if(session.workerId!==input.workerId)return err(changed());
    const ws=await deps.workspaces.byId(asWorkspaceId(input.workspaceId));
    if(!ws||!isUsable(ws)||!ws.path.startsWith('/')||ws.workerId!==input.workerId)return err(changed());
    const plan=deps.plannedWorktreeGuard?.forOutput(ws.id);
    let proofInput:{sourcePath:string;startRef:null;expectedOriginUrl?:string}={sourcePath:ws.path,startRef:null};
    let sourcePath:string|undefined;
    const placement:unknown[]=[project,{id:session.id,taskId:session.taskId,workerId:session.workerId,workspaceId:session.workspaceId,groupId:session.groupId,origin:session.origin,createdBy:session.createdBy},binding,ws,plan];
    if(plan&&((plan.state!=='ready-unused'&&plan.state!=='closed')||plan.groupId!==(session.groupId??null)))return err(changed());
    if(session.groupId) {
      const group=await deps.workspaceGroups.byId(session.groupId);
      placement.push(group);
      if(!group||group.id!==session.groupId||group.projectId!==project.id||group.workerId!==input.workerId||group.state!=='ready'||group.ownerTaskId!==session.taskId||ws.groupId!==group.id||ws.kind!=='temporary'||ws.source!=='worktree'||ws.projectId!==project.id||ws.ownerTaskId!==session.taskId||!session.taskId||group.members.filter(m=>m.workspaceId===ws.id).length!==1)return err(changed());
      const member=group.members.find(m=>m.workspaceId===ws.id)!;
      if(member.state!=='ready'||!WORKSPACE_GROUP_NAME.test(member.name)||group.members.filter(m=>m.name===member.name).length!==1||groupMemberRoot(group,ws.id)!==ws.path||ws.path===group.root||(binding&&(binding.workspaceId!==session.workspaceId||binding.root!==groupSessionRoot(group))))return err(changed());
      const task=await deps.tasks.byId(session.taskId);
      placement.push(task&&{id:task.id,projectId:task.projectId});
      if(!task||task.projectId!==project.id)return err(changed());
      const repoId=member.projectRepoId??member.repoId;
      if(repoId) {
        const repos=project.repos.filter(r=>r.id===repoId);
        if(repos.length!==1)return err(changed());
        proofInput={...proofInput,expectedOriginUrl:repos[0]!.url};
      } else {
        const sourceId=member.sourceWorkspaceId??ws.baseWorkspaceId;
        if(!sourceId||ws.baseWorkspaceId!==sourceId)return err(changed());
        const source=await deps.workspaces.byId(sourceId);
        placement.push(source);
        if(!source||source.kind!=='long_lived'||source.workerId!==input.workerId||!isUsable(source))return err(changed());
        const links=await deps.workspaces.linksOf(source.id);
        placement.push(links);
        if(links.length!==1||links[0]?.projectId!==project.id)return err(changed());
        sourcePath=source.path;
      }
    } else if(ws.groupId||session.workspaceId!==ws.id||(binding&&(binding.workspaceId!==ws.id||binding.root!==ws.path)))return err(changed());
    else if(ws.kind==='long_lived') {
      const links=await deps.workspaces.linksOf(ws.id);
      placement.push(links);
      if(links.length!==1||links[0]?.projectId!==project.id)return err(changed());
    } else {
      if(ws.projectId!==project.id||!ws.ownerTaskId||ws.ownerTaskId!==session.taskId)return err(changed());
      const task=await deps.tasks.byId(ws.ownerTaskId);
      placement.push(task&&{id:task.id,projectId:task.projectId});
      if(!task||task.projectId!==project.id)return err(changed());
    }
    if((await deps.workspaces.onMachine(input.workerId)).some(other=>other.id!==ws.id&&other.state!=='removed'&&normalizePath(other.path)===normalizePath(ws.path)))return err(changed());
    const workers=await deps.gateway.status();
    if(!workers.some(w=>w.workerId===input.workerId&&w.state==='online'))return err(changed());
    // Local legacy registrations can alias a local worker's explicit ID.
    if(workers.some(w=>w.workerId===input.workerId&&w.origin==='local')&&(await deps.workspaces.onMachine(null)).some(other=>other.id!==ws.id&&other.state!=='removed'&&normalizePath(other.path)===normalizePath(ws.path)))return err(changed());
    if(!(await authorizeWorker(deps.access,actor,input.workerId)).ok)return err(denied());
    const git=deps.gateway.git(input.workerId);
    if(!git.runProjectScript||!git.inspectPlannedWorktree)return err(changed());
    if(!fence()||revision(project.id)!==input.revision)return err(changed());
    return ok({snapshot:JSON.stringify(placement),proofInput,sourcePath,git,ws,command,fence});
  }
  async function run(principal:Principal|null,kind:Kind,key:string,input:Target) {
    const initial=await admit(principal,kind,key,input);if(!initial.ok)return initial;
    const {git,proofInput,sourcePath}=initial.value;
    const proof=await git.inspectPlannedWorktree!(proofInput);
    if(!proof.ok||proof.value.topLevel!==proofInput.sourcePath)return err(changed());
    if(sourcePath) {
      const source=await git.inspectPlannedWorktree!({sourcePath,startRef:null});
      if(!source.ok||source.value.topLevel!==sourcePath||source.value.commonDir!==proof.value.commonDir)return err(changed());
    }
    // Fresh bounded local revalidation after slow Worker RPCs; nothing awaits
    // between the final version check and sending the fd-anchored operation.
    const fresh=await admit(principal,kind,key,input);if(!fresh.ok)return fresh;
    if(initial.value.snapshot!==fresh.value.snapshot||!fresh.value.fence())return err(changed());
    const ran=await fresh.value.git.runProjectScript!({path:fresh.value.ws.path,command:fresh.value.command,timeoutMs:10*60_000,expectedIdentity:proof.value.identity});
    if(!ran.ok)return ran;
    return ok({revision:input.revision,scriptId:input.scriptId,workerId:input.workerId,workspaceId:input.workspaceId,exitCode:ran.value.exitCode,timedOut:ran.value.timedOut,output:ran.value.output});
  }
  return {get,put,run};
}
export type ThreadProjectScriptsService=ReturnType<typeof createThreadProjectScriptsService>;
