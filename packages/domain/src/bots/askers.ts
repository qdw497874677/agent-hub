import type { BotAsker, BotProfile } from './model.ts';

/** 谁在问：hub 账号，或外部渠道里的一个人。 */
export type BotCaller =
  | { readonly kind: 'user'; readonly userId: string; readonly teamId: string | null }
  | { readonly kind: 'channel'; readonly subject: string };

export type AskDecision =
  | { readonly allow: true; readonly as: 'owner' | 'asker' }
  | { readonly allow: false; readonly reason: 'paused' | 'not-team' | 'not-listed' | 'owner-gone' };

/**
 * 「谁能问」的唯一判定（ADR 0040 §9）：入口（私聊、群、渠道）都调这里，不各写一份。
 * 自动化 / 事件不是「提问」，不走这里。
 */
export function decideAsk(
  profile: Pick<BotProfile, 'ownerUserId' | 'teamId' | 'paused'>,
  askers: readonly Pick<BotAsker, 'kind' | 'subject'>[],
  caller: BotCaller,
  ownerActive = true
): AskDecision {
  if (!ownerActive) return { allow: false, reason: 'owner-gone' };
  if (profile.paused) return { allow: false, reason: 'paused' };
  if (caller.kind === 'user') {
    if (caller.userId === profile.ownerUserId) return { allow: true, as: 'owner' };
    if (caller.teamId !== profile.teamId) return { allow: false, reason: 'not-team' };
    return askers.some((a) => a.kind === 'user' && a.subject === caller.userId) ? { allow: true, as: 'asker' } : { allow: false, reason: 'not-listed' };
  }
  return askers.some((a) => a.kind === 'channel' && a.subject === caller.subject) ? { allow: true, as: 'asker' } : { allow: false, reason: 'not-listed' };
}

export const ASK_REFUSAL: Record<Exclude<AskDecision, { allow: true }>['reason'], string> = {
  paused: '这个 Bot 已暂停',
  'not-team': '这个 Bot 不在你的团队',
  'not-listed': '你不在这个 Bot 的提问名单里，已请主人决定',
  'owner-gone': '这个 Bot 的主人已停用，Bot 已暂停'
};

/** 替别人发出去的内容末尾那行（对齐 Orca「asked by …」）。 */
export const askedByFooter = (asker: string, handle: string, ownerName: string): string => `— 由 ${asker} 提问 · @${handle} 代 ${ownerName} 发`;
