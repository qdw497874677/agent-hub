import type { Hono } from 'hono';
import { z } from 'zod';
import {
  AGENT_REF_MODEL_MAX,
  AGENT_REF_OPTION_KEY,
  AGENT_REF_OPTIONS_MAX,
  AGENT_REF_OPTION_VALUE_MAX,
  asProjectId,
  asSessionId,
  authorizeBot,
  authorizeProject,
  authorizeSession,
  err,
  invalid,
  notFound,
  ok,
  unavailable,
  PERSISTENT_AGENT_COLORS,
  PERSISTENT_AGENT_DESCRIPTION_MAX,
  PERSISTENT_AGENT_DISPLAY_NAME_MAX,
  principalOfSubject,
  projectOfSessionOrigin,
  type ApiToken,
  type Bot,
  type BotGrant,
  type BotId,
  type BotInput,
  type BotPatch,
  type ConnectorBinding,
  type ConnectorHub,
  type Deps,
  type DomainError,
  type GroupChat,
  type Principal,
  type ProjectId,
  type Result,
  type TriggerRun
} from '@agent-hub/domain';
import type { BotTriggerDto, BotTriggerRunDto, BotTriggersDto } from '@agent-hub/contract';
import type { SubjectOf } from './auth.ts';
import { botRecordDto } from './agent-ref-dto.ts';
import { fail } from './http-error.ts';

/** bot 凭据的只读来源（C1）：列表时一次查完项目的 bot 令牌，避免每个 bot 一次查询。 */
export interface BotTokenSource {
  listBotsByProject(projectId: ProjectId): Promise<readonly ApiToken[]>;
}

/** 路由只认这几个用例函数，装配由 main.ts 决定。 */
export interface BotsApi {
  listBots(actor: Principal | null, projectId: ProjectId): Promise<Result<readonly Bot[], DomainError>>;
  botGrants(actor: Principal | null, id: BotId): Promise<Result<readonly BotGrant[], DomainError>>;
  teamBots(actor: Principal | null, teamId: string): Promise<Result<readonly Bot[], DomainError>>;
  grantBot(actor: Principal | null, id: BotId, projectId: ProjectId, workspaceId: string | null): Promise<Result<BotGrant, DomainError>>;
  revokeBot(actor: Principal | null, id: BotId, projectId: ProjectId): Promise<Result<true, DomainError>>;
  getBot(actor: Principal | null, id: BotId): Promise<Result<Bot, DomainError>>;
  createBot(actor: Principal | null, projectId: ProjectId, input: BotInput): Promise<Result<Bot, DomainError>>;
  updateBot(actor: Principal | null, id: BotId, patch: BotPatch): Promise<Result<Bot, DomainError>>;
  removeBot(actor: Principal | null, id: BotId): Promise<Result<{ removed: true }, DomainError>>;
}

/**
 * 一等 bot 的 HTTP 外壳（C3a）：
 * - GET    /api/bots?projectId=…   列表
 * - POST   /api/bots               新建（name 即 @id，建好不改）
 * - GET    /api/bots/:idOrName     单条（`bot_` 开头按 id；否则按 ?projectId= + 名字）
 * - PATCH  /api/bots/:id           改显示名 / 颜色 / 职责 / 运行时 / 模型 / 复用（name 不可改；只认 id）
 * - DELETE /api/bots/:id           删除（只认 id；不拦群 / 会话引用；群聊的收尾由 /agents 那条路径负责）
 * - GET    /api/bots/:idOrName/triggers   这个 bot 的触发器 + 每个最近 5 条运行（C4）
 *
 * 鉴权在用例里做（读 project.read、写 project.share），这里只负责解析、身份与 DTO。
 * 老的 /api/projects/:id/agents 在 `bot-legacy-routes.ts`（旧路径别名，逐步下线），内部走同一套用例。
 *
 * C3c：列表 / 单条顺带回填 `token`（凭据摘要），形状与 `BotDto.token` 一致。
 * 凭据来源是可选的 `botTokens`；没接时一律 null，前端按「还没发过」显示。
 *
 * 触发器读面以选中项目为界；没接 hub / 读不出运行记录与「已核实的空列表」分开。
 */
