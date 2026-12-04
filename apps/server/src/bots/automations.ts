import {
  AUTOMATION_MIN_EVERY_MIN, automationProblem, BOT_AGENT_PREFIX, BOT_ONCE_CONNECTOR, conflict, describeTrigger, err, forbidden, invalid, isRunsIn, newId, notFound, ok,
  RUNS_IN_LABEL, TRIGGER_OPTIONS, automationTemplate, BOT_AUTOMATION_TEMPLATES, TEMPLATE_PAUSE,
  type AutomationResultsTo, type AutomationRunsIn, type AutomationTrigger, type BotAutomation, type BotAutomationInput, type BotAutomationOp, type BotChat, type BotProfile,
  type ConnectorBinding, type ConnectorStore, type DomainError, type InboundEvent, type PreambleSource, type Principal, type Result, type Session
} from '@agent-hub/domain';
import type { BotAutomationsStore } from '@agent-hub/storage-sqlite';
import type { BotsCore } from './items.ts';

type R<T> = Result<T, DomainError>;
/** 跑过的一次性提醒停用时写的原因：之后由节拍删掉。 */
export const ONCE_SPENT = '已提醒';

export interface AutomationsCore extends BotsCore {
  profile(botId: string): Promise<BotProfile | null>;
  managed(actor: Principal | null, botId: string): Promise<R<{ profile: BotProfile }>>;
  /** 在家里开一条没有首轮的 chat（自动化跑之前要先有会话）。 */
  openChat(profile: BotProfile, target: { kind: BotChat['kind']; origin: string; title: string }): Promise<R<{ chat: BotChat; session: Session }>>;
  chatByOrigin(botId: string, kind: string, origin: string): Promise<BotChat | null>;
  session(id: string): Promise<Session | null>;
  preambleWith(profile: BotProfile, source: PreambleSource, firstRun: boolean): Promise<string>;
  withPreamble(preamble: string, text: string): string;
  postWith(chat: BotChat, input: { authorUserId: string; author: { id: string; name: string }; promptActor: 'account' | 'system'; text: string; deliveryText: string; requestId: string }): Promise<R<unknown>>;
}
export interface AutomationsHub {
  emit(bindingId: string, event: InboundEvent): Promise<void>;
}

const triggerOf = (b: ConnectorBinding, onceBy: number | null): AutomationTrigger =>
  b.connector === BOT_ONCE_CONNECTOR ? { kind: 'once', at: onceBy ?? 0 } : { kind: 'every', everyMin: typeof b.params.everyMin === 'number' ? b.params.everyMin : 15 };
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
function parseTrigger(v: unknown): AutomationTrigger | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const t = v as Record<string, unknown>;
  if (t.kind === 'every') return { kind: 'every', everyMin: Number(t.everyMin ?? AUTOMATION_MIN_EVERY_MIN) };
  if (t.kind === 'once') return { kind: 'once', at: Number(t.at) };
  return { kind: String(t.kind) } as never;
}
export function parseAutomationInput(args: Record<string, unknown>): Partial<BotAutomationInput> {
  const runsIn = args.runsIn === undefined ? undefined : String(args.runsIn);
  const resultsTo = args.resultsTo === undefined ? undefined : String(args.resultsTo);
  return {
    ...(args.name !== undefined ? { name: String(args.name) } : {}),
    ...(args.prompt !== undefined ? { prompt: String(args.prompt) } : {}),
    ...(args.trigger !== undefined ? { trigger: parseTrigger(args.trigger) } : {}),
    ...(runsIn !== undefined ? { runsIn: runsIn as AutomationRunsIn } : {}),
    ...(resultsTo !== undefined ? { resultsTo: resultsTo as AutomationResultsTo } : {}),
    ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {})
  };
}

