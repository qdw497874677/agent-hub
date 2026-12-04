import type { HandoffStats } from '../handoff.ts';
import { promptMessageSource, type PromptMessageOrigin } from '../message-provenance.ts';
import { isUnknownOutcomeEnded } from '../attention.ts';
import { locationOf } from './workspaces.ts';
import { routeOf } from './machine-dirs.ts';
import { markInterrupted, type Session } from '../session.ts';
import type { JournalEntry, PromptActor, SessionEvent } from '../event.ts';
import type { RuntimeOption } from '../option.ts';
import type { SessionId } from '../ids.ts';
import { asSessionId } from '../ids.ts';
import type { DomainError } from '../errors.ts';
import type { Delivery } from '../delivery.ts';
import { conflict, forbidden, invalid, notFound, unavailable } from '../errors.ts';
import type { TurnModelSelection } from '../turn-model.ts';
import { promptOpening } from '../messaging.ts';
import type { AttachmentInput, PromptPart, StoredAttachment } from '../attachment.ts';
import { attachmentPath, base64Bytes, validateAttachments } from '../attachment.ts';
import { err, ok, type Result } from '../result.ts';
import type { Deps } from './deps.ts';
import { attemptDelivery, findDeliveryEnded } from './delivery.ts';
import { ensureHosted } from './hosting.ts';
import { projectOfSession } from './workspaces.ts';
import { recordEvent, recordSessionOptions } from './sessions.ts';
import { otherEnd } from '../session-link.ts';
import { taskBriefing, type BriefingRepo, type ProjectContext } from '../task-briefing.ts';
import { groupLayout, groupSessionRoot, isPrimaryMember, memberBriefingPath, type WorkspaceGroup } from '../workspace-group.ts';
import { withActiveTask } from './task-admission.ts';
import { admitBranchSession } from './branch-admission.ts';
import { admitHandoffIngress, handoffFirstEnded, handoffRecord, handoffWorkerEventsAllowed } from './handoff-admission.ts';

/*
 * 「会话在跑」这一侧的用例：用户发话，以及 worker 回报的一切。
 * 回报全部走 deps.queue，保证同一会话的读改写不交错。
 */

export interface PromptCommand {
  readonly sessionId: string;
  readonly text: string;
  readonly attachments?: readonly AttachmentInput[];
  /** false = 不垫任务背景（调用方已经自己写了交接简报，如换机继续）。 */
  readonly briefing?: boolean;
  /** 发这句话的人（登录态下才有）。 */
  readonly author?: { readonly id: string; readonly name: string; readonly via?: string };
  /** 可信 Hub 入口认证所得类别，不得从请求正文或 author 推导。 */
  readonly promptActor?: PromptActor;
  /** Set together only by the trusted message bus. */
  readonly messageOrigin?: PromptMessageOrigin;
  readonly messageBody?: string;
  /** 交接简报的统计（ADR 0029），存在 prompt 事件上给界面画提示条。 */
  readonly handoff?: HandoffStats;
  /** 客户端生成的幂等键：同一 (sessionId, clientMessageId) 重试只会落一条 prompt。 */
  readonly clientMessageId?: string;
  /** Set only by authenticated HTTP ingress, never request JSON. */
  readonly humanIdentity?: { readonly actorId: string; readonly loginId: string };
  readonly modelSelection?: TurnModelSelection;
}

/**
 * 发送回执（design/message-send-feedback.md §5.1）。domain 自己定义一份，
 * 不依赖 contract：协议层再把它映射成 DTO。
 * `state` 是「接收时这条消息在队列里的位置」，不是最终送达结果。
 */
export interface PromptAck {
  readonly seq: number;
  readonly deliveryId: string | null;
  readonly state: 'queued' | 'sending';
  /** 这句问话开启了第几轮：调用方拿它配 `events?sinceTurn=` 跟这一轮的进展。 */
  readonly turn: number;
}

/** 幂等只看最近这么多条事件：更早的同名 id 当成新消息（重放窗口够用，也不扫全表）。 */
const CLIENT_MESSAGE_WINDOW = 200;

/**
 * 在 journal 事件里找同一 clientMessageId 的 prompt（从新往旧，取最近一条）。
 * 纯函数，方便单测；没带 id 的老事件不会被命中。
 */
export function findClientMessage(events: readonly JournalEntry[], clientMessageId: string): JournalEntry | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const entry = events[i]!;
    if (entry.event.kind === 'prompt' && entry.event.clientMessageId === clientMessageId) return entry;
  }
  return null;
}

/** 幂等命中后回填 delivery id：只认同样 seq 的 prompt 记录，查不到就给 null。 */
async function deliveryIdOf(
  deps: Pick<Deps, 'deliveries'>,
  sessionId: SessionId,
  seq: number
): Promise<string | null> {
  if (!deps.deliveries) return null;
  const rows = await deps.deliveries.recent(sessionId, CLIENT_MESSAGE_WINDOW);
  let found: string | null = null;
  for (const row of rows) if (row.kind === 'prompt' && row.seq === seq) found = row.id;
  return found;
}

/**
 * 附件拆成两份：journal 里的元数据，和发给 worker 的内容块。
 * 落盘由会话所在的 Worker 做（它收到 prompt 时先写进项目目录再交给 agent）：
 * 项目目录可能在别的机器上，Server 不往那里写。
 * 能力矩阵里 attachments 为 denied 的 agent 直接拒，原因原样给用户看。
 */