const optionsBody = z
  .record(
    z.string().regex(AGENT_REF_OPTION_KEY, '选项键要小写字母开头，只含 a-z 0-9 _ . -'),
    z.union([z.string().max(AGENT_REF_OPTION_VALUE_MAX), z.boolean()])
  )
  .refine((value) => Object.keys(value).length <= AGENT_REF_OPTIONS_MAX, `启动选项最多 ${AGENT_REF_OPTIONS_MAX} 个`);

const fields = {
  displayName: z.string().max(PERSISTENT_AGENT_DISPLAY_NAME_MAX).optional(),
  color: z.enum(PERSISTENT_AGENT_COLORS).optional(),
  description: z.string().max(PERSISTENT_AGENT_DESCRIPTION_MAX).optional(),
  agentId: z.string().min(1).max(80),
  model: z.string().max(AGENT_REF_MODEL_MAX).optional(),
  reuse: z.enum(['sticky', 'per-trace', 'always-new']).optional(),
  options: optionsBody.optional()
};
const createBody = z.object({ projectId: z.string().min(1), name: z.string().min(1).max(40), ...fields });
const patchBody = z.object({ ...fields, agentId: fields.agentId.optional(), name: z.string().min(1).max(40).optional() });

// 这个是摘要，不是调试日志。reason/pausedReason 可能抄了外部异常（含 URL、参数或正文）；
// 只投影已知的内部文案，不能用连接器返回的任意字符串当摘要。
const safeReasons = new Set(['智能体正忙，等它这一轮结束', '上一条还在处理，排队等它结束',
  '上一次还没结束，本次跳过', '这一轮失败了', '这一轮被打断了']);
const runDto = (run: TriggerRun): BotTriggerRunDto => ({
  id: run.id, bindingId: run.bindingId, externalId: run.externalId, state: run.state,
  plannedAt: run.plannedAt, catchup: run.catchup, reason: run.reason && safeReasons.has(run.reason) ? run.reason : null, sessionId: run.sessionId,
  createdAt: run.createdAt, updatedAt: run.updatedAt
});

const triggerDto = (binding: ConnectorBinding, runs: readonly TriggerRun[]): BotTriggerDto => ({
  id: binding.id, connector: binding.connector, kind: binding.kind, name: binding.name, target: binding.target,
  ...(binding.targetKind === 'group' ? { targetKind: binding.targetKind, groupId: binding.groupId ?? null } : {}),
  projectId: binding.projectId, enabled: binding.enabled, pausedReason: binding.pausedReason ? '触发器已暂停' : null,
  consecutiveFailures: binding.consecutiveFailures, nextRunAt: binding.nextRunAt, mainSessionId: binding.mainSessionId,
  createdAt: binding.createdAt, updatedAt: binding.updatedAt, runs: runs.map(runDto)
});

