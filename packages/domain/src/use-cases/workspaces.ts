import { principalOfSubject, type Subject } from '../access.ts';
import type { Location, Project } from '../project.ts';
import { recurseSubmodules } from '../project.ts';
import type { WorkspaceGroup } from '../workspace-group.ts';
import { groupMemberRoot, groupSessionRoot } from '../workspace-group.ts';
import { isContainerSession, type Session } from '../session.ts';
import { ambiguousPlaceError, concurrencyOf, isUsable, newWorkspace, normalizePath, type Workspace } from '../workspace.ts';
import { folderNameProblem, insideRoots, MANAGED_DIR, projectSlug } from '../directories.ts';
import type { Machine } from './machine-dirs.ts';
import { authorizeWorker } from './authorization.ts';
import { claimOf, createDirectory, gitOn, isEmptyDirectory, listOn, normalize, parentOf, resolveMachine, rootsOf } from './machine-dirs.ts';
import type { ProjectId, TaskId, WorkspaceGroupId, WorkspaceId } from '../ids.ts';
import { asProjectId, asWorkspaceId } from '../ids.ts';
import type { DomainError } from '../errors.ts';
import { conflict, invalid, notFound } from '../errors.ts';
import { err, ok, type Result } from '../result.ts';
import type { Deps } from './deps.ts';
import type { PersistentAgentRepository } from '../ports/bot-repository.ts';
import type { ProjectRepository } from '../ports/project-repository.ts';
import type { TaskRepository } from '../ports/task-repository.ts';
import type { WorkspaceGroupRepository } from '../ports/workspace-groups.ts';
import type { WorkspaceRepository } from '../ports/workspace-repository.ts';
import { withRollbackFence, workdirTarget } from './workdir-safety.ts';

/**
 * 会话属于哪个项目：
 * - 有任务的会话跟着任务走；
 * - 容器会话（#221 步骤 7）没有任务，按归属兜底：组合工作空间 → 工作空间登记的项目。
 * 三样都没有就返回 null，调用方必须当成「落不了地」拒绝，而不是猜。
 *
 * 依赖一律必填：每个调用方都得明确给出这三样查找端口，避免「忘了传 → 静默返回 null」。
 * `bots` 目前不参与判定（bot 不隶属项目，项目从会话实际落的工作空间反推），但保留在依赖里
 * 让「会话 → 项目」只有一个入口，调用方不用猜哪些端口与归属有关。
 */
export interface ProjectLookupDeps {
  readonly tasks: Pick<TaskRepository, 'byId'>;
  readonly projects: Pick<ProjectRepository, 'byId'>;
  readonly workspaceGroups: Pick<WorkspaceGroupRepository, 'byId'>;
  readonly bots: Pick<PersistentAgentRepository, 'byId'>;
  readonly workspaces: Pick<WorkspaceRepository, 'byId'>;
}

export async function projectOfSession(
  deps: ProjectLookupDeps,
  session: Pick<Session, 'taskId' | 'workspaceId' | 'groupId' | 'botId'>
): Promise<Project | null> {
  if (!isContainerSession(session)) {
    const task = await deps.tasks.byId(session.taskId as TaskId);
    return task ? deps.projects.byId(task.projectId) : null;
  }
  if (session.groupId) {
    const group = await deps.workspaceGroups.byId(session.groupId);
    if (group) return deps.projects.byId(group.projectId);
  }
  // bot 不再隶属单个项目，项目从会话实际落的工作空间反推（同一 bot 可在多个项目里跑）。
  if (session.workspaceId) {
    const workspace = await deps.workspaces.byId(session.workspaceId);
    if (workspace?.projectId) return deps.projects.byId(workspace.projectId);
  }
  return null;
}

/** A taskless Thread may use a registered directory originally created outside
 * its project. Neither the mutable workspace claim alone nor the historical
 * project alone grants browsing; they must identify the same live placement. */
