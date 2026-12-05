import type { Principal } from '../account.ts';
import { validateAgentRef } from '../agent-ref.ts';
import { botIdFrom, type PersistentAgent, type PersistentAgentDefinition, type BotId } from '../bot.ts';
import { forbidden, invalid, notFound, type DomainError } from '../errors.ts';
import type { ProjectId } from '../ids.ts';
import { configProblem, isPersistentAgentName, type MessagingConfig, type RoleReuse } from '../messaging.ts';
import type { RuntimeOption } from '../option.ts';
import type { MessageStore } from '../ports/message-store.ts';
import type { ConnectorStore } from '../ports/connector-store.ts';
import type { ContextSettingsStore } from '../ports/context-settings.ts';
import { err, ok, type Result } from '../result.ts';
import { authorizeProject, type AccessPolicy } from './authorization.ts';
import { botContextSettingKeys } from './context.ts';
import type { PersistentAgentGrant } from '../bot-grant.ts';
import type { Deps } from './deps.ts';

/**
 * 一等 bot（C3a）：团队级实体 + 项目授权（bot 不隶属项目）。
 *
 * - 读某个项目的 bot：要 `project.read`，返回「已授权到该项目」的那些；
 * - 建 / 改 / 删：要求同一个团队（团队管理员或成员；见 `authorizeBot`）；
 * - 授权 / 撤销：要目标项目的 `project.share`（项目管理员邀请 bot 进项目）；
 * - `name` 是 @id，建好不改：地址、群成员、spawn 记录、连接器都按它引用；
 * - 删除只删 bot 行与授权，群里/会话里的引用由调用方 detach（沿用今天的收尾方式）。
 */
export interface BotInput {
  readonly name: string;
  readonly displayName?: string;
  readonly color?: string;
  readonly description?: string;
  readonly agentId: string;
  readonly model?: string;
  readonly reuse?: RoleReuse;
  readonly options?: Readonly<Record<string, string | boolean>>;
}

/** PATCH：除 name 外的字段；带上不同的 name 会被拒（建好不改）。 */
export type BotPatch = Partial<Omit<BotInput, 'name'>> & { readonly name?: string };

/** 回落到旧 roles JSON 只需要这两个端口。 */
export interface BotReadDeps extends Pick<Deps, 'bots'> {
  readonly messages: Pick<MessageStore, 'config'>;
}

export interface BotsDeps extends BotReadDeps, Pick<Deps, 'projects' | 'sessions' | 'now' | 'workspaces'> {
  readonly policy?: AccessPolicy;
  /** 删除 bot 时顺手清掉的连接器 binding；不给 = 不处理连接器。 */
  readonly connectors?: Pick<ConnectorStore, 'bindingsOf' | 'deleteBinding'>;
  /** 删除 bot / 撤销授权时清掉它的上下文设置；不给 = 保留（老调用方行为不变）。 */
  readonly contextSettings?: Pick<ContextSettingsStore, 'set'>;
  /** 撤销项目授权时把它从该项目的群里移出；不给 = 只撤授权。 */
  readonly detach?: (actor: Principal, projectId: ProjectId, name: string) => Promise<unknown>;
}

const isBotNameProblem = (name: string): string | null =>
  isPersistentAgentName(name) ? null : '@id 只能用小写字母、数字、- 和 _，字母或数字开头（最多 40 个字符）';

/** 输入的扁平形状（HTTP body 保持 agentId/model/options）→ bot 定义。 */
function definitionOf(input: {
  readonly name: string;
  readonly displayName?: string;
  readonly color?: string;
  readonly description: string;
  readonly agentId: string;
  readonly model: string;
  readonly reuse: RoleReuse;
  readonly options?: Readonly<Record<string, string | boolean>>;
}): PersistentAgentDefinition {
  const displayName = input.displayName?.trim();
  return {
    name: input.name.trim(),
    ...(displayName ? { displayName } : {}),
    ...(input.color ? { color: input.color } : {}),
    description: input.description,
    ref: {
      runtime: (input.agentId ?? '').trim(),
      model: (input.model ?? '').trim(),
      options: { ...(input.options ?? {}) }
    },
    reuse: input.reuse
  };
}

