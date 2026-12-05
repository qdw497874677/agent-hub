import type { DatabaseSync } from 'node:sqlite';
import {
  applyEvent, DEFAULT_BOT_SETTINGS,
  type BotAsker, type BotAskerRequest, type BotChat, type BotDoc, type BotProfile, type BotsV2Repository, type DocWrite,
  type Session, type SessionEvent
} from '@agent-hub/domain';
import { toSession } from '../mappers.ts';
import { inTransaction } from '../tx.ts';
import { admittedPrompt } from '../admitted-prompt.ts';
import { BOTS_V2_SCHEMA } from './schema.ts';
import { createBotItemsStore } from './items.ts';
import { createBotGroupsStore } from './groups.ts';
import { createBotAutomationsStore, createBotChannelsStore } from './automations.ts';
import { createBotRoutinesStore } from './routines.ts';

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function toProfile(row: Row): BotProfile {
  const doc = JSON.parse(String(row.doc)) as Omit<BotProfile, 'botId' | 'teamId' | 'handle' | 'createdAt' | 'updatedAt'>;
  return {
    ...doc,
    settings: { ...DEFAULT_BOT_SETTINGS, ...(doc.settings ?? {}) },
    botId: String(row.bot_id), teamId: String(row.team_id), handle: String(row.handle),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at)
  };
}
const toAsker = (r: Row): BotAsker => ({ botId: String(r.bot_id), kind: r.kind as BotAsker['kind'], subject: String(r.subject), label: String(r.label), addedBy: String(r.added_by), addedAt: Number(r.added_at) });
const toRequest = (r: Row): BotAskerRequest => ({ id: String(r.id), botId: String(r.bot_id), userId: String(r.user_id), label: String(r.label), text: String(r.text), createdAt: Number(r.created_at), resolvedAt: n(r.resolved_at), resolution: (s(r.resolution) as BotAskerRequest['resolution']) });
const toDoc = (r: Row): BotDoc => ({ botId: String(r.bot_id), path: String(r.path), version: Number(r.version), body: String(r.body), updatedBy: String(r.updated_by), updatedAt: Number(r.updated_at) });
const toChat = (r: Row): BotChat => ({ id: String(r.id), botId: String(r.bot_id), kind: r.kind as BotChat['kind'], sessionId: String(r.session_id), askerUserId: s(r.asker_user_id), origin: s(r.origin), title: s(r.title), archivedAt: n(r.archived_at), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });

export interface ChatReceipt { sessionId: string; requestId: string; seq: number; turn: number; deliveryId: string; state: 'queued' }
type Prompt = Extract<SessionEvent, { kind: 'prompt' }>;
export type ChatAdmission =
  | { kind: 'changed' } | { kind: 'conflict' } | { kind: 'replay'; receipt: ChatReceipt }
  | { kind: 'accepted'; receipt: ChatReceipt; event: Prompt; status: Session['status'] };

