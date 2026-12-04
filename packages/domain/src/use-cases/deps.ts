import type { DeliveryQueue } from '../ports/delivery-queue.ts';
import type { DomainError } from '../errors.ts';
import type { Result } from '../result.ts';
import type { TaskGate } from '../ports/task-gate.ts';
import type { WorkspaceSweepStore } from '../ports/workspace-sweeps.ts';
import type { PullRequestRepository } from '../ports/pull-requests.ts';
import type { SessionId } from '../ids.ts';
import type { AccessPolicy } from './authorization.ts';
import type { Workspace } from '../workspace.ts';
import type { AgentId } from '../ids.ts';
import type { Task } from '../task.ts';
import type { Session } from '../session.ts';
import type { Artifact } from '../artifact.ts';
import type { AgentDescriptor } from '../agent.ts';
import type { CanvasLayout, LineageEdge } from '../canvas.ts';
import type { Project } from '../project.ts';
import type { JournalEntry } from '../event.ts';
import type { ProjectRepository } from '../ports/project-repository.ts';
import type { TaskRepository } from '../ports/task-repository.ts';
import type { SessionRepository } from '../ports/session-repository.ts';
import type { ArtifactRepository } from '../ports/artifact-repository.ts';
import type { LayoutStore } from '../ports/layout-store.ts';
import type { SessionLinkRepository } from '../ports/session-link-repository.ts';
import type { ToolGrantRepository } from '../ports/tool-grant-repository.ts';
import type { AgentProfileRepository } from '../ports/agent-profile-repository.ts';
import type { PersistentAgentRepository } from '../ports/bot-repository.ts';
import type { SessionEventStream } from '../ports/event-stream.ts';
import type { NodeGateway } from '../ports/node-gateway.ts';
import type { RepoAuthPort } from '../ports/repo-auth.ts';
import type { WorkspaceGit } from '../ports/workspace-git.ts';
import type { SecretVault } from '../ports/secret-vault.ts';
import type { WorkspaceFS } from '../ports/workspace-fs.ts';
import type { SearchGateway } from '../ports/search-gateway.ts';
import type { MetadataSearchGateway } from '../ports/metadata-search.ts';
import type { SessionHosting } from '../ports/session-hosting.ts';
import type { SessionQueue } from '../ports/session-queue.ts';
import type { EnvironmentPlanner } from '../ports/environment.ts';
import type { WorkerPresence } from '../ports/worker-presence.ts';
import type { WorkLogRepository } from '../ports/work-log-repository.ts';
import type { WorkspaceGroupRepository } from '../ports/workspace-groups.ts';
import type { WorkspaceRepository } from '../ports/workspace-repository.ts';
import type { SessionServiceRepository } from '../ports/session-service-repository.ts';
import type { AgentDefaultsStore } from '../ports/agent-defaults.ts';
import type { BranchAttemptStore } from '../ports/branch-attempt.ts';
import type { AgentHandoffStore } from '../ports/agent-handoff-store.ts';
import type { WorkdirSafety } from '../workdir-safety.ts';
import type { HumanPromptStore, TurnModels } from '../turn-model.ts';

/**
 * 已装配的 agent。UI 只从这里拿能力矩阵，不认 agent 名字。
 *
 * 注意这里**只暴露描述，不暴露运行时**：运行时属于 worker 进程，
 * server 手上永远没有 `AgentRuntime`——它只有 `NodeGateway`。
 * 早期版本在这里放过 `runtime()`，那等于让内核去摸别人的进程，是层次错位。
 */
export interface AgentCatalog {
  list(): readonly AgentDescriptor[];
  descriptor(id: AgentId): AgentDescriptor | null;
  /** 某台机器上报的这个 agent（多机时各机版本可能不同，能力以会话所在那台为准）；没有就退回 descriptor()。 */
  descriptorOn?(workerId: string, id: AgentId): AgentDescriptor | null;
}

/**
 * 用例能碰到的全部端口。**用例签名一律写 `Pick<Deps, …>`**，只声明自己真用到的那几个，
 * 依赖一眼可见、测试替身也只需造这几个。全量 `Deps` 只出现在组合根（server/main.ts）。
 *
 * CapacityPolicy / NodeProvisioner 仍是已定义的端口（见 ports/），但当前没有用例消费它们，
 * 所以不进 Deps——等调度/下发真的落地时再接进来，不提前养空实现。
 */
