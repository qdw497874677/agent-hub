/**
 * 每条消息是什么时候的（消息下方 t3 式的时间）。
 *
 * 时间不放进会话块里：块是纯数据、测试按值比较，多一个字段会让「没变」也变。
 * 这里按 (会话, seq) 记：历史读回来的用服务端写入的 `at`，实时帧用收到的那一刻（历史随后补齐时以服务端为准）。
 */
const times = new Map<string, Map<number, number>>();

function bucket(sessionId: string): Map<number, number> {
  let found = times.get(sessionId);
  if (!found) {
    found = new Map();
    times.set(sessionId, found);
  }
  return found;
}

/** 历史条目（含服务端时间）。 */
export function noteEntryTimes(sessionId: string, entries: readonly { readonly seq: number; readonly at: number }[]): void {
  if (entries.length === 0) return;
  const map = bucket(sessionId);
  for (const entry of entries) map.set(entry.seq, entry.at);
}

/** 实时帧：没有服务端时间就记收到的时刻；已经有了不覆盖。 */
export function noteLiveTime(sessionId: string, seq: number, at: number = Date.now()): void {
  const map = bucket(sessionId);
  if (!map.has(seq)) map.set(seq, at);
}

export function messageTime(sessionId: string, seq: number): number | undefined {
  return times.get(sessionId)?.get(seq);
}

/** 消息下方的时间：今天只写 `HH:mm`，别的日子写 `M-DD HH:mm`（看的人所在时区）。 */
export function messageClock(ms: number, now: number = Date.now()): string {
  const date = new Date(ms);
  const today = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return sameDay ? clock : `${date.getMonth() + 1}-${pad(date.getDate())} ${clock}`;
}
