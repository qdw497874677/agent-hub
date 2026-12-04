import {
  applyItemPatch, asProjectId, asSessionId, asTaskId, authorizeProject, authorizeSession, authorizeWorker, createTaskUseCase, defaultWorkspaceFor, deriveSessionUseCase,
  conflict, err, extractPrUrl, forbidden, interruptSessionUseCase, invalid, isOpenItem, isStaleItem, ITEM_LINK_KINDS, ITEM_STATUSES, ITEM_TEXT_MAX, ITEM_TITLE_MAX,
  newId, notFound, ok, prepareTemporaryWorkspaceUseCase, promptSessionUseCase, OPEN_ITEM_STATUSES, workerReport,
  editedFields, SUGGESTION_ASSIGNEE, itemDoneByPrs, parsePrRef, prChanges, prNotice, prRef, prUrl, PR_CI_WAKES_MAX, PR_SYNC_EVERY_MS, describePr,
  type BotItemPr, type PrChange, type PullRequestLink, type BotChat, type BotItem, type BotItemOp, type BotProfile, type BotTurn, type BotWork, type BotWorkOp, type Deps, type DomainError,
  type ItemLinkKind, type ItemStatus, type Principal, type Result
} from '@agent-hub/domain';
import type { BotItemsStore } from '@agent-hub/storage-sqlite';
import type { BotGithub } from './github.ts';

type R<T> = Result<T, DomainError>;
/** 从 service.ts 借来的核心能力（避免循环依赖）。 */
export interface BotsCore {
  turnOf(sessionId: string): Promise<R<{ chat: BotChat; profile: BotProfile; turn: BotTurn }>>;
  actorFor(userId: string): Promise<Principal | null>;
  visible(actor: Principal | null, botId: string): Promise<R<{ profile: BotProfile }>>;
  profilesOf(teamId: string): Promise<readonly BotProfile[]>;
  profile(botId: string): Promise<BotProfile | null>;
  /** 当前一轮的提问者（不是主人才有）。 */
  askerOf?(sessionId: string): Promise<string | null>;
  chat(id: string): Promise<BotChat | null>;
  chats(botId: string): Promise<readonly BotChat[]>;
  /** 往已有的 chat 里排一条消息（主人消息或系统报告）；requestId 幂等。 */
  post(chat: BotChat, input: { authorUserId: string; author: { id: string; name: string }; promptActor: 'account' | 'system'; text: string; requestId: string }): Promise<R<unknown>>;
  home(): string;
}
export interface PendingRecords { runtimePending(sessionId: string, at: number): boolean }
/** 结构化 PR：worker 用 git.pr 开的记录 + 团队 GitHub token。 */
export interface BotPrDeps {
  readonly github: BotGithub | null;
  tokenOf(teamId: string): Promise<string | null>;
  byTask(taskId: string): Promise<readonly PullRequestLink[]>;
  /** 同一个 PR 多久查一次（默认 2 分钟；e2e 调小）。 */
  readonly syncEveryMs?: number;
}
/** 会通知 bot 的 PR 变化（其余只写事件）。 */
const WAKE_ON: readonly PrChange[] = ['merged', 'closed', 'ci_failed', 'changes_requested'];

const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);
const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const publicItem = (i: BotItem, staleDays: number | null, now: number) => ({ ...i, stale: isStaleItem(i, staleDays, now) });

