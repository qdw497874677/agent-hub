import { afterFailure, type Delivery } from '../delivery.ts';
import { isUnknownOutcomeEnded } from '../attention.ts';
import type { JournalEntry } from '../event.ts';
import { invalid, notFound, type DomainError } from '../errors.ts';
import { err, ok, type Result } from '../result.ts';
import type { SessionId, Seq } from '../ids.ts';
import type { PromptPart } from '../attachment.ts';
import type { PromptMessageOrigin } from '../message-provenance.ts';
import type { Deps } from './deps.ts';
import type { DeliveryQueue, TurnDispatchBinding } from '../ports/delivery-queue.ts';
import { ensureHosted } from './hosting.ts';
import { recordEvent } from './sessions.ts';
import { withActiveTask } from './task-admission.ts';
import { observeStallTurn, ORPHAN_WARNING_MARKER, readInFlightTurn, readJournalTail, readRecentTurnDeliveries, STALL_WARNING_MARKER, turnVerdictInTail } from './turn-evidence.ts';
import { admitBranchSession } from './branch-admission.ts';
import { handoffFirstEnded, handoffRecord } from './handoff-admission.ts';
import type { TurnModelHead, TurnModelSelection } from '../turn-model.ts';

/**
 * 送达（ADR 0031 D2）。只有「依赖不在线」（unavailable）才重试：
 * 别的错误（权限、参数）重试也没用，照旧当场收尾。
 */
export type DeliveryDeps = Pick<Deps,'botDirect' | 'threadWriter'> & Pick<
  Deps,
  'agents' | 'artifacts' | 'fs' | 'gateway' | 'hosting' | 'now' | 'projects' | 'queue' | 'sessions' | 'stream' | 'tasks' | 'taskGate' | 'workspaces' | 'workspaceGroups' | 'bots'
> & Pick<Deps, 'branchAttempts' | 'agentHandoffs' | 'modelResumes' | 'turnModels'> & { readonly deliveries: DeliveryQueue; readonly random?: () => number };

export interface PromptPayload {
  readonly text: string;
  readonly parts: readonly PromptPart[];
  readonly messageOrigin?: PromptMessageOrigin;
  readonly modelSelection?: TurnModelSelection;
  readonly modelActorId?: string;
  readonly modelLoginId?: string;
}

/** 上一轮还在跑时，排队的消息隔多久再看一眼（回合结束时也会被立刻叫醒）。 */
export const TURN_WAIT_MS = 5_000;
/**
 * @deprecated 超时不是「已经停了」的证据，`turnInProgress` 不再用它放行下一句。
 * 保留常量只为兼容旧引用；新代码不要再用它做安全判断。
 */
export const TURN_STALE_MS = 30 * 60_000;

/**
 * 会话里是不是还有一轮没结束。判断以**持久化**的会话状态和送达记录为准：
 *
 * - 有 `sending` 的送达：已经交给运行时，但还没收到**带同一个 deliveryId** 的持久 `ended`，
 *   不管会话状态、超时、掉线还是重启都算在跑（通道要等精确结束证据才放）；
 * - 有 `delivered`：只有它之后出现可归属的 `ended` 才算结束；`status` 单独说了不算
 *   （新记录靠精确 id，升级前的记录走有界兜底）；
 * - 没有送达记录、且 status 不是 `running`：视为已有真实结果 / 已确认停止，空闲。
 *
 * 以前在「最后一条事件超过 30 分钟」时放行下一句，那等于用超时冒充结束：Worker 丢了任务、
 * 进程被冻住、或者老协议不认会话时，下一句会被塞进一个仍然在跑的 session，运行时会拒收，
 * 队列也从此错位。超时不是停止证据，这里删掉这条兜底，宁可 fail closed。
 *
 * 没有送达记录的老回合（定时触发 / 早期数据）退回 journal 尾部扫描，跳过还没送出去的 prompt。
 * 该扫描只读最近 2,000 条，尾部被截断时无法证明这一轮已经结束，按仍在跑处理；这是已知的有界读限制，
 * 新回合都有送达记录可核对，不依赖这个兜底。
 *
 * 有界读与尾部扫描骨架在 `turn-evidence.ts`（和切换门共用）；**优先级归本函数**：
 * 先 delivered 的归属证据，再看 status，最后才是 journal 兜底。共享件里不放通用 isBusy。
 */
export async function turnInProgress(deps: Pick<Deps, 'sessions' | 'now'> & { readonly deliveries?: DeliveryQueue }, sessionId: SessionId): Promise<boolean> {
  const session = await deps.sessions.byId(sessionId);
  if (!session) return false;

  // sending 用精确 inFlight 查，不能只看 recent(200)：积压超过窗口时，最早那条
  // 在途记录会被挤出去，漏掉它就会把下一句塞进仍在跑的回合。
  if (await readInFlightTurn(deps.deliveries, sessionId)) return true;
  const recent = await readRecentTurnDeliveries(deps.deliveries, sessionId);
  const delivered = latestDelivered(recent);
  if (delivered) {
    // 先核对送达记录自己的结束证据，再看状态字段：status 可能是状态帧 / 维护改的，
    // 不能单独当作「这一轮真的跑完了」。新 delivered 一定有精确 ended；老数据走有界兜底。
    const after = await deps.sessions.eventsAfter(sessionId, delivered.seq as Seq);
    if (!endedCovers(delivered, after, recent)) return true;
    return false;
  }
  // 没有送达记录可核对时，不是 running 才视为已有真实结果 / 已确认停止。
  if (session.status !== 'running') return false;

  const unsent = new Set(recent.filter((d) => d.state !== 'delivered' && d.state !== 'sending').map((d) => d.seq));
  const tail = await readJournalTail(deps, sessionId);
  // 送达门自己的跳过集合：任何没送出去的送达记录（queued / undelivered / cancelled / …）
  // 对应的 prompt 都还没开局。截断且没有证据时 `unknown` 照样按在跑处理（fail closed）。
  return turnVerdictInTail(tail, (entry) => unsent.has(entry.seq)) !== 'idle';
}

