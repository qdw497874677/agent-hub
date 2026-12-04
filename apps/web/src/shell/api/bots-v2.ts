import type { JournalEntryDto } from '@agent-hub/contract';
import { call, post } from './http.ts';

/** Bot v2（ADR 0040）的接口：只在服务端开了 AGENT_HUB_BOTS_V2 时存在，`flag()` 404 = 没开。 */
export type BotV2Color = 'amber' | 'sage' | 'sky' | 'rose' | 'olive' | 'slate';
export type BotV2PermissionMode = 'ask' | 'accept_edits' | 'auto' | 'full';
export interface BotV2ChatRef { readonly id: string; readonly kind: string; readonly title: string | null; readonly updatedAt: number }
export interface BotV2ListItem {
  readonly botId: string; readonly handle: string; readonly displayName: string; readonly avatar: { color: BotV2Color; char?: string };
  readonly ownerUserId: string; readonly isOwner: boolean; readonly canAsk: boolean; readonly paused: boolean; readonly firstRun: boolean;
  readonly needsYou: number; readonly chats: readonly BotV2ChatRef[];
}
export interface BotV2Settings {
  readonly itemsStaleDays: 3 | 5 | 7 | 14 | null;
  readonly notifications: { needsYou: boolean; done: boolean; failed: boolean };
  readonly lookAround: { on: boolean; every: string };
  readonly tidyUp: { on: boolean; every: string };
  readonly timeZone?: string;
}
export interface BotV2View extends Omit<BotV2ListItem, 'needsYou' | 'chats'> {
  readonly teamId: string; readonly ownerName: string; readonly canManage: boolean;
  readonly runtime: string; readonly launch: { model?: string; options?: Record<string, string | boolean> };
  readonly permissionMode: BotV2PermissionMode | null; readonly permission: { mode: BotV2PermissionMode | null; locked: boolean }; readonly canApprove: boolean;
  readonly homeProjectId: string | null; readonly homeWorkdirId: string | null;
  readonly home: { ok: true; projectId: string; workspaceId: string; workerId: string; root: string } | { ok: false; reason: string };
  readonly askers: readonly { kind: 'user' | 'channel'; subject: string; label: string; addedAt: number }[];
  readonly grants: readonly { projectId: string; workspaceId: string | null }[];
  readonly docs: readonly { path: string; version: number; updatedAt: number; updatedBy: string }[];
  readonly settings: BotV2Settings;
}
export interface BotV2Doc { readonly path: string; readonly version: number; readonly body: string; readonly updatedBy: string; readonly updatedAt: number }
export interface BotV2Chat { readonly id: string; readonly botId: string; readonly kind: string; readonly sessionId: string; readonly askerUserId: string | null; readonly origin: string | null; readonly title: string | null; readonly archivedAt: number | null; readonly createdAt: number; readonly updatedAt: number }
export interface BotV2NeedsYou {
  readonly kind: 'asker-request' | 'item' | 'approval'; readonly botId: string; readonly handle: string; readonly id: string; readonly title: string; readonly text: string; readonly at: number;
  readonly item?: number; readonly choices?: readonly string[]; readonly chatId?: string | null; readonly sessionId?: string; readonly projectId?: string | null; readonly askedBy?: string | null;
}
export type BotV2ItemStatus = 'planned' | 'working' | 'waiting' | 'needs_you' | 'done' | 'canceled';
export interface BotV2Pr {
  readonly repo: string; readonly number: number; readonly url: string; readonly title: string | null; readonly state: 'open' | 'draft' | 'merged' | 'closed';
  readonly checks: 'passing' | 'failing' | 'pending' | null; readonly review: 'approved' | 'changes_requested' | 'review_required' | null; readonly checkedAt: number | null;
}
export interface BotV2Item {
  readonly prs?: readonly BotV2Pr[]; readonly assignee: string;
  readonly uid: string; readonly number: number; readonly title: string; readonly description: string | null; readonly doneMeans: string | null;
  readonly status: BotV2ItemStatus; readonly waitingOn: string | null; readonly question: string | null; readonly choices: readonly string[];
  readonly chatId: string | null; readonly stale: boolean; readonly snoozedUntil: number | null; readonly createdAt: number; readonly updatedAt: number;
}
export interface BotV2ItemDetail extends BotV2Item {
  readonly events: readonly { id: string; kind: string; actor: string; data: Record<string, unknown>; at: number }[];
  readonly links: readonly { kind: string; ref: string }[];
  readonly prs: readonly BotV2Pr[];
}
export interface BotV2Work {
  readonly id: string; readonly projectId: string; readonly taskId: string; readonly sessionId: string; readonly state: string; readonly prUrl: string | null;
  readonly report: string | null; readonly item: number | null; readonly sessionStatus: string | null; readonly updatedAt: number;
}
export interface BotV2Receipt { readonly chatId: string; readonly receipt: { sessionId: string; requestId: string; seq: number; turn: number; deliveryId: string } }
export interface BotV2BotTemplate { id: string; name: string; description: string; displayName: string; handle: string; color: BotV2Color; purpose: string; automations: string[] }
export interface BotV2CreateInput { handle: string; displayName: string; color?: BotV2Color; purpose?: string; runtime: string; model?: string; homeProjectId: string; homeWorkdirId?: string | null; template?: string }
export type BotV2Patch = Partial<{ displayName: string; color: BotV2Color; runtime: string; model: string | null; permissionMode: BotV2PermissionMode | null; paused: boolean; settings: Partial<BotV2Settings>; homeProjectId: string; homeWorkdirId: string | null; firstRun: false }>;

