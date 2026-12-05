import { useEffect } from 'react';
import type { BotColorDto, MessagingRoleDto } from '../../shell/api.ts';
import type { PageTab } from '../../shell/page-shell.tsx';
import { formatRoute } from '../../shell/route.ts';
import { useRoute } from '../../shell/use-route.ts';

/**
 * 旧群页还在用的 Bot 小件（ADR 0040 删除旧 Bot 页后留下来的）：头像、名字、页签、项目切换的样式。
 * 旧的 `#/bots` 页面已经删掉，路由只做跳转到 `#/b`。
 */
export const BOT_COLORS: Record<BotColorDto, string> = {
  amber: '#d9a05b', sage: '#8fae8b', sky: '#7ea6c9', rose: '#c98a8a', olive: '#a9a86a', slate: '#8c96a0'
};

export const botLabel = (b: Pick<MessagingRoleDto, 'name' | 'displayName'>) => b.displayName?.trim() || b.name;

export function BotAvatar({ bot, size = 32 }: { bot: Pick<MessagingRoleDto, 'name' | 'displayName' | 'color'>; size?: number }) {
  const bg = BOT_COLORS[bot.color ?? 'amber'] ?? BOT_COLORS.amber;
  return <span aria-hidden data-testid="bot-avatar" className="inline-flex shrink-0 items-center justify-center rounded-full font-medium text-canvas"
    style={{ width: size, height: size, background: bg, fontSize: size * 0.45 }}>{[...botLabel(bot)][0]?.toUpperCase()}</span>;
}

export function hubTabs(projectId: string | null): PageTab[] {
  return [
    { id: 'messages', label: '群', href: formatRoute({ page: 'messages', projectId, groupId: null }), testId: 'tab-messages' },
    { id: 'bots', label: 'Bot', href: formatRoute({ page: 'bot', botId: null }), testId: 'tab-bots' }
  ];
}

/** 页头右侧的项目切换：短、无边框感，和页头一体。 */
export const PROJECT_SELECT =
  'h-8 max-w-[11rem] min-w-0 truncate rounded-control border border-hair bg-transparent px-2 text-sub text-secondary hover:border-strong hover:text-primary';

/** 旧链接 `#/bots…`：直接换成新的 Bot 区。 */
export function BotsRedirect() {
  const [, navigate] = useRoute();
  useEffect(() => { navigate({ page: 'bot', botId: null }, 'replace'); }, [navigate]);
  return null;
}
