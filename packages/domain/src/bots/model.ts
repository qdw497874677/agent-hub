/**
 * Bot v2（ADR 0040）：Bot 是有主人的常驻协调者。
 * 这里只放形状与常量；读写端口在 ports.ts，规则在各自的纯函数文件里。
 */

/** 环境开关名：没开时 v2 的路由、注入和工具都不挂。 */
export const BOTS_V2_FLAG = 'AGENT_HUB_BOTS_V2';

export const BOT_PERMISSION_MODES = ['ask', 'accept_edits', 'auto', 'full'] as const;
export type BotPermissionMode = (typeof BOT_PERMISSION_MODES)[number];

/** 与旧 bot 的色板一致（PERSISTENT_AGENT_COLORS），迁移不丢颜色。 */
export const BOT_AVATAR_COLORS = ['amber', 'sage', 'sky', 'rose', 'olive', 'slate'] as const;
export type BotAvatarColor = (typeof BOT_AVATAR_COLORS)[number];

export interface BotAvatar {
  readonly color: BotAvatarColor;
  /** 头像上的字；空 = 显示名首字。 */
  readonly char?: string;
}

export interface BotLaunch {
  readonly model?: string;
  readonly options?: Readonly<Record<string, string | boolean>>;
}

export interface BotNotifications {
  readonly needsYou: boolean;
  readonly done: boolean;
  readonly failed: boolean;
}

export interface BotRoutineSetting {
  readonly on: boolean;
  /** look around：'every-4h' | 'twice-daily' | 'mornings'；tidy up：'night' | 'week'。 */
  readonly every: string;
  /** 巡视：主人想让它重点看的（可选，≤300 字）。 */
  readonly focus?: string;
  /** 巡视：只在工作日跑（默认 true）。 */
  readonly weekdaysOnly?: boolean;
}

export interface BotSettings {
  readonly itemsStaleDays: 3 | 5 | 7 | 14 | null;
  readonly notifications: BotNotifications;
  readonly lookAround: BotRoutineSetting;
  readonly tidyUp: BotRoutineSetting;
  /** IANA 时区：墙钟定时、例行时段按它算；不填 = Asia/Shanghai。 */
  readonly timeZone?: string;
}

export const DEFAULT_BOT_SETTINGS: BotSettings = {
  itemsStaleDays: 5,
  notifications: { needsYou: true, done: true, failed: true },
  lookAround: { on: false, every: 'every-4h' },
  tidyUp: { on: false, every: 'night' }
};

/**
 * v2 档案：挂在旧 `bots` 行上（同一个 id、team、@id），不改旧行的 doc。
 * 旧路径读 doc，新路径读档案；flag 关掉时旧路径完全照旧。
 */
export interface BotProfile {
  readonly botId: string;
  readonly teamId: string;
  /** @id：建好不改（= 旧 bots.name）。 */
  readonly handle: string;
  readonly displayName: string;
  readonly avatar: BotAvatar;
  /** 代表谁干活：权限按主人当前权限实时算。 */
  readonly ownerUserId: string;
  readonly runtime: string;
  readonly launch: BotLaunch;
  /** null = 继承会话默认；名单里有别人时实际生效的是 'ask'（见 effectivePermission）。 */
  readonly permissionMode: BotPermissionMode | null;
  /** 家：一个授权项目里的长期工作目录（它所在的 Worker 就是家所在的机器）。 */
  readonly homeProjectId: string | null;
  readonly homeWorkdirId: string | null;
  readonly paused: boolean;
  /** 主人第一条消息处理完之前为 true。 */
  readonly firstRun: boolean;
  readonly settings: BotSettings;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type BotAskerKind = 'user' | 'channel';
export interface BotAsker {
  readonly botId: string;
  readonly kind: BotAskerKind;
  /** user：userId；channel：'<connector>:<workspace>:<externalUserId>'。 */
  readonly subject: string;
  readonly label: string;
  readonly addedBy: string;
  readonly addedAt: number;
}

export const SOUL_PATH = 'SOUL.md';
export const MEMORY_PATH = 'MEMORY.md';
export const BOT_DOC_MAX = 64_000;
export const MEMORY_LINE_MAX = 500;
export const MEMORY_INDEX_LINE_CAP = 200;

export interface BotDoc {
  readonly botId: string;
  /** 'SOUL.md' | 'MEMORY.md' | 'memory/<topic>.md' | 'memory/journal/<date>.md' */
  readonly path: string;
  readonly version: number;
  readonly body: string;
  /** 'owner:<uid>' | 'bot:<sessionId>' | 'migration' | 'user:<uid>' */
  readonly updatedBy: string;
  readonly updatedAt: number;
}

export const BOT_CHAT_KINDS = ['home', 'chat', 'thread', 'automation', 'group'] as const;
export type BotChatKind = (typeof BOT_CHAT_KINDS)[number];

export interface BotChat {
  readonly id: string;
  readonly botId: string;
  readonly kind: BotChatKind;
  readonly sessionId: string;
  /** home/chat：谁的对话；thread/automation/group：null。 */
  readonly askerUserId: string | null;
  readonly origin: string | null;
  readonly title: string | null;
  readonly archivedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 文档路径白名单：只允许这几种，挡住 `..`、绝对路径和怪字符。 */
export function isBotDocPath(path: string): boolean {
  if (path === SOUL_PATH || path === MEMORY_PATH) return true;
  return /^memory\/(?:journal\/)?[a-z0-9][a-z0-9._-]{0,60}\.md$/.test(path) && !path.includes('..');
}

/** 名单里有别人（主人之外）时，强制要审批。 */
export function effectivePermission(profile: Pick<BotProfile, 'permissionMode' | 'ownerUserId'>, askers: readonly Pick<BotAsker, 'kind' | 'subject'>[]): { mode: BotPermissionMode | null; locked: boolean } {
  const others = askers.some((a) => !(a.kind === 'user' && a.subject === profile.ownerUserId));
  return others ? { mode: 'ask', locked: true } : { mode: profile.permissionMode, locked: false };
}