function shapeProblem(bot: PersistentAgentDefinition): string | null {
  return configProblem({ roles: [bot], limits: {} });
}

/**
 * 这个项目里该 agent 上报过的可调项（按 id 去重，取自各会话的 `optionSpec`）。
 * agent 的静态 descriptor 只带 models，选项清单要等会话握手后才有，所以只能从已有会话里学。
 */
async function observedOptions(deps: Pick<Deps, 'sessions'>, projectId: ProjectId, agentId: string): Promise<readonly RuntimeOption[]> {
  const seen = new Map<string, RuntimeOption>();
  for (const session of await deps.sessions.listByProject(projectId)) {
    if (session.agentId !== agentId) continue;
    for (const option of session.optionSpec) if (!seen.has(option.id)) seen.set(option.id, option);
  }
  return [...seen.values()];
}

/** 拿这个 agent 上报过的可调项再校一遍 ref；runtime 为空时交给 configProblem 报更好懂的错。 */
async function refProblem(deps: Pick<Deps, 'sessions'>, projectId: ProjectId, bot: PersistentAgentDefinition): Promise<string | null> {
  if (bot.ref.runtime === '') return null;
  const checked = validateAgentRef(bot.ref, await observedOptions(deps, projectId, bot.ref.runtime));
  return checked.ok ? null : checked.error.message;
}

/** 同一个 (projectId, name) 在迁移前后必须得到同一个 id，所以这里只用 name 作 seed。 */
const idFor = (projectId: ProjectId, name: string): BotId => botIdFrom(`${projectId}\0${name}`);

/** 旧 roles JSON → PersistentAgent。id 由 (projectId, name) 决定，迁移/C3b 落库时用同一个 seed。 */
export function botsFromLegacy(config: MessagingConfig | null, projectId: ProjectId, teamId: string): readonly PersistentAgent[] {
  if (!config || config.roles.length === 0) return [];
  return config.roles.map((role) => ({
    ...role,
    id: idFor(projectId, role.name),
    teamId,
    createdAt: config.updatedAt,
    updatedAt: config.updatedAt
  }));
}

export async function legacyBots(deps: BotReadDeps & Pick<Deps, 'projects'>, projectId: ProjectId): Promise<readonly PersistentAgent[]> {
  const project = await deps.projects.byId(projectId);
  return botsFromLegacy(await deps.messages.config(projectId), projectId, project?.teamId ?? 'team_legacy');
}

/**
 * 读 bot 列表：bots 表为空时回落到旧的 roles JSON（只读、不写回）。
 *
 * ⚠ 过渡期兼容（C3b 迁移前）：部署顺序是「先上新代码、再迁移数据」，所以表为空时必须
 * 还能看见旧 bot。迁移脚本跑完后这段可以删掉；回落映射只在 `legacyBots()` 一处。
 */
export async function ensureBots(deps: BotReadDeps & Pick<Deps, 'projects'>, projectId: ProjectId): Promise<readonly PersistentAgent[]> {
  const stored = await deps.bots.listForProject(projectId);
  if (stored.length > 0) return stored;
  return legacyBots(deps, projectId);
}

/**
 * 改动前先把旧 roles JSON 落进 bots 表，避免「新建一条 → 表不再为空 → 旧 bot 从列表里消失」。
 * 只在表为空时有动作，是迁移前的懒补写；C3b 正式迁移后不会再有旧数据。
 */
async function adoptBots(deps: BotReadDeps & Pick<Deps, 'projects' | 'now'>, projectId: ProjectId): Promise<void> {
  const stored = await deps.bots.listForProject(projectId);
  if (stored.length > 0) return;
  for (const bot of await legacyBots(deps, projectId)) {
    await deps.bots.save(bot);
    await deps.bots.grant({ botId: bot.id, projectId, workspaceId: null, createdAt: deps.now(), createdBy: null });
  }
}

const authorize = async (deps: BotsDeps, actor: Principal | null, projectId: ProjectId, permission: 'project.read' | 'project.share') =>
  authorizeProject(deps.policy, actor, await deps.projects.byId(projectId), permission);