/** 最近一条已经交给运行时的送达（`recent` 是时间正序）。 */
function latestDelivered(recent: readonly Delivery[]): Delivery | undefined {
  for (let i = recent.length - 1; i >= 0; i--) {
    const delivery = recent[i]!;
    if (delivery.state === 'delivered') return delivery;
  }
  return undefined;
}

/**
 * 这条送达记录是否已经有**可归属的**结束证据。
 *
 * 新语义下 `delivered` 只由 `finishSending` 在精确匹配后写入，所以带同一个
 * `deliveryId` 的 ended 才是证明。老数据的 `delivered` 是在派发成功时就写的，
 * 没有 id 可对：这里保留一条有界兜底，只把「这条 prompt 之后、且中间没有另一条
 * 真正派发（sending / delivered）的 prompt」的那条裸 ended 归给它。再晚、再模糊
 * 的 ended 都不认，宁可继续 fail closed。
 */
function endedCovers(delivery: Delivery, after: readonly JournalEntry[], recent: readonly Delivery[]): boolean {
  let bare: JournalEntry | undefined;
  for (const entry of after) {
    if (entry.event.kind !== 'ended' || isUnknownOutcomeEnded(entry.event)) continue;
    if (entry.event.deliveryId === delivery.id) return true;
    if (entry.event.deliveryId === undefined && !bare) bare = entry;
  }
  if (!bare) return false;
  const owners = new Map(recent.map((d) => [d.seq, d]));
  for (const entry of after) {
    if (entry.seq >= bare.seq) break;
    if (entry.event.kind !== 'prompt') continue;
    const owner = owners.get(entry.seq);
    if (owner && owner.id !== delivery.id && (owner.state === 'sending' || owner.state === 'delivered')) return false;
  }
  return true;
}

/**
 * 送一次。上一轮还没结束就原样排着（不算失败、不扣次数），等回合结束再送；
 * 派发成功**不**把记录改成 delivered：`sending` 继续占着通道，直到 journal 里出现
 * 带同一个 `deliveryId` 的 ended（缓冲成功 ≠ 这一轮结束）。可重试的失败排下一次；
 * 用尽或不可重试就收掉这一轮。
 *
 * 认领 + 派发整体在会话队列里：定时泵、回合结束放行、立即重试、撤回可能同时看见
 * 这条记录，`claimSend` 的 CAS 只挡重复派发，挡不住「撤回刚读完 queued、这边已经
 * 认领成 sending」这类读改写交错；写 journal 的 seq 也排在同一条锁上。
 * 队列不可重入，队列内的收尾只能直接调 `recordEvent`（见下）。
 */
export async function attemptDelivery(deps: DeliveryDeps, delivery: Delivery): Promise<Result<void, DomainError>> {
  return deps.queue.run(delivery.sessionId as SessionId, () => attemptClaimed(deps, delivery));
}

