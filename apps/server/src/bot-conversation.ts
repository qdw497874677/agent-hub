import {
  agentInstructionsBlock, asProjectId, asSessionId, asWorkspaceId, authorizeProject, authorizeSession, authorizeWorker, conflict,
  defaultWorkspaceFor, err, forbidden, invalid, isUsable, newId, notFound, ok, prepareDerivedSession,
  setupNotReady, usableByProject,
  type Bot, type Deps, type DomainError, type Principal, type Project, type Result, type Session, type WorkerCommand
} from '@agent-hub/domain';
import type { SqliteStore } from '@agent-hub/storage-sqlite';
import { loadActor } from './role-session.ts';

type Store = Pick<SqliteStore, 'botConversations' | 'users' | 'access'>;
type Binding = NonNullable<ReturnType<Store['botConversations']['lookup']>>;
type Receipt = Extract<ReturnType<Store['botConversations']['admit']>,{receipt:unknown}>['receipt'];
type R<T> = Result<T, DomainError>;
type Inputs = Parameters<typeof prepareDerivedSession>[0] & Pick<Deps, 'queue' | 'stream' | 'bots' | 'memoryGuidance'>;
interface Scope {
  actor: Principal;
  project: Project;
  bot: Bot;
  workspaceId: string | null;
  binding: Binding | undefined;
  existing: Session | null;
  expires: number;
}
const denied = () => forbidden('请使用本人获准的 Bot 项目会话');
const moved = () => conflict('Bot 项目会话的授权工作目录或机器已变化');
const changed = () => conflict('授权或会话已变化，请用同一个 requestId 核对受理结果');
const reused = () => conflict('requestId 已用于其他正文或先前的会话');
const READ_ATTEMPTS = 3;
const ADMIT_ATTEMPTS = 4;

/** The only write ingress for human→Bot bindings. Owners are authenticated human accounts,
 * not roles, caller-provided IDs, bot principals, or bearers acting on someone's behalf. */
