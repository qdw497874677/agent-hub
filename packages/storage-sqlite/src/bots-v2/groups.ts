import type { DatabaseSync } from 'node:sqlite';
import type { BotGroup, BotGroupPost } from '@agent-hub/domain';

/** Bot v2 群（ADR 0040 §8）：团队级，和旧 agent_groups 分开放（旧表不动）。 */
export const BOT_GROUPS_SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_groups_v2 (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  doc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_groups_v2_team ON bot_groups_v2(team_id, updated_at);
CREATE TABLE IF NOT EXISTS bot_group_posts (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  room INTEGER NOT NULL,
  author TEXT NOT NULL,
  author_name TEXT NOT NULL,
  text TEXT NOT NULL,
  chain TEXT NOT NULL,
  depth INTEGER NOT NULL,
  request_id TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_group_posts_room ON bot_group_posts(group_id, room, at);
CREATE UNIQUE INDEX IF NOT EXISTS bot_group_posts_request ON bot_group_posts(group_id, request_id) WHERE request_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS bot_group_wakes (
  chain TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  PRIMARY KEY(chain, bot_id)
);
CREATE TABLE IF NOT EXISTS bot_relay_turns (
  delivery_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('group','ask')),
  bot_id TEXT NOT NULL,
  group_id TEXT,
  chain TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  initiator TEXT NOT NULL,
  reply_chat_id TEXT,
  done INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS bot_chats_origin ON bot_chats(bot_id, kind, origin) WHERE origin IS NOT NULL AND archived_at IS NULL AND kind <> 'home';
`;

type Row = Record<string, unknown>;
export interface RelayTurn { deliveryId: string; kind: 'group' | 'ask'; botId: string; groupId: string | null; chain: string | null; depth: number; initiator: string; replyChatId: string | null }
const toGroup = (r: Row): BotGroup => ({ ...(JSON.parse(String(r.doc)) as Omit<BotGroup, 'id' | 'teamId' | 'createdAt' | 'updatedAt'>), id: String(r.id), teamId: String(r.team_id), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
const toPost = (r: Row): BotGroupPost => ({ id: String(r.id), groupId: String(r.group_id), room: Number(r.room), author: String(r.author), authorName: String(r.author_name), text: String(r.text), chain: String(r.chain), depth: Number(r.depth), at: Number(r.at) });

export function createBotGroupsStore(db: DatabaseSync) {
  db.exec(BOT_GROUPS_SCHEMA);
  const q = (sql: string) => db.prepare(sql);
  return {
    save(g: BotGroup): void {
      const { id, teamId, createdAt, updatedAt, ...doc } = g;
      q('INSERT INTO bot_groups_v2(id,team_id,doc,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc, updated_at=excluded.updated_at').run(id, teamId, JSON.stringify(doc), createdAt, updatedAt);
    },
    group(id: string): BotGroup | null { const r = q('SELECT * FROM bot_groups_v2 WHERE id=?').get(id) as Row | undefined; return r ? toGroup(r) : null; },
    byTeam(teamId: string): BotGroup[] { return (q('SELECT * FROM bot_groups_v2 WHERE team_id=? ORDER BY updated_at DESC').all(teamId) as Row[]).map(toGroup); },
    remove(id: string): void { q('DELETE FROM bot_group_posts WHERE group_id=?').run(id); q('DELETE FROM bot_groups_v2 WHERE id=?').run(id); },
    /** requestId 幂等：同一个 requestId 第二次返回第一次的帖子。 */
    post(p: BotGroupPost, requestId: string | null): { post: BotGroupPost; replay: boolean } {
      if (requestId) {
        const prior = q('SELECT * FROM bot_group_posts WHERE group_id=? AND request_id=?').get(p.groupId, requestId) as Row | undefined;
        if (prior) return { post: toPost(prior), replay: true };
      }
      q('INSERT INTO bot_group_posts(id,group_id,room,author,author_name,text,chain,depth,request_id,at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(p.id, p.groupId, p.room, p.author, p.authorName, p.text, p.chain, p.depth, requestId, p.at);
      return { post: p, replay: false };
    },
    posts(groupId: string, room: number, limit = 200): BotGroupPost[] { return (q('SELECT * FROM (SELECT * FROM bot_group_posts WHERE group_id=? AND room=? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id').all(groupId, room, limit) as Row[]).map(toPost); },
    count(groupId: string, room: number): number { return Number((q('SELECT COUNT(*) AS n FROM bot_group_posts WHERE group_id=? AND room=?').get(groupId, room) as Row).n); },
    /** 这一轮叫醒过谁：claimWake 返回 false = 已经叫过（hand-off 去重）。 */
    claimWake(chain: string, botId: string): boolean { return Number(q('INSERT OR IGNORE INTO bot_group_wakes(chain,bot_id) VALUES(?,?)').run(chain, botId).changes) > 0; },
    woken(chain: string): string[] { return (q('SELECT bot_id FROM bot_group_wakes WHERE chain=?').all(chain) as Row[]).map((r) => String(r.bot_id)); },
    /** 一次转投（群里叫醒 / 问另一个 Bot）：回合结束时按 deliveryId 找回来源。 */
    relay(r: RelayTurn): void { q('INSERT OR IGNORE INTO bot_relay_turns(delivery_id,kind,bot_id,group_id,chain,depth,initiator,reply_chat_id) VALUES(?,?,?,?,?,?,?,?)').run(r.deliveryId, r.kind, r.botId, r.groupId, r.chain, r.depth, r.initiator, r.replyChatId); },
    /** 认领：只返回一次（重放 / 重启不重复贴）。 */
    claimRelay(deliveryId: string): RelayTurn | null {
      const r = q('SELECT * FROM bot_relay_turns WHERE delivery_id=? AND done=0').get(deliveryId) as Row | undefined;
      if (!r || Number(q('UPDATE bot_relay_turns SET done=1 WHERE delivery_id=? AND done=0').run(deliveryId).changes) === 0) return null;
      return { deliveryId: String(r.delivery_id), kind: r.kind as RelayTurn['kind'], botId: String(r.bot_id), groupId: r.group_id === null ? null : String(r.group_id), chain: r.chain === null ? null : String(r.chain), depth: Number(r.depth), initiator: String(r.initiator), replyChatId: r.reply_chat_id === null ? null : String(r.reply_chat_id) };
    },
    chatByOrigin(botId: string, kind: string, origin: string): Row | null { return (q('SELECT * FROM bot_chats WHERE bot_id=? AND kind=? AND origin=? AND archived_at IS NULL').get(botId, kind, origin) as Row | undefined) ?? null; }
  };
}
export type BotGroupsStore = ReturnType<typeof createBotGroupsStore>;
