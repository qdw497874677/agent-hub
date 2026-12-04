import { useQuery } from '@tanstack/react-query';
import { botsV2Api, RequestFailed, type BotV2Color } from '../../shell/api.ts';

/** 头像底色：和旧 Bot 同一套色板。 */
export const AVATAR_BG: Record<BotV2Color, string> = {
  amber: '#c98a3d', sage: '#6f9a6b', sky: '#5c8db8', rose: '#b86b6b', olive: '#8d8c4f', slate: '#6b7784'
};
export const AVATAR_COLORS = Object.keys(AVATAR_BG) as BotV2Color[];

export function BotAvatar({ name, color, size = 22, muted = false }: { name: string; color: BotV2Color; size?: number; muted?: boolean }) {
  const char = Array.from(name.trim())[0] ?? '?';
  return <span aria-hidden className="inline-grid shrink-0 place-items-center rounded-[6px] font-medium text-white"
    style={{ width: size, height: size, fontSize: Math.round(size * 0.52), background: AVATAR_BG[color] ?? AVATAR_BG.slate, opacity: muted ? 0.55 : 1 }}>{char}</span>;
}

/** 服务端没开 v2 时 flag 接口 404：当作关闭，不报错。 */
export function useBotsV2Enabled(): boolean { return useBotsV2Flag() === true; }
/** undefined = 还在读。 */
export function useBotsV2Flag(): boolean | undefined {
  const flag = useQuery({
    queryKey: ['bots-v2-flag'],
    queryFn: async () => { try { return (await botsV2Api.flag()).enabled; } catch (e) { if (e instanceof RequestFailed && e.status === 404) return false; throw e; } },
    staleTime: 60_000, retry: false
  });
  return flag.isError ? false : flag.data;
}

export const BOTS_V2_KEY = ['bots-v2'] as const;
export function useBotsV2List(enabled = true) {
  return useQuery({ queryKey: [...BOTS_V2_KEY, 'list'], queryFn: botsV2Api.list, enabled, refetchInterval: 10_000 });
}

export const RUNTIME_LABEL: Record<string, string> = { pi: 'Pi', opencode: 'OpenCode', grok: 'Grok', hermes: 'Hermes', codex: 'Codex', fakeacp: '假 ACP' };
export const runtimeLabel = (id: string) => RUNTIME_LABEL[id] ?? id;
export const PERMISSION_LABEL: Record<string, string> = { ask: '要审批', accept_edits: '自动改文件', auto: '自动执行', full: '完全放开' };
