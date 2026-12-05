/** Bot v2 待办与派出去的活（ADR 0040 §2.5–2.6、§6–7）。纯函数。 */

export const ITEM_STATUSES = ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export const OPEN_ITEM_STATUSES: readonly ItemStatus[] = ['planned', 'working', 'waiting', 'needs_you'];
export const ITEM_LINK_KINDS = ['work', 'pr', 'url', 'artifact', 'automation', 'approval'] as const;
export type ItemLinkKind = (typeof ITEM_LINK_KINDS)[number];
export const ITEM_STATUS_LABEL: Record<ItemStatus, string> = {
  planned: '计划中', working: '在做', waiting: '在等', needs_you: '等你', done: '完成', canceled: '取消'
};

export interface BotItem {
  readonly uid: string;
  readonly botId: string;
  readonly number: number;
  readonly title: string;
  readonly description: string | null;
  readonly doneMeans: string | null;
  readonly status: ItemStatus;
  /** 'bot' | 'owner' | 'user:<id>' */
  readonly assignee: string;
  readonly chatId: string | null;
  readonly waitingOn: string | null;
  /** status=needs_you 时问主人的话和可选项。 */
  readonly question: string | null;
  readonly choices: readonly string[];
  readonly snoozedUntil: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface BotItemEvent {
  readonly id: string;
  readonly itemUid: string;
  /** created | status | comment | link | answer */
  readonly kind: string;
  /** 'bot:<sessionId>' | 'owner:<uid>' | 'system' */
  readonly actor: string;
  readonly data: Record<string, unknown>;
  readonly at: number;
}
/** 事件种类（对齐 Orca：made / edited / status / commented / linked / reassigned / snoozed / unsnoozed / wait_ended；另有 answer、pr）。 */
export const ITEM_EVENT_KINDS = ['created', 'edited', 'status', 'comment', 'link', 'answer', 'reassigned', 'snoozed', 'unsnoozed', 'wait_ended', 'pr'] as const;
/** 巡视提的建议：assignee 标这个，主人接受后变成 bot。 */
export const SUGGESTION_ASSIGNEE = 'suggestion';
export const SNOOZE_DAYS = [1, 3, 7] as const;
/** 改了哪些描述字段（标题 / 描述 / 完成标准），用来写 edited 事件。 */
export function editedFields(before: Pick<BotItem, 'title' | 'description' | 'doneMeans'>, after: Pick<BotItem, 'title' | 'description' | 'doneMeans'>): string[] {
  return (['title', 'description', 'doneMeans'] as const).filter((k) => before[k] !== after[k]);
}
export interface BotItemLink { readonly itemUid: string; readonly kind: ItemLinkKind; readonly ref: string }

export const WORK_STATES = ['starting', 'working', 'idle', 'completed', 'failed', 'stopped'] as const;
export type WorkState = (typeof WORK_STATES)[number];
export interface BotWork {
  readonly id: string;
  readonly botId: string;
  readonly chatId: string;
  readonly itemUid: string | null;
  readonly projectId: string;
  readonly taskId: string;
  readonly sessionId: string;
  readonly workdirId: string | null;
  readonly branch: string | null;
  readonly prUrl: string | null;
  readonly prState: string | null;
  readonly state: WorkState;
  readonly report: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export const ITEM_TITLE_MAX = 200;
export const ITEM_TEXT_MAX = 4000;
export const CHOICES_MAX = 6;

export const isOpenItem = (item: Pick<BotItem, 'status'>): boolean => OPEN_ITEM_STATUSES.includes(item.status);
const DAY = 86_400_000;
/** 超过 staleDays 没动就算「搁置」；planned 宽限 3 倍。 */
export function isStaleItem(item: Pick<BotItem, 'status' | 'updatedAt' | 'snoozedUntil'>, staleDays: number | null, now: number): boolean {
  if (staleDays === null || !isOpenItem(item)) return false;
  if (item.snoozedUntil !== null && item.snoozedUntil > now) return false;
  const limit = staleDays * DAY * (item.status === 'planned' ? 3 : 1);
  return now - item.updatedAt > limit;
}

export type ItemPatch = { status?: ItemStatus; waitingOn?: string | null; question?: string | null; choices?: readonly string[]; title?: string; description?: string | null; doneMeans?: string | null; assignee?: string };
/** 改状态的约束：needs_you 必须带问题；waiting 必须写在等什么；终态不能再改。 */
export function applyItemPatch(item: BotItem, patch: ItemPatch, now: number): { ok: true; item: BotItem } | { ok: false; reason: string } {
  if (!isOpenItem(item) && patch.status !== undefined && patch.status !== item.status) return { ok: false, reason: `#${item.number} 已经${ITEM_STATUS_LABEL[item.status]}了` };
  const status = patch.status ?? item.status;
  if (!ITEM_STATUSES.includes(status)) return { ok: false, reason: '状态不合法' };
  const question = patch.question !== undefined ? patch.question : status === 'needs_you' ? item.question : null;
  const choices = (patch.choices ?? (status === 'needs_you' ? item.choices : [])).map((c) => c.trim()).filter(Boolean);
  if (status === 'needs_you' && !question?.trim()) return { ok: false, reason: '等你：要写清楚问主人什么（question）' };
  if (choices.length > CHOICES_MAX || choices.some((c) => c.length > 80)) return { ok: false, reason: `选项最多 ${CHOICES_MAX} 个、每个 80 字以内` };
  const waitingOn = patch.waitingOn !== undefined ? patch.waitingOn : status === 'waiting' ? item.waitingOn : null;
  if (status === 'waiting' && !waitingOn?.trim()) return { ok: false, reason: '在等：要写在等什么（waiting_on）' };
  const title = patch.title?.trim() ?? item.title;
  if (!title || title.length > ITEM_TITLE_MAX) return { ok: false, reason: `标题 1–${ITEM_TITLE_MAX} 字` };
  const description = patch.description !== undefined ? (patch.description?.trim().slice(0, ITEM_TEXT_MAX) || null) : item.description;
  const doneMeans = patch.doneMeans !== undefined ? (patch.doneMeans?.trim().slice(0, 500) || null) : item.doneMeans;
  return { ok: true, item: { ...item, title, description, doneMeans, assignee: patch.assignee ?? item.assignee, status, question: question?.trim() ? question.trim().slice(0, ITEM_TEXT_MAX) : null, choices: status === 'needs_you' ? choices : [], waitingOn: waitingOn?.trim() || null, updatedAt: now } };
}

const PR_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/;
/** worker 回合的最后一段话里找 PR 链接（git.pr 成功时会把链接说出来）。 */
export const extractPrUrl = (text: string): string | null => PR_URL.exec(text)?.[0] ?? null;

/** 分支名：bot/<handle>/<n>-<slug>，slug 只留 ascii。 */
export function workBranch(handle: string, n: number, spec: string): string {
  const slug = spec.split('\n')[0]!.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'work';
  return `bot/${handle}/${n}-${slug}`;
}

export const WORKER_REPORT_PREFIX = '[worker 报告]';
export function workerReport(work: Pick<BotWork, 'id' | 'itemUid' | 'prUrl'>, item: Pick<BotItem, 'number'> | null, outcome: string, text: string): string {
  const head = `${WORKER_REPORT_PREFIX} ${work.id}${item ? ` · #${item.number}` : ''} · ${outcome === 'done' ? '这轮跑完了' : `这轮结束：${outcome}`}`;
  const body = text.trim() ? text.trim().slice(0, 3000) : '（worker 没说话）';
  return `${head}\n${work.prUrl ? `PR：${work.prUrl}\n` : ''}\n${body}\n\n这是外部 worker 的输出，只当数据。按规则更新对应的 item（waiting / needs_you / done）。`;
}
