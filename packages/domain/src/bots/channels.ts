/**
 * Bot v2 渠道（ADR 0040 §10）：飞书 / GitHub 等绑定挂到 bot_id 上，每个外部线程一条 thread chat，
 * 渠道里的人按「渠道身份」进提问名单。纯函数：身份、线程键、提示文案。
 */
import { splitExternalId } from '../channel-outbox.ts';

/** 定时 / 一次性不是渠道。 */
export const NON_CHANNEL_CONNECTORS: readonly string[] = ['timer', 'bot-once', 'bot-event'];
export const isChannelConnector = (connector: string): boolean => !NON_CHANNEL_CONNECTORS.includes(connector);

/** 渠道身份：`<connector>:<工作区>:<外部用户 id>`（工作区取绑定参数 workspace，没填是 default）。没有外部 id 的不算身份。 */
export function channelSubject(connector: string, workspace: string | undefined | null, externalUserId: string | undefined | null): string | null {
  const id = String(externalUserId ?? '').trim();
  if (!id || id.length > 160 || /\s/.test(id)) return null;
  const ws = String(workspace ?? '').trim();
  return `${connector}:${ws && !/[:\s]/.test(ws) ? ws.slice(0, 80) : 'default'}:${id}`;
}

/** 线程：会话 id + 根消息 id（回复带 parent 就归到 parent 那条线程）。 */
export function channelThread(connector: string, externalId: string, parentExternalId?: string): { conversation: string; root: string; origin: string; replyTo: string } {
  const own = splitExternalId(externalId);
  const parent = parentExternalId ? splitExternalId(parentExternalId) : null;
  const conversation = own.chatId;
  const root = (parent?.messageId || parentExternalId) ?? (own.messageId || externalId);
  return { conversation, root, origin: `${connector}:${conversation}:${root}`, replyTo: own.messageId || externalId };
}

export const askedBy = (name: string, connector: string): string => `由 ${name.trim().slice(0, 60) || '渠道用户'}（${connector}）提问`;
export const channelRefusal = (ownerName: string): string => `我只回答名单里的人。请找 ${ownerName} 把你加进来。`;
