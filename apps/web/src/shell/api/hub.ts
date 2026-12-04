import { promptBody } from './prompt-body.ts';
import type {
  AgentProfileDto,
  AgentProfileInput,
  AttachmentInputDto,
  AttentionDto,
  CanvasDto,
  ContinueElsewhereRequest,
  CreateTaskRequest,
  CreateTeamWorkspaceRequest,
  CreateWorkspaceRequest,
  DeriveSessionRequest,
  DirectoryListingDto,
  ForkSessionRequest,
  HomeDto,
  JournalEntryDto,
  LayoutDto,
  MetadataSearchResponseDto,
  ProjectDto,
  ProjectFilesDto,
  PromptAckDto,
  RemoveWorkspaceRequest,
  SaveLayoutRequest,
  SearchResponseDto,
  SessionDto,
  SessionEnvironmentDto,
  TaskDto,
  TeamWorkspaceViewDto,
  WorkerInfoDto,
  WorkLogEntryDto,
  WorkspaceChangesDto,
  WorkspaceDto,
  WorkspaceViewDto
} from '@agent-hub/contract';
import type { WorkspaceGroupView } from '../../surfaces/workbench/workspace-group.ts';
import type { CatalogComponentDto } from './assets.ts';

export type {
  MetadataSearchProjectDto,
  MetadataSearchResponseDto,
  MetadataSearchSessionDto,
  MetadataSearchTaskDto
} from '@agent-hub/contract';
import { call, post, RequestFailed } from './http.ts';
import type { AgentMessageDto, SessionPeerDto } from './messages.ts';
import type { ProjectReposCheckDto, ProjectReposPatch, ProjectWorktreePatch } from './projects.ts';
import type {
  ModelSelection,
  ProvenanceDto,
  SessionActivityDto,
  SessionAssetsDto,
  SessionLinkDto
} from './sessions.ts';
import type { CleanupPolicyDto, CleanupRecordsDto } from './workspaces.ts';

/** derive 带 firstPrompt 时的回执（设计 04）：失败时会话已建好，草稿留给用户接着发。 */
export type DeriveFirstPromptResult = { ok: true; seq: number; deliveryId: string | null } | { ok: false; message: string };
export interface WorkdirTerminal { id: string; title: string; state: 'pending' | 'running' | 'closing' | 'ended'; createdAt: number }

import type { BotContainer } from '../bot-container.ts';
type SessionReadDto = SessionDto & { readonly botContainer?: BotContainer; readonly humanThread?: { readonly threadId: string; readonly projectId: string }; readonly legacyThread?: { readonly threadId: string; readonly readOnly: true } };

export type HubCredentialDetails = {
  readonly binding: { readonly credentialId: string; readonly name: string; readonly version: number } | null;
  readonly credentials: readonly { readonly id: string; readonly name: string; readonly version: number }[];
};
export type HubCredentialCheck = { readonly status: 'ok' | 'branch_missing' | 'unavailable'; readonly branch: string | null };
const hubCredentialPath = (projectId: string, repoId: string) => `/api/projects/${encodeURIComponent(projectId)}/repos/${encodeURIComponent(repoId)}/hub-credential`;
export const hubCredentialApi = {
  unavailable: (error: unknown) => error instanceof RequestFailed && (error.status === 403 || error.status === 404),
  view: (projectId: string, repoId: string) => call<HubCredentialDetails>(hubCredentialPath(projectId, repoId)),
  bind: (projectId: string, repoId: string, credentialId: string) => call(hubCredentialPath(projectId, repoId), { method: 'PUT', body: JSON.stringify({ credentialId }) }),
  unbind: (projectId: string, repoId: string) => call(hubCredentialPath(projectId, repoId), { method: 'DELETE' }),
  create: (projectId: string, repoId: string, name: string, credential: string) => call(hubCredentialPath(projectId, repoId) + '/create', { method: 'POST', redirect: 'error', cache: 'no-store', body: JSON.stringify({ name, credential }) }),
  check: (projectId: string, repoId: string) => post<HubCredentialCheck>(hubCredentialPath(projectId, repoId) + '/check', {}),
  rotate: (projectId: string, repoId: string, credential: string, credentialId: string, version: number) => call(hubCredentialPath(projectId, repoId) + '/rotate', { method: 'PUT', redirect: 'error', cache: 'no-store', body: JSON.stringify({ credential, credentialId, version }) }),
  revoke: (projectId: string, repoId: string, credentialId: string, version: number) => call(hubCredentialPath(projectId, repoId) + '/revoke', { method: 'DELETE', body: JSON.stringify({ credentialId, version }) })
};
export interface WorkdirTerminals { available: boolean; reason?: string; terminals: WorkdirTerminal[] }
export const workdirTerminalPath = (projectId: string, workspaceId: string) => `/api/projects/${encodeURIComponent(projectId)}/workdir-tabs/${encodeURIComponent(workspaceId)}/terminals`;