export async function projectForSessionFiles(
  deps: ProjectLookupDeps & { workspaces: Pick<WorkspaceRepository, 'byId' | 'linksOf'> },
  session: Pick<Session,'taskId'|'groupId'|'originProjectId'|'workspaceId'|'workerId'|'botId'>
): Promise<Project | null> {
  if (session.taskId !== null || session.groupId || session.botId || !session.originProjectId || !session.workspaceId)
    return projectOfSession(deps, session);
  const w = await deps.workspaces.byId(session.workspaceId);
  if (!w || !isUsable(w) || w.workerId !== session.workerId) return null;
  if (w.kind === 'long_lived') {
    const owners = await deps.workspaces.linksOf(w.id);
    if (owners.length !== 1 || owners[0]?.projectId !== session.originProjectId) return null;
  } else if (w.projectId !== session.originProjectId) return null;
  return deps.projects.byId(session.originProjectId);
}

/**
 * 一条会话实际在哪个目录干活：听它的工作空间。没有工作空间（或已删除）时退回项目的默认工作空间；
 * 都没有 root 为空串，调用方必须拒绝，不能把它当成 /。
 */
export async function locationOf(
  deps: Pick<Deps, 'workspaces'> & Partial<Pick<Deps, 'workspaceGroups'>>,
  project: Project,
  session: Pick<Session, 'workerId' | 'workspaceId'> & { readonly groupId?: WorkspaceGroupId | null } | null
): Promise<Location> {
  if (session?.groupId && deps.workspaceGroups) {
    // 组合工作空间：amp 布局的 cwd 是主仓库目录；老组（flat）仍用容器根。
    // git / 提交仍按成员仓库走（locationsOf + member），不能在容器根上跑。
    const group = await deps.workspaceGroups.byId(session.groupId);
    if (group !== null && group.root !== '') return { workerId: group.workerId, root: groupSessionRoot(group) };
  }
  if (session?.workspaceId) {
    const workspace = await deps.workspaces.byId(session.workspaceId);
    if (workspace && workspace.state !== 'removed') return { workerId: workspace.workerId, root: workspace.path };
  }
  const fallback = await defaultWorkspaceFor(deps, project.id);
  return fallback ? { workerId: fallback.workerId, root: fallback.path } : { workerId: session?.workerId ?? null, root: '' };
}

/**
 * 没指定工作空间时用哪个：项目最早登记的、还能用的长期工作空间（迁移来的老项目就是原来的项目目录）。
 * 给了 workerId（null = Server 本机）就只在那台机器上找。没有返回 null：让人在运行面板里选。
 */
export async function defaultWorkspaceFor(
  deps: Pick<Deps, 'workspaces'>,
  projectId: ProjectId,
  workerId?: string | null
): Promise<Workspace | null> {
  const candidates = (await deps.workspaces.byProject(projectId))
    .filter((workspace) => workspace.kind === 'long_lived' && isUsable(workspace) && (workerId === undefined || workspace.workerId === workerId))
    .sort((a, b) => a.createdAt - b.createdAt);
  return candidates[0] ?? null;
}

export interface SessionLocationMember {
  readonly workspaceId: WorkspaceId;
  readonly name: string;
  /** 对应 Project.repos[].id；单仓会话可省略。 */
  readonly repoId?: string;
  /** 成员仓库的绝对路径（主仓库 `<root>/<name>`，附加仓 `<root>/repos/<name>`；老组都在 `<root>/<name>`）。 */
  readonly root: string;
  readonly state: 'ready' | 'preparing' | 'failed';
}

export interface SessionLocation {
  /** 会话 cwd：多仓库时是主仓库目录（老组是容器根），单仓库时就是那个工作空间的路径。空串 = 没有可用位置，调用方必须拒绝。 */
  readonly root: string;
  readonly workerId: string | null;
  /** 多仓库才有；单仓库为 null。 */
  readonly group: WorkspaceGroup | null;
  readonly members: readonly SessionLocationMember[];
}

/**
 * 这条会话能碰到的所有目录（docs/design/multi-repo.md §5）：组合工作空间返回容器 + 每个成员仓库，
 * 单仓库会话返回一项。`root === ''` 表示没有可用位置——不要把它当成 `/`。
 */
