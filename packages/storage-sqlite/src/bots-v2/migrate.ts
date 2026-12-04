import type { DatabaseSync } from 'node:sqlite';
import { BOT_AVATAR_COLORS, DEFAULT_BOT_SETTINGS, MEMORY_SEED, dayOf, newId, type BotAvatarColor, type BotProfile } from '@agent-hub/domain';
import { inTransaction } from '../tx.ts';
import { SCHEMA_MIGRATIONS_TABLE } from '../migrations.ts';

export const BOTS_V2_MIGRATION = '2026-12-bot-v2-migrate';
const BACKUP_TABLES = ['bots', 'agent_groups', 'connector_binding'] as const;

type Row = Record<string, unknown>;
const tableExists = (db: DatabaseSync, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

/** 旧颜色名可能不在 v2 色板里：落到按 id 稳定选一个。 */
export function avatarColorFor(color: unknown, seed: string): BotAvatarColor {
  if (typeof color === 'string' && (BOT_AVATAR_COLORS as readonly string[]).includes(color)) return color as BotAvatarColor;
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return BOT_AVATAR_COLORS[h % BOT_AVATAR_COLORS.length]!;
}

export interface MigrationReport { readonly backedUp: boolean; readonly profiles: number; readonly chats: number }

/**
 * 旧 → 新（ADR 0040 §11），一次性、幂等：
 * - 第一次跑时备份三张表到 *_pre_v2；
 * - 每个还没有档案的旧 Bot：建档案、SOUL v1 = `# 显示名\n\n描述`、role 记忆按时间并进 MEMORY；
 * - 旧私聊里有效的会话登记成只读历史 chat（已归档）。**不迁队列和收据。**
 * 不改旧 bots.doc，不改 memory_entries：关掉 flag 旧路径照旧。
 * 之后每次启动再跑也只补新出现的旧 Bot。
 */
export function migrateBotsToV2(db: DatabaseSync, now: number): MigrationReport {
  db.exec(SCHEMA_MIGRATIONS_TABLE);
  return inTransaction(db, () => {
    const done = !!db.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(BOTS_V2_MIGRATION);
    let backedUp = false;
    if (!done) {
      for (const table of BACKUP_TABLES) {
        if (tableExists(db, table) && !tableExists(db, `${table}_pre_v2`)) db.exec(`CREATE TABLE ${table}_pre_v2 AS SELECT * FROM ${table}`);
      }
      backedUp = true;
    }
    const bots = db.prepare('SELECT b.* FROM bots b LEFT JOIN bot_profiles_v2 p ON p.bot_id=b.id WHERE p.bot_id IS NULL ORDER BY b.created_at').all() as Row[];
    let profiles = 0;
    let chats = 0;
    for (const row of bots) {
      const id = String(row.id);
      const teamId = String(row.team_id);
      const name = String(row.name);
      let doc: Record<string, unknown> = {};
      try { doc = JSON.parse(String(row.doc)) as Record<string, unknown>; } catch { /* 坏 doc：按空处理 */ }
      const grants = db.prepare('SELECT * FROM bot_grants WHERE bot_id=? ORDER BY created_at').all(id) as Row[];
      const owner = (grants.find((g) => g.created_by)?.created_by as string | undefined)
        ?? (db.prepare('SELECT owner_id FROM teams WHERE id=?').get(teamId) as Row | undefined)?.owner_id as string | undefined;
      if (!owner) continue; // 没有主人可认：留给主人在 UI 里认领（不会出现在 v2 列表里）
      const home = grants.find((g) => g.workspace_id) ?? grants[0];
      const ref = (doc.ref ?? {}) as { runtime?: string; model?: string; options?: Record<string, string | boolean> };
      const displayName = typeof doc.displayName === 'string' && doc.displayName.trim() ? doc.displayName.trim() : name;
      const profile: Omit<BotProfile, 'botId' | 'teamId' | 'handle' | 'createdAt' | 'updatedAt'> = {
        displayName,
        avatar: { color: avatarColorFor(doc.color, id) },
        ownerUserId: owner,
        runtime: ref.runtime ?? 'fakeacp',
        launch: { ...(ref.model ? { model: ref.model } : {}), ...(ref.options && Object.keys(ref.options).length ? { options: ref.options } : {}) },
        permissionMode: null,
        homeProjectId: home ? String(home.project_id) : null,
        homeWorkdirId: home?.workspace_id ? String(home.workspace_id) : null,
        paused: false,
        firstRun: false,
        settings: DEFAULT_BOT_SETTINGS
      };
      db.prepare('INSERT INTO bot_profiles_v2(bot_id,team_id,handle,doc,created_at,updated_at) VALUES(?,?,?,?,?,?)')
        .run(id, teamId, name, JSON.stringify(profile), Number(row.created_at), now);
      const description = typeof doc.description === 'string' ? doc.description.trim() : '';
      const soul = `# ${displayName}\n\n${description}`.trimEnd() + '\n';
      putDoc(db, id, 'SOUL.md', soul, now);
      const lines = (db.prepare("SELECT body, updated_at FROM memory_entries WHERE scope_key=? AND status='active' ORDER BY updated_at").all(`role:${teamId}/${name}`) as Row[])
        .map((m) => {
          let entry: { title?: string; body?: string; createdAt?: number } = {};
          try { entry = JSON.parse(String(m.body)); } catch { /* 跳过坏条目 */ }
          const text = [entry.title, entry.body?.split('\n')[0]].filter(Boolean).join('：').replace(/\s+/g, ' ').slice(0, 300);
          return text ? `- ${dayOf(entry.createdAt ?? Number(m.updated_at))} ${text}` : null;
        })
        .filter((line): line is string => !!line);
      putDoc(db, id, 'MEMORY.md', `${MEMORY_SEED}${lines.length ? `\n${lines.join('\n')}\n` : ''}`, now);
      if (tableExists(db, 'bot_direct_binding')) {
        for (const b of db.prepare('SELECT * FROM bot_direct_binding WHERE bot_id=? AND active=1').all(id) as Row[]) {
          const r = db.prepare("INSERT OR IGNORE INTO bot_chats(id,bot_id,kind,session_id,asker_user_id,origin,title,archived_at,created_at,updated_at) VALUES(?,?,'chat',?,?,'v1-direct','旧私聊',?,?,?)")
            .run(`chat_${newId()}`, id, String(b.session_id), String(b.account_id), now, now, now);
          chats += Number(r.changes);
        }
      }
      profiles += 1;
    }
    if (!done) db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(BOTS_V2_MIGRATION, now);
    return { backedUp, profiles, chats };
  });
}

function putDoc(db: DatabaseSync, botId: string, path: string, body: string, now: number) {
  if (db.prepare('SELECT 1 FROM bot_docs WHERE bot_id=? AND path=?').get(botId, path)) return;
  db.prepare("INSERT INTO bot_docs(bot_id,path,version,body,updated_by,updated_at) VALUES(?,?,1,?,'migration',?)").run(botId, path, body, now);
  db.prepare("INSERT INTO bot_doc_history(bot_id,path,version,body,updated_by,updated_at) VALUES(?,?,1,?,'migration',?)").run(botId, path, body, now);
}