export function installBotRoutes(
  app: Hono<any>,
  bots: BotsApi,
  subjectOf: SubjectOf,
  scope: { deps: Pick<Deps, 'bots' | 'projects' | 'tasks' | 'sessions' | 'workspaces' | 'workspaceGroups' | 'access'>; groups?: Pick<GroupChat, 'list'> },
  botTokens?: BotTokenSource,
  hub?: Pick<ConnectorHub, 'sources' | 'list' | 'runs'>
): void {
  const me = (c: Parameters<SubjectOf>[0]) => principalOfSubject(subjectOf(c));
  const needUser = { code: 'forbidden' as const, message: '要以账号身份管理 bot' };
  const issue = (e: z.ZodError) => {
    const first = e.issues[0];
    return first ? `${first.path.join('.')}: ${first.message}` : 'bot 格式不对';
  };
  // 一个 bot 同时只有一条有效凭据；按 bot 的 @id 匹配（与 /agents 的口径一致）。
  const tokenOf = (tokens: readonly ApiToken[], name: string) => {
    const token = tokens.find((row) => row.revokedAt === null && row.bot?.name === name);
    return token ? { id: token.id, prefix: token.prefix, createdAt: token.createdAt, lastUsedAt: token.lastUsedAt } : null;
  };
  const tokensOf = async (projectId: ProjectId) => (botTokens ? botTokens.listBotsByProject(projectId) : []);
  // bot 不再隶属单个项目：接口仍按「这条请求所在的项目」回填 projectId，缺省取第一条授权。
  const projectOf = async (actor: Principal, bot: Bot, explicit: string | undefined): Promise<ProjectId | null> => {
    if (explicit) return asProjectId(explicit);
    const grants = await bots.botGrants(actor, bot.id);
    return grants.ok ? (grants.value[0]?.projectId ?? null) : null;
  };
  const recordOf = async (actor: Principal, bot: Bot, explicit?: string) => {
    const projectId = await projectOf(actor, bot, explicit);
    return { ...botRecordDto(bot, projectId), token: projectId ? tokenOf(await tokensOf(projectId), bot.name) : null };
  };

  /**
   * 单条寻址：`bot_` 开头按 id；否则当名字，必须带 projectId（同名 bot 只在项目内唯一）。
   * 名字路径走 listBots（含旧 roles JSON 回落），所以迁移前后都能按名字找到。
   */
  const resolve = async (actor: Principal, idOrName: string, projectId: string | undefined): Promise<Result<Bot, DomainError>> => {
    if (idOrName.startsWith('bot_')) return bots.getBot(actor, idOrName as BotId);
    if (!projectId) return err(invalid('按名字找 bot 要带 projectId'));
    const list = await bots.listBots(actor, asProjectId(projectId));
    if (!list.ok) return list;
    const hit = list.value.find((bot) => bot.name === idOrName);
    return hit ? ok(hit) : err(notFound('没有这个 bot'));
  };

  app.get('/api/bots', async (c) => {
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const projectId = c.req.query('projectId')?.trim();
    if (!projectId) return fail(c, { code: 'invalid', message: '缺少 projectId' });
    const list = await bots.listBots(actor, asProjectId(projectId));
    if (!list.ok) return fail(c, list.error);
    // 一次查完这个项目的 bot 令牌，避免每个 bot 一次查询。
    const tokens = await tokensOf(asProjectId(projectId));
    return c.json({ bots: list.value.map((bot) => ({ ...botRecordDto(bot, projectId), token: tokenOf(tokens, bot.name) })) });
  });

  app.post('/api/bots', async (c) => {
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const parsed = createBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, { code: 'invalid', message: issue(parsed.error) });
    const { projectId, ...input } = parsed.data;
    const created = await bots.createBot(actor, asProjectId(projectId), input);
    return created.ok ? c.json({ ...botRecordDto(created.value, projectId), token: null }, 201) : fail(c, created.error);
  });

  app.get('/api/bots/:idOrName', async (c) => {
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const bot = await resolve(actor, c.req.param('idOrName'), c.req.query('projectId')?.trim());
    return bot.ok ? c.json(await recordOf(actor, bot.value, c.req.query('projectId')?.trim())) : fail(c, bot.error);
  });

  app.get('/api/bots/:idOrName/triggers', async (c) => {
    c.header('cache-control', 'no-store');
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const { deps } = scope;
    const idOrName = c.req.param('idOrName');
    const byId = idOrName.startsWith('bot_');
    const notInProject = notFound('项目中没有这个 Bot');
    try {
      if (!deps.access) return fail(c, unavailable('项目读取权限暂不可核实'));
      let project = c.req.query('projectId')?.trim();
      if (project === undefined) {
        if (!byId) return fail(c, invalid('按名字找 bot 要带 projectId'));
        // 旧客户端只带 id；只在落点唯一时兼容，不选第一条，不列出其它授权。
        const grants = await deps.bots.grantsOf(idOrName);
        if (grants.length === 1) project = grants[0]!.projectId;
      }
      if (!project) return fail(c, invalid('请指定当前项目 projectId'));
      const projectId = asProjectId(project);
      const allowed = await authorizeProject(deps.access, actor, await deps.projects.byId(projectId), 'project.read');
      if (!allowed.ok) return fail(c, allowed.error);
      // 不走包含旧 roles 回落/懒采用的管理用例。这里需要持久化实例及 grant，GET 不补授权。
      const teamId = allowed.value.teamId ?? 'team_legacy';
      const bot = byId ? await deps.bots.byId(idOrName) : await deps.bots.byName(teamId, idOrName);
      if (!bot || bot.teamId !== teamId || !authorizeBot(actor, bot).ok || !(await deps.bots.grantsOf(bot.id)).some(g => g.projectId === projectId))
        return fail(c, notInProject);
      if (!hub) return fail(c, unavailable('连接器未接入，无法读取触发记录'));
      const listed = await hub.list(actor, projectId, bot.name);
      if (!listed.ok) return fail(c, {code: listed.error.code, message: '无法读取项目触发器'});
      const sessionReads = new Map<string, boolean>();
      const visibleSession = async (id: string) => {
        if (sessionReads.has(id)) return sessionReads.get(id)!;
        const session = await deps.sessions.byId(asSessionId(id));
        const origin = session && await projectOfSessionOrigin(deps, session);
        if (!origin || !session) throw new Error('无法核实触发会话的来源');
        const visible = origin.id === projectId && (!session.botId || session.botId === bot.id)
          && (await authorizeSession(deps.access, actor, origin, session, 'session.read')).ok;
        sessionReads.set(id, visible);
        return visible;
      };
      const bindings: BotTriggerDto[] = [];
      let groupIds: Set<string> | undefined;
      for (const binding of listed.value) {
        if (binding.agentProjectId !== projectId || binding.agentName !== bot.name)
          return fail(c, unavailable('触发记录的实例归属不符'));
        if (binding.projectId !== null && binding.projectId !== projectId) continue;
        if (binding.targetKind === 'group') {
          if (!scope.groups || !binding.groupId) return fail(c, unavailable('无法核实触发的目标群'));
          if (!groupIds) {
            const groups = await scope.groups.list(actor, projectId);
            if (!groups.ok) return fail(c, {code: groups.error.code, message: '无法核实触发的目标群'});
            groupIds = new Set(groups.value.filter(g => g.projectId === projectId).map(g => g.id));
          }
          if (!groupIds.has(binding.groupId)) continue;
        }
        if (binding.mainSessionId && !(await visibleSession(binding.mainSessionId))) continue;
        const runs = await hub.runs(actor, binding.id, 5);
        if (!runs.ok) return fail(c, {code: runs.error.code, message: '无法读取触发器的运行记录'});
        if (runs.value.some(r => r.bindingId !== binding.id)) return fail(c, unavailable('运行记录的触发实例不符'));
        // 同一绑定的暂停原因等也可能来自该回合；不能只去掉一个 sessionId，还泄露它的运行摘要。
        if (!(await Promise.all(runs.value.map(r => !r.sessionId || visibleSession(r.sessionId)))).every(Boolean)) continue;
        bindings.push(triggerDto(binding, runs.value));
      }
      const sources = hub.sources().map((source) => ({ id: source.id, kinds: [...source.kinds] }));
      return c.json({ sources, bindings } satisfies BotTriggersDto);
    } catch {
      return fail(c, unavailable('暂时无法读取触发记录'));
    }
  });

  app.patch('/api/bots/:id', async (c) => {
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const parsed = patchBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, { code: 'invalid', message: issue(parsed.error) });
    const updated = await bots.updateBot(actor, c.req.param('id') as BotId, parsed.data);
    return updated.ok ? c.json(await recordOf(actor, updated.value, c.req.query('projectId')?.trim())) : fail(c, updated.error);
  });

  // 团队视角：bot 归团队，项目只是授权（#221 / bot-as-agent）。
  app.get('/api/bots/team/:teamId', async (c) => {
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const listed = await bots.teamBots(actor, c.req.param('teamId'));
    return listed.ok ? c.json({ bots: listed.value.map((bot) => botRecordDto(bot, null)) }) : fail(c, listed.error);
  });

  app.get('/api/bots/:id/grants', async (c) => {
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const grants = await bots.botGrants(actor, c.req.param('id') as BotId);
    return grants.ok ? c.json({ grants: grants.value }) : fail(c, grants.error);
  });

  app.put('/api/bots/:id/grants/:projectId', async (c) => {
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const body = await c.req.json().catch(() => ({}));
    const workspaceId = typeof body?.workspaceId === 'string' && body.workspaceId.trim() !== '' ? body.workspaceId.trim() : null;
    const granted = await bots.grantBot(actor, c.req.param('id') as BotId, asProjectId(c.req.param('projectId')), workspaceId);
    return granted.ok ? c.json({ ok: true, grant: granted.value }, 201) : fail(c, granted.error);
  });

  app.delete('/api/bots/:id/grants/:projectId', async (c) => {
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const revoked = await bots.revokeBot(actor, c.req.param('id') as BotId, asProjectId(c.req.param('projectId')));
    return revoked.ok ? c.json({ ok: true }) : fail(c, revoked.error);
  });

  app.delete('/api/bots/:id', async (c) => {
    const actor = me(c);
    if (!actor) return fail(c, needUser);
    const removed = await bots.removeBot(actor, c.req.param('id') as BotId);
    return removed.ok ? c.json({ ok: true }) : fail(c, removed.error);
  });
}
