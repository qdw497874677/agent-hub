import type { ProviderLaunch } from '../provider.ts';
import type { Seq, SessionId, TaskId } from '../ids.ts';
import type { SessionEvent } from '../event.ts';
import type { DomainError } from '../errors.ts';
import type { Result } from '../result.ts';
import type { AgentDescriptor } from '../agent.ts';
import type { RuntimeOption } from '../option.ts';
import type { PromptInput } from '../attachment.ts';
import type { ToolAccess } from '../tool.ts';
import type { McpLaunch } from '../mcp.ts';

export interface StartSpec {
  readonly sessionId: SessionId;
  /** 容器会话（#221 步骤 7）没有任务：运行时目前不读这个字段，给 null 只是把事实传下去。 */
  readonly taskId: TaskId | null;
  readonly workspaceRoot: string;
  /** 双权威：知道 agent 自己的会话 id 和平台已确认的游标，才能接着聊。 */
  readonly resume: { readonly agentSessionRef: string | null; readonly cursor: Seq } | null;
  /**
   * ADR 0028 原生分叉（只在 resume 为 null 时有）：从来源 agent 会话里「第 turnRef 这一轮之前」分出一条新 agent 会话。
   * turnRef 是要重来的那一轮的标识，previousTurnRef 是它前一轮的；各运行时用自己认的那个（Pi 用前者，Claude 用后者）。
   * 做不到就返回错误——Worker 会改成新开一条空会话，hub 用摘要交接，不许静默装作分叉成功。
   */
  readonly branch?: BranchSpec;
  /** 开跑前就要定下的可调项（键是 option id）。空对象 = 全部用 agent 的默认。 */
  readonly options: Readonly<Record<string, string | boolean>>;
  /** Require a prompt-readiness barrier for managed startup; does not prove inference will succeed. */
  readonly requirePromptReady?: boolean;
  /** Resume the existing native session and require an actual model-change response, not a local guess. */
  readonly requireModelResume?: true;
  /** hub 能力层（MCP）。运行时按自己的方式注入：ACP 走 session/new.mcpServers，Pi 走环境变量。 */
  readonly tools?: ToolAccess;
  /** hub 下发到这台 Worker 的技能与指令（专属目录里的绝对路径）。运行时按自己的启动参数指过去，不碰全局目录。 */
  readonly assets?: SessionAssets;
  /**
   * hub 下发的 MCP 资产（只在有 tools 时给）。stdio 的 env 里是已展开的密钥：只许进 agent 拉起的那个进程，不许落盘、不许进日志；
   * http 的 url 是 Worker 本机中转入口（凭 tools.token 访问，hub 代连远端）。
   */
  readonly mcp?: readonly McpLaunch[];
  /** hub 模型提供商（ADR 0013）：本机中继地址 + 中继令牌。运行时只把令牌放进 agent 的环境变量，不写进文件 / 参数。 */
  readonly provider?: ProviderLaunch;
}

export interface BranchSpec {
  readonly fromAgentSessionRef: string;
  readonly turnRef: string | null;
  readonly previousTurnRef: string | null;
}

/** Worker 专属资产目录里此刻装着的东西。 */
export interface SessionAssets {
  readonly root: string;
  /** path 是各技能 SKILL.md 的绝对路径（只含这次会话生效的）。 */
  readonly skills: readonly { readonly name: string; readonly description: string; readonly path: string }[];
  /** path 是 markdown 文件的绝对路径。 */
  readonly instructions: readonly { readonly name: string; readonly path: string }[];
  /**
   * 每会话视图（#226 P4）：<root>/sessions/<sessionId>/skills 的绝对路径。
   * 给了就是这次会话专属的一组链接（不随兼容链接换钉）；没给 = 旧 Worker，按 skills[].path 用。
   */
  readonly skillsDir?: string;
  /** 每会话视图里的指令目录（见 skillsDir）；给了就是 <root>/sessions/<sessionId>/instructions。 */
  readonly instructionsDir?: string;
}

/** Optional telemetry only: call once when this exact prompt is proven to have started. */
export interface PromptObservation {
  readonly onStarted?: () => void;
}

export interface RuntimeSession {
  readonly sessionId: SessionId;
  /** Await actual runtime initialization and requested startup configuration, when supported. */
  prepareForPrompt?(): Promise<Result<void, DomainError>>;
  /** Native identity of this exact session, if the runtime can prove it. */
  nativeSessionRef?(): string | null;
  /** 文本 + 附件。附件不认识的 agent 要返回带原因的错误，不许静默丢掉。 */
  prompt(input: PromptInput, observation?: PromptObservation): Promise<Result<void, DomainError>>;
  interrupt(): Promise<void>;
  events(): AsyncIterable<SessionEvent>;
  adopt(cursor: Seq): Promise<void>;
  /** agent 报上来的可调项（含当前值）。agent 不给就返回空数组，界面就不显示选择器。 */
  options(): readonly RuntimeOption[];
  /** 改一项，返回**改完之后的全量清单**——换模型会连带改变别的项的可选值。 */
  changeOption(id: string, value: string | boolean): Promise<Result<readonly RuntimeOption[], DomainError>>;
  dispose(): Promise<void>;
  /** agent 主进程的 pid，用于按会话统计资源（ADR 0014）；不是本机进程的实现不给。 */
  pid?(): number | null;
  /** 手动触发运行时原生压缩（ADR 0020 L1 compact）。不支持的运行时不实现——hub 让用户改用重启。 */
  compact?(instructions?: string): Promise<Result<void, DomainError>>;
  /**
   * 回答一个批准请求（ADR 0023，事件 `approval`）。会要批准的运行时才实现；
   * 不认识 / 已收尾的 id 返回 invalid。超时当拒绝由运行时侧自己计时（见 createApprovalGate）。
   */
  respondApproval?(id: string, decision: 'allow' | 'deny', author?: { readonly id: string; readonly name: string }): Promise<Result<void, DomainError>>;
  /** Exact active delivery owning this pending approval, only with native runtime proof. */
  approvalDeliveryId?(approvalId: string): string | null;
  inspectThreadSteer?(deliveryId:string,model:string):boolean;
  steerThreadTurn?(deliveryId:string,model:string,messageId:string,text:string):Promise<'accepted'|'not_sent'|'unknown'>;
}

/** A branch start is authoritative only when its agent reference is proven. */
export type RuntimeBranchStartResult =
  | { readonly state: 'started'; readonly outcome: 'native' | 'plain'; readonly session: RuntimeSession; readonly agentSessionRef: string }
  | { readonly state: 'both_failed' }
  | { readonly state: 'unknown' };

/** 新增一个 agent = 实现这一个端口 + 填一张能力矩阵。 */
export interface AgentRuntime {
  readonly descriptor: AgentDescriptor;
  /** Native prompt observation correlates onStarted to the exact delivery, not a generic event. */
  readonly correlatedTurnStarted?: true;
  start(spec: StartSpec): Promise<Result<RuntimeSession, DomainError>>;
  startBranchAttempt?(spec: StartSpec): Promise<RuntimeBranchStartResult>;
}
