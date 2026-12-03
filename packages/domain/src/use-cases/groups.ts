import type { Principal } from '../account.ts';
import { conflict, forbidden, invalid, notFound, type DomainError } from '../errors.ts';
import {
  effectiveGroupLimits,
  groupProblem,
  hostPrompt,
  bidPrompt,
  memberPrompt,
  isDeliveryOpen,
  isHeld,
  isSilent,
  parseBid,
  parseHostText,
  parseMentions,
  parseStopCommand,
  pickVolunteer,
  validateDispatch,
  GROUP_EMOJI,
  GROUP_REACTION_AUTO,
  isGroupEmoji,
  summarizeReactions,
  HOST_PER_MINUTE,
  HOST_TIMEOUT_MS,
  HOST_UNAVAILABLE_LINE,
  MAX_POST_CHARS,
  MEMBER_TIMEOUT_MS,
  type DeliveryPurpose,
  type Group,
  type GroupDelivery,
  type GroupInput,
  type GroupPost,
  type GroupPostView,
  type GroupReaction,
  type GroupThread,
  type HostDecision,
  type PostAuthor,
  type PromptContext,
  type ThreadStatus
} from '../groups.ts';
import { newId, type ProjectId, type SessionId } from '../ids.ts';
import { createSessionLane, type SessionLane } from '../session-lane.ts';
import type { PersistentAgent } from '../bot.ts';
import type { GroupStore } from '../ports/group-store.ts';
import { newOutboxMessage, splitExternalId, type OutboxStore } from '../channel-outbox.ts';
import type { ConnectorBinding } from '../connector.ts';
import type { Project } from '../project.ts';
import { err, ok, type Result } from '../result.ts';
import { isBusy, type Session } from '../session.ts';
import { authorizeProject, type AccessPolicy } from './authorization.ts';
import type { Deps } from './deps.ts';

/**
 * 群聊调度（ADR 0018 · IM 与群组）。
 *
 * 一条人类消息开一段「对话」（GroupThread）。对话按轮推进：
 * - 第 0 轮：主持人分派（host 策略、消息没 @ 人时）。
 * - 第 1..maxRounds 轮：被叫到的成员各回一条，回复里 @ 到的其他成员进下一轮；volunteer 策略每轮全员竞价、只有一人发言。
 * 整轮都 [SILENT] / 没人被叫到 / 到轮数或条数上限 / 人按了停止，对话就结束。
 *
 * 每个群每个角色一条常驻会话（第一次叫到时用发消息的人的身份派生）。投递按会话排队：会话忙就等它这一轮结束。
 * 所有状态变化按群串行。
 */
export interface GroupChatDeps extends Pick<Deps, 'now' | 'sessions' | 'tasks' | 'projects'> {
  readonly groups: GroupStore;
  readonly policy?: AccessPolicy;
  /** 项目里配置的 bot（agent 消息设置里的那份）。 */
  readonly roles: (projectId: ProjectId) => Promise<readonly PersistentAgent[]>;
  readonly deliver: (sessionId: SessionId, text: string, author: { id: string; name: string; via: string }) => Promise<Result<unknown, DomainError>>;
  readonly spawn: (input: { project: Project; role: PersistentAgent; actor: Principal; title: string }) => Promise<Result<Session, DomainError>>;
  readonly principalOf: (userId: string) => Promise<Principal | null>;
  /** 停止时尽量打断正在跑的回合（可选）。 */
  readonly interrupt?: (sessionId: SessionId) => Promise<unknown>;
  /** 同一条会话的投递闸（组合根里两边共用一个）；occupied = 别的通道在这条会话上还有没收尾的投递。 */
  readonly lane?: SessionLane;
  readonly occupied?: (sessionId: SessionId) => Promise<boolean>;
  /**
   * #219 C3 出站：群帖里的 agent 回复镜回外部渠道。
   * 组合根接 channel outbox 与「群 → 群目标 binding」查询；不接（纯站内部署）就只落群。
   */
  readonly external?: {
    readonly outbox: Pick<OutboxStore, 'save' | 'byId'>;
    /** 这个群对应的群目标 binding；没有就返回 null。 */
    readonly bindingOf: (groupId: string) => Promise<ConnectorBinding | null>;
  };
}

export interface GroupView {
  readonly group: Group;
  readonly sessions: readonly { role: string; sessionId: SessionId; status: string }[];
  readonly running: readonly GroupThread[];
  /** 当前用户能不能改群设置（group.manage）：界面据此决定显示「加入群组」。 */
  readonly canManage: boolean;
  /** 正在输入的成员（投递已送达、会话还在跑）；不落库，空数组也很常见。 */
  readonly typing: readonly GroupTyping[];
}

/** 「正在输入」的成员：从还开着的投递算出来（docs/design/group-live.md §4）。 */
export interface GroupTyping {
  readonly role: string;
  readonly sessionId: SessionId;
  /** 投递送达的时间（没有就用投递最后更新时间）。 */
  readonly since: number;
}

export interface ChainView {
  readonly thread: GroupThread;
  readonly deliveries: readonly GroupDelivery[];
}

export interface UnreadSummary {
  readonly total: number;
  readonly groups: readonly { readonly groupId: string; readonly projectId: string; readonly count: number }[];
}

/** 外部渠道消息进群（#219 C3）：actor 是 binding 的创建者，只用来派生成员会话，不代表作者。 */
export interface ExternalPostInput {
  readonly groupId: string;
  /** 接到哪段对话；为空（或那段已经收尾）就开新 thread，root 就是这条帖。 */
  readonly threadId?: string | null;
  /** 外部作者显示名（IM 昵称 / GitHub 登录名）。 */
  readonly author: string;
  readonly text: string;
  /** 外部消息 id：同一个 id 只落一条帖（幂等）。 */
  readonly externalId: string;
  readonly actor: Principal;
}

export interface ExternalPostResult {
  readonly post: GroupPost;
  /** false = 这个 externalId 之前已经落过帖，返回的是原来那条。 */
  readonly created: boolean;
}

