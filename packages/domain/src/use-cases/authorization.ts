import type { AccessContext, Permission, Resource, Subject } from '../access.ts';
import { can, decide, DENY_MESSAGES } from '../access.ts';
import type { Project } from '../project.ts';
import type { DomainError } from '../errors.ts';
import { forbidden, notFound } from '../errors.ts';
import { err, ok, type Result } from '../result.ts';
import type { UserRepository } from '../ports/user-repository.ts';
import type { SettingsRepository } from '../ports/settings-repository.ts';
import type { EnrollmentRepository } from '../ports/enrollment-repository.ts';
import type { NodeGateway } from '../ports/node-gateway.ts';
import type { Session } from '../session.ts';
import type { WorkerStatus } from '../worker.ts';
import type { Workspace } from '../workspace.ts';
import { asProjectId, asSessionId, asTaskId, asWorkspaceId } from '../ids.ts';
import type { Deps } from './deps.ts';
import type { ProjectLookupDeps } from './workspaces.ts';

/**
 * 把「资源是谁的」查出来交给 can()（ADR 0011）。路由和用例都只问它，不自己比角色。
 */
export interface AccessPolicy {
  context(): Promise<AccessContext>;
  /** 一台 Worker 当资源：本机（null 或 origin=local）只给集群管理员；远端属于接入它的人的团队。 */
  worker(workerId: string | null): Promise<Resource>;
}

export interface AccessPolicyDeps {
  readonly users: Pick<UserRepository, 'firstClusterAdmin' | 'byId'>;
  readonly settings: Pick<SettingsRepository, 'get'>;
  readonly enrollment: Pick<EnrollmentRepository, 'credentialFor'>;
  readonly gateway: Pick<NodeGateway, 'status'>;
}

export const LOCAL_WORKER_DENIED = DENY_MESSAGES.local_worker;

export function createAccessPolicy(deps: AccessPolicyDeps): AccessPolicy {
  const context = async (): Promise<AccessContext> => {
    const [admin, settings] = await Promise.all([deps.users.firstClusterAdmin(), deps.settings.get()]);
    return { hubTeamId: admin?.teamId ?? null, settings };
  };
  return {
    context,
    async worker(workerId) {
      const ctx = await context();
      const workers = await deps.gateway.status();
      const status = workerId === null ? undefined : workers.find((w) => w.workerId === workerId);
      if (workerId === null || status?.origin === 'local') {
        return { kind: 'worker', id: workerId ?? 'local', teamId: ctx.hubTeamId, createdBy: null, local: true };
      }
      const credential = await deps.enrollment.credentialFor(workerId);
      // 凭共享 HUB_TOKEN 接入的老机器没有凭据：算 hub 管理员团队的。
      if (!credential) return { kind: 'worker', id: workerId, teamId: ctx.hubTeamId, createdBy: null };
      const enrolledBy = await deps.users.byId(credential.enrolledBy);
      return { kind: 'worker', id: workerId, teamId: enrolledBy?.teamId ?? ctx.hubTeamId, createdBy: credential.enrolledBy };
    }
  };
}

/** 项目当资源时真正用到的字段；审核 / 资产这些只拿到投影的地方不用整条 Project。 */
export interface ProjectLike {
  readonly id: string;
  readonly teamId: string | null;
  /** 老数据可能没有（投影里也允许缺省）。 */
  readonly createdBy?: string | null;
  readonly members?: readonly string[];
  readonly deletedAt?: number | null;
}

/** 项目当资源：老数据 team_id 为 NULL 时算 hub 管理员团队的。项目下的任务、会话、工作空间都用它。 */
export function projectAsResource(project: ProjectLike, ctx: AccessContext): Resource {
  return { kind: 'project', id: project.id, projectId: project.id, teamId: project.teamId ?? ctx.hubTeamId, createdBy: project.createdBy, sharedWith: project.members };
}

/**
 * 会话当资源（ADR 0017 决定 4A）：说话 / 中断 / 换机继续只看会话的创建者，不看项目共享。
 * 老会话没有 createdBy 时退回项目创建者。
 */