/** `attemptDelivery` 的队列内部分；调用方必须已经持有该会话的队列。 */
async function attemptClaimed(deps: DeliveryDeps, delivery: Delivery): Promise<Result<void, DomainError>> {
  const sessionId = delivery.sessionId as SessionId;
  const selected = (delivery.payload as PromptPayload | null)?.modelSelection !== undefined;
  const currentHead = selected ? (await deps.deliveries.pendingFor(sessionId))[0] : delivery;
  if (!currentHead || currentHead.id !== delivery.id || (currentHead.state !== 'queued' && currentHead.state !== 'undelivered')) return ok(undefined);
  const payload = currentHead.payload as PromptPayload;
  const hasSelection = payload?.modelSelection !== undefined;
  const modelHead: TurnModelHead | null = hasSelection && typeof payload.modelActorId === 'string' && !!payload.modelActorId && typeof payload.modelLoginId === 'string' && !!payload.modelLoginId && typeof payload.modelSelection?.agentId === 'string' && !!payload.modelSelection.agentId && typeof payload.modelSelection.model === 'string' && !!payload.modelSelection.model
    ? { sessionId, headId: currentHead.id, actorId: payload.modelActorId, loginId: payload.modelLoginId, selection: payload.modelSelection } : null;
  const block = async (reason: string): Promise<Result<void, DomainError>> => {
    await deps.deliveries.save({ ...currentHead, state: 'undelivered', nextAt: null, lastError: reason, updatedAt: deps.now() });
    return err({ code: 'conflict', message: reason });
  };
  const defer = async (): Promise<Result<void, DomainError>> => {
    const now = deps.now();
    await deps.deliveries.reschedule(currentHead.id, now, now + TURN_WAIT_MS);
    return ok(undefined);
  };
  if (hasSelection && (!modelHead || !deps.turnModels || !deps.gateway.sessionStartReadiness)) return block('无法确认消息模型，消息未送达');
  const threadBound = deps.threadWriter?.isBound(sessionId);
  const writer = threadBound ? deps.threadWriter : deps.botDirect?.isBound(sessionId) ? deps.botDirect : null;
  if (writer) {
    const head = (await deps.deliveries.pendingFor(sessionId))[0];
    if (head?.id !== delivery.id || (head.state !== 'queued' && head.state !== 'undelivered')) return ok(undefined);
    const allowed = await writer.allowDelivery(sessionId, delivery.id);
    if (!allowed.ok) {
      // Never mark an in-flight turn as unsent. This is an unclaimed FIFO head
      // under the session lock. Keep its journal; no automatic permission retry.
      if (head.state === 'queued' && allowed.error.code !== 'unavailable') {
        await deps.deliveries.save({...head,state:'undelivered',nextAt:null,lastError:allowed.error.message,updatedAt:deps.now()});
      }
      return allowed;
    }
  }
  // Do not claim, fail, reschedule, or dispatch while branch evidence is unresolved.
  // Check real branch evidence independently; an orphaned model resume must
  // become a visible unsent head, rather than repeatedly occupying the due scan.
  const admitted = await admitBranchSession(modelHead ? { ...deps, modelResumes: undefined } : deps, sessionId);
  if (!admitted.ok) return admitted;
  if (modelHead && !deps.turnModels?.allowIngress(sessionId)) {
    try { if (await deps.modelResumes?.byId(sessionId)) return block('模型重启状态未确认，消息未送达'); }
    catch { return block('无法确认模型重启状态，消息未送达'); }
  }
  const handoff = await handoffRecord(deps, sessionId);
  if (!handoff.ok) return handoff;
  const pendingHandoff = handoff.value && !(await handoffFirstEnded(deps, handoff.value)) ? handoff.value : null;
  const matchesStart = (): boolean => {
    if (!pendingHandoff?.first || pendingHandoff.first.delivery.id !== delivery.id || pendingHandoff.startup.state !== 'ready') return false;
    const { workerId, attemptId, connectionId } = pendingHandoff.startup;
    if (!workerId || !attemptId || !connectionId || !deps.hosting.has(sessionId)) return false;
    const ready = deps.gateway.sessionStartReadiness?.(sessionId, workerId);
    return ready?.state === 'ready' && ready.startAttemptId === attemptId && deps.gateway.sessionStartConnection?.(workerId) === connectionId;
  };
  // A blocked handoff must yield its slot in the bounded global due scan.
  // Re-read the head under the session queue and use the store's conditional
  // update: never revive a delivery which moved while the reads were pending.
  const deferHandoffHead = async (): Promise<Result<void, DomainError>> => {
    const head = (await deps.deliveries.pendingFor(sessionId))[0];
    if (head?.id === delivery.id && head.state === 'queued') {
      const now = deps.now();
      await deps.deliveries.reschedule(head.id, now, now + TURN_WAIT_MS);
    }
    return ok(undefined);
  };
  if (pendingHandoff && !matchesStart()) return deferHandoffHead();
  if (delivery.kind === 'prompt' && (await turnInProgress(deps, sessionId))) {
    const now = deps.now();
    await deps.deliveries.reschedule(delivery.id, now, now + TURN_WAIT_MS);
    return ok(undefined);
  }
  const session = await deps.sessions.byId(sessionId);
  return withActiveTask(deps, session?.taskId ?? null, async () => {
    let turnModel: { head: TurnModelHead; generation: string; agentSessionRef: string } | undefined;
    if (modelHead) {
      const prepared = await deps.turnModels!.prepare(modelHead);
      if (prepared.status === 'blocked') return block(prepared.reason);
      if (prepared.status === 'waiting') return defer();
    }
    // With readiness-aware gateways, starting a runtime precedes claiming the durable head.
    // A missing readiness method keeps the legacy dispatch behavior for older ports.
    let failure: DomainError | null = null;
    let startAttemptId: string | undefined;
    let placedWorkerId: string | null | undefined = session?.workerId;
    const readiness = deps.gateway.sessionStartReadiness?.bind(deps.gateway);
    if (pendingHandoff) {
      if (!session?.agentSessionRef || session.workerId !== pendingHandoff.startup.workerId || !matchesStart()) return deferHandoffHead();
      const head = (await deps.deliveries.pendingFor(sessionId))[0];
      if (!head || head.id !== delivery.id || (head.state !== 'queued' && head.state !== 'undelivered')) return ok(undefined);
      startAttemptId = pendingHandoff.startup.attemptId!;
      if (!matchesStart()) return deferHandoffHead();
    } else if (readiness && session) {
      const head = (await deps.deliveries.pendingFor(sessionId))[0];
      if (!head || head.id !== delivery.id || (head.state !== 'queued' && head.state !== 'undelivered')) return ok(undefined);
      const before = readiness(sessionId, session.workerId);
      if (before.state === 'offline' || before.state === 'upgrade_required' || before.state === 'starting' || before.state === 'failed') {
        const now = deps.now();
        await deps.deliveries.reschedule(delivery.id, now, now + TURN_WAIT_MS);
        return ok(undefined);
      }
      const hostSession = modelHead ? await deps.sessions.byId(sessionId) : session;
      if (!hostSession) return block('会话不存在，消息未送达');
      const hostDeps = modelHead && deps.turnModels?.allowIngress(sessionId) ? { ...deps, modelResumes: undefined } : deps;
      const hosted = await ensureHosted(hostDeps, hostSession, { requireFresh: before.state === 'untracked' && deps.hosting.has(sessionId), ...(threadBound ? {threadDeliveryId:delivery.id} : {}) });
      if (!hosted.ok) {
        // No prompt has been claimed or sent. Start failures are not delivery failures.
        const now = deps.now();
        await deps.deliveries.reschedule(delivery.id, now, now + TURN_WAIT_MS);
        return ok(undefined);
      } else {
        // ensureHosted may have changed placement or initiated a new start.
        const placed = await deps.sessions.byId(sessionId);
        placedWorkerId = placed?.workerId;
        const after = readiness(sessionId, placed?.workerId ?? session.workerId);
        if (after.state !== 'ready') {
          const now = deps.now();
          await deps.deliveries.reschedule(delivery.id, now, now + TURN_WAIT_MS);
          return ok(undefined);
        }
        startAttemptId = after.startAttemptId;
      }
    }
    // 条件认领：定时泵、回合结束放行、立即重试可能同时看见这条，
    // 只有把状态原子翻成 sending 的那一个才派发，避免同一句话投递两次。
    const currentSession = await deps.sessions.byId(sessionId);
    const exactReady = readiness?.(sessionId, placedWorkerId);
    if (readiness && startAttemptId && (!currentSession || currentSession.workerId !== placedWorkerId || exactReady?.state !== 'ready' || exactReady.startAttemptId !== startAttemptId)) {
      const now = deps.now();
      await deps.deliveries.reschedule(delivery.id, now, now + TURN_WAIT_MS);
      return ok(undefined);
    }
    if (modelHead) {
      const prepared = await deps.turnModels!.prepare(modelHead);
      if (prepared.status === 'blocked') return block(prepared.reason);
      if (prepared.status !== 'ready' || !startAttemptId || prepared.generation !== startAttemptId || !prepared.agentSessionRef || currentSession?.agentSessionRef !== prepared.agentSessionRef || !(await deps.turnModels!.verify(modelHead, prepared.generation))) return defer();
      turnModel = { head: modelHead, generation: prepared.generation, agentSessionRef: prepared.agentSessionRef };
    }
    const binding: TurnDispatchBinding | undefined = placedWorkerId && startAttemptId && currentSession?.workerId === placedWorkerId
      && exactReady?.state === 'ready' && exactReady.startAttemptId === startAttemptId
      && deps.gateway.supportsTurnReceipt?.(sessionId, placedWorkerId, startAttemptId)
      ? { workerId: placedWorkerId, startAttemptId, dispatchAttemptId: globalThis.crypto.randomUUID(), afterSeq: currentSession.lastSeq } : undefined;
    if (modelHead && (!binding || !deps.gateway.supportsTurnModel?.(sessionId, binding.workerId, binding.startAttemptId))) return block('运行环境不支持精确模型绑定，消息未送达');
    if (!binding && deps.threadWriter?.requiresReceipt?.(sessionId)) return block('这台机器无法确认对话的原回合，消息未送达');
    if (!(await deps.deliveries.claimSend(delivery.id, deps.now(), binding))) return ok(undefined);
    // Once claimed, loss of the exact connection is uncertain; never send or retry on another socket.
    if (pendingHandoff && !matchesStart()) return ok(undefined);
    if (!session) failure = notFound('会话不存在');
    else if (!failure && !readiness) {
      const hosted = await ensureHosted(deps, session, threadBound ? {threadDeliveryId:delivery.id} : {});
      if (!hosted.ok) failure = hosted.error;
    }
    if (!failure && session) {
      const sent = await deps.gateway.dispatch({ kind: 'prompt', sessionId, text: payload.text, parts: payload.parts, deliveryId: delivery.id, ...(payload.messageOrigin === undefined ? {} : { messageOrigin: payload.messageOrigin }), ...(startAttemptId === undefined ? {} : { startAttemptId }), ...(binding ? { dispatchAttemptId: binding.dispatchAttemptId } : {}), ...(turnModel ? { turnModel } : {}) });
      if (!sent.ok) failure = sent.error;
    }
    const now = deps.now();
    if (!failure) {
      // claimSend 已经把状态写成 sending、updatedAt 记成派发时间；这里不再写 delivered。
      // 只有持久化的、带同一个 deliveryId 的 ended 才能通过 finishSending 收掉它。
      return ok(undefined);
    }
    if (failure.deliveryDeferred && !pendingHandoff) {
      await requeueRefusedPromptClaimed(deps, sessionId, delivery.id, binding);
      return ok(undefined);
    }
    // Readiness-aware dispatch without an explicit unsent proof is uncertain: it may
    // already have reached the worker. Keep sending until exact ended/refusal evidence.
    if (readiness && startAttemptId !== undefined) return ok(undefined);
    const next = failure.code === 'unavailable'
      ? afterFailure(delivery, failure.message, now, deps.random)
      : { ...delivery, attempt: delivery.attempt + 1, state: 'undelivered' as const, nextAt: null, lastError: failure.message, updatedAt: now };
    await deps.deliveries.save(next);
    if (next.state === 'undelivered') {
      // 已经在 attemptDelivery 的会话队列里：再调 queue.run 会等自己（队列不可重入）。
      await recordEvent(deps, { sessionId, event: { kind: 'ended', outcome: 'failed', reason: `未送达：${failure.message}` } });
      return err(failure);
    }
    return ok(undefined);
  });
}