export interface Deps {
  /** A managed execution accepts human input only from its Thread queue. Never infer ownership from taskId or a route. */
  readonly threadWriter?: {
    isBound(sessionId: string): boolean;
    ownsProject(projectId: string): boolean;
    /** A multi-binding Thread cannot rotate on an unkeyed or unverifiable terminal. */
    requiresReceipt?(sessionId: string): boolean;
    /** Options explicitly admitted for this binding. Runtime observations are not launch authority. */
    startOptions?(sessionId: string, deliveryId: string): Readonly<Record<string,string|boolean>> | null;
    allowDelivery(sessionId: string, deliveryId: string): Promise<Result<void, DomainError>>;
  };
  readonly humanPrompts?: HumanPromptStore;
  readonly turnModels?: TurnModels;
  /** Only durable human→Bot bindings use a dedicated account ingress and live grant check. */
  readonly botDirect?: {
    isBound(sessionId:string): boolean;
    allowDelivery(sessionId:string, deliveryId:string): Promise<Result<void,DomainError>>;
  };
  readonly plannedWorktreeGuard?: PlannedWorktreeGuard;
  readonly workdirSafety?: WorkdirSafety;
  /** 交接简报的 token 上限（HUB_HANDOFF_TOKEN_CAP，默认 16k）。 */
  readonly handoffTokenCap?: number;
  readonly projects: ProjectRepository;
  readonly tasks: TaskRepository;
  readonly taskGate?: TaskGate;
  /** 任务工作日志（只追加）。 */
  readonly workLog: WorkLogRepository;
  readonly sessions: SessionRepository;
  /** Durable native-branch admission evidence, when native branching is enabled. */
  readonly branchAttempts?: Pick<BranchAttemptStore, 'bySession'>;
  /** Durable quarantine while an exact same-session model resume is unresolved. */
  readonly modelResumes?: { byId(sessionId: string): unknown | null | Promise<unknown | null> };
  readonly agentHandoffs?: Pick<AgentHandoffStore, 'byTarget'> & Partial<Pick<AgentHandoffStore, 'firstEnded'>>;
  /** 工作空间登记（workspaces.md）。 */
  readonly workspaces: WorkspaceRepository;
  /** 组合工作空间（docs/design/multi-repo.md）。T4 已接线，必填。 */
  readonly workspaceGroups: WorkspaceGroupRepository;
  readonly artifacts: ArtifactRepository;
  /** 会话服务（docs/design/session-service.md）。不给 = 没启用本地服务。 */
  readonly sessionServices?: SessionServiceRepository;
  readonly layout: LayoutStore;
  /** 会话连线（无向、项目级）。不给 = 没启用画布关系，消息仍按旧的全项目可见。 */
  readonly links?: SessionLinkRepository;
  /** 同伴简报（会话通信 P1a）：给了就用它代替 links 生成的老简报；返回 null 表示这一轮不用垫。 */
  readonly peerBriefing?: (session: Session) => Promise<string | null>;
  /** Agent 配置（可复用的启动组合）。不给 = 不启用。 */
  readonly agentProfiles?: AgentProfileRepository;
  /** 项目里的一等 bot（C3a）。 */
  readonly bots: PersistentAgentRepository;
  readonly stream: SessionEventStream;
  readonly gateway: NodeGateway;
  readonly agents: AgentCatalog;
  readonly fs: WorkspaceFS;
  /** Server 本机上的工作空间 git / 目录操作；远端的走 gateway.git(workerId)。 */
  readonly git: WorkspaceGit;
  /** 项目仓库的 HTTPS 令牌（私有 GitLab / Gitea）。不给 = 一律用机器自己的凭据。 */
  readonly repoAuth?: RepoAuthPort;
  /** 密钥箱（资产令牌 / 项目仓库令牌）。项目仓库的 credential 就存这里。 */
  readonly secrets: SecretVault;
  readonly search: SearchGateway;
  /** 分组元数据搜索：项目名 / 任务标题 / 会话标题与精确 id；不读正文。 */
  readonly metadataSearch: MetadataSearchGateway;
  /** 哪些会话此刻有 worker 托管；不在就得先 resume 再说话。 */
  readonly hosting: SessionHosting;
  /** 工具授权；用于判断托管中的进程是否还拿着有效令牌。不给 = 不检查。 */
  readonly toolGrants?: ToolGrantRepository;
  /** 会话环境（资产/MCP/技能/工具令牌）的唯一出口。不给 = 不准备、不刷新。 */
  readonly environment?: EnvironmentPlanner;
  /** 机器在线状态；用于拒绝连接离线机器上的会话。不给 = 不检查。 */
  readonly workerPresence?: WorkerPresence;
  /** 同一会话的写入串行（ADR 0004）。 */
  readonly queue: SessionQueue;
  readonly now: () => number;
  /** 送达队列（ADR 0031 D2）。不给 = 老行为：送不出去当场失败。 */
  readonly deliveries?: DeliveryQueue;
  /** 授权（ADR 0011）。不给 = 没装账号体系，一律放行（单测、单机开发）。 */
  readonly access?: AccessPolicy;
  /**
   * 记忆的静态引导（ADR 0019）：新会话第一轮垫一行（不含任何记忆内容），注入要审计。
   * 不给 = 没开记忆工具，不垫。
   */
  memoryGuidance?: MemoryGuidance;
  /** 团队级的运行时默认模型（新会话没点名模型时按运行时取）。不给 = 用 agent 自己的默认。 */
  readonly agentDefaults?: AgentDefaultsStore;
  /**
   * 会话以某个 bot 身份跑时，它的职责说明（系统提示块）。由上下文服务按角色层解析（ADR 0020）；
   * 只在新会话第一句垫一次，续聊 / resume 不再垫。不给 = 不垫。
   */
  sessionInstructions?: (sessionId: string) => Promise<string | null>;
  /** 清理增强（ADR 0027 §3）：规则 / 记录 / PR 状态 / 删检查点。不给 = 只按原规则（任务结束且干净）。 */
  cleanup?: CleanupExtras;
}