async function prepareAttachments(
  deps: Pick<Deps, 'agents' | 'now' | 'projects' | 'tasks' | 'workspaces' | 'workspaceGroups' | 'bots'>,
  session: Session,
  inputs: readonly AttachmentInput[]
): Promise<Result<{ stored: StoredAttachment[]; parts: PromptPart[] }, DomainError>> {
  if (inputs.length === 0) return ok({ stored: [], parts: [] });
  const valid = validateAttachments(inputs);
  if (!valid.ok) return valid;
  const descriptor = deps.agents.descriptor(session.agentId);
  const capability = descriptor?.capabilities.attachments;
  if (capability?.state === 'denied') return err(invalid(capability.reason ?? '这个 agent 不接收附件'));
  const project = await projectOfSession(deps, session);
  if (!project) return err(notFound('会话所属项目不存在'));
  const { root } = await locationOf(deps, project, session);
  const at = deps.now();
  const stored: StoredAttachment[] = [];
  const parts: PromptPart[] = [];
  for (const [index, input] of inputs.entries()) {
    if (input.kind === 'mention') {
      const name = input.path.split('/').pop() ?? input.path;
      stored.push({ kind: 'mention', name, path: input.path });
      parts.push({ kind: 'mention', name, path: `${root}/${input.path}` });
      continue;
    }
    const path = attachmentPath(session.id, index, at, input.name);
    stored.push({ kind: input.kind, name: input.name, path, mimeType: input.mimeType, bytes: base64Bytes(input.data) });
    parts.push({ ...input, path: `${root}/${path}` });
  }
  return ok({ stored, parts });
}

/**
 * 会话连线：每轮 prompt 前把“显式连接了谁”告诉 agent。
 * 只读 links，不碰消息表；连接是谁建的、有没有方向都不影响这里。
 */
async function peerBriefingFor(
  deps: Pick<Deps, 'links' | 'sessions'>,
  session: Session
): Promise<string | null> {
  if (!deps.links) return null;
  const links = await deps.links.forSession(session.id);
  if (links.length === 0) return null;
  const lines: string[] = [];
  for (const link of links.slice(0, 20)) {
    const peerId = otherEnd(link, session.id);
    if (!peerId) continue;
    const peer = await deps.sessions.byId(peerId);
    if (!peer || peer.status === 'failed') continue;
    const first = await deps.sessions.firstPrompt(peer.id);
    const opening = first?.event.kind === 'prompt' ? promptOpening(first.event.text).slice(0, 120) : '';
    const title = peer.title ? `「${peer.title}」` : '';
    lines.push(`- session:${peer.id} · ${peer.agentId}${title}${opening ? ` · 首句：${opening}` : ''} · ${peer.status}`);
  }
  if (lines.length === 0) return null;
  return `已连接的会话（只有这些会话能和你互发消息；需要时用 agent.send / agent.ask）：\n${lines.join('\n')}`;
}

/** 发消息：先记下「用户说了什么」，再确保有人托管，最后才叫 agent。 */
type PromptSessionDeps = Pick<Deps,'botDirect' | 'threadWriter'> & Pick<
  Deps,
  'agents' | 'artifacts' | 'fs' | 'gateway' | 'hosting' | 'now' | 'projects' | 'queue' | 'sessions' | 'stream' | 'tasks' | 'taskGate' | 'workspaces' | 'workspaceGroups' | 'bots'
> & Partial<Pick<Deps, 'workLog' | 'memoryGuidance' | 'sessionInstructions' | 'deliveries' | 'links' | 'peerBriefing' | 'branchAttempts' | 'agentHandoffs' | 'plannedWorktreeGuard' | 'modelResumes' | 'humanPrompts' | 'turnModels'>>;

