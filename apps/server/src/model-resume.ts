import { admitBranchSession, admitPlannedPlacement, asAgentId, asSessionId, authorizeSession, authorizeWorker, conflict, err, groupSessionRoot, handoffFirstEnded, handoffRecord, invalid, locationOf, notFound, ok, optionValues, parseHubModel, projectOfSessionOrigin, sameModelScope, setupNotReady, startCommand, turnInProgress, unavailable, withActiveTask, type Deps, type DomainError, type Result, type Session, type Subject } from '@agent-hub/domain';
import type { createSqliteModelResumes, ModelResumeClaim } from '@agent-hub/storage-sqlite';
import type { ProviderWiringApi } from './providers.ts';
import type { ModelSwitchRequest, ModelSwitchReply, ModelSwitchStatus, ModelSwitchUnavailableReason } from '@agent-hub/contract';

type Store = ReturnType<typeof createSqliteModelResumes>;
type UnavailableReason = ModelSwitchUnavailableReason;
type State = ModelSwitchReply;
type Ineligible = { state: 'unavailable'; reason: UnavailableReason };
type CheckedLocation = { state: 'eligible'; workerId: string; ref: string; connectionId: string; root: string };
type OriginalObservation = { state: 'matched'; generation: string; connectionId: string }
  | { state: 'absent'; connectionId: string } | Ineligible;
export interface QueuedModelHead {
  readonly sessionId: Session['id']; readonly headId: string; readonly actorId: string; readonly loginId: string;
  readonly selection: { readonly agentId: string; readonly model: string };
}
export interface ResumeMetadata {
  readonly attemptId: string;
  readonly connectionId: string;
  readonly isCurrent: () => boolean;
  readonly ready?: { readonly agentSessionRef?: string; readonly modelResume?: string; readonly modelCurrent?: string | null; readonly options?: unknown };
}
const validModel = (model: unknown): model is string =>
  typeof model === 'string' && !!model.trim() && Buffer.byteLength(model) <= 2048 && !/[\u0000-\u001f\u007f-\u009f]/.test(model);

function readyModel(ready: NonNullable<ResumeMetadata['ready']>): string | null {
  const modelOptions = Array.isArray(ready.options) ? ready.options.filter((option): option is { id: string; category?: unknown; kind?: unknown; current?: unknown } =>
    typeof option === 'object' && option !== null && (option as { id?: unknown }).id === 'model') : [];
  const option = modelOptions[0];
  const snapshot = modelOptions.length === 1 && option?.category === 'model' && option.kind === 'select' && validModel(option.current) ? option.current : null;
  // Undefined is the old Worker shape. A negative attestation from an upgraded
  // Worker must not be rescued by a catalog or a synthesized option snapshot.
  if (ready.modelCurrent === undefined) return snapshot;
  return validModel(ready.modelCurrent) && (!modelOptions.length || snapshot === ready.modelCurrent) ? ready.modelCurrent : null;
}