export async function listBotsUseCase(deps: BotsDeps, actor: Principal | null, projectId: ProjectId): Promise<Result<readonly PersistentAgent[], DomainError>> {
  const project = await authorize(deps, actor, projectId, 'project.read');
  if (!project.ok) return project;
  return ok(await ensureBots(deps, projectId));
}

export async function createBotUseCase(deps: BotsDeps, actor: Principal | null, projectId: ProjectId, input: BotInput): Promise<Result<PersistentAgent, DomainError>> {
  const project = await authorize(deps, actor, projectId, 'project.share');
  if (!project.ok) return project;
  const teamId = project.value.teamId ?? 'team_legacy';
  const name = String(input.name ?? '').trim();
  const nameProblem = isBotNameProblem(name);
  if (nameProblem) return err(invalid(nameProblem));
  const existing = await deps.bots.listByTeam(teamId);
  if (existing.some((bot) => bot.name === name)) return err(invalid(`@${name} 已经有了，换一个 @id`));
  const definition = definitionOf({
    name,
    displayName: input.displayName,
    color: input.color,
    description: input.description ?? '',
    agentId: input.agentId,
    model: input.model ?? '',
    reuse: input.reuse ?? 'sticky',
    ...(input.options !== undefined ? { options: input.options } : {})
  });
  const problem = shapeProblem(definition);
  if (problem) return err(invalid(problem));
  const specProblem = await refProblem(deps, projectId, definition);
  if (specProblem) return err(invalid(`bot ${name} 的${specProblem}`));
  const now = deps.now();
  // id 只由 (projectId, name) 决定：迁移脚本按同一 seed 生成，重建/重跑都不会换 id。
  const bot: PersistentAgent = { ...definition, id: idFor(projectId, name), teamId, createdAt: now, updatedAt: now };
  // 先补写旧数据，再插新 bot，避免旧 bot 被挡住。
  await adoptBots(deps, projectId);
  await deps.bots.save(bot);
  // 在这个项目里建 = 顺带授权到该项目；以后可以在其它项目里另行授权。
  await deps.bots.grant({ botId: bot.id, projectId, workspaceId: null, createdAt: now, createdBy: actor?.user.id ?? null });
  return ok(bot);
}

/**
 * 按 id 找 bot。bots 表里没有时，在旧 roles JSON 的回落里按确定的 id 找，
 * 查找保持只读；需要写入的操作在授权后才补写旧项目。
 */
async function findBot(deps: BotsDeps, id: BotId): Promise<{ bot: PersistentAgent; legacyProjectId?: ProjectId } | null> {
  const direct = await deps.bots.byId(id);
  if (direct) return { bot: direct };
  for (const project of await deps.projects.list()) {
    const fallback = await legacyBots(deps, project.id);
    const bot = fallback.find((candidate) => candidate.id === id);
    if (bot) return { bot, legacyProjectId: project.id };
  }
  return null;
}

export async function getBotUseCase(deps: BotsDeps, actor: Principal | null, id: BotId): Promise<Result<PersistentAgent, DomainError>> {
  const found = await findBot(deps, id);
  if (!found) return err(notFound('没有这个 bot'));
  const current = found.bot;
  const allowed = authorizeBot(actor, current);
  if (!allowed.ok) return allowed;
  return ok(current);
}

/**
 * bot 的团队级操作：同一个团队才能看 / 改 / 删，团队角色和集群管理员身份都不能跨团队。
 * 授权到项目另有 `project.share` 检查（见 `grantBotUseCase`）。
 */
export function authorizeBot(actor: Principal | null, bot: PersistentAgent): Result<true, DomainError> {
  if (!actor) return err(forbidden('要以账号身份管理 bot'));
  const teamId = actor.user.teamId ?? '';
  if (teamId !== '' && teamId === bot.teamId) return ok(true);
  return err(forbidden('这个 bot 属于别的团队'));
}