export async function promptSessionUseCase(
  deps: PromptSessionDeps,
  command: PromptCommand,
  admission?: (input: { event: Extract<SessionEvent, { kind: 'prompt' }>; payload: Delivery['payload']; now: number }) => Promise<Result<{ ack: PromptAck; publishedSession: Session | null; publishedEvent?: Extract<SessionEvent, { kind: 'prompt' }> }, DomainError>>
): Promise<Result<PromptAck, DomainError>> {
  const deliveryDeps = deps;
  if (deps.threadWriter?.isBound(command.sessionId)) return err(conflict('请从对话发送，不支持直接向执行段写入'));
  if (command.modelSelection && (!command.humanIdentity || !deps.humanPrompts || !deps.turnModels || !deps.deliveries)) return err(unavailable('模型选择暂不可用'));
  if (command.humanIdentity && command.clientMessageId?.startsWith('diff-review:')) return err(invalid('clientMessageId 使用了保留前缀'));
  if (deps.botDirect?.isBound(command.sessionId)) return err(forbidden('请通过本人获准的 Bot 项目会话发送'));
  if (command.messageOrigin !== undefined && typeof command.messageBody !== 'string') return err(invalid('消息正文缺失'));
  // Reserved for internally admitted reviews; public prompt IDs cannot impersonate them.
  if (!admission && command.clientMessageId?.startsWith('diff-review:')) return err(invalid('clientMessageId 使用了保留前缀'));
  const sessionId = asSessionId(command.sessionId);
  const session = await deps.sessions.byId(sessionId);
  if (!session) return err(notFound('会话不存在'));
  if (command.modelSelection) {
    if (session.agentId !== 'opencode' || command.modelSelection.agentId !== session.agentId || session.botId || !deps.turnModels?.admit) return err(conflict('当前会话不支持逐条模型选择'));
    try { if (!await deps.turnModels.admit(session)) return err(conflict('当前会话不支持逐条模型选择')); }
    catch { return err(unavailable('无法确认会话是否支持逐条模型选择')); }
  }
  const fingerprint = JSON.stringify({ text: command.text, attachments: (command.attachments ?? []).map((a) => a.kind === 'mention' ? [a.kind, a.path] : [a.kind, a.name, a.mimeType, a.data]), modelSelection: command.modelSelection ? [command.modelSelection.agentId, command.modelSelection.model] : null });
  const ingressDeps = command.humanIdentity && deps.turnModels?.allowIngress(sessionId) ? { ...deps, modelResumes: undefined } : deps;
  const ingress = await admitHandoffIngress(ingressDeps, sessionId, command.clientMessageId);
  if (!ingress.ok) return ingress;
  if (admission && !deps.deliveries) return err(unavailable('送达队列不可用，暂时不能继续'));
  if (!deps.deliveries) {
    const handoff = await handoffRecord(deps, sessionId);
    if (!handoff.ok) return handoff;
    if (handoff.value) return err(unavailable('无法确认交接送达状态，暂时不能继续'));
  }

  // 幂等（§5.3）：客户端超时重试用同一个 clientMessageId。已经收过就只回执，
  // 不再写 journal、不再派发；没带 id 的老调用方行为完全不变。
  if (!admission && (!command.humanIdentity || !deps.humanPrompts) && command.clientMessageId !== undefined) {
    if (await deps.humanPrompts?.hasReceipt(sessionId, command.clientMessageId)) return err(conflict('消息编号已被其他请求使用'));
    const hit = findClientMessage(await deps.sessions.tail(sessionId, CLIENT_MESSAGE_WINDOW), command.clientMessageId);
    if (hit) {
      return ok({ seq: hit.seq, deliveryId: await deliveryIdOf(deps, sessionId, hit.seq), state: 'queued', turn: session.turn });
    }
  }
  if (!admission && command.humanIdentity && deps.humanPrompts && command.clientMessageId !== undefined) {
    const prior = await deps.humanPrompts.lookup(sessionId, command.clientMessageId, command.humanIdentity.actorId, fingerprint);
    if (prior.kind === 'conflict') return err(conflict('消息编号已被其他请求使用'));
    if (prior.kind === 'replay') return ok(prior.ack);
  }

  const admitted = await admitBranchSession(ingressDeps, sessionId);
  if (!admitted.ok) return admitted;
  if (command.humanIdentity && deps.humanPrompts && deps.deliveries && !admission) {
    const identity = command.humanIdentity;
    const store = deps.humanPrompts;
    const deliveries = deps.deliveries;
    let admittedDelivery: Delivery | undefined;
    const replay = command.clientMessageId === undefined ? undefined : async () => {
      const prior = await store.lookup(sessionId, command.clientMessageId!, identity.actorId, fingerprint);
      return prior.kind === 'missing' ? null : prior.kind === 'conflict' ? err(conflict('消息编号已被其他请求使用')) : ok(prior.ack);
    };
    const result = await withActiveTask(deps, session.taskId, () => promptSessionAdmitted(deps, command, session, sessionId, async ({ event, payload, now }) => {
      const body = { ...(payload as object), ...(command.modelSelection ? { modelSelection: command.modelSelection, modelActorId: identity.actorId, modelLoginId: identity.loginId } : {}) };
      const stored = await store.admit({ sessionId, actorId: identity.actorId, clientMessageId: command.clientMessageId, fingerprint, event, payload: body, deliveryId: randomDeliveryId(), now });
      if (stored.kind === 'conflict') return err(conflict('消息编号已被其他请求使用'));
      if (stored.kind === 'replay') return ok({ ack: stored.ack, publishedSession: null });
      if (stored.send) admittedDelivery = stored.delivery;
      return ok({ ack: stored.ack, publishedSession: stored.session, publishedEvent: stored.event });
    }, replay));
    if (result.ok && admittedDelivery) void attemptDelivery({ ...deliveryDeps, deliveries }, admittedDelivery).catch(() => undefined);
    return result;
  }
  if (command.modelSelection) return err(unavailable('模型选择暂不可用'));
  return withActiveTask(deps, session.taskId, () => promptSessionAdmitted(deps, command, session, sessionId, admission));
}