export function createModelResume(deps: Deps, store: Store, providers: ProviderWiringApi, startupBusy: (sessionId: string) => boolean = () => false, sendHot?: (command: { kind: 'set_option'; sessionId: Session['id']; optionId: string; value: string; requestId: string }) => Promise<Result<void, DomainError>>, refreshHotActor?: (actor: Subject | null, session: Session) => Promise<Subject | null>, queuedActor?: (head: QueuedModelHead) => Promise<Subject | null>, wake?: (sessionId: string) => void) {
  const active = new Map<string, { input: ModelResumeClaim; head?: QueuedModelHead; timer: ReturnType<typeof setTimeout> }>();
  const proven = new Map<string, { workerId: string; ref: string; model: string; attemptId: string; connectionId: string; isCurrent: () => boolean; modern?: boolean }>();
  const hot = new Map<string, { requestId: string; target: string; proof: NonNullable<ReturnType<typeof proven.get>> }>();
  const relayHot = new Map<string, { input: ModelResumeClaim; token: string | null; proof: NonNullable<ReturnType<typeof proven.get>>; actor: Subject; head?: QueuedModelHead; timer: ReturnType<typeof setTimeout>; finish: (state: State) => void }>();
  const queued = new Map<string, { head: QueuedModelHead; generation: string }>();
  const invalidated = new Map<string, string>();
  const connection = (worker: string, requireReverify = false) => deps.gateway.sessionModelResumeConnection?.(worker, requireReverify) ?? null;
  const sameClaim = (a: ModelResumeClaim | undefined, b: ModelResumeClaim) => !!a && a.sessionId === b.sessionId && a.attemptId === b.attemptId && a.workerId === b.workerId && a.connectionId === b.connectionId && a.ref === b.ref && a.originalModel === b.originalModel && a.target === b.target;
  const liveAction = (input: ModelResumeClaim): 'hot' | 'restart' | null => {
    if (connection(input.workerId) !== input.connectionId) return null;
    if (sameClaim(relayHot.get(input.sessionId)?.input, input)) return 'hot';
    if (sameClaim(active.get(input.sessionId)?.input, input)) return 'restart';
    return null;
  };
  // Once the durable row belongs to another attempt, old timers/receipts may
  // release only their own waiter; they must not revoke the successor's grant.
  const identityValid = (id: string, proof: NonNullable<ReturnType<typeof proven.get>>) => {
    try {
      const readiness = deps.gateway.sessionStartReadiness?.(asSessionId(id), proof.workerId);
      return proof.isCurrent() && connection(proof.workerId) === proof.connectionId
        && readiness?.state === 'ready' && readiness.startAttemptId === proof.attemptId;
    } catch { return false; }
  };
  const proofValid = (id: string, workerId: string, ref: string, model: string) => {
    const proof = proven.get(id);
    return !!proof && proof.workerId === workerId && proof.ref === ref && proof.model === model && identityValid(id, proof);
  };
  const markUnknown = (input: ModelResumeClaim) => {
    if (!sameClaim(store.byId(input.sessionId) ?? undefined, input)) return;
    const entry = active.get(input.sessionId);
    if (sameClaim(entry?.input, input) && entry) { clearTimeout(entry.timer); active.delete(input.sessionId); }
    store.unknown(input);
    wake?.(input.sessionId);
  };
  const discardRelayHot = (entry: NonNullable<ReturnType<typeof relayHot.get>>) => {
    if (relayHot.get(entry.input.sessionId) !== entry) return;
    clearTimeout(entry.timer); relayHot.delete(entry.input.sessionId);
    entry.finish({ state: 'unknown', target: entry.input.target, mode: 'hot', restoreAllowed: true });
  };
  const validRef = (ref: string | null): ref is string => !!ref && !!ref.trim() && ref.trim().toLowerCase() !== 'pending' && Buffer.byteLength(ref) <= 512 && !/[\u0000-\u001f\u007f-\u009f]/.test(ref);
  async function authorized(actor: Subject | null, id: string) {
    const session = await deps.sessions.byId(asSessionId(id));
    if (!session) return err(notFound('会话不存在'));
    const project = await projectOfSessionOrigin(deps, session);
    const permission = await authorizeSession(deps.access, actor, project, session, 'session.prompt');
    if (!permission.ok) return permission;
    const worker = await authorizeWorker(deps.access, actor, session.workerId);
    if (!worker.ok) return worker;
    return ok({ session, project });
  }
  async function ready(id: string, requireProof = true): Promise<boolean> {
    const session = await deps.sessions.byId(asSessionId(id));
    if (!session || session.agentId !== 'opencode' || !session.workerId || !validRef(session.agentSessionRef) || !session.model || !session.workspaceId || !connection(session.workerId)) return false;
    if (requireProof && !proofValid(id, session.workerId, session.agentSessionRef, session.model)) return false;
    const workspace = await deps.workspaces.byId(session.workspaceId);
    const project = await projectOfSessionOrigin(deps, session);
    if (!workspace || workspace.state === 'removed' || !project || !workspace.path || (workspace.workerId !== null && workspace.workerId !== session.workerId) || setupNotReady(workspace, project.worktree?.setup?.waitForSetup ?? true)) return false;
    if (session.groupId) {
      const group = await deps.workspaceGroups.byId(session.groupId);
      if (!group || group.primaryWorkspaceId !== session.workspaceId || group.workerId !== session.workerId || !group.root) return false;
    }
    return true;
  }
  const savedModelMatches = (session: Session) => {
    const options = session.optionSpec.filter((option) => option.id === 'model');
    return validModel(session.model) && options.length === 1 && options[0]!.kind === 'select' && options[0]!.current === session.model;
  };
  const sameHead = (a: QueuedModelHead, b: QueuedModelHead) => a.sessionId === b.sessionId && a.headId === b.headId && a.actorId === b.actorId && a.loginId === b.loginId && a.selection.agentId === b.selection.agentId && a.selection.model === b.selection.model;
  async function validQueuedHead(head: QueuedModelHead, sending = false): Promise<Subject | null> {
    if (!deps.deliveries || !queuedActor || !validModel(head.selection.model)) return null;
    const first = (await deps.deliveries.pendingFor(head.sessionId))[0];
    if (!first || first.id !== head.headId || (sending ? first.state !== 'sending' && first.state !== 'queued' && first.state !== 'undelivered' : first.state !== 'queued' && first.state !== 'undelivered')) return null;
    const payload = first.payload as { modelSelection?: { agentId?: unknown; model?: unknown }; modelActorId?: unknown; modelLoginId?: unknown };
    if (payload.modelActorId !== head.actorId || payload.modelLoginId !== head.loginId || payload.modelSelection?.agentId !== head.selection.agentId || payload.modelSelection?.model !== head.selection.model) return null;
    const actor = await queuedActor(head);
    if (!actor || !(await authorized(actor, head.sessionId)).ok) return null;
    const session = await deps.sessions.byId(head.sessionId);
    if (deps.turnModels?.admit && (!session || !await deps.turnModels.admit(session))) return null;
    return actor;
  }
  const denied = (reason: UnavailableReason): Ineligible => ({ state: 'unavailable', reason });
  const hasPendingWork = async (id: Session['id'], head?: QueuedModelHead) => !deps.deliveries
    || (head ? (await deps.deliveries.pendingFor(id))[0]?.id !== head.headId : (await deps.deliveries.pendingFor(id)).length !== 0)
    || await turnInProgress({ ...deps, deliveries: deps.deliveries }, id);
  const stillOriginal = (a: Session, b: Session | undefined | null) => !!b && a.agentId === b.agentId && a.workerId === b.workerId
    && a.agentSessionRef === b.agentSessionRef && a.model === b.model && a.workspaceId === b.workspaceId && a.groupId === b.groupId && a.taskId === b.taskId;
  async function hotActor(actor: Subject | null, session: Session): Promise<Subject | null> {
    try { return await refreshHotActor?.(actor, session) ?? null; } catch { return null; }
  }
  async function actorCanUse(actor: Subject, model: string, teamId: string | null): Promise<boolean> {
    try { return (await providers.modelSwitchable(actor, model, teamId)).ok; } catch { return false; }
  }

  async function untrackedLocation(session: Session): Promise<CheckedLocation | Ineligible> {
    const { id, workerId, agentSessionRef: ref } = session;
    if (session.agentId !== 'opencode' || !workerId) return denied('original_session_unverified');
    const readiness = deps.gateway.sessionStartReadiness?.(id, workerId)?.state;
    if (readiness === 'offline') return denied('worker_offline');
    if (readiness === 'starting' || startupBusy(id)) return denied('runtime_starting');
    if (readiness === 'upgrade_required' || (readiness === 'ready' && !connection(workerId))) return denied('worker_upgrade_required');
    if (!validRef(ref)) return denied('original_session_unverified');
    if (!validModel(session.model)) return denied('original_model_missing');
    if (readiness !== 'untracked') return denied('runtime_unverified');
    const connectionId = deps.gateway.sessionModelResumeInspectionConnection?.(workerId);
    if (!connectionId || !deps.gateway.prepareModelResume || !deps.gateway.inspectModelResume) return denied('worker_upgrade_required');
    if (!await ready(id, false)) return denied('workspace_unverified');
    const project = await projectOfSessionOrigin(deps, session);
    if (!project || !(await admitPlannedPlacement(deps, session, { verify: false })).ok) return denied('workspace_unverified');
    const where = await locationOf(deps, project, session);
    const workspace = await deps.workspaces.byId(session.workspaceId!);
    const group = session.groupId ? await deps.workspaceGroups.byId(session.groupId) : null;
    const root = session.groupId ? (group ? groupSessionRoot(group) : '') : workspace?.path;
    if (!root || where.root !== root || (where.workerId !== null && where.workerId !== workerId)) return denied('workspace_unverified');
    return { state: 'eligible', workerId, ref, connectionId, root };
  }

  // Observation does not adopt a process, hold a reservation, or write storage.
  // At actual consent we inspect again, then reserve and cut over exactly what
  // was observed; a previously returned GET response never authorizes a write.
  async function inspectOriginal(session: Session, head?: QueuedModelHead): Promise<OriginalObservation> {
    const place = await untrackedLocation(session);
    if (place.state !== 'eligible') return place;
    if (await hasPendingWork(session.id, head)) return denied('runtime_busy');
    try {
      const observation = await deps.gateway.inspectModelResume?.({
        sessionId: session.id, workerId: place.workerId, connectionId: place.connectionId, workspaceRoot: place.root,
        agentSessionRef: place.ref, model: session.model
      });
      if (!observation?.ok) return denied('runtime_unverified');
      const fresh = await deps.sessions.byId(session.id);
      if (!fresh || !stillOriginal(session, fresh) || store.byId(session.id)
        || startupBusy(session.id) || deps.gateway.sessionModelResumeInspectionConnection?.(place.workerId) !== place.connectionId
        || deps.gateway.sessionStartReadiness?.(session.id, place.workerId)?.state !== 'untracked') return denied('runtime_unverified');
      const result = observation.value;
      if (result.state === 'matched') return { ...result, connectionId: place.connectionId };
      if (result.state === 'absent') {
        if (!savedModelMatches(fresh)) {
          const saved = fresh.optionSpec.filter((option) => option.id === 'model');
          return denied(saved.length === 1 && saved[0]?.kind === 'select' && typeof saved[0].current === 'string' && !!saved[0].current
            ? 'original_model_mismatch' : 'original_model_missing');
        }
        return { state: 'absent', connectionId: place.connectionId };
      }
      return denied(result.state === 'busy' ? 'runtime_busy' : result.state === 'mismatch' ? 'original_model_mismatch' : 'runtime_unverified');
    } catch { return denied('runtime_unverified'); }
  }

  async function state(id: string): Promise<ModelSwitchStatus> {
    const record = store.byId(id);
    if (record) {
      const action = record.state === 'claimed' ? liveAction(record) : null;
      const value = action === 'hot' ? 'switching' : action === 'restart' ? 'restarting' : 'unknown';
      const head = action === 'hot' ? relayHot.get(id)?.head : action === 'restart' ? active.get(id)?.head : undefined;
      const deliveryOwned = head && await validQueuedHead(head) && sameClaim(store.byId(id) ?? undefined, record) && liveAction(record) === action;
      return { state: value, target: record.target, ...(deliveryOwned ? { deliveryOwned: true as const } : {}), ...(record.attemptId.startsWith('hot-') ? { mode: 'hot' as const, ...(value === 'unknown' ? { restoreAllowed: true } : {}) } : {}) };
    }
    const session = await deps.sessions.byId(asSessionId(id));
    const original = await ready(id) ? { state: 'available' } as const
      : session ? await inspectOriginal(session) : denied('original_session_unverified');
    const latest = store.byId(id);
    if (latest) return state(id);
    if (original.state === 'matched') return { state: 'available' };
    if (original.state === 'absent') return { state: 'verification_required' };
    return original;
  }
  return {
    allowIngress(id: Session['id']): boolean {
      const claim = store.byId(id);
      return !!claim && (sameClaim(relayHot.get(id)?.input, claim) && !!relayHot.get(id)?.head || sameClaim(active.get(id)?.input, claim) && !!active.get(id)?.head);
    },
    async holdsTurn(id: Session['id']): Promise<boolean> {
      const owner = queued.get(id);
      if (!owner) return false;
      if ((await deps.deliveries?.pendingFor(id))?.[0]?.id === owner.head.headId) return true;
      if (queued.get(id) === owner) queued.delete(id);
      return false;
    },
    finishTurn(head: QueuedModelHead, generation: string): void {
      const owner = queued.get(head.sessionId);
      if (owner && owner.generation === generation && sameHead(owner.head, head)) queued.delete(head.sessionId);
    },
    async prepare(head: QueuedModelHead): Promise<{ status: 'ready'; generation: string; agentSessionRef: string } | { status: 'waiting' } | { status: 'host' } | { status: 'blocked'; reason: string }> {
      const actor = await validQueuedHead(head);
      if (!actor) return { status: 'blocked', reason: '提交者授权或队首已改变' };
      const allowed = await authorized(actor, head.sessionId);
      if (!allowed.ok) return { status: 'blocked', reason: allowed.error.message };
      const { session, project } = allowed.value;
      if (session.agentId !== head.selection.agentId || session.agentId !== 'opencode') return { status: 'blocked', reason: '当前运行时不支持安全逐条模型切换，请手动切换或创建会话' };
      if (parseHubModel(head.selection.model) && !await actorCanUse(actor, head.selection.model, project?.teamId ?? null)) return { status: 'blocked', reason: '目标模型授权不可用' };
      const existing = queued.get(head.sessionId);
      if (existing && !sameHead(existing.head, head)) queued.delete(head.sessionId);
      const record = store.byId(head.sessionId);
      if (record) {
        const owner = relayHot.get(head.sessionId)?.head ?? active.get(head.sessionId)?.head;
        return owner && sameHead(owner, head) && liveAction(record) ? { status: 'waiting' } : { status: 'blocked', reason: '模型切换状态未确认，请先恢复原模型' };
      }
      const readiness = session.workerId ? deps.gateway.sessionStartReadiness?.(session.id, session.workerId) : undefined;
      if (!session.agentSessionRef && !deps.hosting.has(session.id)) return { status: 'host' };
      if (readiness?.state === 'starting' || readiness?.state === 'offline' || startupBusy(session.id)) return { status: 'waiting' };
      if (session.model === head.selection.model && session.workerId && validRef(session.agentSessionRef) && await ready(session.id) && readiness?.state === 'ready' && deps.gateway.supportsTurnModel?.(session.id, session.workerId, readiness.startAttemptId)) {
        queued.set(session.id, { head, generation: readiness.startAttemptId });
        return { status: 'ready', generation: readiness.startAttemptId, agentSessionRef: session.agentSessionRef };
      }
      if (!session.workerId || !validRef(session.agentSessionRef)) return { status: 'blocked', reason: '无法确认原运行时，请先恢复会话' };
      if (readiness?.state === 'ready' && !deps.gateway.supportsTurnModel?.(session.id, session.workerId, readiness.startAttemptId)) return { status: 'blocked', reason: 'Worker 不支持安全逐条模型派发，请升级 Worker' };
      if (readiness?.state === 'ready') {
        const started = await this.beginLocked(actor, session.id, { mode: 'hot', model: head.selection.model, expectedModel: session.model }, head);
        return started.ok && started.value.state === 'switching' ? { status: 'waiting' } : { status: 'blocked', reason: started.ok ? '模型切换未确认，请恢复原模型' : started.error.message };
      }
      if (readiness?.state === 'untracked') {
        const started = await this.beginLocked(actor, session.id, head.selection.model === session.model ? { verify: true, expectedModel: session.model } : { model: head.selection.model, expectedModel: session.model }, head);
        return started.ok && started.value.state === 'restarting' ? { status: 'waiting' } : { status: 'blocked', reason: started.ok ? '模型恢复未确认' : started.error.message };
      }
      return { status: 'blocked', reason: '原运行时不可验证，请恢复会话或升级 Worker' };
    },
    async verify(head: QueuedModelHead, generation: string): Promise<boolean> {
      const owner = queued.get(head.sessionId);
      if (!owner || owner.generation !== generation || !sameHead(owner.head, head) || store.byId(head.sessionId)) return false;
      const actor = await validQueuedHead(head, true);
      if (!actor) return false;
      const allowed = await authorized(actor, head.sessionId);
      if (!allowed.ok) return false;
      const { session, project } = allowed.value;
      if (session.agentId !== head.selection.agentId || session.model !== head.selection.model || !session.workerId || !validRef(session.agentSessionRef) || !await ready(session.id) || (parseHubModel(session.model) && !await actorCanUse(actor, session.model, project?.teamId ?? null))) return false;
      const readiness = deps.gateway.sessionStartReadiness?.(session.id, session.workerId);
      return readiness?.state === 'ready' && readiness.startAttemptId === generation && !!deps.gateway.supportsTurnModel?.(session.id, session.workerId, generation);
    },
    async get(actor: Subject | null, id: string): Promise<Result<ModelSwitchStatus, DomainError>> {
      const allowed = await authorized(actor, id);
      if (!allowed.ok) return allowed;
      const result = await state(id);
      const session = allowed.value.session;
      if ('mode' in result && result.mode === 'hot' && result.target) {
        const principal = await hotActor(actor, session);
        const fresh = principal && await authorized(principal, id);
        if (!principal || !fresh || !fresh.ok || !stillOriginal(session, fresh.value.session) || !await actorCanUse(principal, result.target, fresh.value.project?.teamId ?? null)) {
          const { target: _target, ...redacted } = result;
          return ok(redacted);
        }
      }
      if (result.state === 'available' && session.workerId && sendHot && proven.get(id)?.modern && deps.gateway.supportsOpenCodeRelayCatalog?.(session.workerId) && await ready(id) && !await hasPendingWork(session.id)) {
        const principal = await hotActor(actor, session);
        if (!principal) return ok(result);
        const fresh = await authorized(principal, id);
        if (!fresh.ok || !stillOriginal(session, fresh.value.session)) return ok(result);
        const models: string[] = await providers.hotRelayModels(id, session.workerId, session.model).catch((): string[] => []);
        const checks = new Map<string, boolean>();
        const allowedModels: string[] = [];
        for (const model of models) {
          const parsed = parseHubModel(model);
          if (!parsed) continue;
          let permitted = checks.get(parsed.slug);
          if (permitted === undefined) { permitted = await actorCanUse(principal, model, fresh.value.project?.teamId ?? null); checks.set(parsed.slug, permitted); }
          if (permitted) allowedModels.push(model);
        }
        const latest = await deps.sessions.byId(session.id);
        if (allowedModels.length && latest && stillOriginal(session, latest) && !store.byId(id) && await ready(id) && !await hasPendingWork(session.id) && await hotActor(actor, latest)) return ok({ ...result, hotModels: allowedModels, hotSource: session.model });
      }
      return ok(result);
    },
    async start(actor: Subject | null, id: string, request: ModelSwitchRequest): Promise<Result<State, DomainError>> {
      const before = await authorized(actor, id);
      if (!before.ok) return before;
      let hotResult: Promise<State> | undefined;
      const result = await withActiveTask(deps, before.value.session.taskId, () => deps.queue.run(asSessionId(id), () => this.beginLocked(actor, id, request, undefined, (promise) => { hotResult = promise; })));
      return result.ok && hotResult ? ok(await hotResult) : result;
    },
    // Caller owns the session queue. Never wait here for a Worker receipt.
    async beginLocked(actor: Subject | null, id: string, request: ModelSwitchRequest, head?: QueuedModelHead, onHot?: (promise: Promise<State>) => void): Promise<Result<State, DomainError>> {
        const checked = await authorized(actor, id);
        if (!checked.ok) return checked;
        const { session, project } = checked.value;
        if (startupBusy(id)) return err(conflict('会话启动准备尚未完成'));
        if ('mode' in request && request.mode === 'hot') {
          const sameSource = !!head && sameModelScope(session.model, request.model);
          const relayRequired = !sameSource || !!parseHubModel(session.model) || !!parseHubModel(request.model);
          if (!request.expectedModel || request.expectedModel !== session.model || !validModel(request.model) || request.model === session.model) return err(conflict('原模型或目标模型无效'));
          if (!sendHot || !session.workerId || !validRef(session.agentSessionRef) || !project || !proven.get(id)?.modern || (relayRequired && !deps.gateway.supportsOpenCodeRelayCatalog?.(session.workerId)) || store.byId(id) || !await ready(id) || await hasPendingWork(session.id, head)) return err(unavailable('当前会话不支持安全热切换；请先撤销排队消息，再显式确认手动切换或创建新会话'));
          const branch = await admitBranchSession(deps, id); if (!branch.ok) return branch;
          const handoff = await handoffRecord(deps, id); if (!handoff.ok) return handoff;
          if (handoff.value && !(await handoffFirstEnded(deps, handoff.value))) return err(conflict('交接首轮尚未完成'));
          const principal = head ? await validQueuedHead(head) : await hotActor(actor, session);
          if (!principal || (parseHubModel(session.model) && !await actorCanUse(principal, session.model, project.teamId ?? null)) || (parseHubModel(request.model) && !await actorCanUse(principal, request.model, project.teamId ?? null))) return err(unavailable('原模型或目标模型授权不可用于安全热切换'));
          const candidates: string[] = !relayRequired ? session.optionSpec.filter((o) => o.id === 'model' && o.kind === 'select').flatMap((o) => optionValues(o).filter((c) => c.metadata?.selectable !== false).map((c) => c.value)) : await providers.hotRelayModels(id, session.workerId, session.model).catch((): string[] => []);
          if (!candidates.includes(request.model)) return err(unavailable('目标模型不可用于安全热切换；请先撤销排队消息，再显式确认手动切换或创建新会话'));
          const proof = proven.get(id)!;
          const freshAllowed = await authorized(actor, id);
          if (!freshAllowed.ok) return freshAllowed;
          const freshPrincipal = head ? await validQueuedHead(head) : await hotActor(actor, session);
          if (!freshPrincipal || (parseHubModel(session.model) && !await actorCanUse(freshPrincipal, session.model, freshAllowed.value.project?.teamId ?? null)) || (parseHubModel(request.model) && !await actorCanUse(freshPrincipal, request.model, freshAllowed.value.project?.teamId ?? null)) || !proof || !identityValid(id, proof) || !stillOriginal(session, freshAllowed.value.session) || await hasPendingWork(session.id, head) || store.byId(id)) return err(conflict('会话状态已改变'));
          const input: ModelResumeClaim = { sessionId: id, workerId: session.workerId, ref: session.agentSessionRef, originalModel: session.model, target: request.model, attemptId: `hot-${crypto.randomUUID()}`, connectionId: proof.connectionId };
          if (!store.claim(input)) return err(conflict('模型切换状态已改变'));
          let token: string | null = null;
          if (relayRequired) try { token = await providers.prepareHotRelay(id, session.workerId, session.model, request.model); } catch { /* fail closed */ }
          if (relayRequired && !token) { providers.revoke(id); store.unknown(input); this.invalidate(id); return ok({ state: 'unknown', target: input.target, mode: 'hot', restoreAllowed: true } as State); }
          const current = await deps.sessions.byId(session.id);
          const finalAllowed = await authorized(actor, id);
          const finalPrincipal = head ? await validQueuedHead(head) : await hotActor(actor, session);
          if (!finalAllowed.ok || !finalPrincipal || (parseHubModel(session.model) && !await actorCanUse(finalPrincipal, session.model, finalAllowed.ok ? finalAllowed.value.project?.teamId ?? null : null)) || (parseHubModel(request.model) && !await actorCanUse(finalPrincipal, request.model, finalAllowed.ok ? finalAllowed.value.project?.teamId ?? null : null)) || !stillOriginal(session, finalAllowed.value.session) || !stillOriginal(session, current) || store.byId(id)?.attemptId !== input.attemptId || startupBusy(id) || !await ready(id) || await hasPendingWork(session.id, head) || proven.get(id) !== proof || !identityValid(id, proof)) {
            try { if (token && !providers.abortHotRelay(id, session.workerId, token)) providers.revoke(id); } catch { providers.revoke(id); }
            store.unknown(input); this.invalidate(id); return ok({ state: 'unknown', target: input.target, mode: 'hot', restoreAllowed: true } as State);
          }
          let finish!: (state: State) => void;
          const hotResult = new Promise<State>((resolve) => { finish = resolve; });
          onHot?.(hotResult);
          const timer = setTimeout(() => { void deps.queue.run(session.id, async () => this.failRelayHot(id, input.attemptId)); }, 30_000); timer.unref();
          relayHot.set(id, { input, token, proof, actor: freshPrincipal, head, timer, finish });
          proven.delete(id);
          try {
            const sent = await sendHot({ kind: 'set_option', sessionId: session.id, optionId: 'model', value: input.target, requestId: input.attemptId });
            if (!sent.ok) this.failRelayHot(id, input.attemptId);
          } catch { this.failRelayHot(id, input.attemptId); }
          return ok({ state: 'switching', target: input.target } as State);
        }
        const restoring = 'restore' in request;
        const verifying = 'verify' in request;
        const confirmedSwitch = 'model' in request && request.expectedModel !== undefined;
        const confirmingAbsent = verifying || confirmedSwitch;
        if ('expectedModel' in request && request.expectedModel !== undefined && request.expectedModel !== session.model) return err(conflict('原模型已改变，请重新确认'));
        if (!session.workerId || !session.agentSessionRef || !project) return err(unavailable('当前 Worker 不支持安全模型重启'));
        let prior = store.byId(id);
        if (restoring && prior && (prior.state === 'unknown' || (prior.state === 'claimed' && !liveAction(prior)))) {
          const staleHot = relayHot.get(id);
          // A disconnected current hot action is aborted and marked unknown
          // before recovery; a superseded in-memory action is only discarded.
          if (staleHot && sameClaim(staleHot.input, prior)) this.failRelayHot(id, prior.attemptId);
          else { if (staleHot) discardRelayHot(staleHot); markUnknown(prior); }
          prior = store.byId(id);
        }
        if (restoring ? !prior || prior.state !== 'unknown' : !!prior) return err(conflict('模型重启状态不允许此操作'));
        if (!restoring) {
          const branch = await admitBranchSession(deps, id);
          if (!branch.ok) return branch;
          const handoff = await handoffRecord(deps, id);
          if (!handoff.ok) return handoff;
          if (handoff.value && !(await handoffFirstEnded(deps, handoff.value))) return err(conflict('交接首轮尚未完成'));
        }
        const model = restoring ? prior!.originalModel : verifying ? session.model : request.model;
        if (!validModel(model)) return err(invalid('模型无效'));
        if (await hasPendingWork(session.id, head)) return err(conflict('会话繁忙或送达状态未确认'));
        if (head && !await validQueuedHead(head)) return err(conflict('提交者授权或队首已改变'));
        const tracked = !confirmingAbsent && await ready(id, !restoring);
        const original = !restoring && !tracked ? await inspectOriginal(session, head) : undefined;
        if (head && original?.state !== 'absent') return err(unavailable('原运行时可能仍存在；请先撤销排队消息，再显式确认手动切换，或创建新会话'));
        if (!tracked && (confirmingAbsent ? original?.state !== 'absent' : original?.state !== 'matched')) {
          return err(unavailable('原会话和模型无法确认，请重新查看状态'));
        }
        if (!restoring && !verifying) {
          if (confirmedSwitch && model === session.model) return err(invalid('目标模型与原模型相同'));
          if (!confirmedSwitch && sameModelScope(session.model, model)) return err(invalid('同提供商模型请使用普通选项切换'));
          if (parseHubModel(model)) {
            const allowed = await providers.modelSwitchable(actor, model, project.teamId ?? null);
            if (!allowed.ok) return allowed;
          } else {
            const observed = session.optionSpec.find((option) => option.id === 'model');
            const catalog = deps.agents.descriptorOn?.(session.workerId, asAgentId('opencode'))?.options.find((option) => option.id === 'model');
            const selectable = [observed, catalog].some((option) => option?.kind === 'select' && optionValues(option).some((choice) => choice.value === model && choice.metadata?.selectable !== false));
            if (!selectable) return err(invalid('Worker 未上报可选模型'));
          }
        } else if (parseHubModel(model)) {
          const allowed = await providers.modelSwitchable(actor, model, project.teamId ?? null);
          if (!allowed.ok) return allowed;
        }
        const planned = await admitPlannedPlacement(deps, session);
        if (!planned.ok) return planned;
        const where = await locationOf(deps, project, session);
        if (!where.root || (where.workerId !== null && where.workerId !== session.workerId)) return err(conflict('无法确认原工作空间落点'));
        const expectation = original?.state === 'matched' ? { generation: original.generation, model: session.model }
          : original?.state === 'absent' ? { absent: true as const } : undefined;
        const connectionId = original && 'connectionId' in original ? original.connectionId : connection(session.workerId);
        if (!connectionId) return err(unavailable('Worker 不支持安全模型重启'));
        const upgraded = connection(session.workerId, true) === connectionId;
        if (expectation && (!upgraded || deps.gateway.sessionModelResumeInspectionConnection?.(session.workerId) !== connectionId)) return err(unavailable('Worker 连接已改变'));
        const input: ModelResumeClaim = { sessionId: id, workerId: session.workerId, ref: session.agentSessionRef, originalModel: session.model, target: model, attemptId: crypto.randomUUID(), connectionId };
        const command = { ...startCommand({ ...session, model, workerId: session.workerId }, where.root, { agentSessionRef: session.agentSessionRef, cursor: session.lastSeq }), startAttemptId: input.attemptId, expectedStartConnectionId: connectionId, requireModelResume: true as const, ...(upgraded ? { requireModelResumeCutover: true as const } : {}), ...(expectation ? { expectedLiveModelResume: expectation } : {}) };
        if (upgraded) {
          if (!deps.gateway.prepareModelResume) return err(unavailable('Worker 无法预留安全模型重启'));
          try {
            const reservation = await deps.gateway.prepareModelResume(command, 'reserve');
            if (!reservation.ok) return reservation;
          } catch { return err(unavailable('Worker 无法预留安全模型重启')); }
        } else if (confirmingAbsent) return err(unavailable('Worker 不支持安全模型验证'));
        if (expectation) {
          const place = await untrackedLocation(session);
          if (place.state !== 'eligible' || place.connectionId !== connectionId || place.root !== where.root) return err(unavailable('原会话状态无法验证'));
        } else if (!await ready(id, !restoring)) return err(unavailable('原模型运行状态无法确认'));
        if (await hasPendingWork(session.id, head)) return err(conflict('会话繁忙或送达状态未确认'));
        const latestWhere = await locationOf(deps, project, session);
        const current = await deps.sessions.byId(session.id);
        const currentPrior = store.byId(id);
        if (!current || current.workerId !== session.workerId || current.agentSessionRef !== session.agentSessionRef || current.model !== session.model
          || current.workspaceId !== session.workspaceId || current.groupId !== session.groupId || current.taskId !== session.taskId
          || JSON.stringify(current.optionSpec) !== JSON.stringify(session.optionSpec) || JSON.stringify(current.options) !== JSON.stringify(session.options)
          || current.pinned !== session.pinned || startupBusy(id) || latestWhere.root !== where.root || latestWhere.workerId !== where.workerId
          || connection(session.workerId, upgraded) !== connectionId
          || (restoring ? !currentPrior || currentPrior.state !== 'unknown' || JSON.stringify(currentPrior) !== JSON.stringify(prior) : !!currentPrior)
          || (expectation ? deps.gateway.sessionStartReadiness?.(session.id, session.workerId).state !== 'untracked' || deps.gateway.sessionModelResumeInspectionConnection?.(session.workerId) !== connectionId || proofValid(id, session.workerId, session.agentSessionRef, session.model)
            : !restoring && !proofValid(id, session.workerId, session.agentSessionRef, session.model))
          || (confirmingAbsent && !savedModelMatches(current))) return err(conflict('会话状态已改变'));
        if (head) {
          const principal = await validQueuedHead(head);
          if (!principal || (parseHubModel(session.model) && !await actorCanUse(principal, session.model, project.teamId ?? null)) || (parseHubModel(model) && !await actorCanUse(principal, model, project.teamId ?? null))) return err(conflict('提交者授权、模型授权或队首已改变'));
        }
        if (!(restoring ? store.restore(input) : store.claim(input))) return err(conflict('模型重启状态已改变'));
        proven.delete(id);
        const previous = active.get(id); if (previous) clearTimeout(previous.timer);
        const timer = setTimeout(() => { void deps.queue.run(session.id, async () => markUnknown(input)); }, 30_000); timer.unref();
        active.set(id, { input, head, timer });
        try { const sent = await deps.gateway.dispatch(command); if (!sent.ok) markUnknown(input); }
        catch { markUnknown(input); }
        return ok(await state(id));
    },
    failRelayHot(id: string, requestId: string) {
      const entry = relayHot.get(id);
      if (!entry || entry.input.attemptId !== requestId) return;
      if (!sameClaim(store.byId(id) ?? undefined, entry.input)) { discardRelayHot(entry); return; }
      clearTimeout(entry.timer); relayHot.delete(id); store.unknown(entry.input);
      try { if (entry.token && !providers.abortHotRelay(id, entry.input.workerId, entry.token)) providers.revoke(id); }
      catch { providers.revoke(id); }
      this.invalidate(id);
      entry.finish({ state: 'unknown', target: entry.input.target, mode: 'hot', restoreAllowed: true });
      if (entry.head) wake?.(id);
    },
    async relayHotReceipt(workerId: string, id: string, requestId: string, optionId: string, outcome: 'applied' | 'rejected' | 'unknown', options: unknown, isCurrent: () => boolean, attestation?: { startAttemptId: string; agentSessionRef: string; modelCurrent: string }): Promise<boolean> {
      const initial = relayHot.get(id);
      if (!initial || initial.input.attemptId !== requestId) return !!store.byId(id);
      await deps.queue.run(asSessionId(id), async () => {
        const entry = relayHot.get(id); if (!entry || entry !== initial) return;
        const { input, proof, token } = entry;
        if (!sameClaim(store.byId(id) ?? undefined, input) || store.byId(id)?.state !== 'claimed') { this.failRelayHot(id, requestId); return; }
        const session = await deps.sessions.byId(asSessionId(id));
          if (optionId !== 'model' || outcome !== 'applied' || workerId !== input.workerId || !attestation || attestation.startAttemptId !== proof.attemptId || attestation.agentSessionRef !== input.ref || attestation.modelCurrent !== input.target || !isCurrent() || !identityValid(id, proof) || !session || session.workerId !== input.workerId || session.agentSessionRef !== input.ref || session.model !== input.originalModel || startupBusy(id) || await hasPendingWork(session.id, entry.head) || relayHot.get(id) !== entry || !isCurrent() || !identityValid(id, proof)) { this.failRelayHot(id, requestId); return; }
        try {
          if (await hasPendingWork(session.id, entry.head) || !stillOriginal(session, await deps.sessions.byId(session.id)) || relayHot.get(id) !== entry || !isCurrent() || !identityValid(id, proof) || startupBusy(id)) { this.failRelayHot(id, requestId); return; }
          const principal = entry.head ? await validQueuedHead(entry.head) : await hotActor(entry.actor, session);
          const allowed = principal && await authorized(principal, id);
          if (!principal || !allowed || !allowed.ok || !stillOriginal(session, allowed.value.session) || (parseHubModel(input.originalModel) && !await actorCanUse(principal, input.originalModel, allowed.value.project?.teamId ?? null)) || (parseHubModel(input.target) && !await actorCanUse(principal, input.target, allowed.value.project?.teamId ?? null))) { this.failRelayHot(id, requestId); return; }
          if ((token && !await providers.revalidateHotRelay(id, workerId, token)) || relayHot.get(id) !== entry || !sameClaim(store.byId(id) ?? undefined, input) || store.byId(id)?.state !== 'claimed' || !isCurrent() || !identityValid(id, proof) || startupBusy(id)) { this.failRelayHot(id, requestId); return; }
          const finalPrincipal = entry.head ? await validQueuedHead(entry.head) : await hotActor(entry.actor, session);
          if (!finalPrincipal || (parseHubModel(input.originalModel) && !await actorCanUse(finalPrincipal, input.originalModel, allowed.value.project?.teamId ?? null)) || (parseHubModel(input.target) && !await actorCanUse(finalPrincipal, input.target, allowed.value.project?.teamId ?? null))) { this.failRelayHot(id, requestId); return; }
          if (token && !providers.commitHotRelay(id, workerId, token)) { this.failRelayHot(id, requestId); return; }
          if (!store.settle(input, input.ref, input.target, options, !!entry.head)) { providers.revoke(id); this.failRelayHot(id, requestId); return; }
          clearTimeout(entry.timer); relayHot.delete(id);
          proven.set(id, { ...proof, model: input.target });
          if (entry.head) queued.set(id, { head: entry.head, generation: proof.attemptId });
          entry.finish({ state: 'applied', target: input.target });
        } catch { this.failRelayHot(id, requestId); }
      });
      if (initial.head) wake?.(id);
      return true;
    },
    async changed(workerId: string, id: string, metadata?: ResumeMetadata): Promise<boolean> {
      const record = store.byId(id);
      if (!record) {
        if (metadata?.ready && invalidated.get(id) !== metadata.attemptId && metadata.isCurrent() && connection(workerId) === metadata.connectionId) {
          const session = await deps.sessions.byId(asSessionId(id));
          if (session?.agentId === 'opencode' && session.workerId === workerId && validRef(session.agentSessionRef) && session.agentSessionRef === metadata.ready.agentSessionRef && readyModel(metadata.ready) === session.model && metadata.isCurrent()
            && invalidated.get(id) !== metadata.attemptId && !store.byId(id) && connection(workerId) === metadata.connectionId) {
            invalidated.delete(id);
            proven.set(id, { workerId, ref: session.agentSessionRef, model: session.model, attemptId: metadata.attemptId, connectionId: metadata.connectionId, isCurrent: metadata.isCurrent, modern: metadata.ready.modelCurrent === session.model });
          }
        }
        return false;
      }
      if (!metadata || record.state !== 'claimed' || record.workerId !== workerId || record.attemptId !== metadata.attemptId || record.connectionId !== metadata.connectionId || liveAction(record) !== 'restart') return true;
      try {
        if (!metadata.isCurrent()) return true;
        if (!metadata.ready) {
          const readiness = deps.gateway.sessionStartReadiness?.(asSessionId(id), workerId);
          if (readiness?.state === 'failed' && readiness.reason !== 'timed_out' && metadata.isCurrent() && liveAction(record) === 'restart') markUnknown(record);
          return true;
        }
        if (metadata.ready.agentSessionRef !== record.ref || metadata.ready.modelResume !== record.target || !metadata.isCurrent()) return true;
        const entry = active.get(id);
        if (entry?.head) {
          if (readyModel(metadata.ready) !== record.target) { markUnknown(record); return true; }
          const actor = await validQueuedHead(entry.head);
          const allowed = actor && await authorized(actor, id);
          if (!actor || !allowed || !allowed.ok || await hasPendingWork(asSessionId(id), entry.head) || (parseHubModel(record.originalModel) && !await actorCanUse(actor, record.originalModel, allowed.value.project?.teamId ?? null)) || (parseHubModel(record.target) && !await actorCanUse(actor, record.target, allowed.value.project?.teamId ?? null))) { markUnknown(record); return true; }
        }
        if (!store.settle(record, metadata.ready.agentSessionRef, metadata.ready.modelResume, metadata.ready.options, !!entry?.head)) return true;
        if (entry) clearTimeout(entry.timer); active.delete(id);
        if (deps.gateway.acceptModelResume?.(asSessionId(id), workerId, record.attemptId, record.connectionId)) {
          deps.hosting.add(asSessionId(id), workerId);
          proven.set(id, { workerId, ref: record.ref, model: record.target, attemptId: record.attemptId, connectionId: record.connectionId, isCurrent: metadata.isCurrent, modern: metadata.ready.modelCurrent === record.target });
          if (entry?.head) queued.set(id, { head: entry.head, generation: record.attemptId });
        }
        if (entry?.head) wake?.(id);
      } catch { /* uncertainty retains the guard, except after a successful durable commit */ }
      return true;
    },
    async beginHotChange(id: string, requestId?: string, target?: string) {
      const proof = proven.get(id);
      const valid = !!proof && proofValid(id, proof.workerId, proof.ref, proof.model);
      this.invalidate(id);
      if (!valid || !proof || !requestId || !validModel(target)) return;
      const candidate = { requestId, target, proof };
      hot.set(id, candidate);
      const session = await deps.sessions.byId(asSessionId(id));
      if (!session || session.workerId !== proof.workerId || session.agentSessionRef !== proof.ref || session.model !== proof.model
        || store.byId(id) || startupBusy(id) || await hasPendingWork(session.id) || hot.get(id) !== candidate
        || !identityValid(id, proof)) { if (hot.get(id) === candidate) hot.delete(id); }
    },
    async confirmHotChange(workerId: string, id: string, requestId: string, target: string, attestation: { startAttemptId: string; agentSessionRef: string; modelCurrent: string } | undefined, isCurrent: () => boolean) {
      const candidate = hot.get(id);
      if (!candidate || candidate.requestId !== requestId) return;
      try {
        const { proof } = candidate;
        if (!attestation || candidate.target !== target || attestation.startAttemptId !== proof.attemptId || attestation.agentSessionRef !== proof.ref
          || attestation.modelCurrent !== target || workerId !== proof.workerId || !isCurrent() || !proof.isCurrent()) return;
        const session = await deps.sessions.byId(asSessionId(id));
        if (!session || session.workerId !== workerId || session.agentSessionRef !== proof.ref || session.model !== target
          || store.byId(id) || startupBusy(id) || await hasPendingWork(session.id) || hot.get(id) !== candidate
          || !isCurrent() || !identityValid(id, proof)) return;
        proven.set(id, { ...proof, model: target });
      } finally { if (hot.get(id) === candidate) hot.delete(id); }
    },
    invalidate(id: string) {
      const pending = relayHot.get(id);
      if (pending) this.failRelayHot(id, pending.input.attemptId);
      hot.delete(id);
      const readiness = deps.gateway.sessionStartReadiness?.(asSessionId(id));
      const attempt = proven.get(id)?.attemptId ?? (readiness?.state === 'ready' ? readiness.startAttemptId : undefined);
      if (attempt) invalidated.set(id, attempt);
      proven.delete(id);
    }
  };
}
