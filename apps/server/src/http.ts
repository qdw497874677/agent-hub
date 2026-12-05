import { installConnectorRoutes, type ConnectorRouteDeps } from './connector-routes.ts';
import { installAgentHandoffRoutes } from './agent-handoff-routes.ts';
import type { AgentHandoffService } from './agent-handoff.ts';
import type { createModelResume } from './model-resume.ts';
import { installHandoffMutationGate } from './handoff-mutation-gate.ts';
import { installObserveRoutes, type ObserveRouteOptions } from './observe-routes.ts';
import { installGroupRoutes, type GroupRouteDeps } from './group-routes.ts';
import { installWorkspaceGroupRoutes } from './workspace-group-routes.ts';
import { coordinatorSessionsUseCase, installCoordinatorRoutes, type CoordinatorRouteDeps } from './workspace-coordinator.ts';
import { installDelegationRoutes, type DelegationRouteDeps } from './workspace-delegation.ts';
import { installProjectSessionGrantRoutes, type ProjectSessionGrantRoutes } from './project-session-grant-routes.ts';
import { installDelegationPublishRoutes, type DelegationPublishRouteOptions } from './workspace-delegation-publish.ts';
import { installDelegationAcceptanceRoutes, type DelegationAcceptanceRouteOptions } from './workspace-delegation-acceptance.ts';
import type { WorkspaceDelegationHandoffProjectionService } from './workspace-delegation-handoff.ts';
import { installProjectReposRoutes } from './project-repos-routes.ts';
import { installProjectGitProbeRoutes, type ProjectGitProbeRouteOptions } from './project-git-probe-routes.ts';
import { installDisabledHubCredentialRoutes, installHubCredentialRoutes } from './hub-credential-routes.ts';
import { projectDto } from './project-dto.ts';
import { installPreviewRoutes, type PreviewApiOptions } from './preview-routes.ts';
import { installDevelopmentServicesRoutes, type DevelopmentServicesRoutes } from './development-services-routes.ts';
import { installServiceRoutes, type ServiceApiOptions } from './service-routes.ts';
import { installContextRoutes } from './context-routes.ts';
import { installFilesRoutes } from './files-routes.ts';
import { installReviewRoutes } from './review-routes.ts';
import { installGitRoutes } from './git-routes.ts';
import { installRewindRoutes } from './rewind-routes.ts';
import { workerActionsFor } from './worker-actions.ts';
import type { ContextService, WorkspaceFilesService, GitWorkflowService, RewindService } from '@agent-hub/domain';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Context } from 'hono';
import { installThreadCollaborationRoutes } from './thread-collaboration-routes.ts';
import { installThreadDetailsRoutes } from './thread-details.ts';
import { installThreadTurnTimingRoutes } from './thread-turn-timing-routes.ts';
import { installThreadAutomationRoutes } from './thread-automation-routes.ts';
import { installThreadProjectScriptsRoutes } from './thread-project-scripts-routes.ts';
import { streamSSE } from 'hono/streaming';
import { bodyLimit } from 'hono/body-limit';
import { sameSecret } from './request-guard.ts';
import type { RequestGuard } from './request-guard.ts';
import {
  changeOptionRequest,
  modelSwitchRequest,
  createProjectRequest,
  directoryListingSchema,
  makeDirectoryRequest,
  setProjectRepoRequest,
  setProjectDescriptionRequest,
  setProjectWorktreeRequest,
  setDefaultAgentRequest,
  homeSchema,
  searchResponseSchema,
  metadataSearchResponseSchema,
  createTaskRequest,
  selectedHumanDeriveSessionRequest,
  createSessionTabRequest,
  createWorkspaceRequest,
  removeWorkspaceRequest,
  cleanupPolicyRequest,
  deleteSessionRequest,
  workspaceChangesSchema,
  workspaceSchema,
  workspaceViewSchema,
  teamWorkspaceViewSchema,
  createTeamWorkspaceRequest,
  forkSessionRequest,
  renameSessionRequest,
  continueElsewhereRequest,
  pinSessionRequest,
  editDeliveryRequest,
  promoteDeliveryRequest,
  settleSessionRequest,
  setSessionMcpRequest,
  sessionMcpView,
  sessionSchema,
  projectFilesSchema,
  selectedHumanPromptRequest,
  saveLayoutRequest,
  createSessionLinkRequest,
  agentProfileInputSchema,
  setTaskStatusRequest,
  setTaskArchivedRequest,
  setTaskSummaryRequest,
  appendLogRequest,
  editLogRequest,
  workLogPage,
  workerInfoSchema
} from '@agent-hub/contract';
import type { SessionEnvironmentDto } from '@agent-hub/contract';
import type { AuditAction, Deps, DomainError, LogAuthor, Principal, Project, Result, Subject, TaskStatus, Phase } from '@agent-hub/domain';
import { systemSubject, isSystem, loadAttention, markAttention, NEEDS_HUMAN, ATTENTION_SESSION_ID_MAX, workerMcpConfigs } from '@agent-hub/domain';
import type { AttentionStore, PullRequestRepository } from '@agent-hub/domain';
const NO_AUTH_SUBJECT = systemSubject('no-auth');
import {
  authorizeProject,
  authorizeSession,
  authorizeWorker,
  projectOfSessionOrigin,
  parseHubModel,
  sameModelScope,
  optionValues,
  can,
  forbidden,
  projectOfRef,
  projectReader,
  workerReader,
  inventoryViewer,
  redactInventory,
  workerCredentials,
  workerVersionStatus,
  ATTACHMENT_LIMITS,
  asProjectId,
  asSessionId,
  asTaskId,
  appendWorkLogUseCase,
  editWorkLogUseCase,
  changeSessionOption,
  switchSessionModel,
  projectOfSession,
  listAgentProfiles,
  createAgentProfile,
  updateAgentProfile,
  deleteAgentProfile,
  agentProfileForUse,
  browseDirectories,
  createDirectory,
  createProjectUseCase,
  setProjectRepoUseCase,
  setProjectDescriptionUseCase,
  createTaskUseCase,
  deriveSessionUseCase,
  resolveDefaultAgent,
  placeSession,
  checkModelOn,
  asAgentId,
  withActiveTask,
  err,
  prepareLongLivedWorkspaceUseCase,
  prepareTemporaryWorkspaceUseCase,
  deleteWorkspaceUseCase,
  listTeamWorkspacesUseCase,
  createTeamWorkspaceUseCase,
  linkWorkspaceUseCase,
  unlinkWorkspaceUseCase,
  transferWorkspaceUseCase,
  sweepTemporaryWorkspacesUseCase,
  cleanupPolicyUseCase,
  saveCleanupPolicyUseCase,
  sweepProjectUseCase,
  cleanupRecordsUseCase,
  workspaceChangesUseCase,
  workspaceViewsUseCase,
  forkSessionUseCase,
  renameSessionUseCase,
  continueElsewhereUseCase,
  interruptSessionUseCase,
  deleteSessionUseCase,
  pinSessionUseCase,
  settleSessionUseCase,
  setSessionMcpDisabledUseCase,
  listProjectFiles,
  listProjects,
  listWorkers,
  probeWorker,
  loadCanvas,
  linkSessionsUseCase,
  unlinkSessionsUseCase,
  loadHome,
  invalid,
  conflict,
  notFound,
  promptSessionUseCase,
  retryDeliveryNow,
  editQueuedDelivery,
  promoteQueuedDelivery,
  cancelDelivery,
  readSessionAttachment,
  saveLayoutUseCase,
  searchUseCase,
  metadataSearchUseCase,
  setTaskStatusUseCase,
  setTaskArchivedUseCase,
  type TaskArchiveBlockers,
  setTaskDefaultAgentUseCase,
  setTaskSummaryUseCase,
  setProjectPreviewPortUseCase,
  setProjectWorktreeUseCase,
  setProjectSubmodulesUseCase,
  setProjectChecksUseCase,
  setProjectDefaultAgentUseCase,
  setProjectAssetSetsUseCase,
  unavailable,
  updateProjectReposUseCase,
  retryWorkspaceSetupUseCase,
  newId,
  principalOfSubject
} from '@agent-hub/domain';
import type { StreamHub } from './stream-hub.ts';
import { installAuth, type SubjectOf } from './auth.ts';
import { installAdmin } from './admin.ts';
import { installTeam } from './team.ts';
import { installAccessRoutes } from './access-routes.ts';
import { installMessagingRoutes, type MessagingRouteDeps } from './messaging-routes.ts';
import { installBotRoutes, type BotsApi } from './bot-routes.ts';
import { installBotConversationRoutes } from './bot-conversation-routes.ts';
import { installBotsV2Routes } from './bots/routes.ts';
import type { BotsV2Service } from './bots/service.ts';
import type { BotConversationService } from './bot-conversation.ts';
import { installBotWorkRoutes } from './bot-work-routes.ts';
import { installModelFavoritesRoutes } from './model-favorites-routes.ts';
import { installThreadDraftRoutes } from './thread-draft-routes.ts';
import { installThreadLaunchRoutes } from './thread-launch-routes.ts';
import { installThreadTurnsRoutes } from './thread-turns-routes.ts';
import { installThreadOpenRoutes } from './thread-open-routes.ts';
import { installThreadForkConsentRoutes } from './thread-fork-consent-routes.ts';
import { installThreadToolPolicyRoutes } from './thread-tool-policy-routes.ts';
import { installLegacyThreadViewRoutes } from './legacy-thread-view-routes.ts';
import { installThreadEventsRoutes } from './thread-events-routes.ts';
import { installThreadApprovalRoutes } from './thread-approval-routes.ts';
import { installThreadOrganizationRoutes } from './thread-organization-routes.ts';
import { installThreadSteerRoutes } from './thread-steer-routes.ts';
import type { BotWorkService } from './bot-work.ts';
import { agentProfileDto } from './agent-ref-dto.ts';
import { installMemoryRoutes, type MemoryRouteDeps } from './memory-routes.ts';
import { installAssetRoutes, type AssetRouteOptions } from './assets.ts';
import { installAssetMarket } from './asset-market.ts';
import { RELAY_PATH, type ProviderWiringApi } from './providers.ts';
import { installEnrollment } from './enrollment.ts';
import { installRuntimeInstall } from './runtime-install.ts';
import { installManagedRuntimeAssetCachePolicy, installManagedRuntimeAssetRoutes, type ManagedRuntimeAssetsOptions } from './managed-runtime-assets.ts';
import { installComponents } from './components.ts';
import { installWorkerResources } from './worker-resources.ts';
import { installWorkerAgentRoutes, type WorkerAgentsApi } from './worker-agents-routes.ts';
import type { ComponentDeps, ProjectId, ResourceDeps, RuntimeInstallDeps } from '@agent-hub/domain';
import { installProjectDeletion } from './project-delete.ts';
import { installAccess } from './access.ts';
import type { DeleteProjectDeps } from '@agent-hub/domain';
import type { EnrollmentOptions } from './enrollment.ts';
import type { AdminOptions } from './admin.ts';
import { fail } from './http-error.ts';
import { noteProvenance, viaOfClient, recordSessionAction, refreshAuthors, refreshPreviewAuthors, sessionActivity, ipOf, viaSuffix } from './session-activity.ts';
import { applyStartExtras, checkStartExtras } from './session-start-extras.ts';
import { workspaceForApiStart } from './session-workspace.ts';
import type { SessionActivityOptions } from './session-activity.ts';
import type { AuthOptions } from './auth.ts';
import { installApiTokens } from './api-tokens.ts';
import { installOpenApi } from './openapi/app.ts';
import type { OpenApiOptions } from './openapi/app.ts';
import type { ApiTokenDeps } from '@agent-hub/domain';
import type { createWorkdirTerminalService } from './workdir-terminal-service.ts';
import type { TerminalBridge } from './terminal-bridge.ts';
import { installWorkdirTerminalAdmin, type WorkdirTerminalAdminOptions } from './workdir-terminal-admin.ts';
import { installDisabledWorktreePlanRoutes, installWorktreePlanRoutes } from './worktree-plan-routes.ts';
import type { createWorktreePlans } from './worktree-plans.ts';

