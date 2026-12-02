import type { SessionDto } from '@agent-hub/contract';

/** 仅单会话读取携带此标记，不改变画布投影。 */
export type BotContainer = { readonly projectId: string; readonly botId: string; readonly direct: boolean };
type SessionIdentity = Pick<SessionDto, 'id' | 'taskId'> & { readonly botContainer?: BotContainer };

/** 只采用单会话读取中属于当前路由的 taskless 标记。 */
export function matchingBotContainer(session: SessionIdentity | null, projectId: string | null, sessionId: string | null): BotContainer | null {
  if (!session || !projectId || !sessionId || session.id !== sessionId || session.taskId !== null) return null;
  const container = session.botContainer;
  return container && container.projectId === projectId && container.botId ? container : null;
}