/** Durable plan provenance and first-use protection, supplied by the composition root. */
export interface PlannedWorktreeGuard {
  isWorkspaceProtected(id: string): boolean;
  isGroupProtected(id: string): boolean;
  forOutput(id: string): { source: 'local' | 'project'; state: 'draft' | 'pending' | 'unknown' | 'ready-unused' | 'closed'; groupId: string | null } | null;
  verifyOutput?(workspaceId: string): Promise<Result<void, DomainError>>;
  noteStarted(id: string): void;
}

export interface CleanupExtras {
  readonly sweeps: WorkspaceSweepStore;
  readonly pullRequests: Pick<PullRequestRepository, 'byWorkspace' | 'byTask'>;
  /** 删工作空间（人点的）时把它会话的检查点 ref 一起删；自动清理只删 checkout，不调它。 */
  readonly dropCheckpoints?: (sessionId: string) => Promise<void>;
  /**
   * 此刻还有 PTY 开着的会话 id（终端页签）。这些会话所在的空间不自动清理：
   * 会话状态可能是 done，但用户手里那条 shell 还站着，删目录会把它抽掉。
   */
  readonly liveSessions?: () => readonly string[];
}

export interface MemoryGuidance {
  readonly text: string;
  readonly version: number;
  injected(sessionId: SessionId, version: number): Promise<void>;
}

export interface CanvasProjection {
  readonly project: Project;
  readonly workspaces: readonly Workspace[];
  readonly tasks: readonly Task[];
  readonly sessions: readonly Session[];
  readonly artifacts: readonly Artifact[];
  readonly edges: readonly LineageEdge[];
  readonly layout: CanvasLayout;
  readonly agents: readonly AgentDescriptor[];
  /** 每个会话最近的一段事件：关掉浏览器再打开，卡片里得还是那句话。 */
  readonly previews: Readonly<Record<string, readonly JournalEntry[]>>;
  /** 每个会话的第一句提问。列表认人用，不跟 previews 的 24 条尾巴走。 */
  readonly openings: Readonly<Record<string, string>>;
}
