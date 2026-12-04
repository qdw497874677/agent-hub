import { lastUsedWorkspace } from './last-workspace.ts';
import { useEffect, useRef, useState } from 'react';
import { DialogShell, INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from './dialog-shell.tsx';
import { projectKeys } from './query-keys.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, assetsApi, assetSetsApi, providersApi, type CanvasDto, type DeriveFirstPromptResult, type HubModelsDto, type SessionDto, type TaskDto, type WorkerInfoDto } from './api.ts';
import {
  assetNote,
  assetSelectionKey,
  includedAssetIds,
  isIncluded,
  selectionFor,
  submitAssetIds,
  toggleAsset,
  type AssetSelection
} from '../atoms/derive-assets.ts';
import {
  itemCountText,
  setChoiceFor,
  submitAssetSetIds,
  toggleSetChoice,
  type AssetSetChoice
} from '../atoms/asset-sets.ts';
import { useWorkers } from './workers.tsx';
import { WorkspaceChooser, choiceReady, longLivedRequest, repoName, useWorkspaceViews, type WorkspaceChoice } from '../surfaces/workbench/workspace-chooser.tsx';
import { shortPath, workspaceName } from '../atoms/workspace-format.ts';
import { harnessReason } from './harness.tsx';
import { Icon } from '../atoms/icons.tsx';
import { agentNote, canSelectMachine, emptyModelOption, hubCovers, machineAvailability, machineSelectable, startBlockReason, startHint } from './harness-gate.ts';
import { ModelPicker } from '../atoms/model-picker.tsx';
import { useNarrow } from './device.ts';
import { AgentProfilesDialog } from './agent-profiles-dialog.tsx';
import { cloneErrorHint } from '../surfaces/workbench/project-repos.ts';
import { groupStateNote, memberStateLabel, failedGroupIdFromWorkspaces, type WorkspaceGroupView } from '../surfaces/workbench/workspace-group.ts';
import { defaultAgent, verifiedAgent } from './derive-default-agent.ts';
import { WorktreeCreation } from '../surfaces/workbench/worktree-creation.tsx';
import { LaunchButton, launchField } from '../ui/launch-form.tsx';
import { Collapsible } from '@base-ui/react/collapsible';

/** 两个创建对话框：新建任务、从任务派生会话。窄屏下撑满宽度（留 12px 边）。 */
export function NewTaskDialog({
  projectId,
  onDone,
  onCreated
}: {
  projectId: string;
  onDone: () => void;
  onCreated?: (task: TaskDto) => void;
}) {
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const queryClient = useQueryClient();
  const create = useMutation({
    mutationFn: () => api.createTask({ projectId, title: title.trim(), goal: goal.trim() || undefined }),
    onSuccess: async (task) => {
      await queryClient.invalidateQueries({ queryKey: projectKeys.canvas(projectId) });
      onDone();
      onCreated?.(task);
    }
  });

  return (
    <DialogShell title="新建任务" onClose={onDone}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (title.trim() !== '' && !create.isPending) create.mutate();
        }}
      >
        <p className="mb-3 text-head text-primary">新建任务</p>
        <label className="mb-1 block text-meta text-secondary" htmlFor="task-title">标题</label>
        <input
          id="task-title"
          autoFocus
          className={`mb-3 ${INPUT}`}
          placeholder="比如：给登录页加上验证码"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <label className="mb-1 block text-meta text-secondary" htmlFor="task-goal">目标</label>
        <textarea
          id="task-goal"
          className={`mb-4 h-20 resize-none ${INPUT}`}
          placeholder="怎样算做完（可选）"
          value={goal}
          onChange={(event) => setGoal(event.target.value)}
        />
        {create.error ? <p className="mb-2 text-meta text-rust">{(create.error as Error).message}</p> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className={SECONDARY_BUTTON} onClick={onDone}>
            取消
          </button>
          <button type="submit" className={PRIMARY_BUTTON} disabled={title.trim().length === 0 || create.isPending}>
            {create.isPending ? '创建中…' : '创建任务'}
          </button>
        </div>
      </form>
    </DialogShell>
  );
}

/** 选中的那台机器上这个 agent 的模型清单；没选机器或老 Worker 没报，返回 null（退回全局清单）。 */
export function modelsFor(
  workers: readonly WorkerInfoDto[],
  machine: string | null,
  agentId: string
): { models: readonly string[]; defaultModel: string } | null {
  if (machine === null) return null;
  return workers.find((worker) => worker.workerId === machine)?.agentModels?.find((entry) => entry.agentId === agentId) ?? null;
}

/**
 * hub 模型提供商（ADR 0013）的模型接在后面：只给那台机器上这个 agent 认得那种协议的；没选机器不给。
 * 模型 id 是 hub-<slug>/<model>，hub 开会话时才把提供商配给 agent。
 */
export function withHubModels(
  offered: { models: readonly string[]; defaultModel: string },
  workers: readonly WorkerInfoDto[],
  machine: string | null,
  agentId: string,
  hub: readonly HubModelsDto[]
): { models: readonly string[]; defaultModel: string } {
  if (machine === null || hub.length === 0) return offered;
  const protocols = workers.find((worker) => worker.workerId === machine)?.agentModels?.find((entry) => entry.agentId === agentId)?.providers ?? [];
  const extra = hub.filter((provider) => protocols.includes(provider.protocol)).flatMap((provider) => provider.models.map((model) => model.id));
  return extra.length === 0 ? offered : { models: [...offered.models, ...extra], defaultModel: offered.defaultModel };
}

/** 草稿会话页（设计 04）读的启动状态：底部一行摘要 / 为什么还不能发 / 正在准备什么。 */
export interface DraftLaunchState {
  /** 选项齐了，可以发第一句 */
  readonly ready: boolean;
  /** 还不能发的原因（缺机器、缺目录、模型不可用…） */
  readonly hint: string | null;
  readonly pending: boolean;
  /** 正在做的事（下载仓库 / 建目录 / 启动 agent） */
  readonly busy: string | null;
  readonly error: string | null;
  readonly place: string;
  readonly agent: string;
}

export interface DraftLaunchHandle {
  start(firstPrompt: { text: string; clientMessageId: string }): void;
}