export async function locationsOf(
  deps: Pick<Deps, 'workspaces'> & Partial<Pick<Deps, 'workspaceGroups'>>,
  project: Project,
  session: Pick<Session, 'workerId' | 'workspaceId'> & { readonly groupId?: WorkspaceGroupId | null } | null
): Promise<SessionLocation> {
  if (session?.groupId && deps.workspaceGroups) {
    const group = await deps.workspaceGroups.byId(session.groupId);
    if (group !== null) {
      return {
        root: groupSessionRoot(group),
        workerId: group.workerId,
        group,
        members: group.members.flatMap((member) => {
          const root = groupMemberRoot(group, member.workspaceId);
          return root === null ? [] : [{ workspaceId: member.workspaceId, name: member.name, ...(member.repoId === null ? {} : { repoId: member.repoId }), root, state: member.state }];
        })
      };
    }
  }
  const single = await locationOf(deps, project, session);
  if (single.root === '') return { root: '', workerId: single.workerId, group: null, members: [] };
  const name = single.root.split('/').filter(Boolean).pop() ?? '';
  const workspaceId = session?.workspaceId ?? null;
  return {
    root: single.root,
    workerId: single.workerId,
    group: null,
    members: [{ workspaceId: workspaceId ?? asWorkspaceId(name), name, root: single.root, state: 'ready' }]
  };
}

/** 项目名下还在的工作空间（不含已删除的），长期在前、临时在后，各自按新旧排。 */
export async function listWorkspacesUseCase(
  deps: Pick<Deps, 'projects' | 'workspaces'>,
  projectId: string
): Promise<Result<Workspace[], DomainError>> {
  const id: ProjectId = asProjectId(projectId);
  if (!(await deps.projects.byId(id))) return err(notFound('项目不存在'));
  const all = await deps.workspaces.byProject(id);
  const rank = (workspace: Workspace): number => (workspace.kind === 'long_lived' ? 0 : 1);
  return ok(
    all
      .filter((workspace) => workspace.state !== 'removed')
      .sort((a, b) => rank(a) - rank(b) || a.createdAt - b.createdAt)
  );
}

/** 运行面板里一行：工作空间本身 + 现在有哪些任务正在里面跑会话（并发警告用）。 */
export interface WorkspaceView {
  readonly workspace: Workspace;
  /** 本项目正在里面跑会话的任务。 */
  readonly runningTaskIds: readonly string[];
  /** 别的项目正在里面跑的会话数（ADR 0026 Q6：只给个数，不透露是哪个项目 / 任务）。 */
  readonly otherProjectSessions: number;
  /** 独占归属：认领这个长期工作空间的项目；没人认领（团队页新建）时都是 null。 */
  readonly ownerProjectId: string | null;
  readonly ownerProjectName: string | null;
}

/** 同 listWorkspacesUseCase，另附每个工作空间里正在跑的任务——面板据此提示「另一个任务也在这里干活」。 */
export async function workspaceViewsUseCase(
  deps: Pick<Deps, 'projects' | 'sessions' | 'tasks' | 'workspaces'>,
  projectId: string
): Promise<Result<WorkspaceView[], DomainError>> {
  const listed = await listWorkspacesUseCase(deps, projectId);
  if (!listed.ok) return listed;
  const views: WorkspaceView[] = [];
  for (const workspace of listed.value) {
    const link = (await deps.workspaces.linksOf(workspace.id))[0] ?? null;
    const owner = link === null ? null : await deps.projects.byId(link.projectId);
    views.push({
      workspace,
      ...(await workspaceConcurrency(deps, workspace.id, projectId)),
      ownerProjectId: link?.projectId ?? null,
      ownerProjectName: owner?.name ?? null
    });
  }
  return ok(views);
}

