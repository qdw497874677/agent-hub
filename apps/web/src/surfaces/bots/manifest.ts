/**
 * Bot v2 形态（ADR 0040）：`#/b` 列表与新建，`#/b/<bot>` Home Chat，`#/b/<bot>/c/<chat>` 某条对话，
 * `#/b/<bot>/items` 待办与派出去的活，`#/b/<bot>/settings/<分区>` 设置。只在服务端开了 AGENT_HUB_BOTS_V2 时有内容；没开时页面说明并回旧页。
 */
import type { Route } from '../../shell/route.ts';
import type { Surface } from '../../shell/surface.ts';

export const BOT_SETTINGS_TABS = ['basic', 'soul', 'askers', 'home'] as const;
export type BotSettingsTab = (typeof BOT_SETTINGS_TABS)[number];

export function parseBotsRoute(parts: readonly string[]): Route | null {
  if (parts[0] === 'bg') return { page: 'bot-group', groupId: parts[1] && parts[1] !== 'new' ? parts[1] : null };
  if (parts[0] !== 'b') return null;
  const botId = parts[1] ?? null;
  if (!botId) return { page: 'bot', botId: null };
  if (botId === 'new') return { page: 'bot', botId: null, section: 'new' };
  if (parts[2] === 'c' && parts[3]) return { page: 'bot', botId, chatId: parts[3] };
  if (parts[2] === 'items') return { page: 'bot', botId, section: 'items' };
  if (parts[2] === 'automations') return { page: 'bot', botId, section: 'automations' };
  if (parts[2] === 'settings') return { page: 'bot', botId, section: 'settings', settingsTab: BOT_SETTINGS_TABS.find((t) => t === parts[3]) ?? 'basic' };
  return { page: 'bot', botId };
}

export function formatBotsRoute(route: Route): string | null {
  if (route.page === 'bot-group') return route.groupId ? `#/bg/${encodeURIComponent(route.groupId)}` : '#/bg/new';
  if (route.page !== 'bot') return null;
  if (!route.botId) return route.section === 'new' ? '#/b/new' : '#/b';
  const base = `#/b/${encodeURIComponent(route.botId)}`;
  if (route.chatId) return `${base}/c/${encodeURIComponent(route.chatId)}`;
  if (route.section === 'items') return `${base}/items`;
  if (route.section === 'automations') return `${base}/automations`;
  if (route.section === 'settings') return `${base}/settings/${route.settingsTab ?? 'basic'}`;
  return base;
}

export const botsSurface: Surface = { id: 'bots', nav: [], parse: parseBotsRoute, format: formatBotsRoute };