/** Only call after the gateway/worker has proved this exact prompt was never accepted. */
export async function requeueRefusedPrompt(deps: DeliveryDeps, sessionId: SessionId, deliveryId: string, proof?: Pick<TurnDispatchBinding, 'workerId' | 'startAttemptId' | 'dispatchAttemptId'>): Promise<boolean> {
  return deps.queue.run(sessionId, () => requeueRefusedPromptClaimed(deps, sessionId, deliveryId, proof));
}

async function requeueRefusedPromptClaimed(deps: DeliveryDeps, sessionId: SessionId, deliveryId: string, proof?: Pick<TurnDispatchBinding, 'workerId' | 'startAttemptId' | 'dispatchAttemptId'>): Promise<boolean> {
  const handoff = await handoffRecord(deps, sessionId);
  if (!handoff.ok || (handoff.value?.first?.delivery.id === deliveryId && !(await handoffFirstEnded(deps, handoff.value)))) return false;
  const current = await deps.deliveries.inFlight(sessionId);
  if (!current || current.sessionId !== sessionId || current.id !== deliveryId || await findDeliveryEnded(deps, current)) return false;
  const binding = await deps.deliveries.dispatchBinding(deliveryId);
  if (binding ? !proof || binding.workerId !== proof.workerId || binding.startAttemptId !== proof.startAttemptId || binding.dispatchAttemptId !== proof.dispatchAttemptId : !!proof) return false;
  if (binding && (await deps.sessions.byId(sessionId))?.workerId !== binding.workerId) return false;
  const fresh = await deps.deliveries.byId(deliveryId);
  if (!fresh || fresh.sessionId !== sessionId || fresh.state !== 'sending' || (await deps.deliveries.inFlight(sessionId))?.id !== deliveryId) return false;
  const now = deps.now();
  await deps.deliveries.save({ ...fresh, state: 'queued', nextAt: now + TURN_WAIT_MS, updatedAt: now });
  return true;
}