export function DeriveDialog({
  canvas,
  taskId,
  initialWorkspace,
  initialWorktree = false,
  worktreePlansAvailable,
  onDone,
  onDerived,
  inline
}: {
  canvas: CanvasDto;
  taskId: string;
  initialWorkspace?: { id: string; workerId: string };
  initialWorktree?: boolean;
  worktreePlansAvailable: boolean;
  onDone: () => void;
  /** 派生成功后调用；不传就和取消一样只关掉。 */
  onDerived?: (session: SessionDto & { firstPrompt?: DeriveFirstPromptResult }) => void;
  /**
   * 草稿会话页（设计 04）里内嵌：不套对话框，选项面板按 open 收起 / 展开；
   * 状态经 onState 报给页面，第一句由页面经 handle.start 带进同一个 derive 请求。
   */
  inline?: {
    open: boolean;
    onState: (state: DraftLaunchState) => void;
    handle: { current: DraftLaunchHandle | null };
  };
}) {
  const [agentId, setAgentId] = useState('');
  const [agentTouched, setAgentTouched] = useState(false);
  const agent = canvas.agents.find((candidate) => candidate.id === agentId);
  const [modelSelection, setModelSelection] = useState<{ value: string; source: 'implicit' | 'manual' | 'profile'; machine: string | null; agentId: string }>({
    value: agent?.defaultModel ?? '', source: 'implicit', machine: initialWorkspace?.workerId ?? null, agentId: ''
  });
  const [profileId, setProfileId] = useState('');
  const [profilesOpen, setProfilesOpen] = useState(false);
  // 手机上先说清「给哪条任务、在哪台机器上开」，再收起不常用的高级项；
  // 桌面上这些区块照旧全部展开（见下面的 max-md:order-*）。
  const narrow = useNarrow();
  const [agentSectionOpen, setAgentSectionOpen] = useState(false);
  const [assetsSectionOpen, setAssetsSectionOpen] = useState(false);
  // 「换 Agent」只做两件事：展开手机上的折叠区，把焦点放回原来的选择器。不动 agent / 机器 / 目录。
  const agentPicker = useRef<HTMLSelectElement>(null);
  const [agentFocusSignal, setAgentFocusSignal] = useState(0);
  useEffect(() => {
    if (agentFocusSignal === 0) return;
    const timer = window.setTimeout(() => {
      const select = agentPicker.current;
      if (select === null) return;
      select.focus();
      select.scrollIntoView({ block: 'center' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [agentFocusSignal]);
  const profiles = useQuery({ queryKey: ['agent-profiles'], queryFn: () => api.agentProfiles(), retry: false });
  const workers = useWorkers();
  // 底部复核行要念出「已有的哪个目录」：和 chooser 共用同一份查询（同一个 key，不多打一次请求）。
  const workspaceViews = useWorkspaceViews(canvas.project.id);
  // 运行面板（workspaces.md §9.3）：先选机器，再选工作目录。
  // 2026-12-03 起预选「上次用的工作目录」（同项目最近活动的会话所在目录）；没有就照旧不预选，「开始」是灰的。
  const [preset] = useState(() => initialWorkspace ?? lastUsedWorkspace(canvas, taskId));
  const [machine, setMachine] = useState<string | null>(preset?.workerId ?? null);
  // 资产（asset-hub.md）：选中机器后看这一趟会带哪些技能 / 指令 / MCP；默认全选，取消即排除。
  // 换机器 / 换项目就重新全选——不同机器下发的是不同的资产集。
  const [assetSelection, setAssetSelection] = useState<AssetSelection | null>(null);
  const assetPlan = useQuery({
    queryKey: ['project-assets', canvas.project.id, machine],
    queryFn: () => assetsApi.projectPlan(canvas.project.id, machine ?? ''),
    enabled: machine !== null,
    retry: false
  });
  const assetEntries = assetPlan.data?.entries ?? [];
  // 带上也起不来的（MCP 缺密钥等）默认不勾，行内标红说原因
  const selection = selectionFor(assetSelection, assetSelectionKey(canvas.project.id, machine), assetEntries);
  // 资产组合（asset-hub.md「资产组合」）：项目默认带哪几组，这里可以整组取消，也可以换成别的组合。
  // 用户没动过 → 不传 assetSetIds（后端按项目默认展开）；动过 → 传当前这组 id（可能为空）。
  const setList = useQuery({ queryKey: ['asset-sets'], queryFn: () => assetSetsApi.list(), retry: false });
  const [assetSetChoice, setAssetSetChoice] = useState<AssetSetChoice | null>(null);
  const sets = setList.data ?? [];
  const chosen = setChoiceFor(assetSetChoice, canvas.project.assetSetIds ?? []);
  const chosenSets = chosen.ids.flatMap((id) => {
    const set = sets.find((candidate) => candidate.id === id);
    return set ? [set] : [];
  });
  const spareSets = sets.filter((set) => !chosen.ids.includes(set.id));
  // 模型清单按机器来：两台机器的 Pi 配的 provider 可能完全不同
  const hubModels = useQuery({ queryKey: ['hub-models', taskId], queryFn: () => providersApi.modelsExplained(taskId), retry: false });
  const hubList = hubModels.data?.providers ?? [];
  const hubHidden = hubModels.data?.hidden ?? [];
  const hubProtocols = [...new Set(hubList.filter((provider) => provider.models.length > 0).map((provider) => provider.protocol))];
  const assessedAvailability = machineAvailability(workers.list, agentId, hubProtocols, {
    loading: workers.list.length === 0 && workers.loading,
    failed: workers.list.length === 0 && workers.failed
  });
  // 全离线是机器的状态，即使还没有选择 agent 也应说明真正的阻碍。
  const availability = agentId === '' && workers.list.length > 0 && workers.list.every((worker) => worker.state !== 'online')
    ? { kind: 'all-offline' as const, total: workers.list.length }
    : assessedAvailability;
  const offered = withHubModels(
    modelsFor(workers.list, machine, agentId) ?? { models: agent?.models ?? [], defaultModel: agent?.defaultModel ?? '' },
    workers.list,
    machine,
    agentId,
    hubList
  );
  // A manual choice belongs to the worker and outer agent that offered it. Do not
  // briefly submit it in another scope while waiting for an effect to run.
  const manualInScope = modelSelection.source === 'manual' && modelSelection.machine === machine && modelSelection.agentId === agentId;
  const model = modelSelection.source === 'manual' && !manualInScope
    ? (offered.models.includes(offered.defaultModel) ? offered.defaultModel : '')
    : modelSelection.value;
  const selectedHub = hubList.flatMap((provider) => provider.models.map((item) => ({ id: item.id, protocol: provider.protocol }))).find((item) => item.id === model) ?? null;
  const [choice, setChoice] = useState<WorkspaceChoice | null>(preset ? { type: 'existing', workspaceId: preset.id } : null);
  // 下载是独立的明确选择，默认不下载；工作目录的选择不会隐式开启它。
  const [downloadRepo, setDownloadRepo] = useState(false);
  const [worktreeOpen, setWorktreeOpen] = useState(initialWorktree);
  const [preparedWorkspace, setPreparedWorkspace] = useState<{ id: string; machine: string } | null>(null);
  const preparedWorkspaceId = preparedWorkspace?.machine === machine ? preparedWorkspace.id : null;
  const noDownloadChoice = useRef<WorkspaceChoice | null>(null);
  // 组合工作目录：建好的那组留着，准备失败时可以原地重试，不必再建一组
  const [group, setGroup] = useState<WorkspaceGroupView | null>(null);
  // 「开始」点不了时的原因：一行话放在按钮上方，手机上不用去猜、也没有 hover 可看
  const hint = startHint({
    agentId,
    agentLabel: agent?.label ?? agentId,
    machine,
    worker: workers.byId(machine),
    model,
    protocol: selectedHub?.protocol ?? null,
    workspaceReady: choiceReady(choice),
    workspaceNeedsPath: choice?.type === 'new_long_lived' && !choice.path,
    hubAvailable: hubCovers(workers.byId(machine), agentId, hubProtocols),
    machines: availability
  });
  // 模型框的空值项：状态为空时显式画出来，别让浏览器把第一项画成「已选」（见 emptyModelOption）
  const emptyModel = emptyModelOption(offered.models, model, hubCovers(workers.byId(machine), agentId, hubProtocols));
  const [phase, setPhase] = useState<'idle' | 'preparing' | 'starting'>('idle');
  // 正在等什么、在哪台机器上等：从点「开始」那一刻的选项取，之后改选项也不会把它说错。
  const [busy, setBusy] = useState<{ readonly title: string; readonly scope: string } | null>(null);
  /** 组合工作目录准备失败时，主按钮不重复建组：让下面的「重试准备」处理这一组。 */
  const groupFailed = choice?.type === 'new_group' && group !== null && group.state === 'failed';
  const selectedProfile = (profiles.data ?? []).find((profile) => profile.id === profileId) ?? null;
  const profileAgent = selectedProfile === null ? null : (canvas.agents.find((candidate) => candidate.id === selectedProfile.agentId) ?? null);
  const profileOptionIds = new Set((profileAgent?.options ?? []).map((option) => option.id));
  const unsupportedProfileOptions =
    selectedProfile === null ? [] : Object.keys(selectedProfile.options).filter((id) => !profileOptionIds.has(id));
  const selectedWorker = workers.byId(machine);
  const catalogKnown = machine === null || (selectedWorker !== undefined &&
    (selectedWorker.agentModels === undefined || selectedWorker.agentModels.some((entry) => entry.agentId === agentId)));
  const profileModelUnavailable =
    selectedProfile !== null &&
    selectedProfile.model !== '' &&
    (!catalogKnown || !offered.models.includes(selectedProfile.model));
  const manualModelUnavailable = manualInScope && model !== '' && (!catalogKnown || !offered.models.includes(model));
  // 手机顶上那张「给谁开、在哪开」的摘要；桌面上不渲染（md:hidden）
  const taskTitle = canvas.tasks.find((task) => task.id === taskId)?.title ?? '这条任务';
  const agentLabel = agent?.label ?? (agentId === '' ? '还没选 agent' : agentId);
  const runtimeReady = machine !== null && machineSelectable(workers.byId(machine), agentId, hubProtocols) && startBlockReason(workers.byId(machine), agentId, model, selectedHub?.protocol ?? null) === null;
  const summaryModel = model === '' ? (runtimeReady ? emptyModel ?? '还没选模型' : '还没选模型') : runtimeReady && offered.models.includes(model) ? model : '所选模型尚未确认可用';
  const machineLabel = machine === null ? '还没选机器' : (workers.byId(machine)?.label ?? '这台机器');
  // 底部复核行：这次会开在哪（机器 / 目录），用什么（agent / 模型）。和上面的选择重复一点，
  // 但它是常驻在按钮边上的那一行——滚下去改完目录不用再翻回去确认。
  const chosenWorkspace =
    choice?.type === 'existing'
      ? (workspaceViews.data ?? []).find(({ workspace }) => workspace.id === choice.workspaceId)?.workspace ?? null
      : null;
  const workspaceSummary = (() => {
    if (choice === null) return '还没选工作目录';
    if (choice.type === 'existing') return chosenWorkspace === null ? (choice.workspaceId === preparedWorkspaceId ? '已准备的工作目录' : '已有的工作目录') : workspaceName(chosenWorkspace);
    if (choice.type === 'existing_group') return '已创建的组合 Worktree';
    if (choice.type === 'new_empty') return '新建空的临时目录';
    if (choice.type === 'new_temporary') return '新建临时工作目录';
    if (choice.type === 'new_worktree') return '新建隔离目录（新分支）';
    if (choice.type === 'new_group') return `新建组合工作目录（${choice.repoIds.length} 个仓库）`;
    if (choice.mode === 'create' && !canvas.project.repo) return '新建空目录不可用，请重新选择';
    const how = choice.mode === 'link' ? '选已有目录' : choice.mode === 'create' && canvas.project.repo ? '下载仓库' : '新建空目录';
    return choice.path === null
      ? `新建持久目录 · ${how} · 还没选目录`
      : `新建持久目录 · ${how} · ${shortPath(choice.path)}`;
  })();
  // agent / 模型这块什么时候自己打开：模型没选或配置对不上时，别让人猜「开始」为什么是灰的
  const modelNeedsAttention = model === '' || manualModelUnavailable || profileModelUnavailable || unsupportedProfileOptions.length > 0;
  useEffect(() => {
    if (narrow && modelNeedsAttention) setAgentSectionOpen(true);
  }, [narrow, modelNeedsAttention]);
  const queryClient = useQueryClient();
  const projectId = canvas.project.id;
  /** 建组失败后把那一组找回来（见 failedGroupIdFromWorkspaces）；找不回来就只留错误，不再抛新错盖住它。 */
  const adoptFailedGroup = async (taskIdForGroup: string, since: number): Promise<WorkspaceGroupView | null> => {
    try {
      const canvasNow = await api.canvas(projectId);
      const id = failedGroupIdFromWorkspaces(canvasNow.workspaces, taskIdForGroup, since);
      if (id === null) return null;
      const found = await api.workspaceGroup(id);
      return found.state === 'failed' ? found : null;
    } catch {
      return null;
    }
  };
  const derive = useMutation({
    mutationFn: async (first?: { text: string; clientMessageId: string }) => {
      // Read the latest query cache synchronously, before any workspace write:
      // a poll can settle after this render but before the click is handled.
      const currentWorkers = queryClient.getQueryData<readonly WorkerInfoDto[]>(['workers']) ?? workers.list;
      const currentHub = queryClient.getQueryData<{ providers: readonly HubModelsDto[] }>(['hub-models', taskId])?.providers ?? hubList;
      const currentProtocols = [...new Set(currentHub.filter((provider) => provider.models.length > 0).map((provider) => provider.protocol))];
      const currentWorker = currentWorkers.find((worker) => worker.workerId === machine);
      const currentOffered = withHubModels(modelsFor(currentWorkers, machine, agentId) ?? { models: agent?.models ?? [], defaultModel: agent?.defaultModel ?? '' }, currentWorkers, machine, agentId, currentHub);
      const currentCatalogKnown = machine === null || (currentWorker !== undefined &&
        (currentWorker.agentModels === undefined || currentWorker.agentModels.some((entry) => entry.agentId === agentId)));
      const currentProtocol = currentHub.find((provider) => provider.models.some((item) => item.id === model))?.protocol ?? null;
      const currentHint = startHint({ agentId, agentLabel: agent?.label ?? agentId, machine, worker: currentWorker, model, protocol: currentProtocol,
        workspaceReady: choiceReady(choice), workspaceNeedsPath: choice?.type === 'new_long_lived' && !choice.path,
        hubAvailable: hubCovers(currentWorker, agentId, currentProtocols),
        machines: machineAvailability(currentWorkers, agentId, currentProtocols, { loading: currentWorkers.length === 0 && workers.loading, failed: currentWorkers.length === 0 && workers.failed }) });
      if (currentHint !== null) throw new Error(currentHint);
      if (((manualInScope && model !== '') || (selectedProfile !== null && selectedProfile.model !== '')) &&
        (!currentCatalogKnown || !currentOffered.models.includes(model))) throw new Error('所选模型在当前机器/运行时不可用，请重新选择模型');
      if (machine === null) throw new Error('先选机器');
      if (!choice) throw new Error('先选机器和工作目录');
      if (choice.type === 'new_long_lived' && choice.mode === 'create' && !canvas.project.repo) throw new Error('项目未配置可下载的仓库，请重新选择工作目录');
      if (!downloadRepo && (choice.type === 'new_temporary' || choice.type === 'new_worktree' || choice.type === 'new_group' || (choice.type === 'new_long_lived' && choice.mode === 'create'))) {
        throw new Error('请重新选择工作目录；当前未选择下载仓库');
      }
      if (downloadRepo && ((choice.type === 'existing' && choice.workspaceId !== preparedWorkspaceId) || choice.type === 'new_empty' || (choice.type === 'new_long_lived' && choice.mode !== 'create'))) {
        throw new Error('请重新选择用于准备仓库的目录');
      }
      const place = workers.byId(machine)?.label ?? '这台机器';
      // 选了「新建隔离 worktree」：不在这里建空间，交给 server 按项目配置现建并跑准备命令
      // （workspaceId 为空、workspaceMode=isolated 才会走档位）。
      const isolateNew = choice.type === 'new_worktree';
      const groupNew = choice.type === 'new_group';
      let workspaceId: string | null = null;
      if (isolateNew) {
        workspaceId = null;
        setBusy({ title: '正在准备隔离目录…', scope: place });
      } else if (choice.type === 'existing') workspaceId = choice.workspaceId;
      else if (choice.type === 'existing_group') { /* Use the already-created group below. */ }
      else if (!groupNew) {
        setPhase('preparing');
        // 进度只说这一趟真正在做的事（下载仓库 / 建目录 / 登记），别拿「下载」概括所有准备。
        if (choice.type === 'new_empty') setBusy({ title: '正在新建空的临时目录…', scope: place });
        else if (choice.type === 'new_temporary') setBusy({ title: '正在新建临时工作目录…', scope: place });
        else if (choice.mode === 'link') setBusy({ title: '正在登记持久工作目录…', scope: `${place} · ${shortPath(choice.path ?? '')}` });
        else if (choice.mode === 'create' && canvas.project.repo)
          setBusy({
            title: '正在下载仓库…',
            scope: `${place} · ${repoName(canvas.project.repo.url)} → ${shortPath(choice.path ?? '')}`
          });
        else setBusy({ title: '正在新建持久工作目录…', scope: `${place} · ${shortPath(choice.path ?? '')}` });
        const made = await api.createWorkspace(
          projectId,
          choice.type === 'new_empty'
            ? { workerId: machine, kind: 'temporary', taskId, mode: 'empty' }
            : choice.type === 'new_temporary'
              ? { workerId: machine, kind: 'temporary', taskId }
              : longLivedRequest(machine, choice)
        );
        workspaceId = made.id;
        setPreparedWorkspace({ id: made.id, machine });
        // 建好了就记成「已有的」：重试时不再新建第二个
        setChoice({ type: 'existing', workspaceId });
        void queryClient.invalidateQueries({ queryKey: ['workspaces', projectId] });
      }
      // 组合工作目录（docs/design/multi-repo.md §11.5）：先把每个仓库的 worktree 备好，再派生会话；
      // 只把 groupId 交给 derive，整组跟随。失败留在这页：原因 + 重试准备，不静默吞掉。
      let groupId: string | null = choice.type === 'existing_group' ? choice.groupId : null;
      if (groupNew) {
        if (group !== null && group.state === 'ready') {
          groupId = group.id;
        } else {
          setPhase('preparing');
          setBusy({ title: '正在准备组合工作目录…', scope: `${place} · ${choice.type === 'new_group' ? choice.repoIds.length : 0} 个仓库` });
          const since = Date.now();
          let made: WorkspaceGroupView;
          try {
            made = await api.createWorkspaceGroup(projectId, {
              taskId,
              workerId: machine,
              ...(choice.type === 'new_group' && choice.repoIds.length > 0 ? { repoIds: choice.repoIds } : {})
            });
          } catch (failure) {
            // 后端建组失败时只回错误：成员的工作目录已经登记，带着 groupId。
            // 把那一组找回来，对话框里才能显示原因、并给出「重试准备」。
            const recovered = await adoptFailedGroup(taskId, since);
            if (recovered) setGroup(recovered);
            throw failure;
          }
          setGroup(made);
          if (made.state !== 'ready') {
            throw new Error(made.error?.trim() || '组合工作目录准备失败');
          }
          groupId = made.id;
        }
        void queryClient.invalidateQueries({ queryKey: ['workspace-group', groupId] });
        setPhase('starting');
      } else {
        setPhase(isolateNew ? 'preparing' : 'starting');
      }
      const workspaceMode: 'shared' | 'isolated' | null = isolateNew ? 'isolated' : null;
      // 资产：一项都没取消就不传（旧行为：用项目生效集全部）；取消了就传勾选后的 id（可能为空数组）。
      const assetIds = submitAssetIds(assetEntries, selection);
      // 组合同理：没动过就不传（用项目默认），动过就传当前选中（可能为空数组）。
      const assetSetIds = submitAssetSetIds(chosen);
      return api.derive({
        taskId,
        agentId,
        model,
        workerId: machine,
        ...(workspaceId === null ? {} : { workspaceId }),
        ...(groupId === null ? {} : { groupId }),
        ...(workspaceMode === null ? {} : { workspaceMode }),
        ...(assetIds === undefined ? {} : { assetIds }),
        ...(assetSetIds === undefined ? {} : { assetSetIds }),
        ...(profileId ? { profileId } : {}),
        ...(first ? { firstPrompt: {
          ...first,
          ...(agentId === 'opencode' && model !== '' &&
            (manualInScope || (modelSelection.source === 'profile' && selectedProfile?.agentId === agentId && selectedProfile.model === model))
            ? { modelSelection: { agentId, model } } : {})
        } } : {})
      });
    },
    onSettled: () => {
      setBusy(null);
      setPhase('idle');
    },
    onSuccess: (session) => {
      if (onDerived) onDerived(session);
      else onDone();
      void queryClient.invalidateQueries({ queryKey: ['workspaces', projectId] });
      if (!onDerived) void queryClient.invalidateQueries({ queryKey: projectKeys.canvas(projectId) });
    }
  });
  const retryGroup = useMutation({
    mutationFn: (groupId: string) => api.retryWorkspaceGroup(groupId),
    onSuccess: async (next) => {
      setGroup(next);
      // 上一次失败的结论作废：这一组已经重新跑过了
      derive.reset();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace-group', next.id] }),
        queryClient.invalidateQueries({ queryKey: ['workspaces', projectId] })
      ]);
    }
  });

  const offeredKey = `${offered.defaultModel}\n${offered.models.join('\n')}`;
  useEffect(() => {
    // Implicit defaults retain the old fallback behavior. Explicit selections
    // are never rewritten by catalog refreshes in their original scope.
    if (profileId !== '') return;
    setModelSelection((current) => {
      if (current.source === 'manual' && current.machine === machine && current.agentId === agentId) return current;
      const previous = current.source === 'manual' ? '' : current.value;
      const value = offered.models.includes(previous) ? previous : offered.models.includes(offered.defaultModel) ? offered.defaultModel : '';
      if (current.source === 'implicit' && current.value === value && current.machine === machine && current.agentId === agentId) return current;
      return { value, source: 'implicit', machine, agentId };
    });
  }, [offeredKey, profileId, machine, agentId]);

  // 探测可能晚到；用户或预设一旦选过，就不再替换。已有自动选择在证据暂缺时也保持稳定。
  useEffect(() => {
    if (agentTouched || profileId !== '') return;
    const eligible = machine === null ? workers.list : workers.list.filter((worker) => worker.workerId === machine);
    if (agentId !== '') {
      if (eligible.some((worker) => verifiedAgent(worker, agentId, hubList))) return;
      // 列表或探测结果暂缺时不抖动；只有明确不可用时才尝试换到同一范围内的 agent。
      const definitelyUnavailable = eligible.length > 0 && eligible.every((worker) => {
        if (worker.state !== 'online') return true;
        if (worker.agentIds !== undefined && !worker.agentIds.includes(agentId)) return true;
        const readiness = worker.agentModels?.find((entry) => entry.agentId === agentId)?.readiness;
        return (readiness?.state === 'ready' && readiness.check?.ok === false) ||
          (readiness?.state === 'unavailable' && (readiness.reason !== '未配置模型' || hubModels.isSuccess));
      });
      if (!definitelyUnavailable) return;
    }
    const next = defaultAgent(canvas.agents, workers.list, machine, hubList);
    if (next !== null && next !== agentId) setAgentId(next);
  }, [agentId, agentTouched, canvas.agents, workers.list, machine, hubList, hubModels.isSuccess, profileId]);

  const switchAgent = () => {
    setAgentSectionOpen(true);
    setAgentFocusSignal((value) => value + 1);
  };

  const startBlocked = hint !== null || manualModelUnavailable || profileModelUnavailable || derive.isPending || groupFailed || worktreeOpen;
  const launchState: DraftLaunchState = {
    ready: !startBlocked,
    hint: derive.isPending ? null : hint ?? (manualModelUnavailable ? '所选模型在当前机器/运行时不可用，请重新选择模型' : profileModelUnavailable ? '预设的模型在当前机器上不可用，换一个模型或预设' : groupFailed ? '组合工作目录还没准备好' : worktreeOpen ? '先完成 worktree 设置' : null),
    pending: derive.isPending,
    busy: derive.isPending ? (busy !== null ? `${busy.title} · ${busy.scope}` : phase === 'starting' ? '启动中…' : '准备中…') : null,
    error: derive.error ? (derive.error as Error).message : null,
    place: `${machineLabel} · ${workspaceSummary}`,
    agent: `${agentLabel} · ${summaryModel}`
  };
  const launchKey = JSON.stringify(launchState);
  const onInlineState = inline?.onState;
  useEffect(() => { onInlineState?.(launchState); }, [launchKey, onInlineState]);
  if (inline) inline.handle.current = { start: (first) => { if (!startBlocked) derive.mutate(first); } };

  const panel = (
        /* 手机上抽屉顶端有个拖动条：留 4px，第一行不至于贴着它的边。 */
        <div className="flex flex-col pt-1 md:pt-0">
        {inline ? null : <p className="mb-3 text-head text-primary max-md:hidden">开始会话</p>}
        {/* 手机上先给一句「给哪条任务开」：机器、agent、模型在下面的选择区和底部复核行里，不在这里重复 */}
        {inline ? null : <section data-testid="derive-target" className="mb-3 max-md:order-2 md:hidden">
          <p className="text-meta text-tertiary">为这条任务开一条新会话</p>
          <p className="mt-0.5 line-clamp-2 text-body text-primary">{taskTitle}</p>
          <p className="mt-0.5 truncate text-meta text-tertiary">{canvas.project.name}</p>
        </section>}
        <div data-testid="derive-workspace-region" className="mb-3 min-w-0 rounded-control border border-hair bg-panel p-3 max-md:order-5 pointer-coarse:[&_button]:min-h-[44px] pointer-coarse:[&_summary]:min-h-[44px] pointer-coarse:[&_select]:min-h-[44px]">
          <h2 className="mb-2 text-sub font-semibold text-primary">工作位置</h2>
          {agentId === '' ? (
            availability.kind === 'all-offline' ? (
              <div data-testid="machine-availability" data-kind="all-offline" aria-live="polite" className="mb-3 border-l-2 border-rust pl-2 text-meta text-secondary">
                <p>现在没有在线的机器。打开一台已接入的机器，或接入一台新的，再回来开始。</p>
                  <button type="button" className="mt-1 min-h-[44px] rounded-sm border border-hair px-2 text-meta text-secondary hover:border-strong md:min-h-[28px]" onClick={() => void Promise.all([
                    queryClient.invalidateQueries({ queryKey: ['workers'] }),
                    queryClient.invalidateQueries({ queryKey: projectKeys.canvas(projectId) })
                  ])}>
                  重新检查
                </button>
              </div>
            ) : (
              <p data-testid="derive-agent-pending" className="mb-3 text-meta text-secondary" aria-live="polite">
                {workers.loading ? '正在读取机器状态…' : '还没有确认可用的 agent，可以手动选择或等待机器检测完成。'}
              </p>
            )
          ) : <fieldset disabled={derive.isPending || retryGroup.isPending} className="min-w-0 disabled:opacity-70"><WorkspaceChooser
            canvas={canvas}
            taskId={taskId}
            agentId={agentId}
            workers={workers.list}
            machine={machine}
            onMachine={(next) => {
              if (!derive.isPending && !retryGroup.isPending && next !== null && next !== machine) {
                setMachine(next);
                // 空临时目录还没绑定到任何机器，切换机器后仍可按同一选择创建。
                setChoice((current) => current?.type === 'new_empty' ? current : null);
                noDownloadChoice.current = null;
                setPreparedWorkspace(null);
                setGroup(null);
                retryGroup.reset();
              }
            }}
            choice={choice}
            onChoice={(next) => {
              if (derive.isPending || retryGroup.isPending) return;
              if (next?.type !== 'existing' || next.workspaceId !== preparedWorkspaceId) setPreparedWorkspace(null);
              // 上一次「重试准备」的错误只针对旧的选项
              if (next?.type !== 'new_group') retryGroup.reset();
              setChoice(next);
            }}
            hubProtocols={hubProtocols}
            groups
            explicitWorktree={worktreePlansAvailable}
            chatOnly
            downloadRepo={downloadRepo}
            preparedWorkspaceId={preparedWorkspaceId}
            onDownloadRepo={(next) => {
              setDownloadRepo(next);
              setPreparedWorkspace(null);
              // 已有目录和空目录不参与准备仓库；不把旧路径悄悄变成 clone 目标。
              if (next) {
                noDownloadChoice.current = choice?.type === 'existing' || choice?.type === 'new_empty' || (choice?.type === 'new_long_lived' && choice.mode === 'link') ? choice : null;
                setChoice(null);
              } else {
                setChoice(noDownloadChoice.current);
                noDownloadChoice.current = null;
              }
              setGroup(null);
              retryGroup.reset();
              derive.reset();
            }}
            onSwitchAgent={switchAgent}
          /></fieldset>}
          {machine !== null ? <>
            {choice?.type === 'existing_group' ? <p data-testid="worktree-selected-group" className="mb-2 rounded-sm border border-hair p-3 text-sub text-primary">已选择创建好的组合 Worktree · 可直接开始会话</p> : null}
            {!worktreeOpen ? worktreePlansAvailable ? <button type="button" data-testid="worktree-open" className="mb-3 min-h-[44px] w-full rounded-sm border border-hair px-3 text-left text-sub text-primary hover:border-strong" onClick={() => setWorktreeOpen(true)}>创建 Worktree <span className="text-tertiary">· 从项目仓库或已有目录</span></button> : null :
              <WorktreeCreation key={`${taskId}:${machine}`} canvas={canvas} taskId={taskId} workerId={machine} localWorkerId={workers.list.find((worker) => worker.origin === 'local')?.workerId} views={workspaceViews.data ?? []} initialWorkspaceId={choice?.type === 'existing' ? choice.workspaceId : initialWorkspace?.workerId === machine ? initialWorkspace.id : undefined} onClose={() => setWorktreeOpen(false)} onUse={(plan) => {
                setDownloadRepo(false); noDownloadChoice.current = null;
                setChoice(plan.groupId ? { type: 'existing_group', groupId: plan.groupId } : { type: 'existing', workspaceId: plan.workspaceId! });
                setPreparedWorkspace(plan.workspaceId ? { id: plan.workspaceId, machine } : null);
                setWorktreeOpen(false); derive.reset();
              }} />}
          </> : null}
        </div>
        <div className="mb-3 max-md:order-6">
          <div className="mb-1 flex items-center justify-between gap-2">
            <label className="block text-meta text-secondary" htmlFor="derive-profile">启动预设（可选）</label>
            <button type="button" className="min-h-[44px] text-meta text-link underline-offset-2 hover:underline md:pointer-fine:min-h-[30px]" onClick={() => setProfilesOpen(true)}>
              管理
            </button>
          </div>
          <select
            id="derive-profile"
            className={launchField}
            value={profileId}
            onChange={(event) => {
              const next = event.target.value;
              setProfileId(next);
              const profile = (profiles.data ?? []).find((candidate) => candidate.id === next);
              if (profile) {
                setAgentTouched(true);
                setAgentId(profile.agentId);
                setModelSelection({ value: profile.model, source: 'profile', machine, agentId: profile.agentId });
              }
            }}
          >
            <option value="">不用配置，手动选</option>
            {(profiles.data ?? []).map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name} · {profile.agentId}{profile.model ? ` · ${profile.model}` : ''}
              </option>
            ))}
          </select>
          {profiles.error ? <p className="mt-1 text-meta text-rust">{(profiles.error as Error).message}</p> : null}
          {selectedProfile !== null && profileAgent === null ? (
            <p className="mt-1 text-meta text-rust">这个配置的 agent「{selectedProfile.agentId}」当前没有运行时在线。</p>
          ) : null}
          {profileModelUnavailable ? (
            <p className="mt-1 text-meta text-rust">这个配置的模型「{selectedProfile.model}」在当前机器/运行时不可用。</p>
          ) : null}
          {unsupportedProfileOptions.length > 0 ? (
            <p className="mt-1 text-meta text-rust">
              这个配置带有当前 agent 不认识的选项：{unsupportedProfileOptions.join('、')}，派生后会被忽略。
            </p>
          ) : null}
        </div>
        <Collapsible.Root
          data-testid="derive-agent-section"
          className="group mb-3 min-w-0 rounded-control border border-hair bg-panel max-md:order-7"
          open={narrow ? agentSectionOpen : true}
          onOpenChange={setAgentSectionOpen}
        >
          <Collapsible.Trigger className="hidden min-h-[44px] w-full items-center justify-between gap-2 px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:flex">
            <span className="shrink-0 text-body text-primary">agent 与模型</span>
            <span className="flex min-w-0 items-center gap-1">
              <span className="truncate text-meta text-tertiary">
                {agentLabel} · {summaryModel}
              </span>
              <Icon name="chevron-down" size={14} className={`shrink-0 text-tertiary transition-transform ${agentSectionOpen ? 'rotate-180' : ''}`} />
            </span>
          </Collapsible.Trigger>
        <Collapsible.Panel>
        <h2 className="hidden px-3 pt-3 text-sub font-semibold text-primary md:block">运行配置</h2>
        <div className="grid grid-cols-1 gap-x-3 px-3 pb-3 pt-3 sm:grid-cols-2 max-md:pt-0">
        <div>
        <label className="mb-1 block text-meta text-secondary" htmlFor="derive-agent">agent</label>
        <select
          id="derive-agent"
          ref={agentPicker}
          className={`mb-3 ${launchField}`}
          value={agentId}
          onChange={(event) => {
            setAgentTouched(true);
            setProfileId('');
            const next = event.target.value;
            if (next !== agentId && modelSelection.source === 'profile') {
              setModelSelection({ value: '', source: 'implicit', machine, agentId: next });
            }
            setAgentId(next);
          }}
        >
          {agentId === '' ? <option value="">选择 agent…</option> : null}
          {canvas.agents.map((candidate) => {
            // 选了机器：那台上不能用的 agent 变灰并写明原因（没选机器时由下面的机器列表说明）
            const worker = machine === null ? undefined : workers.byId(machine);
            const why = worker ? harnessReason(worker, candidate.id) : null;
            const covered = why === '未配置模型' && canSelectMachine(worker, candidate.id, hubProtocols);
            const disabled = why !== null && !covered;
            const note = agentNote(why, covered);
            return (
              <option key={candidate.id} value={candidate.id} disabled={disabled}>
                {note ? `${candidate.label}（${note}）` : candidate.label}
              </option>
            );
          })}
        </select>
        </div>
        <div>
        <label className="mb-1 block text-meta text-secondary" htmlFor="derive-model">模型</label>
        {/* 和输入框、Bot 设置同一个选择器：按提供方分组、可搜索；不替人选，空着就写「选择模型…」 */}
        <ModelPicker
          id="derive-model"
          className={`mb-3 ${launchField}`}
          scope={agentId}
          favoriteAgentId={agent?.id}
          value={model}
          notifyReselect
          disabled={offered.models.length === 0}
          onChange={(value) => {
            setProfileId('');
            setModelSelection({ value, source: 'manual', machine, agentId });
          }}
          items={offered.models.map((candidate) => ({ value: candidate, label: candidate }))}
          {...(emptyModel === null ? {} : { placeholder: emptyModel })}
        />
        {manualModelUnavailable ? <p className="-mt-2 mb-3 text-meta text-rust">所选模型「{model}」在当前机器/运行时不可用，请重新选择模型或等待它恢复。</p> : null}
        </div>
        {/* 为什么某个 hub 提供商没出现在上面：把它被剔掉的原因直接写出来，不要让人去猜。 */}
        {hubHidden.length === 0 ? null : (
          <p className="mb-3 text-meta text-tertiary" data-testid="hub-models-hidden">
            {hubHidden.map((item) => `${item.name || item.slug}：${item.reason}`).join('；')}
          </p>
        )}
        </div>
        </Collapsible.Panel>
        </Collapsible.Root>
        {/* 资产：这一趟要带哪些技能 / 指令 / MCP（默认全选，取消即不带）。手机上换行不横向滚。 */}
        <details
          data-testid="derive-assets-section"
          className="group max-md:order-8 max-md:mb-3 max-md:rounded-md max-md:border max-md:border-hair"
          open={narrow ? assetsSectionOpen : true}
          onToggle={(event) => {
            if (narrow) setAssetsSectionOpen(event.currentTarget.open);
          }}
        >
          <summary className="hidden min-h-[44px] cursor-pointer list-none items-center justify-between gap-2 px-3 max-md:flex [&::-webkit-details-marker]:hidden">
            <span className="shrink-0 text-body text-primary">资产</span>
            <span className="flex min-w-0 items-center gap-1">
              <span className="truncate text-meta text-tertiary">
                {machine === null ? '选好机器后可以看会带哪些' : `这次带 ${includedAssetIds(assetEntries, selection).length} 项`}
              </span>
              <Icon name="chevron-down" size={14} className="shrink-0 text-tertiary transition-transform group-open:rotate-180" />
            </span>
          </summary>
        <div className="mb-3 max-md:mb-0 max-md:px-3 max-md:pb-3" data-testid="derive-assets">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-meta text-secondary">资产</span>
            {machine !== null && assetPlan.data !== undefined ? (
              <span className="text-meta text-tertiary" data-testid="derive-assets-count">
                这次会话带哪些 · {includedAssetIds(assetEntries, selection).length} 项
              </span>
            ) : null}
          </div>
          {sets.length === 0 ? null : (
            <div className="mb-2" data-testid="derive-asset-sets">
              <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
                <span className="text-meta text-secondary">组合</span>
                <span className="text-meta text-tertiary">
                  {chosenSets.length ? `${chosenSets.length} 组 · 按序号叠加` : '这次不带组合'}
                </span>
              </div>
              <ul className="flex flex-wrap gap-1.5">
                {[...chosenSets.map((set, index) => ({ set, order: index + 1 })), ...spareSets.map((set) => ({ set, order: 0 }))].map(
                  ({ set, order }) => {
                    const on = order > 0;
                    return (
                      <li key={set.id} className="max-w-full">
                        <label
                          data-testid="derive-asset-set"
                          data-set-id={set.id}
                          className={`flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-meta ${
                            on ? 'border-fg/40 bg-selected text-primary' : 'border-hair text-tertiary'
                          }`}
                        >
                          <input
                            type="checkbox"
                            data-testid="derive-asset-set-toggle"
                            className="h-3.5 w-3.5 shrink-0 accent-[var(--color-fg)]"
                            checked={on}
                            onChange={(event) => setAssetSetChoice(toggleSetChoice(chosen, set.id, event.target.checked))}
                          />
                          {on ? (
                            <span aria-hidden className="shrink-0 font-mono text-meta text-secondary">
                              {order}
                            </span>
                          ) : null}
                          <span className="min-w-0 break-words">
                            {set.name} · {itemCountText(set.items.length)}
                          </span>
                        </label>
                      </li>
                    );
                  }
                )}
              </ul>
              {chosen.touched ? (
                <p className="mt-1 text-meta text-tertiary" data-testid="derive-asset-sets-note">
                  已改动：{chosen.ids.length ? `这次带 ${chosen.ids.length} 组` : '这次不带组合'}，下面的资产列表仍按项目默认组合显示。
                </p>
              ) : null}
            </div>
          )}
          {machine === null ? (
            <p className="text-meta text-tertiary" data-testid="derive-assets-empty">
              选好机器后可以看会带哪些资产
            </p>
          ) : assetPlan.isLoading ? (
            <p className="text-meta text-tertiary">正在读取这台机器的资产…</p>
          ) : assetPlan.error ? (
            <p className="text-meta text-rust">{(assetPlan.error as Error).message}</p>
          ) : assetEntries.length === 0 ? (
            <p className="text-meta text-tertiary" data-testid="derive-assets-empty">
              这台机器还没有资产
            </p>
          ) : (
            <ul className="flex flex-col">
              {assetEntries.map((entry) => (
                <li key={entry.assetId}>
                  <label
                    data-testid="derive-asset"
                    data-asset-id={entry.assetId}
                    data-problem={entry.problem ? 'true' : undefined}
                    className="flex cursor-pointer items-start gap-2 py-1"
                  >
                    <input
                      type="checkbox"
                      data-testid="derive-asset-toggle"
                      className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-fg)]"
                      checked={isIncluded(selection, entry.assetId)}
                      onChange={(event) => setAssetSelection(toggleAsset(selection, entry.assetId, event.target.checked))}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block break-words text-meta text-primary">{entry.name}</span>
                      <span className="block break-words text-meta text-tertiary">{assetNote(entry)}</span>
                      {entry.problem ? (
                        <span data-testid="derive-asset-problem" className="block break-words text-meta text-rust">
                          {entry.problem}
                        </span>
                      ) : null}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
        </details>
        {derive.error ? (
          <div className="mb-2 max-md:order-4" data-testid="derive-error">
            <p className="text-meta text-rust">{(derive.error as Error).message}</p>
            {cloneErrorHint((derive.error as Error).message) !== null ? (
              <p className="mt-1 text-meta text-tertiary" data-testid="derive-error-hint">
                {cloneErrorHint((derive.error as Error).message)}
              </p>
            ) : null}
          </div>
        ) : null}
        {group !== null && choice?.type === 'new_group' && group.state !== 'ready' ? (
          <div className="mb-2 max-md:order-9 border-l border-rust pl-2" data-testid="derive-group">
            <p className="text-meta text-rust">{groupStateNote(group) ?? '组合工作目录还没准备好'}</p>
            {group.members.length > 0 ? (
              <ul className="mt-1 space-y-0.5 text-meta text-tertiary">
                {group.members.map((member) => (
                  <li key={member.workspaceId}>
                    <span className="font-mono text-secondary">{member.name}</span> · {memberStateLabel(member)}
                    {member.error ? `：${member.error}` : ''}
                  </li>
                ))}
              </ul>
            ) : null}
            {group.state === 'failed' ? (
              <button
                type="button"
                className="mt-1 min-h-[32px] rounded-sm border border-hair px-2 text-meta text-secondary hover:border-strong hover:text-primary disabled:opacity-40"
                data-testid="derive-group-retry"
                disabled={retryGroup.isPending}
                onClick={() => retryGroup.mutate(group.id)}
              >
                {retryGroup.isPending ? '正在重试…' : '重试准备'}
              </button>
            ) : null}
            {retryGroup.error ? <p className="mt-1 text-meta text-rust">{(retryGroup.error as Error).message}</p> : null}
          </div>
        ) : null}
        {profilesOpen ? <AgentProfilesDialog agents={canvas.agents} onClose={() => setProfilesOpen(false)} /> : null}
        </div>
  );
  if (inline) {
    return (
      <section data-testid="draft-launch-options" aria-label="新会话选项" hidden={!inline.open} className="min-h-0 overflow-y-auto">
        {panel}
      </section>
    );
  }
  return (
    <DialogShell
      title="开始会话"
      onClose={onDone}
      footer={
        <div className="flex flex-col gap-1.5">
          {/* 一行说清一件事：正在等什么 → 还缺什么 → 这次会开在哪。
              进度行按点击那一刻的选项写，不跟着下拉框改口；没用 hover 也能看懂。 */}
          {derive.isPending && busy !== null ? (
            <p data-testid="derive-busy" aria-live="polite" className="text-meta text-secondary">
              {busy.title}
              <span className="text-tertiary"> · {busy.scope}</span>
            </p>
          ) : hint !== null || profileModelUnavailable ? (
            <p data-testid="derive-start-hint" className="text-meta text-secondary">
              {hint ?? '预设的模型在当前机器上不可用，换一个模型或预设'}
            </p>
          ) : (
            <div data-testid="derive-review" className="flex flex-col gap-0.5">
              <p className="truncate text-meta text-secondary" title={`${machineLabel} · ${workspaceSummary}`}>
                {machineLabel} · {workspaceSummary}
              </p>
              <p className="truncate text-meta text-tertiary" title={`${agentLabel} · ${summaryModel}`}>
                {agentLabel} · {summaryModel}
              </p>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <LaunchButton onClick={onDone}>
              取消
            </LaunchButton>
            <LaunchButton primary disabled={hint !== null || manualModelUnavailable || profileModelUnavailable || derive.isPending || groupFailed || worktreeOpen} onClick={() => derive.mutate()}>
              {derive.isPending ? (phase === 'starting' ? '启动中…' : '准备中…') : derive.error ? '重试' : '开始'}
            </LaunchButton>
          </div>
        </div>
      }
    >
      {panel}
    </DialogShell>
  );
}