export function sessionAsResource(session: Session, project: Project, ctx: AccessContext): Resource {
  return {
    kind: 'session',
    id: session.id,
    projectId: project.id,
    teamId: project.teamId ?? ctx.hubTeamId,
    createdBy: session.createdBy ?? project.createdBy
  };
}

/** 对会话做 permission（session.prompt / interrupt / continue）：先要看得见项目。 */
export async function authorizeSession(
  policy: AccessPolicy | undefined,
  actor: Subject | null,
  project: Project | null,
  session: Session | null,
  permission: Permission
): Promise<Result<Session, DomainError>> {
  if (!session) return err(notFound('会话不存在'));
  const visible = await authorizeProject(policy, actor, project, 'session.read');
  if (!visible.ok) return visible;
  if (!policy) return ok(session);
  const ctx = await policy.context();
  const decision = decide(actor, permission, sessionAsResource(session, visible.value, ctx), ctx);
  return decision.allow ? ok(session) : err(forbidden(decision.reason === 'relation' ? '只有会话的创建者、团队 owner / admin 或被授权的人能这么做' : DENY_MESSAGES[decision.reason]));
}

/**
 * 能不能对项目做 permission。看不见（别的团队、不是自己的也没共享）一律 notFound，不泄露存在；
 * 看得见但没这个权限给 forbidden。回收站里的只有 restore / purge 能碰。
 */
export async function authorizeProject(
  policy: AccessPolicy | undefined,
  actor: Subject | null,
  project: Project | null,
  permission: Permission
): Promise<Result<Project, DomainError>> {
  const allowed = await authorizeProjectResource(policy, actor, project, permission);
  if (!allowed.ok) return allowed;
  return ok(project as Project);
}

/** `authorizeProject` 的投影版本：只有 ProjectLike 字段的调用方（资产审核）也走同一套判定。 */
export async function authorizeProjectResource<T extends ProjectLike>(
  policy: AccessPolicy | undefined,
  actor: Subject | null,
  project: T | null,
  permission: Permission
): Promise<Result<T, DomainError>> {
  if (!project) return err(notFound('项目不存在'));
  const trashOnly = permission === 'project.restore' || permission === 'project.purge';
  const deletedAt = project.deletedAt ?? null;
  if (trashOnly && deletedAt === null) return err(notFound('回收站里没有这个项目'));
  if (!trashOnly && deletedAt !== null) return err(notFound('项目不存在'));
  if (!policy) return ok(project);
  const ctx = await policy.context();
  const resource = projectAsResource(project, ctx);
  if (!can(actor, 'project.read', resource, ctx)) return err(notFound('项目不存在'));
  const decision = decide(actor, permission, resource, ctx);
  if (!decision.allow) return err(forbidden(DENY_MESSAGES[decision.reason]));
  return ok(project);
}

/**
 * 能不能把活派到这台机器上（开会话、分叉、换地方继续、建工作空间、看目录）。
 * 本机 Worker 只给集群管理员（can() 第 4 步）。session 开跑 / 派发前都要过这一关。
 */
export async function authorizeWorker(
  policy: AccessPolicy | undefined,
  actor: Subject | null,
  workerId: string | null,
  permission: Permission = 'worker.use'
): Promise<Result<void, DomainError>> {
  if (!policy) return ok(undefined);
  const [ctx, resource] = await Promise.all([policy.context(), policy.worker(workerId)]);
  const decision = decide(actor, permission, resource, ctx);
  if (!decision.allow) return err(forbidden(resource.local ? LOCAL_WORKER_DENIED : decision.reason === 'team' ? '你不能用这台机器' : DENY_MESSAGES[decision.reason]));
  return ok(undefined);
}

/**
 * 团队级的工作空间权限（ADR 0026）：workspace.manage 在团队上（owner / admin 默认有）。
 * teamId 为 null（老数据）按 hub 团队算。
 */