async function promptSessionAdmitted(
  deps: PromptSessionDeps,
  command: PromptCommand,
  session: Session,
  sessionId: SessionId,
  admission?: (input: { event: Extract<SessionEvent, { kind: 'prompt' }>; payload: Delivery['payload']; now: number }) => Promise<Result<{ ack: PromptAck; publishedSession: Session | null; publishedEvent?: Extract<SessionEvent, { kind: 'prompt' }> }, DomainError>>,
  replay?: () => Promise<Result<PromptAck, DomainError> | null>
): Promise<Result<PromptAck, DomainError>> {
  const attachments = command.attachments ?? [];
  if (command.text.trim() === '' && attachments.length === 0) return err(invalid('消息不能为空'));
  if (admission) {
    return deps.queue.run(sessionId, async () => {
      const ingressDeps = command.humanIdentity && deps.turnModels?.allowIngress(sessionId) ? { ...deps, modelResumes: undefined } : deps;
      const ingress = await admitHandoffIngress(ingressDeps, sessionId, command.clientMessageId);
      if (!ingress.ok) return ingress;
      const admitted = await admitBranchSession(ingressDeps, sessionId);
      if (!admitted.ok) return admitted;
      const current = await deps.sessions.byId(sessionId);
      if (!current) return err(notFound('会话不存在'));
      if (command.modelSelection && (current.agentId !== command.modelSelection.agentId || current.agentId !== 'opencode' || current.botId || !deps.turnModels?.admit || !await deps.turnModels.admit(current))) return err(conflict('当前会话不支持逐条模型选择'));
      const previous = await replay?.();
      if (previous) return previous;
      const prepared = await prepareAttachments(deps, current, attachments);
      if (!prepared.ok) return prepared;
      const { stored, parts } = prepared.value;
      const briefing = current.lastSeq === 0 && command.briefing !== false ? await briefingFor(deps, current) : null;
      const instructions = current.lastSeq === 0 && deps.sessionInstructions ? await deps.sessionInstructions(sessionId).catch(() => null) : null;
      const peers = deps.peerBriefing ? await deps.peerBriefing(current).catch(() => null) : await peerBriefingFor(deps, current);
      const membersNote = await comboMembersNoteFor(deps, current, briefing !== null, false);
      const guidance = current.lastSeq === 0 && deps.memoryGuidance ? deps.memoryGuidance : null;
      const text = [instructions, guidance?.text, briefing, peers, membersNote, command.text].filter((part): part is string => Boolean(part)).join('\n\n');
      const event: Extract<SessionEvent, { kind: 'prompt' }> = {
        kind: 'prompt', text: command.messageOrigin ? command.messageBody! : command.text,
        ...(stored.length > 0 ? { attachments: stored } : {}),
        ...(!command.messageOrigin && command.author ? { author: { id: command.author.id, name: command.author.name, ...(command.author.via ? { via: command.author.via } : {}) } } : {}),
        ...(command.messageOrigin ? { messageSource: promptMessageSource(command.messageOrigin) } : {}),
        ...(command.promptActor === 'account' || command.promptActor === 'token' || command.promptActor === 'system' || command.promptActor === 'unknown' ? { promptActor: command.promptActor } : {}),
        ...(command.handoff ? { handoff: command.handoff } : {}),
        ...(command.clientMessageId !== undefined ? { clientMessageId: command.clientMessageId } : {})
      };
      const result = await admission({ event, payload: { text, parts, ...(command.messageOrigin ? { messageOrigin: command.messageOrigin } : {}) }, now: deps.now() });
      if (!result.ok) return result;
      const published = result.value.publishedSession;
      if (published) {
        deps.stream.publish({ sessionId, seq: published.lastSeq, event: result.value.publishedEvent ?? event, status: published.status });
        if (guidance) await guidance.injected(sessionId, guidance.version).catch(() => undefined);
        // Do not clear a pending members briefing here: group changes are not
        // protected by the session queue and could otherwise be lost after admission.
      }
      return ok(result.value.ack);
    });
  }
  const prepared = await prepareAttachments(deps, session, attachments);
  if (!prepared.ok) return prepared;
  const { stored, parts } = prepared.value;
  // 新会话第一句：给 agent 垫上任务背景（目标、摘要、最近交接）。用户看到的仍是原话。
  const briefing = session.lastSeq === 0 && command.briefing !== false ? await briefingFor(deps, session) : null;
  // bot 的职责说明（系统提示）：同样只在新会话第一句垫一次，放在最前面
  const instructions = session.lastSeq === 0 && deps.sessionInstructions ? await deps.sessionInstructions(sessionId).catch(() => null) : null;
  // 每次发话都告诉它“现在连着谁”，连接变化下一轮就生效；没有连线时完全不加。
  const peers = deps.peerBriefing ? await deps.peerBriefing(session).catch(() => null) : await peerBriefingFor(deps, session);
  const membersNote = await comboMembersNoteFor(deps, session, briefing !== null);

  // 反过来的话，agent 起不来时用户那句问话就凭空消失了——
  // 专注对话里会是一条没有提问的回答。
  const logged = await deps.queue.run(sessionId, async () => {
    const ingress = await admitHandoffIngress(deps, sessionId, command.clientMessageId);
    if (!ingress.ok) return ingress;
    // A human admission may have won after the initial legacy replay lookup.
    if (command.clientMessageId !== undefined && await deps.humanPrompts?.hasReceipt(sessionId, command.clientMessageId)) return err(conflict('消息编号已被其他请求使用'));
    // A queued prompt is not evidence that an interrupted in-flight turn is alive.
    // This exact query and the journal append share the session queue.
    const inFlight = await deps.deliveries?.inFlight(sessionId);
    const preserveInterrupted = inFlight != null && !(await findDeliveryEnded(deps, inFlight));
    return recordEvent(deps, { sessionId, preserveInterrupted, event: {
        kind: 'prompt',
        text: command.messageOrigin ? command.messageBody! : command.text,
        ...(stored.length > 0 ? { attachments: stored } : {}),
        ...(!command.messageOrigin && command.author ? { author: { id: command.author.id, name: command.author.name, ...(command.author.via ? { via: command.author.via } : {}) } } : {}),
        ...(command.messageOrigin ? { messageSource: promptMessageSource(command.messageOrigin) } : {}),
        ...(command.promptActor === 'account' || command.promptActor === 'token' || command.promptActor === 'system' || command.promptActor === 'unknown' ? { promptActor: command.promptActor } : {}),
        ...(command.handoff ? { handoff: command.handoff } : {}),
        ...(command.clientMessageId !== undefined ? { clientMessageId: command.clientMessageId } : {})
      } });
  });
  if (!logged.ok) return logged;

  if (deps.deliveries) {
    const deliveries = deps.deliveries;
    // ADR 0031：先进送达队列再送。前面还有没送达的，就只排队，不越过它。
    const guidance = session.lastSeq === 0 && deps.memoryGuidance ? deps.memoryGuidance : null;
    const text = [instructions, guidance?.text, briefing, peers, membersNote, command.text].filter((part): part is string => Boolean(part)).join('\n\n');
    if (guidance) await guidance.injected(sessionId, guidance.version).catch(() => undefined);
    const now = deps.now();
    // 人的话已经在上面落进 journal。认领必须是送达队列里的一次写入：
    // 先 pendingFor 再 save 时，两条并发都会看见空队列，各派一次给 worker。
    // 不在写 journal 之前认领：排队的那句也得留在会话里，不能因为抢不到队首就丢掉。
    const claimed = await deliveries.claimPrompt({
      id: randomDeliveryId(), sessionId, seq: logged.value.lastSeq, kind: 'prompt', payload: { text, parts, ...(command.messageOrigin ? { messageOrigin: command.messageOrigin } : {}) },
      state: 'queued', attempt: 0, nextAt: now, lastError: null, createdAt: now, updatedAt: now
    });
    const ack: PromptAck = {
      seq: logged.value.lastSeq,
      deliveryId: claimed.delivery.id,
      state: 'queued',
      turn: logged.value.turn
    };
    if (!claimed.send) return ok(ack);
    // 已进 journal + 队列：先回执，派发在后台跑；失败由 delivery/ended 记录，不再变成 HTTP 错误
    // （design/message-send-feedback.md §5.2）。attemptDelivery 自己负责把 delivery 记成
    // sending/queued/delivered/undelivered，未送达时补 ended(failed)，所以这里不用兜底。
    void attemptDelivery({ ...deps, deliveries }, claimed.delivery).catch(() => undefined);
    return ok(ack);
  }

  const hosted = await ensureHosted(deps, session);
  if (!hosted.ok) return failTurn(deps, sessionId, hosted.error);
  // 记忆（ADR 0019）：第一轮只垫一行静态引导，内容靠 agent 自己 memory_search；垫了就记审计
  const guidance = session.lastSeq === 0 && deps.memoryGuidance ? deps.memoryGuidance : null;
  const text = [instructions, guidance?.text, briefing, peers, membersNote, command.text].filter((part): part is string => Boolean(part)).join('\n\n');
  if (guidance) await guidance.injected(sessionId, guidance.version).catch(() => undefined);
  const sent = await deps.gateway.dispatch({ kind: 'prompt', sessionId, text, parts, ...(command.messageOrigin ? { messageOrigin: command.messageOrigin } : {}) });
  return sent.ok ? ok({ seq: logged.value.lastSeq, deliveryId: null, state: 'sending', turn: logged.value.turn }) : failTurn(deps, sessionId, sent.error);
}

