import { randomUUID } from 'node:crypto';
import { asAgentId, asProjectId, asSessionId, asWorkspaceId, authorizeProject, authorizeSession, authorizeWorker, checkModelOn,
  conflict, err, forbidden, invalid, isUsable, ok, parseHubModel, prepareDerivedSession, resolveTeamThreadPlacement, setupNotReady, usableByProject,
  type Deps, type DomainError, type Principal, type ProviderProtocol, type Result, type Session, type WorkerCommand } from '@agent-hub/domain';
import type { SqliteStore } from '@agent-hub/storage-sqlite';
import { loadActor } from './role-session.ts';

type Records = SqliteStore['threadLaunch'];
type Binding = NonNullable<ReturnType<Records['bySession']>>;
type Body = Parameters<Records['admit']>[0]['body'];
export type ThreadLaunchInput = Body & { draftId:string; commandId:string; revision:number };
type Inputs = Parameters<typeof prepareDerivedSession>[0] & Pick<Deps,'queue'|'stream'>;
type CheckProvider = (actor:Principal, projectId:string, model:string) => Promise<Result<ProviderProtocol | null,DomainError>>;
const denied = () => forbidden('请使用本人登录的账号');
const changed = () => conflict('授权或草稿已变化，请核对原首发收据');
const idPattern = /^[a-zA-Z0-9_.:-]{1,128}$/;

// Codex adapter's option contract defines effort as a model-dependent free
// string, and approval/sandbox as enumerations. This is a stricter managed
// Thread policy than the adapter contract: never accept automatic approval or
// unrestricted sandbox. Unknown security knobs remain rejected.
function safeReportedDefault(agentId:string,key:string,value:unknown):boolean {
  if(agentId==='codex') {
    if(key==='effort') return typeof value==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
    if(key==='approval') return value==='on-request'||value==='untrusted';
    if(key==='sandbox') return value==='read-only'||value==='workspace-write';
    return false;
  }
  return agentId==='opencode' && ((key==='effort'&&value==='default')||(key==='mode'&&value==='build'));
}

