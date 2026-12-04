/** Bot v2 群（ADR 0040 §8）：团队级，成员是 Bot；三种回复方式；hand-off 去重；上限 held。纯函数。 */

export type BotReplyMode = { readonly kind: 'bot'; readonly botId: string } | { readonly kind: 'all' } | { readonly kind: 'mentions' };
export interface BotGroupLimits { readonly maxRounds: number; readonly maxMessages: number }
export const DEFAULT_BOT_GROUP_LIMITS: BotGroupLimits = { maxRounds: 6, maxMessages: 30 };
export interface BotGroup {
  readonly id: string;
  readonly teamId: string;
  readonly name: string;
  readonly createdBy: string;
  readonly members: readonly string[];
  readonly replyMode: BotReplyMode;
  readonly limits: BotGroupLimits;
  /** 当前房间；「新房间」= 换一个 room，所有成员换新会话。 */
  readonly room: number;
  readonly held: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface BotGroupPost {
  readonly id: string;
  readonly groupId: string;
  readonly room: number;
  /** 'user:<id>' | 'bot:<botId>' | 'system' */
  readonly author: string;
  readonly authorName: string;
  readonly text: string;
  /** 由哪条人发的帖子起的头（一轮 = 一条人帖 + 它引出的 Bot 回复）。 */
  readonly chain: string;
  readonly depth: number;
  readonly at: number;
}
export const BOT_REPLY_MODE_LABEL = { bot: '指定 Bot 回', all: '所有人', mentions: '只回被 @ 的' } as const;
export const BOT_NO_REPLY = 'NO_REPLY';

/** 正文里 @handle（字母数字 - _），按出现顺序去重。 */
export function botMentionsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|[^\w@])@([a-z0-9][a-z0-9_-]{0,39})/gi)) { const h = m[1]!.toLowerCase(); if (!out.includes(h)) out.push(h); }
  return out;
}

/** 人发帖后叫醒谁。 */
export function botWakeOnHuman(group: Pick<BotGroup, 'members' | 'replyMode'>, mentioned: readonly string[]): string[] {
  const inGroup = (id: string) => group.members.includes(id);
  if (mentioned.length > 0 && group.replyMode.kind !== 'all') return mentioned.filter(inGroup);
  if (group.replyMode.kind === 'all') return [...group.members];
  if (group.replyMode.kind === 'bot') return inGroup(group.replyMode.botId) ? [group.replyMode.botId] : [];
  return [];
}

/** Bot 回帖后：它 @ 了谁就叫醒谁（不叫自己、不重复叫这一轮已经叫过的）。 */
export function botWakeOnBot(group: Pick<BotGroup, 'members'>, from: string, mentioned: readonly string[], mailed: readonly string[]): string[] {
  return mentioned.filter((id) => id !== from && group.members.includes(id) && !mailed.includes(id));
}

/** 这一轮是不是该停：深度（轮次）或条数到上限。 */
export function botGroupOverLimit(limits: BotGroupLimits, chainDepth: number, roomPosts: number): string | null {
  if (chainDepth >= limits.maxRounds) return `这一轮已经来回 ${limits.maxRounds} 次了，先停下等你`;
  if (roomPosts >= limits.maxMessages) return `这个房间已经 ${limits.maxMessages} 条了，先停下等你；可以开新房间`;
  return null;
}

export const isBotNoReply = (text: string): boolean => text.trim() === BOT_NO_REPLY || text.trim() === '';