/** 某个工作空间里正在跑的会话：本项目的任务 id + 别的项目的会话数。 */
export async function workspaceConcurrency(
  deps: Pick<Deps, 'sessions' | 'tasks'>,
  workspaceId: string,
  projectId: string
): Promise<{ readonly runningTaskIds: readonly string[]; readonly otherProjectSessions: number }> {
  const running = (await deps.sessions.listByWorkspace(asWorkspaceId(workspaceId))).filter((session) => session.status === 'running');
  const withProject: { taskId: string; projectId: string | null }[] = [];
  for (const session of running) {
    const task = isContainerSession(session) ? null : await deps.tasks.byId(session.taskId as TaskId);
    // 容器会话（#221 步骤 7）没有任务：记成空串，projectId 为 null 时只会落进「别的项目的会话」计数。
    withProject.push({ taskId: session.taskId ?? '', projectId: task?.projectId ?? null });
  }
  return concurrencyOf(withProject, projectId);
}

/**
 * 新建持久工作空间（§4.1）：
 * - `create`：在那台机器的 `<roots[0]>/agent-hub/<项目 slug>` 新建（名字被占就 -2、-3……），平台建的；
 *   项目绑了仓库就 clone 到那里（cloned），没绑就是空目录（created）；
 *   给了 `path` 就建在那里：必须是绝对路径、父目录已存在、它自己还不存在、不属于别的项目；
 * - `link`：选一个已有目录，人的目录，平台永不删。
 * 同一台机器同一个目录已经登记过就直接返回那一条（幂等）。
 */
export type LongLivedPlan = { readonly mode: 'create'; readonly path?: string } | { readonly mode: 'link'; readonly path: string };

export interface PrepareLongLivedCommand {
  readonly projectId: string;
  /** 人选的机器（null = 本机）。记账时记真实 Worker id。 */
  readonly workerId: string | null;
  readonly plan: LongLivedPlan;
  /** Explicitly create an empty directory even when the project has a repository. */
  readonly skipRepo?: boolean;
  /** Server 本机的起点（没有本机 Worker 报 roots 时兜底）。 */
  readonly home: string;
  readonly actor?: Subject | null;
}

/**
 * 认领冲突的统一说法（#233）：同一个目录已经属于别的项目时，绝不把现任挤掉。
 * 并发认领的失败方未必有权看见现任项目，所以这里不点名——避免通过错误信息泄露归属。
 */
export function claimConflictError(): DomainError {
  return conflict('这个目录已经分配给其他项目了。先在那边释放，或在那个项目里把它转移到本项目');
}

export async function prepareLongLivedWorkspaceUseCase(
  deps: Pick<Deps, 'fs' | 'git' | 'gateway' | 'now' | 'projects' | 'workspaces' | 'access' | 'repoAuth'> & Partial<Pick<Deps, 'workdirSafety'>>,
  command: PrepareLongLivedCommand
): Promise<Result<Workspace, DomainError>> {
  const project = await deps.projects.byId(asProjectId(command.projectId));
  if (!project) return err(notFound('项目不存在'));
  // ADR 0026：为项目新建 = 在项目的团队里建（项目仓库只是默认配方）+ 关联到这个项目
  const prepared = await prepareTeamWorkspace(deps, {
    teamId: project.teamId,
    originProjectId: project.id,
    repo: !command.skipRepo && project.repo ? { url: project.repo.url, branch: project.repo.defaultBranch } : null,
    requireEmpty: command.skipRepo === true,
    slug: projectSlug(project.name) ?? 'project',
    workerId: command.workerId,
    plan: command.plan,
    home: command.home,
    actor: command.actor ?? null
  });
  if (!prepared.ok) return prepared;
  const claim = () => deps.workspaces.claim({ projectId: project.id, workspaceId: prepared.value.id, linkedBy: actorId(command.actor ?? null), linkedAt: deps.now() });
  let claimed: Awaited<ReturnType<typeof claim>>;
  if (deps.workdirSafety) {
    const result = await deps.workdirSafety.runExclusive(async () => {
      const current = await deps.workspaces.byId(prepared.value.id);
      if (!current || current.state === 'removed') return null;
      try { deps.workdirSafety!.assertNoRemoval(workdirTarget(current)); } catch { return null; }
      return claim();
    });
    if (!result) return err(conflict('工作目录不存在或有待确认的删除'));
    claimed = result;
  } else claimed = await claim();
  if (claimed.status === 'conflict') return err(claimConflictError());
  if (claimed.status === 'ambiguous') return err(ambiguousPlaceError());
  return prepared;
}

