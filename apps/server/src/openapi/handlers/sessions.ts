// sessions 能力的处理函数（从 app.ts 原样搬出；鉴权/限流/审计仍在 app.ts 的前导里）。
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { V1Runtime } from '../context.ts';
import { openapiOn, valid } from '../context.ts';
import type { Env } from '../context.ts';
import {
  applyStartExtras,
  checkStartExtras
} from '../../session-start-extras.ts';
import type {
  Session
} from '@agent-hub/domain';
import {
  asSessionId,
  asTaskId,
  asWorkspaceId,
  authorizeProject,
  authorizeSession,
  authorizeWorker,
  can,
  changeSessionOption,
  switchSessionModel,
  projectOfSession,
  projectOfSessionOrigin,
  defaultWorkspaceFor,
  deriveSessionUseCase,
  forbidden,
  forkSessionUseCase,
  interruptSessionUseCase,
  invalid,
  notFound,
  bootstrapCapabilitiesForSession,
  promptSessionUseCase,
  resolveDefaultAgent
} from '@agent-hub/domain';
import type { z } from 'zod';
import type {
  forkSessionRequest
} from '@agent-hub/contract';
import { fail } from '../../http-error.ts';
import {
  noteProvenance,
  recordSessionAction,
  refreshAuthors,
  sessionActivity
} from '../../session-activity.ts';
import {
  routes
} from '.././routes.ts';
import { workspaceForApiStart } from '../../session-workspace.ts';
import { boundedStart } from '../bounded-start.ts';
import type { apiStartRequest } from '../routes/sessions.ts';
import {
  isProjectableEntry,
  lastJournalSeq,
  projectEvents
} from '.././projection.ts';

/**
 * 对外会话对象统一补 handle：和 session_peers 同源，读消息总线的有效短名
 * （显式设置的，或默认 <agentId>-<id 尾 4 位>）。只有没接消息总线时才为 null。
 */
const withHandle = async (rt: V1Runtime, session: Session) => ({
  ...session,
  handle: rt.messaging ? await rt.messaging.bus.handleOf(session) : null
});

// Validation strips unknown properties; inspect the original body so an unsupported
// explicit model choice can never silently dispatch under another model.
const hasOwn = (value: unknown, key: string): boolean =>
  typeof value === 'object' && value !== null && Object.prototype.hasOwnProperty.call(value, key);