/**
 * 问话已经落盘、却没送到 agent：补一条 ended(failed) 把这一轮收掉。
 * 不收的话会话停在「运行中」，界面一直转圈，停滞检测也会误报。
 */
async function failTurn(
  deps: Pick<Deps, 'artifacts' | 'now' | 'queue' | 'sessions' | 'stream'>,
  sessionId: SessionId,
  error: DomainError
): Promise<Result<PromptAck, DomainError>> {
  await deps.queue.run(sessionId, () =>
    recordEvent(deps, { sessionId, event: { kind: 'ended', outcome: 'failed', reason: `发送失败：${error.message}` } })
  );
  return err(error);
}

async function briefingFor(
  deps: Pick<Deps, 'tasks'> & Partial<Pick<Deps, 'workLog' | 'projects' | 'workspaces' | 'workspaceGroups' | 'plannedWorktreeGuard'>>,
  session: Session
): Promise<string | null> {
  if (!session.taskId || !deps.workLog) return null;
  const task = await deps.tasks.byId(session.taskId);
  if (!task) return null;
  const project = deps.projects ? await deps.projects.byId(task.projectId) : null;
  const localSingle = !session.groupId && !!session.workspaceId && deps.plannedWorktreeGuard?.forOutput(session.workspaceId)?.source === 'local';
  const context = project
    ? {
        name: project.name,
        repoUrl: localSingle ? null : project.repo?.url ?? null,
        description: project.description,
        ...(localSingle ? { localWorkspace: true } : {}),
        ...(await comboBriefing(deps, session))
      }
    : null;
  return taskBriefing(task, await deps.workLog.list(task.id, { limit: 6 }), context);
}

/** 组合会话才带成员清单；单仓或组不在了就省略，保持原来只写一个仓库地址。 */
async function comboBriefing(
  deps: Partial<Pick<Deps, 'workspaces' | 'workspaceGroups'>>,
  session: Session
): Promise<Pick<ProjectContext, 'workspaceRoot' | 'repos' | 'groupLayout'> | Record<string, never>> {
  const packed = await comboMemberContext(deps, session);
  if (!packed) return {};
  return { workspaceRoot: packed.workspaceRoot, repos: packed.repos, groupLayout: packed.groupLayout };
}

async function comboMemberContext(
  deps: Partial<Pick<Deps, 'workspaces' | 'workspaceGroups'>>,
  session: Session
): Promise<{ workspaceRoot: string; repos: BriefingRepo[]; groupLayout: 'amp' | 'flat'; group: WorkspaceGroup } | null> {
  if (!session.groupId || !deps.workspaceGroups) return null;
  const group = await deps.workspaceGroups.byId(session.groupId);
  if (!group || group.root === '') return null;
  const repos: BriefingRepo[] = [];
  for (const member of group.members) {
    const workspace = deps.workspaces ? await deps.workspaces.byId(member.workspaceId) : null;
    repos.push({
      name: member.name,
      path: workspace?.path ?? `${group.root}/${member.name}`,
      relativePath: memberBriefingPath(group, member),
      url: workspace?.repoUrl ?? null,
      branch: workspace?.branch ?? null,
      primary: isPrimaryMember(group, member)
    });
  }
  return { workspaceRoot: groupSessionRoot(group), repos, groupLayout: groupLayout(group), group };
}

/** 第一轮已经写进任务背景；之后只在成员清单刚变过时再垫一段。 */
async function comboMembersNoteFor(
  deps: Partial<Pick<Deps, 'workspaces' | 'workspaceGroups'>>,
  session: Session,
  alreadyInBriefing: boolean,
  clearPending = true
): Promise<string | null> {
  const packed = await comboMemberContext(deps, session);
  if (!packed) return null;
  const pending = packed.group.pendingBriefing === true;
  if (pending && clearPending && deps.workspaceGroups) {
    await deps.workspaceGroups.save({ ...packed.group, pendingBriefing: false });
  }
  const should = session.lastSeq === 0 || pending;
  if (!should || alreadyInBriefing) return null;
  return formatComboMembersNote(packed);
}