export interface PrepareTeamWorkspaceCommand {
  readonly teamId: string | null;
  /** 为哪个项目建的（只作记录）；团队页直接建是 null。 */
  readonly originProjectId: ProjectId | null;
  /** 仓库配方（Q3：存在工作空间上）。null = 空目录。 */
  readonly repo: { readonly url: string; readonly branch: string | null } | null;
  /** 托管目录名的基础。 */
  readonly slug: string;
  readonly workerId: string | null;
  readonly plan: LongLivedPlan;
  /** Project-scoped empty mode must not reuse a registered repository. */
  readonly requireEmpty?: boolean;
  readonly home: string;
  readonly actor: Subject | null;
}

/**
 * 团队里建 / 登记一个长期工作空间（不关联任何项目）：
 * 同团队同机器完全相同的目录已经登记过就返回那一条（幂等），嵌套的拒绝。
 */
export async function prepareTeamWorkspace(
  deps: Pick<Deps, 'fs' | 'git' | 'gateway' | 'now' | 'projects' | 'workspaces' | 'access' | 'repoAuth'> & Partial<Pick<Deps, 'workdirSafety'>>,
  command: PrepareTeamWorkspaceCommand
): Promise<Result<Workspace, DomainError>> {
  const resolved = await resolveMachine(deps, command.workerId);
  if (!resolved.ok) return resolved;
  const allowed = await authorizeWorker(deps.access, command.actor, resolved.value.workerId);
  if (!allowed.ok) return allowed;
  const machine = resolved.value;
  const claimFor = (path: string) => claimOf(deps, { teamId: command.teamId, projectId: command.originProjectId, workerId: machine.workerId, path });

  const git = gitOn(deps, machine.route);
  let path: string;
  let source: Workspace['source'];
  let branch: string | null = null;
  let isGit: boolean | null = null;
  let repoUrl: string | null = null;
  if (command.plan.mode === 'link') {
    if (!command.plan.path.startsWith('/')) return err(invalid('目录必须是绝对路径'));
    const listed = await listOn(deps, machine.route, normalizePath(command.plan.path));
    if (!listed.ok) return listed;
    if (listed.value === null) return err(invalid(`目录不存在：${command.plan.path}`));
    path = listed.value.path;
    source = 'linked';
    const taken = await claimFor(path);
    if (!taken.ok) return taken;
    if (taken.value) return ok(taken.value);
    // 探测只是为了卡片上显示分支；失败（老 Worker 不认 ws.*）不挡关联
    const inspected = await git.inspect(path);
    if (inspected.ok) {
      isGit = inspected.value.isGit;
      branch = inspected.value.branch;
    }
  } else {
    const place = command.plan.path
      ? await chosenPlace(deps, claimFor, machine, command.plan.path, command.home, command.requireEmpty === true)
      : await managedPlace(deps, command.slug, machine.route, command);
    if (!place.ok) return place;
    if (command.repo) {
      // 有仓库：把它下载到选的目录 / 托管目录（默认用那台机器自己的 git 凭据；空目录也能直接 clone 进去）
      const origin = command.originProjectId ? await deps.projects.byId(command.originProjectId) : null;
      const auth = (await deps.repoAuth?.forUrl(machine.workerId, command.repo.url, command.originProjectId)) ?? undefined;
      const repo = command.repo;
      const cloned = await withRollbackFence(deps, { workerId: machine.workerId, cwd: `${place.value.parent === '/' ? '' : place.value.parent}/${place.value.name}` }, () => git.clone({
        repoUrl: repo.url,
        parent: place.value.parent,
        name: place.value.name,
        branch: repo.branch,
        ...(auth ? { auth } : {}),
        ...(origin && recurseSubmodules(origin) ? { recurseSubmodules: true } : {})
      }));
      if (!cloned.ok) return cloned;
      path = cloned.value.path;
      branch = cloned.value.branch;
      isGit = true;
      source = 'cloned';
      repoUrl = command.repo.url;
    } else if (place.value.exists) {
      // 人在目录选择器里刚建好的空文件夹：直接用
      path = `${place.value.parent === '/' ? '' : place.value.parent}/${place.value.name}`;
      isGit = false;
      source = 'created';
    } else {
      const made = await createDirectory(deps, { workerId: machine.workerId, parent: place.value.parent, name: place.value.name, home: command.home });
      if (!made.ok) return made;
      path = made.value.path;
      isGit = false;
      source = 'created';
    }
    const again = await claimFor(path);
    if (command.requireEmpty && !again.ok) return again;
    if (command.requireEmpty && again.ok && again.value && !isRegisteredEmpty(again.value)) return err(conflict('这个目录已登记为仓库，不能作为空目录使用'));
    if (again.ok && again.value) return ok(again.value);
  }

  const created = newWorkspace({
    projectId: command.originProjectId,
    teamId: command.teamId,
    repoUrl,
    workerId: machine.workerId,
    path,
    kind: 'long_lived',
    source,
    branch,
    isGit,
    now: deps.now()
  });
  if (!created.ok) return created;
  // 保存结果必须显式消费：撞到同位置唯一登记就复用它；历史重复 / 改目录撞车则拒绝，不能假装建成。
  const saved = await deps.workspaces.save(created.value);
  if (saved.status === 'ambiguous' || saved.status === 'place-taken') return err(ambiguousPlaceError());
  if (command.requireEmpty && !isRegisteredEmpty(saved.workspace)) return err(conflict('这个目录已登记为仓库，不能作为空目录使用'));
  return ok(saved.workspace);
}

