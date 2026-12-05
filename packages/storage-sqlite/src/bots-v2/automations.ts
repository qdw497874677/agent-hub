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
  db.exec(EVENT_SCHEMA);
  return true;
}

/**
 * P7：事件触发的游标（GitHub 轮询：第一次只记基线不触发）、自动化一轮的结果投到哪（回合结束认领一次）、
 * Home 便条（resultsTo=home 且不让 Bot 接着处理：等主人下次在 Home 说话时带上）。
 */
const EVENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_event_cursors (binding_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (binding_id, key));
CREATE TABLE IF NOT EXISTS bot_auto_results (delivery_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, binding_id TEXT NOT NULL, route TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bot_chat_notes (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, bot_id TEXT NOT NULL, text TEXT NOT NULL, taken INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS bot_chat_notes_chat ON bot_chat_notes(chat_id, taken);`;
export interface BotAutoResultRoute { readonly to: string; readonly letBotReact: boolean; readonly name: string; readonly thread?: { readonly kind: 'github'; readonly repo: string; readonly number: number } | { readonly kind: 'channel'; readonly connector: string; readonly conversation: string; readonly replyTo: string | null } | null }

/** P5 渠道：名单外的人在一个会话里只提示一次；一轮渠道提问 → 回复投回哪里（回合结束只认领一次）。 */
const CHANNEL_SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_channel_refusals (bot_id TEXT NOT NULL, subject TEXT NOT NULL, conversation TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (bot_id, subject, conversation));
CREATE TABLE IF NOT EXISTS bot_channel_turns (
  delivery_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, binding_id TEXT NOT NULL, connector TEXT NOT NULL,
  conversation TEXT NOT NULL, reply_to TEXT, asked_by TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL
);`;
export interface ChannelTurn { deliveryId: string; botId: string; bindingId: string; connector: string; conversation: string; replyTo: string | null; askedBy: string }
export function createBotChannelsStore(db: DatabaseSync) {
  db.exec(CHANNEL_SCHEMA);
  const q = (sql: string) => db.prepare(sql);
  return {
    /** 第一次被拒返回 true（要回一句提示），之后 false。 */
    claimRefusal(botId: string, subject: string, conversation: string, at: number): boolean { return Number(q('INSERT OR IGNORE INTO bot_channel_refusals(bot_id,subject,conversation,at) VALUES(?,?,?,?)').run(botId, subject, conversation, at).changes) > 0; },
    turn(t: ChannelTurn, at: number): void { q('INSERT OR IGNORE INTO bot_channel_turns(delivery_id,bot_id,binding_id,connector,conversation,reply_to,asked_by,at) VALUES(?,?,?,?,?,?,?,?)').run(t.deliveryId, t.botId, t.bindingId, t.connector, t.conversation, t.replyTo, t.askedBy, at); },
    claimTurn(deliveryId: string): ChannelTurn | null {
      const r = q('SELECT * FROM bot_channel_turns WHERE delivery_id=? AND done=0').get(deliveryId) as Row | undefined;
      if (!r || Number(q('UPDATE bot_channel_turns SET done=1 WHERE delivery_id=? AND done=0').run(deliveryId).changes) === 0) return null;
      return { deliveryId: String(r.delivery_id), botId: String(r.bot_id), bindingId: String(r.binding_id), connector: String(r.connector), conversation: String(r.conversation), replyTo: r.reply_to === null ? null : String(r.reply_to), askedBy: String(r.asked_by) };
    },
    removeBot(botId: string): void { q('DELETE FROM bot_channel_refusals WHERE bot_id=?').run(botId); q('DELETE FROM bot_channel_turns WHERE bot_id=?').run(botId); }
  };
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
    removeRuns(bindingId: string): void {
      q('DELETE FROM trigger_run WHERE binding_id=?').run(bindingId);
      q('DELETE FROM bot_event_cursors WHERE binding_id=?').run(bindingId);
    },
    cursor(bindingId: string, key: string): string | null { const r = q('SELECT value FROM bot_event_cursors WHERE binding_id=? AND key=?').get(bindingId, key) as Row | undefined; return r ? String(r.value) : null; },
    setCursor(bindingId: string, key: string, value: string, at: number): void {
      q('INSERT INTO bot_event_cursors(binding_id,key,value,at) VALUES(?,?,?,?) ON CONFLICT(binding_id,key) DO UPDATE SET value=excluded.value, at=excluded.at').run(bindingId, key, value, at);
    },
    /** 只留最近的游标（PR 多了不无限长）。 */
    pruneCursors(bindingId: string, before: number): void { q("DELETE FROM bot_event_cursors WHERE binding_id=? AND key NOT LIKE 'since:%' AND at<?").run(bindingId, before); },
    result(deliveryId: string, botId: string, bindingId: string, route: BotAutoResultRoute, at: number): void {
      q('INSERT OR IGNORE INTO bot_auto_results(delivery_id,bot_id,binding_id,route,at) VALUES(?,?,?,?,?)').run(deliveryId, botId, bindingId, JSON.stringify(route), at);
    },
    claimResult(deliveryId: string): { botId: string; bindingId: string; route: BotAutoResultRoute } | null {
      const r = q('SELECT * FROM bot_auto_results WHERE delivery_id=? AND done=0').get(deliveryId) as Row | undefined;
      if (!r || Number(q('UPDATE bot_auto_results SET done=1 WHERE delivery_id=? AND done=0').run(deliveryId).changes) === 0) return null;
      try { return { botId: String(r.bot_id), bindingId: String(r.binding_id), route: JSON.parse(String(r.route)) as BotAutoResultRoute }; } catch { return null; }
    },
    note(id: string, chatId: string, botId: string, text: string, at: number): void { q('INSERT OR IGNORE INTO bot_chat_notes(id,chat_id,bot_id,text,at) VALUES(?,?,?,?,?)').run(id, chatId, botId, text, at); },
    notes(chatId: string): { id: string; text: string; at: number }[] { return (q('SELECT id, text, at FROM bot_chat_notes WHERE chat_id=? AND taken=0 ORDER BY at LIMIT 20').all(chatId) as Row[]).map((r) => ({ id: String(r.id), text: String(r.text), at: Number(r.at) })); },
    takeNotes(ids: readonly string[]): void { for (const id of ids) q('UPDATE bot_chat_notes SET taken=1 WHERE id=?').run(id); },
    removeBotNotes(botId: string): void { q('DELETE FROM bot_chat_notes WHERE bot_id=?').run(botId); q('DELETE FROM bot_auto_results WHERE bot_id=?').run(botId); }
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