export const api = {
  createSessionTab: (projectId: string, body: { taskId: string; agentId: string; model?: string; workerId: string; placement: { kind: 'workspace'; workspaceId: string } | { kind: 'group'; groupId: string } | { kind: 'chat-only' } }) => post<SessionDto>(`/api/projects/${encodeURIComponent(projectId)}/session-tabs`, body),
  messageSource: (sessionId: string, messageId: string) =>
    call<import('../../atoms/message-provenance.ts').SourceDetails>(`/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/source`, { cache: 'no-store' }),
  workdirTerminals: (projectId: string, workspaceId: string) => call<WorkdirTerminals>(workdirTerminalPath(projectId, workspaceId)),
  legacyTerminalAvailability: (sessionId: string) => call<{ available: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/terminal-availability`, { cache: 'no-store' }),
  createWorkdirTerminal: (projectId: string, workspaceId: string, requestId: string) => post<WorkdirTerminal>(workdirTerminalPath(projectId, workspaceId), { requestId }),
  closeWorkdirTerminal: (projectId: string, workspaceId: string, id: string) => call<WorkdirTerminal>(`${workdirTerminalPath(projectId, workspaceId)}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  sessionMessages: (sessionId: string) =>
    call<{ messages: AgentMessageDto[]; awaitingApproval: AgentMessageDto[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/messages`),
  sendAgentMessage: (sessionId: string, body: { kind: 'send' | 'ask'; to: string; body: string; wake?: boolean }) =>
    post<{ messageId: string; traceId: string; status: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, body),
  sessionPeers: (sessionId: string) => call<{ peers: SessionPeerDto[]; handle: string | null }>(`/api/sessions/${encodeURIComponent(sessionId)}/peers`),
  setSessionHandle: (sessionId: string, handle: string) =>
    call<{ handle: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/handle`, { method: 'PUT', body: JSON.stringify({ handle }) }),
  /** 项目的 agent 通信配置；这里只读 / 改「信任同伴」（P1f），角色表不动。 */
  messagingTrust: (projectId: string) => call<{ trustPeers?: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/messaging`),
  setMessagingTrust: (projectId: string, trustPeers: boolean) =>
    call<{ trustPeers?: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/messaging`, { method: 'PUT', body: JSON.stringify({ trustPeers }) }),
  decideAgentSpawn: (messageId: string, approve: boolean) => post<AgentMessageDto>(`/api/messages/${encodeURIComponent(messageId)}/decision`, { approve }),
  workers: () => call<WorkerInfoDto[]>('/api/workers'),
  probeWorker: (workerId: string) => post<{ ok: true }>(`/api/workers/${encodeURIComponent(workerId)}/probe`, {}),
  /** 「资源满了就拒绝新会话」开关（ADR 0014，默认关）。 */
  setResourcePolicy: (workerId: string, refuseWhenFull: boolean) =>
    call<{ refuseWhenFull: boolean }>(`/api/workers/${encodeURIComponent(workerId)}/resource-policy`, { method: 'PUT', body: JSON.stringify({ refuseWhenFull }) }),
  /**
   * 在这台机器上装 / 升级 / 卸载 / 切换一个 agent 运行时；只回「已下发」，进度看 workers 列表里的 runtimeJob。
   * `install` 不带 version = 推荐版本；`switch` 要指明切到哪份（只影响下次新建的会话）。
   */
  runtimeJob: (workerId: string, agentId: string, body: { action: 'install' | 'uninstall' | 'switch'; version?: string; source?: 'machine' | 'hub' }) =>
    post<{ job: unknown }>(`/api/workers/${encodeURIComponent(workerId)}/runtimes/${encodeURIComponent(agentId)}`, body),
  /** 在这台机器上装 / 卸 / 修复一个目录里的组件（ADR 0021 §8）；进度同样看 runtimeJob。 */
  componentJob: (workerId: string, componentId: string, body: { action: 'install' | 'uninstall'; version?: string }) =>
    post<{ job: unknown }>(`/api/workers/${encodeURIComponent(workerId)}/components/${encodeURIComponent(componentId)}`, body),
  components: () => call<{ components: CatalogComponentDto[] }>('/api/components').then((r) => r.components),
  bundleInstall: (workerId: string, components: { componentId: string; version: string }[]) =>
    post<{ job: unknown }>(`/api/workers/${encodeURIComponent(workerId)}/bundle-install`, { components }),
  submitComponent: (input: { id: string; packageName: string; version: string; provides: { capability: string }[]; runtime?: 'pi' | 'opencode'; git?: { url: string; commit: string } }) =>
    post<{ component: CatalogComponentDto }>('/api/components', input),
  reviewComponent: (id: string, version: string, approve: boolean, note?: string) =>
    post<{ component: CatalogComponentDto }>(`/api/components/${encodeURIComponent(id)}/${encodeURIComponent(version)}/review`, { approve, ...(note ? { note } : {}) }),
  home: () => call<HomeDto>('/api/home'),
  projects: () => call<ProjectDto[]>('/api/projects'),
  listDirectories: (path: string, workerId: string | null = null, project = '') =>
    call<DirectoryListingDto>(
      `/api/fs/directories?path=${encodeURIComponent(path)}${workerId ? `&workerId=${encodeURIComponent(workerId)}` : ''}${
        project ? `&project=${encodeURIComponent(project)}` : ''
      }`
    ),
  makeDirectory: (input: { workerId: string | null; parent: string; name: string }) =>
    post<{ path: string }>('/api/fs/directories', input),
  trash: () => call<{ id: string; name: string; deletedAt: number | null; createdBy: string | null }[]>('/api/projects-trash'),
  restoreProject: (projectId: string) =>
    call<{ id: string; restored: true }>(`/api/projects/${encodeURIComponent(projectId)}/restore`, { method: 'POST', body: '{}' }),
  purgeProject: (projectId: string, confirmName: string) =>
    call<{ id: string; purged: true }>(`/api/projects/${encodeURIComponent(projectId)}/purge`, { method: 'POST', body: JSON.stringify({ confirmName }) }),
  deleteProject: (projectId: string, confirmName: string) =>
    call<{ id: string; deleted: true }>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE', body: JSON.stringify({ confirmName }) }),
  createProject: (input: {
    name: string;
    rootPath?: string;
    workerId?: string | null;
    /** 老的单仓库写法，新表单不再用；保留给旧入口。 */
    repoUrl?: string | null;
    defaultBranch?: string | null;
    /** 多仓库清单：不传 = 不绑仓库；id 可由客户端给，供 primaryRepoId 引用。 */
    repos?: ProjectReposPatch['repos'];
    /** 组合会话的主仓库；不传 = 不指定（单仓行为）。 */
    primaryRepoId?: string | null;
    description?: string | null;
  }) => post<ProjectDto>('/api/projects', input),
  setProjectDescription: (projectId: string, description: string | null) =>
    call<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}/description`, { method: 'PUT', body: JSON.stringify({ description }) }),
  /** 项目级 worktree 配置（docs/design/worktree.md §3）：PATCH 只改这一块，不碰名字和说明。 */
  saveProjectWorktree: (projectId: string, input: ProjectWorktreePatch) =>
    call<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  /** 项目默认预览端口（docs/design/preview.md §10）：同一个 PATCH，只带 previewPort。 */
  saveProjectPreviewPort: (projectId: string, previewPort: number | null) =>
    call<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify({ previewPort }) }),
  /** 项目检查命令（issue #216 P1）：同一个 PATCH，只带 checks；空数组 = 清掉。 */
  saveProjectChecks: (projectId: string, checks: readonly string[]) =>
    call<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify({ checks }) }),
  /**
   * 项目默认资产组合（asset-hub.md「资产组合」）：同一个 PATCH，只带 assetSetIds。
   * 顺序有意义（后面的组合叠在前面之上），最多 8 个；空数组 = 不引用任何组合。
   */
  saveProjectAssetSets: (projectId: string, assetSetIds: readonly string[]) =>
    call<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify({ assetSetIds }) }),
  /** 项目仓库清单（docs/design/multi-repo.md §7）：同一个 PATCH，只带 repos。 */
  saveProjectRepos: (projectId: string, repos: ProjectReposPatch['repos'], primaryRepoId?: string | null) =>
    call<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify({ repos, primaryRepoId: primaryRepoId ?? null }) }),
  /** 克隆 / 建 worktree 时是否递归初始化子模块；只影响之后新建的 checkout。 */
  saveProjectSubmodules: (projectId: string, submodules: 'off' | 'recursive') =>
    call<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify({ submodules }) }),
  /**
   * 项目默认 Agent：新会话没点名 Agent 时用它。
   * 同一个 PATCH，只带 defaultAgent；`null` = 清掉（继续跟团队默认 / 运行时默认回落）。
   */
  saveProjectDefaultAgent: (projectId: string, defaultAgent: NonNullable<ProjectDto['defaultAgent']> | null) =>
    call<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify({ defaultAgent }) }),
  /** 保存前检查仓库能不能访问：返回每条的结论，`unavailable` 说明这次没查成。 */
  checkProjectRepos: (projectId: string, repos: ProjectReposPatch['repos'], workerId: string | null = null) =>
    post<ProjectReposCheckDto>(`/api/projects/${encodeURIComponent(projectId)}/repos/check`, {
      repos,
      ...(workerId === null ? {} : { workerId })
    }),
  /**
   * 新建项目抽屉里的单行检查：还没有项目 id，所以走草稿入口。
   * 只读 —— 后端不会保存项目，也不会 clone；跟保存前的检查共用同一份 DTO。
   */
  checkDraftRepos: (repos: ProjectReposPatch['repos'], workerId: string | null = null) =>
    post<ProjectReposCheckDto>('/api/repo-check', {
      repos,
      ...(workerId === null ? {} : { workerId })
    }),
  /**
   * 组合工作目录（docs/design/multi-repo.md §11.5）：一个任务在项目的每个仓库里各开一个 worktree，
   * agent 在总目录里干活。建组本身就 clone / 开分支，可能要几十秒；前端按「准备中」显示。
   */
  workspaceGroup: (groupId: string) => call<WorkspaceGroupView>(`/api/workspace-groups/${encodeURIComponent(groupId)}`),
  createWorkspaceGroup: (projectId: string, body: { taskId: string; workerId?: string | null; repoIds?: readonly string[] }) =>
    post<WorkspaceGroupView>(`/api/projects/${encodeURIComponent(projectId)}/workspace-groups`, body),
  addWorkspaceGroupMember: (groupId: string, body: { repoId: string }) =>
    post<WorkspaceGroupView>(`/api/workspace-groups/${encodeURIComponent(groupId)}/members`, body),
  /** 只对 failed 的组生效：重跑没准备好的成员。 */
  retryWorkspaceGroup: (groupId: string) =>
    post<WorkspaceGroupView>(`/api/workspace-groups/${encodeURIComponent(groupId)}/retry`, {}),
  /** setup 失败后重跑同一条命令（只对 failed 生效）。 */
  retryWorkspaceSetup: (workspaceId: string) =>
    post<WorkspaceDto>(`/api/workspaces/${encodeURIComponent(workspaceId)}/setup/retry`, {}),
  // WorkspaceViewDto 的 ownerProjectId / ownerProjectName 来自契约（packages/contract/src/wire/entities.ts）：
  // 独占归属下 null = 还没分配，等于本项目 = 已经在用。
  workspaces: (projectId: string) => call<WorkspaceViewDto[]>(`/api/projects/${encodeURIComponent(projectId)}/workspaces`),
  createWorkspace: (projectId: string, input: CreateWorkspaceRequest) =>
    post<WorkspaceDto>(`/api/projects/${encodeURIComponent(projectId)}/workspaces`, input),
  teamWorkspaces: () => call<TeamWorkspaceViewDto[]>('/api/workspaces'),
  createTeamWorkspace: (input: CreateTeamWorkspaceRequest) => post<WorkspaceDto>('/api/workspaces', input),
  linkWorkspace: (projectId: string, workspaceId: string) =>
    call<WorkspaceDto>(`/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}`, { method: 'PUT' }),
  unlinkWorkspace: (projectId: string, workspaceId: string) =>
    call<WorkspaceDto>(`/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}`, { method: 'DELETE' }),
  /**
   * 独占归属：把别的项目正认领的目录转到本项目（源项目不再能看到它）。
   * 源项目还有会话在这个目录里跑时后端回 409，界面把 error.message 原样给人看。
   */
  transferWorkspace: (projectId: string, workspaceId: string) =>
    post<WorkspaceDto>(`/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/transfer`, {}),
  cleanupPolicy: (projectId: string) => call<CleanupPolicyDto>(`/api/projects/${encodeURIComponent(projectId)}/cleanup`),
  saveCleanupPolicy: (projectId: string, input: Partial<CleanupPolicyDto>) =>
    call<CleanupPolicyDto>(`/api/projects/${encodeURIComponent(projectId)}/cleanup`, { method: 'PUT', body: JSON.stringify(input) }),
  sweepProject: (projectId: string) =>
    post<{ removed: string[]; kept: string[]; skipped: string[]; failed?: string[] }>(`/api/projects/${encodeURIComponent(projectId)}/cleanup/sweep`, {}),
  cleanupRecords: (projectId: string) => call<CleanupRecordsDto>(`/api/projects/${encodeURIComponent(projectId)}/cleanup/records`),
  workspaceChanges: (workspaceId: string) => call<WorkspaceChangesDto>(`/api/workspaces/${encodeURIComponent(workspaceId)}/changes`),
  removeWorkspace: (workspaceId: string, input: RemoveWorkspaceRequest) =>
    post<WorkspaceDto>(`/api/workspaces/${encodeURIComponent(workspaceId)}/remove`, input),
  canvas: (projectId: string, signal?: AbortSignal) =>
    call<CanvasDto>(`/api/projects/${projectId}/canvas`, signal ? { signal } : undefined),
  /** 单条会话：侧聊这类不进画布的会话要单独取。 */
  session: (id: string) => call<SessionReadDto>(`/api/sessions/${encodeURIComponent(id)}`),
  agentHandoff: (id: string) => call<{ handoff: null | { sourceSessionId: string; firstAccepted: boolean; firstCompleted?: true; startup: 'pending' | 'claimed' | 'ready' | 'failed' | 'unknown'; historyAvailable: boolean } }>(`/api/sessions/${encodeURIComponent(id)}/agent-handoff`),
  createAgentHandoff: (id: string, input: { agentId: string; model: string; requestId: string }) => post<{ sessionId: string }>(`/api/sessions/${encodeURIComponent(id)}/agent-handoff`, input),
  firstAgentHandoff: (id: string, input: { text: string; clientMessageId: string; withHistory: boolean }) => post<PromptAckDto>(`/api/sessions/${encodeURIComponent(id)}/agent-handoff/first`, input),
  createTask: (input: CreateTaskRequest) => post<TaskDto>('/api/tasks', input),
  setTaskStatus: (taskId: string, status: TaskDto['status'], note?: string) =>
    call<TaskDto>(`/api/tasks/${taskId}/status`, { method: 'PATCH', body: JSON.stringify({ status, note }) }),
  setTaskSummary: (taskId: string, summary: string) =>
    call<TaskDto>(`/api/tasks/${taskId}/summary`, { method: 'PATCH', body: JSON.stringify({ summary }) }),
  archiveTask: (taskId: string, archived: boolean) =>
    post<TaskDto>(`/api/tasks/${encodeURIComponent(taskId)}/archive`, { archived }),
  /** 任务级默认 Agent：盖过项目，`null` = 回到「跟随项目」。 */
  setTaskDefaultAgent: (taskId: string, defaultAgent: NonNullable<TaskDto['defaultAgent']> | null) =>
    call<TaskDto>(`/api/tasks/${encodeURIComponent(taskId)}/default-agent`, {
      method: 'PATCH',
      body: JSON.stringify({ defaultAgent })
    }),
  taskLog: (taskId: string, beforeSeq?: number) =>
    call<{ entries: WorkLogEntryDto[]; nextBeforeSeq: number | null }>(
      `/api/tasks/${taskId}/log?limit=50${beforeSeq ? `&beforeSeq=${beforeSeq}` : ''}`
    ),
  appendTaskLog: (taskId: string, input: { body: string }) =>
    post<{ entry: WorkLogEntryDto; task: TaskDto }>(`/api/tasks/${taskId}/log`, input),
  derive: (input: DeriveSessionRequest) => post<SessionDto & { firstPrompt?: DeriveFirstPromptResult }>('/api/sessions/derive', input),
  agentProfiles: () => call<AgentProfileDto[]>('/api/agent-profiles'),
  createAgentProfile: (input: AgentProfileInput) => post<AgentProfileDto>('/api/agent-profiles', input),
  updateAgentProfile: (id: string, input: AgentProfileInput) =>
    call<AgentProfileDto>(`/api/agent-profiles/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteAgentProfile: (id: string) =>
    call<{ ok: true }>(`/api/agent-profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  fork: (input: ForkSessionRequest) => post<SessionDto>('/api/sessions/fork', input),
  continueElsewhere: (sessionId: string, input: ContinueElsewhereRequest) =>
    post<SessionDto>(`/api/sessions/${sessionId}/continue`, input),
  /** 回答运行时的批准请求（ADR 0023）。已结束（已回答 / 超时）返回 409。 */
  respondApproval: (sessionId: string, approvalId: string, decision: 'allow' | 'deny') =>
    call<{ requested: true }>(`/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`, { method: 'POST', body: JSON.stringify({ decision }) }),
  prompt: (sessionId: string, text: string, attachments: readonly AttachmentInputDto[] = [], clientMessageId?: string, modelSelection?: ModelSelection) =>
    post<PromptAckDto>(`/api/sessions/${sessionId}/prompt`, promptBody(text, attachments, clientMessageId, modelSelection)),
  projectFiles: (projectId: string, q: string, sessionId?: string) =>
    call<ProjectFilesDto>(
      `/api/projects/${projectId}/files?q=${encodeURIComponent(q)}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''}`
    ),
  renameSession: (sessionId: string, title: string) =>
    call<SessionDto>(`/api/sessions/${encodeURIComponent(sessionId)}/title`, { method: 'PUT', body: JSON.stringify({ title }) }),
  /**
   * 收起 / 移回活跃列表（docs/design/interaction-borrowing.md §1）：只改「还看不看得到」，
   * 不碰会话记录和进程。跑着的会话服务端会拒（409），菜单里先把原因写出来。
   */
  settleSession: (sessionId: string, settled: boolean) =>
    post<SessionDto>(`/api/sessions/${encodeURIComponent(sessionId)}/settle`, { settled }),
  /**
   * 删除一条会话：对话记录、产物引用、连线一起没；工作目录里的文件保留。
   * 会话还在跑服务端回 409，没权限 403，已经没了 404。
   */
  deleteSession: (sessionId: string, body?: { removeWorktree?: boolean }) =>
    call<{ ok: true }>(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', body: body ? JSON.stringify(body) : undefined }),
  interrupt: (sessionId: string) => post<{ ok: true }>(`/api/sessions/${sessionId}/interrupt`, {}),
  changeOption: (sessionId: string, optionId: string, value: string | boolean) =>
    post<SessionDto>(`/api/sessions/${sessionId}/options`, { optionId, value }),
  changeOptionWithReceipt: (sessionId: string, optionId: string, value: string | boolean) =>
    post<{ state: 'confirmed' | 'saved' | 'unconfirmed' | 'rejected'; session: SessionDto }>(
      `/api/sessions/${sessionId}/options`, { optionId, value, confirm: true }
    ),
  sessionAssets: (sessionId: string) => call<SessionAssetsDto>(`/api/sessions/${sessionId}/assets`),
  /**
   * 会话环境（资产 / MCP / 启动配置）是否改过但还没生效：只读、很轻。
   * `supported: false` 表示这个部署没有环境适配器（单测 / 老部署），前端什么都不显示。
   */
  sessionEnvironment: (sessionId: string) =>
    call<SessionEnvironmentDto>(`/api/sessions/${encodeURIComponent(sessionId)}/environment`),
  activity: (sessionId: string) => call<SessionActivityDto[]>(`/api/sessions/${sessionId}/activity`),
  provenance: (sessionId: string) => call<ProvenanceDto | null>(`/api/sessions/${sessionId}/provenance`),
  attention: () => call<AttentionDto>('/api/attention'),
  /**
   * acked 省略 = 记下（老行为）；acked:false = 撤回收起，精确到 session+phase+since 这一条，
   * 并带上记下时返回的 ackedAt 收据。返回 houskeeping 回执：ackedAt（记下成功）或 undone（撤销是否真生效）。
   */
  ackAttention: (
    item: { sessionId: string; phase: string; since: number },
    acked = true,
    ackedAt?: number
  ) =>
    post<{ ok: true; ackedAt?: number; undone?: boolean }>('/api/attention/ack', {
      sessionId: item.sessionId,
      phase: item.phase,
      since: item.since,
      acked,
      ...(ackedAt === undefined ? {} : { ackedAt })
    }),
  events: (sessionId: string, after = 0) =>
    call<JournalEntryDto[]>(`/api/sessions/${sessionId}/events${after > 0 ? `?after=${after}` : ''}`),
  search: (projectId: string, q: string) =>
    call<SearchResponseDto>(`/api/search?projectId=${encodeURIComponent(projectId)}&q=${encodeURIComponent(q)}`),
  /** 跨项目快速跳转：只搜项目名、任务标题、会话标题 / id；不读正文。 */
  metadataSearch: (q: string, limit?: number) =>
    call<MetadataSearchResponseDto>(
      `/api/metadata-search?q=${encodeURIComponent(q)}${limit === undefined ? '' : `&limit=${encodeURIComponent(String(limit))}`}`
    ),
  saveLayout: (projectId: string, patch: SaveLayoutRequest) =>
    call<LayoutDto>(`/api/projects/${projectId}/layout`, { method: 'PUT', body: JSON.stringify(patch) }),
  createSessionLink: (projectId: string, aSessionId: string, bSessionId: string) =>
    post<SessionLinkDto>(`/api/projects/${projectId}/session-links`, { aSessionId, bSessionId }),
  deleteSessionLink: (projectId: string, aSessionId: string, bSessionId: string) =>
    call<{ ok: true }>(
      `/api/projects/${projectId}/session-links/${encodeURIComponent(aSessionId)}/${encodeURIComponent(bSessionId)}`,
      { method: 'DELETE' }
    )
};
