import type { AgentId, ProjectId, Seq, SessionId, TaskId, WorkspaceId, WorkspaceGroupId } from './ids.ts';
import { newSessionId } from './ids.ts';
import { conflict, invalid, type DomainError } from './errors.ts';
import { err, ok, type Result } from './result.ts';
import type { SessionEvent } from './event.ts';
import type { Task } from './task.ts';
import type { RuntimeOption } from './option.ts';
import type { BotId } from './bot.ts';

/**
 * 会话状态。`stopped`（人按的停止）与 `interrupted`（进程没了）必须分开：
 * S7.1 要求重开浏览器时把"关闭前还在跑"的会话诚实地标成中断，
 * 如果与人主动停止混成一个状态，那条验收就永远过不了。
 */
export type SessionStatus = 'running' | 'stopped' | 'done' | 'interrupted' | 'failed';

/**
 * 会话类型。`chat`（缺省）是常规会话；`side` 是挂在某条会话上的「侧聊」：
 * 只为顺口问一句，不进画布 / 项目列表的常规列表，也不影响父会话的消息流。
 */
export type SessionKind = 'chat' | 'side';

export type SessionOrigin =
  | { readonly kind: 'derive' }
  | { readonly kind: 'fork'; readonly fromSessionId: SessionId; readonly atSeq: Seq };

export const MODEL_PINNED = Symbol.for('agent-hub.model-pinned');

