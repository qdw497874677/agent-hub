/**
 * Bot 自动化（ADR 0040 §9）：收编 connector_binding。纯函数：校验、摘要、在哪跑。
 * 定时走现成的 timer 源（everyMin），一次性走 `once_by`，到点跑一次后删掉。
 */

import { DEFAULT_BOT_TIMEZONE, describeCron, normalizeSchedule } from './schedule.ts';

export const AUTOMATION_MIN_EVERY_MIN = 5;
export const AUTOMATION_MAX_EVERY_MIN = 7 * 24 * 60;
/** 一次性提醒的 connector 名：没有对应的入站源，由 Bot v2 自己的节拍触发。 */
export const BOT_ONCE_CONNECTOR = 'bot-once';
export const BOT_AGENT_PREFIX = 'bot:';
export const MIGRATED_PAUSE = '从旧版迁移来的，确认后再启用';
export const TEMPLATE_PAUSE = '模板带的，确认后再启用';

/** 事件触发（ADR 0040 §9，对齐 Orca）：GitHub 由 Bot 自己轮询；飞书 / 假渠道走现成入站；webhook 是带密钥的公开地址。 */
export const BOT_EVENT_CONNECTOR = 'bot-event';
export const GITHUB_EVENT_KINDS = ['pr_opened', 'pr_merged', 'pr_closed', 'ci_failed', 'ci_passed', 'issue_opened'] as const;
export type GithubEventKind = typeof GITHUB_EVENT_KINDS[number];
export const GITHUB_EVENT_LABEL: Record<GithubEventKind, string> = {
  pr_opened: 'PR 开了', pr_merged: 'PR 合并了', pr_closed: 'PR 关了（没合并）', ci_failed: 'PR 检查失败', ci_passed: 'PR 检查通过', issue_opened: '新 issue'
};
export type BotEventSource = 'github' | 'feishu' | 'fake' | 'webhook';
export type BotEventRule =
  | { readonly source: 'github'; readonly event: GithubEventKind; readonly in: readonly string[]; readonly textContains?: string; readonly from?: readonly string[] }
  | { readonly source: 'feishu' | 'fake'; readonly event: 'message'; readonly in?: readonly string[]; readonly textContains?: string; readonly from?: readonly string[] }
  | { readonly source: 'webhook'; readonly event: 'call' };
/** 一次性等事件：最长等这么久，过期就删。 */
export const ONCE_EVENT_TTL_MS = 30 * 24 * 3_600_000;

export type AutomationTrigger =
  | { readonly kind: 'every'; readonly everyMin: number }
  /** 墙钟定时：5 段 cron，按 Bot 的时区；创建时也可以给 preset / rrule，落库都是 cron。 */
  | { readonly kind: 'schedule'; readonly cron: string }
  | { readonly kind: 'event'; readonly on: readonly BotEventRule[] }
  /** at = 到点；on = 等事件；两个都给 = 先到先跑。只给 on 时 at 为 null（最长等 30 天）。 */
  | { readonly kind: 'once'; readonly at: number | null; readonly on?: readonly BotEventRule[] };
/** new = 每次新开一条；main = 这个自动化固定一条；chat:<id> = 续在那条对话里；group:<id> = 在群里跑（结果贴群）。 */
export type AutomationRunsIn = 'new' | 'main' | `chat:${string}` | `group:${string}`;
/**
 * chat = 留在跑的那条对话里；none = 不提醒；home = 转到 Home Chat（letBotReact 决定 Bot 要不要接着处理）；
 * thread = 回到触发它的外部线程（GitHub PR / issue 评论，飞书原会话）；channel:<feishu|fake>:<会话 id> = 发到指定渠道会话；issue:<owner/repo#n> = 评论到那个 issue / PR。
 */
export type AutomationResultsTo = 'chat' | 'none' | 'home' | 'thread' | `channel:${string}` | `issue:${string}`;

export interface BotAutomationInput {
  readonly name: string;
  readonly prompt: string;
  readonly trigger: AutomationTrigger;
  readonly runsIn?: AutomationRunsIn;
  readonly resultsTo?: AutomationResultsTo;
  /** resultsTo=home 时：true = 结果作为一条消息让 Bot 接着处理；false = 记成便条，等主人下次说话时带上。 */
  readonly letBotReact?: boolean;
  /** 一次性等待挂在哪个待办上（等到了在待办上记一笔）。 */
  readonly item?: number;
  readonly enabled?: boolean;
}

