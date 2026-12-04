import { BINDING_MAX_FAILURES, staleAfterMs, formatInbound, type BindingTargetKind, type ConnectorBinding, type InboundEvent, type TriggerRun } from '../connector.ts';
import type { Principal } from '../account.ts';
import { forbidden, invalid, notFound, unavailable, type DomainError } from '../errors.ts';
import { sameExternalMessage, splitExternalId, type OutboxStore } from '../channel-outbox.ts';
import { newId, type ProjectId, type SessionId } from '../ids.ts';
import type { ConnectorStore } from '../ports/connector-store.ts';
import type { InboundContext, InboundSource } from '../ports/inbound-source.ts';
import { err, ok, type Result } from '../result.ts';
import { isBusy, type Session } from '../session.ts';
import { authorizeProject, type AccessPolicy } from './authorization.ts';
import type { Deps } from './deps.ts';

/**
 * 连接器入站核心（ADR 0032 R1）：Binding 增删改（只有人能建）、入站事件 → 去重 → 上一次没完就跳过 →
 * 解析会话（主会话 / 每次新会话）→ 智能体忙就等 → 经送达队列投递 → 回合结束记成败；连续失败 5 次自动暂停。
 * 不认识任何具体连接器：来源经 InboundSource 端口注册进来。
 */
export interface ConnectorHubDeps extends Pick<Deps, 'now' | 'projects' | 'sessions'> {
  readonly store: ConnectorStore;
  readonly sources: readonly InboundSource[];
  readonly policy?: AccessPolicy;
  /** bot 是否存在（定义它的项目 + @id）。 */
  readonly agentExists: (projectId: ProjectId, name: string) => Promise<boolean>;
  /** 给 bot 开一条新会话（组合根：建任务 + 派生 + 记派生和来历），归 ownerId。 */
  readonly spawn: (input: { bindingId: string; connector: string; projectId: ProjectId; agentName: string; ownerId: string; title: string }) => Promise<Result<Session, DomainError>>;
  /** 这条会话现在能不能接新的一轮（没在跑、没有排队的消息）。 */
  readonly busy: (sessionId: SessionId) => Promise<boolean>;
  /** 经 ADR 0031 送达队列投一轮。 */
  readonly deliver: (sessionId: SessionId, text: string, author: { id: string; name: string; via: string }) => Promise<Result<unknown, DomainError>>;
  /** 群目标（#219 C3）：把外部消息落成群帖，同 externalId 幂等。 */
  readonly postExternal?: (input: { groupId: string; author: string; text: string; externalId: string; actor: Principal }) => Promise<Result<{ postId: string }, DomainError>>;
  /** 群的存在与所属项目（创建时校验、投递前再校验）。 */
  readonly groupOf?: (groupId: string) => Promise<{ readonly id: string; readonly projectId: string } | null>;
  /** 把 binding.createdBy 还原成 Principal：群帖要用创建者身份派生成员会话。 */
  readonly principalOf?: (userId: string) => Promise<Principal | null>;
  /** 外部渠道出站记录：用来识别「自己发出去的消息又回流」的回声。 */
  readonly outbox?: Pick<OutboxStore, 'echoCandidates'>;
  /**
   * Bot v2 渠道（ADR 0040 §10）：外部消息先给它看一眼；返回 true = 它接手了（判名单、进线程 chat、回复走出站），
   * 旧的 run / 会话路径不再处理。没配就恒走旧路径。
   */
  readonly route?: (binding: ConnectorBinding, event: InboundEvent) => Promise<boolean>;
}

/** 同一 binding 每分钟最多收这么多条外部消息（#219 C3）。 */
export const EXTERNAL_PER_MINUTE = 30;
/** posting 停这么久还没落帖就重放一次：postExternal 幂等，不会重复落帖。 */
export const GROUP_POST_TIMEOUT_MS = 60_000;
/** 同一 binding 每分钟最多记这么多条 skipped：否则换个 externalId 就能无限插行。 */
export const SKIPPED_PER_MINUTE = 60;

export interface BindingInput {
  readonly connector: string;
  readonly kind: string;
  readonly name: string;
  readonly target?: 'main' | 'new';
  /** C3：群目标。`targetKind='group'` 必须同时给 `groupId`，群要属于这个 bot 能用的项目。 */
  readonly targetKind?: BindingTargetKind;
  readonly groupId?: string | null;
  readonly projectId?: string | null;
  readonly params: Record<string, unknown>;
  readonly timeZone?: string;
}