export interface GroupChat {
  list(actor: Principal, projectId: ProjectId): Promise<Result<Group[], DomainError>>;
  create(actor: Principal, projectId: ProjectId, input: GroupInput): Promise<Result<Group, DomainError>>;
  update(actor: Principal, groupId: string, input: GroupInput): Promise<Result<Group, DomainError>>;
  view(actor: Principal, groupId: string): Promise<Result<GroupView, DomainError>>;
  /** 帖子列表，每条带聚合后的 reactions（顺序 = 表情首次出现的先后）。 */
  posts(actor: Principal, groupId: string, afterSeq: number | null, limit: number): Promise<Result<GroupPostView[], DomainError>>;
  chains(actor: Principal, groupId: string, limit: number): Promise<Result<ChainView[], DomainError>>;
  post(actor: Principal, groupId: string, body: string, clientMessageId?: string): Promise<Result<GroupPostView, DomainError>>;
  postReceipt(actor: Principal, groupId: string, clientMessageId: string): Promise<Result<{ postId: string | null }, DomainError>>;
  /**
   * 外部渠道的消息落成群帖（#219 C3）：作者是 `{kind:'external'}`，不冒充人；
   * 按群策略起一轮（volunteer 竞价 / host 分派 / 无主持人就只记录）。同 externalId 幂等。
   */
  postExternal(input: ExternalPostInput): Promise<Result<ExternalPostResult, DomainError>>;
  /**
   * 给一条帖子加表情（group.post）；emoji 为 null = 撤掉自己在这条上的全部表情。
   * 返回这条帖子当前的原始反应（按 createdAt 升序），聚合交给路由 / 界面。
   */
  react(actor: Principal, groupId: string, postId: string, emoji: string | null): Promise<Result<readonly GroupReaction[], DomainError>>;
  /** 撤掉我在这一条上的某个表情；null = 全撤。 */
  unreact(actor: Principal, groupId: string, postId: string, emoji: string | null): Promise<Result<readonly GroupReaction[], DomainError>>;
  /** 正在输入的成员：该群 status === 'delivered' 且会话仍在跑的投递；只读，不落库。 */
  typing(groupId: string): Promise<readonly GroupTyping[]>;
  stop(actor: Principal, groupId: string): Promise<Result<Group, DomainError>>;
  /** 把一个项目 bot 加进群（group.manage）。只能 @ 成员：@ 到群外的项目 bot 时界面给「加入群组」按钮调这个；加完不自动重放那条消息。 */
  addMember(actor: Principal, groupId: string, bot: string): Promise<Result<Group, DomainError>>;
  /** 一次加多个 bot；已经在群里的跳过。 */
  addMembers(actor: Principal, groupId: string, bots: readonly string[]): Promise<Result<Group, DomainError>>;
  /** 把一个 bot 移出群。主持人要先换人；至少留一个成员。 */
  removeMember(actor: Principal, groupId: string, bot: string): Promise<Result<Group, DomainError>>;
  /** 项目里引用这个 bot 的群（删 bot 前给人确认用）。 */
  groupsWith(projectId: ProjectId, bot: string): Promise<readonly Group[]>;
  /** bot 被删了：从项目所有群里移出（是主持人就清掉主持人），返回受影响的群。调用方负责鉴权。 */
  detachAgent(actor: Principal, projectId: ProjectId, bot: string): Promise<readonly Group[]>;
  /** 主持人工具 group_dispatch。 */
  dispatch(sessionId: SessionId, input: Record<string, unknown>): Promise<Result<{ assignees: readonly string[] } | { declined: true }, DomainError>>;
  /** 会话一轮结束（组合根接 hub.stream 'ended'）。 */
  /** `outcome` 缺省时按「正常结束」处理；失败/中断要带原因，群里要看得见（#221 之后补的可观测）。 */
  turnEnded(sessionId: SessionId, outcome?: 'done' | 'stopped' | 'interrupted' | 'failed', reason?: string): Promise<void>;
  /** 超时扫一遍（组合根定时调）。 */
  sweep(): Promise<number>;
  /**
   * 系统公告：任务进度这类「不是某个成员说的话」也进群（#226 / 调度进展）。
   * 不走调度、不产生投递，只落一条 system 帖；群不存在时静默跳过。
   */
  postSystem(groupId: string, body: string): Promise<void>;
  /** 这个人看得到的所有群里的未读（顶栏消息图标的红点）。 */
  unread(actor: Principal): Promise<Result<UnreadSummary, DomainError>>;
  /** 标成已读：读到 seq（不给就读到最新）。 */
  markRead(actor: Principal, groupId: string, seq?: number): Promise<Result<{ seq: number }, DomainError>>;
  /** 这条会话是不是群成员会话（给工具判断用）。 */
  memberOf(sessionId: SessionId): Promise<{ groupId: string; role: string } | null>;
}

const summary = (text: string): string => (text.length > 60 ? `${text.slice(0, 60)}…` : text).replaceAll('\n', ' ');
const validClientMessageId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

