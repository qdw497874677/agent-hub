import { admitBranchSession, admitPlannedPlacement, asAgentId, asSessionId, authorizeSession, authorizeWorker, conflict, err, groupSessionRoot, handoffFirstEnded, handoffRecord, invalid, locationOf, notFound, ok, optionValues, parseHubModel, projectOfSessionOrigin, setupNotReady, startCommand, turnInProgress, unavailable, withActiveTask, type Deps, type DomainError, type Result, type Session, type Subject } from '@agent-hub/domain';
import type { createSqliteModelResumes, ModelResumeClaim } from '@agent-hub/storage-sqlite';
import type { ProviderWiringApi } from './providers.ts';

type Store = ReturnType<typeof createSqliteModelResumes>;
type UnavailableReason = 'worker_offline' | 'worker_upgrade_required' | 'runtime_starting' | 'runtime_unverified' | 'original_model_missing'
  | 'original_model_mismatch' | 'original_session_unverified' | 'workspace_unverified' | 'runtime_busy';
type State = { state: 'available' | 'verification_required' | 'restarting' | 'unknown'; target?: string }
  | { state: 'unavailable'; reason: UnavailableReason };
type Ineligible = { state: 'unavailable'; reason: UnavailableReason };
type CheckedLocation = { state: 'eligible'; workerId: string; ref: string; connectionId: string; root: string };
type OriginalObservation = { state: 'matched'; generation: string; connectionId: string }
  | { state: 'absent'; connectionId: string } | Ineligible;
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