export function createBotsV2Store(db: DatabaseSync, saveSession: (s: Session) => void) {
  db.exec(BOTS_V2_SCHEMA);
  const q = (sql: string) => db.prepare(sql);
  const profileQ = q('SELECT * FROM bot_profiles_v2 WHERE bot_id=?');
  const docQ = q('SELECT * FROM bot_docs WHERE bot_id=? AND path=?');
  const chatQ = q('SELECT * FROM bot_chats WHERE id=?');
  const chatBySessionQ = q('SELECT * FROM bot_chats WHERE session_id=?');
  const homeQ = q("SELECT * FROM bot_chats WHERE bot_id=? AND asker_user_id=? AND kind='home' AND archived_at IS NULL");
  const snapshot = q('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version');
  const version = () => { const r = snapshot.get()!; return `${r.local}:${r.external}`; };
  const acceptedQ = q(`SELECT r.seq,r.turn,r.delivery_id AS deliveryId,r.author_user_id AS author,json_extract(j.payload,'$.text') AS text
    FROM bot_chat_receipt r LEFT JOIN journal j ON j.session_id=r.session_id AND j.seq=r.seq AND j.type='prompt'
    WHERE r.session_id=? AND r.request_id=?`);
  function original(sessionId: string, requestId: string) {
    const row = acceptedQ.get(sessionId, requestId);
    if (!row) return null;
    return { receipt: { sessionId, requestId, seq: Number(row.seq), turn: Number(row.turn), deliveryId: String(row.deliveryId), state: 'queued' as const }, text: s(row.text), author: String(row.author) };
  }
  const putDocSync = (botId: string, path: string, body: string, by: string, at: number, expected?: number | null): DocWrite => {
    const current = docQ.get(botId, path) as Row | undefined;
    const cur = current ? toDoc(current) : null;
    if (expected !== undefined && (expected === null ? cur !== null : cur?.version !== expected)) return { ok: false, reason: 'conflict', current: cur };
    const next = (cur?.version ?? 0) + 1;
    q('INSERT OR REPLACE INTO bot_docs(bot_id,path,version,body,updated_by,updated_at) VALUES(?,?,?,?,?,?)').run(botId, path, next, body, by, at);
    q('INSERT OR REPLACE INTO bot_doc_history(bot_id,path,version,body,updated_by,updated_at) VALUES(?,?,?,?,?,?)').run(botId, path, next, body, by, at);
    return { ok: true, doc: { botId, path, version: next, body, updatedBy: by, updatedAt: at } };
  };

  const repo: BotsV2Repository = {
    async profile(botId) { const r = profileQ.get(botId) as Row | undefined; return r ? toProfile(r) : null; },
    async profilesByTeam(teamId) { return (q('SELECT * FROM bot_profiles_v2 WHERE team_id=? ORDER BY created_at, handle').all(teamId) as Row[]).map(toProfile); },
    async profileByHandle(teamId, handle) { const r = q('SELECT * FROM bot_profiles_v2 WHERE team_id=? AND handle=?').get(teamId, handle) as Row | undefined; return r ? toProfile(r) : null; },
    async saveProfile(p) {
      const { botId, teamId, handle, createdAt, updatedAt, ...doc } = p;
      q(`INSERT INTO bot_profiles_v2(bot_id,team_id,handle,doc,created_at,updated_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(bot_id) DO UPDATE SET doc=excluded.doc, updated_at=excluded.updated_at`).run(botId, teamId, handle, JSON.stringify(doc), createdAt, updatedAt);
    },
    async removeProfile(botId) { q('DELETE FROM bot_profiles_v2 WHERE bot_id=?').run(botId); },
    async askers(botId) { return (q('SELECT * FROM bot_askers WHERE bot_id=? ORDER BY added_at').all(botId) as Row[]).map(toAsker); },
    async addAsker(a) { q('INSERT OR REPLACE INTO bot_askers(bot_id,kind,subject,label,added_by,added_at) VALUES(?,?,?,?,?,?)').run(a.botId, a.kind, a.subject, a.label, a.addedBy, a.addedAt); },
    async removeAsker(botId, kind, subject) { return Number(q('DELETE FROM bot_askers WHERE bot_id=? AND kind=? AND subject=?').run(botId, kind, subject).changes) > 0; },
    async requestAsk(r) {
      const open = q('SELECT * FROM bot_asker_requests WHERE bot_id=? AND user_id=? AND resolved_at IS NULL').get(r.botId, r.userId) as Row | undefined;
      if (open) return toRequest(open);
      q('INSERT INTO bot_asker_requests(id,bot_id,user_id,label,text,created_at) VALUES(?,?,?,?,?,?)').run(r.id, r.botId, r.userId, r.label, r.text.slice(0, 500), r.createdAt);
      return r;
    },
    async askerRequests(botId, open) { return (q(`SELECT * FROM bot_asker_requests WHERE bot_id=? ${open ? 'AND resolved_at IS NULL' : ''} ORDER BY created_at`).all(botId) as Row[]).map(toRequest); },
    async askerRequest(id) { const r = q('SELECT * FROM bot_asker_requests WHERE id=?').get(id) as Row | undefined; return r ? toRequest(r) : null; },
    async resolveAskerRequest(id, resolution, at) { return Number(q('UPDATE bot_asker_requests SET resolved_at=?, resolution=? WHERE id=? AND resolved_at IS NULL').run(at, resolution, id).changes) > 0; },
    async doc(botId, path) { const r = docQ.get(botId, path) as Row | undefined; return r ? toDoc(r) : null; },
    async docs(botId) { return (q('SELECT * FROM bot_docs WHERE bot_id=? ORDER BY path').all(botId) as Row[]).map(toDoc); },
    async putDoc(botId, path, body, by, at, expected) { return inTransaction(db, () => putDocSync(botId, path, body, by, at, expected)); },
    async docHistory(botId, path, limit) { return (q('SELECT * FROM bot_doc_history WHERE bot_id=? AND path=? ORDER BY version DESC LIMIT ?').all(botId, path, limit) as Row[]).map(toDoc); },
    async chat(id) { const r = chatQ.get(id) as Row | undefined; return r ? toChat(r) : null; },
    async chatBySession(sessionId) { const r = chatBySessionQ.get(sessionId) as Row | undefined; return r ? toChat(r) : null; },
    async chats(botId, all) { return (q(`SELECT * FROM bot_chats WHERE bot_id=? ${all ? '' : 'AND archived_at IS NULL'} ORDER BY (kind='home') DESC, updated_at DESC`).all(botId) as Row[]).map(toChat); },
    async homeChat(botId, asker) { const r = homeQ.get(botId, asker) as Row | undefined; return r ? toChat(r) : null; },
    async saveChat(c) {
      q(`INSERT INTO bot_chats(id,bot_id,kind,session_id,asker_user_id,origin,title,archived_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title, archived_at=excluded.archived_at, updated_at=excluded.updated_at`)
        .run(c.id, c.botId, c.kind, c.sessionId, c.askerUserId, c.origin, c.title, c.archivedAt, c.createdAt, c.updatedAt);
    },
    async archiveChat(id, at) { q('UPDATE bot_chats SET archived_at=?, updated_at=? WHERE id=? AND archived_at IS NULL').run(at, at, id); }
  };

  return {
    ...repo,
    /** 同步读：投递闸门（main.ts）在热路径上用。 */
    chatBySessionSync: (sessionId: string): BotChat | null => { const r = chatBySessionQ.get(sessionId) as Row | undefined; return r ? toChat(r) : null; },
    profileSync: (botId: string): BotProfile | null => { const r = profileQ.get(botId) as Row | undefined; return r ? toProfile(r) : null; },
    version,
    original,
    /** 这条 chat 的会话最后一次收到的规则指纹（规则版本 + 名字）；null = 不知道（P7 之前的 chat）。 */
    rulesKey: (chatId: string): string | null => s((q('SELECT rules_key AS k FROM bot_chat_rules WHERE chat_id=?').get(chatId) as Row | undefined)?.k),
    setRulesKey: (chatId: string, key: string, at: number): void => { q('INSERT INTO bot_chat_rules(chat_id,rules_key,at) VALUES(?,?,?) ON CONFLICT(chat_id) DO UPDATE SET rules_key=excluded.rules_key, at=excluded.at').run(chatId, key, at); },
    receipt: (sessionId: string, requestId: string) => original(sessionId, requestId)?.receipt ?? null,
    ownsDelivery: (sessionId: string, deliveryId: string) => !!q('SELECT 1 FROM bot_chat_receipt WHERE session_id=? AND delivery_id=?').get(sessionId, deliveryId),
    deliveryAuthor: (sessionId: string, deliveryId: string) => s((q('SELECT author_user_id AS a FROM bot_chat_receipt WHERE session_id=? AND delivery_id=?').get(sessionId, deliveryId) as Row | undefined)?.a),
    /**
     * 一个事务里受理一条消息：（首轮）存会话 + 登记 chat → 记 prompt → 会话更新 → 进投递队列 → 收据。
     * 和旧私聊（bot-conversations.ts）同一套：版本栅栏防止「授权读完到落库之间」被改。
     */
    admit(input: { version: string; chat: BotChat; candidate: Session | null; event: Prompt; deliveryText: string; requestId: string; deliveryId: string; authorUserId: string; now: number; archive?: string | null }): ChatAdmission {
      return inTransaction(db, (): ChatAdmission => {
        if (version() !== input.version) return { kind: 'changed' };
        const { chat, requestId, deliveryId, now } = input;
        const existing = chatBySessionQ.get(chat.sessionId) as Row | undefined;
        if (input.candidate ? !!existing : !existing || String(existing.id) !== chat.id || existing.archived_at !== null) return { kind: 'changed' };
        const row = q('SELECT * FROM sessions WHERE id=?').get(chat.sessionId);
        const current = input.candidate ?? (row ? toSession(row) : null);
        if (!current || current.id !== chat.sessionId || current.taskId !== null || current.groupId || current.botId !== chat.botId) return { kind: 'conflict' };
        if (input.candidate) {
          if (row || current.lastSeq !== 0) return { kind: 'conflict' };
          if (input.archive) q('UPDATE bot_chats SET archived_at=?, updated_at=? WHERE id=? AND archived_at IS NULL').run(now, now, input.archive);
          saveSession(current);
          q(`INSERT INTO bot_chats(id,bot_id,kind,session_id,asker_user_id,origin,title,archived_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,NULL,?,?)`)
            .run(chat.id, chat.botId, chat.kind, chat.sessionId, chat.askerUserId, chat.origin, chat.title, now, now);
        } else {
          const prior = original(chat.sessionId, requestId);
          if (prior) return prior.text !== input.event.text || prior.author !== input.authorUserId ? { kind: 'conflict' } : { kind: 'replay', receipt: prior.receipt };
        }
        const event = admittedPrompt(db, current, input.event);
        const next = applyEvent(current, event, now);
        const { lastSeq: seq, turn } = next;
        q('INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,?,?,?,?,?)').run(chat.sessionId, seq, 'prompt', JSON.stringify(event), now, turn);
        q('UPDATE sessions SET last_seq=?,turn=?,updated_at=?,status=? WHERE id=?').run(seq, turn, now, next.status, chat.sessionId);
        q(`INSERT INTO message_delivery(id,session_id,seq,kind,payload,state,attempt,next_at,created_at,updated_at)
          VALUES(?,?,?,'prompt',?,'queued',0,?,?,?)`).run(deliveryId, chat.sessionId, seq, JSON.stringify({ text: input.deliveryText, parts: [] }), now, now, now);
        q('INSERT INTO bot_chat_receipt(session_id,request_id,seq,turn,delivery_id,author_user_id) VALUES(?,?,?,?,?,?)').run(chat.sessionId, requestId, seq, turn, deliveryId, input.authorUserId);
        q('UPDATE bot_chats SET updated_at=? WHERE id=?').run(now, chat.id);
        return { kind: 'accepted', event, status: next.status, receipt: { sessionId: chat.sessionId, requestId, seq, turn, deliveryId, state: 'queued' } };
      });
    },
    putDocSync,
    /** P2：待办和派出去的活。 */
    items: createBotItemsStore(db),
    /** P3：群。 */
    groups: createBotGroupsStore(db),
    /** P4：自动化（connector_binding 上补的列）。 */
    automations: createBotAutomationsStore(db),
    /** P5：渠道。 */
    channels: createBotChannelsStore(db),
    /** P6：后台例行的运行记录。 */
    routines: createBotRoutinesStore(db),
    db
  };
}
export type BotsV2Store = ReturnType<typeof createBotsV2Store>;