/**
 * 在 journal 里找这条送达自己的 ended。
 *
 * `eventsAfter(delivery.seq)` 只用于把搜索范围缩到这条 prompt 之后；真正判定必须
 * `deliveryId === delivery.id`。这样即使 A 的 ended 在 B 的 prompt 之后才落盘，
 * 也只能收掉 A，绝不会把 B 的 `sending` 放掉。
 */
export async function findDeliveryEnded(deps: Pick<Deps, 'sessions'> & Partial<Pick<Deps, 'deliveries'>>, delivery: Delivery): Promise<JournalEntry | null> {
  const sessionId = delivery.sessionId as SessionId;
  const binding = await deps.deliveries?.dispatchBinding(delivery.id);
  const after = await deps.sessions.eventsAfter(sessionId, (binding?.afterSeq ?? delivery.seq) as Seq);
  for (const entry of after) {
    if (entry.event.kind === 'ended' && entry.event.deliveryId === delivery.id && !isUnknownOutcomeEnded(entry.event)) return entry;
  }
  return null;
}

/**
 * 精确对账：这个会话的在途 `sending` 如果已经有带同一 `deliveryId` 的持久 ended，
 * 才调用 `finishSending` 收尾。返回是否真的收掉了一条。
 *
 * 只认持久化证据：状态变更、超时、断线、重启都不能代替 ended；没有 ended 时保持
 * `sending`（fail closed），后续消息继续排队。
 */
export async function reconcileInFlightDelivery(deps: DeliveryDeps, sessionId: SessionId): Promise<boolean> {
  const inFlight = await deps.deliveries.inFlight(sessionId);
  if (!inFlight) return false;
  if (!(await findDeliveryEnded(deps, inFlight))) return false;
  return deps.deliveries.finishSending(sessionId, inFlight.id, deps.now());
}

/**
 * 启动 / 恢复时的对账入口。逐个会话用 `inFlight` 精确查询，有匹配 ended 才收尾。
 * 这是唯一授权把**遗留** `sending` 收掉的兜底路径：live hooks 只认自己那条 ended 的
 * deliveryId，不能靠「当前 inFlight」猜身份。
 *
 * 正常回合结束由 ended 落盘后的 `releaseAfterTurn` 收尾；这个函数用于 hub 重启、
 * 或 journal 里已有 ended 但收尾入口没跑到的兜底。返回本次收掉的条数。
 */
export async function reconcileSendingDeliveries(deps: DeliveryDeps): Promise<number> {
  let cleared = 0;
  for (const session of await deps.sessions.listAll()) {
    if (await reconcileInFlightDelivery(deps, session.id)) cleared += 1;
  }
  return cleared;
}