function isRegisteredEmpty(workspace: Workspace): boolean {
  return workspace.isGit === false && workspace.repoUrl === null;
}

export function actorId(actor: Subject | null): string | null {
  return principalOfSubject(actor)?.user.id ?? null;
}

/** `<roots[0]>/agent-hub-workspaces/<slug>`：先确保托管这层在，再挑一个磁盘上还没有的名字（还没建）。 */
async function managedPlace(
  deps: Pick<Deps, 'fs' | 'gateway'>,
  slug: string,
  owner: string | null,
  command: Pick<PrepareTeamWorkspaceCommand, 'workerId' | 'home'>
): Promise<Result<{ readonly parent: string; readonly name: string; readonly exists: boolean }, DomainError>> {
  const roots = await rootsOf(deps, owner, command.workerId, command.home);
  const root = roots[0];
  if (root === undefined) return err(invalid('这台机器没有可以新建目录的位置'));
  const base = await createDirectory(deps, { workerId: owner, parent: root, name: MANAGED_DIR, home: command.home });
  if (!base.ok) return base;
  const listed = await listOn(deps, owner, base.value.path);
  if (!listed.ok) return listed;
  const taken = new Set((listed.value?.entries ?? []).map((entry) => entry.name));
  return ok({ parent: base.value.path, name: freeName(slug, taken), exists: false });
}

/**
 * 人指定的新目录：校验完拆成 parent + name，真正创建（mkdir / clone）留给调用方。
 * 目录可以还不存在（父目录得在），也可以是个空目录（目录选择器里「新建文件夹」刚建的）；
 * 已经有东西的目录不行——那是「选已有目录」。
 */