/** installSessionsStart：注册顺序与拆分前一致（Hono 的路由匹配顺序敏感）。 */
export function installSessionsStart(app: OpenAPIHono<Env>, rt: V1Runtime): void {
  const on = openapiOn(app);
  /** repoId 只用来挑工作目录，不往 derive 里传。 */
  const withoutRepo = <T extends { repoId?: string }>(value: T): Omit<T, 'repoId'> => {
    const { repoId: _repoId, ...rest } = value;
    return rest;
  };
  on(routes.startSession, async (c) => {
    const actor = rt.principal(c);
    if (!can(actor, 'session.create')) return fail(c, forbidden('令牌没有 sessions:write'));
    const raw = await c.req.json();
    if (hasOwn(raw?.firstPrompt, 'modelSelection')) return fail(c, invalid('公开 API 不支持 firstPrompt.modelSelection'));
    const { placement, handle, linkWith, ...input } = valid<z.output<typeof apiStartRequest>>(c, 'json');
    if (placement === 'bounded_v1') {
      const started = await boundedStart(rt, actor, await c.req.json());
      if (!started.ok) return fail(c, started.error);
      await recordSessionAction(rt.deps, rt.activity, c, actor, 'session.start', started.value.id, '');
      await noteProvenance(rt.deps, rt.activity, c, actor, started.value, 'api');
      return c.json(await withHandle(rt, started.value), 201);
    }
    const extras = { handle, linkWith };
    const linkIds = await checkStartExtras(rt.deps, rt.messaging?.messages, input.taskId, extras, actor);
    if (!linkIds.ok) return fail(c, linkIds.error);
    const placed = await workspaceForApiStart(
      rt.deps,
      { ...input, ...(input.workspaceMode === undefined ? {} : { mode: input.workspaceMode }) },
      actor
    );
    if (!placed.ok) return fail(c, placed.error);
    // model 省略或空串：按默认 Agent 层级解析（任务默认 > 项目默认 > 团队运行时默认）；
    // 显式传的 model 不动。没有可解析的默认就明确 400，不写死某个模型名。
    let model = input.model ?? '';
    const task = input.taskId ? await rt.deps.tasks.byId(asTaskId(input.taskId)) : null;
    if (!model) {
      if (!task) return fail(c, notFound('任务不存在'));
      const project = await rt.deps.projects.byId(task.projectId);
      if (!project) return fail(c, notFound('项目不存在'));
      const resolved = await resolveDefaultAgent(rt.deps, { project, task, explicit: { runtime: input.agentId } });
      model = resolved.effective.model;
      if (!model) {
        // 令牌打本机这类授权拒绝要盖过「没有默认模型」（与 deriveSessionUseCase 里的 authorizeWorker 同一条规则）。
        const workers = await rt.deps.gateway.status();
        const chosen = placed.value ? await rt.deps.workspaces.byId(asWorkspaceId(placed.value)) : await defaultWorkspaceFor(rt.deps, project.id);
        if (chosen) {
          const homeWorker = chosen.workerId ?? workers.find((worker) => worker.origin === 'local')?.workerId ?? null;
          if (homeWorker !== null) {
            const early = await authorizeWorker(rt.deps.access, actor, homeWorker);
            if (!early.ok) return fail(c, early.error);
          }
        }
        return fail(c, invalid('没有可解析的默认模型：先在任务或项目里设置默认 Agent，或显式传 model'));
      }
    }
    const allowed = await rt.providers?.checkModel(actor, model, input.taskId);
    if (allowed && !allowed.ok) return fail(c, allowed.error);
    // 会话声明 requires 时先引导：项目未配置则按能力自动启用配套内置资产；没有就绪机器且没在装，
    // 挑一台能装的发安装任务（尽力而为，不拦派生；派生因缺能力失败时把安装任务写进报错）。
    const bootstrap = await bootstrapCapabilitiesForSession(rt.assetReview, rt.components, actor, {
      projectId: task?.projectId ?? null,
      requires: input.requires
    });
    const result = await deriveSessionUseCase(rt.deps, {
      ...withoutRepo(input),
      model,
      ...(placed.value ? { workspaceId: placed.value } : {}),
      actor,
      ...(allowed?.ok && allowed.value ? { hubProtocol: allowed.value } : {})
    });
    if (result.ok) {
      await recordSessionAction(rt.deps, rt.activity, c, actor, 'session.start', result.value.id, '');
      await noteProvenance(rt.deps, rt.activity, c, actor, result.value, 'api');
      await applyStartExtras(rt.deps, rt.messaging?.bus, result.value, extras, linkIds.value, actor.user.id);
      // handle 要在 applyStartExtras 之后读：本次请求设的短名这时才落库。
      return c.json(await withHandle(rt, result.value), 201);
    }
    if (bootstrap.install) {
      const { code, message } = result.error;
      return fail(c, { code, message: `${message}；已在 ${bootstrap.install.workerId} 上开始安装组件（任务 ${bootstrap.install.jobId}）：用 capability_status 查进度，装好后重试` });
    }
    return fail(c, result.error);
  });
}