/** 定时泵：每个会话只送最靠前那条到期的，严格按序。`due()` 已排除被 sending 挡住的队首。 */
export async function pumpDeliveries(deps: DeliveryDeps): Promise<number> {
  const due = await deps.deliveries.due(deps.now());
  for (const d of due) await attemptDelivery(deps, d).catch(() => undefined);
  return due.length;
}

/**
 * 回合结束：带 key 时先精确对账这条 `sending`（ended 已落盘才收掉），
 * 再把排在队首、等上一轮的那条马上送（不等下一次泵）。
 *
 * `wire-connectors` 的 delivery inbox 在 `ended` 之后调用它，所以正常路径不需要
 * 额外的定时扫描也能放行下一句。
 *
 * `expectedDeliveryId`：调用方知道是哪条 ended 触发的收尾（`event.deliveryId`）时传进来，
 * 就只收这一条；id 不匹配、没有对应 ended、或 `finishSending` 的 CAS 失败都完全不动作。
 *
 * 不带 key（旧协议 / 平台补写的 ended）时**不做任何对账**：拿「当前 inFlight」当身份，
 * 在 A 的 ended 迟到、或者旧收尾重放时会把已经换成 B 的在途误收掉。这里只负责放行
 * 队首那条 `queued`；持久 `sending` 还占着队首时 `pendingFor` 的头不是 queued，自然不放行。
 * 崩溃 / 升级前的遗留 `sending` 由启动时的 `reconcileSendingDeliveries` 显式对账。
 */
export async function releaseAfterTurn(deps: DeliveryDeps, sessionId: string, expectedDeliveryId?: string): Promise<boolean> {
  return (await releaseAfterTurnResult(deps, sessionId, expectedDeliveryId)).attempted;
}

/** Distinguish an exact CAS release from the legacy return value (head attempted). */
export async function releaseAfterTurnResult(deps: DeliveryDeps, sessionId: string, expectedDeliveryId?: string): Promise<{ released: boolean; attempted: boolean }> {
  let released = false;
  if (expectedDeliveryId !== undefined) {
    const inFlight = await deps.deliveries.inFlight(sessionId as SessionId);
    if (!inFlight || inFlight.id !== expectedDeliveryId) return { released: false, attempted: false };
    if (!(await findDeliveryEnded(deps, inFlight))) return { released: false, attempted: false };
    // 精确对账后仍由 finishSending 的 state='sending' CAS 兜底；收不掉就不放行下一句。
    if (!(await deps.deliveries.finishSending(sessionId as SessionId, inFlight.id, deps.now()))) return { released: false, attempted: false };
    released = true;
  }
  const head = (await deps.deliveries.pendingFor(sessionId))[0];
  if (!head || head.state !== 'queued') return { released, attempted: false };
  await attemptDelivery(deps, head);
  return { released, attempted: true };
}

/** 送出去多久还没进展，就认为这一轮可疑。独立于卡顿巡检，可用 `HUB_ORPHAN_TURN_MS` 覆盖。 */
export const ORPHAN_TURN_MS = 2 * 60_000;

/** 孤儿巡检自己写的诊断前缀；也用它认出「这个回合已经处理过」，避免每个周期重复动作。 */
export const ORPHAN_TURN_MARKER = ORPHAN_WARNING_MARKER;

/**
 * 解析 `HUB_ORPHAN_TURN_MS`：只接受正的安全整数毫秒。
 * 空值 / 非法值 / 0 / 负数 / 小数 / 超出安全整数都回落到默认 2 分钟——
 * 配置笔误不该把巡检变成死循环或直接关掉。以前用 `Math.floor`，`'0.1'` 会被压成 0，
 * 反而绕过了正数校验，这里一并修掉。
 */
export function resolveOrphanTurnMs(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === '') return ORPHAN_TURN_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return ORPHAN_TURN_MS;
  return value;
}

/**
 * Observe under the session queue, using the same evidence and durable warning as
 * the stall sweep. A session-only interrupt cannot fence the execution generation,
 * so even a hosted, exact sending delivery is warning-only.
 */
export async function recoverOrphanedTurns(
  deps: DeliveryDeps & Pick<Deps, 'hosting'>,
  now = deps.now(),
  orphanMs = ORPHAN_TURN_MS
): Promise<number> {
  const windowMs = Number.isSafeInteger(orphanMs) && orphanMs > 0 ? orphanMs : ORPHAN_TURN_MS;
  let actions = 0;
  for (const session of await deps.sessions.listAll()) {
    const acted = await deps.queue.run(session.id, async () => {
      const handoff = await handoffRecord(deps, session.id);
      if (!handoff.ok || (handoff.value && !(await handoffFirstEnded(deps, handoff.value)))) return false;
      const turn = await observeStallTurn(deps, session.id);
      // Orphan policy applies only to a dispatched delivery with no progress.
      if (!turn || !turn.dispatched || turn.noticed || turn.waiting || turn.hasProgress || now - turn.lastProgressAt < windowMs) return false;
      const minutes = Math.max(1, Math.round((now - turn.lastProgressAt) / 60_000));
      const text = `${STALL_WARNING_MARKER}：已经 ${minutes} 分钟没有新输出，回合状态需要核对。平台只提醒，不会自动中断，不会自动收尾。`;
      return (await recordEvent(deps, { sessionId: session.id, event: { kind: 'diagnostic', level: 'warn', text, stallTurn: turn.stallTurn } })).ok;
    });
    if (acted) actions += 1;
  }
  return actions;
}