export async function updateBotUseCase(deps: BotsDeps, actor: Principal | null, id: BotId, patch: BotPatch): Promise<Result<PersistentAgent, DomainError>> {
  const found = await findBot(deps, id);
  if (!found) return err(notFound('没有这个 bot'));
  const current = found.bot;
  const allowed = authorizeBot(actor, current);
  if (!allowed.ok) return allowed;
  if (patch.name !== undefined && patch.name.trim() !== current.name) return err(invalid('bot 的名字建好就不能改'));
  // 模型与启动选项属于运行时；只在实际换运行时时清除未显式提供的旧值。
  const runtimeChanged = patch.agentId !== undefined && patch.agentId.trim() !== current.ref.runtime;
  const definition = definitionOf({
    name: current.name,
    displayName: patch.displayName !== undefined ? patch.displayName : current.displayName,
    color: patch.color !== undefined ? patch.color : current.color,
    description: patch.description !== undefined ? patch.description : current.description,
    agentId: patch.agentId ?? current.ref.runtime,
    model: patch.model ?? (runtimeChanged ? '' : current.ref.model),
    reuse: patch.reuse ?? current.reuse,
    options: patch.options ?? (runtimeChanged ? {} : current.ref.options)
  });
  const problem = shapeProblem(definition);
  if (problem) return err(invalid(problem));
  // 启动选项的可调项只能从「这个 agent 在本团队已授权项目里跑过的会话」学到；
  // 还没授权到任何项目时无从校验，先放过（第一次进项目时再由会话握手校准）。
  const grants = await deps.bots.grantsOf(current.id);
  const sample = grants[0]?.projectId ?? found.legacyProjectId;
  const specProblem = sample === undefined ? null : await refProblem(deps, sample, definition);
  if (specProblem) return err(invalid(`bot ${current.name} 的${specProblem}`));
  if (found.legacyProjectId) await adoptBots(deps, found.legacyProjectId);
  const next: PersistentAgent = { ...current, ...definition, updatedAt: deps.now() };
  await deps.bots.save(next);
  return ok(next);
}

export async function removeBotUseCase(
  deps: BotsDeps,
  actor: Principal | null,
  id: BotId,
  /** 迁移前的老 bot 可能一条授权都没有：由调用方给出它当前所在的项目，收尾才找得到引用。 */
  fallbackProjectId?: ProjectId
): Promise<Result<{ removed: true }, DomainError>> {
  const found = await findBot(deps, id);
  if (!found) return err(notFound('没有这个 bot'));
  const current = found.bot;
  const allowed = authorizeBot(actor, current);
  if (!allowed.ok) return allowed;
  if (found.legacyProjectId) await adoptBots(deps, found.legacyProjectId);
  const grants = await deps.bots.grantsOf(current.id);
  const projects = grants.length > 0 ? grants.map((grant) => grant.projectId) : fallbackProjectId ? [fallbackProjectId] : [];
  // 仓储同时移除团队 Bot 和授权；保留会话历史，群成员等引用另行收尾。
  await deps.bots.remove(current.id);
  // #221 步骤 4：@id 建好不能改，按 (项目, name) 就能找全剩下的名字引用。
  // 被删的 bot 不该继续触发连接器，也不该留上下文设置（重建同名 bot 用的是同一个确定 id，
  // 所以这里清掉的只是旧配置，不会让新 bot 串数据）。
  for (const projectId of projects) {
    const bindings = await deps.connectors?.bindingsOf(projectId, current.name);
    for (const binding of bindings ?? []) await deps.connectors?.deleteBinding(binding.id);
    for (const key of botContextSettingKeys(projectId, current.name)) {
      await deps.contextSettings?.set(key, null);
    }
  }
  return ok({ removed: true });
}

/** 团队里的全部 bot（管理页用）。 */
export async function listTeamBotsUseCase(deps: BotsDeps, actor: Principal | null, teamId: string): Promise<Result<readonly PersistentAgent[], DomainError>> {
  if (!actor) return err(forbidden('要以账号身份查看 bot'));
  if (!actor.user.teamId || actor.user.teamId !== teamId) return err(forbidden('只能查看本团队的 bot'));
  return ok(await deps.bots.listByTeam(teamId));
}

/**
 * 把一个 bot 授权到项目（项目管理员邀请 bot 进项目）。
 * 只能授权到 bot 所属团队的项目；workspaceId 可选，作为它在这个项目里的默认落点。
 */