export function createGroupChat(deps: GroupChatDeps): GroupChat {
  const lane = deps.lane ?? createSessionLane();
  const locks = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(work, work);
    const tail = next.catch(() => undefined);
    locks.set(key, tail);
    void tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return next;
  };

  /** 串行跑一段状态变化；跑完再把这段里排进队的会话挨个泵一下。 */
  const run = async <T>(groupId: string, work: (pending: Set<SessionId>) => Promise<T>): Promise<T> => {
    const pending = new Set<SessionId>();
    const out = await serial(groupId, () => work(pending));
    for (const sid of pending) await pumpSession(groupId, sid);
    return out;
  };

  const projectOf = async (projectId: ProjectId) => deps.projects.byId(projectId);

  const authorize = async (actor: Principal, group: Group | null, permission: 'project.read' | 'group.post' | 'group.manage' | 'agent.spawn'): Promise<Result<{ group: Group; project: Project }, DomainError>> => {
    if (!group) return err(notFound('群不存在'));
    const project = await projectOf(group.projectId);
    const allowed = await authorizeProject(deps.policy, actor, project, permission);
    if (!allowed.ok) return allowed.error.code === 'not_found' ? err(notFound('群不存在')) : allowed;
    return ok({ group, project: allowed.value });
  };

  const author = (a: PostAuthor): string => (a.kind === 'user' || a.kind === 'external' ? a.name : a.kind === 'agent' ? `@${a.role}` : '系统');

  const append = async (group: Group, thread: GroupThread | null, round: number, a: PostAuthor, body: string): Promise<GroupPost> => {
    const mentions = parseMentions(body, group.members);
    return deps.groups.appendPost({
      id: newId(),
      groupId: group.id,
      threadId: thread?.id ?? null,
      round,
      author: a,
      body,
      mentions: mentions.members,
      needsUser: a.kind === 'agent' && mentions.user,
      createdAt: deps.now()
    });
  };
  const system = (group: Group, thread: GroupThread | null, body: string) => append(group, thread, thread?.round ?? 0, { kind: 'system' }, body);

  const saveGroup = async (group: Group, patch: Partial<Group>): Promise<Group> => {
    const next: Group = { ...group, ...patch, updatedAt: deps.now() };
    await deps.groups.saveGroup(next);
    return next;
  };

  const saveThread = async (thread: GroupThread, patch: Partial<GroupThread>): Promise<GroupThread> => {
    const next: GroupThread = { ...thread, ...patch, updatedAt: deps.now() };
    await deps.groups.saveThread(next);
    return next;
  };

  const end = async (group: Group, thread: GroupThread, status: ThreadStatus, line: string | null): Promise<GroupThread> => {
    if (thread.status !== 'running') return thread;
    const next = await saveThread(thread, { status });
    for (const d of await deps.groups.deliveries(thread.id)) if (d.status === 'queued') await settle(d, 'canceled', null);
    if (line) await system(group, next, line);
    return next;
  };

  /**
   * 自动反应（best-effort，设计 §5）：成员被派到 → 在被回复的帖子上挂 👀；收尾时撤 👀，done 再挂 ✅。
   * 只影响触发的帖子，失败只记日志，不影响投递。
   */
  const autoReact = async (d: GroupDelivery, action: 'watch' | 'unwatch' | 'done'): Promise<void> => {
    if (!d.reactTo) return;
    const actor = { kind: 'agent' as const, name: d.role };
    try {
      if (action === 'unwatch') await deps.groups.removeReaction(d.groupId, d.reactTo, actor, GROUP_REACTION_AUTO.watching);
      else await deps.groups.addReaction(d.groupId, d.reactTo, actor, action === 'watch' ? GROUP_REACTION_AUTO.watching : GROUP_REACTION_AUTO.done, deps.now());
    } catch (error) {
      console.warn(`群聊自动反应失败（${action}，帖子 ${d.reactTo}）：${String(error)}`);
    }
  };

  const settle = async (d: GroupDelivery, status: GroupDelivery['status'], result: string | null, score: number | null = null): Promise<GroupDelivery> => {
    const next: GroupDelivery = { ...d, status, result: result ?? d.result, score: score ?? d.score, updatedAt: deps.now() };
    await deps.groups.saveDelivery(next);
    // 收尾：先撤 👀；真回了话就把 ✅ 挂上，让「谁要回 / 回完了」在触发消息上可见。
    await autoReact(next, 'unwatch');
    if (status === 'done') await autoReact(next, 'done');
    return next;
  };

  const history = async (group: Group, beforeSeq: number | null): Promise<{ author: string; body: string }[]> =>
    (await deps.groups.posts(group.id, null, 30))
      .filter((p) => p.author.kind !== 'system' && (beforeSeq === null || p.seq < beforeSeq))
      .map((p) => ({ author: author(p.author), body: p.body }));

  /** 按 seq 翻页找一条帖子（存储只提供「某 seq 之后」的查询，没有按 id 查）。 */
  const findPost = async (groupId: string, postId: string): Promise<GroupPost | null> => {
    let after = 0;
    for (;;) {
      const page = await deps.groups.posts(groupId, after, 200);
      const hit = page.find((p) => p.id === postId);
      if (hit) return hit;
      if (page.length < 200) return null;
      after = page[page.length - 1]!.seq;
    }
  };

  /**
   * 群帖 → 外部渠道（#219 C3 出站）：根帖来自外部、群又绑了外部群目标时，
   * 把这条 agent 回复写进 channel_outbox，由 pump 发回原帖下面（飞书）：`replyToExternalId`
   * 是根帖的 `<chatId>:<messageId>`，飞书 sink 负责拆 messageId 与截断 8000 字。
   *
   * 幂等：outbox id 由群帖 id 派生（`group-reply:<postId>`），同一帖只入队一次——
   * 群回合重放、崩溃补偿都不会重复发。失败只记日志，群帖照常落库。
   */
  const mirrorOutbound = async (group: Group, thread: GroupThread | null, post: GroupPost): Promise<void> => {
    const external = deps.external;
    if (!external || !thread || post.author.kind !== 'agent') return;
    try {
      const root = await findPost(group.id, thread.rootPostId);
      const rootExternalId = root?.externalId?.trim() ?? '';
      if (rootExternalId === '') return;
      const binding = await external.bindingOf(group.id);
      if (!binding || binding.targetKind !== 'group') return;
      const { chatId, messageId } = splitExternalId(rootExternalId);
      if (chatId === '') return;
      // 多个连接器绑同一个群时按根帖的 chatId 认领；binding 参数里有 chatId 就要求一致。
      const boundChat = typeof binding.params['chatId'] === 'string' ? binding.params['chatId'].trim() : '';
      if (boundChat !== '' && boundChat !== chatId) return;
      const id = `group-reply:${post.id}`;
      if (await external.outbox.byId(id)) return;
      await external.outbox.save(newOutboxMessage({
        target: { kind: 'external', id: `${binding.connector}:${chatId}` },
        body: post.body,
        author: { kind: 'agent', name: post.author.role },
        origin: 'reply',
        replyToExternalId: rootExternalId,
        externalConversationId: chatId,
        // 飞书的话题就是根消息；拆不出消息 id 时留空串。
        externalThreadId: messageId
      }, deps.now(), id));
    } catch (error) {
      console.warn(`群帖回写外部渠道失败（群 ${group.id}，帖子 ${post.id}）：${String(error)}`);
    }
  };

  /** agent 回复落群 + 镜像（外部渠道没接线 / 失败都只影响镜像）。 */
  const appendAgent = async (group: Group, thread: GroupThread | null, round: number, a: PostAuthor, body: string): Promise<GroupPost> => {
    const post = await append(group, thread, round, a, body);
    await mirrorOutbound(group, thread, post);
    return post;
  };

  /** 帖子 + 反应：一次查完这一页的反应再组合，存储形状（GroupPost）不动。 */
  const withReactions = async (groupId: string, list: readonly GroupPost[]): Promise<GroupPostView[]> => {
    if (list.length === 0) return [];
    const byPost = await deps.groups.reactions(groupId, list.map((p) => p.id));
    return list.map((p) => ({ ...p, reactions: summarizeReactions(byPost.get(p.id) ?? []) }));
  };

  /** 单条帖子 + 反应（发帖的返回也是同一形状）。 */
  const withReactionOf = async (groupId: string, post: GroupPost): Promise<GroupPostView> => (await withReactions(groupId, [post]))[0]!;

  /** react / unreact 的共同部分：权限、系统消息、白名单、加或撤。返回这条上剩下的原始反应。 */
  const pickReaction = async (
    actor: Principal,
    groupId: string,
    postId: string,
    emoji: string | null,
    op: 'add' | 'remove' = 'add'
  ): Promise<Result<readonly GroupReaction[], DomainError>> => {
    const found = await authorize(actor, await deps.groups.group(groupId), 'group.post');
    if (!found.ok) return found;
    const post = await findPost(groupId, postId);
    if (!post) return err(notFound('找不到这条消息'));
    if (post.author.kind === 'system') return err(invalid('系统消息不能加表情'));
    if (emoji !== null && !isGroupEmoji(emoji)) return err(invalid(`不支持的表情，可选：${GROUP_EMOJI.join(' ')}`));
    return run(groupId, async () => {
      const me = { kind: 'user' as const, name: actor.user.displayName || actor.user.email };
      if (emoji === null) {
        // 全撤：把我在这一条上的表情都撤了
        for (const r of (await deps.groups.reactions(groupId, [postId])).get(postId) ?? []) {
          if (r.actor.kind === 'user' && r.actor.name === me.name) await deps.groups.removeReaction(groupId, postId, r.actor, r.emoji);
        }
      } else if (op === 'remove') {
        await deps.groups.removeReaction(groupId, postId, me, emoji);
      } else {
        await deps.groups.addReaction(groupId, postId, me, emoji, deps.now());
      }
      return ok((await deps.groups.reactions(groupId, [postId])).get(postId) ?? []);
    });
  };

  /** 正在输入：群里 delivered 的投递 + 会话还在跑（不落库）。 */
  const typingOf = async (groupId: string): Promise<GroupTyping[]> => {
    const out: GroupTyping[] = [];
    const seen = new Set<string>();
    for (const thread of await deps.groups.threads(groupId, 50)) {
      for (const d of await deps.groups.deliveries(thread.id)) {
        if (d.status !== 'delivered' || !d.sessionId || seen.has(d.sessionId)) continue;
        const session = await deps.sessions.byId(d.sessionId);
        if (!session || !isBusy(session)) continue;
        seen.add(d.sessionId);
        out.push({ role: d.role, sessionId: d.sessionId, since: d.deliveredAt ?? d.updatedAt });
      }
    }
    return out.sort((a, b) => a.since - b.since);
  };

  /** bot 在这个群里的常驻会话：有就用，没有（或已结束）就用 actor 的身份派生一条。 */
  const ensureSession = async (group: Group, botName: string, actor: Principal): Promise<Result<SessionId, DomainError>> => {
    const existing = await deps.groups.sessionFor(group.id, botName);
    if (existing) {
      const session = await deps.sessions.byId(existing);
      if (session && session.status !== 'failed') return ok(existing);
    }
    const bots = await deps.roles(group.projectId);
    const bot = bots.find((r) => r.name === botName);
    if (!bot) return err(invalid(`项目里已经没有角色 ${botName}`));
    const project = await projectOf(group.projectId);
    if (!project) return err(notFound('项目不存在'));
    const spawned = await deps.spawn({ project, role: bot, actor, title: `群「${group.name}」· ${botName}` });
    if (!spawned.ok) return spawned;
    await deps.groups.setSession(group.id, botName, spawned.value.id);
    return ok(spawned.value.id);
  };

  const actorOf = async (thread: GroupThread): Promise<Principal | null> => {
    const root = (await deps.groups.posts(thread.groupId, null, 200)).find((p) => p.id === thread.rootPostId);
    return root?.author.kind === 'user' ? deps.principalOf(root.author.id) : null;
  };

  /** 外部渠道开出来的根本来没有 user 作者，后续轮次用群创建者的身份继续（v1）。 */
  const actorFor = async (group: Group, thread: GroupThread): Promise<Principal | null> => {
    const actor = await actorOf(thread);
    if (actor) return actor;
    const root = (await deps.groups.posts(thread.groupId, null, 200)).find((p) => p.id === thread.rootPostId);
    return root?.author.kind === 'external' ? deps.principalOf(group.createdBy) : null;
  };

  /** 给这几个 bot 建这一轮的投递。被暂停的跳过；会话起不来的记一行系统消息。返回建了几条。 */
  const schedule = async (
    group: Group,
    thread: GroupThread,
    round: number,
    purpose: DeliveryPurpose,
    bots: readonly string[],
    trigger: { author: string; body: string; seq: number | null; postId: string | null; external?: boolean },
    pending: Set<SessionId>,
    note = '',
    /** 外部消息进群（#219 C3）：用 binding 创建者身份派生会话，不走根帖作者。 */
    actorOverride?: Principal | null
  ): Promise<number> => {
    const actor = actorOverride ?? (await actorFor(group, thread));
    if (!actor) return 0;
    const botList = await deps.roles(group.projectId);
    const past = await history(group, trigger.seq);
    let count = 0;
    for (const bot of bots) {
      if (isHeld(group, bot)) continue;
      const sid = await ensureSession(group, bot, actor);
      if (!sid.ok) {
        await system(group, thread, `@${bot} 起不来：${sid.error.message}`);
        continue;
      }
      const ctx: PromptContext = { group, role: bot, roles: botList, history: past, trigger };
      let prompt: string;
      if (purpose === 'host') {
        const status = [];
        for (const m of group.members.filter((x) => x !== bot)) {
          const s = await deps.groups.sessionFor(group.id, m);
          const session = s ? await deps.sessions.byId(s) : null;
          status.push({ role: m, busy: session ? isBusy(session) : false, held: isHeld(group, m) });
        }
        prompt = hostPrompt(ctx, status);
      } else prompt = purpose === 'bid' ? bidPrompt(ctx) : memberPrompt(ctx, note);
      const now = deps.now();
      await deps.groups.saveDelivery({
        id: newId(),
        groupId: group.id,
        threadId: thread.id,
        round,
        purpose,
        role: bot,
        sessionId: sid.value,
        status: 'queued',
        result: null,
        score: null,
        prompt,
        note,
        createdAt: now,
        deliveredAt: null,
        updatedAt: now,
        // 自动反应挂在被回复的帖子上；主持人和竞价不直接发言，不挂。
        reactTo: purpose === 'member' ? trigger.postId : null
      });
      pending.add(sid.value);
      count++;
    }
    return count;
  };

  const pumpSession = (groupId: string, sid: SessionId): Promise<void> =>
    run(groupId, (pending) => lane.run(sid, async () => {
      const session = await deps.sessions.byId(sid);
      if (!session || isBusy(session)) return;
      if ((await deps.groups.deliveredTo(sid)).length > 0) return;
      if (await deps.occupied?.(sid)) return;
      const next = (await deps.groups.queuedFor(sid))[0];
      if (!next) return;
      const group = await deps.groups.group(next.groupId);
      const thread = await deps.groups.thread(next.threadId);
      if (!group || !thread || thread.status !== 'running') {
        await settle(next, 'canceled', null);
        pending.add(sid);
        return;
      }
      const now = deps.now();
      const delivering: GroupDelivery = { ...next, status: 'delivered', deliveredAt: now, updatedAt: now };
      await deps.groups.saveDelivery(delivering);
      // 「接到了」的信号：在它要回的那条消息上挂 👀。
      await autoReact(delivering, 'watch');
      const sent = await deps.deliver(sid, next.prompt, { id: `group:${group.id}`, name: `群「${group.name}」`, via: 'group' });
      if (!sent.ok) {
        const current = (await deps.groups.deliveries(thread.id)).find((d) => d.id === delivering.id);
        if (current?.status === 'delivered') await failed(group, thread, current, sent.error.message, pending);
      }
    }));

  const failed = async (group: Group, thread: GroupThread, d: GroupDelivery, reason: string, pending: Set<SessionId>): Promise<void> => {
    await settle(d, 'failed', reason);
    if (d.purpose === 'host') {
      await end(group, thread, 'fallback', `${HOST_UNAVAILABLE_LINE}（${summary(reason)}）`);
      return;
    }
    await closeRound(group, thread.id, d.round, pending);
  };

  /** 主持人的决定生效。 */
  const applyHost = async (group: Group, thread: GroupThread, d: GroupDelivery, decision: HostDecision, pending: Set<SessionId>): Promise<void> => {
    if (decision.kind === 'invalid') {
      await settle(d, 'failed', decision.reason);
      await end(group, thread, 'fallback', `${HOST_UNAVAILABLE_LINE}（${decision.reason}）`);
      return;
    }
    if (decision.kind === 'decline') {
      await settle(d, 'done', JSON.stringify({ decline: true, reply: decision.reply }));
      if (decision.reply && !isSilent(decision.reply)) {
        await appendAgent(group, thread, 0, { kind: 'agent', role: d.role, sessionId: d.sessionId ?? '' }, decision.reply);
        await end(group, await saveThread(thread, { messages: thread.messages + 1 }), 'done', null);
      } else await end(group, thread, 'silent', null);
      return;
    }
    await settle(d, 'done', JSON.stringify({ assignees: decision.assignees, note: decision.note }));
    await system(group, thread, `主持人 @${d.role} 派给 ${decision.assignees.map((a) => `@${a}`).join('、')}${decision.note ? `：${decision.note}` : ''}`);
    const root = (await deps.groups.posts(group.id, null, 200)).find((p) => p.id === thread.rootPostId);
    const next = await saveThread(thread, { round: 1 });
    const n = await schedule(group, next, 1, 'member', decision.assignees, { author: root ? author(root.author) : '用户', body: root?.body ?? '', seq: root?.seq ?? null, postId: root?.id ?? null, external: root?.author.kind === 'external' }, pending, decision.note);
    if (n === 0) await end(group, next, 'done', '派到的成员都暂停或起不来，没人回');
  };

  /** 一轮的投递都有结果了：决定结束还是开下一轮。 */
  const closeRound = async (group: Group, threadId: string, round: number, pending: Set<SessionId>): Promise<void> => {
    let thread = await deps.groups.thread(threadId);
    if (!thread || thread.status !== 'running' || thread.round !== round) return;
    const ds = (await deps.groups.deliveries(threadId)).filter((d) => d.round === round && d.purpose !== 'host');
    if (ds.some(isDeliveryOpen)) return;
    const limits = effectiveGroupLimits(group.limits);
    group = (await deps.groups.group(group.id)) ?? group;

    if (ds.some((d) => d.purpose === 'bid')) {
      const posts = await deps.groups.posts(group.id, null, 50);
      const lastSpeaker = [...posts].reverse().find((p) => p.threadId === threadId && p.author.kind === 'agent');
      const winner = pickVolunteer(
        ds.map((d) => ({ role: d.role, bid: d.status === 'done' && d.result ? parseBid(d.result) : null })),
        lastSpeaker?.author.kind === 'agent' ? lastSpeaker.author.role : null
      );
      if (!winner) {
        await end(group, thread, 'silent', round === 1 ? '没有成员愿意接话' : null);
        return;
      }
      if (thread.messages >= limits.maxMessages) {
        await end(group, thread, 'limit', `已到 ${limits.maxMessages} 条消息上限，停下来等你`);
        return;
      }
      const d = ds.find((x) => x.role === winner.role)!;
      const post = await appendAgent(group, thread, round, { kind: 'agent', role: winner.role, sessionId: d.sessionId ?? '' }, winner.bid.message);
      if (post.needsUser) group = await saveGroup(group, { needsUser: true });
      thread = await saveThread(thread, { messages: thread.messages + 1 });
      if (round + 1 > limits.maxRounds || thread.messages >= limits.maxMessages) {
        await end(group, thread, 'limit', `已到上限（${limits.maxRounds} 轮 / ${limits.maxMessages} 条），停下来等你`);
        return;
      }
      if (post.needsUser) {
        await end(group, thread, 'done', null);
        return;
      }
      thread = await saveThread(thread, { round: round + 1 });
      const n = await schedule(group, thread, round + 1, 'bid', group.members, { author: `@${winner.role}`, body: winner.bid.message, seq: post.seq, postId: post.id }, pending);
      if (n === 0) await end(group, thread, 'done', null);
      return;
    }

    const spoke = ds.filter((d) => d.status === 'done');
    if (spoke.length === 0) {
      await end(group, thread, 'silent', '这一轮大家都没说话，对话结束');
      return;
    }
    const posts = (await deps.groups.posts(group.id, null, 100)).filter((p) => p.threadId === threadId && p.round === round && p.author.kind === 'agent');
    const next: string[] = [];
    for (const p of posts) {
      const me = p.author.kind === 'agent' ? p.author.role : '';
      for (const m of p.mentions) if (m !== me && !next.includes(m) && !isHeld(group, m)) next.push(m);
    }
    if (next.length === 0 || posts.some((p) => p.needsUser)) {
      await end(group, thread, 'done', null);
      return;
    }
    if (round + 1 > limits.maxRounds) {
      await end(group, thread, 'limit', `已到 ${limits.maxRounds} 轮上限，停下来等你`);
      return;
    }
    if (thread.messages >= limits.maxMessages) {
      await end(group, thread, 'limit', `已到 ${limits.maxMessages} 条消息上限，停下来等你`);
      return;
    }
    thread = await saveThread(thread, { round: round + 1 });
    const last = posts[posts.length - 1]!;
    const trigger = { author: posts.map((p) => author(p.author)).join('、'), body: posts.map((p) => `[${author(p.author)}] ${p.body}`).join('\n\n'), seq: last.seq, postId: last.id };
    const n = await schedule(group, thread, round + 1, 'member', next, trigger, pending);
    if (n === 0) await end(group, thread, 'done', null);
  };

  /** 一条投递拿到了回复文字。 */
  const handleResult = async (d: GroupDelivery, text: string, pending: Set<SessionId>): Promise<void> => {
    let group = await deps.groups.group(d.groupId);
    let thread = await deps.groups.thread(d.threadId);
    if (!group || !thread) return;
    if (thread.status !== 'running') {
      await settle(d, 'canceled', text);
      return;
    }
    if (d.purpose === 'host') {
      await applyHost(group, thread, d, parseHostText(text, group.members, d.role), pending);
      return;
    }
    if (d.purpose === 'bid') {
      const bid = parseBid(text);
      await settle(d, bid ? 'done' : 'silent', text, bid?.score ?? null);
      await closeRound(group, thread.id, d.round, pending);
      return;
    }
    if (isSilent(text) || isHeld(group, d.role)) {
      await settle(d, 'silent', text);
    } else {
      const limits = effectiveGroupLimits(group.limits);
      if (thread.messages >= limits.maxMessages) {
        await settle(d, 'silent', text);
        await end(group, thread, 'limit', `已到 ${limits.maxMessages} 条消息上限，停下来等你`);
        return;
      }
      const post = await appendAgent(group, thread, d.round, { kind: 'agent', role: d.role, sessionId: d.sessionId ?? '' }, text);
      if (post.needsUser) group = await saveGroup(group, { needsUser: true });
      thread = await saveThread(thread, { messages: thread.messages + 1 });
      await settle(d, 'done', text);
    }
    await closeRound(group, thread.id, d.round, pending);
  };

  const lastTurnText = async (sessionId: SessionId): Promise<string> => {
    const entries = await deps.sessions.tail(sessionId, 500);
    let lastPrompt = -1;
    entries.forEach((entry, index) => {
      if (entry.event.kind === 'prompt') lastPrompt = index;
    });
    return entries
      .slice(lastPrompt + 1)
      .map((entry) => (entry.event.kind === 'text' ? entry.event.delta : ''))
      .join('')
      .trim();
  };

  /** 打断群里还忙着的会话（bots 为 null 就是全部）。已经因为投递被打断的会话再打断一次也无害。 */
  const interruptBusy = async (groupId: string, bots: readonly string[] | null, done: ReadonlySet<SessionId> = new Set()): Promise<number> => {
    let n = 0;
    for (const s of await deps.groups.sessionsOf(groupId)) {
      if (bots && !bots.includes(s.role)) continue;
      if (done.has(s.sessionId)) continue;
      const session = await deps.sessions.byId(s.sessionId);
      if (!session || !isBusy(session)) continue;
      await deps.interrupt?.(s.sessionId);
      n++;
    }
    return n;
  };

  const chat: GroupChat = {
    async list(actor, projectId) {
      const project = await authorizeProject(deps.policy, actor, await projectOf(projectId), 'project.read');
      if (!project.ok) return project;
      return ok(await deps.groups.groupsOf(projectId));
    },

    async create(actor, projectId, input) {
      const project = await authorizeProject(deps.policy, actor, await projectOf(projectId), 'group.manage');
      if (!project.ok) return project;
      const problem = groupProblem(input, await deps.roles(projectId));
      if (problem) return err(invalid(problem));
      const now = deps.now();
      const group: Group = {
        id: newId(),
        projectId,
        name: input.name.trim(),
        members: [...input.members],
        hostRole: input.hostRole ?? null,
        speakingStrategy: input.speakingStrategy ?? 'host',
        limits: effectiveGroupLimits(input.limits),
        held: [],
        needsUser: false,
        createdBy: actor.user.id,
        createdAt: now,
        updatedAt: now
      };
      await deps.groups.saveGroup(group);
      await system(group, null, `${actor.user.displayName || actor.user.email} 建了群，成员 ${group.members.map((m) => `@${m}`).join('、')}${group.hostRole ? `，主持人 @${group.hostRole}` : '，没有主持人'}`);
      return ok(group);
    },

    async update(actor, groupId, input) {
      const found = await authorize(actor, await deps.groups.group(groupId), 'group.manage');
      if (!found.ok) return found;
      const problem = groupProblem(input, await deps.roles(found.value.group.projectId));
      if (problem) return err(invalid(problem));
      return run(groupId, async () => {
        const group = (await deps.groups.group(groupId))!;
        const next = await saveGroup(group, {
          name: input.name.trim(),
          members: [...input.members],
          hostRole: input.hostRole ?? null,
          speakingStrategy: input.speakingStrategy ?? group.speakingStrategy,
          limits: effectiveGroupLimits(input.limits ?? group.limits)
        });
        await system(next, null, `${actor.user.displayName || actor.user.email} 改了群设置`);
        return ok(next);
      });
    },

    async view(actor, groupId) {
      const found = await authorize(actor, await deps.groups.group(groupId), 'project.read');
      if (!found.ok) return found;
      const sessions = [];
      for (const s of await deps.groups.sessionsOf(groupId)) {
        const session = await deps.sessions.byId(s.sessionId);
        sessions.push({ ...s, status: session ? (isBusy(session) ? 'busy' : session.status) : 'missing' });
      }
      const canManage = (await authorizeProject(deps.policy, actor, found.value.project, 'group.manage')).ok;
      return ok({
        group: found.value.group,
        sessions,
        running: await deps.groups.runningThreads(groupId),
        canManage,
        typing: await typingOf(groupId)
      });
    },

    async unread(actor) {
      const groups: { groupId: string; projectId: string; count: number }[] = [];
      for (const project of await deps.projects.list()) {
        if (!(await authorizeProject(deps.policy, actor, project, 'project.read')).ok) continue;
        for (const group of await deps.groups.groupsOf(project.id)) {
          const count = await deps.groups.unreadCount(group.id, actor.user.id);
          if (count > 0) groups.push({ groupId: group.id, projectId: project.id, count });
        }
      }
      return ok({ total: groups.reduce((n, g) => n + g.count, 0), groups });
    },

    async markRead(actor, groupId, seq) {
      const found = await authorize(actor, await deps.groups.group(groupId), 'project.read');
      if (!found.ok) return found;
      const latest = await deps.groups.latestSeq(groupId);
      const upTo = seq === undefined ? latest : Math.min(Math.max(0, Math.floor(seq)), latest);
      await deps.groups.markRead(groupId, actor.user.id, upTo);
      return ok({ seq: upTo });
    },

    async posts(actor, groupId, afterSeq, limit) {
      const found = await authorize(actor, await deps.groups.group(groupId), 'project.read');
      if (!found.ok) return found;
      return ok(await withReactions(groupId, await deps.groups.posts(groupId, afterSeq, Math.min(Math.max(limit, 1), 200))));
    },

    async chains(actor, groupId, limit) {
      const found = await authorize(actor, await deps.groups.group(groupId), 'project.read');
      if (!found.ok) return found;
      const threads = await deps.groups.threads(groupId, Math.min(Math.max(limit, 1), 50));
      const out: ChainView[] = [];
      for (const thread of threads) out.push({ thread, deliveries: await deps.groups.deliveries(thread.id) });
      return ok(out);
    },

    async postReceipt(actor, groupId, clientMessageId) {
      if (!validClientMessageId(clientMessageId)) return err(invalid('clientMessageId 格式不对'));
      const found = await authorize(actor, await deps.groups.group(groupId), 'group.post');
      if (!found.ok) return found;
      const post = await deps.groups.clientPost(groupId, actor.user.id, clientMessageId);
      return ok({ postId: post?.id ?? null });
    },

    async post(actor, groupId, body, clientMessageId) {
      const text = typeof body === 'string' ? body.trim() : '';
      if (!text) return err(invalid('消息不能为空'));
      if (text.length > MAX_POST_CHARS) return err(invalid(`消息太长（最多 ${MAX_POST_CHARS} 字符）`));
      if (clientMessageId !== undefined && !validClientMessageId(clientMessageId)) return err(invalid('clientMessageId 格式不对'));
      const found = await authorize(actor, await deps.groups.group(groupId), 'group.post');
      if (!found.ok) return found;
      return run(groupId, async (pending) => {
        const current = await authorize(actor, await deps.groups.group(groupId), 'group.post');
        if (!current.ok) return current;
        let group = current.value.group;
        const me: PostAuthor = { kind: 'user', id: actor.user.id, name: actor.user.displayName || actor.user.email };

        // Admission precedes every group mutation and cascade. A replay never runs them again.
        let admitted: GroupPost | null = null;
        if (clientMessageId !== undefined) {
          const mentions = parseMentions(text, group.members);
          const result = await deps.groups.admitClientPost({ id: newId(), groupId, threadId: null, round: 0, author: me, body: text, mentions: mentions.members, needsUser: false, createdAt: deps.now() }, actor.user.id, clientMessageId, body);
          if (!result.created) {
            if (result.requestBody !== body) return err(conflict('同一 clientMessageId 对应不同消息'));
            return ok(await withReactionOf(groupId, result.post));
          }
          admitted = result.post;
        }

        // 「停止 @x」：只暂停点名的成员，不开新对话
        const stopped = parseStopCommand(text, group.members);
        if (stopped) {
          const post = admitted ?? await append(group, null, 0, me, text);
          group = await saveGroup(group, { held: [...new Set([...group.held, ...stopped])], needsUser: false });
          for (const thread of await deps.groups.runningThreads(groupId)) {
            for (const d of await deps.groups.deliveries(thread.id)) {
              if (stopped.includes(d.role) && isDeliveryOpen(d)) {
                await settle(d, 'canceled', null);
                if (d.status === 'delivered' && d.sessionId) await deps.interrupt?.(d.sessionId);
                if (d.purpose === 'host') await end(group, thread, 'stopped', null);
                else await closeRound(group, thread.id, d.round, pending);
              }
            }
          }
          await interruptBusy(groupId, stopped);
          await system(group, null, `已暂停 ${stopped.map((s) => `@${s}`).join('、')}，你下次发言时恢复`);
          return ok(await withReactionOf(groupId, post));
        }

        // 人说话了：解除暂停、清掉「需要你」
        group = await saveGroup(group, { held: [], needsUser: false });
        const now = deps.now();
        const root = admitted ?? await append(group, null, 0, me, text);
        let thread: GroupThread = { id: newId(), groupId, rootPostId: root.id, status: 'running', round: 0, messages: 0, createdAt: now, updatedAt: now };
        await deps.groups.saveThread(thread);
        const mentions = parseMentions(text, group.members);
        const trigger = { author: me.name, body: text, seq: root.seq, postId: root.id };
        if (mentions.outsiders.length > 0) {
          const botNames = (await deps.roles(group.projectId)).map((r) => r.name);
          const known = mentions.outsiders.filter((o) => botNames.includes(o));
          const unknown = mentions.outsiders.filter((o) => !botNames.includes(o));
          if (known.length > 0) await system(group, thread, `${known.map((o) => `@${o}`).join('、')} 不在这个群里，只能 @ 群成员：有管理权限的人可以点「加入群组」把它加进来，然后再发一次`);
          if (unknown.length > 0) await system(group, thread, `${unknown.map((o) => `@${o}`).join('、')} 不在这个群里，也不是这个项目的 bot`);
          // 有 @ 的消息不经过主持人：只 @ 了群外的人就停在这里，不派生、不重放
          if (mentions.members.length === 0) {
            await end(group, thread, 'done', null);
            return ok(await withReactionOf(groupId, root));
          }
        }

        if (mentions.members.length > 0) {
          thread = await saveThread(thread, { round: 1 });
          const n = await schedule(group, thread, 1, 'member', mentions.members, trigger, pending);
          if (n === 0) await end(group, thread, 'done', '点名的成员都起不来');
          return ok(await withReactionOf(groupId, root));
        }

        if (group.speakingStrategy === 'volunteer') {
          thread = await saveThread(thread, { round: 1 });
          const n = await schedule(group, thread, 1, 'bid', group.members, trigger, pending);
          if (n === 0) await end(group, thread, 'done', '没有可以接话的成员');
          return ok(await withReactionOf(groupId, root));
        }

        // 主持人：没配 / 限流 → 只记录不分派
        if (!group.hostRole || !group.members.includes(group.hostRole)) {
          await end(group, thread, 'fallback', `${HOST_UNAVAILABLE_LINE}（没有设置主持人，@ 成员可以直接叫人）`);
          return ok(await withReactionOf(groupId, root));
        }
        const recent = (await deps.groups.threads(groupId, HOST_PER_MINUTE + 5)).filter((t) => t.id !== thread.id && t.createdAt > now - 60_000 && t.status !== 'rate_limited');
        if (recent.length >= HOST_PER_MINUTE) {
          await end(group, thread, 'rate_limited', `这一分钟消息太多（上限 ${HOST_PER_MINUTE} 条），只记录不分派`);
          return ok(await withReactionOf(groupId, root));
        }
        const n = await schedule(group, thread, 0, 'host', [group.hostRole], trigger, pending);
        if (n === 0) await end(group, thread, 'fallback', HOST_UNAVAILABLE_LINE);
        return ok(await withReactionOf(groupId, root));
      });
    },

    async postExternal(input) {
      const groupId = input.groupId;
      const externalId = String(input.externalId ?? '').trim();
      if (!externalId) return err(invalid('外部消息要带 externalId'));
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (!text) return err(invalid('消息不能为空'));
      if (text.length > MAX_POST_CHARS) return err(invalid(`消息太长（最多 ${MAX_POST_CHARS} 字符）`));
      // 用 binding 创建者鉴权：人还在这个项目上、还有 group.post，才允许外部消息进群。
      const found = await authorize(input.actor, await deps.groups.group(groupId), 'group.post');
      if (!found.ok) return found;
      return run(groupId, async (pending) => {
        const existing = await deps.groups.postByExternalId(groupId, externalId);
        if (existing) {
          // 崩溃窗口：帖已经落库、调度还没来得及跑（进程死在两步之间）。
          // 线程还在 running 且一条投递都没有 ⇒ 补一次，别让群里只挂一条没人接的话。
          const group = (await deps.groups.group(groupId))!;
          const thread = existing.threadId ? await deps.groups.thread(existing.threadId) : null;
          if (thread && thread.status === 'running' && (await deps.groups.deliveries(thread.id)).length === 0) {
            const trigger = {
              author: existing.author.kind === 'external' ? existing.author.name : '',
              body: existing.body,
              seq: existing.seq,
              postId: existing.id,
              external: true
            };
            // 轮次沿用线程当前轮（崩溃前已写进 thread）：volunteer 首次创建是 round=1，
            // 这里用 thread.round 而不是 +1，避免同一轮在两个不同编号上调度。
            // 补收尾前再确认一次：这条线程仍是刚建的空线程（没有投递、没有消息），
            // 否则可能是别的进程/上一轮正在推进，提前 end 会把活着的对话收掉。
            const stillFresh = async (): Promise<boolean> =>
              thread.messages === 0 && (await deps.groups.deliveries(thread.id)).length === 0;
            if (group.speakingStrategy === 'volunteer') {
              const n = group.members.length > 0
                ? await schedule(group, thread, thread.round, 'bid', group.members, trigger, pending, '', input.actor)
                : 0;
              // 与首次创建一致：没人接就收尾，不能把线程永久留在 running。
              if (n === 0 && (await stillFresh())) await end(group, thread, 'done', '没有可以接话的成员');
            } else if (group.hostRole && group.members.includes(group.hostRole)) {
              const n = await schedule(group, thread, thread.round, 'host', [group.hostRole], trigger, pending, '', input.actor);
              if (n === 0 && (await stillFresh())) await end(group, thread, 'fallback', HOST_UNAVAILABLE_LINE);
            } else if (await stillFresh()) {
              await end(group, thread, 'fallback', `${HOST_UNAVAILABLE_LINE}（没有设置主持人，@ 成员可以直接叫人）`);
            }
          }
          return ok({ post: existing, created: false });
        }
        const group = (await deps.groups.group(groupId))!;
        const authorName = String(input.author ?? '').trim().slice(0, 80) || '外部渠道';
        const me: PostAuthor = { kind: 'external', name: authorName };
        const now = deps.now();
        // 外部作者不冒充人：不动 held / needsUser；mentions 留空，@all 不会扩成全体成员。
        const prior = input.threadId ? await deps.groups.thread(input.threadId) : null;
        const target = prior && prior.groupId === groupId && prior.status === 'running' ? prior : null;
        if (target) {
          // 接到已有对话：只落帖补充上下文，不另起一轮（下一轮调度由主持人/成员正常推进）。
          const post = await deps.groups.appendPost({
            id: newId(), groupId, threadId: target.id, round: target.round, author: me, body: text, mentions: [], needsUser: false, createdAt: now, externalId
          });
          return ok({ post, created: true });
        }
        const threadId = newId();
        const root = await deps.groups.appendPost({
          id: newId(), groupId, threadId, round: 0, author: me, body: text, mentions: [], needsUser: false, createdAt: now, externalId
        });
        let thread: GroupThread = { id: threadId, groupId, rootPostId: root.id, status: 'running', round: 0, messages: 0, createdAt: now, updatedAt: now };
        await deps.groups.saveThread(thread);
        const trigger = { author: authorName, body: text, seq: root.seq, postId: root.id, external: true };
        if (group.speakingStrategy === 'volunteer') {
          thread = await saveThread(thread, { round: 1 });
          const n = await schedule(group, thread, 1, 'bid', group.members, trigger, pending, '', input.actor);
          if (n === 0) await end(group, thread, 'done', '没有可以接话的成员');
          return ok({ post: root, created: true });
        }
        if (!group.hostRole || !group.members.includes(group.hostRole)) {
          await end(group, thread, 'fallback', `${HOST_UNAVAILABLE_LINE}（没有设置主持人，@ 成员可以直接叫人）`);
          return ok({ post: root, created: true });
        }
        // 外部入站有自己的每分钟额度（连接器层），这里不再叠加 HOST_PER_MINUTE。
        const n = await schedule(group, thread, 0, 'host', [group.hostRole], trigger, pending, '', input.actor);
        if (n === 0) await end(group, thread, 'fallback', HOST_UNAVAILABLE_LINE);
        return ok({ post: root, created: true });
      });
    },

    async react(actor, groupId, postId, emoji) {
      return pickReaction(actor, groupId, postId, emoji);
    },

    /** 撤掉我在这一条上的某个表情（null = 全撤）。 */
    async unreact(actor, groupId, postId, emoji) {
      return pickReaction(actor, groupId, postId, emoji, 'remove');
    },

    async typing(groupId) {
      return typingOf(groupId);
    },

    async stop(actor, groupId) {
      const found = await authorize(actor, await deps.groups.group(groupId), 'group.post');
      if (!found.ok) return found;
      return run(groupId, async () => {
        let group = (await deps.groups.group(groupId))!;
        group = await saveGroup(group, { held: ['*'] });
        let canceled = 0;
        const hit = new Set<SessionId>();
        for (const thread of await deps.groups.runningThreads(groupId)) {
          for (const d of await deps.groups.deliveries(thread.id)) {
            if (!isDeliveryOpen(d)) continue;
            await settle(d, 'canceled', null);
            canceled++;
            if (d.status === 'delivered' && d.sessionId) {
              await deps.interrupt?.(d.sessionId);
              hit.add(d.sessionId);
            }
          }
          await saveThread(thread, { status: 'stopped' });
        }
        // 硬停：群里的常驻会话是群专用的，还在跑的（比如成员顺手发起的追问轮）也一起打断
        const interrupted = hit.size + (await interruptBusy(groupId, null, hit));
        await system(group, null, `${actor.user.displayName || actor.user.email} 按了停止${canceled ? `，取消了 ${canceled} 个待办` : ''}${interrupted ? `，打断了 ${interrupted} 个正在跑的会话` : ''}；成员暂停到你再次发言`);
        return ok(group);
      });
    },

    async addMember(actor, groupId, bot) {
      return chat.addMembers(actor, groupId, [String(bot ?? '')]);
    },

    async addMembers(actor, groupId, bots) {
      const found = await authorize(actor, await deps.groups.group(groupId), 'group.manage');
      if (!found.ok) return found;
      const names = [...new Set(bots.map((b) => String(b ?? '')))];
      if (names.length === 0) return err(invalid('至少选一个 bot'));
      const known = new Set((await deps.roles(found.value.group.projectId)).map((r) => r.name));
      const unknown = names.find((n) => !known.has(n));
      if (unknown !== undefined) return err(invalid(`项目里没有 bot ${unknown}`));
      return run(groupId, async () => {
        const group = (await deps.groups.group(groupId))!;
        const fresh = names.filter((n) => !group.members.includes(n));
        if (fresh.length === 0) return err(invalid(names.length === 1 ? `@${names[0]} 已经在群里` : '选的 bot 都已经在群里'));
        const members = [...group.members, ...fresh];
        const problem = groupProblem({ name: group.name, members, hostRole: group.hostRole, speakingStrategy: group.speakingStrategy, limits: group.limits }, await deps.roles(group.projectId));
        if (problem) return err(invalid(problem));
        const next = await saveGroup(group, { members });
        await system(next, null, `${actor.user.displayName || actor.user.email} 把 ${fresh.map((n) => `@${n}`).join('、')} 加进了群，现在可以 @ 它了`);
        return ok(next);
      });
    },

    async removeMember(actor, groupId, bot) {
      const found = await authorize(actor, await deps.groups.group(groupId), 'group.manage');
      if (!found.ok) return found;
      const name = String(bot ?? '');
      return run(groupId, async () => {
        const group = (await deps.groups.group(groupId))!;
        if (!group.members.includes(name)) return err(notFound(`@${name} 不在群里`));
        if (group.hostRole === name) return err(invalid(`@${name} 是主持人，先在群设置里换主持人`));
        if (group.members.length <= 1) return err(invalid('群里至少要留一个成员'));
        const next = await saveGroup(group, { members: group.members.filter((m) => m !== name), held: group.held.filter((h) => h !== name) });
        await interruptBusy(groupId, [name]);
        await system(next, null, `${actor.user.displayName || actor.user.email} 把 @${name} 移出了群`);
        return ok(next);
      });
    },

    async groupsWith(projectId, bot) {
      return (await deps.groups.groupsOf(projectId)).filter((g) => g.members.includes(bot) || g.hostRole === bot);
    },

    async detachAgent(actor, projectId, bot) {
      const affected = await chat.groupsWith(projectId, bot);
      for (const g of affected) {
        await run(g.id, async () => {
          const group = (await deps.groups.group(g.id))!;
          const next = await saveGroup(group, {
            members: group.members.filter((m) => m !== bot),
            held: group.held.filter((h) => h !== bot),
            hostRole: group.hostRole === bot ? null : group.hostRole
          });
          await interruptBusy(g.id, [bot]);
          await system(next, null, `${actor.user.displayName || actor.user.email} 删除了 bot @${bot}，已移出群${group.hostRole === bot ? '；群里暂时没有主持人' : ''}`);
        });
      }
      return affected;
    },

    async dispatch(sessionId, input) {
      const member = await deps.groups.memberOfSession(sessionId);
      if (!member) return err(forbidden('这条会话不在任何群里'));
      return run(member.groupId, async (pending) => {
        const d = (await deps.groups.deliveredTo(sessionId)).find((x) => x.purpose === 'host');
        if (!d) return err(invalid('你现在没有要分派的群消息'));
        const group = await deps.groups.group(d.groupId);
        const thread = await deps.groups.thread(d.threadId);
        if (!group || !thread || thread.status !== 'running') return err(invalid('这段对话已经结束'));
        const decision = validateDispatch(input, group.members, d.role);
        if (decision.kind === 'invalid') return err(invalid(decision.reason));
        await applyHost(group, thread, d, decision, pending);
        return ok(decision.kind === 'assign' ? { assignees: decision.assignees } : { declined: true as const });
      });
    },

    async turnEnded(sessionId, outcome, reason) {
      const member = await deps.groups.memberOfSession(sessionId);
      if (!member) return;
      await run(member.groupId, async (pending) => {
        pending.add(sessionId);
        const open = await deps.groups.deliveredTo(sessionId);
        if (open.length === 0) return;
        const text = await lastTurnText(sessionId);
        for (const d of open) {
          // 回合失败/中断且没留下任何文字：不装作「没有要补充的」，把原因放进群里。
          if (outcome !== undefined && outcome !== 'done' && isSilent(text)) {
            const group = await deps.groups.group(d.groupId);
            const thread = await deps.groups.thread(d.threadId);
            if (!group || !thread) return;
            const line = `${outcome === 'failed' ? '没能回复' : '这一轮被中断了'}：${summary(reason ?? '运行时没有给出原因')}`;
            await settle(d, 'failed', line);
            if (d.purpose === 'host') await end(group, thread, 'fallback', `${HOST_UNAVAILABLE_LINE}（${summary(reason ?? '运行时没有给出原因')}）`);
            else await end(await saveGroup(group, { needsUser: true }), thread, 'stopped', `@${d.role} ${line}`);
            continue;
          }
          await handleResult(d, text, pending);
        }
      });
    },

    async postSystem(groupId, body) {
      const text = (body ?? '').trim();
      if (text === '') return;
      await run(groupId, async () => {
        const group = await deps.groups.group(groupId);
        if (!group) return;
        await system(group, null, text.slice(0, MAX_POST_CHARS));
      });
    },

    async sweep() {
      const now = deps.now();
      let n = 0;
      for (const d of await deps.groups.openBefore(now - HOST_TIMEOUT_MS)) {
        const timeout = d.purpose === 'host' ? HOST_TIMEOUT_MS : MEMBER_TIMEOUT_MS;
        if (d.createdAt > now - timeout) continue;
        // 还在动就不算超时：慢模型常在两分钟之后才调 group_dispatch，
        // 只要会话还在出事件（updatedAt 在走），就应该让它把这一轮走完。
        const session = d.sessionId === null ? null : await deps.sessions.byId(d.sessionId);
        if (session && session.updatedAt > now - timeout) continue;
        n++;
        await run(d.groupId, async (pending) => {
          const current = (await deps.groups.deliveries(d.threadId)).find((x) => x.id === d.id);
          const group = await deps.groups.group(d.groupId);
          const thread = await deps.groups.thread(d.threadId);
          if (!current || !isDeliveryOpen(current) || !group || !thread) return;
          if (thread.status !== 'running') {
            await settle(current, 'canceled', null);
            return;
          }
          // 判超时就先打断：不然慢模型可能在群回合结束后才吐出文本，
          // 结果既进不了群（回合已不是 running），又白跑一轮。
          if (d.sessionId) await deps.interrupt?.(d.sessionId).catch(() => undefined);
          await failed(group, thread, current, d.purpose === 'host' ? `${Math.round(HOST_TIMEOUT_MS / 60_000)} 分钟没有动静` : '超时没回', pending);
        });
      }
      return n;
    },

    memberOf: (sessionId) => deps.groups.memberOfSession(sessionId)
  };
  return chat;
}
