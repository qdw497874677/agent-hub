import { createHash, randomUUID } from 'node:crypto';
import type { ServerToWorker, SessionEventDto } from '@agent-hub/contract';
import { RpcFailure, assetsFetch, assetsSync, branchAgentSessionRefSchema, modelResumeInspect, modelResumePrepare, providerTest, providerLimitsRead, sessionStartModelCurrentSchema, sessionStartReadyOptionsSchema, turnApprovalInspect, threadSteerInspect, threadSteerWrite } from '@agent-hub/contract';
import { teamThreadEnvironmentDigest } from '../team-thread-environment.ts';
import { allowsFor, asSessionId, asTaskId, isUnknownOutcomeEnded, withExecutableArg } from '@agent-hub/domain';
import type { RuntimeSession, SessionEvent, StartSpec } from '@agent-hub/domain';
import { authHeaders } from '../provider-proxy.ts';
import { createMcpEndpoint, type McpEndpoint } from '../mcp-endpoint.ts';
import { closeTerminals } from './channels.ts';
import { denial, message, upstreamUrl, type LinkCtx, type SessionCommand } from './ctx.ts';
import type { Transport } from './transport.ts';

/**
 * 可选能力：ACP 适配器的会话能再 `session/load` 重放一遍历史。
 * node-gateway 不 import 具体 adapter，按结构判断，没有就当作不支持（其他 runtime 不受影响）。
 */
interface ResyncEntryLike {
  readonly key: string;
  readonly event: SessionEvent;
}
interface ResyncCapable {
  resync?(): Promise<readonly ResyncEntryLike[]>;
  /** 还没结束的后台子代理数量；0 就不用再拉。 */
  pendingSubagents?(): number;
}

export interface Sessions {
  /** 本机 MCP 入口（relay / 资产都经它进 hub）。 */
  readonly mcpEndpoint: McpEndpoint;
  /** 一条会话指令：`start_session` 与它的后续帧按会话串行。 */
  run(command: SessionCommand): Promise<void>;
  captureHello(): void;
  refuse(command: Extract<ServerToWorker, { kind: 'start_session' | 'prompt' }>): boolean;
  /** 清掉这条会话的活动记录与计时器（进程已经交出去 / 已经收掉）。 */
  forget(sessionId: string): void;
  /** 链路关闭：停计时器与补洞循环，dispose 所有会话，清空视图。 */
  closeAll(): Promise<void>;
}

