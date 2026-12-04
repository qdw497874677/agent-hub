import { Icon } from '../../atoms/icons.tsx';
import { formatRoute } from '../../shell/route.ts';
import { useRoute } from '../../shell/use-route.ts';
import { BotAvatar, useBotsV2Enabled, useBotsV2List } from './shared.tsx';

const rowBase = 'flex min-h-[44px] w-full min-w-0 items-center gap-2 rounded-control px-2 text-left text-sub outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring lg:pointer-fine:min-h-[30px]';

/**
 * 侧栏的「Bot」区（ADR 0040 D11，照 Orca）：每个 Bot 一行，选中的那个展开
 * 「等你 / Home / 其他对话」。只在服务端开了 v2 时出现。
 */
export function BotsSidebarSection({ onNavigate }: { onNavigate?: () => void }) {
  const enabled = useBotsV2Enabled();
  const list = useBotsV2List(enabled);
  const [route] = useRoute();
  if (!enabled) return null;
  const activeBot = route?.page === 'bot' ? route.botId : null;
  const activeChat = route?.page === 'bot' ? route.chatId ?? null : null;
  const bots = list.data ?? [];
  return (
    <section aria-label="Bot" data-testid="sidebar-bots" className="mt-2 border-t border-hair pt-2">
      <div className="flex items-center px-2 py-1">
        <h2 className="min-w-0 flex-1 text-meta font-medium text-fg-faint">Bot</h2>
        <a href={formatRoute({ page: 'bot', botId: null, section: 'new' })} onClick={onNavigate} aria-label="新建 Bot" title="新建 Bot" data-testid="sidebar-bot-new"
          className="grid size-[44px] place-items-center rounded-control text-tertiary hover:bg-hover hover:text-primary lg:pointer-fine:size-6"><Icon name="plus" size={14} /></a>
      </div>
      {list.isError ? <p role="alert" className="px-2 text-meta text-rust">Bot 列表读取失败</p> : null}
      {list.data && bots.length === 0 ? <a href={formatRoute({ page: 'bot', botId: null, section: 'new' })} onClick={onNavigate} className={`${rowBase} text-tertiary`}>建一个 Bot</a> : null}
      {bots.map((bot) => {
        const open = bot.botId === activeBot;
        const home = bot.chats.find((c) => c.kind === 'home');
        const others = bot.chats.filter((c) => c.kind !== 'home').slice(0, 5);
        return (
          <div key={bot.botId} data-testid="sidebar-bot" data-bot-id={bot.botId}>
            <a href={formatRoute({ page: 'bot', botId: bot.botId })} onClick={onNavigate} aria-current={open && !activeChat ? 'page' : undefined}
              className={`${rowBase} ${open ? 'text-primary' : 'text-fg'} aria-[current=page]:bg-selected`}>
              <BotAvatar name={bot.displayName} color={bot.avatar.color} muted={bot.paused || !bot.canAsk} />
              <span className={`min-w-0 flex-1 truncate ${bot.paused || !bot.canAsk ? 'text-tertiary' : ''}`}>{bot.displayName}</span>
              {bot.needsYou > 0 ? <span data-testid="sidebar-bot-needs" className="rounded-control bg-[#fbecd5] px-1.5 text-meta tabular-nums text-[#a15c07]">{bot.needsYou}</span>
                : bot.paused ? <span className="text-meta text-tertiary">已暂停</span>
                : !bot.canAsk ? <span className="text-meta text-tertiary">不能问</span> : null}
            </a>
            {open && bot.canAsk ? (
              <div className="ml-[18px] border-l border-hair pl-1.5">
                {bot.needsYou > 0 ? <a href={formatRoute({ page: 'bot', botId: bot.botId, section: 'items' })} onClick={onNavigate} data-testid="sidebar-bot-needs-row" className={`${rowBase} text-secondary`}>
                  <span className="size-1.5 shrink-0 rounded-full bg-[#d98a1c]" /><span className="min-w-0 flex-1 truncate">等你</span><span className="text-meta tabular-nums text-tertiary">{bot.needsYou}</span></a> : null}
                <a href={formatRoute({ page: 'bot', botId: bot.botId })} onClick={onNavigate} aria-current={!activeChat || activeChat === home?.id ? 'page' : undefined} className={`${rowBase} text-secondary aria-[current=page]:bg-selected aria-[current=page]:text-primary`}>
                  <Icon name="home" size={13} className="shrink-0 text-tertiary" /><span className="min-w-0 flex-1 truncate">Home</span>
                </a>
                {others.map((c) => <a key={c.id} href={formatRoute({ page: 'bot', botId: bot.botId, chatId: c.id })} onClick={onNavigate} aria-current={activeChat === c.id ? 'page' : undefined} className={`${rowBase} text-secondary aria-[current=page]:bg-selected aria-[current=page]:text-primary`}>
                  <span className="shrink-0 text-tertiary">#</span><span className="min-w-0 flex-1 truncate">{c.title ?? '对话'}</span>
                </a>)}
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
