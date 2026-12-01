import type { SessionId } from '../ids.ts';
import type { Deps } from './deps.ts';
import { recordEvent } from './sessions.ts';
import { observeStallTurn } from './turn-evidence.ts';

export interface StallPolicy {
  /** 一轮跑着但这么久没有任何新事件，就算「卡住了」。 */
  readonly idleMs: number;
  /** 提醒文字的开头：用它认出「已经提醒过」，避免每个巡检周期都再记一条。 */
  readonly marker: string;
}

/**
 * 找出「一轮还没结束、却很久没动静」的会话，各记一条 warn 诊断。
 *
 * 仅依据队列内读取的回合证据提醒；不会中断或补 ended。
 */
export async function flagStalledSessions(
  deps: Pick<Deps, 'artifacts' | 'deliveries' | 'now' | 'queue' | 'sessions' | 'stream'>,
  policy: StallPolicy
): Promise<SessionId[]> {
  const flagged: SessionId[] = [];
  for (const session of await deps.sessions.listAll()) {
    const done = await deps.queue.run(session.id, async () => {
      const turn = await observeStallTurn(deps, session.id, policy.marker);
      if (!turn || turn.noticed || turn.waiting) return false;
      const idle = deps.now() - turn.lastProgressAt;
      if (idle < policy.idleMs) return false;
      const minutes = Math.max(1, Math.round(idle / 60_000));
      const text = `${policy.marker}：已经 ${minutes} 分钟没有新输出，回合状态需要核对。平台只提醒，不会自动中断，不会自动收尾。`;
      const result = await recordEvent(deps, { sessionId: session.id, event: { kind: 'diagnostic', level: 'warn', text, stallTurn: turn.stallTurn } });
      return result.ok;
    });
    if (done) flagged.push(session.id);
  }
  return flagged;
}