async function chosenPlace(
  deps: Pick<Deps, 'fs' | 'gateway'>,
  claimFor: (path: string) => Promise<Result<Workspace | null, DomainError>>,
  machine: Machine,
  raw: string,
  home: string,
  requireEmpty: boolean
): Promise<Result<{ readonly parent: string; readonly name: string; readonly exists: boolean }, DomainError>> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) return err(invalid('目录必须是绝对路径'));
  if (trimmed.split('/').includes('..')) return err(invalid('目录里不能有 ..'));
  const path = normalize(trimmed);
  const parent = parentOf(path);
  const name = path.split('/').at(-1) ?? '';
  if (parent === null || name === '') return err(invalid('不能用根目录'));
  const problem = folderNameProblem(name);
  if (problem !== null) return err(invalid(problem));
  if (machine.route === null) {
    const roots = await rootsOf(deps, null, machine.workerId, home);
    if (!insideRoots(parent, roots)) return err(invalid(`「${path}」不在允许新建目录的位置（${roots.join(':')}）`));
  }
  const parentListed = await listOn(deps, machine.route, parent);
  if (!parentListed.ok) return parentListed;
  if (parentListed.value === null) return err(invalid(`父目录不存在：${parent}`));
  const target = await listOn(deps, machine.route, path);
  if (!target.ok) return target;
  if (target.value !== null) {
    const empty = await isEmptyDirectory(deps, machine.route, target.value);
    if (!empty.ok) return empty;
    if (!empty.value) return err(conflict(`「${path}」里已经有东西了；选一个空文件夹，或者改用「选已有目录」`));
  }
  const taken = await claimFor(path);
  if (!taken.ok) return taken;
  if (requireEmpty && taken.value && !isRegisteredEmpty(taken.value)) return err(conflict('这个目录已登记为仓库，不能作为空目录使用'));
  return ok({ parent: parentListed.value.path, name, exists: target.value !== null });
}

/** slug、slug-2、slug-3……第一个没被占的（§7 托管目录名冲突）。 */
export function freeName(slug: string, taken: ReadonlySet<string>): string {
  if (!taken.has(slug)) return slug;
  for (let n = 2; ; n += 1) if (!taken.has(`${slug}-${n}`)) return `${slug}-${n}`;
}

/**
 * 迁移老数据：以前本机的工作空间 workerId 记成 null。本机 Worker 一上线，就把这些登记改记成它的真实 id
 * （幂等：没有 null 的就什么都不做）。remote Worker 上线不碰。返回改了几条。
 */
export async function adoptLocalWorkspacesUseCase(
  deps: Pick<Deps, 'now' | 'workspaces'> & Partial<Pick<Deps, 'workdirSafety'>>,
  worker: { readonly workerId: string; readonly origin: 'local' | 'remote' }
): Promise<number> {
  if (worker.origin !== 'local') return 0;
  if (deps.workdirSafety) return deps.workdirSafety.runExclusive(async () => {
    const legacy = await deps.workspaces.onMachine(null);
    let changed = 0;
    for (const workspace of legacy) {
      try { deps.workdirSafety!.assertUnoccupied(workdirTarget(workspace)); } catch { continue; }
      const saved = await deps.workspaces.save({ ...workspace, workerId: worker.workerId, updatedAt: deps.now() });
      if (saved.status === 'saved') changed++;
    }
    return changed;
  });
  const legacy = await deps.workspaces.onMachine(null);
  let changed = 0;
  for (const workspace of legacy) {
    const saved = await deps.workspaces.save({ ...workspace, workerId: worker.workerId, updatedAt: deps.now() });
    if (saved.status === 'saved') changed += 1;
    else if (saved.status !== 'existing') {
      console.warn(`[domain] 迁移本机工作空间 ${workspace.id} 时目录已有登记，保留原行不覆盖`);
    }
  }
  return changed;
}

/**
 * 这个项目能不能用这个工作空间（ADR 0026）：临时的看 projectId；持久的看关联表——
 * 团队工作空间的 projectId 可能是 null（团队页新建）或别的项目（来源项目），不能拿它判断归属。
 */
export async function usableByProject(
  deps: { workspaces: Pick<Deps['workspaces'], 'linksOf'> },
  workspace: Workspace,
  projectId: string
): Promise<boolean> {
  if (workspace.kind === 'temporary') return workspace.projectId === projectId;
  return (await deps.workspaces.linksOf(workspace.id)).some((link) => link.projectId === projectId);
}
