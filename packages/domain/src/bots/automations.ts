/**
 * Bot 自动化（ADR 0040 §9）：收编 connector_binding。纯函数：校验、摘要、在哪跑。
 * 定时走现成的 timer 源（everyMin），一次性走 `once_by`，到点跑一次后删掉。
 */

export const AUTOMATION_MIN_EVERY_MIN = 5;
export const AUTOMATION_MAX_EVERY_MIN = 7 * 24 * 60;
/** 一次性提醒的 connector 名：没有对应的入站源，由 Bot v2 自己的节拍触发。 */
export const BOT_ONCE_CONNECTOR = 'bot-once';
export const BOT_AGENT_PREFIX = 'bot:';
export const MIGRATED_PAUSE = '从旧版迁移来的，确认后再启用';
export const TEMPLATE_PAUSE = '模板带的，确认后再启用';

export type AutomationTrigger =
  | { readonly kind: 'every'; readonly everyMin: number }
  | { readonly kind: 'once'; readonly at: number };
/** new = 每次新开一条；main = 这个自动化固定一条；chat:<id> = 续在那条对话里。 */
export type AutomationRunsIn = 'new' | 'main' | `chat:${string}`;
/** chat = 结果留在跑的那条对话里（会进侧栏）；none = 不提醒。thread / channel 在 P5 接渠道。 */
export type AutomationResultsTo = 'chat' | 'none';

export interface BotAutomationInput {
  readonly name: string;
  readonly prompt: string;
  readonly trigger: AutomationTrigger;
  readonly runsIn?: AutomationRunsIn;
  readonly resultsTo?: AutomationResultsTo;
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
  readonly enabled: boolean;
  readonly pausedReason: string | null;
  readonly nextRunAt: number | null;
  readonly createdBy: string;
  readonly createdAt: number;
  readonly runs: readonly BotAutomationRun[];
}

export const isRunsIn = (v: unknown): v is AutomationRunsIn => v === 'new' || v === 'main' || (typeof v === 'string' && /^chat:[A-Za-z0-9_-]{1,80}$/.test(v));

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
  } else if (t.kind === 'once') {
    if (!Number.isFinite(t.at)) return '提醒时间不对';
    if (t.at < now - 60_000) return '提醒时间已经过了';
    if (t.at > now + 366 * 24 * 3_600_000) return '一年以内';
  } else return '不认识的触发方式';
  if (input.runsIn !== undefined && !isRunsIn(input.runsIn)) return '「在哪跑」不对';
  if (input.resultsTo !== undefined && input.resultsTo !== 'chat' && input.resultsTo !== 'none') return '「结果发到哪」目前只能是对话或不提醒';
  return null;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** 给人看的触发摘要。 */
export function describeTrigger(t: AutomationTrigger, timeZone = 'Asia/Shanghai'): string {
  if (t.kind === 'once') {
    try {
      const f = new Intl.DateTimeFormat('zh-CN', { timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(t.at));
      return `一次 · ${f}`;
    } catch { const d = new Date(t.at); return `一次 · ${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
  }
  if (t.everyMin % 1440 === 0) return t.everyMin === 1440 ? '每天' : `每 ${t.everyMin / 1440} 天`;
  if (t.everyMin % 60 === 0) return t.everyMin === 60 ? '每小时' : `每 ${t.everyMin / 60} 小时`;
  return `每 ${t.everyMin} 分钟`;
}

export const RUNS_IN_LABEL = (r: AutomationRunsIn): string => r === 'new' ? '每次新开对话' : r === 'main' ? '固定一条对话' : '续在指定对话';

/** bot.trigger_options：创建前先看能选什么。 */
export const TRIGGER_OPTIONS = {
  triggers: [
    { kind: 'every', fields: { everyMin: `整数分钟，${AUTOMATION_MIN_EVERY_MIN}–${AUTOMATION_MAX_EVERY_MIN}` }, note: '定时；hub 不在线错过的只补最近一次' },
    { kind: 'once', fields: { at: '毫秒时间戳' }, note: '一次性提醒 / 等待；跑一次后删掉' }
  ],
  runsIn: { new: '每次新开一条对话（默认）', main: '这个自动化固定一条对话', 'chat:<chatId>': '续在指定对话里' },
  resultsTo: { chat: '结果留在跑的那条对话里（默认）', none: '不提醒' },
  note: '事件触发（GitHub / 飞书）在渠道接入后提供；自动化那一轮不能写记忆。'
} as const;
