import type { Hono } from 'hono';
import { createHmac, randomBytes } from 'node:crypto';
import type { ThreadDetailsDto, ThreadDetailsInclude, ThreadDetailsSection, ThreadDetailsSubject } from '@agent-hub/contract';
import { asSessionId, asTaskId, asWorkspaceId, authorizeProject, authorizeSession, groupMemberRoot, groupSessionRoot, projectForSessionFiles, projectOfSessionOrigin, usableByProject, workerReader, type Deps, type GitWorkflowService, type Principal, type SessionId, type WorkerMetrics, type WorkspaceFilesService } from '@agent-hub/domain';
import { createSqliteThreadDetailRelations, type LaunchBinding, type SqliteStore } from '@agent-hub/storage-sqlite';
import type { PrincipalOf } from './auth.ts';
import type { createDevelopmentServices } from './development-services.ts';
import { loadActor } from './role-session.ts';
import { projectThreadDetailsRepos } from './thread-details-repos.ts';
import { projectThreadDetailsRelations } from './thread-details-relations.ts';

interface Sources {
  current(id: string): LaunchBinding | undefined;
  canonical(threadId: string, sessionId: string, projectId: string): boolean;
  shared(id: string): boolean;
  grant(accountId: string, id: string): {projectId:string; teamId:string; canRead:boolean} | null;
  files?: WorkspaceFilesService;
  git?: GitWorkflowService;
  directory?: Pick<ReturnType<typeof createDevelopmentServices>, 'worker'>;
  metrics?: WorkerMetrics;
  workerLabel?(workerId:string):string|undefined;
  readLocalLimits?(input:{sessionId:SessionId; workerId:string; workspaceRoot:string; agentSessionRef:string}): Promise<ThreadDetailsDto['limits'] | undefined>;
}

const validId = (id:string) => /^[\w.:-]{1,128}$/.test(id);
const optional = new Set<ThreadDetailsInclude>(['tasks','context','limits','load']);
const sections = new Set<ThreadDetailsSection>(['summary','environment','repo','services','optional']);