export function installSessions(ctx: LinkCtx, transport: Transport): Sessions {
  const options = ctx.options;
  const channel = transport.channel;
  const send = transport.send;
  const { sessions, workspaces, sessionAgents, sessionProviders, lastActivity, idleTimers, prompting, pinnedSessions, starting, seenDeliveries } = ctx;
  /** 保活参数（ADR：回合结束 ≠ 进程结束）。 */
  const SESSION_IDLE_MS = options.sessionIdleMs ?? 900_000;
  const KEEPALIVE_MAX = options.keepAliveMax ?? 8;
  const PIN_MAX = options.pinMax ?? 16;
  /**
   * 每条活进程启动时的「工具授权 / MCP 接线」指纹（sha256 摘要，只比相等，不落原始令牌）。
   * hub 重新托管同一会话时可能换了 bearer 或 MCP 清单：接线不同就必须重建进程，
   * 否则 ACP 会留着启动时的旧 URL / 旧令牌继续跑。
   */
  const startupWiring = new Map<string, string>();
  type StartCommand = Extract<ServerToWorker, { kind: 'start_session' }>;
  type Generation = { token: string; sessionId: string; agentId: string; startAttemptId?: string; origin?: object; session?: RuntimeSession; ready: boolean; reused?: boolean; operationEpoch?: number; teamThreadEnvironmentDigest?: string };
  // A start fences immediately, not when its serialized work eventually begins.
  const generations = new Map<string, Generation>();
  const activePrompts = new Map<string, number>();
  // Active attempts cannot age out of the bounded recent-delivery cache.
  const activeDeliveries = new Set<string>();
  const receiptPrompts = new WeakMap<RuntimeSession, Map<string, { sessionId: string; startAttemptId: string; dispatchAttemptId: string; deliveryId: string }>>();
  // Hold the model fence until a definitive terminal receipt, not merely until
  // prompt() returns (some runtimes return before the turn completes).
  const turnModelFences = new Map<string, { session: RuntimeSession; deliveryId: string }>();
  const completedReceipts = new Set<string>();
  const taggedSessions = new WeakSet<RuntimeSession>();
  const optionTails = new Map<string, Promise<void>>();
  const otherOperations = new Map<string, number>();
  const promptEntries = new Map<string, number>();
  const helloWitness = new Map<string, { socket: NonNullable<LinkCtx['socket']>; token: string }>();
  const deferredIdle = new Set<string>();
  type Reservation = { socket: NonNullable<LinkCtx['socket']>; attemptId: string; agentId: string; workspaceRoot: string; ref: string; model: string; session: RuntimeSession | null; expectedLiveModelResume?: { generation: string; model: string } | { absent: true }; expires: number; cutover: boolean; cutting: boolean; timer: NodeJS.Timeout; onClose: () => void };
  const reservations = new Map<string, Reservation>();
  const releaseReservation = (id: string, reservation: Reservation): void => {
    if (reservations.get(id) !== reservation || reservation.cutting) return;
    clearTimeout(reservation.timer);
    reservation.socket.off('close', reservation.onClose);
    reservations.delete(id);
    if (deferredIdle.delete(id) && sessions.has(id)) touch(id);
  };
  const reservationOf = (id: string): Reservation | undefined => {
    const reservation = reservations.get(id);
    if (reservation && !reservation.cutting && (reservation.expires <= Date.now() || ctx.socket !== reservation.socket || reservation.socket.readyState !== 1)) {
      releaseReservation(id, reservation);
      return undefined;
    }
    return reservation;
  };
  const reservationMatches = (reservation: Reservation, command: StartCommand): boolean =>
    reservation.attemptId === command.startAttemptId && reservation.agentId === command.agentId
    && reservation.workspaceRoot === command.workspaceRoot && reservation.ref === command.resume?.agentSessionRef
    && reservation.model === command.options.model;
  // A bounded dedup cache alone cannot prove a delivery was never attempted
  // after eviction. A monotone Bloom filter may conservatively suppress a
  // refusal on a false positive, but never emits false negative evidence.
  const attemptedBits = new Uint8Array(1 << 20);
  // Conservative tombstones keep late legacy commands from emitting a bare
  // gone after a managed generation is removed. False positives only suppress
  // an ordinary missing-session status; they never authorize a prompt.
  const managedBits = new Uint8Array(1 << 17);
  function managed(sessionId: string, record = false): boolean {
    const hash = createHash('sha256').update(sessionId).digest();
    let present = true;
    for (let i = 0; i < 4; i++) {
      const bit = hash.readUInt32BE(i * 4) % (managedBits.length * 8);
      const index = bit >>> 3, mask = 1 << (bit & 7);
      if (!(managedBits[index]! & mask)) present = false;
      if (record) managedBits[index]! |= mask;
    }
    return present;
  }
  function attempted(deliveryId: string, record = false): boolean {
    const hash = createHash('sha256').update(deliveryId).digest();
    let present = true;
    for (let i = 0; i < 4; i++) {
      const bit = hash.readUInt32BE(i * 4) % (attemptedBits.length * 8);
      const index = bit >>> 3;
      const mask = 1 << (bit & 7);
      if (!(attemptedBits[index]! & mask)) present = false;
      if (record) attemptedBits[index]! |= mask;
    }
    return present;
  }
  function refusePrompt(command: Extract<ServerToWorker, { kind: 'prompt' }>): void {
    if (command.startAttemptId === undefined || !command.deliveryId || attempted(command.deliveryId)) return;
    if (command.dispatchAttemptId !== undefined) {
      // A durable reservation proves the delivery may have crossed the adapter
      // boundary, even if this process has no in-memory attempt history.
      try { if (!ctx.turnOutbox || ctx.turnOutbox.hasDelivery(command.deliveryId)) return; }
      catch (error) { options.onLog?.(`turn receipt refusal check failed: ${message(error)}`); return; }
    }
    transport.sendOnOrigin(command, { type: 'prompt_start_refused', sessionId: command.sessionId, startAttemptId: command.startAttemptId, deliveryId: command.deliveryId, ...(command.dispatchAttemptId ? { dispatchAttemptId: command.dispatchAttemptId } : {}) });
  }
  const closeTails = new Map<string, Promise<void>>();
  function closeOwnedTerminals(sessionId: string): Promise<void> {
    const previous = closeTails.get(sessionId);
    const work = previous ? previous.catch(() => undefined).then(() => closeTerminals(ctx, sessionId)) : closeTerminals(ctx, sessionId);
    const tail = work.catch(() => undefined);
    closeTails.set(sessionId, tail);
    void tail.then(() => { if (closeTails.get(sessionId) === tail) closeTails.delete(sessionId); });
    return work;
  }
  const keyed = (command: StartCommand): boolean => command.startAttemptId !== undefined;
  const managedGeneration = (generation: Generation): boolean => generation.startAttemptId !== undefined;
  function newGeneration(command: StartCommand): Generation {
    if (keyed(command)) managed(command.sessionId, true);
    return { token: randomUUID(), sessionId: command.sessionId, agentId: command.agentId, startAttemptId: command.startAttemptId, ...(keyed(command) ? { origin: transport.originOf(command) } : {}), ready: false };
  }
  type ReadyProof = { agentSessionRef?: string; options?: ReturnType<typeof sessionStartReadyOptionsSchema.parse>; modelResume?: string };
  function readyProof(session: RuntimeSession): ReadyProof {
    let agentSessionRef: string | undefined;
    let readyOptions: ReadyProof['options'];
    try {
      const ref = branchAgentSessionRefSchema.safeParse(session.nativeSessionRef?.());
      if (ref.success) agentSessionRef = ref.data;
    } catch { /* Missing or broken accessor is unknown, not proof. */ }
    try {
      const snapshot: unknown = session.options();
      const parsed = sessionStartReadyOptionsSchema.safeParse(snapshot);
      if (parsed.success) readyOptions = parsed.data;
      if (Array.isArray(snapshot)) {
        const models = snapshot.filter((option: unknown) => option !== null && typeof option === 'object' && 'id' in option && option.id === 'model');
        const model = models[0] as { kind?: unknown; category?: unknown; current?: unknown } | undefined;
        if (models.length === 1 && model?.kind === 'select' && model.category === 'model'
          && typeof model.current === 'string' && model.current.length <= 2048) {
          return { agentSessionRef, options: readyOptions, modelResume: model.current };
        }
      }
    } catch { /* Omit invalid or unavailable snapshots. */ }
    return { agentSessionRef, options: readyOptions };
  }
  function result(generation: Generation, state: 'ready' | 'failed' | 'ended', reason?: 'runtime' | 'configuration', proof?: ReadyProof): void {
    const { sessionId, startAttemptId, origin } = generation;
    if (startAttemptId === undefined || !origin) return;
    if (state === 'ready') {
      const session = generation.session;
      if (!session || !generation.ready || generations.get(sessionId) !== generation || sessions.get(sessionId) !== session) return;
      const { agentSessionRef, options: readyOptions, modelResume } = proof ?? readyProof(session);
      let modelCurrent: string | null | undefined = generation.agentId === 'opencode' ? null : undefined;
      if (generation.agentId === 'opencode' && agentSessionRef !== undefined) {
        try {
          const reported = (session as RuntimeSession & { reportedModelCurrent?(): unknown }).reportedModelCurrent?.();
          const parsed = sessionStartModelCurrentSchema.safeParse(reported);
          if (parsed.success) modelCurrent = parsed.data;
        } catch { /* Optional evidence must not prevent readiness. */ }
      }
      // Accessors can invoke arbitrary runtime code; recheck ownership before reporting.
      if (!generation.ready || generations.get(sessionId) !== generation || sessions.get(sessionId) !== session) return;
      transport.sendOnOrigin(origin, { type: 'session_start_result', sessionId, startAttemptId, state, ...(agentSessionRef === undefined ? {} : { agentSessionRef }), ...(readyOptions === undefined ? {} : { options: readyOptions }), ...(proof && modelResume !== undefined ? { modelResume } : {}), ...(modelCurrent === undefined ? {} : { modelCurrent }), ...(reason ? { reason } : {}) });
      return;
    }
    transport.sendOnOrigin(origin, { type: 'session_start_result', sessionId, startAttemptId, state, ...(reason ? { reason } : {}) });
  }
  function ended(sessionId: string, session: RuntimeSession, reason?: string): void {
    const generation = generations.get(sessionId);
    if (generation && managedGeneration(generation)) {
      if (generation.ready && generation.session === session) {
        generation.ready = false;
        result(generation, 'ended');
        generations.delete(sessionId);
      } else if (!generation.ready && !starting.has(sessionId)) {
        generations.delete(sessionId);
      }
    } else if ((!generation && !managed(sessionId)) || (generation && generation.session === session)) {
      send({ type: 'status', sessionId, status: 'ended', ...(reason ? { reason } : {}) });
      if (generation) generations.delete(sessionId);
    }
  }

  channel.handle(assetsSync, async ({ entries, retain, sessions: liveSessions }) => {
    if (!options.assets) throw new RpcFailure('unsupported', '这台 Worker 不支持资产同步');
    const fetchBlobs = async (hashes: readonly string[]) => {
      const got = await channel.request(assetsFetch, { hashes: [...hashes] }, { timeoutMs: 120_000 });
      if (!got.ok) throw new Error(`取资产内容失败：${got.error.message}`);
      return got.value.blobs;
    };
    try {
      // sessions（协议 v7）：hub 报上来还活着的会话；一并重建视图、清掉孤儿视图（#226 P4）。
      // 旧 hub 不发 = 不动视图，会话启动时仍会自己按 start_session 的清单建/刷。
      const report = await options.assets.sync(entries, fetchBlobs, retain, liveSessions);
      const viewCount = Object.keys(report.views).length;
      options.onLog?.(
        `资产已同步：${entries.length} 项 → ${report.root}${viewCount > 0 ? `（${viewCount} 个会话视图）` : ''}`
      );
      return report;
    } catch (error) {
      throw new RpcFailure('failed', error instanceof Error ? error.message : String(error));
    }
  });
  /** agent 连的本机 MCP 入口：薄适配器，只把 JSON-RPC 经通道交给 hub。 */
  const mcpEndpoint = createMcpEndpoint(channel);
  channel.handle(providerTest, async ({ protocol, baseUrl, apiKey }) => {
    const target = upstreamUrl(ctx, baseUrl).replace(/\/+$/, '') + '/models';
    // 失败片段不回传密钥：照 hub 侧 probeModelsDirect 的方式先把密钥替换掉再截断。
    const scrub = (text: string): string => (apiKey ? text.split(apiKey).join('***') : text).replace(/\s+/g, ' ').slice(0, 200);
    try {
      const response = await fetch(target, { headers: { ...authHeaders(protocol, apiKey), accept: 'application/json', ...(protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}) }, signal: AbortSignal.timeout(20_000) });
      const text = await response.text();
      let models: string[] = [];
      try {
        const body = JSON.parse(text) as { data?: { id?: unknown }[] };
        models = (body.data ?? []).flatMap((item) => (typeof item.id === 'string' ? [item.id] : [])).slice(0, 500);
      } catch {
        // 不是 JSON：只报状态
      }
      const message = response.ok ? `通了：${models.length} 个模型` : `HTTP ${response.status}${text ? '：' + scrub(text) : ''}`;
      return { ok: response.ok, status: response.status, message, models };
    } catch (failure) {
      const reason = failure instanceof Error ? (failure.name === 'TimeoutError' ? '超时' : failure.message) : String(failure);
      return { ok: false, status: 0, message: `连不上：${scrub(reason)}`, models: [] };
    }
  });

  /**
   * 后台子代理的补洞循环。
   *
   * opencode 在后台子代理还在跑时也会给 `session/prompt` 回 end_turn，之后它的 ACP 适配器
   * 不再推任何 `session/update`；子代理完成时注入的总结只有再 `session/load`（重放历史）
   * 才看得到。ACP 没有 history 接口，所以只能周期性重放——每轮把重放里**新**的事件按
   * 稳定指纹去重后照常发给 hub（hub 那边 ingest 会落盘 + 发帧）。
   */
  const RESYNC_INTERVAL_MS = options.resyncIntervalMs ?? 5_000;
  /**
   * 空闲轮次指数退避的上限。以前是「连续 12 轮没新东西就彻底停」，但 opencode 的重放里
   * 不一定带子代理终态：子代理其实还在跑，停拉之后它的总结就永远收不到。现在只要
   * `pendingSubagents() > 0` 就继续，只是把间隔翻倍到封顶，既不放弃也不空转。
   */
  const RESYNC_MAX_INTERVAL_MS = Math.max(RESYNC_INTERVAL_MS, options.resyncMaxIntervalMs ?? 60_000);
  const resyncLoops = new Map<
    string,
    {
      cancelled: boolean;
      timer: NodeJS.Timeout | null;
      /** 在途的 resync：发新 prompt 前要等它落地，session/load 不能和 session/prompt 并发。 */
      inFlight: Promise<void> | null;
      /** 当前调度间隔（毫秒）；空闲轮次把它翻倍。 */
      interval: number;
      /** 已经发出去的重放事件指纹（重放会带整段历史）。 */
      readonly seen: Set<string>;
    }
  >();

  function pendingSubagents(session: RuntimeSession): number {
    try {
      return (session as RuntimeSession & ResyncCapable).pendingSubagents?.() ?? 0;
    } catch {
      return 0;
    }
  }

  function stopResync(sessionId: string): void {
    const loop = resyncLoops.get(sessionId);
    if (!loop) return;
    loop.cancelled = true;
    if (loop.timer) {
      clearTimeout(loop.timer);
      loop.timer = null;
    }
    resyncLoops.delete(sessionId);
  }

  /** 用户又说话了：先停拉取，并等在途的 session/load 结束，再发 prompt。 */
  async function pauseResync(sessionId: string): Promise<void> {
    const loop = resyncLoops.get(sessionId);
    stopResync(sessionId);
    if (loop?.inFlight) await loop.inFlight.catch(() => undefined);
  }

  function startResync(sessionId: string, session: RuntimeSession): void {
    if (resyncLoops.has(sessionId)) return;
    const probe = session as RuntimeSession & ResyncCapable;
    if (typeof probe.resync !== 'function') return;
    const loop = {
      cancelled: false,
      timer: null as NodeJS.Timeout | null,
      inFlight: null as Promise<void> | null,
      interval: RESYNC_INTERVAL_MS,
      seen: new Set<string>()
    };
    resyncLoops.set(sessionId, loop);

    const schedule = (): void => {
      loop.timer = setTimeout(() => {
        loop.timer = null;
        void tick();
      }, loop.interval);
      loop.timer.unref?.();
    };

    /** 后台子代理都收尾了：停轮询（日志留着，方便对着 `还在等 N 个子代理` 看它是什么时候停的）。 */
    const finish = (): void => {
      options.onLog?.(`会话 ${sessionId} 子代理都结束了，停止重放`);
      stopResync(sessionId);
    };

    const tick = async (): Promise<void> => {
      // 会话被回收 / 被同 id 的新 start 顶替：立刻停，别调已 dispose 的进程。
      if (loop.cancelled || sessions.get(sessionId) !== session) {
        stopResync(sessionId);
        return;
      }
      if (pendingSubagents(session) === 0) {
        finish();
        return;
      }
      const run = (async () => {
        const entries = await probe.resync!();
        if (loop.cancelled || sessions.get(sessionId) !== session) return;
        const fresh = entries.filter((entry) => !loop.seen.has(entry.key));
        for (const entry of fresh) loop.seen.add(entry.key);
        if (fresh.length === 0) {
          // 重放里没新东西：子代理还在跑（pendingSubagents 还没归零），但别每 5 秒
          // `session/load` 一次——间隔翻倍到 60 秒封顶，一直等它报终态。
          loop.interval = Math.min(loop.interval * 2, RESYNC_MAX_INTERVAL_MS);
          const waiting = pendingSubagents(session);
          options.onLog?.(
            `会话 ${sessionId} 还在等 ${waiting} 个子代理，间隔 ${(loop.interval / 1000).toFixed(1)}s 后重放`
          );
          return;
        }
        loop.interval = RESYNC_INTERVAL_MS;
        options.onLog?.(`会话 ${sessionId} 补拉到 ${fresh.length} 条后台子代理输出`);
        for (const entry of fresh) {
          const enriched = await withBytes(sessionId, entry.event);
          send({ type: 'event', sessionId, event: enriched as SessionEventDto });
        }
      })();
      loop.inFlight = run;
      try {
        await run;
      } catch (error) {
        // session/load 也可能因为 agent 正忙而失败：记一行，下一轮再试。
        // 已经被取消（会话回收 / 用户发新 prompt）就不要报噪声了。
        if (!loop.cancelled) options.onLog?.(`会话 ${sessionId} 拉取后台子代理输出失败：${message(error)}`);
      } finally {
        if (loop.inFlight === run) loop.inFlight = null;
      }
      if (loop.cancelled || sessions.get(sessionId) !== session) return;
      if (pendingSubagents(session) === 0) {
        finish();
        return;
      }
      schedule();
    };

    schedule();
  }

  /** 上传的附件由 hub 随 prompt 发来（base64），在 agent 读它之前落进这台机器的项目目录。 */
  async function persistParts(parts: Extract<ServerToWorker, { kind: 'prompt' }>['parts']): Promise<void> {
    for (const part of parts) {
      if (part.kind === 'mention') continue;
      if (!part.path.includes('/.agent-hub/attachments/')) throw new Error(`附件路径不对：${part.path}`);
      if (!options.files) throw new Error('这台 Worker 不支持接收附件');
      await options.files.writeFile(part.path, new Uint8Array(Buffer.from(part.data, 'base64')));
    }
  }

  /**
   * 保活（回合结束 ≠ 进程结束）：每个事件 / 每句 prompt 都算一次活动，重置空闲计时。
   * 到点由 `retire` 收掉进程并报 `status:'ended'`。
   */
  function touch(sessionId: string): void {
    lastActivity.set(sessionId, Date.now());
    const existing = idleTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    idleTimers.delete(sessionId);
    // 正在跑一轮：这期间不算空闲（prompt 收尾时会重新起算）
    if (prompting.has(sessionId)) return;
    // 常驻：用户明确要它一直留着，不按空闲收（仍会随 Worker 重启/退出消失）。
    if (pinnedSessions.has(sessionId)) return;
    if (!(SESSION_IDLE_MS > 0) || !sessions.has(sessionId)) return;
    const timer = setTimeout(() => {
      if (idleTimers.get(sessionId) !== timer) return;
      idleTimers.delete(sessionId);
      if (reservationOf(sessionId)) { deferredIdle.add(sessionId); return; }
      void retire(sessionId, `${Math.round(SESSION_IDLE_MS / 1000)} 秒没有活动`);
    }, SESSION_IDLE_MS);
    timer.unref?.();
    idleTimers.set(sessionId, timer);
  }

  /** 清掉这条会话的活动记录与计时器（进程已经交出去 / 已经收掉）。 */
  function forget(sessionId: string): void {
    turnModelFences.delete(sessionId);
    helloWitness.delete(sessionId);
    deferredIdle.delete(sessionId);
    const timer = idleTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    idleTimers.delete(sessionId);
    lastActivity.delete(sessionId);
    pinnedSessions.delete(sessionId);
    sessionAgents.delete(sessionId);
    sessionProviders.delete(sessionId);
    startupWiring.delete(sessionId);
    // 会话没了就别再 session/load 了（也顺带避免调已 dispose 的进程）。
    stopResync(sessionId);
  }

  /**
   * 真正收掉一条会话的进程：先把它从 `sessions` 里摘掉，事件循环的 finally 看到「已经不是它」
   * 就不会再报一遍 ended；然后关终端 / 关 provider 中转 / 报 `status:'ended'` / dispose。
   */
  async function retire(sessionId: string, reason: string): Promise<void> {
    if (reservationOf(sessionId)) return;
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    workspaces.delete(sessionId);
    forget(sessionId);
    ended(sessionId, session, reason);
    ctx.providerRelay.close(sessionId);
    await closeOwnedTerminals(sessionId);
    options.onLog?.(`会话 ${sessionId} 回收：${reason}`);
    await session.dispose().catch(() => undefined);
  }

  const inspectionBusy = (id: string, session?: RuntimeSession, ignoreReservation = false): boolean => {
    // Inspection must not expire a lease or touch idle state; conservatively report busy.
    if ((!ignoreReservation && reservations.has(id)) || starting.has(id) || prompting.has(id) || promptEntries.has(id) || optionTails.has(id)
      || otherOperations.has(id) || resyncLoops.has(id)) return true;
    try { return !!session && ((session as RuntimeSession & ResyncCapable).pendingSubagents?.() ?? 0) !== 0; }
    catch { return true; }
  };
  function inspectLive(id: string, socket: NonNullable<LinkCtx['socket']>, workspaceRoot: string, ref: string, model: string, ignoreReservation = false):
    { state: 'matched'; generation: string } | { state: 'absent' | 'busy' | 'unverified' | 'mismatch' } {
    const session = sessions.get(id);
    if (inspectionBusy(id, session, ignoreReservation)) return { state: 'busy' };
    if (!session) return { state: 'absent' };
    const generation = generations.get(id), witness = helloWitness.get(id);
    if (!generation?.ready || !generation.startAttemptId || generation.session !== session || generation.agentId !== 'opencode'
      || witness?.socket !== socket || witness.token !== generation.token) return { state: 'unverified' };
    try {
      const native = branchAgentSessionRefSchema.safeParse(session.nativeSessionRef?.());
      const current = sessionStartModelCurrentSchema.safeParse((session as RuntimeSession & { reportedModelCurrent?(): unknown }).reportedModelCurrent?.());
      if (!native.success || !current.success || current.data === null) return { state: 'unverified' };
      if (generation.ready !== true || generation.session !== session || helloWitness.get(id) !== witness
        || inspectionBusy(id, session, ignoreReservation) || sessions.get(id) !== session || generations.get(id) !== generation || ctx.socket !== socket || socket.readyState !== 1)
        return { state: 'busy' };
      if (native.data !== ref || workspaces.get(id) !== workspaceRoot || sessionAgents.get(id) !== 'opencode') return { state: 'unverified' };
      if (current.data !== model) return { state: 'mismatch' };
      return { state: 'matched', generation: generation.token };
    } catch { return { state: 'unverified' }; }
  }
  channel.handle(modelResumeInspect, async (input, { signal }) => {
    const socket = ctx.socket;
    if (!socket || socket.readyState !== 1 || signal.aborted || !branchAgentSessionRefSchema.safeParse(input.agentSessionRef).success
      || !sessionStartModelCurrentSchema.safeParse(input.model).success || !input.workspaceRoot)
      throw new RpcFailure('conflict', 'Invalid or disconnected model inspection');
    return inspectLive(input.sessionId, socket, input.workspaceRoot, input.agentSessionRef, input.model);
  });
  channel.handle(providerLimitsRead, async (input, { signal }) => {
    const socket=ctx.socket, session=sessions.get(input.sessionId), generation=generations.get(input.sessionId);
    const current=():boolean => {
      if (!socket || socket.readyState!==1 || signal.aborted || !ctx.accepted || denial(ctx,'sessions') || !session || !generation?.ready ||
        generation.session!==session || generation.startAttemptId!==input.startAttemptId || generation.agentId!=='codex' ||
        !generation.origin || !transport.isOrigin(generation.origin as ServerToWorker,socket) || ctx.socket!==socket ||
        sessions.get(input.sessionId)!==session || generations.get(input.sessionId)!==generation ||
        sessionAgents.get(input.sessionId)!=='codex' || workspaces.get(input.sessionId)!==input.workspaceRoot) return false;
      try { return session.nativeSessionRef?.()===input.agentSessionRef; } catch { return false; }
    };
    if (!current()) return {limits:null};
    try {
      const read=(session as RuntimeSession & {readProviderLimits?():Promise<unknown>}).readProviderLimits;
      if (!read) return {limits:null};
      const limits=await read.call(session);
      const parsed=providerLimitsRead.result.safeParse({limits});
      return current() && parsed.success ? parsed.data : {limits:null};
    } catch { return {limits:null}; }
  });
  channel.handle(turnApprovalInspect, async (input, { signal }) => {
    const socket = ctx.socket, session = sessions.get(input.sessionId), generation = generations.get(input.sessionId);
    if (!socket || socket.readyState !== 1 || signal.aborted || !ctx.turnApprovalInspectAccepted || !ctx.turnApprovalAccepted
      || !ctx.turnReceiptAccepted || denial(ctx, 'sessions') || !session || !generation?.ready
      || generation.session !== session || generation.startAttemptId !== input.startAttemptId) return { matched: false };
    const receipt = receiptPrompts.get(session)?.get(input.deliveryId);
    if (!receipt || receipt.sessionId !== input.sessionId || receipt.startAttemptId !== input.startAttemptId
      || receipt.dispatchAttemptId !== input.dispatchAttemptId || receipt.deliveryId !== input.deliveryId) return { matched: false };
    try {
      const matched = session.approvalDeliveryId?.(input.approvalId) === input.deliveryId;
      return { matched: matched && !signal.aborted && ctx.socket === socket && socket.readyState === 1
        && ctx.turnApprovalInspectAccepted && ctx.turnApprovalAccepted && ctx.turnReceiptAccepted && !denial(ctx, 'sessions')
        && sessions.get(input.sessionId) === session && generations.get(input.sessionId) === generation && generation.ready
        && receiptPrompts.get(session)?.get(input.deliveryId) === receipt };
    } catch { return { matched: false }; }
  });
  type SteerInput={sessionId:string;startAttemptId:string;dispatchAttemptId:string;deliveryId:string;agentId:'codex';model:string};
  function steerSession(input:SteerInput,signal:AbortSignal):RuntimeSession|null {
    const socket=ctx.socket,session=sessions.get(input.sessionId),generation=generations.get(input.sessionId);
    if (!socket || socket.readyState!==1 || signal.aborted || !ctx.accepted || !ctx.threadSteerAccepted || !ctx.turnReceiptAccepted || denial(ctx,'sessions')
      || !ctx.turnOutbox || !session || !generation?.ready || generation.session!==session || generation.startAttemptId!==input.startAttemptId
      || generation.agentId!=='codex' || sessionAgents.get(input.sessionId)!=='codex') return null;
    const receipt=receiptPrompts.get(session)?.get(input.deliveryId);
    if (!receipt || receipt.sessionId!==input.sessionId || receipt.startAttemptId!==input.startAttemptId || receipt.dispatchAttemptId!==input.dispatchAttemptId
      || !ctx.turnOutbox.hasActive(receipt)) return null;
    try {
      if (!session.inspectThreadSteer?.(input.deliveryId,input.model) || !session.steerThreadTurn || ctx.socket!==socket || socket.readyState!==1
        || signal.aborted || sessions.get(input.sessionId)!==session || generations.get(input.sessionId)!==generation
        || receiptPrompts.get(session)?.get(input.deliveryId)!==receipt || !ctx.turnOutbox.hasActive(receipt)) return null;
      return session;
    } catch { return null; }
  }
  channel.handle(threadSteerInspect,async(input,{signal})=>({matched:steerSession(input,signal)!==null}));
  channel.handle(threadSteerWrite,async(input,{signal})=>{
    try { if (ctx.turnOutbox?.hasSteerClaim(input.messageId)) return {outcome:'unknown' as const}; }
    catch { return {outcome:'unknown' as const}; }
    const session=steerSession(input,signal);
    if (!session) return {outcome:'not_sent' as const};
    try { const claim=ctx.turnOutbox!.claimSteer(input.messageId); if (claim!=='claimed') return {outcome:claim==='duplicate'?'unknown' as const:'not_sent' as const}; }
    catch { return {outcome:'not_sent' as const}; }
    if (steerSession(input,signal)!==session) return {outcome:'not_sent' as const};
    try { return {outcome:await session.steerThreadTurn!(input.deliveryId,input.model,input.messageId,input.text)}; }
    catch { return {outcome:'unknown' as const}; }
  });
  const sameExpected = (a: Reservation['expectedLiveModelResume'], b: Reservation['expectedLiveModelResume']): boolean =>
    a === undefined ? b === undefined : b !== undefined && ('absent' in a ? 'absent' in b : !('absent' in b) && a.generation === b.generation && a.model === b.model);
  function expectedMatches(id: string, socket: NonNullable<LinkCtx['socket']>, root: string, ref: string, expected: NonNullable<Reservation['expectedLiveModelResume']>, ignoreReservation = false): boolean {
    if ('absent' in expected) return !sessions.has(id) && !starting.has(id) && !promptEntries.has(id);
    const proof = inspectLive(id, socket, root, ref, expected.model, ignoreReservation);
    return proof.state === 'matched' && proof.generation === expected.generation;
  }
  channel.handle(modelResumePrepare, async (input, { signal }) => {
    const { sessionId, attemptId, agentId, workspaceRoot, agentSessionRef: ref, model, phase, expectedLiveModelResume } = input;
    const socket = ctx.socket;
    if (!socket || socket.readyState !== 1 || signal.aborted || !model.trim() || !branchAgentSessionRefSchema.safeParse(ref).success)
      throw new RpcFailure('conflict', 'Invalid or disconnected model resume preparation');
    let reservation = reservationOf(sessionId);
    if (phase === 'reserve') {
      if (inspectionBusy(sessionId, sessions.get(sessionId)))
        throw new RpcFailure('busy', 'Session is busy or reserved');
      if (expectedLiveModelResume && !expectedMatches(sessionId, socket, workspaceRoot, ref, expectedLiveModelResume))
        throw new RpcFailure('conflict', 'Live model evidence changed');
      const session = sessions.get(sessionId) ?? null;
      if (session) {
        let matches = false;
        try {
          const native = branchAgentSessionRefSchema.safeParse(session.nativeSessionRef?.());
          matches = native.success && native.data === ref && sessionAgents.get(sessionId) === agentId
            && workspaces.get(sessionId) === workspaceRoot && sessions.get(sessionId) === session
            && !starting.has(sessionId) && !prompting.has(sessionId) && !optionTails.has(sessionId) && !otherOperations.has(sessionId)
            && pendingSubagents(session) === 0 && !resyncLoops.get(sessionId)?.inFlight;
        } catch { /* No proof. */ }
        if (!matches) throw new RpcFailure('conflict', 'Live runtime is busy or does not match');
      }
      if (ctx.socket !== socket || signal.aborted) throw new RpcFailure('conflict', 'Connection changed');
      const timer = setTimeout(() => releaseReservation(sessionId, reservation!), 60_000);
      timer.unref?.();
      const onClose = () => releaseReservation(sessionId, reservation!);
      reservation = { socket, attemptId, agentId, workspaceRoot, ref, model, session, expectedLiveModelResume, expires: Date.now() + 60_000, cutover: false, cutting: false, timer, onClose };
      reservations.set(sessionId, reservation);
      socket.once('close', onClose);
      return { accepted: true as const };
    }
    if (!reservation || reservation.socket !== socket || reservation.attemptId !== attemptId || reservation.agentId !== agentId
      || reservation.workspaceRoot !== workspaceRoot || reservation.ref !== ref || reservation.model !== model || reservation.cutover || reservation.cutting
      || !sameExpected(reservation.expectedLiveModelResume, expectedLiveModelResume)
      || starting.has(sessionId) || prompting.has(sessionId) || promptEntries.has(sessionId) || optionTails.has(sessionId) || otherOperations.has(sessionId) || sessions.get(sessionId) !== (reservation.session ?? undefined))
      throw new RpcFailure('conflict', 'Model resume reservation changed');
    if (expectedLiveModelResume) {
      if (!expectedMatches(sessionId, socket, workspaceRoot, ref, expectedLiveModelResume, true))
        throw new RpcFailure('conflict', 'Live model evidence changed before cutover');
    }
    const session = reservation.session;
    if (session) {
      let matches = false;
      try {
        const native = branchAgentSessionRefSchema.safeParse(session.nativeSessionRef?.());
        matches = native.success && native.data === ref && sessionAgents.get(sessionId) === agentId
          && workspaces.get(sessionId) === workspaceRoot && sessions.get(sessionId) === session
          && !prompting.has(sessionId) && !starting.has(sessionId) && pendingSubagents(session) === 0 && !resyncLoops.get(sessionId)?.inFlight;
      } catch { /* No proof. */ }
      if (!matches || signal.aborted || ctx.socket !== socket) throw new RpcFailure('conflict', 'Live runtime changed before cutover');
    }
    reservation.cutting = true;
    try {
      if (session) {
        // Keep ownership and relay intact until disposal succeeds; a thrown dispose
        // is unknown and must never turn a possibly live handle into a cold start.
        await session.dispose();
        if (sessions.get(sessionId) === session) {
          sessions.delete(sessionId);
          workspaces.delete(sessionId);
          forget(sessionId);
        }
        ctx.providerRelay.close(sessionId);
        await closeOwnedTerminals(sessionId);
      }
      if (signal.aborted || ctx.socket !== socket || socket.readyState !== 1 || reservation.expires <= Date.now())
        throw new RpcFailure('conflict', 'Cutover connection or reservation expired');
      reservation.cutover = true;
      return { accepted: true as const };
    } finally {
      reservation.cutting = false;
      if (!reservation.cutover || ctx.socket !== socket || reservation.expires <= Date.now()) releaseReservation(sessionId, reservation);
    }
  });

  /** 保活上限：超过 `KEEPALIVE_MAX` 时按最久没活动先收（`protect` = 刚起来的这条）。 */
  async function trimKeepAlive(protect: string): Promise<void> {
    if (!(KEEPALIVE_MAX > 0)) return;
    while (sessions.size > KEEPALIVE_MAX) {
      const victim = [...sessions.keys()]
        .filter((id) => id !== protect && !pinnedSessions.has(id) && !reservationOf(id))
        .sort((left, right) => (lastActivity.get(left) ?? 0) - (lastActivity.get(right) ?? 0))[0];
      if (!victim) return;
      await retire(victim, `超过保活上限（${KEEPALIVE_MAX} 个进程）`);
    }
  }

  /**
   * pinned 会话单独限流：保活上限只按 `sessions` 算，pinned 又不参与 trim，
   * 不设上限的话常驻会话可以无限堆。超过 `PIN_MAX` 的新 pinned 启动直接拒掉。
   */
  function pinnedAtCapacity(sessionId: string): boolean {
    if (!(PIN_MAX > 0)) return false;
    if (pinnedSessions.has(sessionId)) return false;
    return pinnedSessions.size >= PIN_MAX;
  }

  /** 产出物大小只有这台机器量得到：相对路径按会话的工作目录解析。 */
  async function withBytes(sessionId: string, event: SessionEvent): Promise<SessionEvent> {
    if (event.kind !== 'artifact' || !options.files) return event;
    const root = workspaces.get(sessionId);
    const absolute = event.path.startsWith('/') ? event.path : root ? `${root.replace(/\/+$/, '')}/${event.path}` : null;
    if (absolute === null) return event;
    const bytes = await options.files.stat(absolute);
    return bytes === null ? event : { ...event, bytes };
  }

  /** relay：URL 填成本机 MCP 入口，令牌不变。 */
  async function toolAccess(tools: NonNullable<StartSpec['tools']>): Promise<NonNullable<StartSpec['tools']>> {
    return { ...tools, url: await mcpEndpoint.url() };
  }

  /** MCP 资产：http 的那些指向本机中转入口的 `/mcp/<名字>`（hub 代连远端）；stdio 原样交给运行时拉起。目录能力若声明了 mcp 绑定且已选定可执行文件，启动时注入对应参数。 */
  async function mcpAccess(entries: NonNullable<Extract<ServerToWorker, { kind: 'start_session' }>['mcp']>): Promise<NonNullable<StartSpec['mcp']>> {
    const base = await mcpEndpoint.url();
    const inventory = options.inventory?.() ?? null;
    const capabilities = inventory?.capabilities ?? [];
    const acquisitions = inventory?.acquisitions ?? [];
    return entries.map((entry) => {
      if (entry.transport === 'http') return { transport: 'http', name: entry.name, url: `${base}/${encodeURIComponent(entry.name)}` };
      const cap = capabilities.find((item) => item.mcp?.name === entry.name);
      if (!cap?.mcp) return entry;
      const hit = acquisitions.find((item) => item.path && (item.capability === cap.capability || item.componentId === cap.via || !item.capability));
      if (!hit?.path) return entry;
      return { ...entry, args: withExecutableArg(entry.args, cap.mcp.executableArg, hit.path) };
    });
  }

  /**
   * 这次启动真正交给运行时的凭据 / MCP 接线的指纹。只拿它做相等判断：
   * 存的是 sha256，原始 bearer / env 密钥不进 map、不进日志。
   * provider 仍由 `sessionProviders` 单独比（行为不变）；这里管 tools 与 mcp，含「这次没有」。
   */
  function startupWiringKey(spec: StartSpec): string {
    const wiring = {
      tools: spec.tools ? { transport: spec.tools.transport, url: spec.tools.url, token: spec.tools.token } : null,
      mcp: (spec.mcp ?? []).map((entry) =>
        entry.transport === 'http'
          ? { transport: entry.transport, name: entry.name, url: entry.url }
          : { transport: entry.transport, name: entry.name, command: entry.command, args: entry.args, env: entry.env }
      )
    };
    return createHash('sha256').update(JSON.stringify(wiring)).digest('hex');
  }

  function watchSession(eventSessionId: string, session: RuntimeSession): void {
    void (async () => {
      try {
        for await (const event of session.events()) {
          const endedAt = event.kind === 'ended' ? Date.now() : undefined;
          if (sessions.get(eventSessionId) !== session) break;
          touch(eventSessionId);
          const enriched = await withBytes(eventSessionId, event);
          if (sessions.get(eventSessionId) !== session) break;
          if (event.kind === 'ended') {
            const prompts = receiptPrompts.get(session);
            const tagged = !!prompts?.size;
            const deliveryId = event.deliveryId;
            const receipt = deliveryId ? prompts?.get(deliveryId) : undefined;
            if (receipt && receipt.sessionId === eventSessionId && !isUnknownOutcomeEnded(event)) {
              try {
                const frame = ctx.turnOutbox!.complete(receipt, event as Extract<SessionEventDto, { kind: 'ended' }> & { deliveryId: string }, endedAt);
                const fence = turnModelFences.get(eventSessionId);
                if (fence?.session === session && fence.deliveryId === deliveryId) turnModelFences.delete(eventSessionId);
                prompts!.delete(deliveryId!);
                completedReceipts.add(deliveryId!);
                if (completedReceipts.size > 1000) completedReceipts.delete(completedReceipts.values().next().value as string);
                transport.sendTurnReceipt(frame);
                if (sessions.get(eventSessionId) === session && pendingSubagents(session) > 0) startResync(eventSessionId, session);
              } catch (error) { options.onLog?.(`turn receipt persistence failed: ${message(error)}`); }
              continue;
            }
            if (tagged || taggedSessions.has(session) || (deliveryId && completedReceipts.has(deliveryId))) continue;
          }
          transport.send({ type: 'event', sessionId: eventSessionId, event: enriched as SessionEventDto });
          // ended 只是**这一轮**结束：进程留着（保活），下一句 prompt 直接发，只告诉 hub 它还活着。
          // 真结束（进程退出 / dispose_session / 空闲回收）才发 status:'ended'。
          if (event.kind === 'ended' && !isUnknownOutcomeEnded(event) && sessions.get(eventSessionId) === session) {
            transport.send({ type: 'status', sessionId: eventSessionId, status: 'idle' });
            // 回合结束了但后台子代理还在跑：opencode 之后不再推任何 update，
            // 只能周期性重放历史把完成总结拉回来（收到全部 end / 回收时循环自己停）。
            if (pendingSubagents(session) > 0) startResync(eventSessionId, session);
          }
        }
      } finally {
        // 已被同 id 的新 start 顶掉 / 已被回收：新的那份才是这条会话，旧的不许再报 ended
        // （否则 server 会撤掉新会话的托管和刚签的工具令牌）；dispose 由顶替方做过了。
        if (sessions.get(eventSessionId) === session && !reservationOf(eventSessionId)?.cutting) {
          sessions.delete(eventSessionId);
          workspaces.delete(eventSessionId);
          forget(eventSessionId);
          ended(eventSessionId, session);
          ctx.providerRelay.close(eventSessionId);
          await closeOwnedTerminals(eventSessionId);
          // 必须报「结束了」：不报的话 server 会一直以为这条会话还有人托管，
          // 下次提问就不再拉起 agent，只把 prompt 发给一个不存在的会话。
          await session.dispose();
          // 会话真结束了：删掉它的视图（版本目录仍由 retain / 其它视图引用决定去留）。
          if (!sessions.has(eventSessionId) && !starting.has(eventSessionId)) await options.assets?.dropSession(eventSessionId).catch(() => false);
        }
      }
    })();
  }

  const teamThreadSessions = new WeakSet<RuntimeSession>();
  async function startSession(command: StartCommand, generation: Generation, strictPrevious?: RuntimeSession | null): Promise<void> {
    const fail = (reason: 'runtime' | 'configuration'): void => {
      if (keyed(command)) result(generation, 'failed', reason);
      generation.session = undefined;
      generation.origin = undefined;
      if (!sessions.has(command.sessionId) && generations.get(command.sessionId) === generation) generations.delete(command.sessionId);
    };
    const send = (frame: Parameters<Transport['send']>[0]): void => {
      if (generations.get(command.sessionId) === generation) transport.send(frame);
    };
    const environment = command.teamThreadEnvironment;
    const socket = ctx.socket;
    const validEnvironment = (): boolean => !!environment && !!options.teamThreadRuntime && !!socket && socket.readyState === 1
      && ctx.socket === socket && ctx.accepted && ctx.teamThreadEnvironmentAccepted && transport.isOrigin(command, socket)
      && Date.now() < ctx.teamThreadProofExpiresAt && ctx.teamThreadProofs.has(teamThreadEnvironmentDigest(environment, command.workspaceRoot))
      && !denial(ctx, 'sessions') && keyed(command) && environment.workerId === options.workerId && environment.agentId === command.agentId
      && command.options['model'] === environment.model && Object.keys(command.options).every((key) => key === 'model')
      && command.resume === null && !command.branch && !command.branchAttemptId && !command.requireModelResume && !command.requireModelResumeCutover
      && !command.tools && !command.mcp?.length && !command.provider && !command.assetIds?.length
      && (!command.assetDigests || Object.keys(command.assetDigests).length === 0);
    if (environment && !validEnvironment()) return fail('configuration');
    const runtime = environment
      ? await options.teamThreadRuntime!.resolve({ environment, workspaceRoot: command.workspaceRoot }).catch(() => null)
      : options.runtimes.find((candidate) => candidate.descriptor.id === command.agentId);
    if (environment && (!validEnvironment() || generations.get(command.sessionId) !== generation || runtime?.descriptor.id !== command.agentId)) return fail('configuration');
    if (!runtime) {
      if (keyed(command)) return fail('configuration');
      send({
        type: 'event',
        sessionId: command.sessionId,
        event: { kind: 'ended', outcome: 'failed', reason: `worker 未安装 ${command.agentId}` }
      });
      return;
    }
    if (command.provider?.relayCatalog !== undefined && (!keyed(command) || command.agentId !== 'opencode' || command.provider.via !== 'hub' || !/^\/provider-relay\/[A-Za-z0-9_-]{16,64}\/?$/.test(command.provider.baseUrl))) return fail('configuration');
    if (command.branchAttemptId !== undefined && (!command.branch || command.resume !== null || !runtime.startBranchAttempt || !allowsFor(runtime.descriptor.capabilities, 'branch_at_turn'))) { fail('configuration'); return; }
    const strictResume = command.requireModelResume === true;
    if (strictResume && (command.agentId !== 'opencode' || !keyed(command) || command.branch !== undefined
      || !branchAgentSessionRefSchema.safeParse(command.resume?.agentSessionRef).success
      || typeof command.options['model'] !== 'string' || !command.options['model'].trim() || command.options['model'].length > 2048)) {
      if (keyed(command)) return fail('configuration');
      send({ type: 'event', sessionId: command.sessionId, event: { kind: 'ended', outcome: 'failed', reason: '严格模型恢复配置无效' } });
      return;
    }
    // The accepted generation fences new prompts. Still recheck identity after
    // asynchronous preparation, before touching the existing relay or process.
    const strictOwned = (): boolean => {
      if (!strictResume) return true;
      if (generations.get(command.sessionId) !== generation || prompting.has(command.sessionId)
        || sessions.get(command.sessionId) !== (strictPrevious ?? undefined)) return false;
      if (!strictPrevious) return true;
      try {
        const ref = branchAgentSessionRefSchema.safeParse(strictPrevious.nativeSessionRef?.());
        return ref.success && ref.data === command.resume?.agentSessionRef
          && sessionAgents.get(command.sessionId) === command.agentId && workspaces.get(command.sessionId) === command.workspaceRoot
          && sessions.get(command.sessionId) === strictPrevious && generations.get(command.sessionId) === generation
          && !prompting.has(command.sessionId);
      } catch { return false; }
    };

    const outside = options.files ? await options.files.check(command.workspaceRoot) : null;
    if (outside !== null) {
      if (keyed(command)) return fail('configuration');
      send({ type: 'event', sessionId: command.sessionId, event: { kind: 'ended', outcome: 'failed', reason: outside } });
      return;
    }

    // 常驻会话每台机器有上限；到顶了新 pinned 启动直接拒，不 spawn、不进保活。
    if (command.pinned === true && pinnedAtCapacity(command.sessionId)) {
      if (keyed(command)) return fail('configuration');
      const reason = `这台机器的常驻会话已达上限（${PIN_MAX}）`;
      send({ type: 'status', sessionId: command.sessionId, status: 'ended', reason });
      send({ type: 'event', sessionId: command.sessionId, event: { kind: 'diagnostic', level: 'warn', text: reason } });
      return;
    }

    let spec: StartSpec = {
      sessionId: asSessionId(command.sessionId),
      taskId: command.taskId === null ? null : asTaskId(command.taskId),
      workspaceRoot: command.workspaceRoot,
      resume: command.resume,
      options: command.options,
      ...(keyed(command) ? { requirePromptReady: true } : {}),
      ...(strictResume ? { requireModelResume: true } : {}),
      ...(command.branch && command.resume === null ? { branch: command.branch } : {}),
      ...(command.tools ? { tools: await toolAccess(command.tools) } : {}),
      ...(command.tools && command.mcp && command.mcp.length > 0 ? { mcp: await mcpAccess(command.mcp) } : {})
    };
    if (command.provider && !runtime.descriptor.providers?.includes(command.provider.protocol)) {
      if (keyed(command)) return fail('configuration');
      send({ type: 'event', sessionId: command.sessionId, event: { kind: 'ended', outcome: 'failed', reason: `${command.agentId} 不支持 ${command.provider.protocol} 协议的模型提供商` } });
      return;
    }
    const assets = environment ? undefined : await options.assets
      ?.current(new Set(command.assetIds ?? []), command.assetDigests)
      .catch((failure: Error) => {
        // 读不到本机资产清单 = 这次一个都不给（fail-closed），别把整条会话拖死。
        options.onLog?.(`读取本机资产清单失败，会话 ${command.sessionId} 这次不带资产：${failure.message}`);
        return undefined;
      });
    if (assets) spec = { ...spec, assets };
    if (command.assetIds && command.assetIds.length > 0) {
      const gone = await options.assets
        ?.missing(new Set(command.assetIds), command.assetDigests)
        .catch(() => [] as readonly string[]);
      if (gone && gone.length > 0) {
        send({
          type: 'event',
          sessionId: command.sessionId,
          event: { kind: 'diagnostic', level: 'warn', text: `这台机器上缺少 ${gone.length} 个资产：${gone.join('、')}；本次会话没有带上它们` }
        });
      }
    }

    if (!strictOwned()) return fail('configuration');
    if (strictResume && strictPrevious) {
      // No asynchronous relay replacement before the last ownership check:
      // open() itself waits for listen() and revokes the previous relay.
      sessions.delete(command.sessionId);
      workspaces.delete(command.sessionId);
      forget(command.sessionId);
      await strictPrevious.dispose().catch(() => {});
      if (!command.provider) ctx.providerRelay.close(command.sessionId);
      if (generations.get(command.sessionId) !== generation) return fail('configuration');
    }
    if (command.provider) {
      const grant = command.provider;
      const catalog = grant.relayCatalog === undefined ? undefined : [{ slug: grant.slug, name: grant.name, protocol: grant.protocol, models: grant.models }, ...grant.relayCatalog];
      const relay = await ctx.providerRelay.open(command.sessionId, { baseUrl: upstreamUrl(ctx, grant.baseUrl), apiKey: grant.apiKey, protocol: grant.protocol, models: grant.models }, catalog);
      spec = { ...spec, provider: { slug: grant.slug, name: grant.name, protocol: grant.protocol, models: grant.models, baseUrl: relay.baseUrl, token: relay.token, ...(grant.relayCatalog === undefined ? {} : { relayCatalog: grant.relayCatalog }) } };
      options.onLog?.(`会话 ${command.sessionId} 用 hub 模型提供商「${grant.slug}」（${grant.via === 'hub' ? '经 hub 中转' : '本机直连'}）`);
    }
    if (strictResume && generations.get(command.sessionId) !== generation) {
      if (command.provider) ctx.providerRelay.close(command.sessionId);
      return fail('configuration');
    }

    // 同一会话又来一次 start（比如断线后 server 重新托管）：进程还活着、agent 和工作目录都没变，
    // 就直接复用——不能 spawn 第二个进程抢同一份会话文件。复用不了（分叉 / 换了 agent、目录
    // 或工具授权 / MCP 接线）才收掉旧的；被顶替的旧进程结束时不许给新会话报 ended（见事件循环的 finally）。
    const wiringKey = startupWiringKey(spec);
    const previous = sessions.get(command.sessionId);
    if (previous) {
      const providerKey = spec.provider ? `${spec.provider.slug}|${spec.provider.baseUrl}|${spec.provider.token}` : '';
      if (command.pinned === true) pinnedSessions.add(command.sessionId);
      else pinnedSessions.delete(command.sessionId);
      const wiringChanged = startupWiring.get(command.sessionId) !== wiringKey;
      const sameRuntime = sessionAgents.get(command.sessionId) === command.agentId
        && workspaces.get(command.sessionId) === command.workspaceRoot
        && sessionProviders.get(command.sessionId) === providerKey;
      const reusable = !environment && !teamThreadSessions.has(previous) && !strictResume && !spec.branch && sameRuntime && !wiringChanged;
      if (reusable) {
        generation.session = previous;
        generation.reused = true;
        // 复用也要把这次 start 带来的选项（模型等）落上去，别沿用进程里上一轮的
        for (const [optionId, value] of Object.entries(spec.options ?? {})) {
          const changed = await previous.changeOption(optionId, value).catch(() => null);
          if (keyed(command) && (!changed || !changed.ok)) return fail('configuration');
          if (changed && !changed.ok) options.onLog?.(`复用会话 ${command.sessionId} 时选项 ${optionId} 没落上：${changed.error.message}`);
          else if (changed) send({ type: 'options', sessionId: command.sessionId, options: [...changed.value] });
        }
        if (keyed(command) && generations.get(command.sessionId) === generation) {
          const prepared = await previous.prepareForPrompt?.();
          if (prepared && !prepared.ok) return fail('configuration');
        }
        if (generations.get(command.sessionId) !== generation || sessions.get(command.sessionId) !== previous) return;
        generation.session = previous;
        generation.ready = true;
        touch(command.sessionId);
        send({
          type: 'status',
          sessionId: command.sessionId,
          status: 'running'
        });
        if (keyed(command)) result(generation, 'ready');
        return;
      }
      // hub 撤销旧 bearer 后会用新令牌 / 新清单再发一次 start：接线不同（含被移除）
      // 就必须换进程，否则 ACP 仍拿启动时的旧 URL 和旧令牌。
      if (sameRuntime && wiringChanged) {
        options.onLog?.(`会话 ${command.sessionId} 的工具授权 / MCP 接线变了，重建运行时`);
      }
      sessions.delete(command.sessionId);
      workspaces.delete(command.sessionId);
      forget(command.sessionId);
      await previous.dispose().catch(() => {});
      // open() 已替换有 provider 的中继；原生模型才需要撤掉旧中继。
      if (!command.provider) ctx.providerRelay.close(command.sessionId);
    }

    // 每会话视图（#226 P4）：把这次要带的资产钉进 sessions/<sessionId>/，agent 只拿视图里的路径。
    // 别的会话换钉 / 卸载只改兼容链接和它们自己的视图，这条会话读到的那一版不受影响（D10：视图只在启动时建）。
    // 建不出来（本机清单还没同步到等）就退回 current() 的版本化路径，会话照常启动。
    if (assets && options.assets) {
      const view = await options.assets
        .view({ sessionId: command.sessionId, assetIds: command.assetIds ?? [], digests: command.assetDigests })
        .catch((failure: Error) => {
          options.onLog?.(`建会话视图失败，会话 ${command.sessionId} 改用版本化路径：${failure.message}`);
          return undefined;
        });
      if (view && view.assets.skills.length + view.assets.instructions.length > 0) spec = { ...spec, assets: view.assets };
    }

    let attested: { outcome: 'native' | 'plain'; agentSessionRef: string } | undefined;
    let started: Awaited<ReturnType<typeof runtime.start>>;
    if (command.branchAttemptId !== undefined) {
      // Throws, malformed refs and unknown outcomes are all ambiguous, never legacy fallback.
      const result = await runtime.startBranchAttempt!(spec).catch(() => ({ state: 'unknown' as const }));
      if (result.state === 'both_failed') {
        ctx.providerRelay.close(command.sessionId);
        void options.assets?.dropSession(command.sessionId).catch(() => {});
        transport.sendOnOrigin(command, { type: 'branch_attempt_result', sessionId: command.sessionId, attemptId: command.branchAttemptId, outcome: 'both_failed' });
        fail('runtime');
        return;
      }
      if (result.state !== 'started') {
        ctx.providerRelay.close(command.sessionId);
        void options.assets?.dropSession(command.sessionId).catch(() => {});
        // The branch contract defines unknown as ambiguous, not proof of failure.
        return;
      }
      if (!branchAgentSessionRefSchema.safeParse(result.agentSessionRef).success
        || result.agentSessionRef === command.branch?.fromAgentSessionRef
        || result.session.sessionId !== command.sessionId) {
        await result.session.dispose().catch(() => {});
        ctx.providerRelay.close(command.sessionId);
        void options.assets?.dropSession(command.sessionId).catch(() => {});
        // A malformed attestation is ambiguous even if the local handle closed.
        return;
      }
      attested = { outcome: result.outcome, agentSessionRef: result.agentSessionRef };
      started = { ok: true, value: result.session };
    } else {
      if (environment && (!validEnvironment() || generations.get(command.sessionId) !== generation)) return fail('configuration');
      started = await runtime.start(spec);
      if (environment && started.ok) teamThreadSessions.add(started.value);
    }
    if (spec.branch && command.branchAttemptId === undefined) {
      // ADR 0028 Q5：原生分叉没成就退回「新开一条空会话」，告诉 hub 改用摘要交接——不能让用户卡在一条起不来的会话上
      let failure: string | null = null;
      if (!started.ok) {
        failure = started.error.message;
        options.onLog?.(`${command.agentId} 原生分叉失败，改为新开会话：${failure}`);
        const { branch: _dropped, ...plain } = spec;
        started = await runtime.start(plain);
      }
      if (ctx.nativeBranch && started.ok) {
        send({
          type: 'branch_result',
          sessionId: command.sessionId,
          outcome: failure === null ? 'native' : 'failed',
          ...(failure === null ? {} : { reason: failure.slice(0, 2000) })
        });
      }
    }
    if (!started.ok) {
      ctx.providerRelay.close(command.sessionId);
      options.onLog?.(`${command.agentId} 启动失败：${started.error.message}`);
      // 视图白建了：删掉，别留着一个没人用的会话目录（retain 仍按 hub 的清单管版本）。
      void options.assets?.dropSession(command.sessionId).catch(() => {});
      if (keyed(command)) return fail('runtime');
      send({
        type: 'event',
        sessionId: command.sessionId,
        event: { kind: 'ended', outcome: 'failed', reason: started.error.message }
      });
      return;
    }

    if (environment && (!validEnvironment() || generations.get(command.sessionId) !== generation)) {
      await started.value.dispose().catch(() => undefined);
      return fail('configuration');
    }

    const session = started.value;
    generation.session = session;
    sessions.set(command.sessionId, session);
    workspaces.set(command.sessionId, command.workspaceRoot);
    sessionAgents.set(command.sessionId, command.agentId);
    if (command.pinned === true) pinnedSessions.add(command.sessionId);
    else pinnedSessions.delete(command.sessionId);
    sessionProviders.set(command.sessionId, spec.provider ? `${spec.provider.slug}|${spec.provider.baseUrl}|${spec.provider.token}` : '');
    startupWiring.set(command.sessionId, wiringKey);
    watchSession(command.sessionId, session);
    if (keyed(command) && generations.get(command.sessionId) === generation) {
      let ready = false;
      try { const prepared = await session.prepareForPrompt?.(); ready = (!prepared || prepared.ok) && (!environment || validEnvironment()); } catch { /* classified below */ }
      if (!ready) {
        if (sessions.get(command.sessionId) === session) {
          sessions.delete(command.sessionId);
          workspaces.delete(command.sessionId);
          forget(command.sessionId);
          ctx.providerRelay.close(command.sessionId);
        }
        await session.dispose().catch(() => undefined);
        return fail('configuration');
      }
    }
    if (attested && command.branchAttemptId !== undefined) {
      transport.sendOnOrigin(command, { type: 'branch_attempt_result', sessionId: command.sessionId, attemptId: command.branchAttemptId, ...attested });
    }
    if (generations.get(command.sessionId) !== generation) return;
    if (sessions.get(command.sessionId) !== session) return fail('runtime');
    let proof: ReadyProof | undefined;
    if (strictResume) {
      proof = readyProof(session);
      if (generations.get(command.sessionId) !== generation || sessions.get(command.sessionId) !== session) return;
      if (proof.agentSessionRef !== command.resume?.agentSessionRef || proof.modelResume !== command.options['model']) {
        sessions.delete(command.sessionId);
        workspaces.delete(command.sessionId);
        forget(command.sessionId);
        ctx.providerRelay.close(command.sessionId);
        await session.dispose().catch(() => undefined);
        void options.assets?.dropSession(command.sessionId).catch(() => {});
        return fail('configuration');
      }
    }
    generation.session = session;
    if (environment) generation.teamThreadEnvironmentDigest = teamThreadEnvironmentDigest(environment, command.workspaceRoot);
    generation.ready = true;
    send({
      type: 'status',
      sessionId: command.sessionId,
      status: 'running'
    });
    if (keyed(command)) result(generation, 'ready', undefined, proof);
    // 保活上限：新进程起来后如果超了，先收最久没活动的那个（同样报 ended）。
    await trimKeepAlive(command.sessionId);
    // 空闲计时从现在起算；之后每个事件 / 每句 prompt 都刷新。
    touch(command.sessionId);

  }

  /**
   * 一条会话指令。`start_session` 先把自己接到同一会话的串行链尾，后续帧靠它等待
   * **最近提交**的那次 start；失败由 frames 的 `handle` 统一收尾，这里保持抛出。
   *
   * 同一会话的 start 必须串行：A 还在等运行时拉起进程时，B 不能并发跑完并把进程塞进
   * `sessions`——A 晚一步落地会把 B 顶掉（B 的进程泄漏，A 还会覆写 B 的状态）。串行后
   * B 一定看到 A 的会话，走「先 dispose 旧进程再拉起新进程」的替换路径。不同会话互不等待。
   */
  async function run(command: SessionCommand): Promise<void> {
    if (command.kind === 'start_session' && turnModelFences.has(command.sessionId)) {
      if (keyed(command)) result(newGeneration(command), 'failed', 'configuration');
      return;
    }
    if (command.kind === 'set_option' && command.optionId === 'model' && turnModelFences.has(command.sessionId)) {
      if (command.requestId) transport.sendOnOrigin(command, { type: 'option_receipt', sessionId: command.sessionId, requestId: command.requestId, optionId: command.optionId, outcome: 'rejected' });
      return;
    }
    const existing = generations.get(command.sessionId);
    if (existing) existing.operationEpoch = (existing.operationEpoch ?? 0) + 1;
    if (command.kind === 'start_session') return runInner(command);
    if (command.kind === 'prompt') {
      promptEntries.set(command.sessionId, (promptEntries.get(command.sessionId) ?? 0) + 1);
      try { await runInner(command); } finally {
        const remaining = (promptEntries.get(command.sessionId) ?? 1) - 1;
        if (remaining) promptEntries.set(command.sessionId, remaining); else promptEntries.delete(command.sessionId);
      }
      return;
    }
    if (reservationOf(command.sessionId)) return;
    otherOperations.set(command.sessionId, (otherOperations.get(command.sessionId) ?? 0) + 1);
    try { await runInner(command); } finally {
      const remaining = (otherOperations.get(command.sessionId) ?? 1) - 1;
      if (remaining) otherOperations.set(command.sessionId, remaining); else otherOperations.delete(command.sessionId);
    }
  }

  async function runInner(command: SessionCommand): Promise<void> {
    if (command.kind === 'start_session') {
      const sessionId = command.sessionId;
      const generation = newGeneration(command);
      const existingSession = sessions.get(sessionId);
      if (existingSession && teamThreadSessions.has(existingSession) && !command.teamThreadEnvironment) {
        if (keyed(command)) result(generation, 'failed', 'configuration');
        return;
      }
      const reservation = reservationOf(sessionId);
      if (reservation || command.requireModelResumeCutover) {
        if (!reservation || !reservation.cutover || reservation.cutting || !command.requireModelResume || !command.requireModelResumeCutover
          || !reservationMatches(reservation, command) || !transport.isOrigin(command, reservation.socket)) {
          if (keyed(command)) result(generation, 'failed', 'configuration');
          return;
        }
        releaseReservation(sessionId, reservation);
      }
      let strictPrevious: RuntimeSession | null | undefined;
      if (command.requireModelResume === true) {
        strictPrevious = sessions.get(sessionId) ?? null;
        let matches = true;
        if (strictPrevious) {
          try {
            const ref = branchAgentSessionRefSchema.safeParse(strictPrevious.nativeSessionRef?.());
            matches = sessionAgents.get(sessionId) === command.agentId && workspaces.get(sessionId) === command.workspaceRoot
              && ref.success && ref.data === command.resume?.agentSessionRef && sessions.get(sessionId) === strictPrevious;
          } catch { matches = false; }
        }
        if (starting.has(sessionId) || prompting.has(sessionId) || !matches) {
          if (keyed(command)) result(generation, 'failed', 'configuration');
          return;
        }
      }
      generations.set(sessionId, generation);
      const previous = starting.get(sessionId);
      const start = async (): Promise<void> => {
        const closing = closeTails.get(sessionId);
        if (closing) await closing;
        try {
          await startSession(command, generation, strictPrevious);
        } catch (error) {
          // Before readiness a managed start exception is a failed start;
          // after readiness it cannot retroactively become a startup failure.
          // Branch attestation exceptions remain ambiguous.
          if (keyed(command)) {
            if (generation.ready) {
              options.onLog?.('会话就绪后的清理失败');
              return;
            }
            const installed = generation.session;
            if (installed && !generation.reused && sessions.get(sessionId) === installed) {
              sessions.delete(sessionId);
              workspaces.delete(sessionId);
              forget(sessionId);
              ctx.providerRelay.close(sessionId);
              await installed.dispose().catch(() => undefined);
            } else if (!sessions.has(sessionId)) ctx.providerRelay.close(sessionId);
            result(generation, 'failed', 'runtime');
            generation.session = undefined;
          } else if (command.branchAttemptId !== undefined) {
            ctx.providerRelay.close(sessionId);
            void options.assets?.dropSession(sessionId).catch(() => {});
          } else throw error;
          options.onLog?.(keyed(command) ? '带键会话启动失败' : '带键分叉启动结果未知');
        }
      };
      const work = previous
        ? previous.catch(() => undefined).then(start)
        : start();
      // 先登记链尾再 await：之后到达的普通指令要等这（最近一次）start，而不是等前一条。
      const tail = work.catch(() => undefined);
      starting.set(sessionId, tail);
      try {
        await work;
      } finally {
        if (!generation.ready) {
          generation.session = undefined;
          generation.origin = undefined;
          // Keep a minimal mode fence only while an older runtime remains live.
          if (!sessions.has(sessionId) && generations.get(sessionId) === generation) generations.delete(sessionId);
        } else if (generations.get(sessionId) !== generation) {
          // A newer start owns the fence; its work must not retain this runtime
          // or the old socket while callers still hold this completed promise.
          generation.session = undefined;
          generation.origin = undefined;
        }
        // A 的 finally 可能在 B 已经登记链尾之后才跑：只清自己那条，别删掉 B 的等待点。
        if (starting.get(sessionId) === tail) starting.delete(sessionId);
      }
      return;
    }

    const sessionId = command.sessionId;
    if (reservationOf(sessionId)) {
      if (command.kind === 'prompt') refusePrompt(command);
      return;
    }
    const pendingStart = starting.get(sessionId);
    if (pendingStart) await pendingStart;
    const session = sessions.get(sessionId);
    const generation = generations.get(sessionId);
    const teamMatches = (): boolean => {
      if (command.kind !== 'prompt' && command.kind !== 'approval') return true;
      const expected = command.expectedTeamThreadEnvironment;
      if (!expected) return !session || !teamThreadSessions.has(session);
      const attempt = command.kind === 'prompt' ? command.startAttemptId : command.expectedTurnApproval?.startAttemptId;
      return !!session && teamThreadSessions.has(session) && !!generation?.ready && generation.session === session && generation.startAttemptId === attempt
        && generation.teamThreadEnvironmentDigest === expected && !!ctx.socket && ctx.socket.readyState === 1 && ctx.accepted && ctx.teamThreadEnvironmentAccepted
        && !!generation.origin && transport.isOrigin(generation.origin as ServerToWorker, ctx.socket) && transport.isOrigin(command, ctx.socket)
        && !denial(ctx, 'sessions') && Date.now() < ctx.teamThreadProofExpiresAt && ctx.teamThreadProofs.has(expected);
    };
    if (!teamMatches()) {
      if (command.kind === 'prompt') refusePrompt(command);
      return;
    }
    if (session && teamThreadSessions.has(session)) {
      if (command.kind === 'set_option') return;
      if (command.kind === 'prompt' && (command.parts.length > 0 || !ctx.accepted || !ctx.teamThreadEnvironmentAccepted || !ctx.socket
        || ctx.socket.readyState !== 1 || !transport.isOrigin(command, ctx.socket) || denial(ctx, 'sessions'))) {
        refusePrompt(command);
        return;
      }
    }
    if (command.kind === 'prompt') {
      const matches = (): boolean => {
        if (reservationOf(sessionId)) return false;
        const current = generations.get(sessionId);
        if (command.startAttemptId !== undefined) return !!session && current === generation && !!current?.ready && current.session === session && current.startAttemptId === command.startAttemptId && sessions.get(sessionId) === session;
        return !!session && sessions.get(sessionId) === session && (!current || (!managedGeneration(current) && current.ready && current.session === session));
      };
      const refuse = (): void => {
        refusePrompt(command);
      };
      const modelMatches = (): boolean => {
        const expected = command.expectedTurnModel;
        if (!expected) return true;
        if (!command.deliveryId || !command.startAttemptId || !command.dispatchAttemptId || !ctx.turnModelAccepted || denial(ctx, 'sessions') || !ctx.socket ||
            !transport.isOrigin(command, ctx.socket) || ctx.socket.readyState !== 1 || !matches() ||
            generation?.agentId !== 'opencode' || expected.agentId !== generation.agentId || sessionAgents.get(sessionId) !== generation.agentId ||
            optionTails.has(sessionId) || otherOperations.has(sessionId) || turnModelFences.has(sessionId)) return false;
        try {
          const ref = branchAgentSessionRefSchema.safeParse(session!.nativeSessionRef?.());
          const model = sessionStartModelCurrentSchema.safeParse((session as RuntimeSession & { reportedModelCurrent?(): unknown }).reportedModelCurrent?.());
          return ref.success && model.success && ref.data === expected.agentSessionRef && model.data === expected.model && matches() && !optionTails.has(sessionId);
        } catch { return false; }
      };
      // Exact active/recent dedup controls execution; Bloom positives are only
      // evidence to withhold refusal, never grounds to drop a fresh prompt.
      // Beyond the recent horizon, Hub must not replay ambiguous attempts.
      if (command.deliveryId && (seenDeliveries.has(command.deliveryId) || activeDeliveries.has(command.deliveryId))) return;
      if (!matches()) {
        refuse();
        if (!session && command.startAttemptId === undefined && (generation ? !managedGeneration(generation) : !managed(sessionId))) send({ type: 'status', sessionId, status: 'gone' });
        return;
      }
      try {
        await persistParts(command.parts);
        await pauseResync(sessionId);
      } catch (error) {
        refuse();
        if (command.startAttemptId === undefined) throw error;
        return;
      }
      if (command.deliveryId && (seenDeliveries.has(command.deliveryId) || activeDeliveries.has(command.deliveryId))) return;
      if (!matches() || !modelMatches() || !teamMatches()) { refuse(); return; }
      if (command.dispatchAttemptId !== undefined) {
        if (ctx.closed) return;
        if (!command.deliveryId || !command.startAttemptId || !ctx.turnOutbox || !ctx.turnReceiptAccepted || !transport.isOrigin(command, ctx.socket!)) { refuse(); return; }
        const key = { sessionId, startAttemptId: command.startAttemptId, dispatchAttemptId: command.dispatchAttemptId, deliveryId: command.deliveryId };
        try {
          const reservation = ctx.turnOutbox.reserve(key);
          if (reservation !== 'reserved') { if (reservation === 'full') refuse(); return; }
        } catch (error) { options.onLog?.(`turn receipt reservation failed: ${message(error)}`); return; }
        let prompts = receiptPrompts.get(session!);
        if (!prompts) { prompts = new Map(); receiptPrompts.set(session!, prompts); }
        prompts.set(command.deliveryId, key);
        taggedSessions.add(session!);
        if (command.expectedTurnModel) turnModelFences.set(sessionId, { session: session!, deliveryId: command.deliveryId });
      }
      else taggedSessions.delete(session!);
      if (command.deliveryId) {
        seenDeliveries.add(command.deliveryId);
        activeDeliveries.add(command.deliveryId);
        attempted(command.deliveryId, true);
        if (seenDeliveries.size > 1000) seenDeliveries.delete(seenDeliveries.values().next().value as string);
      }
      activePrompts.set(sessionId, (activePrompts.get(sessionId) ?? 0) + 1);
      prompting.add(sessionId);
      touch(sessionId);
      const uncertain = (): void => {
        if (command.deliveryId && matches()) transport.sendOnOrigin(command, {
          type: 'event', sessionId,
          event: { kind: 'diagnostic', level: 'warn', text: '暂未确认这一轮的结果', uncertainDeliveryId: command.deliveryId }
        });
      };
      let observingStart = true;
      try {
        let startObserved = false;
        const result = await session!.prompt({ text: command.text, parts: command.parts, ...(command.deliveryId ? { deliveryId: command.deliveryId } : {}), ...(command.messageOrigin ? { messageOrigin: command.messageOrigin } : {}) }, { onStarted: () => {
          if (!observingStart || startObserved || ctx.closed || !ctx.turnStartedAccepted || !ctx.turnOutbox || !command.deliveryId || !command.startAttemptId || !command.dispatchAttemptId || !matches() || !teamMatches() || denial(ctx, 'sessions') || !ctx.socket || !transport.isOrigin(command, ctx.socket)) return;
          const key = receiptPrompts.get(session!)?.get(command.deliveryId);
          if (!key || key.startAttemptId !== command.startAttemptId || key.dispatchAttemptId !== command.dispatchAttemptId) return;
          startObserved = true;
          try { transport.sendTurnStarted(ctx.turnOutbox.started(key, Date.now())); }
          catch (error) { options.onLog?.(`turn start receipt storage failed: ${message(error)}`); }
        } });
        if (!result.ok && sessions.get(sessionId) === session && generations.get(sessionId) === generation) {
          if (command.deliveryId) uncertain();
          else {
            send({ type: 'event', sessionId, event: { kind: 'diagnostic', level: 'error', text: result.error.message } });
            send({ type: 'event', sessionId, event: { kind: 'ended', outcome: 'failed', reason: `发送失败：${result.error.message}` } });
          }
        }
      } catch (error) {
        if (!command.deliveryId) throw error;
        uncertain();
      } finally {
        observingStart = false;
        if (command.deliveryId) activeDeliveries.delete(command.deliveryId);
        const remaining = (activePrompts.get(sessionId) ?? 1) - 1;
        if (remaining > 0) activePrompts.set(sessionId, remaining);
        else { activePrompts.delete(sessionId); prompting.delete(sessionId); }
        if (sessions.has(sessionId)) touch(sessionId);
      }
      return;
    }
    if (!session) {
      // server 以为这条会话还活着（它只在收到 ended 时才忘掉）。
      // 主动告诉它「已经不在了」，它下一次点击就会重新拉起，而不是又一次撞空。
      options.onLog?.(`未知会话：${sessionId}`);
      if (generation ? !managedGeneration(generation) : !managed(sessionId)) send({ type: 'status', sessionId, status: 'gone' });
      return;
    }
    if (command.kind === 'interrupt') {
      await session.interrupt();
      return;
    }
    if (command.kind === 'compact') {
      const done = session.compact ? await session.compact(command.instructions) : null;
      if (done === null || !done.ok)
        send({
          type: 'event',
          sessionId,
          event: { kind: 'diagnostic', level: 'warn', text: done === null ? '这个运行时不支持手动压缩，可以重启会话' : `压缩失败：${done.error.message}` }
        });
      return;
    }
    if (command.kind === 'approval') {
      if (command.expectedTurnApproval) {
        const expected = command.expectedTurnApproval;
        const receipt = receiptPrompts.get(session)?.get(expected.deliveryId);
        if (!ctx.turnApprovalAccepted || !ctx.turnReceiptAccepted || denial(ctx, 'sessions') || !ctx.socket || ctx.socket.readyState !== 1
          || !transport.isOrigin(command, ctx.socket) || !generation?.ready || generation.session !== session
          || generation.startAttemptId !== expected.startAttemptId || sessions.get(sessionId) !== session
          || receipt?.sessionId !== sessionId || receipt.startAttemptId !== expected.startAttemptId
          || receipt.dispatchAttemptId !== expected.dispatchAttemptId || receipt.deliveryId !== expected.deliveryId) return;
        try { if (session.approvalDeliveryId?.(command.approvalId) !== expected.deliveryId) return; }
        catch { return; }
      }
      const done = session.respondApproval ? await session.respondApproval(command.approvalId, command.decision, command.author) : null;
      if (done === null || !done.ok)
        send({
          type: 'event',
          sessionId,
          event: { kind: 'diagnostic', level: 'warn', text: done === null ? '这个运行时不收批准回答' : `批准回答没送到：${done.error.message}` }
        });
      return;
    }
    if (command.kind === 'set_option') {
      if (command.optionId === 'model' && turnModelFences.has(sessionId)) {
        if (command.requestId) transport.sendOnOrigin(command, { type: 'option_receipt', sessionId, requestId: command.requestId, optionId: command.optionId, outcome: 'rejected' });
        return;
      }
      const epoch = generation?.operationEpoch;
      const socket = ctx.socket;
      const idle = () => {
        try { return !starting.has(sessionId) && !prompting.has(sessionId) && !promptEntries.has(sessionId)
          && !resyncLoops.has(sessionId) && !reservations.has(sessionId) && (otherOperations.get(sessionId) ?? 0) === 1
          && ((session as RuntimeSession & ResyncCapable).pendingSubagents?.() ?? 0) === 0; }
        catch { return false; }
      };
      const eligible = command.optionId === 'model' && !!command.requestId && !!generation?.ready && generation.agentId === 'opencode'
        && !!generation.startAttemptId && generation.session === session && !!socket && transport.isOrigin(command, socket)
        && !optionTails.has(sessionId) && idle();
      const previous = optionTails.get(sessionId) ?? Promise.resolve();
      const operation = previous.catch(() => undefined).then(async () => {
        if (sessions.get(sessionId) !== session || generations.get(sessionId) !== generation) return;
        const known = session.options().find((option) => option.id === command.optionId);
        if (command.requestId && known && ((known.kind === 'boolean') !== (typeof command.value === 'boolean'))) {
          transport.sendOnOrigin(command, { type: 'option_receipt', sessionId, requestId: command.requestId, optionId: command.optionId, outcome: 'rejected' });
          return;
        }
        const changed = await session.changeOption(command.optionId, command.value).catch(() => null);
        if (sessions.get(sessionId) !== session || generations.get(sessionId) !== generation) return;
        if (command.requestId) {
          let modelAttestation: { startAttemptId: string; agentSessionRef: string; modelCurrent: string } | undefined;
          if (eligible && changed?.ok && generation?.startAttemptId && generation.operationEpoch === epoch && ctx.socket === socket && idle()) {
            try {
              const ref = branchAgentSessionRefSchema.safeParse(session.nativeSessionRef?.());
              const model = sessionStartModelCurrentSchema.safeParse((session as RuntimeSession & { reportedModelCurrent?(): unknown }).reportedModelCurrent?.());
              if (ref.success && model.success && model.data === command.value && generations.get(sessionId) === generation
                && sessions.get(sessionId) === session && generation.ready && generation.operationEpoch === epoch && ctx.socket === socket && idle())
                modelAttestation = { startAttemptId: generation.startAttemptId, agentSessionRef: ref.data, modelCurrent: model.data };
            } catch { /* Missing raw evidence cannot attest. */ }
          }
          transport.sendOnOrigin(command, {
            type: 'option_receipt', sessionId, requestId: command.requestId, optionId: command.optionId,
            outcome: changed?.ok ? 'applied' : 'unknown',
            ...(changed?.ok ? { options: [...changed.value] } : {}), ...(modelAttestation ? { modelAttestation } : {})
          });
          return;
        }
        if (!changed) return;
        if (!changed.ok) {
          send({
            type: 'event',
            sessionId,
            event: { kind: 'diagnostic', level: 'error', text: changed.error.message }
          });
          return;
        }
        send({ type: 'options', sessionId, options: [...changed.value] });
      });
      optionTails.set(sessionId, operation);
      try { await operation; } finally { if (optionTails.get(sessionId) === operation) optionTails.delete(sessionId); }
      return;
    }
    if (sessions.get(sessionId) !== session) return;
    sessions.delete(sessionId);
    workspaces.delete(sessionId);
    forget(sessionId);
    ended(sessionId, session);
    ctx.providerRelay.close(sessionId);
    await closeOwnedTerminals(sessionId);
    await session.dispose();
  }

  return {
    mcpEndpoint,
    captureHello() {
      helloWitness.clear();
      const socket = ctx.socket;
      if (!socket) return;
      for (const [id, session] of sessions) {
        const generation = generations.get(id);
        if (generation?.ready && generation.startAttemptId && generation.session === session)
          helloWitness.set(id, { socket, token: generation.token });
      }
    },
    run,
    refuse(command): boolean {
      if (command.kind === 'start_session') {
        const generation = newGeneration(command);
        if (reservationOf(command.sessionId)) {
          if (keyed(command)) result(generation, 'failed', 'configuration');
          return true;
        }
        generations.set(command.sessionId, generation);
        if (keyed(command)) {
          result(generation, 'failed', 'configuration');
          generation.origin = undefined;
          if (!sessions.has(command.sessionId)) generations.delete(command.sessionId);
          return true;
        }
      } else if (command.startAttemptId !== undefined || command.dispatchAttemptId !== undefined) {
        if (command.kind === 'prompt') refusePrompt(command);
        return true;
      }
      return false;
    },
    forget,
    async closeAll(): Promise<void> {
      helloWitness.clear();
      deferredIdle.clear();
      for (const [id, reservation] of reservations) { reservation.cutting = false; releaseReservation(id, reservation); }
      for (const timer of idleTimers.values()) clearTimeout(timer);
      idleTimers.clear();
      for (const sessionId of [...resyncLoops.keys()]) stopResync(sessionId);
      for (const session of sessions.values()) await session.dispose();
      sessions.clear();
      workspaces.clear();
      sessionAgents.clear();
      sessionProviders.clear();
      startupWiring.clear();
      generations.clear();
      turnModelFences.clear();
      activePrompts.clear();
      lastActivity.clear();
      prompting.clear();
    }
  };
}