export function formatComboMembersNote(input: { workspaceRoot: string; repos: readonly BriefingRepo[]; groupLayout?: 'amp' | 'flat' }): string {
  const lines = [`[agent-hub] 当前组合工作目录：${input.workspaceRoot}`, '仓库：'];
  for (const repo of input.repos) {
    const bits = [repo.name, repo.relativePath ?? repo.path];
    if (repo.primary) bits.push('主仓库');
    if (repo.branch) bits.push(`分支 ${repo.branch}`);
    lines.push(`- ${bits.join('  ')}`);
  }
  lines.push(
    input.groupLayout === 'amp'
      ? '工作目录是主仓库（.），其他仓库在 ../repos/<name>。'
      : '工作目录是容器根，每个子目录是独立的 git 仓库。'
  );
  lines.push('[/组合工作目录]');
  return lines.join('\n');
}

/**
 * 字节数要能摸到磁盘的一侧来量。远程项目由 Worker 量好了再报上来；
 * 只有目录在 Server 本机的项目才由 Server 自己 stat。
 */
async function withBytes(
  deps: Pick<Deps, 'fs' | 'gateway' | 'sessions' | 'tasks' | 'projects' | 'workspaces' | 'workspaceGroups' | 'bots'>,
  sessionId: SessionId,
  event: SessionEvent
): Promise<SessionEvent> {
  if (event.kind !== 'artifact') return event;
  const session = await deps.sessions.byId(sessionId);
  const project = session ? await projectOfSession(deps, session) : null;
  if (!project || !session) return event;
  const workspace = await locationOf(deps, project, session);
  if ((await routeOf(deps, workspace.workerId)) !== null) return event;
  const absolute = event.path.startsWith('/') ? event.path : `${workspace.root}/${event.path}`;
  const bytes = await deps.fs.stat(absolute);
  return bytes === null ? event : { ...event, bytes };
}

/**
 * worker 推上来一条事件：补字节数，然后按会话串行落盘（并发会撞 seq，见 ADR 0004）。
 *
 * `ended` 是唯一会推进回合 / 触发收尾钩子的事件，所以在会话锁里先过一道送达闸门：
 * - 有在途送达时，不带 `deliveryId` 的 ended 一律丢弃（旧 Worker / 状态帧不能提前收回合）。
 * - 带 `deliveryId` 的 ended 只接受和当前在途 id 完全相同、且 journal 里还没有同 id 终态的那一条；
 *   迟到 A 收不掉 B，重复帧也不会落第二次。
 * - 在途送达不会在这里收掉：fake / Feishu / checkpoint 等收尾钩子挂在 ended 的 stream 上，
 *   必须等它们跑完、`inbox` 调 `releaseAfterTurn` 时才由那里 `finishSending` 放行下一句。
 * - 没有在途送达时仍放行未带 id 的 ended；但如果最近一条 delivered 已经有自己的 keyed 终态，
 *   说明它只是生命周期重复帧，不再改状态 / 触发钩子。
 * 直接调用或未启用队列（没有 `deliveries`）仍走原来的无闸门路径。
 */
export function ingestWorkerEvent(
  deps: Pick<Deps, 'artifacts' | 'deliveries' | 'fs' | 'gateway' | 'now' | 'projects' | 'queue' | 'sessions' | 'stream' | 'tasks' | 'workspaces' | 'workspaceGroups' | 'bots' | 'agentHandoffs' | 'modelResumes'>,
  sessionId: SessionId,
  event: SessionEvent
): Promise<Result<Session, DomainError>> {
  return deps.queue.run(sessionId, () => ingestWorkerEventClaimed(deps, sessionId, event, false));
}

type IngestDeps = Parameters<typeof ingestWorkerEvent>[0];

