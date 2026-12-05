import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  AUTOMATION_MIN_EVERY_MIN, automationConnector, automationProblem, BOT_AGENT_PREFIX, BOT_EVENT_CONNECTOR, BOT_ONCE_CONNECTOR, channelThread, conflict, DEFAULT_BOT_TIMEZONE,
  describeTrigger, err, eventRulesOf, forbidden, invalid, isBotNoReply, isResultsTo, isRunsIn, newId, normalizeSchedule, notFound, ok, ONCE_EVENT_TTL_MS,
  RESULTS_TO_LABEL, RUNS_IN_LABEL, triggerOptions, untrusted, automationTemplate, BOT_AUTOMATION_TEMPLATES, TEMPLATE_PAUSE,
  type AutomationResultsTo, type AutomationRunsIn, type AutomationTrigger, type BotAutomation, type BotAutomationInput, type BotAutomationOp, type BotChat, type BotEventRule,
  type BotGroup, type BotGroupPost, type BotItem, type BotItemEvent, type BotProfile, type ConnectorBinding, type ConnectorStore, type Deps, type DomainError, type InboundEvent,
  type PreambleSource, type Principal, type Result, type Session
} from '@agent-hub/domain';
import type { BotAutomationsStore, BotAutoResultRoute } from '@agent-hub/storage-sqlite';
import type { BotsCore } from './items.ts';
import type { ChannelReply } from './channels.ts';
import { turnText } from './groups.ts';
import type { BotGithub } from './github.ts';

type R<T> = Result<T, DomainError>;
/** 跑过的一次性提醒停用时写的原因：之后由节拍删掉。 */
export const ONCE_SPENT = '已提醒';
export const ONCE_EXPIRED = '等了 30 天没等到，已过期';

export interface AutomationsCore extends BotsCore {
  profile(botId: string): Promise<BotProfile | null>;
  managed(actor: Principal | null, botId: string): Promise<R<{ profile: BotProfile }>>;
  /** 在家里开一条没有首轮的 chat（自动化跑之前要先有会话）。 */
  openChat(profile: BotProfile, target: { kind: BotChat['kind']; origin: string; title: string }): Promise<R<{ chat: BotChat; session: Session }>>;
  chatByOrigin(botId: string, kind: string, origin: string): Promise<BotChat | null>;
  homeChat(botId: string, userId: string): Promise<BotChat | null>;
  session(id: string): Promise<Session | null>;
  preambleWith(profile: BotProfile, source: PreambleSource, firstRun: boolean): Promise<string>;
  withPreamble(preamble: string, text: string): string;
  postWith(chat: BotChat, input: { authorUserId: string; author: { id: string; name: string }; promptActor: 'account' | 'system'; text: string; deliveryText: string; requestId: string }): Promise<R<unknown>>;
  userName(userId: string): Promise<string>;
}
/** P7：自动化在群里跑 / 挂在待办上 / 结果发到 GitHub 或渠道要用到的口。 */
export interface AutomationsExtras {
  readonly groups?: {
    group(id: string): BotGroup | null;
    byTeam(teamId: string): BotGroup[];
    post(p: BotGroupPost, requestId: string | null): unknown;
    relay(r: { deliveryId: string; kind: 'group'; botId: string; groupId: string; chain: string; depth: number; initiator: string; replyChatId: null }): void;
  };
  readonly items?: { byNumber(botId: string, n: number): BotItem | null; update(item: BotItem, ev: BotItemEvent | null): void; event(ev: BotItemEvent): void };
  readonly github?: { client: BotGithub; tokenOf(teamId: string): Promise<string | null> } | null;
  readonly channelReply?: ChannelReply | null;
  readonly log?: (m: string) => void;
}
export interface AutomationsHub {
  emit(bindingId: string, event: InboundEvent): Promise<void>;
  sources?(): { id: string; label?: string; kinds: readonly string[] }[];
}

