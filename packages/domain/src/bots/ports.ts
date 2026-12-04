import type { BotAsker, BotChat, BotChatKind, BotDoc, BotProfile } from './model.ts';

export type DocWrite = { ok: true; doc: BotDoc } | { ok: false; reason: 'conflict'; current: BotDoc | null };

export interface BotAskerRequest {
  readonly id: string;
  readonly botId: string;
  readonly userId: string;
  readonly label: string;
  readonly text: string;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
  readonly resolution: 'approved' | 'declined' | null;
}

/** Bot v2 的存储端口（实现：storage-sqlite/bots-v2）。 */
export interface BotsV2Repository {
  profile(botId: string): Promise<BotProfile | null>;
  profilesByTeam(teamId: string): Promise<readonly BotProfile[]>;
  profileByHandle(teamId: string, handle: string): Promise<BotProfile | null>;
  saveProfile(profile: BotProfile): Promise<void>;
  removeProfile(botId: string): Promise<void>;

  askers(botId: string): Promise<readonly BotAsker[]>;
  addAsker(asker: BotAsker): Promise<void>;
  removeAsker(botId: string, kind: BotAsker['kind'], subject: string): Promise<boolean>;

  /** 同一个人对同一个 Bot 只留一条未决申请。 */
  requestAsk(request: BotAskerRequest): Promise<BotAskerRequest>;
  askerRequests(botId: string, open: boolean): Promise<readonly BotAskerRequest[]>;
  askerRequest(id: string): Promise<BotAskerRequest | null>;
  resolveAskerRequest(id: string, resolution: 'approved' | 'declined', at: number): Promise<boolean>;

  doc(botId: string, path: string): Promise<BotDoc | null>;
  docs(botId: string): Promise<readonly BotDoc[]>;
  /** expectedVersion：null = 必须还不存在；undefined = 不检查。 */
  putDoc(botId: string, path: string, body: string, by: string, at: number, expectedVersion?: number | null): Promise<DocWrite>;
  docHistory(botId: string, path: string, limit: number): Promise<readonly BotDoc[]>;

  chat(id: string): Promise<BotChat | null>;
  chatBySession(sessionId: string): Promise<BotChat | null>;
  chats(botId: string, includeArchived: boolean): Promise<readonly BotChat[]>;
  /** 某个提问者当前的 Home Chat（未归档）。 */
  homeChat(botId: string, askerUserId: string): Promise<BotChat | null>;
  saveChat(chat: BotChat): Promise<void>;
  archiveChat(id: string, at: number): Promise<void>;
}

/** 一轮的来源：工具按它判断能不能写 SOUL / 记忆。 */
export interface BotTurn {
  readonly kind: BotChatKind;
  /** 这一轮是不是主人问的。 */
  readonly byOwner: boolean;
  readonly firstRun: boolean;
}

export const canUpdateSoul = (turn: BotTurn): boolean => turn.firstRun || (turn.byOwner && (turn.kind === 'home' || turn.kind === 'chat'));
/** 外部来源（线程、自动化）那一轮不写记忆，防注入。 */
export const canWriteMemory = (turn: BotTurn): boolean => turn.kind !== 'thread' && turn.kind !== 'automation';
export const canStartNewChat = (turn: BotTurn): boolean => turn.byOwner && turn.kind === 'home';