/**
 * P4：Bot 自动化（ADR 0040 §9）。数据在 connector_binding（加 bot_id 等列），定时由现成的 timer 源打点、
 * ConnectorHub 记运行和失败；这里只管：建 / 改 / 删、开在哪条 chat 里、怎么投（经 Bot 受理，带 preamble）、一次性提醒。
 */
export function createBotAutomationsService(deps: { now(): number }, connectors: ConnectorStore, store: BotAutomationsStore, core: AutomationsCore, hub: () => AutomationsHub | null) {
  const now = () => deps.now();

  async function view(b: ConnectorBinding): Promise<BotAutomation | null> {
    const cols = store.cols(b.id);
    if (!cols) return null;
    const runs = await connectors.runs(b.id, 5);
    return {
      id: b.id, botId: cols.botId, name: b.name, prompt: typeof b.params.prompt === 'string' ? b.params.prompt : '', trigger: triggerOf(b, cols.onceBy),
      runsIn: isRunsIn(cols.runsIn) ? cols.runsIn : 'new', resultsTo: cols.resultsTo === 'none' ? 'none' : 'chat', enabled: b.enabled, pausedReason: b.pausedReason,
      nextRunAt: b.connector === BOT_ONCE_CONNECTOR ? cols.onceBy : b.nextRunAt, createdBy: b.createdBy, createdAt: b.createdAt,
      runs: runs.map((r) => ({ id: r.id, state: r.state, reason: r.reason, sessionId: r.sessionId, at: r.createdAt }))
    };
  }
  // 同一张 connector_binding 里也有 P5 的渠道绑定（同样带 bot_id）；自动化只认定时器两种。
  const isAutomation = (b: ConnectorBinding) => b.connector === 'timer' || b.connector === BOT_ONCE_CONNECTOR;
  const summary = (a: BotAutomation) => ({ ...a, summary: `${describeTrigger(a.trigger)} · ${RUNS_IN_LABEL(a.runsIn)}` });

  async function listOf(botId: string) {
    const out: ReturnType<typeof summary>[] = [];
    for (const id of store.idsOf(botId)) {
      const b = await connectors.binding(id);
      const v = b && isAutomation(b) ? await view(b) : null;
      if (v) out.push(summary(v));
    }
    return out;
  }
  async function countOf(botId: string) { let n = 0; for (const id of store.idsOf(botId)) { const b = await connectors.binding(id); if (b && isAutomation(b)) n++; } return n; }
  async function owned(botId: string, id: string): Promise<R<ConnectorBinding>> {
    const b = await connectors.binding(id);
    const cols = b ? store.cols(id) : null;
    if (!b || !cols || cols.botId !== botId || !isAutomation(b)) return err(notFound('没有这个自动化'));
    return ok(b);
  }
  async function runsInOk(profile: BotProfile, runsIn: AutomationRunsIn | undefined): Promise<R<void>> {
    if (!runsIn || !runsIn.startsWith('chat:')) return ok(undefined);
    const chat = await core.chat(runsIn.slice(5));
    if (!chat || chat.botId !== profile.botId || chat.archivedAt !== null) return err(invalid('「续在指定对话」要选这个 Bot 自己还在用的对话'));
    return ok(undefined);
  }

  /** `paused`：模板 / 导入建的给原因，默认暂停。 */
  async function create(profile: BotProfile, createdBy: string, input: Partial<BotAutomationInput>, paused: string | null = null): Promise<R<ReturnType<typeof summary>>> {
    const problem = automationProblem(input, now());
    if (problem) return err(invalid(problem));
    const placed = await runsInOk(profile, input.runsIn);
    if (!placed.ok) return placed;
    if (await countOf(profile.botId) >= 50) return err(conflict('一个 Bot 最多 50 个自动化'));
    const t = input.trigger!;
    const at = now();
    const enabled = paused === null && input.enabled !== false;
    const b: ConnectorBinding = {
      id: `auto_${newId()}`, connector: t.kind === 'once' ? BOT_ONCE_CONNECTOR : 'timer', kind: t.kind === 'once' ? 'once' : 'tick',
      agentProjectId: profile.homeProjectId ?? '', agentName: `${BOT_AGENT_PREFIX}${profile.botId}`, projectId: null, name: input.name!.trim(),
      target: 'new', targetKind: 'session', groupId: null,
      params: { prompt: input.prompt!.trim(), ...(t.kind === 'every' ? { everyMin: t.everyMin } : {}) },
      enabled, pausedReason: enabled ? null : paused ?? '已暂停', consecutiveFailures: 0, nextRunAt: null, mainSessionId: null,
      createdBy, timeZone: 'Asia/Shanghai', createdAt: at, updatedAt: at
    };
    await connectors.saveBinding(b);
    store.setCols(b.id, { botId: profile.botId, runsIn: input.runsIn ?? 'new', resultsTo: input.resultsTo ?? 'chat', onceBy: t.kind === 'once' ? t.at : null });
    return ok(summary((await view(b))!));
  }

  async function patch(profile: BotProfile, id: string, input: Partial<BotAutomationInput>, resumeAllowed: boolean): Promise<R<ReturnType<typeof summary>>> {
    const found = await owned(profile.botId, id);
    if (!found.ok) return found;
    const b = found.value;
    const cur = (await view(b))!;
    const merged = { name: input.name ?? cur.name, prompt: input.prompt ?? cur.prompt, trigger: input.trigger ?? cur.trigger, runsIn: input.runsIn ?? cur.runsIn, resultsTo: input.resultsTo ?? cur.resultsTo };
    if (input.trigger && input.trigger.kind !== cur.trigger.kind) return err(invalid('换触发方式请删了重建'));
    const problem = automationProblem(input.trigger || input.name || input.prompt ? merged : { ...merged, trigger: cur.trigger.kind === 'once' ? { kind: 'once', at: Math.max(cur.trigger.at, now()) } : cur.trigger }, now());
    if (problem) return err(invalid(problem));
    const placed = await runsInOk(profile, input.runsIn);
    if (!placed.ok) return placed;
    if (input.enabled === true && !b.enabled && !resumeAllowed) return err(forbidden('恢复自动化要主人来'));
    const resume = input.enabled === true && !b.enabled;
    const t = merged.trigger;
    const next: ConnectorBinding = {
      ...b, name: merged.name.trim(), params: { prompt: merged.prompt.trim(), ...(t.kind === 'every' ? { everyMin: t.everyMin } : {}) },
      ...(input.enabled !== undefined ? { enabled: input.enabled, pausedReason: input.enabled ? null : '已暂停' } : {}),
      ...(resume ? { consecutiveFailures: 0, nextRunAt: null } : {}),
      ...(input.trigger ? { nextRunAt: null } : {}),
      updatedAt: now()
    };
    await connectors.saveBinding(next);
    store.setCols(b.id, { botId: profile.botId, runsIn: merged.runsIn, resultsTo: merged.resultsTo, onceBy: t.kind === 'once' ? t.at : null });
    return ok(summary((await view(next))!));
  }

  async function remove(profile: BotProfile, id: string): Promise<R<{ removed: string }>> {
    const found = await owned(profile.botId, id);
    if (!found.ok) return found;
    store.removeRuns(id);
    await connectors.deleteBinding(id);
    return ok({ removed: id });
  }

  async function runNow(profile: BotProfile, id: string): Promise<R<{ queued: true }>> {
    const found = await owned(profile.botId, id);
    if (!found.ok) return found;
    const b = found.value;
    if (!b.enabled) return err(conflict('自动化已暂停，先恢复再运行'));
    if (profile.paused) return err(conflict('Bot 已暂停'));
    if ((await connectors.openRuns(id)).length > 0) return err(conflict('上一次还没结束'));
    const h = hub();
    if (!h) return err(conflict('自动化还没接线'));
    await h.emit(id, { kind: 'tick', externalId: `manual-${now()}-${newId().slice(0, 8)}`, title: b.name, text: typeof b.params.prompt === 'string' ? b.params.prompt : b.name });
    return ok({ queued: true });
  }

  /** ConnectorHub 要会话时：按 runsIn 找或开 chat。不是 Bot 自动化返回 null，交回旧路径。 */
  async function spawn(bindingId: string): Promise<R<Session> | null> {
    const cols = store.cols(bindingId);
    if (!cols) return null;
    const b = await connectors.binding(bindingId);
    const profile = await core.profile(cols.botId);
    if (!b || !profile) return err(notFound('Bot 不存在了'));
    if (profile.paused) return err(conflict('Bot 已暂停'));
    if (cols.runsIn.startsWith('chat:')) {
      const chat = await core.chat(cols.runsIn.slice(5));
      if (!chat || chat.archivedAt !== null) return err(conflict('指定的对话已归档：请改「在哪跑」'));
      const s = await core.session(chat.sessionId);
      return s ? ok(s) : err(notFound('对话的会话不见了'));
    }
    if (cols.runsIn === 'main') {
      const chat = await core.chatByOrigin(profile.botId, 'automation', `automation:${bindingId}`);
      if (chat) { const s = await core.session(chat.sessionId); if (s) return ok(s); }
      const opened = await core.openChat(profile, { kind: 'automation', origin: `automation:${bindingId}`, title: b.name });
      return opened.ok ? ok(opened.value.session) : opened;
    }
    const stamp = new Date(now()).toISOString().slice(5, 16).replace('T', ' ');
    const opened = await core.openChat(profile, { kind: 'automation', origin: `automation:${bindingId}:${newId().slice(0, 8)}`, title: `${b.name} · ${stamp}` });
    return opened.ok ? ok(opened.value.session) : opened;
  }

  /** ConnectorHub 投一轮时：Bot 会话经 Bot 受理（收据、作者 = 建自动化的人，首轮带 preamble）。 */
  async function deliver(sessionId: string, text: string, author: { id: string; name: string }): Promise<R<unknown> | null> {
    const t = await core.turnOf(sessionId);
    if (!t.ok) return null;
    const { chat, profile } = t.value;
    const session = await core.session(sessionId);
    if (!session) return err(notFound('会话不见了'));
    // ConnectorHub 先记 delivered 再投：这条会话上在途的那次运行就是这一轮的来源。
    const run = await connectors.deliveredRunFor(sessionId);
    const binding = run ? await connectors.binding(run.bindingId) : null;
    if (!binding || !store.cols(binding.id)) return null;
    const name = binding.name;
    const deliveryText = session.lastSeq === 0
      ? core.withPreamble(await core.preambleWith(profile, { kind: 'automation', label: name, detail: describeTrigger(triggerOf(binding, store.cols(binding.id)?.onceBy ?? null)) }, false), text)
      : text;
    return core.postWith(chat, {
      authorUserId: author.id, author: { id: `automation:${binding.id}`, name: `自动化 · ${name}` }, promptActor: 'system',
      text, deliveryText, requestId: `auto:${newId()}`
    });
  }

  /** 一次性提醒：到点跑一次 → 停用并标「已提醒」；跑完的删掉。 */
  let ticking = false;
  async function onceTick(): Promise<void> {
    const h = hub();
    if (!h || ticking) return;
    ticking = true;
    try { await onceTickNow(h); } finally { ticking = false; }
  }
  async function onceTickNow(h: AutomationsHub): Promise<void> {
    for (const id of store.onceDue(now())) {
      const b = await connectors.binding(id);
      if (!b || !b.enabled) continue;
      // 先投（emit 只认启用中的绑定），再停用；同一个 externalId 只会插一条运行，节拍重入也不会跑两次。
      await h.emit(id, { kind: 'once', externalId: `once-${store.cols(id)?.onceBy ?? 0}`, title: b.name, text: typeof b.params.prompt === 'string' ? b.params.prompt : b.name });
      const fresh = (await connectors.binding(id)) ?? b;
      await connectors.saveBinding({ ...fresh, enabled: false, pausedReason: ONCE_SPENT, updatedAt: now() });
    }
    for (const id of store.onceSpent(ONCE_SPENT)) { store.removeRuns(id); await connectors.deleteBinding(id); }
  }

  /** bot.automation.* / bot.trigger_options。 */
  async function tool(op: BotAutomationOp, args: Record<string, unknown>, sessionId: string): Promise<R<unknown>> {
    if (op === 'trigger_options') return ok(TRIGGER_OPTIONS);
    const t = await core.turnOf(sessionId);
    if (!t.ok) return t;
    const { profile, turn } = t.value;
    if (op === 'list') return ok(await listOf(profile.botId));
    if (turn.kind === 'automation' || turn.kind === 'thread' || turn.kind === 'group') return err(forbidden('自动化、渠道、群里的那一轮不能改自动化'));
    const id = str(args.id, 80);
    switch (op) {
      case 'create': {
        const input = parseAutomationInput(args);
        return create(profile, profile.ownerUserId, { ...input, runsIn: input.runsIn ?? 'new' });
      }
      case 'edit': return id ? patch(profile, id, parseAutomationInput({ ...args, enabled: undefined }), false) : err(invalid('要给 id'));
      case 'pause': return id ? patch(profile, id, { enabled: false }, false) : err(invalid('要给 id'));
      case 'resume': return id ? patch(profile, id, { enabled: true }, turn.byOwner) : err(invalid('要给 id'));
      case 'remove': return id ? remove(profile, id) : err(invalid('要给 id'));
      default: return err(invalid(`未知操作 ${op}`));
    }
  }

  return {
    spawn, deliver, onceTick, tool, create,
    async list(actor: Principal | null, botId: string) {
      const seen = await core.visible(actor, botId);
      if (!seen.ok) return seen;
      return ok(await listOf(botId));
    },
    async createFor(actor: Principal | null, botId: string, input: Partial<BotAutomationInput>) {
      const m = await core.managed(actor, botId);
      return m.ok ? create(m.value.profile, m.value.profile.ownerUserId, input) : m;
    },
    templates: () => BOT_AUTOMATION_TEMPLATES,
    /** 从内置模板建：默认暂停，等主人确认后再开。 */
    async createFromTemplate(actor: Principal | null, botId: string, templateId: string) {
      const tpl = automationTemplate(templateId);
      if (!tpl) return err(notFound('没有这个模板'));
      const m = await core.managed(actor, botId);
      return m.ok ? create(m.value.profile, m.value.profile.ownerUserId, { name: tpl.name, prompt: tpl.prompt, trigger: tpl.trigger, runsIn: tpl.runsIn }, TEMPLATE_PAUSE) : m;
    },
    async patchFor(actor: Principal | null, botId: string, id: string, input: Partial<BotAutomationInput>) {
      const m = await core.managed(actor, botId);
      return m.ok ? patch(m.value.profile, id, input, true) : m;
    },
    async removeFor(actor: Principal | null, botId: string, id: string) {
      const m = await core.managed(actor, botId);
      return m.ok ? remove(m.value.profile, id) : m;
    },
    async runFor(actor: Principal | null, botId: string, id: string) {
      const m = await core.managed(actor, botId);
      return m.ok ? runNow(m.value.profile, id) : m;
    },
    /** 删 Bot 时级联：它的自动化全删。 */
    async removeBot(botId: string) { for (const id of store.idsOf(botId)) { store.removeRuns(id); await connectors.deleteBinding(id); } }
  };
}
export type BotAutomationsService = ReturnType<typeof createBotAutomationsService>;