/** P2：待办、派 worker、worker 报告回流、「等你」里的 item 和审批（ADR 0040 §6–7）。 */
export function createBotItemsService(deps: Deps, items: BotItemsStore, core: BotsCore, pending: PendingRecords | null, prDeps: BotPrDeps | null = null) {
  const now = () => deps.now();
  const actorTag = (sessionId: string) => `bot:${sessionId}`;

  function itemOf(botId: string, args: Record<string, unknown>): R<BotItem> {
    const n = int(args.item);
    if (!n) return err(invalid('item 要填编号（#n）'));
    const item = items.byNumber(botId, n);
    return item ? ok(item) : err(notFound(`没有 #${n}`));
  }
  function patch(item: BotItem, change: Parameters<typeof applyItemPatch>[1], actor: string, at: number, note?: string | null): R<BotItem> {
    const next = applyItemPatch(item, change, at);
    if (!next.ok) return err(invalid(next.reason));
    const fields = editedFields(item, next.item);
    const statusMoved = next.item.status !== item.status || (change.status !== undefined && fields.length === 0);
    items.update(next.item, statusMoved ? { id: `ev_${newId()}`, itemUid: item.uid, kind: 'status', actor, data: { from: item.status, to: next.item.status, ...(note ? { note } : {}) }, at } : null);
    if (fields.length > 0) items.event({ id: `ev_${newId()}`, itemUid: item.uid, kind: 'edited', actor, data: { fields }, at: at + 1 });
    return ok(next.item);
  }
  const show = (item: BotItem, profile: BotProfile) => ({ ...publicItem(item, profile.settings.itemsStaleDays, now()), events: items.events(item.uid), links: items.links(item.uid), prs: items.prsOf(item.uid) });

  /** 把 PR 挂到待办上：结构化一行 + 链接 + 事件；已挂过的只更新。 */
  function attachPr(item: BotItem, pr: { repo: string; number: number; url?: string | null; title?: string | null; state?: BotItemPr['state']; headSha?: string | null }, actor: string, at: number): BotItemPr {
    const existing = items.prsOf(item.uid).find((p) => p.repo.toLowerCase() === pr.repo.toLowerCase() && p.number === pr.number);
    const row: BotItemPr = existing ? { ...existing, ...(pr.title ? { title: pr.title } : {}), ...(pr.url ? { url: pr.url } : {}) } : {
      itemUid: item.uid, botId: item.botId, repo: pr.repo, number: pr.number, url: pr.url || prUrl(pr.repo, pr.number), title: pr.title ?? null,
      state: pr.state ?? 'open', checks: null, review: null, headSha: pr.headSha ?? null, checkedAt: null, ciWakes: 0, createdAt: at
    };
    items.putPr(row);
    const ref = prRef(row.repo, row.number);
    if (items.link({ itemUid: item.uid, kind: 'pr', ref })) items.event({ id: `ev_${newId()}`, itemUid: item.uid, kind: 'link', actor, data: { kind: 'pr', ref, url: row.url }, at });
    return row;
  }

  async function toolItem(op: BotItemOp, args: Record<string, unknown>, sessionId: string, at: number): Promise<R<unknown>> {
    const t = await core.turnOf(sessionId);
    if (!t.ok) return t;
    const { profile, chat } = t.value;
    const by = actorTag(sessionId);
    switch (op) {
      case 'add': {
        const title = text(args.title, ITEM_TITLE_MAX);
        if (!title) return err(invalid('title 不能为空'));
        const status = (typeof args.status === 'string' && (ITEM_STATUSES as readonly string[]).includes(args.status) ? args.status : 'planned') as ItemStatus;
        if (status === 'needs_you' || status === 'done' || status === 'canceled' || status === 'waiting') return err(invalid('新建只能是 planned 或 working；要问主人再用 bot.item.set'));
        const uid = `item_${newId()}`;
        const item = items.create({ uid, botId: profile.botId, title, description: text(args.description, ITEM_TEXT_MAX), doneMeans: text(args.done_means, 500), status, assignee: 'bot', chatId: chat.id, waitingOn: null, question: null, choices: [], snoozedUntil: null, createdAt: at, updatedAt: at },
          { id: `ev_${newId()}`, itemUid: uid, kind: 'created', actor: by, data: { title }, at });
        return ok({ item: item.number, status: item.status });
      }
      case 'set': {
        const item = itemOf(profile.botId, args); if (!item.ok) return item;
        const status = typeof args.status === 'string' ? args.status as ItemStatus : undefined;
        if (status && !(ITEM_STATUSES as readonly string[]).includes(status)) return err(invalid('status 不合法'));
        const choices = Array.isArray(args.choices) ? args.choices.filter((c): c is string => typeof c === 'string') : undefined;
        const next = patch(item.value, { ...(status ? { status } : {}), ...(args.title !== undefined ? { title: String(args.title) } : {}),
          ...(args.waiting_on !== undefined ? { waitingOn: text(args.waiting_on, 300) } : {}), ...(args.question !== undefined ? { question: text(args.question, ITEM_TEXT_MAX) } : {}),
          ...(choices ? { choices } : {}),
          ...(args.description !== undefined ? { description: text(args.description, ITEM_TEXT_MAX) } : {}), ...(args.done_means !== undefined ? { doneMeans: text(args.done_means, 500) } : {}) }, by, at);
        return next.ok ? ok({ item: next.value.number, status: next.value.status }) : next;
      }
      case 'done': case 'cancel': {
        const item = itemOf(profile.botId, args); if (!item.ok) return item;
        const next = patch(item.value, { status: op === 'done' ? 'done' : 'canceled' }, by, at, text(args.note, ITEM_TEXT_MAX));
        return next.ok ? ok({ item: next.value.number, status: next.value.status }) : next;
      }
      case 'comment': {
        const item = itemOf(profile.botId, args); if (!item.ok) return item;
        const body = text(args.text, ITEM_TEXT_MAX); if (!body) return err(invalid('text 不能为空'));
        items.update({ ...item.value, updatedAt: at }, { id: `ev_${newId()}`, itemUid: item.value.uid, kind: 'comment', actor: by, data: { text: body }, at });
        return ok({ item: item.value.number, commented: true });
      }
      case 'link': {
        const item = itemOf(profile.botId, args); if (!item.ok) return item;
        const kind = args.kind as ItemLinkKind; const ref = text(args.ref, 500);
        if (!(ITEM_LINK_KINDS as readonly string[]).includes(kind) || !ref) return err(invalid('kind 或 ref 不合法'));
        if (kind === 'work' && items.work(ref)?.botId !== profile.botId) return err(notFound('没有这条 work'));
        if (kind === 'pr') {
          const parsed = parsePrRef(ref);
          if (!parsed) return err(invalid('PR 要写成 GitHub PR 链接或 owner/name#n'));
          attachPr(item.value, parsed, by, at);
          return ok({ item: item.value.number, links: items.links(item.value.uid), prs: items.prsOf(item.value.uid).map(describePr) });
        }
        if (items.link({ itemUid: item.value.uid, kind, ref })) items.event({ id: `ev_${newId()}`, itemUid: item.value.uid, kind: 'link', actor: by, data: { kind, ref }, at });
        return ok({ item: item.value.number, links: items.links(item.value.uid) });
      }
      case 'reassign': {
        const item = itemOf(profile.botId, args); if (!item.ok) return item;
        if (!isOpenItem(item.value)) return err(invalid(`#${item.value.number} 已经结束了`));
        const to = String(args.to ?? '').trim().replace(/^@/, '').toLowerCase();
        const note = text(args.note, ITEM_TEXT_MAX);
        if (to === 'owner' || to === '主人') {
          const next = patch(item.value, { status: 'needs_you', question: note ?? '这件事交给你了', assignee: 'owner' }, by, at);
          if (!next.ok) return next;
          items.event({ id: `ev_${newId()}`, itemUid: item.value.uid, kind: 'reassigned', actor: by, data: { to: 'owner', ...(note ? { note } : {}) }, at: at + 2 });
          return ok({ item: next.value.number, assignee: 'owner', status: next.value.status });
        }
        const target = (await core.profilesOf(profile.teamId)).find((p) => p.handle.toLowerCase() === to);
        if (!target || target.botId === profile.botId) return err(notFound(`团队里没有 @${to}`));
        if (target.ownerUserId !== profile.ownerUserId) return err(forbidden('只能转给同一个主人的 Bot'));
        const home = (await core.chats(target.botId)).find((c) => c.kind === 'home' && c.askerUserId === target.ownerUserId) ?? null;
        const uid = `item_${newId()}`;
        const moved = items.create({ uid, botId: target.botId, title: item.value.title, description: item.value.description, doneMeans: item.value.doneMeans, status: 'planned', assignee: 'bot', chatId: home?.id ?? null, waitingOn: null, question: null, choices: [], snoozedUntil: null, createdAt: at, updatedAt: at },
          { id: `ev_${newId()}`, itemUid: uid, kind: 'created', actor: by, data: { title: item.value.title, from: `@${profile.handle}#${item.value.number}`, ...(note ? { note } : {}) }, at });
        const closed = patch(item.value, { status: 'canceled', assignee: `bot:${target.botId}` }, by, at, `转给 @${target.handle}（#${moved.number}）`);
        if (!closed.ok) return closed;
        items.event({ id: `ev_${newId()}`, itemUid: item.value.uid, kind: 'reassigned', actor: by, data: { to: `@${target.handle}`, item: moved.number, ...(note ? { note } : {}) }, at: at + 2 });
        if (home && home.archivedAt === null) await core.post(home, { authorUserId: target.ownerUserId, author: { id: `bot:${profile.botId}`, name: `@${profile.handle}` }, promptActor: 'system',
          text: `[@${profile.handle} 转来待办 #${moved.number}] ${moved.title}${note ? `\n${note}` : ''}\n\n这是另一个 Bot 转给你的，按你的规则接手或问主人。`, requestId: `reassign:${uid}` }).catch(() => undefined);
        return ok({ item: item.value.number, movedTo: `@${target.handle}`, newItem: moved.number });
      }
      case 'suggest': {
        const title = text(args.title, ITEM_TITLE_MAX);
        if (!title) return err(invalid('title 不能为空'));
        const open = items.list(profile.botId, ['planned'], 200).filter((i) => i.assignee === SUGGESTION_ASSIGNEE);
        if (open.some((i) => i.title === title)) return ok({ duplicate: true });
        if (open.length >= 20) return err(conflict('建议太多了，等主人处理一些再提'));
        const uid = `item_${newId()}`;
        const item = items.create({ uid, botId: profile.botId, title, description: text(args.why, ITEM_TEXT_MAX), doneMeans: null, status: 'planned', assignee: SUGGESTION_ASSIGNEE, chatId: chat.id, waitingOn: null, question: null, choices: [], snoozedUntil: null, createdAt: at, updatedAt: at },
          { id: `ev_${newId()}`, itemUid: uid, kind: 'created', actor: by, data: { title, suggested: true }, at });
        return ok({ suggestion: item.number });
      }
      case 'list': {
        const want = typeof args.status === 'string' ? args.status : 'open';
        const statuses = want === 'all' ? null : want === 'open' ? OPEN_ITEM_STATUSES : (ITEM_STATUSES as readonly string[]).includes(want) ? [want as ItemStatus] : OPEN_ITEM_STATUSES;
        return ok({ items: items.list(profile.botId, statuses, 100).map((i) => ({ item: i.number, title: i.title, status: i.status, assignee: i.assignee, waitingOn: i.waitingOn, question: i.question, stale: isStaleItem(i, profile.settings.itemsStaleDays, at) })) });
      }
      case 'show': {
        const item = itemOf(profile.botId, args); if (!item.ok) return item;
        return ok(show(item.value, profile));
      }
    }
  }

  async function startWork(profile: BotProfile, chat: BotChat, args: Record<string, unknown>, at: number): Promise<R<unknown>> {
    const projectId = text(args.project, 120); const spec = text(args.spec, 16_000);
    if (!projectId || !spec) return err(invalid('project 和 spec 都要填'));
    const grant = (await deps.bots.grantsOf(profile.botId)).find((g) => g.projectId === projectId);
    if (!grant) return err(forbidden('这个项目没有授权给你（看 bot.self 的 projects）'));
    const owner = await core.actorFor(profile.ownerUserId);
    if (!owner) return err(forbidden('主人已停用，不能派活'));
    const project = await deps.projects.byId(asProjectId(projectId));
    if (!project) return err(notFound('项目不存在'));
    for (const action of ['task.create', 'session.create'] as const) {
      const allowed = await authorizeProject(deps.access, owner, project, action);
      if (!allowed.ok) return allowed;
    }
    let item: BotItem | null = null;
    if (args.item !== undefined) { const found = itemOf(profile.botId, args); if (!found.ok) return found; item = found.value; }
    const title = spec.split('\n')[0]!.slice(0, 120);
    const task = await createTaskUseCase(deps, { projectId, title, goal: spec.slice(0, 4000), ownerId: owner.user.id });
    if (!task.ok) return task;
    const workspaceId = await (async (): Promise<R<string | null>> => {
      if (args.existing_workdir === true) return ok(grant.workspaceId ?? (await defaultWorkspaceFor(deps, project.id))?.id ?? null);
      const ws = grant.workspaceId ? await deps.workspaces.byId(grant.workspaceId as never) : await defaultWorkspaceFor(deps, project.id);
      const workerId = ws?.workerId ?? (await deps.gateway.status()).find((w) => w.origin === 'local')?.workerId ?? null;
      if (workerId) { const usable = await authorizeWorker(deps.access, owner, workerId); if (!usable.ok) return usable; }
      const prepared = await prepareTemporaryWorkspaceUseCase(deps, { projectId, taskId: task.value.id, workerId, home: core.home(), mode: 'isolated', actor: owner });
      return prepared.ok ? ok(prepared.value.id) : prepared;
    })();
    if (!workspaceId.ok) return workspaceId;
    const session = await deriveSessionUseCase(deps, {
      taskId: task.value.id, ref: { runtime: profile.runtime, model: profile.launch.model ?? '', options: profile.launch.options ?? {} },
      ...(workspaceId.value ? { workspaceId: workspaceId.value } : {}), actor: owner, createdBy: owner.user.id, botId: profile.botId
    });
    if (!session.ok) return session;
    const work: BotWork = { id: `work_${newId()}`, botId: profile.botId, chatId: chat.id, itemUid: item?.uid ?? null, projectId, taskId: task.value.id, sessionId: session.value.id,
      workdirId: session.value.workspaceId ?? null, branch: null, prUrl: null, prState: null, state: 'starting', report: null, createdAt: at, updatedAt: at };
    items.saveWork(work);
    if (item) {
      items.link({ itemUid: item.uid, kind: 'work', ref: work.id });
      if (item.status === 'planned') patch(item, { status: 'working' }, `bot:${chat.sessionId}`, at);
    }
    const prompt = `${spec}\n\n---\n你是 @${profile.handle} 派来的 worker（${work.id}）。做完后用 git.pr 开 PR，最后一句写出 PR 链接和一句话摘要；摘要会自动回到协调者那里。`;
    const sent = await promptSessionUseCase(deps, { sessionId: session.value.id, text: prompt, promptActor: 'system', author: { id: `bot:${profile.botId}`, name: profile.displayName, via: 'agent' } });
    if (!sent.ok) { items.saveWork({ ...work, state: 'failed', report: sent.error.message, updatedAt: now() }); return sent; }
    items.saveWork({ ...work, state: 'working', updatedAt: now() });
    return ok({ work: work.id, task: task.value.id, session: session.value.id, item: item?.number ?? null, next: 'worker 每轮结束会把报告发回这条对话' });
  }

  async function toolWork(op: BotWorkOp, args: Record<string, unknown>, sessionId: string, at: number): Promise<R<unknown>> {
    const t = await core.turnOf(sessionId);
    if (!t.ok) return t;
    const { profile, chat } = t.value;
    if (op === 'start') {
      if (chat.kind === 'thread' || chat.kind === 'automation') return err(forbidden('外部来源的这一轮不能派 worker，请在 Home Chat 里让主人确认'));
      return startWork(profile, chat, args, at);
    }
    if (op === 'list') return ok({ work: items.works(profile.botId, 30).map((w) => ({ work: w.id, state: w.state, project: w.projectId, task: w.taskId, pr: w.prUrl, item: w.itemUid ? items.byUid(w.itemUid)?.number ?? null : null, updatedAt: w.updatedAt })) });
    const id = text(args.work, 80);
    const work = id ? items.work(id) : null;
    if (!work || work.botId !== profile.botId) return err(notFound('只能管自己派出去的 work'));
    if (op === 'forget') {
      items.forgetWork(work.id, at);
      return ok({ work: work.id, forgotten: true });
    }
        if (op === 'stop') {
      const stopped = await interruptSessionUseCase(deps, work.sessionId);
      items.saveWork({ ...work, state: 'stopped', updatedAt: at });
      return ok({ work: work.id, stopped: stopped.ok });
    }
    const body = text(args.text, 16_000);
    if (!body) return err(invalid('text 不能为空'));
    const sent = await promptSessionUseCase(deps, { sessionId: work.sessionId, text: body, promptActor: 'system', author: { id: `bot:${profile.botId}`, name: profile.displayName, via: 'agent' } });
    if (!sent.ok) return sent;
    items.saveWork({ ...work, state: 'working', updatedAt: at });
    return ok({ work: work.id, queued: true });
  }

  /** worker 回合结束：记 PR、把报告排进派活的那条 chat（每回合一次）。 */
  async function onEnded(sessionId: string, seq: number, outcome: string): Promise<void> {
    const work = items.workBySession(sessionId);
    if (!work || !items.claimReport(work.id, seq, now())) return;
    const entries = await deps.sessions.eventsAfter(asSessionId(sessionId), Math.max(0, seq - 400) as never);
    const lastPrompt = [...entries].reverse().find((e) => e.seq < seq && e.event.kind === 'prompt')?.seq ?? 0;
    const said = entries.filter((e) => e.seq > lastPrompt && e.seq < seq && e.event.kind === 'text').map((e) => (e.event as { delta?: string }).delta ?? '').join('');
    // 结构化优先：worker 用 git.pr 开的 PR 记在 task_pull_requests；没有再从最后一段话里找链接。
    const recorded = prDeps ? await prDeps.byTask(work.taskId).catch(() => [] as readonly PullRequestLink[]) : [];
    const fromText = extractPrUrl(said);
    const found = recorded.length > 0
      ? recorded.map((l) => ({ repo: l.repo, number: l.number, url: l.url, state: l.state, headSha: l.headSha }))
      : fromText ? [parsePrRef(fromText)].filter((x): x is { repo: string; number: number } => x !== null).map((x) => ({ ...x, url: fromText, state: undefined, headSha: null })) : [];
    const prUrlNow = found[0]?.url ?? work.prUrl;
    const next: BotWork = { ...work, prUrl: prUrlNow, prState: found[0]?.state ?? work.prState, state: outcome === 'done' ? 'idle' : outcome === 'stopped' ? 'stopped' : 'failed', report: said.slice(0, 4000), updatedAt: now() };
    items.saveWork(next);
    const item = work.itemUid ? items.byUid(work.itemUid) : null;
    if (item) for (const pr of found) attachPr(item, { repo: pr.repo, number: pr.number, url: pr.url, ...(pr.state ? { state: pr.state } : {}), headSha: pr.headSha }, 'system', now());
    const chat = await core.chat(work.chatId);
    if (!chat || chat.archivedAt !== null) return;
    const profile = (await core.turnOf(chat.sessionId));
    if (!profile.ok) return;
    await core.post(chat, { authorUserId: profile.value.profile.ownerUserId, author: { id: 'bot-work', name: 'worker 报告' }, promptActor: 'system', text: workerReport(next, item, outcome, said), requestId: `work:${work.id}:${seq}` });
  }

  /** PR 同步（每分钟由节拍叫）：状态 / checks / review 变了写事件；该叫醒 bot 的发进待办所在的 chat；PR 全合并 → 自动完成。 */
  let syncing = false;
  async function syncPrs(limit = 20): Promise<number> {
    if (!prDeps?.github || syncing) return 0;
    syncing = true;
    try {
      const due = items.prsDue(now() - (prDeps.syncEveryMs ?? PR_SYNC_EVERY_MS), limit);
      for (const prev of due) await syncPr(prev).catch(() => undefined);
      return due.length;
    } finally { syncing = false; }
  }
  async function syncPr(prev: BotItemPr): Promise<void> {
    const at = now();
    const item = items.byUid(prev.itemUid);
    const profile = item ? (await core.profile(prev.botId)) : null;
    if (!item || !profile) { items.putPr({ ...prev, checkedAt: at }); return; }
    const token = await prDeps!.tokenOf(profile.teamId);
    const snap = token ? await prDeps!.github!.pr(token, prev.repo, prev.number) : null;
    if (!snap) { items.putPr({ ...prev, checkedAt: at }); return; }
    const next: BotItemPr = { ...prev, url: snap.url || prev.url, title: snap.title ?? prev.title, state: snap.state, checks: snap.checks, review: snap.review, headSha: snap.headSha, checkedAt: at };
    const changes = prChanges(prev, next);
    let wakes = next.ciWakes;
    const chat = item.chatId ? await core.chat(item.chatId) : null;
    for (const change of changes) {
      items.event({ id: `ev_${newId()}`, itemUid: item.uid, kind: 'pr', actor: 'system', data: { repo: next.repo, number: next.number, change }, at });
      if (!WAKE_ON.includes(change) || !chat || chat.archivedAt !== null || !isOpenItem(item)) continue;
      if (change === 'ci_failed') { if (wakes >= PR_CI_WAKES_MAX) continue; wakes++; }
      await core.post(chat, { authorUserId: profile.ownerUserId, author: { id: 'bot-pr', name: 'PR 通知' }, promptActor: 'system', text: prNotice(next, item, change), requestId: `pr:${item.uid}:${next.repo}#${next.number}:${change}:${next.headSha ?? ''}` }).catch(() => undefined);
    }
    items.putPr({ ...next, ciWakes: wakes });
    const fresh = items.byUid(item.uid);
    if (fresh && isOpenItem(fresh) && changes.includes('merged') && itemDoneByPrs(items.prsOf(item.uid))) {
      patch(fresh, { status: 'done' }, 'system', at, `${next.repo}#${next.number} 已合并，自动完成`);
    }
  }

  async function needsYou(actor: Principal, teamId: string) {
    const at = now();
    const out: { kind: 'item' | 'approval'; botId: string; handle: string; id: string; title: string; text: string; choices?: readonly string[]; item?: number; chatId?: string | null; sessionId?: string; projectId?: string | null; askedBy?: string | null; at: number }[] = [];
    for (const profile of await core.profilesOf(teamId)) {
      if (profile.ownerUserId !== actor.user.id) continue;
      for (const i of items.list(profile.botId, ['needs_you'], 50))
        out.push({ kind: 'item', botId: profile.botId, handle: profile.handle, id: i.uid, item: i.number, title: `#${i.number} ${i.title}`, text: i.question ?? '', choices: i.choices, chatId: i.chatId, at: i.updatedAt });
      if (!pending) continue;
      const sessions = [...(await core.chats(profile.botId)).map((c) => ({ id: c.sessionId, label: c.kind === 'home' ? 'Home' : (c.title ?? '对话'), chatId: c.id as string | null, projectId: profile.homeProjectId })),
        ...items.works(profile.botId, 50).filter((w) => w.state !== 'stopped' && w.state !== 'completed').map((w) => ({ id: w.sessionId, label: `worker ${w.id}`, chatId: null, projectId: w.projectId as string | null }))];
      for (const s of sessions) if (pending.runtimePending(s.id, at)) {
        const askedBy = s.chatId && core.askerOf ? await core.askerOf(s.id).catch(() => null) : null;
        out.push({ kind: 'approval', botId: profile.botId, handle: profile.handle, id: `approval:${s.id}`, sessionId: s.id, projectId: s.projectId, chatId: s.chatId, title: `@${profile.handle} 等你审批`, text: s.label, askedBy, at });
      }
    }
    return out;
  }

  return {
    toolItem, toolWork, onEnded, needsYou, syncPrs,
    async list(actor: Principal | null, botId: string, status: string) {
      const seen = await core.visible(actor, botId); if (!seen.ok) return seen;
      if (seen.value.profile.ownerUserId !== actor!.user.id) return err(forbidden('只有主人能看待办'));
      const statuses = status === 'all' ? null : OPEN_ITEM_STATUSES;
      return ok(items.list(botId, statuses, 200).map((i) => ({ ...publicItem(i, seen.value.profile.settings.itemsStaleDays, now()), prs: items.prsOf(i.uid) })));
    },
    async show(actor: Principal | null, botId: string, n: number) {
      const seen = await core.visible(actor, botId); if (!seen.ok) return seen;
      if (seen.value.profile.ownerUserId !== actor!.user.id) return err(forbidden('只有主人能看待办'));
      const item = items.byNumber(botId, n);
      return item ? ok(show(item, seen.value.profile)) : err(notFound(`没有 #${n}`));
    },
    /** 主人回答 / 改状态：回答作为主人消息发回 item 所在的 chat，并记事件。 */
    async update(actor: Principal | null, botId: string, n: number, input: { status?: ItemStatus; answer?: string; snoozeDays?: number; accept?: boolean }) {
      const seen = await core.visible(actor, botId); if (!seen.ok) return seen;
      const profile = seen.value.profile;
      if (profile.ownerUserId !== actor!.user.id) return err(forbidden('只有主人能改待办'));
      const item = items.byNumber(botId, n);
      if (!item) return err(notFound(`没有 #${n}`));
      const at = now(); const by = `owner:${actor!.user.id}`;
      let current = item;
      const answer = text(input.answer, ITEM_TEXT_MAX);
      if (answer) {
        if (item.status !== 'needs_you') return err(invalid(`#${n} 没在等你`));
        const chat = item.chatId ? await core.chat(item.chatId) : null;
        if (!chat || chat.archivedAt !== null) return err(invalid('这条待办所在的对话已归档，请在 Home Chat 里直接说'));
        const posted = await core.post(chat, { authorUserId: actor!.user.id, author: { id: actor!.user.id, name: actor!.user.displayName }, promptActor: 'account', text: `关于 #${n}「${item.title}」：${answer}`, requestId: `item:${item.uid}:${item.updatedAt}` });
        if (!posted.ok) return posted;
        const next = patch(item, { status: 'working' }, by, at, answer);
        if (!next.ok) return next;
        items.event({ id: `ev_${newId()}`, itemUid: item.uid, kind: 'answer', actor: by, data: { answer }, at });
        current = next.value;
      } else if (input.status) {
        if (!(ITEM_STATUSES as readonly string[]).includes(input.status)) return err(invalid('状态不合法'));
        const next = patch(item, { status: input.status, ...(input.status === 'waiting' ? { waitingOn: item.waitingOn ?? '主人' } : {}) }, by, at);
        if (!next.ok) return next;
        current = next.value;
      }
      if (input.snoozeDays !== undefined && isOpenItem(current)) {
        const days = Math.max(0, Math.min(30, Math.floor(input.snoozeDays)));
        current = { ...current, snoozedUntil: days ? at + days * 86_400_000 : null, updatedAt: at };
        items.update(current, { id: `ev_${newId()}`, itemUid: item.uid, kind: days ? 'snoozed' : 'unsnoozed', actor: by, data: { days, ...(days ? { until: current.snoozedUntil } : {}) }, at });
      }
      if (input.accept === true && current.assignee === SUGGESTION_ASSIGNEE && isOpenItem(current)) {
        const next = patch(current, { assignee: 'bot' }, by, at);
        if (!next.ok) return next;
        items.event({ id: `ev_${newId()}`, itemUid: item.uid, kind: 'reassigned', actor: by, data: { to: 'bot', accepted: true }, at: at + 2 });
        current = next.value;
      }
      return ok(show(current, profile));
    },
    async comment(actor: Principal | null, botId: string, n: number, body: string) {
      const seen = await core.visible(actor, botId); if (!seen.ok) return seen;
      if (seen.value.profile.ownerUserId !== actor!.user.id) return err(forbidden('只有主人能评论待办'));
      const item = items.byNumber(botId, n);
      const t = text(body, ITEM_TEXT_MAX);
      if (!item || !t) return err(invalid('没有这条待办或评论为空'));
      items.update({ ...item, updatedAt: now() }, { id: `ev_${newId()}`, itemUid: item.uid, kind: 'comment', actor: `owner:${actor!.user.id}`, data: { text: t }, at: now() });
      return ok(show(items.byNumber(botId, n)!, seen.value.profile));
    },
    async works(actor: Principal | null, botId: string) {
      const seen = await core.visible(actor, botId); if (!seen.ok) return seen;
      if (seen.value.profile.ownerUserId !== actor!.user.id) return err(forbidden('只有主人能看派出去的活'));
      const out = [];
      for (const w of items.works(botId, 50)) {
        const session = await deps.sessions.byId(asSessionId(w.sessionId));
        const project = await deps.projects.byId(asProjectId(w.projectId));
        const readable = !!session && !!project && (await authorizeSession(deps.access, actor!, project, session, 'session.read')).ok;
        out.push({ ...w, report: readable ? w.report : null, item: w.itemUid ? items.byUid(w.itemUid)?.number ?? null : null, sessionStatus: readable ? session!.status : null, taskId: asTaskId(w.taskId) });
      }
      return ok(out);
    },
    removeBot(botId: string) { items.removeBot(botId); }
  };
}
export type BotItemsService = ReturnType<typeof createBotItemsService>;
