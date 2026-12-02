import { asProjectId, asSessionId, authorizeProject, authorizeSession, err, forbidden, notFound, ok,
  type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore } from '@agent-hub/storage-sqlite';
import type { AgentTurnEnd } from './observe-agent.ts';
import { loadActor } from './role-session.ts';

type Inputs = Pick<Deps,'access'|'projects'|'bots'|'sessions'|'tasks'|'now'>;
type Records = {
  sessions(projectId:string,botId:string): string[];
  latest(sessionId:string): {id:string;seq:number;state:string;createdAt:number;updatedAt:number}|null;
  groups(sessionId:string,projectId:string): {groupId:string;projectId:string|null}[];
  artifacts(sessionId:string,taskId:string): {id:string;label:string}[];
  projectSessions(projectId:string): {id:string;botId:string}[];
  spawnPending(projectId:string,sessionId:string,at:number): boolean;
  runtimePending(sessionId:string,at:number): boolean;
};
type Ended = {ended(sessionId:string,deliveryId:string,seq:number): AgentTurnEnd|null|Promise<AgentTurnEnd|null>};
type Store = Pick<SqliteStore,'users'|'access'|'botConversations'|'groups'>;
export type BotWorkDeliveryState = 'queued'|'sending'|'delivered'|'undelivered'|'cancelled'|'held'|'unknown';
export type BotWorkItem = {
  sessionId:string;
  source:{kind:'direct'|'task'|'group'|'session';id:string;label?:string};
  pending:('spawn'|'runtime')[];
  artifacts:{id:string;label:string}[];
  latestDelivery:null|{deliveryId:string;state:BotWorkDeliveryState;createdAt:number;updatedAt:number;
    outcome:'done'|'failed'|'stopped'|'interrupted'|'unknown'|null};
};
export type BotWorkResponse = {items:BotWorkItem[]};
const safeLabel = (label:unknown): label is string => typeof label==='string' && label.length>0 && label.length<=100 &&
  label.trim()===label && !/[\/\\\x00-\x1f\x7f]/.test(label) && label!=='.' && label!=='..';

