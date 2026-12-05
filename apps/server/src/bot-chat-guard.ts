import { err, ok, unavailable, type WorkerCommand } from '@agent-hub/domain';
import type { SqliteStore } from '@agent-hub/storage-sqlite';
import type { BotsV2Service } from './bots/service.ts';

/** A disabled API is not evidence that an existing chat has lost its identity. */
export function createBotChatGuard(
  chats: Pick<SqliteStore['botsV2'], 'chatBySessionSync'>,
  service: () => Pick<BotsV2Service, 'check' | 'matchesStart'> | null
) {
  const isBound = (id: string) => !!chats.chatBySessionSync(id);
  return {
    isBound,
    async allowDelivery(id: string, deliveryId: string) {
      const active = service();
      return active ? active.check(id, deliveryId) : err(unavailable('Bot 服务不可用'));
    },
    async checkCommand(command: Extract<WorkerCommand, { kind: 'start_session' | 'prompt' }>) {
      if (!isBound(command.sessionId)) return ok(undefined);
      const active = service();
      if (!active) return err({ ...unavailable('Bot 服务不可用'), ...(command.kind === 'prompt' ? { deliveryDeferred: true as const } : {}) });
      if (command.kind === 'start_session' ? !(await active.matchesStart(command.sessionId, command)) : !command.deliveryId)
        return err(unavailable('Bot 会话的家或回执不匹配'));
      const allowed = await active.check(command.sessionId, command.kind === 'prompt' ? command.deliveryId : undefined);
      if (!allowed.ok) return err({ ...unavailable(`Bot 会话未发送：${allowed.error.message}`), ...(command.kind === 'prompt' ? { deliveryDeferred: true as const } : {}) });
      return ok(undefined);
    }
  };
}