export function createThreadDetailsService(deps:Deps, store:SqliteStore, sources:Sources) {
  const directRelations = createSqliteThreadDetailRelations(store.db);
  // Per-process and scoped to the reader and subject: this is a consistency token,
  // not an authorization credential and never a disclosure of binding fields.
  const scopeKey = randomBytes(32);
  async function access(principal:Principal, subject:ThreadDetailsSubject) {
    if (!deps.access || principal.via || !validId(subject.id)) return null;
    const actor = await loadActor(store.users,store.access,principal.user.id,principal.loginId);
    if (!actor) return null;
    const binding = subject.kind==='thread' ? sources.current(subject.id) : undefined;
    if (subject.kind==='thread' && (!binding || binding.threadId!==subject.id || !sources.canonical(subject.id,binding.sessionId,binding.projectId))) return null;
    const session = await deps.sessions.byId(asSessionId(binding?.sessionId ?? subject.id));
    const project = session && await projectOfSessionOrigin(deps,session);
    if (!session || !project || project.deletedAt!=null || (binding && binding.projectId!==project.id)) return null;
    const shared = !!binding && sources.shared(binding.threadId);
    const grant = shared ? sources.grant(actor.user.id,subject.id) : null;
    if (shared && (!grant?.canRead || grant.teamId!==project.teamId || grant.projectId!==project.id)) return null;
    const raw = !store.threadDispatch.isTeamBinding(session.id) &&
      (await authorizeSession(deps.access,actor,project,session,'session.read')).ok;
    if (!raw && !grant?.canRead) return null;
    return {actor,binding,session,project,raw,shared};
  }
  type Access = NonNullable<Awaited<ReturnType<typeof access>>>;
  const detailsScope = (subject:ThreadDetailsSubject, seen:Access) => createHmac('sha256',scopeKey)
    .update(JSON.stringify([seen.actor.user.id,subject.kind,subject.id,seen.binding ?? null,seen.session.id])).digest('base64url');
  // Worker reads may cross many journal writes. Pin only the resources and authority
  // used for this disclosure, not SQLite's process-wide total_changes().
  async function scope({actor,binding,session,project,raw,shared}: Access, selectedWorkspace?:string, coreOnly=false) {
    const base = [actor.user.id, actor.user.role, actor.user.clusterAdmin, actor.user.teamId, actor.customRole, actor.grants, shared, raw, binding];
    if (!raw) return JSON.stringify(base);
    const group=!coreOnly && session.groupId ? await deps.workspaceGroups.byId(session.groupId) : null;
    const selectedId=selectedWorkspace
      ? (group ? group.members.find(m=>m.workspaceId===selectedWorkspace)?.workspaceId : session.workspaceId===selectedWorkspace ? session.workspaceId : null)
      : null;
    const spaceIds=coreOnly ? [] : selectedWorkspace ? (selectedId ? [selectedId] : []) : group?.members.map(m=>m.workspaceId) ?? (session.workspaceId ? [session.workspaceId] : []);
    const spaces=await Promise.all(spaceIds.map(async id=>{
      const w=await deps.workspaces.byId(id);
      return w && [id,w.projectId,w.teamId,w.workerId,w.groupId,w.state,w.ownerTaskId,w.path,w.kind,w.repoUrl,await deps.workspaces.linksOf(id)];
    }));
    return JSON.stringify([...base, await deps.access!.context(), project.id,project.teamId,project.createdBy,project.members,project.repos,
      session.id,session.originProjectId,session.taskId,session.createdBy,session.workerId,session.workspaceId,session.groupId,session.agentId,session.agentSessionRef,
      ...(coreOnly ? [] : [group && [group.id,group.workerId,group.root,group.layout,group.members,group.primaryWorkspaceId,group.primaryRepoId],spaces]),
      session.workerId ? await deps.access!.worker(session.workerId) : null]);
  }
  // A missing or undisclosable selected repository is indistinguishable from an
  // arbitrary id. Binding inconsistency, however, invalidates the whole subject.
  async function repoTarget({actor,binding,session,project,raw}:Access, workspaceId:string) {
    if (binding && (binding.workspaceId!==session.workspaceId || binding.workerId!==session.workerId)) return {kind:'binding' as const};
    if (!raw || !sources.files || !sources.git || !(await authorizeProject(deps.access!,actor,project,'workspace.files.read')).ok) return {kind:'empty' as const};
    if (session.workerId && !await (await workerReader(deps.access!,actor))(session.workerId)) return {kind:'empty' as const};
    if ((await projectForSessionFiles(deps,session))?.id!==project.id) return {kind:'empty' as const};
    const group=session.groupId ? await deps.workspaceGroups.byId(session.groupId) : null;
    if (session.groupId && (!group || group.projectId!==project.id || group.workerId!==session.workerId)) return {kind:'empty' as const};
    if (group && binding && binding.root!==groupSessionRoot(group)) return {kind:'binding' as const};
    const member=group?.members.find(m=>m.workspaceId===workspaceId);
    if (group ? !member : session.workspaceId!==workspaceId) return {kind:'empty' as const};
    const ws=await deps.workspaces.byId(asWorkspaceId(workspaceId));
    if (!ws || ws.state==='removed' || ws.workerId!==session.workerId || !(await usableByProject(deps,ws,project.id))) return {kind:'empty' as const};
    if (group && (ws.groupId!==group.id || ws.path!==groupMemberRoot(group,ws.id))) return {kind:'empty' as const};
    if (!group && binding && binding.root!==ws.path) return {kind:'binding' as const};
    return {kind:'visible' as const,ws,member,group};
  }
  return { async read(principal:Principal|null,subject:ThreadDetailsSubject,include:ReadonlySet<ThreadDetailsInclude>,section?:ThreadDetailsSection,workspaceId?:string,expectedScope?:string,expected?:{binding?:string;session?:string}):Promise<ThreadDetailsDto|null> {
    if (!principal || !deps.access) return null;
    const seen = await access(principal,subject);
    if (!seen) return null;
    // Otherwise a shared-only reader could probe hidden binding/session IDs by
    // comparing success and failure, even though the values are not returned.
    const matchesExpected = (value:Access) => !expected || (value.raw &&
      (expected.binding===undefined || expected.binding===value.binding?.bindingId) &&
      (expected.session===undefined || expected.session===value.session.id));
    if (!matchesExpected(seen)) return null;
    const token = section ? detailsScope(subject,seen) : undefined;
    if (section && expectedScope!==undefined && expectedScope!==token) return null;
    const {actor,binding,session,project,raw} = seen;
    const result:ThreadDetailsDto = {subject,...(binding?{automationThreadId:binding.threadId}:{}),...(token?{detailsScope:token}:{})};
    let repoWasVisible=false;
    let initial = await scope(seen,section==='repo'?workspaceId:undefined);
    const initialCore = section==='repo' ? await scope(seen,workspaceId,true) : null;
    const finish = async () => {
      // Cover concurrent revocation during this short local recheck only.
      // Never hold this fence across a filesystem scan or another Worker call.
      for (let pass=0; pass<2; pass++) {
        const version=store.threadLaunch.version();
        const current = await access(principal,subject);
        if (!current) return null;
        if (!matchesExpected(current)) return null;
        if (token && detailsScope(subject,current)!==token) return null;
        const next=await scope(current,section==='repo'?workspaceId:undefined);
        if (section==='repo' && (repoWasVisible || current.raw)) {
          const target=await repoTarget(current,workspaceId!);
          if (target.kind==='binding' || (repoWasVisible && target.kind==='empty' && next===initial)) return null;
        }
        if (next!==initial) {
          if (section!=='repo' || await scope(current,workspaceId,true)!==initialCore || (await repoTarget(current,workspaceId!)).kind!=='empty') return null;
          result.repositories=[];
          repoWasVisible=false;
          initial=next;
          continue;
        }
        // Relations can be in a different project. Original access does not cover it.
        for (const r of result.relations??[]) {
          const target=await deps.sessions.byId(asSessionId(r.sessionId));
          const owner=target && await projectOfSessionOrigin(deps,target);
          if (!target || !owner || owner.id!==r.projectId || store.threadDispatch.isTeamBinding(target.id) ||
            !(await authorizeSession(deps.access,current.actor,owner,target,'session.read')).ok) return null;
        }
        if (version===store.threadLaunch.version()) {
          return (current.actor.grants??[]).every(g=>g.expiresAt==null || g.expiresAt>deps.now()) ? result : null;
        }
      }
      return null;
    };
    if (!raw) { if (section==='repo') result.repositories=[]; return finish(); }
    const ownBinding = store.threadLaunch.bySession(session.id);
    const sameThread = async (id:string) => !!ownBinding && store.threadLaunch.bySession(id)?.threadId===ownBinding.threadId;
    if (!section || section==='summary') {
      const relations = await projectThreadDetailsRelations({subject:actor,session,project,deps,relations:directRelations,sameThread});
      const visibleRelations=relations.filter(r=>!store.threadDispatch.isTeamBinding(r.sessionId));
      if (visibleRelations.length) result.relations=visibleRelations;
    }
    if ((!section || section==='optional') && include.has('tasks') && (await authorizeProject(deps.access,actor,project,'task.read')).ok) {
      const requests = await store.agentTasks.bySession([session.id],100);
      const ids = new Set([session.taskId,...requests.filter(r=>r.projectId===project.id && r.sessionId===session.id).map(r=>r.taskId)]);
      const tasks = await Promise.all([...ids].filter((id):id is string=>!!id).map(id=>deps.tasks.byId(asTaskId(id))));
      result.tasks = tasks.flatMap(t=>t?.projectId===project.id?[{label:t.title,status:t.status}]:[]);
    }
    if ((!section || section==='optional') && include.has('context')) {
      const last=(await deps.sessions.tail(session.id,200)).map(row=>row.event).findLast(e=>e.kind==='context_usage');
      if(last?.kind==='context_usage' && last.windowTokens>0) result.context={usedTokens:last.usedTokens,windowTokens:last.windowTokens};
    }
    // No provider quota is inferred from token consumption.
    if (section==='repo') {
      const target=await repoTarget(seen,workspaceId!);
      if (target.kind==='binding') return null;
      if (target.kind==='empty') { result.repositories=[]; return finish(); }
      repoWasVisible=true;
      const {ws,member,group}=target;
      result.repositories=await projectThreadDetailsRepos({subject:actor,session,project,files:sources.files!,git:sources.git!,workspaces:deps.workspaces,
        selected:{member:member ? {workspaceId:member.workspaceId,name:member.name,state:member.state,...(member.repoId ? {repoId:member.repoId}:{})} : {workspaceId:ws.id,name:'',state:'ready'},grouped:!!group}});
      return finish();
    }
    if ((!section || section==='environment' || section==='services' || (section==='optional' && include.has('limits'))) && sources.files && (section || sources.git) && (session.workspaceId || session.groupId) && (await authorizeProject(deps.access,actor,project,'workspace.files.read')).ok) {
      const files=await sources.files.context(actor,session.id);
      const loc=files.ok?files.value:undefined;
      const group=session.groupId?await deps.workspaceGroups.byId(session.groupId):null;
      const ws=session.workspaceId?await deps.workspaces.byId(session.workspaceId):null;
      const actual=group ? groupSessionRoot(group) : ws?.path;
      if(loc && actual && (group ? loc.group?.root===group.root : loc.root===actual) &&
        (!binding || (binding.root===actual && binding.workspaceId===session.workspaceId && binding.workerId===loc.workerId))) {
        const worker=loc.workerId, visible=worker && await (await workerReader(deps.access,actor))(worker);
        if (!section || section==='environment') result.environment={sessionId:session.id,projectId:project.id,root:actual,
          ...(binding?{bindingId:binding.bindingId}:{}),...(ws?{workspaceId:ws.id}:{}),
          ...(worker&&visible?{workerId:worker,workerLabel:sources.workerLabel?.(worker)}:{})};
        const members=loc.group?.members ?? (ws ? [{workspaceId:ws.id,name:'',state:'ready' as const}] : []);
        if (section==='environment') result.repoTargets=members.map(m=>({workspaceId:m.workspaceId,name:m.name || project.repos.find(r=>ws?.repoUrl===r.url)?.name || '工作区'}));
        if (!section) {
          // Reuse the authorized context instead of resolving it a second time.
          result.repositories=(await Promise.all(members.map(member=>projectThreadDetailsRepos({subject:actor,session,project,files:sources.files!,git:sources.git!,workspaces:deps.workspaces,selected:{member,grouped:!!loc.group}})))).flatMap(rows=>rows??[]);
        }
        if ((!section || section==='optional') && include.has('limits') && sources.readLocalLimits && visible && worker && worker===session.workerId &&
          actor.user.clusterAdmin && actor.user.emailVerifiedAt!==null && session.agentId==='codex' && session.agentSessionRef) {
          const limits=await sources.readLocalLimits({sessionId:session.id,workerId:worker,workspaceRoot:actual,agentSessionRef:session.agentSessionRef});
          if (limits?.length) result.limits=limits;
        }
        if (!section || section==='environment') result.scripts=(!ownBinding || !!binding) && ((await authorizeProject(deps.access,actor,project,'project.update')).ok ||
          (await authorizeProject(deps.access,actor,project,'project.scripts.run')).ok);
        if((!section || section==='services') && worker&&visible&&sources.directory) {
          const ids=new Set(group ? loc.group?.members.map(m=>String(m.workspaceId)) : ws?[String(ws.id)]:[]);
          const view=await sources.directory.worker(actor,worker);
          result.services=view?.groups.flatMap(g=>g.workspaceId && ids.has(g.workspaceId)?g.services.flatMap(s=>s.id?[{id:s.id,name:s.name,port:s.port,workerId:worker,workspaceId:g.workspaceId!,openable:s.openable}]:[]):[]);
        }
      }
    }
    const workerId=session.workerId;
    if((!section || section==='optional') && include.has('load') && workerId && sources.metrics && await (await workerReader(deps.access,actor))(workerId)) {
      const sample=sources.metrics.history(workerId).at(-1);
      if(sample && sample.at<=deps.now() && deps.now()-sample.at<=120_000) {
        const {machine}=sample;
        result.load={at:sample.at,cpuPercent:machine.cpuPercent,memoryTotalBytes:machine.memTotal,memoryUsedBytes:machine.memTotal-machine.memAvailable};
      }
    }
    return finish();
  }};
}