/** Bounded, intentionally partial view. It returns no counts or pagination hints about filtered rows. */
export function createBotWorkService(deps:Inputs, store:Store, records:Records, ended:Ended) {
  async function context(principal:Principal|null,projectId:string) {
      if (!principal || principal.via || !deps.access) return err(forbidden('需要账号'));
      const actor = await loadActor(store.users,store.access,principal.user.id,'bot-work');
      if (!actor) return err(forbidden('需要账号'));
      const visible = await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(projectId)),'project.read');
      if (!visible.ok) return visible;
      const canSpawn=(await authorizeProject(deps.access,actor,visible.value,'agent.spawn')).ok;
      const canTask=(await authorizeProject(deps.access,actor,visible.value,'task.read')).ok;
      return ok({actor,project:visible.value,canSpawn,canTask,at:deps.now()});
  }
  type Context = {actor:NonNullable<Awaited<ReturnType<typeof loadActor>>>;project:NonNullable<Awaited<ReturnType<Inputs['projects']['byId']>>>;canSpawn:boolean;canTask:boolean;at:number};
  async function projectItem(ctx:Context,projectId:string,botId:string,id:string):Promise<BotWorkItem|null> {
        const {actor,project,canSpawn,canTask,at}=ctx;
        const session = await deps.sessions.byId(asSessionId(id));
        if (!session || session.botId!==botId) return null;
        let task:Awaited<ReturnType<Inputs['tasks']['byId']>> = null;
        if (session.taskId !== null) {
          task = await deps.tasks.byId(session.taskId);
          if (!task || task.projectId!==projectId || (session.originProjectId && session.originProjectId!==projectId)) return null;
        } else if (session.originProjectId!==projectId) return null;
        const binding = store.botConversations.bySession(id);
        if (binding && (binding.accountId!==actor.user.id || binding.projectId!==projectId || binding.botId!==botId ||
            binding.sessionId!==id || session.createdBy!==actor.user.id || session.taskId!==null || session.groupId)) return null;
        if (!(await authorizeSession(deps.access,actor,project,session,'session.read')).ok) return null;
        const groupRows = records.groups(id,projectId);
        if (groupRows.some(g=>g.projectId!==projectId) || (binding && groupRows.length>0)) return null;
        const row = records.latest(id);
        let latestDelivery:BotWorkItem['latestDelivery'] = null;
        if (row && typeof row.id==='string' && row.id && Number.isSafeInteger(row.seq) && row.seq>=0 &&
            Number.isFinite(row.createdAt) && Number.isFinite(row.updatedAt)) {
          const states:readonly string[] = ['queued','sending','delivered','undelivered','cancelled','held'];
          const state = states.includes(row.state) ? row.state as BotWorkDeliveryState : 'unknown';
          const end = row.seq>0 ? await ended.ended(id,row.id,row.seq) : null;
          const outcome = end && Number.isSafeInteger(end.seq) && end.seq>row.seq && typeof end.unknownOutcome==='boolean'
            ? end.unknownOutcome ? 'unknown' : (['done','failed','stopped','interrupted'].includes(end.outcome) ? end.outcome : 'unknown') : null;
          latestDelivery = {deliveryId:row.id,state,createdAt:row.createdAt,updatedAt:row.updatedAt,outcome};
        }
        let source:BotWorkItem['source'] = binding ? {kind:'direct',id} : session.taskId ? {kind:'task',id:session.taskId} : {kind:'session',id};
        if (task && canTask && safeLabel(task.title)) source.label=task.title;
        if (!binding && !session.taskId && groupRows.length===1 && groupRows[0]!.projectId===projectId) {
          const group = await store.groups.group(groupRows[0]!.groupId);
          // The existing group read use case authorizes project.read on the group's project.
          if (group?.projectId===projectId)
            source = {kind:'group',id:groupRows[0]!.groupId,...(safeLabel(group.name)?{label:group.name}:{})};
        }
        const artifacts = session.taskId && canTask
          ? records.artifacts(id,session.taskId).filter(a=>typeof a.id==='string' && !!a.id && safeLabel(a.label))
          : [];
        const pending:BotWorkItem['pending']=[];
        if (canSpawn && records.spawnPending(projectId,id,at)) pending.push('spawn');
        if ((await authorizeSession(deps.access,actor,project,session,'session.prompt')).ok && records.runtimePending(id,at)) pending.push('runtime');
        return {sessionId:id,source,artifacts,latestDelivery,pending};
  }
  return {
    async list(principal:Principal|null, projectId:string, botId:string) {
      const ctx=await context(principal,projectId); if (!ctx.ok) return ctx;
      const bot = await deps.bots.byId(botId);
      const grant = (await deps.bots.grantsOf(botId)).find(g=>g.projectId===projectId);
      if (!bot || bot.teamId !== (ctx.value.project.teamId ?? 'team_legacy') || !grant) return err(notFound('项目中没有这个 Bot'));
      const items:BotWorkItem[] = [];
      let preferred:BotWorkItem|undefined;
      for (const id of records.sessions(projectId,botId)) {
        const item=await projectItem(ctx.value,projectId,botId,id);
        if (!item) continue;
        if (items.length<30) items.push(item);
        if (!preferred && item.pending.length) preferred=item;
        if (items.length===30 && preferred) break;
      }
      // Match summary's first actionable session even when it falls outside the
      // recent 30; preserve recency for all remaining rows and expose no counts.
      if (preferred) {
        const at=items.findIndex(item=>item.sessionId===preferred!.sessionId);
        if (at>=0) items.splice(at,1);
        items.unshift(preferred);
        if (items.length>30) items.pop();
      }
      return ok({items} satisfies BotWorkResponse);
    },
    async summary(principal:Principal|null,projectId:string) {
      const ctx=await context(principal,projectId); if (!ctx.ok) return ctx;
      const chosen=new Map<string,{botId:string;sessionId:string;sourceKind:BotWorkItem['source']['kind'];state:BotWorkDeliveryState|null;outcome:NonNullable<BotWorkItem['latestDelivery']>['outcome'];pending:BotWorkItem['pending']}>();
      for (const {id,botId} of records.projectSessions(projectId)) {
        const prior=chosen.get(botId); if (prior?.pending.length) continue;
        const item=await projectItem(ctx.value,projectId,botId,id); if (!item || (prior && !item.pending.length)) continue;
        chosen.set(botId,{botId,sessionId:id,sourceKind:item.source.kind,state:item.latestDelivery?.state ?? null,outcome:item.latestDelivery?.outcome ?? null,pending:item.pending});
      }
      return ok({items:[...chosen.values()]});
    }
  };
}
export type BotWorkService = ReturnType<typeof createBotWorkService>;