/** installSessions：注册顺序与拆分前一致（Hono 的路由匹配顺序敏感）。 */
export function installSessions(app: OpenAPIHono<Env>, rt: V1Runtime): void {
  const on = openapiOn(app);
  on(routes.forkSession, async (c) => {
    const actor = rt.principal(c);
    if (!can(actor, 'session.create')) return fail(c, forbidden('令牌没有 sessions:write'));
    const input = valid<z.output<typeof forkSessionRequest>>(c, 'json');
    const result = await forkSessionUseCase(rt.deps, { ...input, actor });
    if (result.ok) {
      await recordSessionAction(rt.deps, rt.activity, c, actor, 'session.fork', result.value.id, `从 ${input.sessionId} 分叉`);
      await recordSessionAction(rt.deps, rt.activity, c, actor, 'session.fork', input.sessionId, `分叉出 ${result.value.id}`);
      await noteProvenance(rt.deps, rt.activity, c, actor, result.value, 'fork');
    }
    return result.ok ? c.json(result.value, 201) : fail(c, result.error);
  });
  on(routes.getSession, async (c) => {
    const id = asSessionId(c.req.param('sessionId') ?? '');
    const session = await rt.deps.sessions.byId(id);
    if (!session) return fail(c, notFound('会话不存在'));
    const query = valid<{ waitSec?: number }>(c, 'query');
    if (session.status === 'running') {
      const limited = await rt.waitUntil(c, query.waitSec, async () => (await rt.deps.sessions.byId(id))?.status !== 'running');
      if (limited) return limited;
    }
    const latest = (await rt.deps.sessions.byId(id)) ?? session;
    return c.json(await withHandle(rt, latest));
  });
  on(routes.prompt, async (c) => {
    const actor = rt.principal(c);
    if (hasOwn(await c.req.json(), 'modelSelection')) return fail(c, invalid('公开 API 不支持 modelSelection'));
    const input = valid<{ text: string; attachments?: never; clientMessageId?: string }>(c, 'json');
    const result = await promptSessionUseCase(rt.deps, {
      sessionId: c.req.param('sessionId') ?? '',
      text: input.text,
      attachments: input.attachments,
      promptActor: actor.via ? 'token' : 'account',
      ...(input.clientMessageId === undefined ? {} : { clientMessageId: input.clientMessageId }),
      author: { id: actor.user.id, name: actor.user.displayName, via: actor.via?.name }
    });
    return result.ok
      ? c.json({ ok: true, ...result.value }, 202)
      : fail(c, result.error);
  });
  on(routes.setSessionModel, async (c) => {
    const sessionId = c.req.param('sessionId') ?? '';
    const input = valid<{ model: string }>(c, 'json');
    const current = await rt.deps.sessions.byId(asSessionId(sessionId));
    if (!current) return fail(c, notFound('会话不存在'));
    // 与界面同一条路：跨提供商要停进程重起（switchSessionModel），同提供商只改选项。
    if (rt.providers?.crossesProviders(current.model, input.model) === true) {
      const teamId = (await projectOfSession(rt.deps, current))?.teamId ?? null;
      const allowed = await rt.providers.modelSwitchable(rt.principal(c), input.model, teamId);
      if (!allowed.ok) return fail(c, allowed.error);
      const switched = await switchSessionModel(rt.deps, { sessionId, model: input.model });
      if (!switched.ok) return fail(c, switched.error);
      await rt.waitOptions?.(sessionId);
      return c.json(switched.value);
    }
    if (rt.providers) {
      const allowed = rt.providers.optionAllowed(current.model, 'model', input.model);
      if (!allowed.ok) return fail(c, allowed.error);
    }
    const changed = await changeSessionOption(rt.deps, { sessionId, id: 'model', value: input.model });
    if (!changed.ok) return fail(c, changed.error);
    await rt.waitOptions?.(sessionId);
    return c.json((await rt.deps.sessions.byId(asSessionId(sessionId))) ?? changed.value);
  });
  on(routes.interrupt, async (c) => {
    const sessionId = c.req.param('sessionId') ?? '';
    const result = await interruptSessionUseCase(rt.deps, sessionId);
    if (result.ok) await recordSessionAction(rt.deps, rt.activity, c, rt.principal(c), 'session.interrupt', sessionId, '');
    return result.ok ? c.json({ ok: true }) : fail(c, result.error);
  });
  on(routes.changeOption, async (c) => {
    const sessionId = c.req.param('sessionId') ?? '';
    const input = valid<{ optionId: string; value: string }>(c, 'json');
    const current = await rt.deps.sessions.byId(asSessionId(sessionId));
    if (
      current !== null &&
      input.optionId === 'model' &&
      rt.providers?.crossesProviders(current.model, input.value) === true
    ) {
      const teamId = (await projectOfSession(rt.deps, current))?.teamId ?? null;
      const allowed = await rt.providers.modelSwitchable(rt.principal(c), input.value, teamId);
      if (!allowed.ok) return fail(c, allowed.error);
      const switched = await switchSessionModel(rt.deps, { sessionId, model: input.value });
      if (!switched.ok) return fail(c, switched.error);
      await rt.waitOptions?.(sessionId);
      return c.json(switched.value);
    }
    if (rt.providers) {
      const allowed = rt.providers.optionAllowed(current?.model ?? '', input.optionId, input.value);
      if (!allowed.ok) return fail(c, allowed.error);
    }
    const changed = await changeSessionOption(rt.deps, { sessionId, id: input.optionId, value: input.value });
    if (!changed.ok) return fail(c, changed.error);
    await rt.waitOptions?.(sessionId);
    return c.json((await rt.deps.sessions.byId(asSessionId(sessionId))) ?? changed.value);
  });
  const keepEvents = (entries: Awaited<ReturnType<typeof rt.deps.sessions.eventsAfter>>, sinceTurn: number | undefined) =>
    sinceTurn === undefined ? entries : entries.filter((entry) => entry.turn !== undefined && entry.turn >= sinceTurn);
  on(routes.events, async (c) => {
    const actor = rt.principal(c);
    const sessionId = asSessionId(c.req.param('sessionId') ?? '');
    const target = await rt.deps.sessions.byId(sessionId);
    if (!target) return fail(c, notFound('会话不存在'));
    // #243：容器会话没有任务，按不可变来源项目判 session.read。
    const project = await projectOfSessionOrigin(rt.deps, target);
    const allowed = await authorizeProject(rt.deps.access, actor, project, 'session.read');
    if (!allowed.ok) return fail(c, allowed.error);
    const query = valid<{ after?: number; sinceTurn?: number; waitSec?: number }>(c, 'query');
    const after = query.after ?? 0;
    let scanned = await rt.deps.sessions.eventsAfter(sessionId, after);
    let entries = keepEvents(scanned, query.sinceTurn);
    // 长轮询等「可投影」的事件：prompt/thinking 等不会被投影的条目不能结束等待，也不能把 nextAfter 卡住。
    if (!entries.some(isProjectableEntry) && query.waitSec) {
      const limited = await rt.waitUntil(c, query.waitSec, async () => {
        scanned = await rt.deps.sessions.eventsAfter(sessionId, after);
        return keepEvents(scanned, query.sinceTurn).some(isProjectableEntry);
      });
      if (limited) return limited;
      // LOW5：客户端已断开就不再打库收尾——连接都关了，这次扫描没人读。
      if (!c.req.raw.signal.aborted) {
        scanned = await rt.deps.sessions.eventsAfter(sessionId, after);
        entries = keepEvents(scanned, query.sinceTurn);
      }
    }
    const kept = await refreshAuthors(rt.activity, entries);
    const payload = projectEvents(kept, after, lastJournalSeq(scanned, after));
    return c.json(payload);
  });
}

/** installSessionsLive：注册顺序与拆分前一致（Hono 的路由匹配顺序敏感）。 */
export function installSessionsLive(app: OpenAPIHono<Env>, rt: V1Runtime): void {
  const on = openapiOn(app);
  on(routes.activity, async (c) => {
    const actor = rt.principal(c);
    const sessionId = asSessionId(c.req.param('sessionId') ?? '');
    const session = await rt.deps.sessions.byId(sessionId);
    if (!session) return fail(c, notFound('会话不存在'));
    if (rt.deps.access) {
      const allowed = await authorizeSession(rt.deps.access, actor, await projectOfSessionOrigin(rt.deps, session), session, 'session.read');
      if (!allowed.ok) return fail(c, allowed.error);
    }
    return c.json(rt.activity ? await sessionActivity(rt.activity, sessionId) : []);
  });
  // External streams previously emitted raw, potentially uncommitted events. Fail closed until
  // replay and live delivery can share projection and continuous authorization checks.
  on(routes.stream, (c) => c.json({ error: { code: 'external_stream_disabled', message: '外部事件流暂不可用；请用 GET /openapi/v1/sessions/{sessionId}/events?after=<seq>&waitSec=50 长轮询，并以 nextAfter 续读。' } }, 503));
}