export interface Session {
  readonly id: SessionId;
  /**
   * 归属的任务；null = **容器会话**（#221 步骤 7）：群角色会话靠 `groupId`、bot P2P 会话靠 `botId`
   * 归属，不再为它们的出生合成一条假任务。任务列表 / 配额 / 调度 / `task.*` 工具只认真实任务，
   * 对容器会话一律视为「不属于任何任务」并跳过。
   *
   * 判定统一走 `isContainerSession`，不要各处散写 `taskId === null`。
   */
  readonly taskId: TaskId | null;
  readonly agentId: AgentId;
  readonly model: string;
  /** Internal: explicit exact-model selection; observations must not change the desired model. */
  readonly [MODEL_PINNED]?: boolean;
  /** 缺省 / 老数据 = `chat`。侧聊是 `side`，挂在 `parentSessionId` 上。 */
  readonly kind?: SessionKind;
  /** 侧聊的父会话；常规会话为 null。 */
  readonly parentSessionId?: SessionId | null;
  readonly origin: SessionOrigin;
  readonly status: SessionStatus;
  readonly lastSeq: Seq;
  /**
   * 这是第几轮对话（每次 `prompt` 事件 +1，从 1 开始）。
   *
   * 状态只描述**最近一轮**，对外调用方要靠 turn 把「我发的那句」和「回来的内容」对上。
   * 历史事件也带同一个 turn（见 `JournalEntry.turn`），所以 `events?sinceTurn=N` 就能拿到
   * 某一轮的全部事件，不需要自己数 prompt。
   */
  readonly turn: number;
  /** 双权威：平台 journal 管血缘与检索，agent 自己的会话文件管送给模型的上下文。 */
  readonly agentSessionRef: string | null;
  /**
   * 这条会话的可调项当前值（模型、思考强度……）。
   * 唯一权威在 agent 那边：平台只是记住「上次我们知道的是什么」，
   * 好让重开浏览器后选择器不会空着。
   */
  readonly options: Readonly<Record<string, string | boolean>>;
  /**
   * agent 报上来的**完整**可调项清单（含候选值）。
   * 只存当前值不够：选择器要列出候选，而候选只有 agent 知道。
   */
  readonly optionSpec: readonly RuntimeOption[];
  /**
   * 落点：这条会话绑在哪台 Worker 上（不透明 id）。agent 自己的会话文件只在那台机器上，
   * 所以 resume / 分叉都必须回到它。null = 多机之前的老会话，下次托管时再落一次点。
   */
  readonly workerId: string | null;
  /** 在哪个工作空间里干活（workspaces.md）。null = 迁移前的老会话，按项目目录推算。 */
  readonly workspaceId: WorkspaceId | null;
  /**
   * 组合工作空间（docs/design/multi-repo.md）：多仓库会话绑一整组。
   * 有值时 `workspaceId` 是 primary 成员的镜像；null / 缺省 = 单仓库会话。
   */
  readonly groupId?: WorkspaceGroupId | null;
  /**
   * 容器会话（`taskId === null`）创建时落定的来源项目；只用于授权，不允许后续改写。
   * 缺省 / null = 任务会话或老数据：任务会话以任务为准，老容器会话只认组 / 临时空间等安全来源。
   */
  readonly originProjectId?: ProjectId | null;
  /** 谁开的这条会话（ADR 0017：说话 / 中断 / 换机继续默认只有他）。null = 老会话或系统开的。 */
  readonly createdBy?: string | null;
  /**
   * 这条会话是哪个 bot 开的（Bot 按 id 引用，#221）。null / 缺省 = 老会话或人开的；
   * 老会话仍靠派生记录 / 群成员里的名字反查，兼容路径见 server 的 botOfSession。
   */
  readonly botId?: BotId | null;
  /** 用户起的会话名（null = 没起，界面回退到首句 / 「会话 N」）。只能经 SessionRepository.setTitle 改，save 不覆盖它。 */
  readonly title?: string | null;
  /**
   * 上次成功启动时实际使用的环境版本（资产 / MCP / 系统提示等）。
   * 只有 server 的环境适配器能算；不记录资产明细，也不含令牌。
   * null / 缺省 = 旧会话或还没算过，不因此强制重托管。
   */
  readonly environmentRevision?: string | null;
  /**
   * 收起时间（不该再关注这条会话了）：只表示「移出活跃列表」，不影响会话状态，
   * 也不影响进程是否还在跑。null / 缺省 = 仍在活跃列表里。
   */
  readonly settledAt?: number | null;
  /**
   * 常驻：Worker 不按空闲把它回收，也不占保活上限（同名任务下留一条长期用的会话）。
   * 只影响进程生命周期，不影响状态；Worker 重启/升级仍会断（那是 cgroup 层面），
   * 所以真正的长期本地服务要靠 service 原语，这一位只是「别被闲置回收」。
   */
  readonly pinned?: boolean;
  /**
   * 这条会话显式选的资产（asset id）。缺省 / null = 按项目生效集（`resolveProjectAssets`）。
   * 给了就只带这些——用来「这条会话不要某个技能」或「只带一组资产」。
   * 选中但当时不可见的会在解析时丢掉，不会凭空多出来。
   */
  readonly assetIds?: readonly string[] | null;
  /** 这条会话显式选的资产组合（覆盖项目默认）；null / 缺省 = 用项目默认。 */
  readonly assetSetIds?: readonly string[] | null;
  /**
   * 这条会话启动时要关掉的 MCP 服务器名（小写字母 / 数字 / 短横线）。
   * 只影响本会话下发的那份清单，不改资产、不改机器安装；空数组 = 全部开启。
   */
  readonly mcpDisabled: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * 容器会话判定（#221 步骤 7）：没有归属任务 = 群角色 / bot P2P 这类常驻会话。
 * 领域里所有「按任务」的行为（task.* 工具、配额、调度、任务日志）都要先过这一关。
 */
export function isContainerSession<T extends { readonly taskId: TaskId | null }>(session: T): session is T & { readonly taskId: null } {
  return session.taskId === null;
}

/** 一条会话最多关掉多少个 MCP 服务器（防止一份清单被写爆）。 */
export const MCP_DISABLED_MAX = 50;
/** MCP 服务器名（与 mcp.ts 的命名一致）：小写字母、数字、短横线。 */
export const MCP_SERVER_NAME = /^[a-z0-9-]{1,64}$/;

/**
 * 归一一条会话要关掉的 MCP 服务器清单：去重（保留首次出现的顺序）、校验名字格式、
 * 限制条数。信任边界在接口层，但领域也要能独立守住（调用方不只 HTTP 一个）。
 */
export function normalizeMcpDisabled(value: unknown): Result<readonly string[], DomainError> {
  if (!Array.isArray(value)) return err(invalid('MCP 服务器清单必须是字符串数组'));
  const names: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') return err(invalid('MCP 服务器名必须是字符串'));
    const name = entry.trim();
    if (!MCP_SERVER_NAME.test(name)) {
      return err(invalid(`MCP 服务器名不合法：${entry}（只能用小写字母、数字和短横线，最多 64 个字符）`));
    }
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  if (names.length > MCP_DISABLED_MAX) {
    return err(invalid(`一条会话最多关掉 ${MCP_DISABLED_MAX} 个 MCP 服务器`));
  }
  return ok(names);
}

export interface DeriveSessionInput {
  /**
   * 归属任务；null / 缺省 = 给容器会话（群角色 / bot P2P）用的派生，不再需要假任务。
   * 派生与任务相关的校验（已放弃的任务不能再派生）只在有任务时做。
   */
  readonly task?: Task | null;
  readonly agentId: AgentId;
  readonly model: string;
  readonly now: number;
  readonly id?: SessionId;
  readonly workerId?: string | null;
  readonly workspaceId?: WorkspaceId | null;
  /** 组合工作空间（多仓库）：有值时 workspaceId 是 primary 成员的镜像。 */
  readonly groupId?: WorkspaceGroupId | null;
  /**
   * 容器会话创建时**已验证**的项目，作为唯一可持久化的授权来源；任务会话不填（任务才是来源）。
   * 一旦写入就不能改：工作空间之后挂到别的项目、组被删，都不影响出生时的来源。
   */
  readonly originProjectId?: ProjectId | null;
  readonly createdBy?: string | null;
  /** 开这条会话的 bot（按 id，不按名字）。人开的 / 老入口没有。 */
  readonly botId?: BotId | null;
  /** 来自 Agent 配置的启动选项；模型仍以 model 字段为准。 */
  readonly options?: Readonly<Record<string, string | boolean>>;
  /** 侧聊用：不落进常规列表，继承父会话的落点与运行参数。 */
  readonly kind?: SessionKind;
  readonly parentSessionId?: SessionId | null;
  /** 本次会话显式选的资产；null / 缺省 = 按项目生效集。 */
  readonly assetIds?: readonly string[] | null;
  /** 本次会话显式选的资产组合；null / 缺省 = 按项目默认组合。 */
  readonly assetSetIds?: readonly string[] | null;
}

export function deriveSession(input: DeriveSessionInput): Result<Session, DomainError> {
  const task = input.task ?? null;
  if (task?.status === 'abandoned') {
    return err(conflict('不能从已放弃的任务派生新会话——死路不该再长出分支'));
  }
  // 空 model 是合法值：意思是「用这个 agent 自己的默认模型」。
  // 平台不该假装知道每个 agent 有哪些模型（见 packages/adapters/*/descriptor.ts）。
  const model = input.model.trim();
  return ok({
    id: input.id ?? newSessionId(),
    taskId: task ? task.id : null,
    agentId: input.agentId,
    model,
    kind: input.kind ?? 'chat',
    parentSessionId: input.parentSessionId ?? null,
    origin: { kind: 'derive' },
    status: 'running',
    lastSeq: 0,
    turn: 0,
    agentSessionRef: null,
    options: input.options ?? {},
    optionSpec: [],
    workerId: input.workerId ?? null,
    workspaceId: input.workspaceId ?? null,
    groupId: input.groupId ?? null,
    ...(input.originProjectId == null ? {} : { originProjectId: input.originProjectId }),
    createdBy: input.createdBy ?? null,
    botId: input.botId ?? null,
    ...(input.assetIds == null ? {} : { assetIds: input.assetIds }),
    ...(input.assetSetIds == null ? {} : { assetSetIds: input.assetSetIds }),
    mcpDisabled: [],
    createdAt: input.now,
    updatedAt: input.now
  });
}

export interface ForkSessionInput {
  readonly source: Session;
  readonly atSeq: Seq;
  readonly agentId: AgentId;
  readonly model: string;
  readonly now: number;
  readonly id?: SessionId;
  readonly workerId?: string | null;
  readonly workspaceId?: WorkspaceId | null;
  readonly createdBy?: string | null;
  /** 分叉出来的会话默认不再算 bot 会话（和老行为一致：分叉记录里没有 bot）；需要时应显式传。 */
  readonly botId?: BotId | null;
  /** 「从这里重来」回到第一条消息之前：允许 atSeq = 0（什么都不继承）。 */
  readonly allowEmpty?: boolean;
  /** 启动选项快照：分叉出来的会话用它重启，缺省为空（老调用方行为不变）。 */
  readonly options?: Readonly<Record<string, string | boolean>>;
}

export function forkSession(input: ForkSessionInput): Result<Session, DomainError> {
  if (!Number.isInteger(input.atSeq) || input.atSeq < (input.allowEmpty ? 0 : 1)) {
    return err(invalid('分叉点必须是正整数事件序号'));
  }
  if (input.atSeq > input.source.lastSeq) {
    return err(conflict(`分叉点 ${input.atSeq} 超出该会话已有事件（${input.source.lastSeq}）`));
  }
  const model = input.model.trim();
  return ok({
    id: input.id ?? newSessionId(),
    // 从容器会话分叉出来的仍是容器会话（taskId 为 null），不需要另外给任务。
    taskId: input.source.taskId,
    agentId: input.agentId,
    model,
    kind: 'chat',
    parentSessionId: null,
    origin: { kind: 'fork', fromSessionId: input.source.id, atSeq: input.atSeq },
    status: 'running',
    lastSeq: 0,
    turn: 0,
    agentSessionRef: null,
    options: { ...input.options },
    optionSpec: [],
    workerId: input.workerId ?? null,
    workspaceId: input.workspaceId === undefined ? input.source.workspaceId : input.workspaceId,
    createdBy: input.createdBy ?? null,
    botId: input.botId ?? null,
    mcpDisabled: [],
    createdAt: input.now,
    updatedAt: input.now
  });
}

/**
 * 事件推进会话状态。
 *
 * 提问 = 新的一轮开始：状态回到 running。不这么做的话，只有「建会话」和 worker
 * 的 start_session 会把状态改成 running，第二回合起库里一直是上一轮的 done——
 * 界面据此不显示「正在回复」、输入框不切成「中断」，服务端删除会话的 409 保护也失效。
 */
export function applyEvent(session: Session, event: SessionEvent, now: number): Session {
  const lastSeq = session.lastSeq + 1;
  if (event.kind === 'prompt') {
    if (session.status === 'interrupted' && event.queuedBehindInterrupted) {
      return { ...session, lastSeq, turn: session.turn + 1, updatedAt: now };
    }
    return { ...session, lastSeq, status: 'running', turn: session.turn + 1, updatedAt: now };
  }
  if (event.kind !== 'ended') return { ...session, lastSeq, updatedAt: now };
  const status: SessionStatus =
    event.outcome === 'done'
      ? 'done'
      : event.outcome === 'stopped'
        ? 'stopped'
        : event.outcome === 'interrupted'
          ? 'interrupted'
          : 'failed';
  return { ...session, lastSeq, status, updatedAt: now };
}


/**
 * 还没收到过任何一句话的会话（lastSeq = 0）：进程起来了，但从没开过一轮。
 * 提问会先同步落一条 prompt 事件，所以「发过话」一定有 lastSeq > 0。
 */
export function isNeverPrompted(session: Session): boolean {
  return session.lastSeq === 0;
}

/** 真在干活：状态是 running，且至少开过一轮。从没发过话的空会话不算。 */
export function isBusy(session: Session): boolean {
  return session.status === 'running' && !isNeverPrompted(session);
}

/**
 * 进程消失后的判定：仍在 running 的会话一律降级为 interrupted。
 * 不保留"运行中"这个错觉，是 S7.1 的全部要点。
 */
export function markInterrupted(session: Session, now: number): Session {
  return session.status === 'running'
    ? { ...session, status: 'interrupted', updatedAt: now }
    : session;
}

/**
 * 记下 agent 报上来的可调项当前值。
 *
 * 不校验值合不合法——判断权在 agent 那边（它可能因为限流把模型换掉了）。
 * 平台只负责如实保存，好让界面重开后仍然显示「上次是什么」。
 */
export function withOptions(
  session: Session,
  values: Readonly<Record<string, string | boolean>>,
  now: number
): Session {
  return { ...session, options: { ...session.options, ...values }, updatedAt: now };
}