export function createThreadLaunchService(deps: Inputs, store: Pick<SqliteStore,'threadLaunch'|'users'|'access'>, checkProvider: CheckProvider, enroll?: NonNullable<Parameters<Records['admit']>[0]['enroll']>) {
  const records = store.threadLaunch;
  async function actorFor(principal:Principal|null) {
    if (!principal || principal.via || !deps.access) return null;
    return loadActor(store.users,store.access,principal.user.id,'thread-launch');
  }
  async function projectFor(actor:Principal, projectId:string, permission:'session.read'|'session.create') {
    return authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(projectId)),permission);
  }
  async function placement(actor:Principal, body:Body, session?:Session) {
    const project = await projectFor(actor,body.projectId,session ? 'session.read' : 'session.create');
    if (!project.ok) return project;
    const ws = await deps.workspaces.byId(asWorkspaceId(body.workspaceId));
    if (!ws || !ws.path || ws.kind !== 'long_lived' || ws.groupId || !isUsable(ws) ||
      setupNotReady(ws,project.value.worktree?.setup?.waitForSetup ?? true) || deps.plannedWorktreeGuard?.forOutput(ws.id) ||
      !(await usableByProject(deps,ws,project.value.id))) return err(conflict('指定工作空间不可用'));
    const workers = await deps.gateway.status();
    const worker = workers.find(w=>w.workerId === body.workerId && w.state === 'online');
    if (!worker || (ws.workerId ?? workers.find(w=>w.origin === 'local')?.workerId) !== body.workerId) return err(conflict('指定机器与工作空间不匹配或离线'));
    const authorized = await authorizeWorker(deps.access,actor,body.workerId);
    if (!authorized.ok) return authorized;
    const provider = await checkProvider(actor,body.projectId,body.model);
    if (!provider.ok) return provider;
    const advertised=worker.agentModels?.find(entry=>entry.agentId===body.agentId);
    if (!worker.agentIds?.includes(body.agentId) || !advertised || advertised.readiness?.state !== 'ready') return err(conflict('指定机器未确认该 Agent 已就绪'));
    if (parseHubModel(body.model)) {
      if (!provider.value || !advertised.providers?.includes(provider.value)) return err(conflict('指定机器未确认该模型提供商协议'));
    } else if (!advertised.models.includes(body.model)) return err(conflict('指定机器未报告该模型'));
    const checked = checkModelOn(workers,body.workerId,asAgentId(body.agentId),body.model,provider.value ?? undefined);
    if (!checked.ok) return checked;
    if (checked.value !== body.model) return err(conflict('指定模型不可用'));
    if (session) {
      if (session.taskId !== null || session.botId || session.groupId || session.createdBy !== actor.user.id ||
          session.originProjectId !== body.projectId || session.workspaceId !== ws.id || session.workerId !== body.workerId ||
          session.agentId !== body.agentId || session.model !== body.model) return err(conflict('会话落点已变化'));
      const allowed = await authorizeSession(deps.access,actor,project.value,session,'session.prompt');
      if (!allowed.ok) return allowed;
    }
    return ok({project:project.value,root:ws.path,protocol:provider.value});
  }
  async function teamPlacement(binding:Binding,agentId:string,model:string,teamId:string) {
    return resolveTeamThreadPlacement(deps,{...binding,teamId,agentId,model});
  }
  const expires = (actor:Principal) => Math.min(Infinity,...(actor.grants ?? []).map(g=>g.expiresAt ?? Infinity));
  return {
    placement,
    teamPlacement,
    async resolveOpenModel(workerId:string,agentId:string):Promise<Result<string,DomainError>> {
      const worker=(await deps.gateway.status()).find(w=>w.workerId===workerId && w.state==='online');
      const advertised=worker?.agentModels?.find(a=>a.agentId===agentId && a.readiness?.state==='ready');
      const model=advertised?.defaultModel ?? (advertised?.models.length===1?advertised.models[0]:undefined);
      return model?ok(model):err(conflict('指定 Agent 没有可确认的默认模型'));
    },
    /** Prepare only; caller must atomically persist and independently fence authority. */
    async prepareOpen(actor:Principal,body:Body) {
      if (actor.via || !deps.access || Object.keys(body.options).length || body.attachmentIds.length) return err(denied());
      const placed=await placement(actor,body);
      if (!placed.ok) return placed;
      const plan=await prepareDerivedSession(deps,{projectId:body.projectId,workspaceId:body.workspaceId,workerId:body.workerId,agentId:body.agentId,model:body.model,options:body.options,actor,...(placed.value.protocol?{hubProtocol:placed.value.protocol}:{})});
      if (!plan.ok) return plan;
      const session=plan.value.session;
      if (session.workerId!==body.workerId || session.workspaceId!==body.workspaceId || session.agentId!==body.agentId || session.model!==body.model || JSON.stringify(Object.entries(session.options).sort())!==JSON.stringify(Object.entries(body.options).sort())) return err(conflict('实际执行选择与指定值不一致'));
      const allowed=await authorizeSession(deps.access,actor,placed.value.project,session,'session.prompt');
      if (!allowed.ok) return allowed;
      return ok({session,root:placed.value.root});
    },
    validReport(binding:Binding,session:Session) {
      const {model,...options}=session.options;
      return session.taskId===null&&!session.botId&&!session.groupId&&session.originProjectId===binding.projectId&&session.workspaceId===binding.workspaceId&&session.workerId===binding.workerId&&session.agentId===binding.agentId&&session.model===binding.model&&(model===undefined||model===binding.model)&&Object.entries(binding.options).every(([key,value])=>options[key]===value)&&Object.entries(options).every(([key,value])=>Object.hasOwn(binding.options,key)||safeReportedDefault(binding.agentId,key,value));
    },
    async receipt(principal:Principal|null,draftId:string) {
      if (!idPattern.test(draftId)) return err(invalid('draftId 不合法'));
      for (let i=0;i<4;i++) {
        const version=records.version();
        const actor=await actorFor(principal);
        if (!actor) return err(denied());
        const prior=records.original(actor.user.id,draftId);
        if (prior) {
          const allowed=await projectFor(actor,prior.projectId,'session.read');
          if (!allowed.ok) return allowed;
        }
        if (version===records.version() && deps.now()<expires(actor)) return ok({receipt:prior?.receipt ?? null});
      }
      return err(changed());
    },
    async launch(principal:Principal|null,input:ThreadLaunchInput) {
      if (!principal || principal.via) return err(denied());
      const {draftId,commandId,revision,...body}=input;
      if (!idPattern.test(draftId) || !idPattern.test(commandId) || !Number.isSafeInteger(revision) || revision < 1 ||
          !body.text.trim() || body.text.length > 32000 || !body.projectId || !body.workspaceId || !body.workerId || !body.agentId || !body.model.trim() || body.attachmentIds.length) return err(invalid('首发需要已同步草稿、完整落点、明确模型、正文且暂不支持附件'));
      // The Worker handshake does not prove an option schema for this exact
      // Worker and Agent. Preserve the draft; do not guess from a shared catalog.
      if (Object.keys(body.options).length) return err(invalid('当前首发暂不支持选项，请保留草稿并清空选项后重试'));
      for (let i=0;i<4;i++) {
        const result = await deps.queue.run(`thread-launch:${JSON.stringify([principal.user.id,draftId])}`,async () => {
          const version=records.version();
          const actor=await actorFor(principal);
          if (!actor) return err(denied());
          const prior=records.original(actor.user.id,draftId);
          if (prior) {
            const allowed=await projectFor(actor,prior.projectId,'session.read');
            if (!allowed.ok) return allowed;
            if (version!==records.version() || deps.now()>=expires(actor)) return null;
            // The transaction compares the full semantic intent; do not re-run placement on recovery.
            return records.matchesBody(prior.semanticHash,body) ? ok({receipt:prior.receipt}) : err(changed());
          }
          const placed=await placement(actor,body);
          if (!placed.ok) return placed;
          const plan=await prepareDerivedSession(deps,{projectId:body.projectId,workspaceId:body.workspaceId,workerId:body.workerId,agentId:body.agentId,model:body.model,options:body.options,actor,...(placed.value.protocol ? {hubProtocol:placed.value.protocol} : {})});
          if (!plan.ok) return plan;
          const session=plan.value.session;
          if (session.workerId!==body.workerId || session.workspaceId!==body.workspaceId || session.agentId!==body.agentId || session.model!==body.model || JSON.stringify(Object.entries(session.options).sort())!==JSON.stringify(Object.entries(body.options).sort())) return err(conflict('实际执行选择与指定值不一致'));
          const allowed=await authorizeSession(deps.access,actor,placed.value.project,session,'session.prompt');
          if (!allowed.ok) return allowed;
          if (version!==records.version() || deps.now()>=expires(actor)) return null;
          const receipt={threadId:`thread_${randomUUID()}`,bindingId:`binding_${randomUUID()}`,turnId:`turn_${randomUUID()}`,sessionId:session.id,deliveryId:`dlv_${randomUUID()}`,draftId,commandId,revision};
          const binding={threadId:receipt.threadId,bindingId:receipt.bindingId,sessionId:session.id,accountId:actor.user.id,projectId:body.projectId,workspaceId:body.workspaceId,workerId:body.workerId,root:placed.value.root,agentId:body.agentId,model:body.model,options:body.options};
          const event={kind:'prompt' as const,text:body.text,promptActor:'account' as const,clientMessageId:commandId,author:{id:actor.user.id,name:actor.user.displayName}};
          const admitted=records.admit({version,accountId:actor.user.id,principal:{id:actor.user.id,email:actor.user.email,name:actor.user.displayName??actor.user.email,role:actor.user.role,teamId:actor.user.teamId??null},body,receipt,binding,candidate:session,event,now:deps.now(),enroll});
          if (admitted.kind==='changed') return null;
          if (admitted.kind==='conflict') return err(changed());
          if (admitted.kind==='accepted') deps.stream.publish({sessionId:session.id,seq:admitted.seq,event:admitted.event,status:admitted.status});
          return ok({receipt:admitted.receipt});
        });
        if (result) return result;
      }
      return err(changed());
    },
    async check(binding:Binding,deliveryId?:string):Promise<Result<()=>boolean,DomainError>> {
      const version=records.version();
      if (deliveryId && !records.ownsDelivery(binding.sessionId,deliveryId)) return err(denied());
      const actor=await loadActor(store.users,store.access,binding.accountId,'thread-launch');
      if (!actor || !deps.access) return err(denied());
      const session=await deps.sessions.byId(asSessionId(binding.sessionId));
      if (!session) return err(denied());
      // Runtime reports are not requested launch options. Accept only known
      // inert defaults in the report, never copy them into a start command.
      const {model:reportedModel,...reportedOptions}=session.options;
      if ((reportedModel !== undefined && reportedModel !== binding.model) ||
          Object.entries(binding.options).some(([key,value])=>reportedOptions[key]!==value) ||
          Object.entries(reportedOptions).some(([key,value])=>!Object.hasOwn(binding.options,key) && !safeReportedDefault(binding.agentId,key,value))) return err(changed());
      const body={...binding,text:'',options:binding.options,attachmentIds:[]};
      const allowed=await placement(actor,body,session);
      if (!allowed.ok) return allowed;
      if (allowed.value.root!==binding.root) return err(changed());
      return ok(()=>records.version()===version && deps.now()<expires(actor));
    },
    matchesStart(binding:Binding,cmd:Extract<WorkerCommand,{kind:'start_session'}>) {
      return cmd.sessionId===binding.sessionId && cmd.workerId===binding.workerId && cmd.workspaceRoot===binding.root && cmd.taskId===null && cmd.agentId===binding.agentId && cmd.options.model===binding.model && Object.entries(binding.options).every(([key,value])=>cmd.options[key]===value) && Object.keys(cmd.options).every(key=>key==='model'||Object.hasOwn(binding.options,key));
    }
  };
}
export type ThreadLaunchService = ReturnType<typeof createThreadLaunchService>;