export async function grantBotUseCase(
  deps: BotsDeps,
  actor: Principal | null,
  botId: BotId,
  projectId: ProjectId,
  workspaceId: string | null = null
): Promise<Result<PersistentAgentGrant, DomainError>> {
  const found = await findBot(deps, botId);
  if (!found) return err(notFound('没有这个 bot'));
  const bot = found.bot;
  const project = await authorize(deps, actor, projectId, 'project.share');
  if (!project.ok) return project;
  if ((project.value.teamId ?? 'team_legacy') !== bot.teamId) return err(invalid('bot 和项目不在同一个团队'));
  if (workspaceId !== null) {
    const workspace = await deps.workspaces.byId(workspaceId as never);
    if (!workspace || workspace.projectId !== projectId) return err(invalid('这个工作空间不属于该项目'));
  }
  if (found.legacyProjectId) await adoptBots(deps, found.legacyProjectId);
  const grant: PersistentAgentGrant = {
    botId: bot.id,
    projectId,
    workspaceId: workspaceId === null ? null : (workspaceId as never),
    createdAt: deps.now(),
    createdBy: actor?.user.id ?? null
  };
  await deps.bots.grant(grant);
  return ok(grant);
}

/** 撤销授权：只删授权行，不 detach（群/连接器由路由层的收尾逻辑处理）。 */
export async function revokeBotUseCase(
  deps: BotsDeps,
  actor: Principal | null,
  botId: BotId,
  projectId: ProjectId
): Promise<Result<true, DomainError>> {
  const found = await findBot(deps, botId);
  if (!found) return err(notFound('没有这个 bot'));
  const bot = found.bot;
  const project = await authorize(deps, actor, projectId, 'project.share');
  if (!project.ok) return project;
  if ((project.value.teamId ?? 'team_legacy') !== bot.teamId) return err(invalid('bot 和项目不在同一个团队'));
  const exists = found.legacyProjectId === projectId || (await deps.bots.grantsOf(bot.id)).some((grant) => grant.projectId === projectId);
  if (!exists) return ok(true);
  if (found.legacyProjectId) await adoptBots(deps, found.legacyProjectId);
  await deps.bots.revoke(bot.id, projectId);
  // 撤销授权 = 这个 bot 不再属于该项目：从群里移出、停掉连接器、清掉项目内上下文。
  if (actor) await deps.detach?.(actor, projectId, bot.name);
  for (const binding of (await deps.connectors?.bindingsOf(projectId, bot.name)) ?? []) {
    await deps.connectors?.deleteBinding(binding.id);
  }
  for (const key of botContextSettingKeys(projectId, bot.name)) {
    await deps.contextSettings?.set(key, null);
  }
  return ok(true);
}

export async function botGrantsUseCase(deps: BotsDeps, actor: Principal | null, botId: BotId): Promise<Result<readonly PersistentAgentGrant[], DomainError>> {
  const found = await findBot(deps, botId);
  if (!found) return err(notFound('没有这个 bot'));
  const bot = found.bot;
  const allowed = authorizeBot(actor, bot);
  if (!allowed.ok) return allowed;
  return ok(await deps.bots.grantsOf(bot.id));
}

/**
 * 项目消息配置：bot 列表来自 bots 表（表空时回落旧 roles JSON），限额仍读旧的配置行。
 * 这是消息总线 `config()` 的唯一读路径，也是回落逻辑在用例层唯一的使用者。
 */
export async function loadBotConfig(
  deps: BotReadDeps & Partial<Pick<Deps, 'projects'>>,
  projectId: ProjectId
): Promise<MessagingConfig> {
  const legacy = await deps.messages.config(projectId);
  const stored = await deps.bots.listForProject(projectId);
  const teamId = (await deps.projects?.byId(projectId))?.teamId ?? 'team_legacy';
  return {
    projectId,
    // 表为空 = 还没迁移：回落到旧 roles JSON（只读，不写回）。
    roles: stored.length > 0 ? stored : botsFromLegacy(legacy, projectId, teamId),
    limits: legacy?.limits ?? {},
    trustPeers: legacy?.trustPeers === true,
    updatedAt: legacy?.updatedAt ?? 0
  };
}
