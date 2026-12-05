import type { DatabaseSync } from 'node:sqlite';
import type { BotItem, BotItemEvent, BotItemLink, BotItemPr, BotWork, ItemStatus } from '@agent-hub/domain';
import { inTransaction } from '../tx.ts';

/** Bot v2 待办和派出去的活（ADR 0040 §2.5–2.6）。 */
export const BOT_ITEMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_items (
  uid TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  done_means TEXT,
  status TEXT NOT NULL CHECK(status IN ('planned','working','waiting','needs_you','done','canceled')),
  assignee TEXT NOT NULL,
  chat_id TEXT,
  waiting_on TEXT,
  question TEXT,
  choices TEXT NOT NULL DEFAULT '[]',
  snoozed_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(bot_id, number)
);
CREATE INDEX IF NOT EXISTS bot_items_status ON bot_items(bot_id, status, updated_at);
CREATE TABLE IF NOT EXISTS bot_item_events (
  id TEXT PRIMARY KEY,
  item_uid TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  data TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_item_events_item ON bot_item_events(item_uid, at);
CREATE TABLE IF NOT EXISTS bot_item_links (
  item_uid TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('work','pr','url','artifact','automation','approval')),
  ref TEXT NOT NULL,
  PRIMARY KEY(item_uid, kind, ref)
);
CREATE TABLE IF NOT EXISTS bot_work (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  item_uid TEXT,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  workdir_id TEXT,
  branch TEXT,
  pr_url TEXT,
  pr_state TEXT,
  state TEXT NOT NULL CHECK(state IN ('starting','working','idle','completed','failed','stopped')),
  report TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_work_bot ON bot_work(bot_id, updated_at);
CREATE TABLE IF NOT EXISTS bot_item_prs (
  item_uid TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  title TEXT,
  state TEXT NOT NULL,
  checks TEXT,
  review TEXT,
  head_sha TEXT,
  checked_at INTEGER,
  ci_wakes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(item_uid, repo, number)
);
CREATE INDEX IF NOT EXISTS bot_item_prs_due ON bot_item_prs(state, checked_at);
CREATE TABLE IF NOT EXISTS bot_work_forgotten (work_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bot_work_reports (
  work_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY(work_id, seq)
);
`;

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const toItem = (r: Row): BotItem => ({
  uid: String(r.uid), botId: String(r.bot_id), number: Number(r.number), title: String(r.title), description: s(r.description), doneMeans: s(r.done_means),
  status: r.status as ItemStatus, assignee: String(r.assignee), chatId: s(r.chat_id), waitingOn: s(r.waiting_on), question: s(r.question),
  choices: JSON.parse(String(r.choices ?? '[]')) as string[], snoozedUntil: n(r.snoozed_until), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at)
});
const toEvent = (r: Row): BotItemEvent => ({ id: String(r.id), itemUid: String(r.item_uid), kind: String(r.kind), actor: String(r.actor), data: JSON.parse(String(r.data)) as Record<string, unknown>, at: Number(r.at) });
const toPr = (r: Row): BotItemPr => ({
  itemUid: String(r.item_uid), botId: String(r.bot_id), repo: String(r.repo), number: Number(r.number), url: String(r.url), title: s(r.title),
  state: r.state as BotItemPr['state'], checks: s(r.checks) as BotItemPr['checks'], review: s(r.review) as BotItemPr['review'], headSha: s(r.head_sha),
  checkedAt: n(r.checked_at), ciWakes: Number(r.ci_wakes ?? 0), createdAt: Number(r.created_at)
});
const toWork = (r: Row): BotWork => ({
  id: String(r.id), botId: String(r.bot_id), chatId: String(r.chat_id), itemUid: s(r.item_uid), projectId: String(r.project_id), taskId: String(r.task_id),
  sessionId: String(r.session_id), workdirId: s(r.workdir_id), branch: s(r.branch), prUrl: s(r.pr_url), prState: s(r.pr_state),
  state: r.state as BotWork['state'], report: s(r.report), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at)
});

export function createBotItemsStore(db: DatabaseSync) {
  db.exec(BOT_ITEMS_SCHEMA);
  const q = (sql: string) => db.prepare(sql);
  const putItem = q(`INSERT INTO bot_items (uid,bot_id,number,title,description,done_means,status,assignee,chat_id,waiting_on,question,choices,snoozed_until,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET title=excluded.title, description=excluded.description, done_means=excluded.done_means,
    status=excluded.status, assignee=excluded.assignee, chat_id=excluded.chat_id, waiting_on=excluded.waiting_on, question=excluded.question, choices=excluded.choices,
    snoozed_until=excluded.snoozed_until, updated_at=excluded.updated_at`);
  const putEvent = q('INSERT INTO bot_item_events (id,item_uid,kind,actor,data,at) VALUES (?,?,?,?,?,?)');
  const putWork = q(`INSERT INTO bot_work (id,bot_id,chat_id,item_uid,project_id,task_id,session_id,workdir_id,branch,pr_url,pr_state,state,report,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET item_uid=excluded.item_uid, pr_url=excluded.pr_url, pr_state=excluded.pr_state,
    state=excluded.state, report=excluded.report, branch=excluded.branch, updated_at=excluded.updated_at`);
  const save = (i: BotItem) => putItem.run(i.uid, i.botId, i.number, i.title, i.description, i.doneMeans, i.status, i.assignee, i.chatId, i.waitingOn, i.question, JSON.stringify(i.choices), i.snoozedUntil, i.createdAt, i.updatedAt);
  const event = (e: BotItemEvent) => putEvent.run(e.id, e.itemUid, e.kind, e.actor, JSON.stringify(e.data), e.at);
  return {
    /** 新建：编号在同一个事务里取 max+1。 */
    create(item: Omit<BotItem, 'number'>, created: BotItemEvent): BotItem {
      return inTransaction(db, () => {
        const next = Number((q('SELECT COALESCE(MAX(number),0)+1 AS n FROM bot_items WHERE bot_id=?').get(item.botId) as Row).n);
        const full = { ...item, number: next };
        save(full); event(created);
        return full;
      });
    },
    update(item: BotItem, ev: BotItemEvent | null): void { inTransaction(db, () => { save(item); if (ev) event(ev); }); },
    event(ev: BotItemEvent): void { event(ev); },
    byNumber(botId: string, number: number): BotItem | null { const r = q('SELECT * FROM bot_items WHERE bot_id=? AND number=?').get(botId, number) as Row | undefined; return r ? toItem(r) : null; },
    byUid(uid: string): BotItem | null { const r = q('SELECT * FROM bot_items WHERE uid=?').get(uid) as Row | undefined; return r ? toItem(r) : null; },
    list(botId: string, statuses: readonly ItemStatus[] | null, limit = 200): BotItem[] {
      const rows = statuses
        ? q(`SELECT * FROM bot_items WHERE bot_id=? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY updated_at DESC LIMIT ?`).all(botId, ...statuses, limit)
        : q('SELECT * FROM bot_items WHERE bot_id=? ORDER BY updated_at DESC LIMIT ?').all(botId, limit);
      return (rows as Row[]).map(toItem);
    },
    events(uid: string): BotItemEvent[] { return (q('SELECT * FROM bot_item_events WHERE item_uid=? ORDER BY at, id').all(uid) as Row[]).map(toEvent); },
    link(link: BotItemLink): boolean { return Number(q('INSERT OR IGNORE INTO bot_item_links (item_uid,kind,ref) VALUES (?,?,?)').run(link.itemUid, link.kind, link.ref).changes) > 0; },
    links(uid: string): BotItemLink[] { return (q('SELECT * FROM bot_item_links WHERE item_uid=? ORDER BY kind, ref').all(uid) as Row[]).map((r) => ({ itemUid: String(r.item_uid), kind: r.kind as BotItemLink['kind'], ref: String(r.ref) })); },
    saveWork(w: BotWork): void { putWork.run(w.id, w.botId, w.chatId, w.itemUid, w.projectId, w.taskId, w.sessionId, w.workdirId, w.branch, w.prUrl, w.prState, w.state, w.report, w.createdAt, w.updatedAt); },
    work(id: string): BotWork | null { const r = q('SELECT * FROM bot_work WHERE id=?').get(id) as Row | undefined; return r ? toWork(r) : null; },
    workBySession(sessionId: string): BotWork | null { const r = q('SELECT * FROM bot_work WHERE session_id=?').get(sessionId) as Row | undefined; return r ? toWork(r) : null; },
    /** 列表不含 forget 掉的（work.forget 只是从列表里拿掉，记录还在）。 */
    works(botId: string, limit = 50): BotWork[] { return (q('SELECT * FROM bot_work WHERE bot_id=? AND id NOT IN (SELECT work_id FROM bot_work_forgotten) ORDER BY updated_at DESC LIMIT ?').all(botId, limit) as Row[]).map(toWork); },
    forgetWork(workId: string, at: number): void { q('INSERT OR IGNORE INTO bot_work_forgotten (work_id,at) VALUES (?,?)').run(workId, at); },
    /** 待办上的结构化 PR：同一待办同一 PR 一行；返回 true = 新挂上的。 */
    putPr(p: BotItemPr): boolean {
      const fresh = !q('SELECT 1 FROM bot_item_prs WHERE item_uid=? AND repo=? AND number=?').get(p.itemUid, p.repo, p.number);
      q(`INSERT INTO bot_item_prs (item_uid,bot_id,repo,number,url,title,state,checks,review,head_sha,checked_at,ci_wakes,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(item_uid,repo,number) DO UPDATE SET url=excluded.url, title=excluded.title, state=excluded.state, checks=excluded.checks, review=excluded.review,
        head_sha=excluded.head_sha, checked_at=excluded.checked_at, ci_wakes=excluded.ci_wakes`)
        .run(p.itemUid, p.botId, p.repo, p.number, p.url, p.title, p.state, p.checks, p.review, p.headSha, p.checkedAt, p.ciWakes, p.createdAt);
      return fresh;
    },
    prsOf(itemUid: string): BotItemPr[] { return (q('SELECT * FROM bot_item_prs WHERE item_uid=? ORDER BY created_at').all(itemUid) as Row[]).map(toPr); },
    /** 还开着、上次查早于 before 的（同步用）。 */
    prsDue(before: number, limit = 30): BotItemPr[] {
      return (q("SELECT * FROM bot_item_prs WHERE state IN ('open','draft') AND (checked_at IS NULL OR checked_at < ?) ORDER BY COALESCE(checked_at,0) LIMIT ?").all(before, limit) as Row[]).map(toPr);
    },
    /** 每个 worker 回合只回报一次（重放 / 重启不重复）。 */
    claimReport(workId: string, seq: number, at: number): boolean { return Number(q('INSERT OR IGNORE INTO bot_work_reports (work_id,seq,at) VALUES (?,?,?)').run(workId, seq, at).changes) > 0; },
    /** 删 Bot 时手动级联（外键不强制）。 */
    removeBot(botId: string): void {
      inTransaction(db, () => {
        q('DELETE FROM bot_item_events WHERE item_uid IN (SELECT uid FROM bot_items WHERE bot_id=?)').run(botId);
        q('DELETE FROM bot_item_links WHERE item_uid IN (SELECT uid FROM bot_items WHERE bot_id=?)').run(botId);
        q('DELETE FROM bot_item_prs WHERE bot_id=?').run(botId);
        q('DELETE FROM bot_items WHERE bot_id=?').run(botId);
      });
    }
  };
}
export type BotItemsStore = ReturnType<typeof createBotItemsStore>;