export interface BindingView extends ConnectorBinding { readonly summary: string; readonly lastRun: TriggerRun | null }

export interface ConnectorNotice { readonly kind: 'binding_paused' | 'inbound_quarantined'; readonly id: string; readonly title: string; readonly reason: string; readonly since: number; readonly projectId: string; readonly agentName: string }

export const QUARANTINE_NOTICE_MS = 7 * 24 * 60 * 60_000;

/**
 * 这条失败是不是「外部系统这次不通」，而不是「这条触发配错了」（#221 步骤 6）。
 * 基础设施中断照实记进 run，但不计入 consecutiveFailures，否则一次平台故障会把所有触发暂停。
 */
export function isInfrastructureFailure(message: string): boolean {
  return /(fetch failed|network|socket hang up|ECONN\w*|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|timed out|timeout|rate limit|too many requests|\b(?:429|500|502|503|504)\b)/i.test(message);
}

export function createConnectorHub(deps: ConnectorHubDeps) {
  const sources = new Map(deps.sources.map((s) => [s.id, s]));
  const can = async (actor: Principal, projectId: string, permission: 'project.read' | 'project.update') =>
    authorizeProject(deps.policy, actor, await deps.projects.byId(projectId as ProjectId), permission);

  const fail = async (binding: ConnectorBinding, run: TriggerRun, reason: string, state: 'failed' | 'timeout' = 'failed', counted = true) => {
    const now = deps.now();
    await deps.store.saveRun({ ...run, state, reason, updatedAt: now });
    // 基础设施中断（网络、5xx、限流）不是这条触发配置的错：记失败原因，但不算连续失败、不因此暂停。
    if (!counted) return;
    const fresh = (await deps.store.binding(binding.id)) ?? binding;
    const failures = fresh.consecutiveFailures + 1;
    const pause = failures >= BINDING_MAX_FAILURES;
    await deps.store.saveBinding({ ...fresh, consecutiveFailures: failures, ...(pause ? { enabled: false, pausedReason: `连续失败 ${failures} 次，已自动暂停：${reason}` } : {}), updatedAt: now });
  };

  const sessionFor = async (binding: ConnectorBinding, run: TriggerRun): Promise<Result<Session, DomainError>> => {
    if (run.sessionId) {
      const s = await deps.sessions.byId(run.sessionId as SessionId);
      if (s) return ok(s);
    }
    if (binding.target === 'main' && binding.mainSessionId) {
      const s = await deps.sessions.byId(binding.mainSessionId as SessionId);
      if (s && s.status !== 'failed') return ok(s);
    }
    const spawned = await deps.spawn({ bindingId: binding.id, connector: binding.connector, projectId: binding.agentProjectId as ProjectId, agentName: binding.agentName, ownerId: binding.createdBy, title: `${binding.name}${binding.target === 'new' ? ` · ${new Date(run.plannedAt ?? deps.now()).toISOString().slice(0, 16)}` : ''}` });
    if (spawned.ok && binding.target === 'main') {
      const fresh = (await deps.store.binding(binding.id)) ?? binding;
      await deps.store.saveBinding({ ...fresh, mainSessionId: spawned.value.id, updatedAt: deps.now() });
    }
    return spawned;
  };

  /** 试着投一次：会话忙就停在 waiting，下次 tick 再试。 */
  const attempt = async (run: TriggerRun): Promise<void> => {
    const binding = await deps.store.binding(run.bindingId);
    if (!binding) return;
    const session = await sessionFor(binding, run);
    if (!session.ok) return fail(binding, run, session.error.message);
    const sessionId = session.value.id;
    const now = deps.now();
    // 只有真在跑一轮才算忙；刚派生、从没发过话的会话（lastSeq = 0）也是 running，但要直接投
    if (isBusy(session.value) || (await deps.busy(sessionId))) {
      await deps.store.saveRun({ ...run, state: 'waiting', sessionId, reason: '智能体正忙，等它这一轮结束', updatedAt: now });
      return;
    }
    // 先记 delivered 再投：回合可能在 deliver 返回前就结束（快回合 / deliver 等到回合收尾才返回），
    // 反过来写会让 turnEnded 找不到这次运行，它就永远停在 delivered，后面每次触发都被跳过。
    const delivered: TriggerRun = { ...run, state: 'delivered', sessionId, reason: null, updatedAt: now };
    await deps.store.saveRun(delivered);
    const sent = await deps.deliver(sessionId, run.text, { id: binding.createdBy, name: `${binding.connector} · ${binding.name}`, via: 'connector' });
    if (!sent.ok) {
      const current = (await deps.store.runs(run.bindingId, 5)).find((r) => r.id === run.id);
      if (!current || current.state === 'delivered') return fail(binding, delivered, sent.error.message, 'failed', !isInfrastructureFailure(sent.error.message));
    }
  };

  /** 兜底：投进去后迟迟没收到回合结束（漏了 ended、重启丢了事件），超时记 timeout 失败，放行下一次。 */
  const sweepStale = async (): Promise<number> => {
    const now = deps.now();
    let n = 0;
    for (const run of await deps.store.deliveredRuns()) {
      const binding = await deps.store.binding(run.bindingId);
      if (!binding) continue;
      const limit = staleAfterMs(sources.get(binding.connector)?.periodMs?.(binding) ?? null);
      if (now - run.updatedAt < limit) continue;
      await fail(binding, run, `超过 ${Math.round(limit / 60_000)} 分钟没等到这一轮结束，按超时处理`, 'timeout');
      n++;
    }
    // 群目标：posting 超过 60s 还没落帖（进程在调群聊时挂了），重放一次。postExternal 按 externalId 幂等。
    for (const stale of await deps.store.postingBefore(now - GROUP_POST_TIMEOUT_MS)) {
      const fresh = (await deps.store.run(stale.id)) ?? stale;
      if (fresh.state !== 'posting') continue;
      const binding = await deps.store.binding(fresh.bindingId);
      if (!binding || binding.targetKind !== 'group') continue;
      await postIntoGroup(binding, { ...fresh, updatedAt: now });
      n++;
    }
    return n;
  };

  /** 群目标能不能用这个项目：binding 限定的项目，或 bot 关联的项目。 */
  const projectAllowed = async (agentProjectId: string, agentName: string, scope: string | null, projectId: string): Promise<boolean> => {
    if (scope) return scope === projectId;
    if (agentProjectId === projectId) return true;
    return (await deps.store.agentProjects(agentProjectId, agentName)).includes(projectId);
  };

  /** 这条外部消息是不是我们自己刚发出去的（channel_outbox 里 sending/sent）→ 回声，直接丢。 */
  const echoed = async (binding: ConnectorBinding, externalId: string): Promise<boolean> => {
    const outbox = deps.outbox;
    if (!outbox) return false;
    const since = deps.now() - 10 * 60_000;
    // 群里 agent 的回复镜回外部渠道（#219 C3 出站）时，outbox 的目标是渠道地址（例如 `feishu:<chatId>`），
    // 不是群 id —— 群、主会话、外部渠道三个目标都要查，否则回声永远匹配不上。
    const parts = splitExternalId(externalId);
    const boundChat = typeof binding.params['chatId'] === 'string' ? binding.params['chatId'].trim() : '';
    // 群目标、会话目标都要查：私聊渠道的回复走 external 目标（`<connector>:<chatId>`），
    // 入站时平台会把这句回复再推回来，不查 outbox 就会自己跟自己聊（#230）。
    const targets: { kind: 'group' | 'session' | 'external'; id: string }[] = [];
    if (binding.groupId) targets.push({ kind: 'group', id: binding.groupId });
    if (binding.mainSessionId) targets.push({ kind: 'session', id: binding.mainSessionId });
    // chatId 优先用 binding 参数；入站 externalId 里的那段是权威，参数缺了也能认出外部目标。
    const chats = new Set([boundChat, parts.messageId === '' ? '' : parts.chatId].filter((x) => x !== ''));
    for (const chat of chats) targets.push({ kind: 'external', id: `${binding.connector}:${chat}` });
    for (const target of targets) {
      const rows = await outbox.echoCandidates(target, since);
      // outbox 记的是平台消息 id（飞书是裸 messageId），入站是 `<chatId>:<messageId>`：两种形状都认。
      if (rows.some((m) => sameExternalMessage(m.externalMessageId, externalId))) return true;
    }
    return false;
  };

  /** 外部消息进群的正文：去掉投递用的抬头，保留链接/出处。 */
  const externalBody = (event: InboundEvent): string => {
    const base = typeof event.text === 'string' ? event.text : event.text.value;
    return [base, event.url ?? '', event.note ?? ''].filter((x) => x !== '').join('\n');
  };

  /** posting → posted：调群聊落帖。群/权限变了就记在 run 上，不重建会话。 */
  const postIntoGroup = async (binding: ConnectorBinding, run: TriggerRun, author?: InboundEvent['author']): Promise<void> => {
    const groupId = binding.groupId;
    if (!groupId) {
      await deps.store.saveRun({ ...run, state: 'failed', reason: '群目标没有绑群', updatedAt: deps.now() });
      return;
    }
    if (!deps.postExternal || !deps.groupOf) {
      await deps.store.saveRun({ ...run, state: 'failed', reason: '群聊还没接线', updatedAt: deps.now() });
      return;
    }
    const group = await deps.groupOf(groupId);
    if (!group) return fail(binding, run, '这个群已经不存在了', 'failed', false);
    if (!(await projectAllowed(binding.agentProjectId, binding.agentName, binding.projectId, group.projectId))) {
      return fail(binding, run, '群不属于这个触发能用的项目', 'failed', false);
    }
    const actor = deps.principalOf ? await deps.principalOf(binding.createdBy) : null;
    if (!actor) {
      await deps.store.saveRun({ ...run, state: 'failed', reason: '创建者账号已不可用，外部消息不再入群', updatedAt: deps.now() });
      await deps.store.saveBinding({ ...binding, enabled: false, pausedReason: '创建者账号已不可用，外部消息不再入群', updatedAt: deps.now() });
      return;
    }
    // 作者用外部消息的发送者（入群后看得出是谁说的）；拿不到就回落连接器名，长度按群帖上限截断。
    const authorName = String(author?.name ?? '').trim().slice(0, 60) || binding.connector;
    const posted = await deps.postExternal({ groupId, author: authorName, text: run.text, externalId: run.externalId, actor });
    if (!posted.ok) {
      if (posted.error.code === 'forbidden') return fail(binding, run, `创建者已无权在群里发言：${posted.error.message}`);
      return fail(binding, run, posted.error.message, 'failed', false);
    }
    await deps.store.saveRun({ ...run, state: 'posted', postId: posted.value.postId, reason: null, updatedAt: deps.now() });
    if (binding.consecutiveFailures > 0) await deps.store.saveBinding({ ...binding, consecutiveFailures: 0, updatedAt: deps.now() });
  };

  // 同一 binding 的入站串行：限流是「先数后插」，并发 webhook 会一起通过（#227）。
  // 队列只按 binding 串行，不同 binding 互不影响；出错的链条自己消化，不阻塞后来的消息。
  const emitChains = new Map<string, Promise<unknown>>();
  const emitNow = async (bindingId: string, event: InboundEvent): Promise<void> => {
    const binding = await deps.store.binding(bindingId);
    if (!binding || !binding.enabled) return;
    if (deps.route && (await deps.route(binding, event))) return;
    const now = deps.now();
    const run: TriggerRun = {
      id: newId(), bindingId, externalId: event.externalId, plannedAt: event.plannedAt ?? null, catchup: event.catchup === true,
      state: 'waiting', reason: null, sessionId: event.targetSessionId ?? null, text: formatInbound(binding, event), createdAt: now, updatedAt: now
    };
    // 群目标（#219 C3）：外部消息落成群帖，不走会话回合。posting → posted 不占 openRuns。
    // 群目标的跳过记录要限流（外部 externalId 由渠道方给，换 id 就能无限插行）；
    // 轮询源不走这里——它本来就会按计划重来，忙时不该因为记了几条 skipped 被暂停。
    const skipGroupRun = async (reason: string): Promise<void> => {
      const counts = await deps.store.countRunsByState([bindingId], now - 60_000);
      if (counts.skipped >= SKIPPED_PER_MINUTE) {
        await deps.store.saveBinding({
          ...binding,
          enabled: false,
          pausedReason: '外部消息被大量跳过（回声或无效消息），已暂停；确认渠道配置后再启用',
          updatedAt: deps.now()
        });
        return;
      }
      await deps.store.insertRun({ ...run, state: 'skipped', reason });
    };
    if (binding.targetKind === 'group') {
      if (!binding.groupId) {
        await skipGroupRun('群目标没有绑群，本次不投递');
        return;
      }
      if (await deps.store.hasRun(bindingId, event.externalId)) return; // 同一个外部消息只处理一次
      if (await echoed(binding, event.externalId)) {
        await skipGroupRun('这条是本连接器自己发出去的消息（回声），不入群');
        return;
      }
      if ((await deps.store.countSince(bindingId, now - 60_000)) >= EXTERNAL_PER_MINUTE) {
        await skipGroupRun(`超过每分钟 ${EXTERNAL_PER_MINUTE} 条外部消息上限，本次跳过`);
        return;
      }
      const posting: TriggerRun = { ...run, state: 'posting', text: externalBody(event) };
      if (!(await deps.store.insertRun(posting))) return; // 去重：同一个 externalId 已经有一条运行
      await postIntoGroup(binding, posting, event.author);
      return;
    }
    // 会话目标也要挡回声（#230）：私聊里 hub 的回复会被平台再推回来，
    // 不查 outbox 就会自己跟自己聊。这里不走 skipGroupRun 的限流，只记一条 skipped。
    if (await echoed(binding, event.externalId)) {
      await deps.store.insertRun({ ...run, state: 'skipped', reason: '这条是本连接器自己发出去的消息（回声），不再投给会话' });
      return;
    }
    const push = (sources.get(binding.connector)?.delivery ?? 'poll') === 'push';
    const open = await deps.store.openRuns(bindingId);
    if (open.length > 0) {
      // 推送型来源不能丢：排队成 waiting，回合结束后由 turnEnded 接着投。
      // 轮询型按计划时刻来的，本来就会再来一次，记 skipped 说明这次没投。
      if (push) {
        await deps.store.insertRun({ ...run, state: 'waiting', reason: '上一条还在处理，排队等它结束' });
        return;
      }
      if (event.plannedAt === undefined) return;
      await deps.store.insertRun({ ...run, state: 'skipped', reason: '上一次还没结束，本次跳过' });
      return;
    }
    if (!(await deps.store.insertRun(run))) return; // 去重
    await attempt(run);
  };

  const emit = (bindingId: string, event: InboundEvent): Promise<void> => {
    const previous = emitChains.get(bindingId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => emitNow(bindingId, event));
    const settled = next.catch(() => undefined);
    emitChains.set(bindingId, settled);
    // 链尾落地后回收：Map 只该记住「还在排队」的 binding，不能每个见过的 id 都永驻。
    void settled.finally(() => {
      if (emitChains.get(bindingId) === settled) emitChains.delete(bindingId);
    });
    return next;
  };

  const skip = async (bindingId: string, event: Pick<InboundEvent, 'externalId' | 'plannedAt'>, reason: string) => {
    const now = deps.now();
    await deps.store.insertRun({ id: newId(), bindingId, externalId: event.externalId, plannedAt: event.plannedAt ?? null, catchup: false, state: 'skipped', reason, sessionId: null, text: '', createdAt: now, updatedAt: now });
  };

  const contextFor = (source: InboundSource): InboundContext => ({
    now: deps.now,
    bindings: async () => (await deps.store.bindingsFor(source.id)).filter((b) => b.enabled),
    advance: (id, expected, next) => deps.store.advance(id, expected, next, deps.now()),
    emit,
    skip,
    seen: (bindingId, externalId) => deps.store.hasRun(bindingId, externalId)
  });

  const view = async (b: ConnectorBinding): Promise<BindingView> => ({
    ...b, summary: sources.get(b.connector)?.describe(b) ?? b.connector, lastRun: (await deps.store.runs(b.id, 1))[0] ?? null
  });

  const owned = async (actor: Principal, id: string): Promise<Result<ConnectorBinding, DomainError>> => {
    const b = await deps.store.binding(id);
    if (!b) return err(notFound('没有这个触发'));
    const allowed = await can(actor, b.agentProjectId, 'project.update');
    return allowed.ok ? ok(b) : allowed;
  };

  return {
    sources: () => [...sources.values()].map((s) => ({ id: s.id, label: s.label, kinds: s.kinds })),
    start(): { stop(): void } {
      const handles = [...sources.values()].map((s) => s.start(contextFor(s)));
      return { stop: () => handles.forEach((h) => h.stop()) };
    },
    emit,
    sweepStale,
    /** 等着的再试一次（组合根定时调）。 */
    async tick(): Promise<number> {
      await sweepStale().catch(() => undefined);
      const waiting = await deps.store.waitingRuns();
      for (const run of waiting) await attempt(run).catch(() => undefined);
      return waiting.length;
    },
    /** 回合结束：这条会话上投进去的那次运行记成败。 */
    async turnEnded(sessionId: string, outcome: 'done' | 'stopped' | 'interrupted' | 'failed'): Promise<void> {
      const run = await deps.store.deliveredRunFor(sessionId);
      if (!run) return;
      const binding = await deps.store.binding(run.bindingId);
      if (!binding) return;
      if (outcome === 'done') {
        await deps.store.saveRun({ ...run, state: 'done', updatedAt: deps.now() });
        if (binding.consecutiveFailures > 0) await deps.store.saveBinding({ ...binding, consecutiveFailures: 0, updatedAt: deps.now() });
      } else await fail(binding, run, outcome === 'failed' ? '这一轮失败了' : '这一轮被打断了');
      // 排队的下一条（推送型来源在忙时入队的）现在可以投了，一次只放一条。
      const queued = (await deps.store.openRuns(binding.id)).find((r) => r.state === 'waiting');
      if (queued) await attempt(queued);
    },
    async list(actor: Principal, projectId: string, agentName: string): Promise<Result<BindingView[], DomainError>> {
      const allowed = await can(actor, projectId, 'project.read');
      if (!allowed.ok) return allowed;
      return ok(await Promise.all((await deps.store.bindingsOf(projectId, agentName)).map(view)));
    },
    async create(actor: Principal, projectId: string, agentName: string, input: BindingInput): Promise<Result<BindingView, DomainError>> {
      const allowed = await can(actor, projectId, 'project.update');
      if (!allowed.ok) return allowed;
      if (!(await deps.agentExists(projectId as ProjectId, agentName))) return err(notFound(`没有 bot @${agentName}`));
      const source = sources.get(input.connector);
      if (!source || !source.kinds.includes(input.kind)) return err(invalid(`没有这个连接器事件：${input.connector}/${input.kind}`));
      const problem = source.validate(input.kind, input.params ?? {});
      if (problem) return err(invalid(problem));
      const name = String(input.name ?? '').trim();
      if (!name || name.length > 60) return err(invalid('名称 1–60 个字'));
      const scope = input.projectId ?? null;
      if (scope && scope !== projectId && !(await deps.store.agentProjects(projectId, agentName)).includes(scope)) return err(invalid('限定的项目必须是这个 bot 关联的项目'));
      const now = deps.now();
      const targetKind: BindingTargetKind = input.targetKind === 'group' ? 'group' : 'session';
      const groupId = String(input.groupId ?? '').trim();
      if (targetKind === 'group') {
        if (!groupId) return err(invalid('群目标要给出群 id'));
        if (!deps.groupOf) return err(unavailable('群聊还没接线，暂时不能建群目标'));
        const group = await deps.groupOf(groupId);
        if (!group) return err(invalid('找不到这个群'));
        if (!(await projectAllowed(projectId, agentName, scope, group.projectId))) return err(invalid('群必须属于这个 bot 能用的项目'));
        // 建 binding 的人必须真的能在目标群里发言：否则外部消息永远投不进去，
        // 只会一直计 consecutiveFailures，看起来像「连接器坏了」。
        const groupProject = await deps.projects.byId(group.projectId as ProjectId);
        const postable = await authorizeProject(deps.policy, actor, groupProject, 'group.post');
        if (!postable.ok) return err(forbidden('你没有在这个群里发言的权限，不能把外部消息投进来'));
      }
      const b: ConnectorBinding = {
        id: newId(), connector: source.id, kind: input.kind, agentProjectId: projectId, agentName, projectId: scope, name,
        target: input.target === 'new' ? 'new' : 'main',
        targetKind, groupId: targetKind === 'group' ? groupId : null,
        params: input.params ?? {}, enabled: true, pausedReason: null,
        consecutiveFailures: 0, nextRunAt: null, mainSessionId: null, createdBy: actor.user.id, timeZone: input.timeZone || 'UTC', createdAt: now, updatedAt: now
      };
      await deps.store.saveBinding(b);
      return ok(await view(b));
    },
    async update(actor: Principal, id: string, patch: { enabled?: boolean; name?: string; target?: 'main' | 'new'; params?: Record<string, unknown> }): Promise<Result<BindingView, DomainError>> {
      const b = await owned(actor, id);
      if (!b.ok) return b;
      const params = patch.params ?? b.value.params;
      if (patch.params) {
        const problem = sources.get(b.value.connector)?.validate(b.value.kind, params) ?? null;
        if (problem) return err(invalid(problem));
      }
      const resume = patch.enabled === true && !b.value.enabled;
      const next: ConnectorBinding = {
        ...b.value, params, ...(patch.name ? { name: patch.name.trim().slice(0, 60) } : {}), ...(patch.target ? { target: patch.target } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(resume ? { pausedReason: null, consecutiveFailures: 0, nextRunAt: null } : {}),
        ...(patch.params ? { nextRunAt: null } : {}),
        updatedAt: deps.now()
      };
      await deps.store.saveBinding(next);
      return ok(await view(next));
    },
    async remove(actor: Principal, id: string): Promise<Result<void, DomainError>> {
      const b = await owned(actor, id);
      if (!b.ok) return b;
      await deps.store.deleteBinding(id);
      return ok(undefined);
    },
    async runs(actor: Principal, id: string, limit = 30): Promise<Result<TriggerRun[], DomainError>> {
      const b = await deps.store.binding(id);
      if (!b) return err(notFound('没有这个触发'));
      const allowed = await can(actor, b.agentProjectId, 'project.read');
      if (!allowed.ok) return allowed;
      return ok(await deps.store.runs(id, limit));
    },
    /** 「等我处理」：我建的、被自动暂停的触发。 */
    async notices(accountId: string): Promise<ConnectorNotice[]> {
      const mine = (await deps.store.allBindings()).filter((b) => b.createdBy === accountId);
      const paused = mine.filter((b) => !b.enabled && b.pausedReason)
        .map((b) => ({ kind: 'binding_paused' as const, id: b.id, title: `@${b.agentName} · ${b.name}`, reason: b.pausedReason!, since: b.updatedAt, projectId: b.agentProjectId, agentName: b.agentName }));
      // 来源按规则隔离的疑似注入（reason 以「疑似注入」开头）：最近 7 天的列出来让人看
      const since = deps.now() - QUARANTINE_NOTICE_MS;
      const quarantined: ConnectorNotice[] = [];
      for (const b of mine) {
        for (const r of await deps.store.runs(b.id, 50)) {
          if (r.state === 'skipped' && r.createdAt >= since && r.reason?.startsWith('疑似注入')) {
            quarantined.push({ kind: 'inbound_quarantined', id: r.id, title: `@${b.agentName} · ${b.name}`, reason: r.reason, since: r.createdAt, projectId: b.agentProjectId, agentName: b.agentName });
          }
        }
      }
      return [...paused, ...quarantined];
    },
    async agentProjects(actor: Principal, projectId: string, agentName: string): Promise<Result<{ defaultProjectId: string; projectIds: string[] }, DomainError>> {
      const allowed = await can(actor, projectId, 'project.read');
      if (!allowed.ok) return allowed;
      return ok({ defaultProjectId: projectId, projectIds: await deps.store.agentProjects(projectId, agentName) });
    },
    async setAgentProjects(actor: Principal, projectId: string, agentName: string, projectIds: readonly string[]): Promise<Result<{ defaultProjectId: string; projectIds: string[] }, DomainError>> {
      const allowed = await can(actor, projectId, 'project.update');
      if (!allowed.ok) return allowed;
      const ids = [...new Set(projectIds)].filter((p) => p !== projectId).slice(0, 50);
      for (const p of ids) {
        // 关联别的项目：人在那个项目上也得有改的权限
        const there = await can(actor, p, 'project.update');
        if (!there.ok) return err(forbidden(`你在项目 ${p} 上没有修改权限，不能把 bot 关联过去`));
      }
      await deps.store.setAgentProjects(projectId, agentName, ids);
      return ok({ defaultProjectId: projectId, projectIds: ids });
    }
  };
}
export type ConnectorHub = ReturnType<typeof createConnectorHub>;