export async function canManageTeamWorkspaces(policy: AccessPolicy | undefined, actor: Subject | null, teamId: string | null): Promise<boolean> {
  if (!policy) return true;
  const ctx = await policy.context();
  const team = teamId ?? ctx.hubTeamId;
  if (team === null) return false;
  return can(actor, 'workspace.manage', { kind: 'team', id: team, teamId: team }, ctx);
}

/** 能用 / 看见这个工作空间的项目：临时的是它所属的项目，长期的是关联到它的项目。 */
export async function projectsOfWorkspace(deps: Pick<Deps, 'projects' | 'workspaces'>, workspace: Workspace): Promise<Project[]> {
  const ids =
    workspace.kind === 'temporary'
      ? workspace.projectId ? [workspace.projectId] : []
      : (await deps.workspaces.linksOf(workspace.id)).map((link) => link.projectId);
  const projects: Project[] = [];
  for (const id of ids) {
    const project = await deps.projects.byId(id);
    if (project && project.deletedAt === null) projects.push(project);
  }
  return projects;
}

/**
 * 能不能对这个工作空间做 permission（ADR 0026 §4）：
 * 有团队 workspace.manage 的直接可以；否则关联项目里任一个允许 permission 就可以。
 * 一个关联项目都看不见 → notFound（不泄露存在）。
 */
export async function authorizeWorkspace(
  deps: Pick<Deps, 'projects' | 'workspaces' | 'access'>,
  actor: Subject | null,
  workspace: Workspace | null,
  permission: Permission
): Promise<Result<Workspace, DomainError>> {
  if (!workspace || workspace.state === 'removed') return err(notFound('工作空间不存在'));
  if (!deps.access) return ok(workspace);
  if (await canManageTeamWorkspaces(deps.access, actor, workspace.teamId)) return ok(workspace);
  let denied: DomainError | null = null;
  for (const project of await projectsOfWorkspace(deps, workspace)) {
    const allowed = await authorizeProject(deps.access, actor, project, permission);
    if (allowed.ok) return ok(workspace);
    if (allowed.error.code !== 'not_found') denied = allowed.error;
  }
  return err(denied ?? notFound('工作空间不存在'));
}

/** 路由上的各种 id → 它所在的项目（任务、会话、工作空间都挂在项目下）。找不到是 null。 */
export type ResourceRef =
  | { readonly kind: 'project'; readonly id: string }
  | { readonly kind: 'task'; readonly id: string }
  | { readonly kind: 'session'; readonly id: string }
  | { readonly kind: 'workspace'; readonly id: string };

/**
 * 会话的「来源项目」（#243）：只认出生时定死、之后不能改的来源。
 *
 * - 有任务：跟着任务走；
 * - 容器会话：创建时落定的 `originProjectId` 优先（#243：新数据唯一权威）；
 * - 没有落定来源的容器会话：组合工作空间的项目在创建时固定，组没了就失败关闭，**不**退回工作空间；
 * - 否则只认临时工作空间的项目（属于哪个任务时定死）。
 *
 * 长期工作空间的 `projectId` 只是「最早为哪个项目建的」记录，关联表（ProjectWorkspaceLink）
 * 之后也能改；拿它们当授权依据等于允许事后把会话转手，所以一律不算来源，返回 null 由调用方拒绝。
 *
 * 用于授权、资产与 bot 身份等需要可信来源的场合；放置 / 列表归属仍走 `projectOfSession`。
 */
export async function projectOfSessionOrigin(
  deps: Omit<ProjectLookupDeps, 'bots'>,
  session: Session
): Promise<Project | null> {
  if (session.taskId !== null) {
    const task = await deps.tasks.byId(session.taskId);
    return task ? deps.projects.byId(task.projectId) : null;
  }
  // #243：新容器会话在派生时把已验证的项目写死；项目后来被删就失败关闭，不再从工作空间反推。
  if (session.originProjectId) {
    return deps.projects.byId(session.originProjectId);
  }
  if (session.groupId) {
    const group = await deps.workspaceGroups.byId(session.groupId);
    // 组在，项目就是建组时那个；组没了也不看工作空间——那是另一个（可能已被改过的）来源。
    return group ? deps.projects.byId(group.projectId) : null;
  }
  if (session.workspaceId) {
    const workspace = await deps.workspaces.byId(session.workspaceId);
    // 临时空间的 projectId 在出生时定死；长期空间的只是记录，不能当来源。
    if (workspace?.kind === 'temporary' && workspace.projectId !== null) return deps.projects.byId(workspace.projectId);
  }
  return null;
}