/** 人点「立即重试」：只对未送达、或排队中的会话队首有效；重新给满 10 次。 */
export async function retryDeliveryNow(deps: DeliveryDeps, id: string): Promise<Result<void, DomainError>> {
  const d = await deps.deliveries.byId(id);
  if (!d) return err(notFound('没有这条待送达的消息'));
  const sessionId = d.sessionId as SessionId;
  return deps.queue.run(sessionId, async () => {
    const current = await deps.deliveries.byId(id);
    if (!current || (current.state !== 'undelivered' && current.state !== 'queued')) return err(notFound('没有这条待送达的消息'));
    const head = (await deps.deliveries.pendingFor(sessionId))[0];
    if (head?.id !== id) return err({ code: 'conflict', message: '前面还有消息没送达，先处理前面的' });
    const handoff = await handoffRecord(deps, sessionId);
    if (!handoff.ok) return handoff;
    if (handoff.value && !(await handoffFirstEnded(deps, handoff.value))) return err({ code: 'conflict', message: '交接首条消息尚未完成，不能手动重试' });
    // Do not clear/start anything while an older turn is still uncertain.
    if (!(await turnInProgress(deps, sessionId))) {
      const session = await deps.sessions.byId(sessionId);
      if (deps.gateway.sessionStartReadiness?.(sessionId, session?.workerId).state === 'failed') {
        deps.gateway.retrySessionStart?.(sessionId, session?.workerId);
      }
    }
    return attemptClaimed(deps, { ...current, attempt: 0 });
  });
}

/** 人点「撤回」：不再送；journal 里那句话保留，另记一条说明。 */
export async function cancelDelivery(deps: DeliveryDeps, id: string): Promise<Result<void, DomainError>> {
  const first = await deps.deliveries.byId(id);
  if (!first) return err(notFound('没有这条待送达的消息'));
  const sessionId = first.sessionId as SessionId;
  // 读 → 判断 → 写 与派发认领共用同一条会话队列：否则这里刚读到 queued，那边已经
  // claimSend 成 sending，这次 save 会把 durable sending 覆盖成 cancelled——
  // 运行时还在跑，通道记录却没了。队列内重读一次，认领先到就直接拒绝撤回。
  return deps.queue.run(sessionId, async (): Promise<Result<void, DomainError>> => {
    const d = await deps.deliveries.byId(id);
    if (!d || (d.state !== 'undelivered' && d.state !== 'queued')) return err(notFound('没有这条待送达的消息'));
    const handoff = await handoffRecord(deps, sessionId);
    if (!handoff.ok) return handoff;
    if (handoff.value?.first?.delivery.id === id && !(await handoffFirstEnded(deps, handoff.value))) return err({ code: 'conflict', message: '交接首条消息尚未完成，不能撤回' });
    await deps.deliveries.save({ ...d, state: 'cancelled', nextAt: null, updatedAt: deps.now() });
    await recordEvent(deps, { sessionId, event: { kind: 'diagnostic', level: 'info', text: `已撤回第 ${d.seq} 步那条未送达的消息` } });
    // 提问会把会话置成 running（见 applyEvent）；撤回最后一条待送达的消息后，
    // 这一轮已经没有下文了，不能让它一直显示「正在回复」、也挡住删除与收起。
    // 但只有「真的没有任何在途回合」才降级：journal 里还有一轮已送出却没 ended 的 prompt
    // （定时触发或人上一句还在跑）就继续 running。不能用 `hosting.has`——派生的会话一建好
    // 就登记了托管，那样永远降不了级。
    // `pendingFor` 含 sending；sending 是「已经交给运行时、还没进 journal」的在途回合，
    // 不能只因为队列里没有 queued 就降级（`turnInProgress` 会跳过 sending 的 prompt）。
    const queued = (await deps.deliveries.pendingFor(sessionId)).filter((row) => row.state !== 'sending');
    if (queued.length === 0 && !(await turnInProgress(deps, sessionId))) {
      const session = await deps.sessions.byId(sessionId);
      if (session && (await deps.sessions.markInterrupted(sessionId, deps.now()))) {
        deps.stream.publish({ sessionId, seq: session.lastSeq, event: null, status: 'interrupted' });
      }
    }
    return ok(undefined);
  });
}

/** 还排在后面、一次都没送过的 prompt：输入框上方那一摞能改、能删、能插队的就是这些。 */
function editableQueued(d: Delivery | null): d is Delivery {
  return d !== null && d.kind === 'prompt' && d.state === 'queued' && d.attempt === 0;
}

/**
 * 改一条还在排队的消息（设计 01）：原位替换。
 *
 * journal 只追加，所以不是改旧 prompt 事件，而是在会话队列里一次做完：
 * 旧送达记成 cancelled、追加一条新 prompt（作者、附件沿用旧的）、新送达沿用旧的 createdAt / nextAt，
 * 队列按 createdAt、seq 排序，所以位置不变。和认领共用会话队列：已经被认领（sending）或送过的返回 409。
 * 附件不在这里改；Bot / 跨会话转来的消息（带 messageOrigin）不能改。
 */