export type BotV2ReplyMode = { kind: 'bot'; botId: string } | { kind: 'all' } | { kind: 'mentions' };
export interface BotV2Group {
  readonly id: string; readonly name: string; readonly members: readonly string[]; readonly replyMode: BotV2ReplyMode; readonly room: number; readonly held: string | null;
  readonly limits: { maxRounds: number; maxMessages: number }; readonly createdBy: string; readonly updatedAt: number;
  readonly memberViews: readonly { botId: string; handle: string; displayName: string; avatar: { color: BotV2Color } }[];
}
export interface BotV2GroupPost { readonly id: string; readonly author: string; readonly authorName: string; readonly text: string; readonly depth: number; readonly at: number }
const g = (id: string) => `/api/v2/groups/${encodeURIComponent(id)}`;
export const botGroupsV2Api = {
  list: () => call<BotV2Group[]>('/api/v2/groups'),
  get: (id: string) => call<BotV2Group>(g(id)),
  create: (input: { name: string; members: string[]; replyMode: BotV2ReplyMode }) => post<BotV2Group>('/api/v2/groups', input),
  patch: (id: string, patch: { name?: string; replyMode?: BotV2ReplyMode; addMembers?: string[]; removeMembers?: string[]; resume?: boolean; newRoom?: boolean }) =>
    call<BotV2Group>(g(id), { method: 'PATCH', body: JSON.stringify(patch) }),
  remove: (id: string) => call<{ removed: string }>(g(id), { method: 'DELETE' }),
  posts: (id: string) => call<{ room: number; held: string | null; posts: BotV2GroupPost[] }>(`${g(id)}/posts`),
  send: (id: string, requestId: string, text: string) => post<{ woken: string[] }>(`${g(id)}/posts`, { requestId, text })
};
const b = (id: string) => `/api/v2/bots/${encodeURIComponent(id)}`;
export const botsV2Api = {
  flag: () => call<{ enabled: boolean }>('/api/v2/bots/flag', undefined, undefined, () => false),
  list: () => call<BotV2ListItem[]>('/api/v2/bots'),
  get: (id: string) => call<BotV2View>(b(id)),
  create: (input: BotV2CreateInput) => post<BotV2View>('/api/v2/bots', input),
  patch: (id: string, patch: BotV2Patch) => call<BotV2View>(b(id), { method: 'PATCH', body: JSON.stringify(patch) }),
  remove: (id: string) => call<{ removed: string }>(b(id), { method: 'DELETE' }),
  doc: (id: string, path: string) => call<BotV2Doc>(`${b(id)}/docs?path=${encodeURIComponent(path)}`),
  saveDoc: (id: string, path: string, body: string, version: number) =>
    call<BotV2Doc>(`${b(id)}/docs?path=${encodeURIComponent(path)}`, { method: 'PUT', body: JSON.stringify({ body }), headers: { 'if-match': String(version) } }),
  history: (id: string, path: string) => call<BotV2Doc[]>(`${b(id)}/docs/history?path=${encodeURIComponent(path)}`),
  restore: (id: string, path: string, version: number) => post<BotV2Doc>(`${b(id)}/docs/restore`, { path, version }),
  addAsker: (id: string, subject: string, kind: 'user' | 'channel' = 'user', label?: string) => post<unknown>(`${b(id)}/askers`, { kind, subject, ...(label ? { label } : {}) }),
  removeAsker: (id: string, kind: string, subject: string) => call<unknown>(`${b(id)}/askers/${kind}/${encodeURIComponent(subject)}`, { method: 'DELETE' }),
  resolveRequest: (id: string, requestId: string, approve: boolean) => post<unknown>(`${b(id)}/asker-requests/${encodeURIComponent(requestId)}`, { approve }),
  chats: (id: string) => call<BotV2Chat[]>(`${b(id)}/chats`),
  newHome: (id: string) => post<{ archived: string | null }>(`${b(id)}/chats`, { kind: 'home', fresh: true }),
  events: (id: string, chatId: string, after: number) => call<{ chat: BotV2Chat; entries: JournalEntryDto[] }>(`${b(id)}/chats/${encodeURIComponent(chatId)}/events?after=${after}`),
  send: (id: string, requestId: string, text: string) => post<BotV2Receipt>(`${b(id)}/messages`, { requestId, text }),
  needsYou: () => call<BotV2NeedsYou[]>('/api/v2/needs-you'),
  items: (id: string, status: 'open' | 'all' = 'open') => call<BotV2Item[]>(`${b(id)}/items?status=${status}`),
  item: (id: string, n: number) => call<BotV2ItemDetail>(`${b(id)}/items/${n}`),
  updateItem: (id: string, n: number, patch: { status?: BotV2ItemStatus; answer?: string; snoozeDays?: number; accept?: boolean }) =>
    call<BotV2ItemDetail>(`${b(id)}/items/${n}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  commentItem: (id: string, n: number, text: string) => post<BotV2ItemDetail>(`${b(id)}/items/${n}/comments`, { text }),
  work: (id: string) => call<BotV2Work[]>(`${b(id)}/work`),
  automations: (id: string) => call<BotV2Automation[]>(`${b(id)}/automations`),
  createAutomation: (id: string, input: BotV2AutomationInput) => post<BotV2Automation>(`${b(id)}/automations`, input),
  patchAutomation: (id: string, aid: string, patch: Partial<BotV2AutomationInput>) => call<BotV2Automation>(`${b(id)}/automations/${encodeURIComponent(aid)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  removeAutomation: (id: string, aid: string) => call<{ removed: string }>(`${b(id)}/automations/${encodeURIComponent(aid)}`, { method: 'DELETE' }),
  channels: (id: string) => call<BotV2Channel[]>(`${b(id)}/channels`),
  channelSources: () => call<{ id: string; label?: string; kinds: string[] }[]>('/api/v2/channel-sources'),
  createChannel: (id: string, input: { connector: string; kind: string; name: string; params?: Record<string, string> }) => post<BotV2Channel>(`${b(id)}/channels`, input),
  removeChannel: (id: string, cid: string) => call<{ removed: string }>(`${b(id)}/channels/${encodeURIComponent(cid)}`, { method: 'DELETE' }),
  triggerOptions: (id: string) => call<BotV2TriggerOptions>(`${b(id)}/trigger-options`),
  automationHook: (id: string, aid: string, rotate = false) => post<{ path: string; key: string; header: string }>(`${b(id)}/automations/${encodeURIComponent(aid)}/hook`, { rotate }),
  runAutomation: (id: string, aid: string) => post<{ queued: true }>(`${b(id)}/automations/${encodeURIComponent(aid)}/run`, {}),
  automationTemplates: () => call<BotV2Template[]>('/api/v2/automation-templates'),
  botTemplates: () => call<BotV2BotTemplate[]>('/api/v2/bot-templates'),
  createFromTemplate: (id: string, templateId: string) => post<BotV2Automation>(`${b(id)}/automations/from-template`, { templateId }),
  routines: (id: string) => call<BotV2Routines>(`${b(id)}/routines`),
  setRoutine: (id: string, kind: string, patch: { on?: boolean; every?: string; focus?: string; weekdaysOnly?: boolean }) => call<BotV2Routines>(`${b(id)}/routines/${encodeURIComponent(kind)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  runRoutine: (id: string, kind: string) => post<{ runId: string }>(`${b(id)}/routines/${encodeURIComponent(kind)}/run`, {}),
  undoRoutine: (id: string, runId: string) => post<unknown>(`${b(id)}/routines/runs/${encodeURIComponent(runId)}/undo`, {})
};
export interface BotV2Template { readonly id: string; readonly name: string; readonly description: string }
export interface BotV2RoutineRun { readonly id: string; readonly at: number; readonly state: string; readonly summary: string; readonly undoVersion: number | null; readonly undone: boolean }
export interface BotV2Routine { readonly kind: 'look-around' | 'tidy'; readonly label: string; readonly on: boolean; readonly every: string; readonly focus: string; readonly weekdaysOnly: boolean; readonly timeZone: string; readonly everyOptions: readonly { id: string; label: string }[]; readonly runs: readonly BotV2RoutineRun[] }
export interface BotV2Routines { readonly model: string; readonly modelReady: boolean; readonly modelProblem: string | null; readonly routines: readonly BotV2Routine[] }
export interface BotV2Channel { readonly id: string; readonly connector: string; readonly kind: string; readonly name: string; readonly params: Record<string, unknown>; readonly enabled: boolean; readonly pausedReason: string | null; readonly createdAt: number }
export interface BotV2EventRule { source: 'github' | 'feishu' | 'fake' | 'webhook'; event: string; in?: string[]; textContains?: string; from?: string[] }
export type BotV2Trigger =
  | { kind: 'every'; everyMin: number }
  | { kind: 'schedule'; cron?: string; preset?: string; at?: string; weekday?: number }
  | { kind: 'event'; on: BotV2EventRule[] }
  | { kind: 'once'; at: number | null; on?: BotV2EventRule[] };
export interface BotV2AutomationInput { name: string; prompt: string; trigger: BotV2Trigger; runsIn?: string; resultsTo?: string; letBotReact?: boolean; item?: number; enabled?: boolean }
export interface BotV2TriggerOptions {
  readonly timeZone: string;
  readonly events: { readonly sources: readonly string[] };
  readonly runsIn: { readonly groups: readonly { id: string; name: string }[] };
}
export interface BotV2Automation {
  readonly id: string; readonly botId: string; readonly name: string; readonly prompt: string; readonly trigger: BotV2Trigger; readonly runsIn: string; readonly resultsTo: string;
  readonly letBotReact: boolean; readonly item: number | null; readonly timeZone: string; readonly hook: boolean;
  readonly enabled: boolean; readonly pausedReason: string | null; readonly nextRunAt: number | null; readonly summary: string;
  readonly runs: readonly { id: string; state: string; reason: string | null; sessionId: string | null; at: number }[];
}