export async function projectOfRef(
  deps: Pick<Deps, 'projects' | 'tasks' | 'sessions' | 'workspaces' | 'workspaceGroups'>,
  ref: ResourceRef
): Promise<{ project: Project | null; session: Session | null }> {
  if (ref.kind === 'project') return { project: await deps.projects.byId(asProjectId(ref.id)), session: null };
  if (ref.kind === 'workspace') {
    const workspace = await deps.workspaces.byId(asWorkspaceId(ref.id));
    if (!workspace) return { project: null, session: null };
    const projectId = workspace.projectId ?? (await deps.workspaces.linksOf(workspace.id))[0]?.projectId ?? null;
    return { project: projectId ? await deps.projects.byId(projectId) : null, session: null };
  }
  if (ref.kind === 'session') {
    const session = await deps.sessions.byId(asSessionId(ref.id));
    if (!session) return { project: null, session: null };
    return { project: await projectOfSessionOrigin(deps, session), session };
  }
  const task = await deps.tasks.byId(asTaskId(ref.id));
  return { project: task ? await deps.projects.byId(task.projectId) : null, session: null };
}

/** 列表过滤用：这个人能看的项目（回收站里的不算）。 */
export async function projectReader(policy: AccessPolicy | undefined, actor: Subject | null): Promise<(project: Project) => boolean> {
  if (!policy) return (project) => project.deletedAt === null;
  const ctx = await policy.context();
  return (project) => project.deletedAt === null && can(actor, 'project.read', projectAsResource(project, ctx), ctx);
}

/** 机器列表过滤用：本机 Worker 只给能用它的人看；远端看所在团队。 */
export async function workerReader(policy: AccessPolicy | undefined, actor: Subject | null): Promise<(workerId: string) => Promise<boolean>> {
  if (!policy) return async () => true;
  const ctx = await policy.context();
  return async (workerId) => can(actor, 'worker.read', await policy.worker(workerId), ctx);
}

/**
 * 套件清单的可见性（ADR 0021 §7）：完整清单（含外部组件的包名、来源串）只给能管这台机器运行时的人。
 * 其他人（包括所有 API 令牌——runtime.component.install 令牌拿不到）只看到可信 / 不可信的能力，看不到外部组件。
 */
export async function inventoryViewer(policy: AccessPolicy | undefined, actor: Subject | null): Promise<(worker: Pick<WorkerStatus, 'workerId' | 'origin'>) => Promise<boolean>> {
  if (!policy) return async () => true;
  const ctx = await policy.context();
  return async (worker) => {
    const resource = await policy.worker(worker.origin === 'local' ? null : worker.workerId);
    return can(actor, 'runtime.install', resource, ctx) || can(actor, 'runtime.component.install', resource, ctx);
  };
}

/** 去掉清单、外部组件和组件任务的制品细节；能力（可信 / 不可信）保留，调度提示要用。 */
export function redactInventory(worker: WorkerStatus): WorkerStatus {
  const { inventory: _inventory, drift, runtimeJob, ...rest } = worker;
  return {
    ...rest,
    ...(runtimeJob ? { runtimeJob: { ...runtimeJob, log: runtimeJob.component ? '' : runtimeJob.log, component: undefined, result: undefined } } : {}),
    ...(drift ? { drift: { items: drift.items.filter((item) => item.kind !== 'external' && item.kind !== 'unexpected'), trusted: drift.trusted, untrusted: drift.untrusted } } : {})
  } as WorkerStatus;
}
