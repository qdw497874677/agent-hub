import type { DatabaseSync } from 'node:sqlite';

/** Bot v2 后台例行（ADR 0040 P6）：每次运行一行，留最近 10 次；整理记忆记下撤销到哪一版。 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_routine_runs (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  undo_version INTEGER,
  undone INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS bot_routine_runs_bot ON bot_routine_runs(bot_id, kind, at DESC);
`;
type Row = Record<string, unknown>;
export interface BotRoutineRun {
  readonly id: string; readonly botId: string; readonly kind: string; readonly at: number;
  /** running | done | failed | skipped */
  readonly state: string; readonly summary: string;
  /** 整理记忆：撤销时恢复到的 MEMORY 版本。 */
  readonly undoVersion: number | null; readonly undone: boolean;
}
const toRun = (r: Row): BotRoutineRun => ({
  id: String(r.id), botId: String(r.bot_id), kind: String(r.kind), at: Number(r.at), state: String(r.state), summary: String(r.summary ?? ''),
  undoVersion: r.undo_version === null || r.undo_version === undefined ? null : Number(r.undo_version), undone: Number(r.undone) === 1
});

export function createBotRoutinesStore(db: DatabaseSync) {
  db.exec(SCHEMA);
  const q = (sql: string) => db.prepare(sql);
  return {
    start(run: { id: string; botId: string; kind: string; at: number }): void {
      q("INSERT INTO bot_routine_runs(id,bot_id,kind,at,state) VALUES(?,?,?,?,'running')").run(run.id, run.botId, run.kind, run.at);
      q('DELETE FROM bot_routine_runs WHERE bot_id=? AND kind=? AND id NOT IN (SELECT id FROM bot_routine_runs WHERE bot_id=? AND kind=? ORDER BY at DESC LIMIT 10)').run(run.botId, run.kind, run.botId, run.kind);
    },
    finish(id: string, state: string, summary: string, undoVersion: number | null = null): void {
      q('UPDATE bot_routine_runs SET state=?, summary=?, undo_version=? WHERE id=?').run(state, summary.slice(0, 300), undoVersion, id);
    },
    runs(botId: string, kind: string, limit = 5): BotRoutineRun[] { return (q('SELECT * FROM bot_routine_runs WHERE bot_id=? AND kind=? ORDER BY at DESC LIMIT ?').all(botId, kind, limit) as Row[]).map(toRun); },
    run(id: string): BotRoutineRun | null { const r = q('SELECT * FROM bot_routine_runs WHERE id=?').get(id) as Row | undefined; return r ? toRun(r) : null; },
    lastAt(botId: string, kind: string): number | null { const r = q('SELECT MAX(at) AS at FROM bot_routine_runs WHERE bot_id=? AND kind=?').get(botId, kind) as Row | undefined; return r && r.at !== null ? Number(r.at) : null; },
    /** 只认领一次：撤销过的不能再撤。 */
    claimUndo(id: string): boolean { return Number(q('UPDATE bot_routine_runs SET undone=1 WHERE id=? AND undone=0 AND undo_version IS NOT NULL').run(id).changes) > 0; },
    /** 节拍扫一遍所有 v2 Bot（设置在档案 doc 里，由服务层判断开没开）。 */
    botIds(): string[] { return (q('SELECT bot_id FROM bot_profiles_v2').all() as Row[]).map((r) => String(r.bot_id)); },
    removeBot(botId: string): void { q('DELETE FROM bot_routine_runs WHERE bot_id=?').run(botId); }
  };
}
export type BotRoutinesStore = ReturnType<typeof createBotRoutinesStore>;