export interface AppOptions {
  readonly turnStarts?: {
    list(sessionId:string, deliveryIds:readonly string[]):Readonly<Record<string,number>>;
    listCompleted(sessionId:string, deliveryIds:readonly string[]):Readonly<Record<string,{startedAt:number;endedAt:number}>>;
  };
  readonly browserOriginHost?: string;
  readonly developmentServices?: DevelopmentServicesRoutes;
  readonly installDevelopmentBrowser?: (app: Hono) => void;
  readonly terminalBridge?: Pick<TerminalBridge, 'available'>;
  readonly workdirTerminals?: ReturnType<typeof createWorkdirTerminalService>;
  readonly workdirTerminalAdmin?: WorkdirTerminalAdminOptions;
  readonly worktreePlans?: ReturnType<typeof createWorktreePlans>;
  readonly agentHandoff?: AgentHandoffService;
  readonly modelResume?: ReturnType<typeof createModelResume>;
  readonly taskArchiveBlockers?: TaskArchiveBlockers;
  readonly projectGitProbe?: ProjectGitProbeRouteOptions;
  readonly hubCredentials?: { readonly broker: Parameters<typeof installHubCredentialRoutes>[1]; readonly authorize: Parameters<typeof installHubCredentialRoutes>[3] };
  readonly deps: Deps;
  readonly hub: StreamHub;
  readonly token: string | null;
  /** 账号体系；给了就用登录态守 /api/*，不给退回只认共享 token（单测、旧部署）。 */
  readonly auth?: AuthOptions;
  /** 运营后台；只在有账号体系时装（要靠登录态认出主人）。 */
  readonly admin?: AdminOptions;
  /** 资产中心（/api/admin/assets/*，主人专用）；要有 admin 才装。 */
  readonly assets?: AssetRouteOptions;
  /** 模型提供商（ADR 0013）：/api/providers 与经 hub 中转的 /provider-relay。 */
  readonly providers?: ProviderWiringApi;
  /** 单台机器接入（接入码、专属凭据、吊销、引导脚本）；同样只在有账号体系时装。 */
  readonly enrollment?: EnrollmentOptions;
  /** 在机器上装 / 卸 agent 运行时（ADR 0010）；只在有账号体系时装。 */
  readonly runtimeInstall?: RuntimeInstallDeps;
  readonly managedRuntimeAssets?: ManagedRuntimeAssetsOptions;
  /** 运行时套件 P2：组件目录与组件任务。 */
  readonly components?: ComponentDeps;
  /** 机器资源历史与「满了拒绝新会话」开关（ADR 0014）。 */
  readonly resources?: ResourceDeps;
  /** 每台 Worker 的自定义运行时别名（CAP-1）：/api/workers/:workerId/agents。 */
  readonly workerAgents?: WorkerAgentsApi;
  /** 删除项目（要登录态记审计，所以同样只在有账号体系时装）。 */
  readonly projectDeletion?: Pick<DeleteProjectDeps, 'toolGrants' | 'audit'> & {
    /** 彻底删除项目连带删会话时，收掉这些会话的终端等资源。 */
    readonly onSessionsPurged?: (sessionIds: readonly string[]) => void;
  };
  /** Host / Origin 检查；不给就不查（单测里直接打 app.request）。 */
  readonly guard?: RequestGuard;
  /** 会话里「谁做的」：操作审计 + 作者名刷新；只在有账号体系时装。 */
  readonly activity?: SessionActivityOptions;
  /** 连接器（ADR 0032）：触发、关联项目、超额待批。 */
  readonly connectors?: Omit<ConnectorRouteDeps, 'deps'>;
  /** 可观测（ADR 0033）。关掉或读失败都不影响业务路由。 */
  readonly observe?: ObserveRouteOptions;
  /** 「等我处理」（ADR 0031 D1）。 */
  readonly attention?: { readonly store: AttentionStore; readonly pullRequests?: Pick<PullRequestRepository, 'byTask'> };
  /**
   * 等 agent 回报它改完之后的可调项。
   *
   * 换模型会连带改变别的项，所以「改成功了」这句话只有 agent 有资格说；
   * 这里等它的全量回报，而不是把用户选的值直接当成结果显示出去。
   */
  readonly waitOptions?: (sessionId: string) => Promise<void>;
  readonly optionConfirmations?: Pick<ReturnType<typeof import('./option-waiters.ts').createOptionWaiters>, 'serialize' | 'register'>;
  /** agent 间通信（ADR 0018）。 */
  readonly messaging?: Omit<MessagingRouteDeps, 'deps'>;
  readonly memory?: Omit<MemoryRouteDeps, 'deps'>;
  /** 群聊（ADR 0018 · 群组）。 */
  readonly groups?: GroupRouteDeps;
  /** 一等 bot（C3a）：/api/bots。 */
  readonly bots?: BotsApi;
  readonly botConversations?: BotConversationService;
  /** Bot v2（ADR 0040）：只在 AGENT_HUB_BOTS_V2=1 时传入。 */
  readonly botsV2?: BotsV2Service;
  readonly botWork?: BotWorkService;
  readonly modelFavorites?: Parameters<typeof installModelFavoritesRoutes>[1];
  readonly threadDrafts?: Parameters<typeof installThreadDraftRoutes>[1];
  readonly humanThreads?: {
    readonly open?: Parameters<typeof installThreadOpenRoutes>[1];
    readonly forkConsent?: Parameters<typeof installThreadForkConsentRoutes>[1];
    readonly getEmpty?: Parameters<typeof installThreadTurnsRoutes>[4];
    readonly toolPolicy?: Parameters<typeof installThreadToolPolicyRoutes>[1];
    readonly details?: Parameters<typeof installThreadDetailsRoutes>[1];
    readonly timing?: Parameters<typeof installThreadTurnTimingRoutes>[1];
    readonly automation?: Parameters<typeof installThreadAutomationRoutes>[1];
    readonly scripts?: Parameters<typeof installThreadProjectScriptsRoutes>[1];
    readonly collaboration?: Parameters<typeof installThreadCollaborationRoutes>[1];
    readonly organization: Parameters<typeof installThreadOrganizationRoutes>[1];
    readonly steer: Parameters<typeof installThreadSteerRoutes>[1];
    readonly launch: Parameters<typeof installThreadLaunchRoutes>[1];
    readonly turns: Parameters<typeof installThreadTurnsRoutes>[1];
    readonly dispatch: NonNullable<Parameters<typeof installThreadTurnsRoutes>[3]>;
    readonly events: Parameters<typeof installThreadEventsRoutes>[1];
    readonly approvals: Parameters<typeof installThreadApprovalRoutes>[1];
    readonly legacy: Parameters<typeof installLegacyThreadViewRoutes>[1];
    readonly identify: (sessionId: string) => { threadId: string; projectId: string } | null;
  };
  /** 上下文策略（ADR 0020）。 */
  readonly context?: ContextService;
  /** 工作空间文件浏览（ADR 0025）。 */
  readonly files?: WorkspaceFilesService;
  readonly diffReview?: import('@agent-hub/domain').DiffReviewStore;
  readonly git?: GitWorkflowService;
  readonly rewind?: RewindService;
  /** 项目主会话（workspace delegation A 阶段）：登记簿 + `/api/coordinators` 与首页主会话。 */
  readonly coordinators?: Omit<CoordinatorRouteDeps, 'deps'>;
  readonly workspaceDelegation?: Omit<DelegationRouteDeps, 'deps'>;
  readonly projectSessionGrants?: ProjectSessionGrantRoutes;
  readonly delegationPublish?: DelegationPublishRouteOptions;
  readonly delegationAcceptance?: DelegationAcceptanceRouteOptions;
  readonly delegationHandoff?: WorkspaceDelegationHandoffProjectionService;
  /** 开放 API（/openapi/v1 + MCP，ADR 0015）与设置页的令牌管理；要有账号体系。 */
  readonly openApi?: OpenApiOptions & { readonly manage: ApiTokenDeps };
  /**
   * 预览链接（docs/design/preview.md §4）：`/api/sessions/:sessionId/previews`。
   * 不给就不装这三条路由（预览转发本身由代理层负责）。
   *
   * 传法：`{ deps: { ...deps, previewLinks: store.previewLinks }, ports }`，
   * `ports` 一般来自 `parsePreviewPortRange(process.env.HUB_PREVIEW_PORTS, hubPort)`。
   * 可选再给 `deps.previewPortFree`（区间里被别的进程占住的端口跳过去）。
   */
  readonly previews?: PreviewApiOptions;
  /**
   * 会话服务（docs/design/session-service.md §4）：`/api/services/:serviceId` 与任务 / 会话下的列表。
   * 不给就不装这些路由。
   *
   * 传法：`{ deps: { ...deps, sessionServices: store.sessionServices } }`。
   */
  readonly services?: ServiceApiOptions;
}

/** prompt 路由里 bodyLimit 之前认出的发送人。 */
const senders = new WeakMap<Context, Principal | null>();

export const authorOf = (actor: Principal | null) =>
  actor ? { author: { id: actor.user.id, name: actor.user.displayName, ...(actor.via ? { via: actor.via.name } : {}) } } : {};

type Parsed<T> = { ok: true; value: T } | { ok: false; response: Response };
/** 契约里的 zod schema 只用到这一点点形状；server 不必直接依赖 zod。 */
interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/** 读请求体并按契约校验；不合法时直接给出统一的 400。 */
async function body<T>(c: Context, schema: Schema<T>): Promise<Parsed<T>> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, response: fail(c, { code: 'invalid', message: '请求体不合法' }) };
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp'
};