export function createBotConversationService(deps: Inputs, store: Store) {
  const records = store.botConversations;
  async function scope(accountId: string, projectId: string, botId: string): Promise<R<Scope>> {
    const actor = await loadActor(store.users,store.access,accountId,'bot-direct');
    if (!actor || !deps.access) return err(denied());
    const visible = await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(projectId)),'session.read');
    if (!visible.ok) return visible;
    const bot = await deps.bots.byId(botId);
    const grant = (await deps.bots.grantsOf(botId)).find(g => g.projectId === projectId);
    if (!bot || bot.teamId !== (visible.value.teamId ?? 'team_legacy') || !grant) return err(notFound('项目中没有这个 Bot'));
    const binding = records.lookup({accountId,projectId,botId});
    const existing = binding ? await deps.sessions.byId(asSessionId(binding.sessionId)) : null;
    if (binding && (!existing || existing.taskId !== null || existing.groupId || existing.originProjectId !== projectId ||
        existing.botId !== botId || existing.createdBy !== accountId)) return err(notFound('会话不存在'));
    const expires = Math.min(Infinity,...(actor.grants ?? []).map(g => g.expiresAt ?? Infinity));
    return ok({actor,project:visible.value,bot,workspaceId:grant.workspaceId,binding,existing,expires});
  }
  async function writable(s: Scope): Promise<R<{ session: Session; binding: Binding }>> {
    const {actor,project,existing,bot} = s;
    if (!existing) {
      const create = await authorizeProject(deps.access,actor,project,'session.create');
      if (!create.ok) return create;
    }
    const ws = s.workspaceId ? await deps.workspaces.byId(asWorkspaceId(s.workspaceId)) : await defaultWorkspaceFor(deps,project.id);
    if (!ws || !ws.path || ws.kind !== 'long_lived' || ws.groupId || !isUsable(ws) ||
        setupNotReady(ws,project.worktree?.setup?.waitForSetup ?? true) || deps.plannedWorktreeGuard?.forOutput(ws.id) ||
        !(await usableByProject(deps,ws,project.id))) return err(moved());
    // A NULL workspace worker denotes the local Worker, not "any available machine".
    const workerId = ws.workerId ?? (await deps.gateway.status()).find(w=>w.origin === 'local')?.workerId;
    if (!workerId) return err(moved());
    const placed = await authorizeWorker(deps.access,actor,workerId);
    if (!placed.ok) return placed;
    let session = existing;
    if (!session) {
      const plan = await prepareDerivedSession(deps,{projectId:project.id,workspaceId:ws.id,actor,ref:bot.ref,botId:bot.id});
      if (!plan.ok) return plan;
      session = plan.value.session;
    }
    if (session.workerId !== workerId || session.workspaceId !== ws.id ||
        (s.binding && (s.binding.workspaceId !== ws.id || s.binding.workerId !== workerId || s.binding.root !== ws.path))) return err(moved());
    const allowed = await authorizeSession(deps.access,actor,project,session,'session.prompt');
    if (!allowed.ok) return allowed;
    return ok({session,binding:{projectId:project.id,botId:bot.id,accountId:actor.user.id,sessionId:session.id,workspaceId:ws.id,workerId,root:ws.path}});
  }
  const fresh = (version: string, s: Scope) => records.version() === version && deps.now() < s.expires;
  return {
    async view(actor:Principal|null, projectId:string,botId:string,requestId?:string) {
      if (!actor || actor.via) return err(denied());
      if (requestId !== undefined && !/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId)) return err(invalid('requestId 不合法'));
      for (let i=0;i<READ_ATTEMPTS;i++) {
        const version = records.version();
        const read = await scope(actor.user.id,projectId,botId);
        if (!read.ok) return read;
        const write = await writable(read.value);
        if (!fresh(version,read.value)) continue;
        const sessionId = read.value.existing?.id ?? null;
        return ok({sessionId,canSend:write.ok,...(requestId === undefined ? {} : {receipt:sessionId ? records.receipt(sessionId,requestId) : null}),
          placement:write.ok ? {workspaceId:write.value.binding.workspaceId,workerId:write.value.binding.workerId} : null});
      }
      return err(changed());
    },
    async send(actor:Principal|null,projectId:string,botId:string,requestId:string,text:string):Promise<R<Receipt>> {
      if (!actor || actor.via) return err(denied());
      if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId) || !text.trim() || text.length>32_000) return err(invalid('requestId 或消息正文不合法'));
      const key = {projectId,botId,accountId:actor.user.id};
      for (let i=0;i<ADMIT_ATTEMPTS;i++) {
        const id = records.lookup(key)?.sessionId;
        // Only the first admission has no session ID yet. Subsequent writers share
        // the same session lock as worker journal and delivery reconciliation.
        const accepted = await deps.queue.run(id ?? `bot-direct:${JSON.stringify(key)}`, async ():Promise<R<Receipt>|null> => {
          const version = records.version();
          if (id !== records.lookup(key)?.sessionId) return null;
          const read = await scope(key.accountId,projectId,botId);
          if (!read.ok) return read;
          // Looking up one's existing acceptance is a read. A temporarily
          // unavailable placement must not force a client to mint another key.
          if (id) {
            const prior = records.original(id,requestId);
            if (prior) {
              if (!fresh(version,read.value)) return null;
              return prior.text === text ? ok(prior.receipt) : err(reused());
            }
          }
          const write = await writable(read.value);
          if (!write.ok) return write;
          if (!fresh(version,read.value)) return null;
          const {session,binding} = write.value;
          const event = {kind:'prompt' as const,text,promptActor:'account' as const,clientMessageId:requestId,
            author:{id:key.accountId,name:read.value.actor.user.displayName}};
          const deliveryText = session.lastSeq === 0
            ? [agentInstructionsBlock(read.value.bot),deps.memoryGuidance?.text,text].filter(Boolean).join('\n\n') : text;
          const result = records.admit({version,binding,candidate:id ? null : session,event,requestId,deliveryText,deliveryId:`dlv_${newId()}`,now:deps.now()});
          if (result.kind === 'changed') return null;
          if (result.kind === 'conflict') return err(reused());
          if (result.kind === 'accepted') deps.stream.publish({sessionId:session.id,seq:result.receipt.seq as Session['lastSeq'],event:result.event,status:result.status});
          // No direct dispatch or retry here: only the existing durable FIFO pump owns delivery.
          return ok(result.receipt);
        });
        if (accepted) return accepted;
      }
      return err(changed());
    },
    async check(binding:Binding,deliveryId?:string):Promise<R<()=>boolean>> {
      const version = records.version();
      if (deliveryId !== undefined && !records.ownsDelivery(binding.sessionId,deliveryId)) return err(denied());
      const read = await scope(binding.accountId,binding.projectId,binding.botId);
      if (!read.ok) return read;
      if (read.value.existing?.id !== binding.sessionId) return err(denied());
      const write = await writable(read.value);
      if (!write.ok) return write;
      return ok(()=>fresh(version,read.value));
    },
    matchesStart(binding:Binding, cmd: Extract<WorkerCommand,{kind:'start_session'}>) {
      return cmd.workerId === binding.workerId && cmd.workspaceRoot === binding.root && cmd.taskId === null;
    }
  };
}
export type BotConversationService = ReturnType<typeof createBotConversationService>;