export async function editQueuedDelivery(
  deps: DeliveryDeps,
  id: string,
  text: string
): Promise<Result<{ readonly deliveryId: string; readonly seq: number }, DomainError>> {
  const first = await deps.deliveries.byId(id);
  if (!first || first.kind !== 'prompt') return err(notFound('没有这条排队的消息'));
  const sessionId = first.sessionId as SessionId;
  const edited = await deps.queue.run(sessionId, async (): Promise<Result<{ readonly deliveryId: string; readonly seq: number }, DomainError>> => {
    const d = await deps.deliveries.byId(id);
    if (!editableQueued(d)) return err({ code: 'conflict', message: '已经发出去了，不能再改' });
    const payload = d.payload as PromptPayload;
    if (payload.messageOrigin) return err({ code: 'conflict', message: '这条消息不能修改' });
    if (payload.modelSelection) return err({ code: 'conflict', message: '绑定模型的消息不能修改，请撤回后重新发送' });
    const handoff = await handoffRecord(deps, sessionId);
    if (!handoff.ok) return handoff;
    if (handoff.value?.first?.delivery.id === id) return err({ code: 'conflict', message: '交接首条消息不能修改' });
    const old = (await deps.sessions.eventsAfter(sessionId, (d.seq - 1) as Seq)).find((entry) => entry.seq === d.seq);
    if (!old || old.event.kind !== 'prompt') return err(notFound('没有这条排队的消息'));
    const attachments = old.event.attachments ?? [];
    if (text.trim() === '' && attachments.length === 0) return err(invalid('消息不能为空'));
    const inFlight = await deps.deliveries.inFlight(sessionId);
    const preserveInterrupted = inFlight != null && !(await findDeliveryEnded(deps, inFlight));
    const { clientMessageId: _drop, queuedBehindInterrupted: _q, ...kept } = old.event as typeof old.event & { queuedBehindInterrupted?: true };
    const logged = await recordEvent(deps, { sessionId, preserveInterrupted, event: { ...kept, kind: 'prompt', text } });
    if (!logged.ok) return logged;
    // 发给 agent 的正文 = 当时垫的前缀（连接说明等）+ 人说的话；只换后半段。
    const oldText = old.event.text;
    const prefix = oldText === ''
      ? (payload.text === '' ? '' : `${payload.text}\n\n`)
      : payload.text.endsWith(oldText) ? payload.text.slice(0, payload.text.length - oldText.length) : '';
    const now = deps.now();
    await deps.deliveries.save({ ...d, state: 'cancelled', nextAt: null, updatedAt: now });
    const next: Delivery = {
      ...d, id: `dlv_${globalThis.crypto.randomUUID()}`, seq: logged.value.lastSeq,
      payload: { ...payload, text: `${prefix}${text}` }, lastError: null, updatedAt: now
    };
    // 同一毫秒排进来的后几条按 seq 排在旧的后面，新 seq 会越过它们：把它们往后挪 1ms，保住原顺序。
    for (const later of await deps.deliveries.pendingFor(sessionId)) {
      if (later.id !== d.id && later.createdAt === d.createdAt && later.seq > d.seq) await deps.deliveries.save({ ...later, createdAt: later.createdAt + 1 });
    }
    await deps.deliveries.save(next);
    return ok({ deliveryId: next.id, seq: next.seq });
  });
  // 放行方可能在替换前读到了旧队首、认领落空：新的这条成了队首且没有在途时补一次派发，不必等定时泵。
  if (edited.ok && (await deps.deliveries.inFlight(sessionId)) === null) {
    const head = (await deps.deliveries.pendingFor(sessionId))[0];
    if (head?.id === edited.value.deliveryId && head.state === 'queued') void attemptDelivery(deps, head).catch(() => undefined);
  }
  return edited;
}

/**
 * 「中断并发送」（设计 01）：只给排队队首用。ACP 不能往进行中的回合里追加，
 * 所以语义是：确认它是等待中的第一条，然后中断正在跑的回合；回合收尾后由现有送达循环把它发出去。
 * 空闲时不发中断（返回 interrupted=false），队列自己会送。
 */
export async function promoteQueuedDelivery(
  deps: DeliveryDeps & { readonly interrupt: (sessionId: SessionId) => Promise<Result<void, DomainError>> },
  id: string
): Promise<Result<{ readonly interrupted: boolean }, DomainError>> {
  const first = await deps.deliveries.byId(id);
  if (!first || first.kind !== 'prompt') return err(notFound('没有这条排队的消息'));
  const sessionId = first.sessionId as SessionId;
  const checked = await deps.queue.run(sessionId, async (): Promise<Result<boolean, DomainError>> => {
    const d = await deps.deliveries.byId(id);
    if (!editableQueued(d)) return err({ code: 'conflict', message: '已经发出去了' });
    const waiting = (await deps.deliveries.pendingFor(sessionId)).filter((row) => row.state !== 'sending');
    if (waiting[0]?.id !== id) return err({ code: 'conflict', message: '前面还有排队的消息，先处理前面的' });
    return ok(await turnInProgress(deps, sessionId));
  });
  if (!checked.ok) return checked;
  if (!checked.value) return ok({ interrupted: false });
  const stopped = await deps.interrupt(sessionId);
  return stopped.ok ? ok({ interrupted: true }) : stopped;
}