export function createModelResume(deps: Deps, store: Store, providers: ProviderWiringApi, startupBusy: (sessionId: string) => boolean = () => false) {
  const active = new Map<string, { input: ModelResumeClaim; timer: ReturnType<typeof setTimeout> }>();
  const proven = new Map<string, { workerId: string; ref: string; model: string; attemptId: string; connectionId: string; isCurrent: () => boolean }>();
  const invalidated = new Map<string, string>();
  const connection = (worker: string, requireReverify = false) => deps.gateway.sessionModelResumeConnection?.(worker, requireReverify) ?? null;
  const live = (input: ModelResumeClaim) => active.get(input.sessionId)?.input.attemptId === input.attemptId && connection(input.workerId) === input.connectionId;
  const proofValid = (id: string, workerId: string, ref: string, model: string) => {
    const proof = proven.get(id);
    try { return !!proof && proof.workerId === workerId && proof.ref === ref && proof.model === model && connection(workerId) === proof.connectionId && proof.isCurrent() && deps.gateway.sessionStartReadiness?.(asSessionId(id), workerId).state === 'ready'; }
    catch { return false; }
  };
  const markUnknown = (input: ModelResumeClaim) => {
    const entry = active.get(input.sessionId);
    if (entry?.input.attemptId === input.attemptId) { clearTimeout(entry.timer); active.delete(input.sessionId); }
    store.unknown(input);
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
  const denied = (reason: UnavailableReason): Ineligible => ({ state: 'unavailable', reason });
  const hasPendingWork = async (id: Session['id']) => !deps.deliveries
    || (await deps.deliveries.pendingFor(id)).length !== 0 || await turnInProgress({ ...deps, deliveries: deps.deliveries }, id);
  const stillOriginal = (a: Session, b: Session | undefined | null) => !!b && a.agentId === b.agentId && a.workerId === b.workerId
    && a.agentSessionRef === b.agentSessionRef && a.model === b.model && a.workspaceId === b.workspaceId && a.groupId === b.groupId && a.taskId === b.taskId;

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
  async function inspectOriginal(session: Session): Promise<OriginalObservation> {
    const place = await untrackedLocation(session);
    if (place.state !== 'eligible') return place;
    if (await hasPendingWork(session.id)) return denied('runtime_busy');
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

  async function state(id: string): Promise<State> {
    const record = store.byId(id);
    if (record) return { state: record.state === 'claimed' && live(record) ? 'restarting' : 'unknown', target: record.target };
    const session = await deps.sessions.byId(asSessionId(id));
    const original = await ready(id) ? { state: 'available' } as const
      : session ? await inspectOriginal(session) : denied('original_session_unverified');
    const latest = store.byId(id);
    if (latest) return { state: latest.state === 'claimed' && live(latest) ? 'restarting' : 'unknown', target: latest.target };
    if (original.state === 'matched') return { state: 'available' };
    if (original.state === 'absent') return { state: 'verification_required' };
    return original;
  }
  return {
    async get(actor: Subject | null, id: string): Promise<Result<State, DomainError>> {
      const allowed = await authorized(actor, id);
      return allowed.ok ? ok(await state(id)) : allowed;
    },
    async start(actor: Subject | null, id: string, request: { model: string; expectedModel?: string } | { restore: true } | { verify: true; expectedModel: string }): Promise<Result<State, DomainError>> {
      const before = await authorized(actor, id);
      if (!before.ok) return before;
      return withActiveTask(deps, before.value.session.taskId, () => deps.queue.run(asSessionId(id), async () => {
        const checked = await authorized(actor, id);
        if (!checked.ok) return checked;
        const { session, project } = checked.value;
        if (startupBusy(id)) return err(conflict('会话启动准备尚未完成'));
        const restoring = 'restore' in request;
        const verifying = 'verify' in request;
        const confirmedSwitch = 'model' in request && request.expectedModel !== undefined;
        const confirmingAbsent = verifying || confirmedSwitch;
        if ('expectedModel' in request && request.expectedModel !== undefined && request.expectedModel !== session.model) return err(conflict('原模型已改变，请重新确认'));
        if (!session.workerId || !session.agentSessionRef || !project) return err(unavailable('当前 Worker 不支持安全模型重启'));
        let prior = store.byId(id);
        if (restoring && prior?.state === 'claimed' && !live(prior)) { markUnknown(prior); prior = store.byId(id); }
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
        if (await hasPendingWork(session.id)) return err(conflict('会话繁忙或送达状态未确认'));
        const tracked = !confirmingAbsent && await ready(id, !restoring);
        const original = !restoring && !tracked ? await inspectOriginal(session) : undefined;
        if (!tracked && (confirmingAbsent ? original?.state !== 'absent' : original?.state !== 'matched')) {
          return err(unavailable('原会话和模型无法确认，请重新查看状态'));
        }
        if (!restoring && !verifying) {
          if (confirmedSwitch && model === session.model) return err(invalid('目标模型与原模型相同'));
          if (!confirmedSwitch && (parseHubModel(session.model)?.slug ?? null) === (parseHubModel(model)?.slug ?? null)) return err(invalid('同提供商模型请使用普通选项切换'));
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
        if (await hasPendingWork(session.id)) return err(conflict('会话繁忙或送达状态未确认'));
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
        if (!(restoring ? store.restore(input) : store.claim(input))) return err(conflict('模型重启状态已改变'));
        proven.delete(id);
        const previous = active.get(id); if (previous) clearTimeout(previous.timer);
        const timer = setTimeout(() => { void deps.queue.run(session.id, async () => markUnknown(input)); }, 30_000); timer.unref();
        active.set(id, { input, timer });
        try { const sent = await deps.gateway.dispatch(command); if (!sent.ok) markUnknown(input); }
        catch { markUnknown(input); }
        return ok(await state(id));
      }));
    },
    async changed(workerId: string, id: string, metadata?: ResumeMetadata): Promise<boolean> {
      const record = store.byId(id);
      if (!record) {
        if (metadata?.ready && invalidated.get(id) !== metadata.attemptId && metadata.isCurrent() && connection(workerId) === metadata.connectionId) {
          const session = await deps.sessions.byId(asSessionId(id));
          if (session?.agentId === 'opencode' && session.workerId === workerId && validRef(session.agentSessionRef) && session.agentSessionRef === metadata.ready.agentSessionRef && readyModel(metadata.ready) === session.model && metadata.isCurrent()) {
            invalidated.delete(id);
            proven.set(id, { workerId, ref: session.agentSessionRef, model: session.model, attemptId: metadata.attemptId, connectionId: metadata.connectionId, isCurrent: metadata.isCurrent });
          }
        }
        return false;
      }
      if (!metadata || record.state !== 'claimed' || record.workerId !== workerId || record.attemptId !== metadata.attemptId || record.connectionId !== metadata.connectionId || !live(record)) return true;
      try {
        if (!metadata.isCurrent()) return true;
        if (!metadata.ready) {
          const readiness = deps.gateway.sessionStartReadiness?.(asSessionId(id), workerId);
          if (readiness?.state === 'failed' && readiness.reason !== 'timed_out' && metadata.isCurrent() && live(record)) markUnknown(record);
          return true;
        }
        if (metadata.ready.agentSessionRef !== record.ref || metadata.ready.modelResume !== record.target || !metadata.isCurrent()) return true;
        if (!store.settle(record, metadata.ready.agentSessionRef, metadata.ready.modelResume, metadata.ready.options)) return true;
        const entry = active.get(id); if (entry) clearTimeout(entry.timer); active.delete(id);
        if (deps.gateway.acceptModelResume?.(asSessionId(id), workerId, record.attemptId, record.connectionId)) {
          deps.hosting.add(asSessionId(id), workerId);
          proven.set(id, { workerId, ref: record.ref, model: record.target, attemptId: record.attemptId, connectionId: record.connectionId, isCurrent: metadata.isCurrent });
        }
      } catch { /* uncertainty retains the guard, except after a successful durable commit */ }
      return true;
    },
    invalidate(id: string) {
      const readiness = deps.gateway.sessionStartReadiness?.(asSessionId(id));
      const attempt = proven.get(id)?.attemptId ?? (readiness?.state === 'ready' ? readiness.startAttemptId : undefined);
      if (attempt) invalidated.set(id, attempt);
      proven.delete(id);
    }
  };
}
