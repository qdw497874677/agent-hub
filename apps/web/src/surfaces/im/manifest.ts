/**
 * IM 形态：Bot（常驻成员）与群聊。
 *
 * 这两个页面的路由与导航项只在这里声明——壳不再认识 `#/bots` / `#/messages` 的具体形状。
 * 底层仍是同一套 domain 用例（会话、派工、群、投递），形态只决定「用户从哪儿进来」。
 */
import type { Route } from '../../shell/route.ts';
import type { Surface, SurfaceNavItem } from '../../shell/surface.ts';

export const IM_NAV: readonly SurfaceNavItem[] = [
  // 导航项和页标题都叫「群」（这一页本来就是群列表）；组标题仍叫「消息」，和「Bot」一起归在那一组。
  { id: 'messages', label: '群', href: '#/messages', page: 'messages', group: 'messages' },
  { id: 'bots', label: 'Bot', href: '#/bots', page: 'bots', group: 'messages' }
];

export function parseImRoute(parts: readonly string[]): Route | null {
  if (parts[0] === 'bots') {
    const projectId = parts[1] ?? null;
    if (projectId && parts[2] === 'new') return { page: 'bots', projectId, section: 'new' };
    if (projectId && parts[2] === 'member' && parts[3]) return { page: 'bots', projectId, memberId: parts[3], ...(parts[4] === 'settings' || parts[4] === 'work' ? { section: parts[4] } : {}) };
    return { page: 'bots', projectId };
  }
  if (parts[0] === 'messages') {
    const projectId = parts[1] ?? null;
    return { page: 'messages', projectId, groupId: projectId ? (parts[2] ?? null) : null };
  }
  return null;
}

export function formatImRoute(route: Route): string | null {
  if (route.page === 'bots') {
    if (!route.projectId) return '#/bots';
    const base = `#/bots/${encodeURIComponent(route.projectId)}`;
    if (route.memberId) return `${base}/member/${encodeURIComponent(route.memberId)}${route.section === 'settings' || route.section === 'work' ? `/${route.section}` : ''}`;
    return route.section === 'new' ? `${base}/new` : base;
  }
  if (route.page === 'messages') {
    if (!route.projectId) return '#/messages';
    return `#/messages/${encodeURIComponent(route.projectId)}${route.groupId ? `/${encodeURIComponent(route.groupId)}` : ''}`;
  }
  return null;
}

export const imSurface: Surface = {
  id: 'im',
  nav: IM_NAV,
  parse: parseImRoute,
  format: formatImRoute
};