/** 附件只按扩展名认图片，其余一律当下载：不让上传的 html 在本站源下被渲染。 */
function mimeOf(path: string): string {
  return MIME_BY_EXT[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
}

export function createApp(options: AppOptions): Hono {
  const { deps, hub } = options;
  const app = new Hono();
  installManagedRuntimeAssetCachePolicy(app);

  // Include authentication/guard failures in the no-store policy as well.
  const threadPaths = ['/api/me/thread-drafts', '/api/me/thread-drafts/*', '/api/threads/*', '/api/legacy-threads/*', '/api/projects/:id/threads', '/api/me/thread-organization', '/api/me/thread-organization/*', '/api/me/thread-collaboration/*'];
  for (const path of threadPaths) {
    app.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store');
      await next();
    });
  }
  app.use('/api/sessions/:sessionId/terminal-availability', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use('/api/development-services/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });

  /** 项目级配置的审计（工作空间档位、准备命令重试）：目标是项目 / 工作空间，不是会话。 */
  const auditResource = async (c: Context, subject: Subject | null, action: AuditAction, target: string, detail: string): Promise<void> => {
    const audit = options.activity?.audit;
    const actor = principalOfSubject(subject);
    if (!audit || !actor) return;
    await audit.append({
      id: newId(),
      actorId: actor.user.id,
      actorEmail: actor.user.email,
      action,
      target,
      detail: viaSuffix(actor, detail),
      at: deps.now(),
      ip: ipOf(c),
      teamId: actor.user.teamId ?? null
    });
  };

  // 先于一切路由（包括静态页）：DNS 重绑定来的页面连 index.html 都不该拿到。
  // 只读请求不查 Origin（<img> 等跨站嵌入无害），会改东西的请求必须同站。
  app.use('*', async (c, next) => {
    const guard = options.guard;
    if (!guard) return next();
    const host = c.req.header('host');
    if (!guard.hostAllowed(host)) return c.text('Host 不在允许列表里（见 HUB_ALLOWED_HOSTS）', 403);
    const method = c.req.method;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !guard.originAllowed(c.req.header('origin'), host)) {
      return c.json({ error: { code: 'forbidden', message: '跨站请求被拒绝' } }, 403);
    }
    return next();
  });

  // 经 hub 中转的模型请求：不在 /api 下，凭句柄 + 令牌认（worker 发的请求不带 Origin）。
  if (options.providers) {
    const providers = options.providers;
    app.all(`${RELAY_PATH}/:handle/*`, (c) =>
      options.browserOriginHost && c.req.header('host')?.toLowerCase() === options.browserOriginHost ? c.notFound() : providers.relay(c));
  }

  // token 只在绑非 loopback 时才是必需的；main.ts 保证那种情况下一旦没配就不启动。
  let principalOf: (c: Context) => Principal | null = () => null;
  app.use('/api/me/model-favorites', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  // 没装账号系统（单人 / 共享 token 模式）：所有请求都是显式的系统主体。
  let subjectOf: SubjectOf = () => NO_AUTH_SUBJECT;
  if (options.auth) {
    ({ principalOf, subjectOf } = installAuth(app, options.auth));
    // Precondition, not an identity source: a frozen offline operation belongs
    // to the account that composed it even if another tab replaced the cookie.
    for (const path of threadPaths) app.use(path, async (c,next) => {
      const expected = c.req.header('x-hub-expected-account');
      if (expected !== undefined) {
        const actor = principalOf(c);
        if (!actor || actor.via || actor.user.id !== expected) return fail(c,forbidden('当前登录账号已变化，请返回原账号继续'));
      }
      await next();
    });
    // Independent terminals enforce their own cookie-only, project-read and
    // worker shell policy; generic project.update is not their permission.
    options.workdirTerminals?.install(app);
    app.get('/api/sessions/:sessionId/terminal-availability', async (c) => {
      const origin = c.req.header('origin');
      const host = c.req.header('host');
      const site = c.req.header('sec-fetch-site');
      if (site === 'cross-site' || site === 'same-site') return c.json({ available: false });
      if (origin) {
        try {
          const url = new URL(origin);
          const protocol = c.req.header('x-forwarded-proto') ?? new URL(c.req.url).protocol.slice(0, -1);
          if (!host || !['http', 'https'].includes(protocol) || url.protocol !== `${protocol}:` || url.host.toLowerCase() !== host.trim().toLowerCase()) return c.json({ available: false });
        } catch { return c.json({ available: false }); }
      }
      const available = await options.terminalBridge?.available(c.req.header('cookie'), c.req.param('sessionId')) ?? false;
      return c.json({ available });
    });
    // 授权中间件要先于下面所有路由注册（Hono 按注册顺序走）。
    // These routes enforce their own current Thread/Session, project and (for
    // execution) Worker permissions. General session.prompt is not a script grant.
    if (options.humanThreads?.scripts) installThreadProjectScriptsRoutes(app, options.humanThreads.scripts, principalOf);
    if (options.humanThreads?.details) installThreadDetailsRoutes(app, options.humanThreads.details, principalOf);
    if (options.humanThreads?.timing) installThreadTurnTimingRoutes(app, options.humanThreads.timing, principalOf);
    if (options.humanThreads?.automation) installThreadAutomationRoutes(app, options.humanThreads.automation, principalOf);
    if (options.humanThreads?.open) installThreadOpenRoutes(app, options.humanThreads.open, principalOf);
    if (options.humanThreads?.forkConsent) installThreadForkConsentRoutes(app, options.humanThreads.forkConsent, principalOf);
    if (options.humanThreads?.toolPolicy) installThreadToolPolicyRoutes(app, options.humanThreads.toolPolicy, principalOf);
    installAccess(app, deps, subjectOf);
    installDevelopmentServicesRoutes(app, options.developmentServices, principalOf);
    options.installDevelopmentBrowser?.(app);
    installHandoffMutationGate(app, deps, '/api', subjectOf);
    if (options.worktreePlans) installWorktreePlanRoutes(app, options.worktreePlans, subjectOf);
    if (options.agentHandoff) installAgentHandoffRoutes(app, options.agentHandoff, principalOf);
    if (options.projectGitProbe) installProjectGitProbeRoutes(app, options.projectGitProbe, subjectOf);
    if (options.hubCredentials) installHubCredentialRoutes(app, options.hubCredentials.broker, subjectOf, options.hubCredentials.authorize);
    if (options.admin) installAdmin(app, options.admin, principalOf);
    if (options.workdirTerminalAdmin) installWorkdirTerminalAdmin(app, options.workdirTerminalAdmin, principalOf);
    if (options.auth.team) installTeam(app, options.auth.team, principalOf);
    if (options.auth.accessAdmin) installAccessRoutes(app, options.auth.accessAdmin, subjectOf);
    if (options.messaging) installMessagingRoutes(app, { ...options.messaging, deps, users: options.auth.accounts.users }, subjectOf);
    if (options.connectors) installConnectorRoutes(app, { ...options.connectors, deps }, subjectOf);
    if (options.observe) installObserveRoutes(app, options.observe, subjectOf);
    if (options.memory) installMemoryRoutes(app, { ...options.memory, deps }, subjectOf);
    if (options.groups) installGroupRoutes(app, options.groups, subjectOf);
    if (options.coordinators) installCoordinatorRoutes(app, { deps, ...options.coordinators,
      onCreated: (c, actor, session) => noteProvenance(deps, options.activity, c, actor, session, viaOfClient(c))
    }, subjectOf);
    if (options.workspaceDelegation) installDelegationRoutes(app, { deps, ...options.workspaceDelegation }, subjectOf);
    if (options.projectSessionGrants) installProjectSessionGrantRoutes(app, options.projectSessionGrants, principalOf);
    if (options.delegationPublish) installDelegationPublishRoutes(app, options.delegationPublish, subjectOf);
    if (options.delegationAcceptance) installDelegationAcceptanceRoutes(app, options.delegationAcceptance, subjectOf);
    const delegationHandoff = options.delegationHandoff;
    if (delegationHandoff) app.get('/api/workspace-delegations/:delegationId/handoff', async (c) => {
      c.header('cache-control', 'no-store');
      const actor = principalOfSubject(subjectOf(c));
      if (actor === null || actor.via !== undefined) return fail(c, notFound('派工记录不存在'));
      try {
        const result = await delegationHandoff.read({ actorId: actor.user.id, delegationId: c.req.param('delegationId') });
        return result.ok ? c.json(result.value) : fail(c, result.error);
      } catch {
        return fail(c, unavailable('交接记录暂时不可用，请稍后重试'));
      }
    });
    if (options.bots) installBotRoutes(app, options.bots, subjectOf, { deps, groups: options.groups?.groups }, options.groups?.agentTokens, options.connectors?.hub);
    if (options.botConversations) installBotConversationRoutes(app, options.botConversations, principalOf);
    if (options.botsV2) installBotsV2Routes(app, options.botsV2, principalOf);
    if (options.botWork) installBotWorkRoutes(app, options.botWork, principalOf);
    if (options.modelFavorites) installModelFavoritesRoutes(app, options.modelFavorites, principalOf);
    if (options.threadDrafts) installThreadDraftRoutes(app, options.threadDrafts, principalOf);
    if (options.humanThreads) {
      if (options.humanThreads.collaboration) installThreadCollaborationRoutes(app, options.humanThreads.collaboration, principalOf);
      installThreadOrganizationRoutes(app, options.humanThreads.organization, principalOf);
      installThreadSteerRoutes(app, options.humanThreads.steer, principalOf);
      installThreadLaunchRoutes(app, options.humanThreads.launch, principalOf);
      installThreadTurnsRoutes(app, options.humanThreads.turns, principalOf, options.humanThreads.dispatch, options.humanThreads.getEmpty);
      installThreadEventsRoutes(app, options.humanThreads.events, principalOf);
      installThreadApprovalRoutes(app, options.humanThreads.approvals, principalOf);
      installLegacyThreadViewRoutes(app, options.humanThreads.legacy, principalOf);
    }
    if (options.context) installContextRoutes(app, options.context, subjectOf);
    if (options.files) installFilesRoutes(app, options.files, subjectOf);
    if (options.files && options.diffReview) installReviewRoutes(app, deps, options.files, options.diffReview, principalOf);
    if (options.git) installGitRoutes(app, options.git, subjectOf);
    if (options.rewind) installRewindRoutes(app, options.rewind, subjectOf, (c, subject, session, from, atSeq) =>
      noteProvenance(deps, options.activity, c, subject, session, 'rewind', { sessionId: from, atSeq }));
    if (options.admin && options.assets) installAssetRoutes(app, options.assets, principalOf);
    if (options.assets) installAssetMarket(app, options.assets.deps, principalOf);
    if (options.enrollment) installEnrollment(app, options.enrollment, principalOf);
    if (options.runtimeInstall) installRuntimeInstall(app, options.runtimeInstall, principalOf);
    if (options.components) installComponents(app, options.components, principalOf);
    if (options.resources) installWorkerResources(app, options.resources, principalOf);
    if (options.workerAgents) installWorkerAgentRoutes(app, options.workerAgents, principalOf);
    if (options.projectDeletion) installProjectDeletion(app, { ...deps, ...options.projectDeletion }, principalOf, options.projectDeletion.onSessionsPurged);
    if (options.openApi) {
      installApiTokens(app, options.openApi.manage, principalOf, options.openApi.settings ? { settings: options.openApi.settings } : {});
      installOpenApi(app, options.openApi, {
        deps,
        hub,
        activity: options.activity,
        providers: options.providers,
        projectDeletion: options.projectDeletion,
        waitOptions: options.waitOptions,
        assetReview: options.assets?.deps,
        components: options.components,
        git: options.git,
        files: options.files,
        ...(options.messaging ? { messaging: { bus: options.messaging.bus, messages: options.messaging.messages } } : {})
      });
    }
  } else if (options.observe) {
    installObserveRoutes(app, options.observe, subjectOf);
  }
  app.use('/api/*', async (c, next) => {
    if (options.auth || options.token === null) return next();
    // 只认请求头；查询串里的令牌会进访问日志、浏览器历史和 Referer（SEC-1a）。
    const offered = (c.req.header('authorization') ?? '') === `Bearer ${options.token}` ? options.token : '';
    if (!sameSecret(offered, options.token)) {
      return c.json({ error: { code: 'unauthorized', message: '缺少或错误的 token' } }, 401); // 不是领域错误，所以不走 fail()
    }
    return next();
  });
  if (!options.auth) installHandoffMutationGate(app, deps, '/api', subjectOf);
  installManagedRuntimeAssetRoutes(app, options.auth ? options.managedRuntimeAssets : undefined, principalOf);
  if (!options.auth) app.get('/api/sessions/:sessionId/terminal-availability', (c) => c.json({ available: false }));
  if (!options.auth || !options.hubCredentials) installDisabledHubCredentialRoutes(app);
  if (!options.auth || !options.worktreePlans) installDisabledWorktreePlanRoutes(app);

  if (options.services) {
    installServiceRoutes(
      app,
      {
        deps: options.services.deps,
        audit: (c, subject, action, target, detail) => auditResource(c, subject, action, target, detail),
      },
      subjectOf,
    );
  }

  app.get('/api/health', (c) => c.json({ ok: true }));
  options.providers?.install(app, subjectOf);
  if (options.previews) {
    installPreviewRoutes(
      app,
      {
        deps: options.previews.deps,
        ports: options.previews.ports,
        ...(options.previews.afterChange === undefined ? {} : { afterChange: options.previews.afterChange }),
        ...(options.previews.workflow === undefined ? {} : { workflow: options.previews.workflow }),
        ...(options.previews.navigationHost === undefined ? {} : { navigationHost: options.previews.navigationHost }),
        audit: (c, subject, action, target, detail) => auditResource(c, subject, action, target, detail),
      },
      subjectOf,
    );
  } else {
    app.get('/api/sessions/:sessionId/preview-workflow', (c) => c.json({ available: false, targets: [] }));
    app.post('/api/sessions/:sessionId/preview-workflow', (c) => c.json({ error: { code: 'not_found', message: '预览工作流不可用' } }, 404));
  }

  app.get('/api/home', async (c) => {
    const subject = subjectOf(c);
    const coordinators = options.coordinators;
    // 首页里的主会话只认登记簿 + 复核过的会话；普通无任务容器会话不会被带出来。
    const registered = coordinators
      ? async (projectId: ProjectId) => {
          const listed = await coordinatorSessionsUseCase(deps, coordinators.coordinators, { projectId, actor: subject });
          return listed.ok ? listed.value : [];
        }
      : undefined;
    const home = await loadHome(deps, undefined, await projectReader(deps.access, subject), registered);
    return c.json(homeSchema.parse({ ...home, ...(options.auth && options.worktreePlans ? { worktreePlansAvailable: true } : {}) }));
  });

  // 目录选择器（S2.1）：让人从真实目录里挑，而不是手打一个可能会错的路径。
  // 多机：带 workerId 就去那台 Worker 上浏览（经 WebSocket 问它），不带就是 Server 本机。
  app.get('/api/fs/directories', async (c) => {
    const requested = c.req.query('path') ?? '';
    const workerId = c.req.query('workerId') ?? '';
    const result = await browseDirectories(deps, {
      workerId: workerId === '' ? null : workerId,
      path: requested === '' ? '' : requested.startsWith('/') ? requested : resolve(requested),
      home: homedir(),
      project: c.req.query('project') ?? ''
    });
    return result.ok ? c.json(directoryListingSchema.parse(result.value)) : fail(c, result.error);
  });

  // 目录选择器里的「新建文件夹」：只建一层，只能建在那台机器的 roots 里（realpath 校验，软链接逃逸算外面）。
  app.post('/api/fs/directories', async (c) => {
    const input = await body(c, makeDirectoryRequest);
    if (!input.ok) return input.response;
    const result = await createDirectory(deps, { ...input.value, home: homedir() });
    return result.ok ? c.json(result.value, 201) : fail(c, result.error);
  });

  // `@` 引用选择器：项目里的文件，按名字模糊匹配。
  app.get('/api/projects/:projectId/files', async (c) => {
    const sessionId = c.req.query('sessionId');
    const result = await listProjectFiles(
      deps,
      asProjectId(c.req.param('projectId')),
      c.req.query('q') ?? '',
      sessionId ? asSessionId(sessionId) : undefined
    );
    return result.ok ? c.json(projectFilesSchema.parse(result.value)) : fail(c, result.error);
  });

  app.get('/api/workers', async (c) => {
    const subject = subjectOf(c);
    const readable = await workerReader(deps.access, subject);
    const fullInventory = await inventoryViewer(deps.access, subject);
    const credentials = options.enrollment ? await workerCredentials({ enrollment: options.enrollment.deps.enrollment }) : new Map();
    const workerControl = options.admin?.deps.workers;
    const hubBuild = workerControl?.hubBuild() ?? null;
    const actionContext = {
      access: deps.access,
      subject,
      principal: principalOf(c),
      now: deps.now(),
      hubCommit: hubBuild?.commit ?? null,
      canRotate: typeof workerControl?.rotateCredential === 'function' || typeof options.enrollment?.deps.workers.rotateCredential === 'function'
    };
    const workers = [];
    for (const worker of await listWorkers(deps)) {
      if (!(await readable(worker.workerId))) continue;
      const actions = await workerActionsFor(worker, { ...actionContext, credential: credentials.get(worker.workerId) ?? null });
      const view = (await fullInventory(worker))
        ? (worker.runtimeJob?.component ? { ...worker, runtimeJob: { ...worker.runtimeJob, componentId: worker.runtimeJob.component.componentId } } : worker)
        : redactInventory(worker);
      workers.push({ ...view, actions, versionStatus: hubBuild ? workerVersionStatus(worker, hubBuild) : 'unknown' });
    }
    return c.json(workerInfoSchema.array().parse(workers));
  });
  // 「重新检测」：只发指令，结果经 Worker 的 agent 清单异步回来，界面过一会儿再拉 /api/workers。
  app.post('/api/workers/:id/probe', async (c) => {
    const result = await probeWorker(deps, c.req.param('id'));
    return result.ok ? c.json({ ok: true }, 202) : fail(c, result.error);
  });

  app.get('/api/projects', async (c) => {
    const result = await listProjects(deps);
    const readable = await projectReader(deps.access, subjectOf(c));
    return result.ok ? c.json(result.value.filter(readable).map(projectDto)) : fail(c, result.error);
  });

  app.post('/api/projects', async (c) => {
    const input = await body(c, createProjectRequest);
    if (!input.ok) return input.response;
    const actor = subjectOf(c);
    if (!can(actor, 'project.create')) return fail(c, forbidden('你没有权限新建项目'));
    const result = await createProjectUseCase(deps, { ...input.value, actor });
    return result.ok ? c.json(projectDto(result.value), 201) : fail(c, result.error);
  });

  // 绑定 / 改 / 解除项目仓库：只影响以后新建的工作空间。
  app.put('/api/projects/:projectId/repo', async (c) => {
    const input = await body(c, setProjectRepoRequest);
    if (!input.ok) return input.response;
    const result = await setProjectRepoUseCase(deps, { projectId: c.req.param('projectId'), ...input.value });
    // 出站一律 projectDto：仓库上的令牌名（tokenSecret）不出去，只给 hasToken。
    return result.ok ? c.json(projectDto(result.value)) : fail(c, result.error);
  });

  // 改项目说明（项目设置）
  app.put('/api/projects/:projectId/description', async (c) => {
    const input = await body(c, setProjectDescriptionRequest);
    if (!input.ok) return input.response;
    const result = await setProjectDescriptionUseCase(deps, { projectId: c.req.param('projectId'), ...input.value });
    return result.ok ? c.json(projectDto(result.value)) : fail(c, result.error);
  });

  // 改项目的工作空间档位 / 准备命令（docs/design/worktree.md §3）：只影响以后新建的临时工作空间。
  // 同一请求也可以带仓库清单（docs/design/multi-repo.md §11.2）。
  app.patch('/api/projects/:projectId', async (c) => {
    const input = await body(c, setProjectWorktreeRequest);
    if (!input.ok) return input.response;
    const projectId = c.req.param('projectId');
    const subject = subjectOf(c);
    const project = await deps.projects.byId(asProjectId(projectId));
    const allowed = await authorizeProject(deps.access, subject, project, 'project.update');
    if (!allowed.ok) return fail(c, allowed.error);
    let current: Result<Project, DomainError> = allowed;
    if (input.value.worktree !== undefined) {
      current = await setProjectWorktreeUseCase(deps, { projectId, worktree: input.value.worktree });
      if (current.ok) {
        const config = current.value.worktree;
        const detail = config ? `${config.mode}${config.setup ? ` · 准备命令 ${config.setup.command.slice(0, 40)}` : ''}` : '清空';
        await auditResource(c, subject, 'project.worktree', projectId, detail);
      }
    }
    if (current.ok && input.value.previewPort !== undefined) {
      current = await setProjectPreviewPortUseCase(deps, { projectId, previewPort: input.value.previewPort });
      if (current.ok) await auditResource(c, subject, 'project.preview_port', projectId, current.value.previewPort === null || current.value.previewPort === undefined ? '清空' : String(current.value.previewPort));
    }
    if (current.ok && (input.value.repos !== undefined || input.value.primaryRepoId !== undefined)) {
      current = await updateProjectReposUseCase(deps, {
        projectId,
        repos: input.value.repos ?? current.value.repos,
        ...(input.value.primaryRepoId !== undefined ? { primaryRepoId: input.value.primaryRepoId } : {})
      });
      if (current.ok) {
        const detail = current.value.repos.length === 0 ? '清空' : current.value.repos.map((repo) => repo.name).join(', ');
        await auditResource(c, subject, 'project.repos', projectId, detail);
      }
    }
    // 项目声明的检查命令（issue #216 P1）：空数组 = 清掉。
    // 审计沿用现有的 project.worktree（项目开发配置），不新增审计动作。
    if (current.ok && input.value.checks !== undefined) {
      current = await setProjectChecksUseCase(deps, { projectId, checks: input.value.checks });
      if (current.ok) {
        const detail = current.value.checks.length === 0 ? '清空检查命令' : `检查命令：${current.value.checks.join(' · ').slice(0, 200)}`;
        await auditResource(c, subject, 'project.worktree', projectId, detail);
      }
    }
    if (current.ok && input.value.defaultAgent !== undefined) {
      current = await setProjectDefaultAgentUseCase(deps, { projectId, defaultAgent: input.value.defaultAgent });
      if (current.ok) {
        const agent = current.value.defaultAgent ?? null;
        await auditResource(c, subject, 'project.worktree', projectId, agent === null ? '清空默认 Agent' : `默认 Agent：${agent.runtime} · ${agent.model === '' ? '运行时默认模型' : agent.model}`);
      }
    }
    if (current.ok && input.value.submodules !== undefined) {
      current = await setProjectSubmodulesUseCase(deps, { projectId, submodules: input.value.submodules });
      if (current.ok) {
        const mode = current.value.submodules === 'recursive' ? 'recursive' : 'off';
        await auditResource(c, subject, 'project.worktree', projectId, `子模块：${mode}`);
      }
    }
    if (current.ok && input.value.assetSetIds !== undefined) {
      if (!subject) return fail(c, forbidden('请先登录'));
      const assetSets = options.assets?.assetSets;
      if (!assetSets) return fail(c, unavailable('资产组合尚未就绪'));
      current = await setProjectAssetSetsUseCase({ assetSets, projects: deps.projects }, subject, projectId, input.value.assetSetIds);
      if (current.ok) {
        const ids = current.value.assetSetIds;
        await auditResource(c, subject, 'project.asset_sets', projectId, ids.length === 0 ? '清空' : `资产组合：${ids.join(', ')}`);
      }
    }
    return current.ok ? c.json(projectDto(current.value)) : fail(c, current.error);
  });

  // 重跑准备命令（docs/design/worktree.md §4）：只对准备失败的工作空间有效。
  // 授权（平台建的临时空间、所属项目的 project.update、机器的 worker.use）由用例统一判定。
  app.post('/api/workspaces/:workspaceId/setup/retry', async (c) => {
    const workspaceId = c.req.param('workspaceId');
    const subject = subjectOf(c);
    const result = await retryWorkspaceSetupUseCase(deps, { workspaceId, actor: subject });
    if (result.ok) {
      const setup = result.value.setup;
      // 审计只记结果和退出码，不记完整输出（里面可能有命令打印的东西）
      const detail = setup ? `${setup.state}${setup.exitCode === null ? '' : ` · exit ${setup.exitCode}`}` : '';
      await auditResource(c, subject, 'workspace.setup', workspaceId, detail);
    }
    return result.ok ? c.json(workspaceSchema.parse(result.value)) : fail(c, result.error);
  });

  // 运行面板：项目名下的工作空间 + 谁正在里面跑（并发警告）。
  app.get('/api/projects/:projectId/workspaces', async (c) => {
    const result = await workspaceViewsUseCase(deps, c.req.param('projectId'));
    return result.ok ? c.json(workspaceViewSchema.array().parse(result.value)) : fail(c, result.error);
  });

  // 新建持久工作空间：新建托管目录（create）或关联已有目录（link）。
  app.post('/api/projects/:projectId/workspaces', async (c) => {
    const input = await body(c, createWorkspaceRequest);
    if (!input.ok) return input.response;
    const request = input.value;
    const result =
      request.kind === 'temporary'
        ? await prepareTemporaryWorkspaceUseCase(deps, {
            projectId: c.req.param('projectId'),
            taskId: request.taskId,
            workerId: request.workerId,
            home: homedir(),
            // 显式「新建临时空间」= 要一个一次性目录：默认隔离；derive 自己按项目档位走。
            // mode=empty 是调用方明确只要空目录，原样交给 domain（没选档位才落 isolated）。
            mode: request.mode ?? 'isolated',
            actor: subjectOf(c)
          })
        : await prepareLongLivedWorkspaceUseCase(deps, {
            projectId: c.req.param('projectId'),
            workerId: request.workerId,
            plan: request.mode === 'link' ? { mode: 'link', path: request.path ?? '' } : request.path?.trim() ? { mode: 'create', path: request.path } : { mode: 'create' },
            skipRepo: request.mode === 'empty',
            home: homedir(),
            actor: subjectOf(c)
          });
    return result.ok ? c.json(workspaceSchema.parse(result.value), 201) : fail(c, result.error);
  });

  // 删之前看看会丢什么（强制删除的二次确认里列出来）
  app.get('/api/workspaces/:workspaceId/changes', async (c) => {
    const member = c.req.query('member');
    const result = await workspaceChangesUseCase(deps, c.req.param('workspaceId'), member && member.trim() !== '' ? member : undefined);
    return result.ok ? c.json(workspaceChangesSchema.parse(result.value)) : fail(c, result.error);
  });

  // 移除工作空间：只移除登记 / 连目录一起删（平台建的才行）/ 强制删除
  app.post('/api/workspaces/:workspaceId/remove', async (c) => {
    const input = await body(c, removeWorkspaceRequest);
    if (!input.ok) return input.response;
    const result = await deleteWorkspaceUseCase(deps, { workspaceId: c.req.param('workspaceId'), ...input.value, actor: subjectOf(c) });
    return result.ok ? c.json(workspaceSchema.parse(result.value)) : fail(c, result.error);
  });

  // 团队工作空间（ADR 0026）：列表 / 团队里新建
  app.get('/api/workspaces', async (c) => {
    const result = await listTeamWorkspacesUseCase(deps, subjectOf(c));
    return result.ok ? c.json(teamWorkspaceViewSchema.array().parse(result.value)) : fail(c, result.error);
  });
  app.post('/api/workspaces', async (c) => {
    const input = await body(c, createTeamWorkspaceRequest);
    if (!input.ok) return input.response;
    const request = input.value;
    const result = await createTeamWorkspaceUseCase(deps, {
      actor: subjectOf(c),
      workerId: request.workerId,
      plan: request.mode === 'link' ? { mode: 'link', path: request.path ?? '' } : request.path?.trim() ? { mode: 'create', path: request.path } : { mode: 'create' },
      repoUrl: request.repoUrl ?? null,
      branch: request.branch ?? null,
      name: request.name ?? null,
      projectId: request.projectId ?? null,
      home: homedir()
    });
    return result.ok ? c.json(workspaceSchema.parse(result.value), 201) : fail(c, result.error);
  });
  // 关联 / 取消关联（项目设置 · 工作空间；Q4：对项目有 project.update 且看得见工作空间）
  app.put('/api/projects/:projectId/workspaces/:workspaceId', async (c) => {
    const result = await linkWorkspaceUseCase(deps, { actor: subjectOf(c), projectId: c.req.param('projectId'), workspaceId: c.req.param('workspaceId') });
    return result.ok ? c.json(workspaceSchema.parse(result.value)) : fail(c, result.error);
  });
  app.delete('/api/projects/:projectId/workspaces/:workspaceId', async (c) => {
    const result = await unlinkWorkspaceUseCase(deps, { actor: subjectOf(c), projectId: c.req.param('projectId'), workspaceId: c.req.param('workspaceId') });
    return result.ok ? c.json(workspaceSchema.parse(result.value)) : fail(c, result.error);
  });
  // 转移归属：一个目录同一时间只属于一个项目（独占），换项目要走这里
  app.post('/api/projects/:projectId/workspaces/:workspaceId/transfer', async (c) => {
    const subject = subjectOf(c);
    const result = await transferWorkspaceUseCase(deps, { actor: subject, projectId: c.req.param('projectId'), workspaceId: c.req.param('workspaceId') });
    if (result.ok) await auditResource(c, subject, 'workspace.transfer', c.req.param('workspaceId'), `→ ${c.req.param('projectId')}`);
    return result.ok ? c.json(workspaceSchema.parse(result.value)) : fail(c, result.error);
  });
  // 组合工作空间（多仓库）：建组 / 重试 / 删组（docs/design/multi-repo.md §4–§6）
  installWorkspaceGroupRoutes(app, { deps, audit: auditResource }, subjectOf);
  installProjectReposRoutes(app, { deps, audit: auditResource }, subjectOf);

  // 立刻清理一次（项目设置里「重新检查」）
  app.post('/api/workspaces/sweep', async (c) => c.json(await sweepTemporaryWorkspacesUseCase(deps)));
  // 清理规则 / 立即清理 / 清理记录（ADR 0027 阶段 3）
  app.get('/api/projects/:projectId/cleanup', async (c) => {
    const result = await cleanupPolicyUseCase(deps, subjectOf(c), c.req.param('projectId'));
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });
  app.put('/api/projects/:projectId/cleanup', async (c) => {
    const input = await body(c, cleanupPolicyRequest);
    if (!input.ok) return input.response;
    const result = await saveCleanupPolicyUseCase(deps, subjectOf(c), c.req.param('projectId'), input.value);
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });
  app.post('/api/projects/:projectId/cleanup/sweep', async (c) => {
    const result = await sweepProjectUseCase(deps, subjectOf(c), c.req.param('projectId'));
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });
  app.get('/api/projects/:projectId/cleanup/records', async (c) => {
    const result = await cleanupRecordsUseCase(deps, subjectOf(c), c.req.param('projectId'));
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });

  app.get('/api/projects/:projectId/canvas', async (c) => {
    const includeSide = c.req.query('includeSide') === '1' || c.req.query('includeSide') === 'true';
    const coordinators = options.coordinators?.coordinators;
    const actor = subjectOf(c);
    const registeredCoordinators = coordinators ? async (projectId: ProjectId) => {
      const listed = await coordinatorSessionsUseCase(deps, coordinators, { projectId, actor });
      return listed.ok ? listed.value : [];
    } : undefined;
    const result = await loadCanvas(deps, c.req.param('projectId'), { includeSide, registeredCoordinators });
    if (!result.ok) return fail(c, result.error);
    return c.json({ ...result.value, previews: await refreshPreviewAuthors(options.activity, result.value.previews) });
  });

  app.put('/api/projects/:projectId/layout', async (c) => {
    const input = await body(c, saveLayoutRequest);
    if (!input.ok) return input.response;
    return c.json(await saveLayoutUseCase(deps, c.req.param('projectId'), input.value));
  });

  // 会话连线：画布拖线与对话页选择器共用。关系无向、项目级，跨 owner 允许；
  // 这里只要求 agent.message.send（和消息本身一致），发消息时仍会再查双方权限。
  app.post('/api/projects/:projectId/session-links', async (c) => {
    const input = await body(c, createSessionLinkRequest);
    if (!input.ok) return input.response;
    const projectId = c.req.param('projectId');
    const project = await deps.projects.byId(asProjectId(projectId));
    const allowed = await authorizeProject(deps.access, subjectOf(c), project, 'agent.message.send');
    if (!allowed.ok) return fail(c, allowed.error);
    const result = await linkSessionsUseCase(deps, projectId, input.value.aSessionId, input.value.bSessionId, principalOf(c)?.user.id ?? null);
    return result.ok ? c.json(result.value, 201) : fail(c, result.error);
  });

  app.delete('/api/projects/:projectId/session-links/:a/:b', async (c) => {
    const projectId = c.req.param('projectId');
    const project = await deps.projects.byId(asProjectId(projectId));
    const allowed = await authorizeProject(deps.access, subjectOf(c), project, 'agent.message.send');
    if (!allowed.ok) return fail(c, allowed.error);
    const result = await unlinkSessionsUseCase(deps, projectId, c.req.param('a'), c.req.param('b'));
    return result.ok ? c.json({ ok: true }) : fail(c, result.error);
  });

  /** 列表视图与 Cmd+K 的同一个后端：按任务标题/目标 + 会话里说过的话搜。 */
  app.get('/api/search', async (c) => {
    const result = await searchUseCase(deps, {
      projectId: c.req.query('projectId') ?? '',
      query: c.req.query('q') ?? ''
    });
    return result.ok ? c.json(searchResponseSchema.parse({ hits: result.value })) : fail(c, result.error);
  });

  /** 快速跳转：项目名 / 任务标题 / 会话标题或精确 id；不读正文，按可见项目分组返回。 */
  app.get('/api/metadata-search', async (c) => {
    const rawLimit = c.req.query('limit');
    const limitPerGroup = rawLimit === undefined || rawLimit === '' ? undefined : Number(rawLimit);
    const result = await metadataSearchUseCase(deps, subjectOf(c), {
      query: c.req.query('q') ?? '',
      ...(limitPerGroup === undefined ? {} : { limitPerGroup })
    });
    return result.ok ? c.json(metadataSearchResponseSchema.parse(result.value)) : fail(c, result.error);
  });

  app.post('/api/tasks', async (c) => {
    const input = await body(c, createTaskRequest);
    if (!input.ok) return input.response;
    const result = await createTaskUseCase(deps, { ...input.value, ownerId: principalOf(c)?.user.id ?? null });
    return result.ok ? c.json(result.value, 201) : fail(c, result.error);
  });

  // 工作日志：倒序分页；人写的 author 由服务端按登录身份填，客户端不能冒名。
  const userAuthor = (c: Context): LogAuthor => {
    const principal = principalOf(c);
    return { kind: 'user', userId: principal?.user.id ?? null, name: principal?.user.displayName ?? null };
  };

  app.get('/api/tasks/:taskId/log', async (c) => {
    const taskId = asTaskId(c.req.param('taskId'));
    if (!(await deps.tasks.byId(taskId))) return fail(c, { code: 'not_found', message: '任务不存在' });
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
    const before = c.req.query('beforeSeq');
    const entries = await deps.workLog.list(taskId, {
      limit,
      beforeSeq: before ? Number(before) : undefined,
      includeSuperseded: c.req.query('history') === '1'
    });
    const last = entries.at(-1);
    return c.json(workLogPage.parse({ entries, nextBeforeSeq: entries.length === limit && last ? last.seq : null }));
  });

  app.post('/api/tasks/:taskId/log', async (c) => {
    const input = await body(c, appendLogRequest);
    if (!input.ok) return input.response;
    const result = await appendWorkLogUseCase(deps, {
      taskId: asTaskId(c.req.param('taskId')),
      author: userAuthor(c),
      body: input.value.body,
      links: input.value.links,
      sessionId: input.value.sessionId ? asSessionId(input.value.sessionId) : null
    });
    return result.ok ? c.json(result.value, 201) : fail(c, result.error);
  });

  app.patch('/api/tasks/:taskId/log/:entryId', async (c) => {
    const input = await body(c, editLogRequest);
    if (!input.ok) return input.response;
    const result = await editWorkLogUseCase(deps, { entryId: c.req.param('entryId'), body: input.value.body, author: userAuthor(c) });
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });

  app.patch('/api/tasks/:taskId/summary', async (c) => {
    const input = await body(c, setTaskSummaryRequest);
    if (!input.ok) return input.response;
    const result = await setTaskSummaryUseCase(deps, asTaskId(c.req.param('taskId')), input.value.summary);
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });

  // 任务默认 Agent：覆盖项目默认；会话里显式选的仍然优先。
  app.patch('/api/tasks/:taskId/default-agent', async (c) => {
    const input = await body(c, setDefaultAgentRequest);
    if (!input.ok) return input.response;
    const taskId = asTaskId(c.req.param('taskId'));
    const task = await deps.tasks.byId(taskId);
    if (task === null) return fail(c, notFound('任务不存在'));
    const subject = subjectOf(c);
    const project = await deps.projects.byId(task.projectId);
    const allowed = await authorizeProject(deps.access, subject, project, 'project.update');
    if (!allowed.ok) return fail(c, allowed.error);
    const result = await setTaskDefaultAgentUseCase(deps, taskId, input.value.defaultAgent);
    if (result.ok) {
      const agent = result.value.defaultAgent ?? null;
      await auditResource(c, subject, 'project.worktree', taskId, agent === null ? '清空默认 Agent' : `默认 Agent：${agent.runtime} · ${agent.model === '' ? '运行时默认模型' : agent.model}`);
    }
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });

  app.patch('/api/tasks/:taskId/status', async (c) => {
    const input = await body(c, setTaskStatusRequest);
    if (!input.ok) return input.response;
    const status: TaskStatus = input.value.status;
    const result = await setTaskStatusUseCase(deps, asTaskId(c.req.param('taskId')), status, 'user', input.value.note, {
      label: principalOf(c)?.user.displayName ?? ''
    });
    // 任务结束：顺手清理它的临时工作空间（不等结果；有改动的会标「已保留」）
    if (result.ok && (status === 'done' || status === 'abandoned')) {
      void sweepTemporaryWorkspacesUseCase(deps, { taskId: result.value.id }).catch(() => undefined);
    }
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });

  app.post('/api/tasks/:taskId/archive', async (c) => {
    const blockers = options.taskArchiveBlockers;
    if (!blockers) return fail(c, unavailable('任务归档暂不可用'));
    const input = await body(c, setTaskArchivedRequest);
    if (!input.ok) return input.response;
    const taskId = asTaskId(c.req.param('taskId'));
    const task = await deps.tasks.byId(taskId);
    if (!task) return fail(c, notFound('任务不存在'));
    const allowed = await authorizeProject(deps.access, subjectOf(c), await deps.projects.byId(task.projectId), 'task.update');
    if (!allowed.ok) return fail(c, allowed.error);
    const result = await setTaskArchivedUseCase(deps, blockers, taskId, input.value.archived, principalOf(c)?.user.displayName);
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });

  app.get('/api/agent-profiles', async (c) => {
    const ownerId = principalOf(c)?.user.id ?? null;
    const result = await listAgentProfiles(deps, ownerId);
    return result.ok ? c.json(result.value.map(agentProfileDto)) : fail(c, result.error);
  });

  app.post('/api/agent-profiles', async (c) => {
    const input = await body(c, agentProfileInputSchema);
    if (!input.ok) return input.response;
    const ownerId = principalOf(c)?.user.id ?? null;
    const result = await createAgentProfile(deps, ownerId, input.value);
    return result.ok ? c.json(agentProfileDto(result.value), 201) : fail(c, result.error);
  });

  app.patch('/api/agent-profiles/:profileId', async (c) => {
    const input = await body(c, agentProfileInputSchema);
    if (!input.ok) return input.response;
    const ownerId = principalOf(c)?.user.id ?? null;
    const result = await updateAgentProfile(deps, ownerId, c.req.param('profileId'), input.value);
    return result.ok ? c.json(agentProfileDto(result.value)) : fail(c, result.error);
  });

  app.delete('/api/agent-profiles/:profileId', async (c) => {
    const ownerId = principalOf(c)?.user.id ?? null;
    const result = await deleteAgentProfile(deps, ownerId, c.req.param('profileId'));
    return result.ok ? c.json({ ok: true }) : fail(c, result.error);
  });

  app.post('/api/projects/:projectId/session-tabs', async (c) => {
    const input = await body(c, createSessionTabRequest);
    if (!input.ok) return input.response;
    const actor = subjectOf(c);
    const project = await deps.projects.byId(asProjectId(c.req.param('projectId')));
    const permission = await authorizeProject(deps.access, actor, project, 'session.create');
    if (!permission.ok) return fail(c, permission.error);
    if (!project) return fail(c, notFound('项目不存在'));
    const task = await deps.tasks.byId(asTaskId(input.value.taskId));
    if (!task || task.projectId !== project.id) return fail(c, notFound('任务不存在'));
    if (task.archivedAt != null) return fail(c, conflict('任务已归档，请恢复后再继续'));
    const workers = await deps.gateway.status();
    const worker = workers.find((item) => item.workerId === input.value.workerId && item.state === 'online');
    if (!worker) return fail(c, conflict('指定的机器不在线'));
    const workerAllowed = await authorizeWorker(deps.access, actor, worker.workerId);
    if (!workerAllowed.ok) return fail(c, workerAllowed.error);
    const effective = await resolveDefaultAgent(deps, { project, task, explicit: { runtime: input.value.agentId, model: input.value.model ?? '' } });
    const model = effective.effective.model;
    const descriptor = deps.agents.descriptor(asAgentId(input.value.agentId));
    if (!descriptor || descriptor.capabilities.prompt.state === 'denied') return fail(c, conflict('指定的运行时不可用'));
    const allowed = await options.providers?.checkModel(actor, model, task.id);
    if (allowed && !allowed.ok) return fail(c, allowed.error);
    // Check runtime/model on the named machine before creating an empty directory.
    const placed = placeSession(workers, { agentId: input.value.agentId, requested: worker.workerId, projectWorker: worker.workerId, model });
    if (!placed.ok) return fail(c, placed.error);
    const checked = checkModelOn(workers, worker.workerId, asAgentId(input.value.agentId), model, allowed?.ok ? allowed.value : undefined);
    if (!checked.ok) return fail(c, checked.error);
    let placement = input.value.placement;
    if (placement.kind === 'chat-only') {
      const prepared = await withActiveTask(deps, task.id, async () => {
        const current = await deps.tasks.byId(task.id);
        if (!current || current.projectId !== project.id) return err(notFound('任务不存在'));
        const online = (await deps.gateway.status()).some((item) => item.workerId === worker.workerId && item.state === 'online');
        if (!online) return err(conflict('指定的机器不在线'));
        return prepareTemporaryWorkspaceUseCase(deps, { projectId: project.id, taskId: task.id, workerId: worker.workerId, home: homedir(), mode: 'empty', actor });
      });
      if (!prepared.ok) return fail(c, prepared.error);
      placement = { kind: 'workspace', workspaceId: prepared.value.id };
    }
    const result = await deriveSessionUseCase(deps, {
      taskId: task.id, agentId: input.value.agentId, model, workerId: worker.workerId, actor,
      tabPlacement: { projectId: project.id, workerId: worker.workerId, placement },
      ...(allowed?.ok && allowed.value ? { hubProtocol: allowed.value } : {})
    });
    if (!result.ok) return fail(c, result.error);
    await recordSessionAction(deps, options.activity, c, actor, 'session.start', result.value.id, '');
    await noteProvenance(deps, options.activity, c, actor, result.value, viaOfClient(c));
    return c.json(result.value, 201);
  });

  app.post('/api/sessions/derive', async (c) => {
    const input = await body(c, selectedHumanDeriveSessionRequest);
    if (!input.ok) return input.response;
    const actor = subjectOf(c);
    // workspaceMode 是「现建一个临时工作空间」的档位；指定了 workspaceId 就用指定那个。
    const { workspaceMode, handle, linkWith, repoId, firstPrompt, ...derive } = input.value;
    const extras = { handle, linkWith };
    const linkIds = await checkStartExtras(deps, options.messaging?.messages, derive.taskId, extras, actor);
    if (!linkIds.ok) return fail(c, linkIds.error);
    let workspaceId = derive.workspaceId ?? null;
    if (repoId) {
      const placed = await workspaceForApiStart(deps, { ...derive, repoId }, actor);
      if (!placed.ok) return fail(c, placed.error);
      workspaceId = placed.value;
    }
    if (!workspaceId && workspaceMode) {
      const task = await deps.tasks.byId(asTaskId(derive.taskId));
      if (!task) return fail(c, notFound('任务不存在'));
      const prepared = await prepareTemporaryWorkspaceUseCase(deps, {
        projectId: task.projectId,
        taskId: task.id,
        workerId: derive.workerId ?? null,
        home: homedir(),
        mode: workspaceMode,
        actor
      });
      if (!prepared.ok) return fail(c, prepared.error);
      workspaceId = prepared.value.id;
    }
    // 开放 API / 脚本建会话往往只给 taskId：项目没绑长期工作目录时按界面默认现建一个，
    // 别让调用方先猜着去建工作空间（MCP 的 session_start 就是这条路）。
    if (!workspaceId && workspaceMode === undefined && !repoId) {
      const placed = await workspaceForApiStart(deps, derive, actor);
      if (!placed.ok) return fail(c, placed.error);
      workspaceId = placed.value ?? workspaceId;
    }
    let modelForCheck = derive.model;
    if (derive.profileId) {
      const profile = await agentProfileForUse(deps, principalOf(c)?.user.id ?? null, derive.profileId);
      if (!profile.ok) return fail(c, profile.error);
      modelForCheck = profile.value.ref.model;
    }
    const allowed = await options.providers?.checkModel(actor, modelForCheck, derive.taskId);
    if (allowed && !allowed.ok) return fail(c, allowed.error);
    const result = await deriveSessionUseCase(deps, { ...derive, workspaceId, actor, ...(allowed?.ok && allowed.value ? { hubProtocol: allowed.value } : {}) });
    if (!result.ok) {
      // 线上只看得见状态码，derive 连续被拒时得靠这条日志还原原因（E2E 里也会打出来）。
      console.warn(
        `[derive] 派生会话失败：task=${derive.taskId} agent=${derive.agentId} worker=${derive.workerId ?? '-'} profile=${derive.profileId ?? '-'} → ${result.error.code}: ${result.error.message}`
      );
    } else {
      await recordSessionAction(deps, options.activity, c, actor, 'session.start', result.value.id, '');
      await noteProvenance(deps, options.activity, c, actor, result.value, viaOfClient(c));
      await applyStartExtras(deps, options.messaging?.bus, result.value, extras, linkIds.value, principalOf(c)?.user.id ?? null);
      if (firstPrompt) {
        // 草稿会话的第一句（设计 04）：和建会话同一个请求，记进 journal + 送达队列后才回 201。
        // 这一步失败时会话已经建好：回 201 并带上原因，客户端把草稿留在输入框里接着发。
        const sender = principalOf(c);
        const sent = await promptSessionUseCase(deps, {
          sessionId: result.value.id,
          text: firstPrompt.text,
          ...authorOf(sender),
          ...(sender === null ? {} : { promptActor: sender.via ? 'token' : 'account' }),
          ...(sender && !sender.via ? { humanIdentity: { actorId: sender.user.id, loginId: sender.loginId } } : {}),
          ...(firstPrompt.modelSelection ? { modelSelection: firstPrompt.modelSelection } : {}),
          ...(firstPrompt.clientMessageId !== undefined ? { clientMessageId: firstPrompt.clientMessageId } : {})
        });
        const first = sent.ok
          ? { ok: true as const, seq: sent.value.seq, deliveryId: sent.value.deliveryId }
          : { ok: false as const, message: sent.error.message };
        return c.json({ ...result.value, firstPrompt: first }, 201);
      }
    }
    return result.ok ? c.json(result.value, 201) : fail(c, result.error);
  });

  app.post('/api/sessions/fork', async (c) => {
    const input = await body(c, forkSessionRequest);
    if (!input.ok) return input.response;
    const actor = subjectOf(c);
    const result = await forkSessionUseCase(deps, { ...input.value, actor });
    if (result.ok) {
      const origin = result.value.origin;
      const at = origin.kind === 'fork' ? ` #${origin.atSeq}` : '';
      await recordSessionAction(deps, options.activity, c, actor, 'session.fork', result.value.id, `从 ${input.value.sessionId}${at} 分叉`);
      await recordSessionAction(deps, options.activity, c, actor, 'session.fork', input.value.sessionId, `分叉出 ${result.value.id}`);
      await noteProvenance(deps, options.activity, c, actor, result.value, 'fork');
    }
    return result.ok ? c.json(result.value, 201) : fail(c, result.error);
  });

  // 换台机器继续：在目标 Worker 上开一条带交接摘要的分叉会话
  app.post('/api/sessions/:sessionId/continue', async (c) => {
    const input = await body(c, continueElsewhereRequest);
    if (!input.ok) return input.response;
    const actor = subjectOf(c);
    const from = c.req.param('sessionId');
    const result = await continueElsewhereUseCase(deps, { sessionId: from, ...input.value, home: homedir(), actor });
    if (result.ok) {
      await recordSessionAction(deps, options.activity, c, actor, 'session.continue', result.value.id, `接着 ${from} 换机继续`);
      await recordSessionAction(deps, options.activity, c, actor, 'session.continue', from, `换到 ${result.value.id} 继续`);
      await noteProvenance(deps, options.activity, c, actor, result.value, 'continue_elsewhere', { sessionId: from });
    }
    return result.ok ? c.json(result.value, 201) : fail(c, result.error);
  });

  app.post(
    '/api/sessions/:sessionId/prompt',
    // 登录态按原始 Request 记着；bodyLimit 会换掉 c.req.raw，所以先把发送人拿出来
    async (c, next) => {
      senders.set(c, principalOf(c));
      await next();
    },
    // base64 比原始字节大三分之一，再留一点给 JSON 外壳。真正的逐项校验在 domain。
    bodyLimit({
      maxSize: Math.ceil((ATTACHMENT_LIMITS.totalBytes * 4) / 3) + 256 * 1024,
      onError: (c) => fail(c, invalid('附件合计太大')) as never
    }),
    async (c) => {
    const input = await body(c, selectedHumanPromptRequest);
    if (!input.ok) return input.response;
    const sender = senders.get(c) ?? null;
    const result = await promptSessionUseCase(deps, {
      sessionId: c.req.param('sessionId'),
      text: input.value.text,
      attachments: input.value.attachments,
      ...authorOf(sender),
      ...(sender === null ? {} : { promptActor: sender.via ? 'token' : 'account' }),
      ...(sender && !sender.via ? { humanIdentity: { actorId: sender.user.id, loginId: sender.loginId } } : {}),
      ...(input.value.modelSelection ? { modelSelection: input.value.modelSelection } : {}),
      ...(input.value.clientMessageId !== undefined ? { clientMessageId: input.value.clientMessageId } : {})
    });
    // 202 = 已接收（journal + delivery 已落库），不代表 agent 已经跑完；送达状态看 /deliveries。
    return result.ok ? c.json({ ok: true as const, ...result.value }, 202) : fail(c, result.error);
  }
  );

  // Runtime startup is a live observation, not a session status or model-inference check.
  app.get('/api/sessions/:sessionId/startup', async (c) => {
    c.header('Cache-Control', 'no-store');
    const session = await deps.sessions.byId(asSessionId(c.req.param('sessionId')));
    if (!session) return fail(c, notFound('会话不存在'));
    const startup = deps.gateway.sessionStartReadiness?.(session.id, session.workerId) ?? { state: 'untracked' as const };
    return c.json(startup.state === 'failed' ? { state: startup.state, reason: startup.reason } : { state: startup.state });
  });

  // 送达状态（ADR 0031 D2）：气泡下的「排队中 / 发送中 / 未送达 · 立即重试 · 撤回」。不回 payload。
  app.get('/api/sessions/:sessionId/deliveries', async (c) => {
    if (!deps.deliveries) return c.json([]);
    const rows = await deps.deliveries.recent(c.req.param('sessionId'), 50);
    const ids=rows.map(row=>row.id);
    const starts = options.turnStarts?.list(c.req.param('sessionId'), ids);
    const completed = options.turnStarts?.listCompleted(c.req.param('sessionId'), ids);
    return c.json(rows.map(({ payload: _payload, ...rest }) => ({...rest,
      ...(starts?.[rest.id] !== undefined ? {runtimeStartedAt:starts[rest.id]} : {}),
      ...(completed?.[rest.id] ? {runtimeEndedAt:completed[rest.id]!.endedAt} : {})})));
  });
  const deliveryTarget = async (c: Context): Promise<{ ok: true; deliveries: NonNullable<typeof deps.deliveries>; id: string } | { ok: false; response: Response }> => {
    const deliveries = deps.deliveries;
    if (!deliveries) return { ok: false, response: fail(c, notFound('没有送达队列')) };
    const found = await deliveries.byId(c.req.param('deliveryId') ?? '');
    if (!found || found.sessionId !== c.req.param('sessionId')) return { ok: false, response: fail(c, notFound('没有这条待送达的消息')) };
    if (deps.botDirect?.isBound(found.sessionId)) {
      const actor = principalOf(c);
      const session = await deps.sessions.byId(asSessionId(found.sessionId));
      if (!actor || actor.via || actor.user.id !== session?.createdBy)
        return { ok: false, response: fail(c, forbidden('不能代其他人操作 Bot 项目会话的消息')) };
    }
    return { ok: true, deliveries, id: found.id };
  };
  const deliveryAction = (run: typeof retryDeliveryNow) => async (c: Context) => {
    const target = await deliveryTarget(c);
    if (!target.ok) return target.response;
    const result = await run({ ...deps, deliveries: target.deliveries }, target.id);
    return result.ok ? c.json({ ok: true }) : fail(c, result.error);
  };
  app.post('/api/sessions/:sessionId/deliveries/:deliveryId/retry', deliveryAction(retryDeliveryNow));
  app.post('/api/sessions/:sessionId/deliveries/:deliveryId/cancel', deliveryAction(cancelDelivery));
  // 输入框上方的排队消息（设计 01）：原位改、队首中断并发送。
  app.post('/api/sessions/:sessionId/deliveries/:deliveryId/edit', async (c) => {
    const input = await body(c, editDeliveryRequest);
    if (!input.ok) return input.response;
    const target = await deliveryTarget(c);
    if (!target.ok) return target.response;
    const result = await editQueuedDelivery({ ...deps, deliveries: target.deliveries }, target.id, input.value.text);
    return result.ok ? c.json({ ok: true, ...result.value }) : fail(c, result.error);
  });
  app.post('/api/sessions/:sessionId/deliveries/:deliveryId/promote', async (c) => {
    const input = await body(c, promoteDeliveryRequest);
    if (!input.ok) return input.response;
    const target = await deliveryTarget(c);
    if (!target.ok) return target.response;
    const result = await promoteQueuedDelivery({ ...deps, deliveries: target.deliveries, interrupt: (id) => interruptSessionUseCase(deps, id) }, target.id);
    if (result.ok && result.value.interrupted) await recordSessionAction(deps, options.activity, c, subjectOf(c), 'session.interrupt', c.req.param('sessionId'), '中断并发送');
    return result.ok ? c.json({ ok: true, ...result.value }) : fail(c, result.error);
  });

  // 专注对话里的附件缩略图：只放行这条会话自己的附件目录。
  app.get('/api/sessions/:sessionId/attachment', async (c) => {
    const path = c.req.query('path') ?? '';
    const result = await readSessionAttachment(deps, asSessionId(c.req.param('sessionId')), path);
    if (!result.ok) return fail(c, result.error);
    return new Response(result.value, {
      headers: {
        'content-type': mimeOf(path),
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'"
      }
    });
  });

  /**
   * 改一项可调项（模型、思考强度……）。
   * 选项清单来自 agent，所以这里不校验 id 是否眼熟——只校验形状，
   * 真正认不认由 agent 说了算，它不认就会报错，然后我们什么都不写。
   */
  app.get('/api/sessions/:sessionId/model-switch', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!options.modelResume) return c.json({ state: 'unavailable' as const });
    const result = await options.modelResume.get(subjectOf(c), c.req.param('sessionId'));
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });
  app.post('/api/sessions/:sessionId/model-switch', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!options.modelResume) return fail(c, invalid('模型重启不可用'));
    const input = await body(c, modelSwitchRequest);
    if (!input.ok) return input.response;
    const result = await options.modelResume.start(subjectOf(c), c.req.param('sessionId'), input.value);
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });
  app.post('/api/sessions/:sessionId/options', async (c) => {
    const input = await body(c, changeOptionRequest.extend({ confirm: z.boolean().optional() }));
    if (!input.ok) return input.response;
    const sessionId = c.req.param('sessionId');
    const current = await deps.sessions.byId(asSessionId(sessionId));
    if (current?.agentId === 'opencode' && input.value.optionId === 'model' && typeof input.value.value === 'string' &&
        !sameModelScope(current.model, input.value.value)) {
      return fail(c, invalid('请通过安全模型切换入口跨来源切换'));
    }
    if (input.value.confirm === true && input.value.optionId === 'model') {
      c.header('Cache-Control', 'no-store');
      if (typeof input.value.value !== 'string') return fail(c, invalid('模型必须是字符串'));
      const model = input.value.value;
      const run = async () => {
        const changed = await deps.queue.run(sessionId, async () => {
          const session = await deps.sessions.byId(asSessionId(sessionId));
          if (!session) return { kind: 'error' as const, error: notFound('会话不存在') };
          const project = await projectOfSessionOrigin(deps, session);
          const authorized = await authorizeSession(deps.access, subjectOf(c), project, session, 'session.prompt');
          if (!authorized.ok) return { kind: 'error' as const, error: authorized.error };
          const worker = await authorizeWorker(deps.access, subjectOf(c), session.workerId);
          if (!worker.ok) return { kind: 'error' as const, error: worker.error };
          if (!sameModelScope(session.model, model)) {
            return { kind: 'error' as const, error: invalid('跨来源切换请使用安全模型切换入口') };
          }
          const observed = session.optionSpec.find((option) => option.id === 'model')?.current;
          if (deps.hosting.has(session.id) && session.model === '' && typeof observed !== 'string') {
            return { kind: 'error' as const, error: invalid('当前运行时模型来源未知，无法安全热切换') };
          }
          if (deps.hosting.has(session.id) && typeof observed === 'string' && !sameModelScope(observed, model)) {
            return { kind: 'error' as const, error: invalid('运行时模型提供商不匹配，无法热切换') };
          }
          if (parseHubModel(model)) {
            if (!options.providers) return { kind: 'error' as const, error: invalid('Hub 模型提供商不可用') };
            const allowed = await options.providers.modelSwitchable(subjectOf(c), model, project?.teamId ?? null);
            if (!allowed.ok) return { kind: 'error' as const, error: allowed.error };
          }
          // A current runtime candidate list constrains native models. Hub models
          // are checked against their registered provider above: some adapters do
          // not advertise those until after the provider-backed selection.
          const runtimeModel = session.optionSpec.find((option) => option.id === 'model');
          if (deps.hosting.has(session.id) && runtimeModel && !parseHubModel(model) &&
              (runtimeModel.kind !== 'select' || !optionValues(runtimeModel).some((choice) => choice.value === model && choice.metadata?.selectable !== false))) {
            return { kind: 'error' as const, error: invalid('运行时没有上报这个模型候选') };
          }
          const pending = options.optionConfirmations?.register(sessionId, 'model', model, session.model);
          let saved = false;
          const result = await changeSessionOption({ ...deps, queue: undefined }, {
            sessionId, id: 'model', value: model, exactModel: true,
            ...(pending ? { requestId: pending.requestId } : {}),
            onSaved: () => { saved = true; }
          });
          if (!result.ok) { pending?.cancel(); return { kind: 'error' as const, error: result.error }; }
          if (saved) pending?.cancel();
          return { kind: 'changed' as const, result: result.value, saved, pending };
        });
        if (changed.kind === 'error') return fail(c, changed.error);
        const state = changed.saved ? 'saved' as const : changed.pending ? await changed.pending.result : 'unconfirmed' as const;
        return c.json({ state, session: (await deps.sessions.byId(asSessionId(sessionId))) ?? changed.result });
      };
      return options.optionConfirmations ? options.optionConfirmations.serialize(sessionId, run) : run();
    }
    // 换提供商不是「选项值」：Base URL/密钥是启动时写进 agent 配置的，得重启进程再接回来。
    if (
      current !== null &&
      input.value.optionId === 'model' &&
      typeof input.value.value === 'string' &&
      options.providers?.crossesProviders(current.model, input.value.value) === true
    ) {
      const teamId = (await projectOfSession(deps, current))?.teamId ?? null;
      const allowed = await options.providers.modelSwitchable(subjectOf(c), input.value.value, teamId);
      if (!allowed.ok) return fail(c, allowed.error);
      const switched = await switchSessionModel(deps, { sessionId, model: input.value.value });
      if (!switched.ok) return fail(c, switched.error);
      await options.waitOptions?.(sessionId);
      return c.json(switched.value);
    }
    if (options.providers) {
      const allowed = options.providers.optionAllowed(current?.model ?? '', input.value.optionId, input.value.value);
      if (!allowed.ok) return fail(c, allowed.error);
    }
    if (input.value.confirm === true && input.value.optionId !== 'model') {
      c.header('Cache-Control', 'no-store');
      const run = async () => {
        const pending = options.optionConfirmations?.register(sessionId, input.value.optionId, input.value.value);
        let saved = false;
        const changed = await changeSessionOption(deps, {
          sessionId, id: input.value.optionId, value: input.value.value,
          ...(pending ? { requestId: pending.requestId } : {}),
          onSaved: () => { saved = true; }
        });
        if (!changed.ok) {
          pending?.cancel();
          if (changed.error.code === 'invalid' || changed.error.code === 'not_found' || changed.error.code === 'forbidden') return fail(c, changed.error);
          const observed = await deps.sessions.byId(asSessionId(sessionId));
          if (!observed) return fail(c, changed.error);
          return c.json({ state: 'unconfirmed' as const, session: observed });
        }
        if (saved) pending?.cancel();
        const state = saved ? 'saved' as const : pending ? await pending.result : 'unconfirmed' as const;
        return c.json({ state, session: (await deps.sessions.byId(asSessionId(sessionId))) ?? changed.value });
      };
      return options.optionConfirmations ? options.optionConfirmations.serialize(sessionId, run) : run();
    }
    const changed = await changeSessionOption(deps, {
      sessionId,
      id: input.value.optionId,
      value: input.value.value
    });
    if (!changed.ok) return fail(c, changed.error);
    await options.waitOptions?.(sessionId);
    return c.json((await deps.sessions.byId(asSessionId(sessionId))) ?? changed.value);
  });

  /**
   * 按会话关掉某些 MCP 服务器：只影响这条会话启动时下发的清单，
   * 不改资产、不改机器安装。守门中间件按 session.prompt 判权限（与改选项同一档）。
   */
  app.patch('/api/sessions/:sessionId/mcp', async (c) => {
    const input = await body(c, setSessionMcpRequest);
    if (!input.ok) return input.response;
    const sessionId = c.req.param('sessionId');
    const changed = await setSessionMcpDisabledUseCase(deps, {
      sessionId,
      disabled: input.value.disabled,
      actor: subjectOf(c)
    });
    if (!changed.ok) return fail(c, changed.error);
    const disabled = changed.value.mcpDisabled;
    const detail = disabled.length === 0 ? '全部开启' : `关掉：${disabled.join('、')}`;
    await recordSessionAction(deps, options.activity, c, subjectOf(c), 'session.mcp', sessionId, detail);
    return c.json(sessionSchema.parse(changed.value));
  });

  /**
   * 这条会话能用的 MCP 服务器（会话资产快照 ∩ 机器上已安装的版本）+ 关掉了哪些。
   * 只读，用来画会话里的开关；机器不在线时给 note，不报错。
   */
  app.get('/api/sessions/:sessionId/mcp', async (c) => {
    const sessionId = c.req.param('sessionId');
    const session = await deps.sessions.byId(asSessionId(sessionId));
    if (!session) return fail(c, notFound('会话不存在'));
    const disabled = session.mcpDisabled;
    const manifest = await options.assets?.deps.assets.sessionAssets(sessionId);
    const assetIds = (manifest?.entries ?? []).filter((entry) => entry.kind === 'mcp').map((entry) => entry.assetId);
    if (session.workerId === null || assetIds.length === 0) {
      const note = session.workerId === null ? '这条会话还没落到机器上' : '这条会话的资产里没有 MCP 服务器';
      return c.json(sessionMcpView.parse({ servers: [], disabled, note }));
    }
    const assetDeps = options.assets?.deps;
    const configs = assetDeps ? await workerMcpConfigs({ assets: assetDeps.assets }, session.workerId, new Set(assetIds)) : [];
    return c.json(
      sessionMcpView.parse({
        servers: configs.map((entry) => ({
          name: entry.server.name,
          transport: entry.server.transport,
          assetId: entry.asset.id,
          assetName: entry.asset.name
        })),
        disabled,
        note: configs.length === 0 && assetIds.length > 0 ? '机器上还没有这些 MCP 资产的版本' : null
      })
    );
  });

  /** 会话改名。守门中间件按 session.prompt 判权限（能在这条会话里说话的人才能改名）。 */
  /** 侧聊和 Bot 容器不进画布；深链仍须以持久化归属核对当前项目。 */
  app.get('/api/sessions/:sessionId', async (c) => {
    const sessionId = c.req.param('sessionId');
    const session = await deps.sessions.byId(asSessionId(sessionId));
    // 权限由守门中间件按 session.read 判过了（apps/server/src/access.ts 的 ROUTE 匹配）。
    c.header('Cache-Control', 'no-store');
    if (session === null) return fail(c, notFound('会话不存在'));
    const detail = sessionSchema.parse(session);
    if (options.humanThreads && session.taskId === null && !session.botId && !session.groupId && session.originProjectId) {
      const humanThread = options.humanThreads.identify(session.id);
      if (humanThread?.projectId === session.originProjectId) {
        const actor = principalOf(c);
        if (!actor || actor.via) return fail(c, notFound('会话不存在'));
        const origin = await projectOfSessionOrigin(deps, session);
        const visible = await authorizeSession(deps.access, actor, origin, session, 'session.read');
        if (!visible.ok) return fail(c, visible.error);
        return c.json({ ...detail, humanThread });
      }
    }
    if (options.humanThreads && !session.botId && !session.groupId) {
      const legacyThread = await options.humanThreads.legacy.marker(principalOf(c), session.id);
      if (legacyThread) return c.json({ ...detail, legacyThread });
    }
    if (session.taskId !== null || !session.botId || !session.originProjectId || !deps.botDirect) return c.json(detail);
    return c.json({ ...detail, botContainer: {
      projectId: session.originProjectId, botId: session.botId, direct: deps.botDirect.isBound(session.id)
    } });
  });

  app.put('/api/sessions/:sessionId/title', async (c) => {
    const input = await body(c, renameSessionRequest);
    if (!input.ok) return input.response;
    const renamed = await renameSessionUseCase(deps, { sessionId: c.req.param('sessionId'), title: input.value.title });
    return renamed.ok ? c.json(renamed.value) : fail(c, renamed.error);
  });

  app.post('/api/sessions/:sessionId/interrupt', async (c) => {
    const result = await interruptSessionUseCase(deps, c.req.param('sessionId'));
    if (result.ok) await recordSessionAction(deps, options.activity, c, subjectOf(c), 'session.interrupt', c.req.param('sessionId'), '');
    return result.ok ? c.json({ ok: true }) : fail(c, result.error);
  });

  /**
   * 收起 / 恢复会话（I1）：只改 settledAt，移出活跃列表但可恢复。
   * 守门中间件按 session.settle 判权限（与打断同一档）。
   */
  app.post('/api/sessions/:sessionId/settle', async (c) => {
    const input = await body(c, settleSessionRequest);
    if (!input.ok) return input.response;
    const sessionId = c.req.param('sessionId');
    const result = await settleSessionUseCase(
      options.activity ? { ...deps, audit: options.activity.audit } : deps,
      {
        sessionId: asSessionId(sessionId),
        settled: input.value.settled,
        actor: principalOf(c),
        now: deps.now()
      }
    );
    return result.ok ? c.json(sessionSchema.parse(result.value)) : fail(c, result.error);
  });

  /**
   * 常驻 / 取消常驻：Worker 不按空闲回收这条会话，也不占保活上限。
   * 守门中间件按 session.prompt 判权限（与说话同一档）。
   */
  app.post('/api/sessions/:sessionId/pin', async (c) => {
    const input = await body(c, pinSessionRequest);
    if (!input.ok) return input.response;
    const sessionId = c.req.param('sessionId');
    const result = await pinSessionUseCase(
      options.activity ? { ...deps, audit: options.activity.audit } : deps,
      {
        sessionId: asSessionId(sessionId),
        pinned: input.value.pinned,
        actor: principalOf(c),
        now: deps.now()
      }
    );
    return result.ok ? c.json(sessionSchema.parse(result.value)) : fail(c, result.error);
  });

  /** 彻底删除会话：库里的数据一起清掉（不可恢复）。是否拆 worktree 看请求体 / 项目规则。跑着的拒绝。 */
  app.delete('/api/sessions/:sessionId', async (c) => {
    const sessionId = c.req.param('sessionId');
    const raw = await c.req.json().catch(() => ({}));
    const parsed = deleteSessionRequest.safeParse(raw ?? {});
    const result = await deleteSessionUseCase(deps, principalOf(c), asSessionId(sessionId), {
      removeWorktree: parsed.success ? parsed.data.removeWorktree : undefined
    });
    if (result.ok) {
      const detail = result.value.title ? `彻底删除「${result.value.title}」` : '彻底删除';
      await recordSessionAction(deps, options.activity, c, subjectOf(c), 'session.delete', sessionId, detail);
    }
    return result.ok ? c.json({ ok: true }) : fail(c, result.error);
  });

  app.get('/api/sessions/:sessionId/events', async (c) => {
    const after = Number(c.req.query('after') ?? 0);
    const sessionId = asSessionId(c.req.param('sessionId'));
    return c.json(await refreshAuthors(options.activity, await deps.sessions.eventsAfter(sessionId, Number.isFinite(after) ? after : 0)));
  });

  // 会话详情里的「谁做了什么」：开、分叉、停、换机继续
  app.get('/api/sessions/:sessionId/activity', async (c) =>
    c.json(options.activity ? await sessionActivity(options.activity, c.req.param('sessionId')) : [])
  );

  // 会话环境（资产 / MCP / 启动配置）是否有更新还没生效：只读，前端拿来提示「重新托管」。
  // 没有环境适配器（单测 / 老部署）就诚实地说不支持，不假装一切都没变。
  app.get('/api/sessions/:sessionId/environment', async (c) => {
    const session = await deps.sessions.byId(asSessionId(c.req.param('sessionId')));
    if (!session) return fail(c, notFound('没有这条会话'));
    const appliedRevision = session.environmentRevision ?? null;
    const planner = deps.environment;
    if (!planner) {
      const unsupported: SessionEnvironmentDto = { revision: null, appliedRevision, pending: false, supported: false };
      return c.json(unsupported);
    }
    // 算不出来（null）时 pending 必须是 false：宁可不说，也别吓唬人。
    const revision = await planner.revision(session).catch(() => null);
    const status: SessionEnvironmentDto = {
      revision,
      appliedRevision,
      pending: revision !== null && appliedRevision !== null && revision !== appliedRevision,
      supported: true
    };
    return c.json(status);
  });

  // 等我处理（ADR 0031 D1）：只看我发起的、或我负责的任务；不推送，前端拿来画角标和收件箱。
  app.get('/api/attention', async (c) => {
    const subject = subjectOf(c);
    const att = options.attention;
    if (!att || !subject || isSystem(subject)) return c.json({ items: [], working: 0 });
    return c.json(await loadAttention(
      { ...deps, attention: att.store, deliveries: deps.deliveries, pullRequests: att.pullRequests },
      { accountId: subject.user.id, now: Date.now(), include: await projectReader(deps.access, subject) }
    ));
  });
  app.post('/api/attention/ack', async (c) => {
    const subject = subjectOf(c);
    const att = options.attention;
    if (!att || !subject || isSystem(subject)) return c.json({ ok: true });
    // 老前端只发 sessionId / phase / since（= 记下）；撤销时带 acked: false，可选带上次返回的 ackedAt 收据。
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const sessionId = raw?.sessionId;
    const phase = raw?.phase;
    const since = raw?.since;
    const acked = raw?.acked;
    const ackedAt = raw?.ackedAt;
    if (
      !raw ||
      typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > ATTENTION_SESSION_ID_MAX ||
      typeof phase !== 'string' || !NEEDS_HUMAN.has(phase as Phase) ||
      typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0 ||
      (acked !== undefined && typeof acked !== 'boolean') ||
      (ackedAt !== undefined && (typeof ackedAt !== 'number' || !Number.isSafeInteger(ackedAt) || ackedAt < 0))
    ) {
      return c.json({ error: { code: 'invalid', message: '需要 sessionId / phase / since（since 必须是安全整数；ack 可选布尔，撤销可选带 ackedAt 收据）' } }, 400);
    }
    const result = await markAttention(
      { ...deps, attention: att.store, deliveries: deps.deliveries, pullRequests: att.pullRequests },
      {
        accountId: subject.user.id,
        sessionId,
        phase: phase as Phase,
        since,
        acked: acked !== false,
        ...(typeof ackedAt === 'number' ? { receipt: ackedAt } : {}),
        at: Date.now(),
        include: await projectReader(deps.access, subject)
      }
    );
    return c.json(acked === false
      ? { ok: true, undone: result.undone === true }
      : result.ackedAt === null ? { ok: true } : { ok: true, ackedAt: result.ackedAt });
  });

  // 任务来历（ADR 0031 D3）：谁、从哪、凭什么开的；只读。访问中间件按 session.read 守着。
  app.get('/api/sessions/:sessionId/provenance', async (c) => {
    const store = options.activity?.provenance;
    const p = store ? await store.get(c.req.param('sessionId')) : null;
    if (!p) return c.json(null);
    const parent = p.parent ? await deps.sessions.byId(p.parent.sessionId as never).catch(() => null) : null;
    return c.json({ ...p, parentTitle: parent?.title ?? null });
  });

  /** SSE：一条连接推所有会话的事件，前端按 sessionId 分流。 */
  app.get('/api/stream', (c) =>
    streamSSE(c, async (stream) => {
      // 只推这个人看得见的会话（ADR 0011）。每条会话判一次就记住；看不见的帧直接丢。
      const actor = subjectOf(c);
      const seen = new Map<string, Promise<boolean>>();
      const visibleSession = (sessionId: string): Promise<boolean> => {
        if (!deps.access) return Promise.resolve(true);
        let known = seen.get(sessionId);
        if (!known) {
          known = projectOfRef(deps, { kind: 'session', id: sessionId }).then(async ({ project }) =>
            (await authorizeProject(deps.access, actor, project, 'session.read')).ok
          );
          seen.set(sessionId, known);
        }
        return known;
      };
      const unsubscribe = hub.subscribe((frame) => {
        void visibleSession(frame.sessionId).then((ok) => {
          if (ok) void stream.writeSSE({ event: 'frame', data: JSON.stringify(frame) });
        });
      });
      await new Promise<void>((resolve) => {
        c.req.raw.signal.addEventListener('abort', () => resolve());
      });
      unsubscribe();
    })
  );

  return app;
}