/** Ingest a receipt only against its durable dispatch fence; duplicates ACK only the same event. */
export function ingestTurnReceipt(
  deps: IngestDeps, workerId: string, sessionId: SessionId, startAttemptId: string, dispatchAttemptId: string,
  event: Extract<SessionEvent, { kind: 'ended' }>
): Promise<boolean> {
  return deps.queue.run(sessionId, async () => {
    if (!workerId || !startAttemptId || !dispatchAttemptId || !event.deliveryId || isUnknownOutcomeEnded(event) || !deps.deliveries) return false;
    const session = await deps.sessions.byId(sessionId);
    if (!session || session.workerId !== workerId) return false;
    const delivery = await deps.deliveries.byId(event.deliveryId);
    if (!delivery || delivery.sessionId !== sessionId || (delivery.state !== 'sending' && delivery.state !== 'delivered')) return false;
    const binding = await deps.deliveries.dispatchBinding(delivery.id);
    if (!binding || binding.workerId !== workerId || binding.startAttemptId !== startAttemptId || binding.dispatchAttemptId !== dispatchAttemptId) return false;
    const canonical = (value: SessionEvent) => JSON.stringify(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
    const same = (stored: SessionEvent) => canonical(stored) === canonical(event);
    const existing = await findDeliveryEnded(deps, delivery);
    if (existing) return same(existing.event);
    if (delivery.state !== 'sending') return false;
    await ingestWorkerEventClaimed(deps, sessionId, event, true);
    const recorded = await findDeliveryEnded(deps, delivery);
    return !!recorded && same(recorded.event);
  });
}

async function ingestWorkerEventClaimed(deps: IngestDeps, sessionId: SessionId, event: SessionEvent, receipt: boolean): Promise<Result<Session, DomainError>> {
    const session = await deps.sessions.byId(sessionId);
    if (!session) return err(notFound('会话不存在'));
    if (await deps.modelResumes?.byId(sessionId)) return ok(session);
    if (!(await handoffWorkerEventsAllowed(deps, sessionId))) return ok(session);

    const deliveries = deps.deliveries;
    // Uncertainty is historical display data, not a keyed terminal receipt.
    if (event.kind === 'ended' && event.deliveryId !== undefined && isUnknownOutcomeEnded(event)) return ok(session);
    if (event.kind === 'ended' && deliveries) {
      const inFlight = await deliveries.inFlight(sessionId);
      if (!receipt && inFlight && await deliveries.dispatchBinding(inFlight.id)) return ok(session);
      if (event.deliveryId !== undefined) {
        // 精确匹配才收：A 的迟到 ended 不能放掉 B。
        if (!inFlight || inFlight.id !== event.deliveryId) return ok(session);
        // 同 id 的 ended 已经落过盘、只是还没到 release：重复帧不再写第二遍。
        if (await findDeliveryEnded(deps, inFlight)) return ok(session);
      } else if (inFlight) {
        // 旧协议 / 状态帧：有持久在途送达时，不能拿它推进回合或触发收尾。
        return ok(session);
      } else {
        // 没有在途时，最近一条 delivered 若已有自己的 keyed 终态，裸 ended 只是
        // 迟到的 idle / 生命周期帧；不能让它再改一次状态或跑一遍收尾钩子。
        const recent = await deliveries.recent(sessionId, 200);
        const lastDelivered = [...recent].reverse().find((d) => d.state === 'delivered');
        if (lastDelivered && (await findDeliveryEnded(deps, lastDelivered))) return ok(session);
      }
    }

    // 注意：这里不调用 finishSending。ended 落盘后先让 hooks 跑，显式 releaseAfterTurn
    // 才精确收掉 sending 并放行下一句；否则 1s 泵可能在钩子完成前就送出 B。
    // Worker 事件不可信：不能让它写入 Hub 的发起类别。
    let safeEvent = event.kind === 'prompt' ? (({ promptActor: _ignored, messageSource: _ignoredSource, queuedBehindInterrupted: _ignoredQueued, ...rest }) => rest)(event) : event;
    // The stall observers attribute their own warnings. Worker events cannot
    // suppress those warnings by claiming to be one.
    if (safeEvent.kind === 'diagnostic' && safeEvent.stallTurn !== undefined) return ok(session);
    if (safeEvent.kind === 'ended' && isUnknownOutcomeEnded(safeEvent) && safeEvent.outcomeUnknown === undefined) {
      safeEvent = { ...safeEvent, outcomeUnknown: true };
    }
    if (safeEvent.kind === 'diagnostic' && safeEvent.uncertainDeliveryId !== undefined) {
      const inFlight = await deliveries?.inFlight(sessionId);
      if (!inFlight || inFlight.sessionId !== sessionId || inFlight.id !== safeEvent.uncertainDeliveryId
        || await findDeliveryEnded(deps, inFlight)) return ok(session);
      safeEvent = { kind: 'diagnostic', level: 'warn', text: '暂未确认这一轮的结果', uncertainDeliveryId: inFlight.id };
    }
    if (safeEvent.kind === 'text' && safeEvent.firstOutputDeliveryId !== undefined) {
      let valid = false;
      try {
        const inFlight = deliveries && safeEvent.delta.length > 0 && safeEvent.subagentId === undefined
          ? await deliveries.inFlight(sessionId)
          : null;
        // Only an exact, still-open delivery can attest this output.
        valid = !!inFlight && inFlight.sessionId === sessionId && inFlight.id === safeEvent.firstOutputDeliveryId
          && !(await findDeliveryEnded(deps, inFlight));
      } catch {
        // Lookup failures cannot attest the marker, but must not discard the text.
      }
      if (!valid) {
        const { firstOutputDeliveryId: _ignored, ...text } = safeEvent;
        safeEvent = text;
      }
    }
    return recordEvent(deps, {
      sessionId,
      event: await withBytes(deps, sessionId, safeEvent)
    });
}

/**
 * worker 报上来可调项的全量当前值。它不是事件：不进 journal、不占 seq。
 * 走同一条串行队列，这样「改动请求」和「agent 的回报」不会互相覆盖。
 */
export function ingestWorkerOptions(
  deps: Pick<Deps, 'now' | 'queue' | 'sessions' | 'agentHandoffs' | 'deliveries' | 'modelResumes'>,
  sessionId: SessionId,
  options: readonly RuntimeOption[]
): Promise<Result<Session, DomainError>> {
  return deps.queue.run(sessionId, async () => {
    if (await deps.modelResumes?.byId(sessionId)) {
      const session = await deps.sessions.byId(sessionId);
      return session ? ok(session) : err(notFound('会话不存在'));
    }
    if (!(await handoffWorkerEventsAllowed(deps, sessionId))) {
      const session = await deps.sessions.byId(sessionId);
      return session ? ok(session) : err(notFound('会话不存在'));
    }
    return recordSessionOptions(deps, { sessionId, options });
  });
}

/** agent 自己的会话号：resume 时要原样还给它。 */
export function ingestAgentSessionRef(
  deps: Pick<Deps, 'sessions' | 'queue' | 'now' | 'branchAttempts' | 'agentHandoffs' | 'deliveries' | 'modelResumes'>,
  sessionId: SessionId,
  agentSessionRef: string
): Promise<Result<Session, DomainError>> {
  return deps.queue.run(sessionId, async () => {
    const session = await deps.sessions.byId(sessionId);
    if (!session) return err(notFound('会话不存在'));
    if (await deps.modelResumes?.byId(sessionId)) return ok(session);
    if (!(await handoffWorkerEventsAllowed(deps, sessionId))) return ok(session);
    // 新分叉的原生引用只由带凭据的结果确定；普通帧不能取代它或替未决分叉确认。
    if (await deps.branchAttempts?.bySession(sessionId)) return ok(session);
    const next = { ...session, agentSessionRef, updatedAt: deps.now() };
    await deps.sessions.save(next);
    return ok(next);
  });
}

/** `idle` = 这一轮结束了，进程还活着（保活），托管不撤。 */
export type RuntimeStatus = 'running' | 'idle' | 'ended' | 'gone';

/**
 * worker 报运行状态。只有真结束（ended / gone）才不再算托管；状态也要推给界面：
 * 从「发出提问」到「agent 说出第一个字」之间可能十几秒，界面不能还挂着上一次的「完成」。
 */
export async function ingestRuntimeStatus(
  deps: Pick<Deps, 'sessions' | 'hosting' | 'stream' | 'now' | 'agentHandoffs' | 'deliveries'>,
  sessionId: SessionId,
  status: RuntimeStatus
): Promise<void> {
  if (!(await handoffWorkerEventsAllowed(deps, sessionId))) return;
  if (status === 'ended' || status === 'gone') deps.hosting.drop(sessionId);
  const session = await deps.sessions.byId(sessionId);
  if (!session) return;
  // 提问会把状态置成 running（applyEvent），所以进程没来得及发 ended 事件就退出时，
  // 不能继续挂着 running——否则界面一直显示「正在回复」，删除/收起也一直被 409 挡住。
  if ((status === 'ended' || status === 'gone') && session.status === 'running') {
    const next = markInterrupted(session, deps.now());
    await deps.sessions.save(next);
    deps.stream.publish({ sessionId, seq: next.lastSeq, event: null, status: next.status });
    return;
  }
  // worker 说 running / idle / ended / gone；除了 running，其余以库里已落盘的状态为准
  // （idle 是回合结束了，会话状态语义仍是 done / running，不外泄成新的状态）。
  const next = status === 'running' ? 'running' : session.status;
  deps.stream.publish({ sessionId, seq: session.lastSeq, event: null, status: next });
}

/**
 * 一台 Worker 发来的会话帧算不算数：会话必须落在它身上。
 * 落点为 null 的老会话（多机之前建的）照旧收——它们只可能在原来那台唯一的机器上。
 * 不核对的话，任何连上来的 Worker 都能往别人的会话里写输出、改状态、换 agent 会话引用。
 */
export async function frameAccepted(
  deps: Pick<Deps, 'sessions'>,
  workerId: string,
  sessionId: SessionId
): Promise<boolean> {
  const session = await deps.sessions.byId(sessionId);
  return session !== null && (session.workerId === null || session.workerId === workerId);
}

/**
 * 某台 Worker 掉线：只有**它**手上的会话不再有人托管。
 * 其它机器上的会话照跑——多机之前这里是 `clear()`，一台掉线全体失联。
 * 落点为 null 的老会话按「在唯一那台上」处理，一并划掉。
 *
 * 必须同步划：以前先 await 一次 listAll 再逐条 drop，Worker 秒重连时
 * `workerAttached` 刚接回的会话会被这次迟到的掉线清掉，下一句话又 resume 出第二个 agent 进程。
 *
 * 库里只在「该机 + 仍是 running」时才条件降级（`markInterrupted` 带 WHERE status='running'），
 * 不整行 save：listAll 到写回之间重连把状态改回 running 的，不会被这里的一次旧快照覆盖。
 * 落点为 null 的老会话不知道归哪台，跳过——只由 `hosting.dropWorker` 清托管。
 */
export async function workerGone(
  deps: Pick<Deps, 'hosting' | 'sessions' | 'stream' | 'now' | 'agentHandoffs' | 'deliveries'>,
  workerId: string
): Promise<number> {
  const dropped = deps.hosting.dropWorker(workerId);
  // 托管撤了，但库里的 status 还挂着 running（提问时置的）——进程已经随这台机器没了，
  // 不收回来界面会永远显示「正在回复」，删除/收起也一直被 409 挡着。
  // 若是网络抖动、Worker 秒回，`workerAttached` 会把真还活着的会话再拉回 running。
  for (const session of await deps.sessions.listAll()) {
    if (session.status !== 'running') continue;
    if (session.workerId === null || session.workerId !== workerId) continue;
    if (!(await handoffWorkerEventsAllowed(deps, session.id))) continue;
    if (!(await deps.sessions.markInterrupted(session.id, deps.now()))) continue;
    deps.stream.publish({ sessionId: session.id, seq: session.lastSeq, event: null, status: 'interrupted' });
  }
  return dropped;
}

/**
 * Worker 断线重连后报上「我手上还活着的会话」：重新登记托管，免得下一句话又去 resume 一遍
 * （resume 会再拉起一个 agent 进程，和还活着的那个抢同一份会话文件）。
 * 只认落点就是它的会话：别的机器的会话不该被一台重连的 Worker 认领。
 * 返回核对过的那些，组合根据此让网关恢复路由（网关自己不信 hello 里报的清单）。
 */
export async function workerAttached(
  deps: Pick<Deps, 'hosting' | 'sessions' | 'stream' | 'now' | 'branchAttempts' | 'agentHandoffs' | 'deliveries'>,
  workerId: string,
  sessionIds: readonly string[]
): Promise<string[]> {
  const attached: string[] = [];
  for (const id of sessionIds) {
    const session = await deps.sessions.byId(id as SessionId);
    if (!session || (session.workerId !== null && session.workerId !== workerId)) continue;
    if (!(await admitBranchSession(deps, session.id)).ok) continue;
    const handoff = await handoffRecord(deps, session.id);
    if (!handoff.ok || (handoff.value && !(await handoffFirstEnded(deps, handoff.value)))) continue;
    deps.hosting.add(session.id, workerId);
    // 刚才掉线时被降级成 interrupted 的，进程其实还活着：接回来，界面继续显示「正在回复」。
    if (session.status === 'interrupted') {
      // 条件写：只有「此刻仍是 interrupted」才拉回 running，别用 listAll/byId 的旧快照整行覆盖
      //（那会把并发的 done 或更新的 options 盖回去）。
      if (await deps.sessions.markRunning(session.id, deps.now())) {
        deps.stream.publish({ sessionId: session.id, seq: session.lastSeq, event: null, status: 'running' });
      }
    }
    attached.push(session.id);
  }
  return attached;
}

function randomDeliveryId(): string {
  return `dlv_${globalThis.crypto.randomUUID()}`;
}
