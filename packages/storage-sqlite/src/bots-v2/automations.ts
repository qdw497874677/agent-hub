import type { DatabaseSync } from 'node:sqlite';
import { MIGRATED_PAUSE } from '@agent-hub/domain';
import { inTransaction } from '../tx.ts';
import { SCHEMA_MIGRATIONS_TABLE } from '../migrations.ts';

/**
 * Bot v2 自动化（ADR 0040 §9）：不另开表，在 connector_binding 上补 bot_id / runs_in / results_to / once_by。
 * 旧代码不认识这几列，flag 关时照旧。
 */
export const BOT_AUTOMATIONS_MIGRATION = '2026-12-bot-v2-automations';
type Row = Record<string, unknown>;
export interface BotAutomationCols { readonly botId: string; readonly runsIn: string; readonly resultsTo: string; readonly onceBy: number | null }

function ensureColumns(db: DatabaseSync): boolean {
  const cols = db.prepare('PRAGMA table_info(connector_binding)').all() as { name: string }[];
  if (cols.length === 0) return false;
  const add = (name: string, type: string) => { if (!cols.some((c) => c.name === name)) db.exec(`ALTER TABLE connector_binding ADD COLUMN ${name} ${type}`); };
  add('bot_id', 'TEXT'); add('runs_in', 'TEXT'); add('results_to', 'TEXT'); add('once_by', 'INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS connector_binding_bot ON connector_binding(bot_id)');
  return true;
}

export function createBotAutomationsStore(db: DatabaseSync) {
  let ready = false;
  const ok = () => (ready ||= ensureColumns(db));
  const q = (sql: string) => { ok(); return db.prepare(sql); };
  const toCols = (r: Row): BotAutomationCols => ({ botId: String(r.bot_id), runsIn: String(r.runs_in ?? 'new'), resultsTo: String(r.results_to ?? 'chat'), onceBy: r.once_by === null || r.once_by === undefined ? null : Number(r.once_by) });
  return {
    setCols(bindingId: string, c: BotAutomationCols): void { q('UPDATE connector_binding SET bot_id=?, runs_in=?, results_to=?, once_by=? WHERE id=?').run(c.botId, c.runsIn, c.resultsTo, c.onceBy, bindingId); },
    cols(bindingId: string): BotAutomationCols | null { const r = q('SELECT bot_id, runs_in, results_to, once_by FROM connector_binding WHERE id=? AND bot_id IS NOT NULL').get(bindingId) as Row | undefined; return r ? toCols(r) : null; },
    idsOf(botId: string): string[] { return (q('SELECT id FROM connector_binding WHERE bot_id=? ORDER BY created_at').all(botId) as Row[]).map((r) => String(r.id)); },
    /** 到点的一次性提醒（启用中、还没跑过）。 */
    onceDue(now: number): string[] { return (q("SELECT id FROM connector_binding WHERE bot_id IS NOT NULL AND once_by IS NOT NULL AND once_by<=? AND enabled=1").all(now) as Row[]).map((r) => String(r.id)); },
    /** 跑过的一次性：停用中、标了「已提醒」、没有在途运行 → 可以删。 */
    onceSpent(reason: string): string[] {
      return (q(`SELECT b.id FROM connector_binding b WHERE b.bot_id IS NOT NULL AND b.once_by IS NOT NULL AND b.enabled=0 AND b.paused_reason=?
        AND NOT EXISTS (SELECT 1 FROM trigger_run r WHERE r.binding_id=b.id AND r.state IN ('waiting','delivered'))`).all(reason) as Row[]).map((r) => String(r.id));
    },
    removeRuns(bindingId: string): void { q('DELETE FROM trigger_run WHERE binding_id=?').run(bindingId); }
  };
}
export type BotAutomationsStore = ReturnType<typeof createBotAutomationsStore>;

/**
 * 旧绑定 → Bot 自动化（一次性、幂等）：已迁成 v2 档案的旧 Bot（项目 + 名字对得上）的会话目标绑定，
 * 记上 bot_id，`target=new` → runsIn new，否则 main；结果留在对话里；**一律暂停**，等主人确认。
 * 群目标的绑定不动（旧群还没迁）。不改 agent_project_id / agent_name：关掉 flag 旧路径照旧能找到。
 */
export function migrateAutomationsToV2(db: DatabaseSync, now: number): { migrated: number } {
  if (!ensureColumns(db)) return { migrated: 0 };
  db.exec(SCHEMA_MIGRATIONS_TABLE);
  return inTransaction(db, () => {
    if (db.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(BOT_AUTOMATIONS_MIGRATION)) return { migrated: 0 };
    const hasBots = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bots'").get();
    let migrated = 0;
    if (hasBots) {
      const rows = db.prepare(`SELECT b.id, b.target, b.agent_project_id AS pid, b.agent_name AS name FROM connector_binding b
        WHERE b.bot_id IS NULL AND COALESCE(b.target_kind,'session')<>'group'`).all() as Row[];
      for (const r of rows) {
        const bot = db.prepare(`SELECT o.id FROM bots o JOIN bot_profiles_v2 p ON p.bot_id=o.id
          WHERE o.name=? AND (EXISTS (SELECT 1 FROM bot_grants g WHERE g.bot_id=o.id AND g.project_id=?)) LIMIT 1`).get(String(r.name), String(r.pid)) as Row | undefined;
        if (!bot) continue;
        db.prepare("UPDATE connector_binding SET bot_id=?, runs_in=?, results_to='chat', enabled=0, paused_reason=?, updated_at=? WHERE id=?")
          .run(String(bot.id), r.target === 'new' ? 'new' : 'main', MIGRATED_PAUSE, now, String(r.id));
        migrated++;
      }
    }
    db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(BOT_AUTOMATIONS_MIGRATION, now);
    return { migrated };
  });
}