export function installThreadDetailsRoutes(app:Hono<any>,service:ReturnType<typeof createThreadDetailsService>,principalOf:PrincipalOf) {
  for(const kind of ['thread','session'] as const) app.get(`/api/${kind}s/:id/details`,async c=>{
    c.header('cache-control','no-store');
    const principal=principalOf(c);
    if(!principal || principal.via || c.req.header('x-hub-expected-account')!==principal.user.id) return c.json({error:{code:'forbidden',message:'请重新确认当前账号'}},403);
    const includes=(c.req.query('include')??'').split(',').filter(Boolean);
    if(includes.some(i=>!optional.has(i as ThreadDetailsInclude)))return c.json({error:{code:'invalid',message:'未知的详情选项'}},400);
    const section=c.req.query('section'), workspaceId=c.req.query('workspaceId');
    if ((section!==undefined && !sections.has(section as ThreadDetailsSection)) || (section==='repo' ? !workspaceId || !validId(workspaceId) : workspaceId!==undefined)) return c.json({error:{code:'invalid',message:'未知的详情分段或工作区'}},400);
    const expectedScope=c.req.header('x-hub-details-scope');
    if (section && section!=='summary' && !expectedScope) return c.json({error:{code:'invalid',message:'缺少详情范围'}},400);
    const expectedBinding=section==='summary'?c.req.header('x-hub-expected-binding'):undefined;
    const expectedSession=section==='summary'?c.req.header('x-hub-expected-session'):undefined;
    const expected=expectedBinding!==undefined || expectedSession!==undefined ? {binding:expectedBinding,session:expectedSession} : undefined;
    const result=await service.read(principal,{kind,id:c.req.param('id')},new Set(includes as ThreadDetailsInclude[]),section as ThreadDetailsSection | undefined,workspaceId,expectedScope,expected);
    return result?c.json(result):c.json({error:{code:'not_found',message:'对话详情不可用'}},404);
  });
}