const isEventBinding = (b: ConnectorBinding) => Array.isArray(b.params.on);
const rulesOf = (b: ConnectorBinding): BotEventRule[] => (Array.isArray(b.params.on) ? b.params.on as BotEventRule[] : []);
const triggerOf = (b: ConnectorBinding, onceBy: number | null): AutomationTrigger => {
  if (isEventBinding(b)) return b.kind === 'once' ? { kind: 'once', at: b.params.onceTimed === true ? onceBy : null, on: rulesOf(b) } : { kind: 'event', on: rulesOf(b) };
  if (b.connector === BOT_ONCE_CONNECTOR) return { kind: 'once', at: onceBy ?? 0 };
  if (typeof b.params.cron === 'string') return { kind: 'schedule', cron: b.params.cron };
  return { kind: 'every', everyMin: typeof b.params.everyMin === 'number' ? b.params.everyMin : 15 };
};
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const strList = (v: unknown) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string').map((s: string) => s.trim()).filter(Boolean) : undefined);
function parseRules(v: unknown): BotEventRule[] {
  if (!Array.isArray(v)) return [];
  return v.map((r) => {
    const x = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    const out: Record<string, unknown> = { source: String(x.source ?? ''), event: String(x.event ?? '') };
    const inn = strList(x.in); if (inn) out.in = inn;
    if (typeof x.textContains === 'string' && x.textContains.trim()) out.textContains = x.textContains.trim();
    const from = strList(x.from); if (from && from.length) out.from = from;
    return out as unknown as BotEventRule;
  });
}
/** 解析出错的定时（cron / rrule / preset 不对）带上原因，交给校验报出来。 */
type ParsedTrigger = AutomationTrigger & { readonly invalid?: string };
function parseTrigger(v: unknown): ParsedTrigger | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const t = v as Record<string, unknown>;
  if (t.kind === 'every') return { kind: 'every', everyMin: Number(t.everyMin ?? AUTOMATION_MIN_EVERY_MIN) };
  if (t.kind === 'schedule') {
    const n = normalizeSchedule({ ...(typeof t.cron === 'string' ? { cron: t.cron } : {}), ...(typeof t.rrule === 'string' ? { rrule: t.rrule } : {}), ...(typeof t.preset === 'string' ? { preset: t.preset } : {}), ...(typeof t.at === 'string' ? { at: t.at } : {}), ...(typeof t.weekday === 'number' ? { weekday: t.weekday } : {}) });
    return n.ok ? { kind: 'schedule', cron: n.cron } : { kind: 'schedule', cron: '', invalid: n.reason };
  }
  if (t.kind === 'event') return { kind: 'event', on: parseRules(t.on) };
  if (t.kind === 'once') {
    const on = t.on === undefined ? undefined : parseRules(t.on);
    return { kind: 'once', at: t.at === null || t.at === undefined ? null : Number(t.at), ...(on ? { on } : {}) };
  }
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
    ...(typeof args.letBotReact === 'boolean' ? { letBotReact: args.letBotReact } : {}),
    ...(args.item !== undefined && args.item !== null ? { item: Number(args.item) } : {}),
    ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {})
  };
}

/**
 * P4 + P7：Bot 自动化（ADR 0040 §9，对齐 Orca）。数据在 connector_binding（加 bot_id 等列）：
 * 定时（间隔 / 墙钟 cron）由 timer 源打点；事件由 bot-event 源（GitHub 轮询、webhook）或渠道源（飞书 / 假渠道）发；
 * ConnectorHub 记运行和失败；这里管：建 / 改 / 删、在哪跑（新开 / 固定 / 指定对话 / 群）、怎么投（经 Bot 受理、带 preamble）、
 * 结果发到哪（对话 / Home / 原线程 / 渠道 / issue）、一次性提醒和等待。
 */