export interface BotAutomationRun { readonly id: string; readonly state: string; readonly reason: string | null; readonly sessionId: string | null; readonly at: number }
export interface BotAutomation {
  readonly id: string;
  readonly botId: string;
  readonly name: string;
  readonly prompt: string;
  readonly trigger: AutomationTrigger;
  readonly runsIn: AutomationRunsIn;
  readonly resultsTo: AutomationResultsTo;
  readonly letBotReact: boolean;
  readonly item: number | null;
  /** 时区（定时按墙钟算）。 */
  readonly timeZone: string;
  /** webhook 触发才有：完整地址要另调接口拿（带密钥）。 */
  readonly hook: boolean;
  readonly enabled: boolean;
  readonly pausedReason: string | null;
  readonly nextRunAt: number | null;
  readonly createdBy: string;
  readonly createdAt: number;
  readonly runs: readonly BotAutomationRun[];
}

export const isRunsIn = (v: unknown): v is AutomationRunsIn =>
  v === 'new' || v === 'main' || (typeof v === 'string' && /^(chat|group):[A-Za-z0-9_-]{1,80}$/.test(v));
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const isResultsTo = (v: unknown): v is AutomationResultsTo =>
  v === 'chat' || v === 'none' || v === 'home' || v === 'thread'
  || (typeof v === 'string' && (/^channel:(feishu|fake):[A-Za-z0-9_.:@-]{1,120}$/.test(v) || /^issue:[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}#\d{1,9}$/.test(v)));
export const eventRulesOf = (t: AutomationTrigger): readonly BotEventRule[] => t.kind === 'event' ? t.on : t.kind === 'once' ? t.on ?? [] : [];
/** 这条自动化的绑定挂在哪个入站源上：GitHub / webhook 由 Bot 自己的 bot-event 源发；飞书 / 假渠道直接挂渠道源。 */
export function automationConnector(t: AutomationTrigger): string {
  if (t.kind === 'every' || t.kind === 'schedule') return 'timer';
  const rules = eventRulesOf(t);
  if (rules.length === 0) return BOT_ONCE_CONNECTOR;
  const s = rules[0]!.source;
  return s === 'feishu' || s === 'fake' ? s : BOT_EVENT_CONNECTOR;
}

function ruleProblem(r: unknown): string | null {
  if (!r || typeof r !== 'object') return '事件规则不对';
  const x = r as Record<string, unknown>;
  const list = (v: unknown, max: number, each: (s: string) => boolean) => v === undefined || (Array.isArray(v) && v.length <= max && v.every((s) => typeof s === 'string' && each(s)));
  if (x.textContains !== undefined && (typeof x.textContains !== 'string' || !x.textContains.trim() || x.textContains.length > 100)) return '「包含文字」1–100 个字';
  if (!list(x.from, 20, (s) => s.length > 0 && s.length <= 120)) return '「来自」最多 20 个';
  if (x.source === 'github') {
    if (!GITHUB_EVENT_KINDS.includes(x.event as GithubEventKind)) return `GitHub 事件只能是 ${GITHUB_EVENT_KINDS.join(' / ')}`;
    if (!Array.isArray(x.in) || x.in.length === 0) return 'GitHub 事件要写仓库（owner/name）';
    if (!list(x.in, 10, (s) => REPO.test(s))) return '仓库写成 owner/name，最多 10 个';
    return null;
  }
  if (x.source === 'feishu' || x.source === 'fake') {
    if (x.event !== 'message') return '渠道事件只有 message';
    if (!list(x.in, 10, (s) => s.length > 0 && s.length <= 120)) return '会话 id 最多 10 个';
    return null;
  }
  if (x.source === 'webhook') {
    if (x.event !== 'call') return 'webhook 事件只有 call';
    if (x.textContains !== undefined || x.from !== undefined) return 'webhook 不支持过滤';
    return null;
  }
  return '事件来源只能是 github / feishu / fake / webhook';
}
function rulesProblem(on: unknown): string | null {
  if (!Array.isArray(on) || on.length === 0) return '要至少一条事件规则';
  if (on.length > 5) return '最多 5 条事件规则';
  for (const r of on) { const p = ruleProblem(r); if (p) return p; }
  const sources = new Set(on.map((r) => (r as BotEventRule).source === 'webhook' ? 'github' : (r as BotEventRule).source));
  if (sources.size > 1) return '一个自动化的事件只能来自同一个渠道（GitHub / webhook 可以混用）';
  if (on.filter((r) => (r as BotEventRule).source === 'webhook').length > 1) return 'webhook 只要一条';
  return null;
}

/** 校验输入；返回错误文案或 null。`now` 用来挡过去的一次性时间。 */
export function automationProblem(input: Partial<BotAutomationInput>, now: number): string | null {
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 60) return '名称 1–60 个字';
  const prompt = String(input.prompt ?? '').trim();
  if (!prompt) return '要写到点时对 Bot 说什么';
  if (prompt.length > 4000) return '内容太长（最多 4000 字）';
  const t = input.trigger;
  if (!t) return '要选触发方式';
  if (t.kind === 'every') {
    if (!Number.isInteger(t.everyMin)) return '间隔要是整数分钟';
    if (t.everyMin < AUTOMATION_MIN_EVERY_MIN) return `最短 ${AUTOMATION_MIN_EVERY_MIN} 分钟`;
    if (t.everyMin > AUTOMATION_MAX_EVERY_MIN) return '最长 7 天';
  } else if (t.kind === 'schedule') {
    const n = normalizeSchedule({ cron: t.cron });
    if (!n.ok) return n.reason;
  } else if (t.kind === 'event') {
    const p = rulesProblem(t.on);
    if (p) return p;
  } else if (t.kind === 'once') {
    if (t.at === null) {
      if (!t.on || t.on.length === 0) return '一次性要给时间，或者等某个事件';
    } else {
      if (!Number.isFinite(t.at)) return '提醒时间不对';
      if (t.at < now - 60_000) return '提醒时间已经过了';
      if (t.at > now + 366 * 24 * 3_600_000) return '一年以内';
    }
    if (t.on && t.on.length > 0) { const p = rulesProblem(t.on); if (p) return p; }
  } else return '不认识的触发方式';
  if (input.runsIn !== undefined && !isRunsIn(input.runsIn)) return '「在哪跑」不对';
  if (input.resultsTo !== undefined) {
    if (!isResultsTo(input.resultsTo)) return '「结果发到哪」不对';
    if (input.resultsTo === 'thread') {
      const rules = eventRulesOf(t);
      if (rules.length === 0 || rules.some((r) => r.source === 'webhook')) return '「回到原线程」只能配 GitHub / 渠道事件';
    }
    if (input.runsIn?.startsWith('group:') && input.resultsTo !== 'chat') return '在群里跑的结果就贴在群里';
  }
  if (input.item !== undefined && (!Number.isInteger(input.item) || input.item < 1)) return '待办编号不对';
  return null;
}

/** 收到的事件（已归一）：拿来和规则比。 */
export interface BotEventFact {
  readonly source: BotEventSource;
  readonly event: string;
  /** github：owner/repo；渠道：会话 id。 */
  readonly place: string;
  readonly text: string;
  readonly from: string | null;
}
export function eventMatches(rule: BotEventRule, ev: BotEventFact): boolean {
  if (rule.source !== ev.source || rule.event !== ev.event) return false;
  if (rule.source === 'webhook') return true;
  if (rule.in && rule.in.length > 0 && !rule.in.some((p) => p.toLowerCase() === ev.place.toLowerCase())) return false;
  if (rule.textContains && !ev.text.toLowerCase().includes(rule.textContains.toLowerCase())) return false;
  if (rule.from && rule.from.length > 0 && !(ev.from && rule.from.some((f) => f.replace(/^@/, '').toLowerCase() === ev.from!.replace(/^@/, '').toLowerCase()))) return false;
  return true;
}
export function describeEventRule(r: BotEventRule): string {
  if (r.source === 'webhook') return 'Webhook 被调用';
  const filters = [r.textContains ? `含「${r.textContains}」` : '', r.from && r.from.length ? `来自 ${r.from.join('、')}` : ''].filter(Boolean).join('，');
  if (r.source === 'github') return `GitHub ${r.in.join('、')} · ${GITHUB_EVENT_LABEL[r.event]}${filters ? `（${filters}）` : ''}`;
  const where = r.in && r.in.length ? ` ${r.in.join('、')}` : '';
  return `${r.source === 'feishu' ? '飞书' : '假渠道'}${where} · 新消息${filters ? `（${filters}）` : ''}`;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** 给人看的触发摘要。 */
export function describeTrigger(t: AutomationTrigger, timeZone = DEFAULT_BOT_TIMEZONE): string {
  if (t.kind === 'once') {
    const wait = t.on && t.on.length ? `等 ${t.on.map(describeEventRule).join(' 或 ')}` : '';
    if (t.at === null) return `一次 · ${wait}`;
    let f: string;
    try {
      f = new Intl.DateTimeFormat('zh-CN', { timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(t.at));
    } catch { const d = new Date(t.at); f = `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
    return wait ? `一次 · ${wait}，最晚 ${f}` : `一次 · ${f}`;
  }
  if (t.kind === 'schedule') return describeCron(t.cron);
  if (t.kind === 'event') return t.on.map(describeEventRule).join(' 或 ');
  if (t.everyMin % 1440 === 0) return t.everyMin === 1440 ? '每天' : `每 ${t.everyMin / 1440} 天`;
  if (t.everyMin % 60 === 0) return t.everyMin === 60 ? '每小时' : `每 ${t.everyMin / 60} 小时`;
  return `每 ${t.everyMin} 分钟`;
}

export const RUNS_IN_LABEL = (r: AutomationRunsIn): string => r === 'new' ? '每次新开对话' : r === 'main' ? '固定一条对话' : r.startsWith('group:') ? '在群里跑' : '续在指定对话';
export const RESULTS_TO_LABEL = (r: AutomationResultsTo): string =>
  r === 'chat' ? '结果留在对话' : r === 'none' ? '不提醒' : r === 'home' ? '结果转到 Home' : r === 'thread' ? '回到原线程' : r.startsWith('issue:') ? `评论到 ${r.slice(6)}` : `发到渠道 ${r.split(':').slice(2).join(':')}`;

/** bot.trigger_options：创建前先看能选什么（按这个 Bot 实际接了什么动态给）。 */
export function triggerOptions(avail: { github: boolean; feishu: boolean; fake: boolean; timeZone: string; groups: readonly { id: string; name: string }[] }) {
  const sources = [avail.github ? 'github' : null, avail.feishu ? 'feishu' : null, avail.fake ? 'fake' : null, 'webhook'].filter(Boolean);
  return {
    timeZone: avail.timeZone,
    triggers: [
      { kind: 'schedule', fields: { cron: '5 段 cron（分 时 日 月 周），按 Bot 时区', preset: 'hourly | daily | weekdays | weekly（配 at:"HH:MM"、weekday:0–6）', rrule: 'RRULE 子集：FREQ=DAILY/WEEKLY/HOURLY;BYDAY;BYHOUR;BYMINUTE' }, note: '墙钟定时；最短 5 分钟；hub 不在线错过的只补最近一次（1 小时内）' },
      { kind: 'every', fields: { everyMin: `整数分钟，${AUTOMATION_MIN_EVERY_MIN}–${AUTOMATION_MAX_EVERY_MIN}` }, note: '固定间隔' },
      { kind: 'event', fields: { on: '事件规则数组（1–5 条，同一渠道）' }, note: '有事就跑' },
      { kind: 'once', fields: { at: '毫秒时间戳（可空）', on: '可选：等某个事件，先到先跑；只给 on 最多等 30 天' }, note: '一次性提醒 / 等待；跑一次后删掉' }
    ],
    events: {
      sources,
      github: avail.github ? { events: GITHUB_EVENT_KINDS, fields: { in: '仓库 owner/name 数组（必填）', textContains: '标题或正文包含', from: 'GitHub 登录名数组' }, note: '约 2 分钟查一次' } : '没配团队 GitHub token，用不了',
      feishu: avail.feishu ? { events: ['message'], fields: { in: '飞书会话 id 数组（可空 = 全部）', textContains: '包含文字', from: '发送者 open_id 数组' } } : '没接飞书',
      ...(avail.fake ? { fake: { events: ['message'], fields: { in: '会话 id', textContains: '包含文字', from: '发送者' } } } : {}),
      webhook: { events: ['call'], note: '建好后主人在界面上复制带密钥的地址；POST 的正文就是事件内容' }
    },
    runsIn: { new: '每次新开一条对话（默认）', main: '这个自动化固定一条对话', 'chat:<chatId>': '续在指定对话里', 'group:<groupId>': '在群里跑，结果贴群', groups: avail.groups },
    resultsTo: {
      chat: '结果留在跑的那条对话里（默认）', none: '不提醒', home: '结果转到 Home Chat；letBotReact=true 让你接着处理，false 只留便条',
      thread: '回到触发它的 PR / issue / 飞书会话（只配事件触发）', 'channel:<feishu|fake>:<会话 id>': '发到指定渠道会话', 'issue:<owner/repo#n>': '评论到那个 issue / PR（团队 token，末尾署名）'
    },
    note: '自动化那一轮不能写记忆、不能改自动化。'
  };
}
/** 兼容旧调用：不知道接了什么时的默认选项。 */
export const TRIGGER_OPTIONS = triggerOptions({ github: false, feishu: false, fake: false, timeZone: DEFAULT_BOT_TIMEZONE, groups: [] });