export function createBotAutomationsService(deps: { now(): number }, connectors: ConnectorStore, store: BotAutomationsStore, core: AutomationsCore, hub: () => AutomationsHub | null, extras: AutomationsExtras = {}) {
  const now = () => deps.now();
  const log = extras.log ?? (() => undefined);
  const tzOf = (p: BotProfile) => p.settings.timeZone ?? DEFAULT_BOT_TIMEZONE;

  async function view(b: ConnectorBinding): Promise<BotAutomation | null> {
    const cols = store.cols(b.id);
    if (!cols) return null;
    const runs = await connectors.runs(b.id, 5);
    const trigger = triggerOf(b, cols.onceBy);
    return {
      id: b.id, botId: cols.botId, name: b.name, prompt: typeof b.params.prompt === 'string' ? b.params.prompt : '', trigger,
      runsIn: isRunsIn(cols.runsIn) ? cols.runsIn : 'new', resultsTo: isResultsTo(cols.resultsTo) ? cols.resultsTo : 'chat',
      letBotReact: b.params.letBotReact === true, item: typeof b.params.item === 'number' ? b.params.item : null, timeZone: b.timeZone || DEFAULT_BOT_TIMEZONE,
      hook: typeof b.params.hookKey === 'string', enabled: b.enabled, pausedReason: b.pausedReason,
      nextRunAt: trigger.kind === 'once' ? cols.onceBy : trigger.kind === 'event' ? null : b.nextRunAt, createdBy: b.createdBy, createdAt: b.createdAt,
      runs: runs.map((r) => ({ id: r.id, state: r.state, reason: r.reason, sessionId: r.sessionId, at: r.createdAt }))
    };
  }
  // 同一张 connector_binding 里也有 P5 的渠道绑定（同样带 bot_id）：自动化 = 定时器 / 一次性 / 带 on 规则的事件绑定。
  const isAutomation = (b: ConnectorBinding) => b.connector === 'timer' || b.connector === BOT_ONCE_CONNECTOR || b.connector === BOT_EVENT_CONNECTOR || isEventBinding(b);
  const summary = (a: BotAutomation) => ({
    ...a, summary: [describeTrigger(a.trigger, a.timeZone), RUNS_IN_LABEL(a.runsIn), a.resultsTo === 'chat' ? '' : RESULTS_TO_LABEL(a.resultsTo)].filter(Boolean).join(' · ')
  });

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
  async function placeOk(profile: BotProfile, input: Partial<BotAutomationInput>): Promise<R<void>> {
    const runsIn = input.runsIn;
    if (runsIn?.startsWith('chat:')) {
      const chat = await core.chat(runsIn.slice(5));
      if (!chat || chat.botId !== profile.botId || chat.archivedAt !== null) return err(invalid('「续在指定对话」要选这个 Bot 自己还在用的对话'));
    }
    if (runsIn?.startsWith('group:')) {
      const g = extras.groups?.group(runsIn.slice(6)) ?? null;
      if (!g || g.teamId !== profile.teamId || !g.members.includes(profile.botId)) return err(invalid('「在群里跑」要选这个 Bot 在里面的群'));
    }
    const rules = input.trigger ? eventRulesOf(input.trigger) : [];
    const to = input.resultsTo ?? '';
    if ((rules.some((r) => r.source === 'github') || to.startsWith('issue:')) && !(extras.github && await extras.github.tokenOf(profile.teamId))) return err(invalid('团队还没配 GitHub token：GitHub 事件和评论都用它'));
    const channel = rules.find((r) => r.source === 'feishu' || r.source === 'fake')?.source ?? (to.startsWith('channel:') ? to.split(':')[1] : null);
    if (channel && !(hub()?.sources?.() ?? []).some((s) => s.id === channel)) return err(invalid(`没接 ${channel === 'feishu' ? '飞书' : channel}`));
    if (input.item !== undefined && !extras.items?.byNumber(profile.botId, input.item)) return err(invalid(`没有 #${input.item} 这个待办`));
    return ok(undefined);
  }
  const paramsOf = (input: { prompt: string; trigger: AutomationTrigger; letBotReact?: boolean; item?: number | null }, prior: Record<string, unknown> = {}): Record<string, unknown> => {
    const t = input.trigger;
    const rules = eventRulesOf(t);
    const hook = rules.some((r) => r.source === 'webhook');
    return {
      prompt: input.prompt.trim(),
      ...(t.kind === 'every' ? { everyMin: t.everyMin } : {}),
      ...(t.kind === 'schedule' ? { cron: t.cron } : {}),
      ...(rules.length ? { on: rules } : {}),
      ...(t.kind === 'once' && rules.length ? { onceTimed: t.at !== null } : {}),
      ...(input.letBotReact ? { letBotReact: true } : {}),
      ...(typeof input.item === 'number' ? { item: input.item } : {}),
      ...(hook ? { hookKey: typeof prior.hookKey === 'string' ? prior.hookKey : randomBytes(24).toString('base64url') } : {})
    };
  };
  const onceByOf = (t: AutomationTrigger) => t.kind === 'once' ? t.at ?? now() + ONCE_EVENT_TTL_MS : null;
  const kindOf = (t: AutomationTrigger) => t.kind === 'once' ? 'once' : t.kind === 'event' ? 'event' : 'tick';
  const invalidOf = (input: Partial<BotAutomationInput>) => (input.trigger as ParsedTrigger | undefined)?.invalid ?? null;

  /** `paused`：模板 / 导入建的给原因，默认暂停。 */
  async function create(profile: BotProfile, createdBy: string, input: Partial<BotAutomationInput>, paused: string | null = null): Promise<R<ReturnType<typeof summary>>> {
    const bad = invalidOf(input);
    if (bad) return err(invalid(bad));
    const problem = automationProblem(input, now());
    if (problem) return err(invalid(problem));
    const placed = await placeOk(profile, input);
    if (!placed.ok) return placed;
    if (await countOf(profile.botId) >= 50) return err(conflict('一个 Bot 最多 50 个自动化'));
    const t = input.trigger!;
    const at = now();
    const enabled = paused === null && input.enabled !== false;
    const b: ConnectorBinding = {
      id: `auto_${newId()}`, connector: automationConnector(t), kind: kindOf(t),
      agentProjectId: profile.homeProjectId ?? '', agentName: `${BOT_AGENT_PREFIX}${profile.botId}`, projectId: null, name: input.name!.trim(),
      target: 'new', targetKind: 'session', groupId: null,
      params: paramsOf({ prompt: input.prompt!, trigger: t, ...(input.letBotReact !== undefined ? { letBotReact: input.letBotReact } : {}), ...(input.item !== undefined ? { item: input.item } : {}) }),
      enabled, pausedReason: enabled ? null : paused ?? '已暂停', consecutiveFailures: 0, nextRunAt: null, mainSessionId: null,
      createdBy, timeZone: tzOf(profile), createdAt: at, updatedAt: at
    };
    await connectors.saveBinding(b);
    store.setCols(b.id, { botId: profile.botId, runsIn: input.runsIn ?? 'new', resultsTo: input.resultsTo ?? 'chat', onceBy: onceByOf(t) });
    return ok(summary((await view(b))!));
  }

  async function patch(profile: BotProfile, id: string, input: Partial<BotAutomationInput>, resumeAllowed: boolean): Promise<R<ReturnType<typeof summary>>> {
    const found = await owned(profile.botId, id);
    if (!found.ok) return found;
    const b = found.value;
    const cur = (await view(b))!;
    const bad = invalidOf(input);
    if (bad) return err(invalid(bad));
    const merged = {
      name: input.name ?? cur.name, prompt: input.prompt ?? cur.prompt, trigger: input.trigger ?? cur.trigger, runsIn: input.runsIn ?? cur.runsIn, resultsTo: input.resultsTo ?? cur.resultsTo,
      letBotReact: input.letBotReact ?? cur.letBotReact, ...(input.item ?? cur.item ? { item: (input.item ?? cur.item)! } : {})
    };
    if (input.trigger && automationConnector(input.trigger) !== b.connector) return err(invalid('换触发方式请删了重建'));
    const check = input.trigger || input.name || input.prompt ? merged
      : { ...merged, trigger: cur.trigger.kind === 'once' && cur.trigger.at !== null ? { ...cur.trigger, at: Math.max(cur.trigger.at, now()) } : cur.trigger };
    const problem = automationProblem(check, now());
    if (problem) return err(invalid(problem));
    const placed = await placeOk(profile, { ...input, trigger: merged.trigger, ...(input.resultsTo ? {} : { resultsTo: undefined }) } as Partial<BotAutomationInput>);
    if (!placed.ok) return placed;
    if (input.enabled === true && !b.enabled && !resumeAllowed) return err(forbidden('恢复自动化要主人来'));
    const resume = input.enabled === true && !b.enabled;
    const t = merged.trigger;
    const next: ConnectorBinding = {
      ...b, name: merged.name.trim(), kind: kindOf(t), params: paramsOf({ prompt: merged.prompt, trigger: t, letBotReact: merged.letBotReact, item: merged.item ?? null }, b.params),
      ...(input.enabled !== undefined ? { enabled: input.enabled, pausedReason: input.enabled ? null : '已暂停' } : {}),
      ...(resume ? { consecutiveFailures: 0, nextRunAt: null } : {}),
      ...(input.trigger ? { nextRunAt: null } : {}),
      timeZone: tzOf(profile), updatedAt: now()
    };
    await connectors.saveBinding(next);
    store.setCols(b.id, { botId: profile.botId, runsIn: merged.runsIn, resultsTo: merged.resultsTo, onceBy: input.trigger ? onceByOf(t) : store.cols(b.id)?.onceBy ?? null });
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
    await h.emit(id, { kind: 'tick', externalId: `manual-${now()}-${newId().slice(0, 8)}`, title: b.name, text: isEventBinding(b) ? '（主人点了「立即运行」，没有触发事件）' : typeof b.params.prompt === 'string' ? b.params.prompt : b.name });
    return ok({ queued: true });
  }

  /** ConnectorHub 要会话时：按 runsIn 找或开 chat。不是 Bot 自动化返回 null，交回旧路径。 */
  async function spawn(bindingId: string): Promise<R<Session> | null> {
    const cols = store.cols(bindingId);
    if (!cols) return null;
    const b = await connectors.binding(bindingId);
    const profile = await core.profile(cols.botId);
    if (!b || !profile) return err(notFound('Bot 不存在了'));
    if (!isAutomation(b)) return null;
    if (profile.paused) return err(conflict('Bot 已暂停'));
    const chatSession = async (chat: BotChat | null): Promise<R<Session> | null> => {
      if (!chat) return null;
      const s = await core.session(chat.sessionId);
      return s ? ok(s) : null;
    };
    if (cols.runsIn.startsWith('chat:')) {
      const chat = await core.chat(cols.runsIn.slice(5));
      if (!chat || chat.archivedAt !== null) return err(conflict('指定的对话已归档：请改「在哪跑」'));
      return (await chatSession(chat)) ?? err(notFound('对话的会话不见了'));
    }
    if (cols.runsIn.startsWith('group:')) {
      const g = extras.groups?.group(cols.runsIn.slice(6)) ?? null;
      if (!g || !g.members.includes(profile.botId)) return err(conflict('群不在了或 Bot 已不在群里：请改「在哪跑」'));
      const origin = `group:${g.id}:${g.room}`;
      const got = await chatSession(await core.chatByOrigin(profile.botId, 'group', origin));
      if (got) return got;
      const opened = await core.openChat(profile, { kind: 'group', origin, title: g.name });
      return opened.ok ? ok(opened.value.session) : opened;
    }
    if (cols.runsIn === 'main') {
      const got = await chatSession(await core.chatByOrigin(profile.botId, 'automation', `automation:${bindingId}`));
      if (got) return got;
      const opened = await core.openChat(profile, { kind: 'automation', origin: `automation:${bindingId}`, title: b.name });
      return opened.ok ? ok(opened.value.session) : opened;
    }
    const stamp = new Intl.DateTimeFormat('zh-CN', { timeZone: b.timeZone || DEFAULT_BOT_TIMEZONE, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(now()));
    const opened = await core.openChat(profile, { kind: 'automation', origin: `automation:${bindingId}:${newId().slice(0, 8)}`, title: `${b.name} · ${stamp}` });
    return opened.ok ? ok(opened.value.session) : opened;
  }

  /** 这次运行是由哪个外部线程触发的（resultsTo=thread 回到那里）。 */
  function threadOf(b: ConnectorBinding, externalId: string): BotAutoResultRoute['thread'] {
    const gh = /^gh:([^#\s]+\/[^#\s]+)#(\d+):/.exec(externalId);
    if (gh) return { kind: 'github', repo: gh[1]!, number: Number(gh[2]) };
    if (b.connector === 'feishu' || b.connector === 'fake') {
      const th = channelThread(b.connector, externalId);
      return { kind: 'channel', connector: b.connector, conversation: th.conversation, replyTo: th.replyTo };
    }
    return null;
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
    const cols = binding ? store.cols(binding.id) : null;
    if (!binding || !cols || !run || !isAutomation(binding)) return null;
    const name = binding.name;
    const trigger = triggerOf(binding, cols.onceBy);
    const prompt = typeof binding.params.prompt === 'string' ? binding.params.prompt : name;
    // 定时 / 一次性：投的就是 prompt（带来源头）；事件触发：prompt + 事件内容（外部内容只当数据）。
    const visible = isEventBinding(binding) ? `${prompt}\n\n[触发事件]\n${text}`.slice(0, 20_000) : text;
    const firstLine = run.externalId.startsWith('manual-') ? '主人点了立即运行' : describeTrigger(trigger, binding.timeZone || DEFAULT_BOT_TIMEZONE);
    const deliveryText = session.lastSeq === 0
      ? core.withPreamble(await core.preambleWith(profile, { kind: 'automation', label: name, detail: firstLine }, false), visible)
      : visible;
    const posted = await core.postWith(chat, {
      authorUserId: author.id, author: { id: `automation:${binding.id}`, name: `自动化 · ${name}` }, promptActor: 'system',
      text: visible, deliveryText, requestId: `auto:${newId()}`
    });
    if (!posted.ok) return posted;
    const deliveryId = ((posted.value as { receipt?: { deliveryId?: string } }).receipt?.deliveryId) ?? null;
    const runsIn = cols.runsIn;
    const resultsTo = isResultsTo(cols.resultsTo) ? cols.resultsTo : 'chat';
    if (deliveryId && runsIn.startsWith('group:') && extras.groups) {
      const g = extras.groups.group(runsIn.slice(6));
      if (g) {
        const chain = `gp_${newId()}`;
        extras.groups.post({ id: chain, groupId: g.id, room: g.room, author: 'system', authorName: '系统', text: `⏱ @${profile.handle} 的自动化「${name}」开始跑`, chain, depth: 0, at: now() }, null);
        extras.groups.relay({ deliveryId, kind: 'group', botId: profile.botId, groupId: g.id, chain, depth: 0, initiator: profile.ownerUserId, replyChatId: null });
      }
    } else if (deliveryId && resultsTo !== 'chat' && resultsTo !== 'none') {
      store.result(deliveryId, profile.botId, binding.id, { to: resultsTo, letBotReact: binding.params.letBotReact === true, name, thread: resultsTo === 'thread' ? threadOf(binding, run.externalId) : null }, now());
    }
    // 一次性：投出去就算用掉（等事件的也一样）；挂了待办的，在待办上记「等到了」。
    if (trigger.kind === 'once' && !run.externalId.startsWith('manual-')) {
      await connectors.saveBinding({ ...binding, enabled: false, pausedReason: ONCE_SPENT, updatedAt: now() });
      waitEnded(profile, binding, run.externalId.startsWith('once-') ? '到点了' : '等到了事件');
    }
    return posted;
  }

  function waitEnded(profile: BotProfile, b: ConnectorBinding, what: string) {
    const n = typeof b.params.item === 'number' ? b.params.item : null;
    const item = n && extras.items ? extras.items.byNumber(profile.botId, n) : null;
    if (!item || !extras.items) return;
    const ev: BotItemEvent = { id: `ev_${newId()}`, itemUid: item.uid, kind: 'wait_ended', actor: 'system', data: { reason: `${what}（自动化「${b.name}」）`, automation: b.name }, at: now() };
    if (item.status === 'waiting') extras.items.update({ ...item, status: 'working', waitingOn: null, updatedAt: now() }, ev);
    else extras.items.event(ev);
  }

  /** 回合结束：自动化的结果按 resultsTo 发出去（只认领一次）。 */
  async function onEnded(sessionId: string, seq: number, deliveryId: string | undefined, sessions: Pick<Deps, 'sessions'>): Promise<void> {
    if (!deliveryId) return;
    const claimed = store.claimResult(deliveryId);
    if (!claimed) return;
    const profile = await core.profile(claimed.botId);
    if (!profile) return;
    const said = (await turnText(sessions, sessionId, seq)).trim();
    if (!said || isBotNoReply(said)) return;
    const { route } = claimed;
    const body = said.slice(0, 8000);
    const owner = await core.userName(profile.ownerUserId);
    if (route.to === 'home') {
      const home = await core.homeChat(profile.botId, profile.ownerUserId);
      const text = `[自动化「${route.name}」的结果]\n${body}`;
      if (route.letBotReact && home && home.archivedAt === null) {
        const r = await core.postWith(home, { authorUserId: profile.ownerUserId, author: { id: `automation:${claimed.bindingId}`, name: `自动化 · ${route.name}` }, promptActor: 'system',
          text, deliveryText: `${text}\n\n（这是你的自动化跑出来的结果。看看要不要接着处理；不用就整条只写 NO_REPLY。）`, requestId: `auto-home:${deliveryId}` });
        if (!r.ok) log(`自动化结果转 Home 失败：${r.error.message}`);
      } else store.note(`note_${deliveryId}`, `home:${profile.ownerUserId}`, profile.botId, text, now());
      return;
    }
    const sign = `\n\n— @${profile.handle} 代 ${owner} 发（自动化「${route.name}」）`;
    const github = async (repo: string, n: number) => {
      const token = extras.github ? await extras.github.tokenOf(profile.teamId) : null;
      if (!token || !extras.github) { log('自动化结果没发到 GitHub：团队没配 token'); return; }
      const r = await extras.github.client.comment(token, repo, n, `${body}${sign}`);
      if (!r.ok) log(`自动化结果发 GitHub 失败：${r.reason}`);
    };
    const channel = async (connector: string, conversation: string, replyTo: string | null) => {
      const sent = extras.channelReply ? await extras.channelReply(connector, { conversation, replyTo, body, outboxId: `bot-auto:${deliveryId}` }).catch(() => false) : false;
      if (!sent) log(`自动化结果没发出去：${connector} 没有出站口`);
    };
    if (route.to === 'thread') {
      const th = route.thread;
      if (th?.kind === 'github') await github(th.repo, th.number);
      else if (th?.kind === 'channel') await channel(th.connector, th.conversation, th.replyTo);
      return;
    }
    const issue = /^issue:(.+)#(\d+)$/.exec(route.to);
    if (issue) { await github(issue[1]!, Number(issue[2])); return; }
    const ch = /^channel:(feishu|fake):(.+)$/.exec(route.to);
    if (ch) await channel(ch[1]!, ch[2]!, null);
  }

  /** 一次性提醒：到点跑一次 → 停用并标「已提醒」；只等事件的到期就过期；跑完的删掉。 */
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
      if (isEventBinding(b) && b.params.onceTimed !== true) {
        await connectors.saveBinding({ ...b, enabled: false, pausedReason: ONCE_EXPIRED, updatedAt: now() });
        continue;
      }
      // 先投（emit 只认启用中的绑定），deliver 里停用；同一个 externalId 只会插一条运行，节拍重入也不会跑两次。
      await h.emit(id, { kind: 'once', externalId: `once-${store.cols(id)?.onceBy ?? 0}`, title: b.name, text: typeof b.params.prompt === 'string' ? b.params.prompt : b.name });
      const fresh = (await connectors.binding(id)) ?? b;
      if (fresh.enabled) await connectors.saveBinding({ ...fresh, enabled: false, pausedReason: ONCE_SPENT, updatedAt: now() });
    }
    for (const reason of [ONCE_SPENT, ONCE_EXPIRED]) for (const id of store.onceSpent(reason)) { store.removeRuns(id); await connectors.deleteBinding(id); }
  }

  /** Webhook：带密钥的 POST → 一次事件（每个自动化每分钟最多 30 次）。 */
  const hookHits = new Map<string, number[]>();
  async function hook(id: string, key: string, body: string, requestId: string | null): Promise<R<{ accepted: true }>> {
    const b = await connectors.binding(id);
    const want = b && typeof b.params.hookKey === 'string' ? Buffer.from(b.params.hookKey) : null;
    const got = Buffer.from(key);
    if (!b || !want || want.length !== got.length || !timingSafeEqual(want, got) || !rulesOf(b).some((r) => r.source === 'webhook')) return err(notFound('没有这个 webhook'));
    if (!b.enabled) return err(conflict('自动化已暂停'));
    const at = now();
    const hits = (hookHits.get(id) ?? []).filter((x) => x > at - 60_000);
    if (hits.length >= 30) return err(conflict('太频繁了：每分钟最多 30 次'));
    hits.push(at); hookHits.set(id, hits);
    const h = hub();
    if (!h) return err(conflict('自动化还没接线'));
    const ext = `hook:${(requestId && /^[A-Za-z0-9_.:-]{1,100}$/.test(requestId) ? requestId : `${at}-${newId().slice(0, 8)}`)}`;
    await h.emit(id, { kind: 'webhook', externalId: ext, title: `Webhook · ${b.name}`, text: untrusted(body.slice(0, 8000) || '（空正文）') });
    return ok({ accepted: true });
  }

  const sourcesOf = () => (hub()?.sources?.() ?? []).map((s) => s.id);
  async function optionsFor(profile: BotProfile) {
    const sources = sourcesOf();
    const groups = (extras.groups?.byTeam(profile.teamId) ?? []).filter((g) => g.members.includes(profile.botId)).map((g) => ({ id: g.id, name: g.name }));
    return triggerOptions({ github: !!(extras.github && await extras.github.tokenOf(profile.teamId)), feishu: sources.includes('feishu'), fake: sources.includes('fake'), timeZone: tzOf(profile), groups });
  }

  /** bot.automation.* / bot.trigger_options。 */
  async function tool(op: BotAutomationOp, args: Record<string, unknown>, sessionId: string): Promise<R<unknown>> {
    const t = await core.turnOf(sessionId);
    if (!t.ok) return op === 'trigger_options' ? ok(triggerOptions({ github: false, feishu: false, fake: false, timeZone: DEFAULT_BOT_TIMEZONE, groups: [] })) : t;
    const { profile, turn } = t.value;
    if (op === 'trigger_options') return ok(await optionsFor(profile));
    if (op === 'list') return ok((await listOf(profile.botId)).map(({ ...a }) => a));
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
    spawn, deliver, onceTick, tool, create, onEnded, hook,
    isEventBinding,
    async list(actor: Principal | null, botId: string) {
      const seen = await core.visible(actor, botId);
      if (!seen.ok) return seen;
      return ok(await listOf(botId));
    },
    async options(actor: Principal | null, botId: string) {
      const m = await core.managed(actor, botId);
      return m.ok ? ok(await optionsFor(m.value.profile)) : m;
    },
    /** 主人复制 webhook 地址：路径 + 密钥（只给主人）。 */
    async hookUrl(actor: Principal | null, botId: string, id: string, rotate: boolean) {
      const m = await core.managed(actor, botId);
      if (!m.ok) return m;
      const found = await owned(botId, id);
      if (!found.ok) return found;
      const b = found.value;
      if (typeof b.params.hookKey !== 'string') return err(invalid('这个自动化不是 webhook 触发'));
      let key = b.params.hookKey;
      if (rotate) { key = randomBytes(24).toString('base64url'); await connectors.saveBinding({ ...b, params: { ...b.params, hookKey: key }, updatedAt: now() }); }
      return ok({ path: `/api/v2/hooks/${b.id}`, key, header: 'x-hook-key' });
    },
    /** Home 便条（resultsTo=home 且不让 Bot 接着处理）：主人下次在 Home 说话时带上。 */
    notesFor: (ownerUserId: string) => store.notes(`home:${ownerUserId}`),
    takeNotes: (ids: readonly string[]) => store.takeNotes(ids),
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
    /** Bot 换时区：它的定时按新时区重排（下次时间清空，由 timer 源重算）。 */
    async setTimeZone(botId: string, timeZone: string) {
      for (const id of store.idsOf(botId)) {
        const b = await connectors.binding(id);
        if (b && isAutomation(b) && b.timeZone !== timeZone) await connectors.saveBinding({ ...b, timeZone, ...(typeof b.params.cron === 'string' ? { nextRunAt: null } : {}), updatedAt: now() });
      }
    },
    /** 删 Bot 时级联：它的自动化全删。 */
    async removeBot(botId: string) { for (const id of store.idsOf(botId)) { store.removeRuns(id); await connectors.deleteBinding(id); } store.removeBotNotes(botId); }
  };
}
export type BotAutomationsService = ReturnType<typeof createBotAutomationsService>;
