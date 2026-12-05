import {
  DEFAULT_BOT_TIMEZONE,
  conflict, err, forbidden, invalid, isLookAroundOrigin, isRoutineKind, lookAroundAllows, lookAroundPrompt, lookAroundRefusal, LOOK_AROUND_FOCUS_MAX, looksSecret,
  MEMORY_PATH, newId, notFound, ok, providerUsableIn, routineDue, routineOrigin, ROUTINE_EVERY, ROUTINE_KINDS, ROUTINE_LABEL, ROUTINE_MODEL, ROUTINE_MODEL_ID,
  ROUTINE_MODEL_MISSING, ROUTINE_PROVIDER_SLUG, ROUTINE_SETTING_KEY, TIDY_SYSTEM_PROMPT, tidyResult,
  type BotChat, type BotDoc, type BotProfile, type BotRoutineSetting, type DomainError, type ModelProvider, type PreambleSource, type Principal, type ProviderRepository,
  type Result, type RoutineKind
} from '@agent-hub/domain';
import type { BotRoutinesStore } from '@agent-hub/storage-sqlite';
import { authHeaders, buildRequest, extractText } from '../model-distiller.ts';

type R<T> = Result<T, DomainError>;
const TIDY_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export interface RoutinesCore {
  profile(botId: string): Promise<BotProfile | null>;
  saveProfile(p: BotProfile): Promise<void>;
  managed(actor: Principal | null, botId: string): Promise<R<{ profile: BotProfile }>>;
  ownerOnly(actor: Principal | null, botId: string): Promise<R<{ profile: BotProfile }>>;
  ownerActive(profile: BotProfile): Promise<boolean>;
  chatBySession(sessionId: string): Promise<BotChat | null>;
  /** 某时刻之后这个 Bot 有没有新的对话（整理只在有新对话的夜里跑）。 */
  activeSince?(botId: string, since: number): Promise<boolean>;
  chatByOrigin(botId: string, kind: string, origin: string): Promise<BotChat | null>;
  doc(botId: string, path: string): Promise<BotDoc | null>;
  docHistory(botId: string, path: string, limit: number): Promise<readonly BotDoc[]>;
  putDoc(botId: string, path: string, body: string, by: string, at: number, expected?: number | null): Promise<{ ok: true; doc: BotDoc } | { ok: false }>;
  /** 投进巡视对话：没有就在家里用 `model` 开会话，首轮带 preamble。 */
  deliver(profile: BotProfile, target: { kind: BotChat['kind']; origin: string; title: string | null; askerUserId: string | null; model?: string },
    input: { authorUserId: string; author: { id: string; name: string }; promptActor: 'account' | 'system'; text: string; requestId: string; source: PreambleSource }): Promise<R<{ chatId: string; receipt: unknown }>>;
}

/**
 * P6：后台例行（ADR 0040）。巡视 = 只读工具的会话；整理记忆 = hub 直接调模型、不给工具、写成可撤销的新版本。
 * 两个都默认关，只用 hub 托管的 glm-5.3-flash；模型不可用就不跑，不回落。
 */
export function createBotRoutinesService(deps: { now(): number }, store: BotRoutinesStore, core: RoutinesCore,
  providers: Pick<ProviderRepository, 'bySlug' | 'revealKey' | 'addUsage'> | null, opts: { fetch?: typeof fetch; log?: (m: string) => void } = {}) {
  const now = () => deps.now();
  const log = opts.log ?? (() => undefined);
  const doFetch = opts.fetch ?? fetch;
  const settingOf = (p: BotProfile, kind: RoutineKind): BotRoutineSetting => p.settings[ROUTINE_SETTING_KEY[kind]];

  /** 模型能不能用：提供商在、启用、有密钥、有这个模型、作用域对得上 Bot 的团队。 */
  async function model(profile: BotProfile): Promise<{ provider: ModelProvider } | null> {
    const provider = providers ? await providers.bySlug(ROUTINE_PROVIDER_SLUG) : null;
    if (!provider || provider.scope === 'personal' || !provider.models.some((m) => m.id === ROUTINE_MODEL_ID)) return null;
    return providerUsableIn(provider, profile.teamId, null).ok ? { provider } : null;
  }

  async function view(profile: BotProfile) {
    const ready = !!(await model(profile));
    return {
      model: ROUTINE_MODEL, modelReady: ready, modelProblem: ready ? null : ROUTINE_MODEL_MISSING,
      routines: ROUTINE_KINDS.map((kind) => {
        const s = settingOf(profile, kind);
        return {
          kind, label: ROUTINE_LABEL[kind], on: s.on, every: s.every, focus: s.focus ?? '', weekdaysOnly: s.weekdaysOnly ?? true, timeZone: profile.settings.timeZone ?? DEFAULT_BOT_TIMEZONE,
          everyOptions: Object.entries(ROUTINE_EVERY[kind]).map(([id, o]) => ({ id, label: o.label })),
          runs: store.runs(profile.botId, kind, 5)
        };
      })
    };
  }

  const running = new Set<string>();
  async function run(profile: BotProfile, kind: RoutineKind): Promise<R<{ runId: string }>> {
    const key = `${profile.botId}:${kind}`;
    if (running.has(key)) return err(conflict('上一次还没跑完'));
    if (profile.paused) return err(conflict('Bot 已暂停'));
    if (!(await core.ownerActive(profile))) return err(forbidden('主人账号不可用'));
    const m = await model(profile);
    if (!m) return err(conflict(ROUTINE_MODEL_MISSING));
    const runId = `rt_${newId()}`;
    store.start({ id: runId, botId: profile.botId, kind, at: now() });
    running.add(key);
    const job = kind === 'look-around' ? lookAround(profile, runId) : tidy(profile, runId, m.provider);
    void job.catch((e: unknown) => store.finish(runId, 'failed', e instanceof Error ? e.message : String(e))).finally(() => running.delete(key));
    return ok({ runId });
  }

  async function lookAround(profile: BotProfile, runId: string) {
    const label = `例行 · ${ROUTINE_LABEL['look-around']}`;
    const out = await core.deliver(profile, { kind: 'automation', origin: routineOrigin('look-around'), title: ROUTINE_LABEL['look-around'], askerUserId: null, model: ROUTINE_MODEL }, {
      authorUserId: profile.ownerUserId, author: { id: routineOrigin('look-around'), name: label }, promptActor: 'system',
      text: lookAroundPrompt(settingOf(profile, 'look-around').focus ?? ''), requestId: `routine-la-${runId}`, source: { kind: 'automation', label }
    });
    if (!out.ok) { store.finish(runId, 'failed', out.error.message); return; }
    store.finish(runId, 'done', `已发到「${ROUTINE_LABEL['look-around']}」对话`);
    log(`Bot ${profile.handle} 巡视已发起（${runId}）`);
  }

  async function tidy(profile: BotProfile, runId: string, provider: ModelProvider) {
    const before = await core.doc(profile.botId, MEMORY_PATH);
    if (!before || !before.body.trim()) { store.finish(runId, 'skipped', '记忆是空的'); return; }
    if (looksSecret(before.body)) { store.finish(runId, 'skipped', '记忆里像有密钥，没送给模型'); return; }
    const apiKey = providers ? await providers.revealKey(provider.id) : null;
    if (!apiKey) { store.finish(runId, 'failed', ROUTINE_MODEL_MISSING); return; }
    const request = buildRequest(provider, ROUTINE_MODEL_ID, TIDY_SYSTEM_PROMPT, `MEMORY.md：\n${before.body}`);
    let raw = '';
    let failure: string | null = null;
    try {
      const response = await doFetch(request.url, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders(provider, apiKey) }, body: request.body, signal: AbortSignal.timeout(TIDY_TIMEOUT_MS) });
      raw = await response.text();
      if (!response.ok) failure = `上游 ${response.status}`;
      else if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) failure = '上游回复太大';
    } catch (e) {
      failure = e instanceof Error ? e.message.slice(0, 120) : '调用失败';
    }
    await providers?.addUsage(provider.id, { requests: 1, errors: failure ? 1 : 0, bytesIn: Buffer.byteLength(raw), bytesOut: Buffer.byteLength(request.body) }, now()).catch(() => undefined);
    if (failure) { store.finish(runId, 'failed', failure); return; }
    let text = '';
    try { text = extractText(provider, raw); } catch { store.finish(runId, 'failed', '上游回复不是 JSON'); return; }
    const checked = tidyResult(before.body, text);
    if (!checked.ok) { store.finish(runId, 'skipped', checked.reason); return; }
    const w = await core.putDoc(profile.botId, MEMORY_PATH, checked.body, `routine:tidy:${runId}`, now(), before.version);
    if (!w.ok) { store.finish(runId, 'skipped', '整理时记忆又被改了，这次不写'); return; }
    const n = (s: string) => s.trimEnd().split('\n').length;
    store.finish(runId, 'done', `整理了 MEMORY：${n(before.body)} 行 → ${n(checked.body)} 行`, before.version);
  }

  let ticking = false;
  return {
    async view(actor: Principal | null, botId: string) {
      const m = await core.managed(actor, botId);
      return m.ok ? ok(await view(m.value.profile)) : m;
    },
    async set(actor: Principal | null, botId: string, kind: string, input: { on?: boolean; every?: string; focus?: string; weekdaysOnly?: boolean }) {
      if (!isRoutineKind(kind)) return err(notFound('没有这个例行'));
      const m = await core.managed(actor, botId);
      if (!m.ok) return m;
      const profile = m.value.profile;
      const cur = settingOf(profile, kind);
      const every = input.every ?? cur.every;
      if (!ROUTINE_EVERY[kind][every]) return err(invalid('节奏不合法'));
      const focus = input.focus === undefined ? cur.focus : input.focus.trim();
      if (focus && focus.length > LOOK_AROUND_FOCUS_MAX) return err(invalid(`重点最多 ${LOOK_AROUND_FOCUS_MAX} 字`));
      if (focus && looksSecret(focus)) return err(invalid('看起来有密钥，不能保存'));
      const on = input.on ?? cur.on;
      if (on && !cur.on && !(await model(profile))) return err(conflict(ROUTINE_MODEL_MISSING));
      const weekdaysOnly = input.weekdaysOnly ?? cur.weekdaysOnly;
      const next: BotRoutineSetting = { on, every, ...(kind === 'look-around' && focus ? { focus } : {}), ...(kind === 'look-around' && weekdaysOnly === false ? { weekdaysOnly: false } : {}) };
      await core.saveProfile({ ...profile, settings: { ...profile.settings, [ROUTINE_SETTING_KEY[kind]]: next }, updatedAt: now() });
      return ok(await view((await core.profile(botId))!));
    },
    async runNow(actor: Principal | null, botId: string, kind: string) {
      if (!isRoutineKind(kind)) return err(notFound('没有这个例行'));
      const m = await core.managed(actor, botId);
      return m.ok ? run(m.value.profile, kind) : m;
    },
    /** 撤销一次整理：只有整理之后记忆没再改过才行（改过就去历史里手动恢复）。 */
    async undo(actor: Principal | null, botId: string, runId: string) {
      const m = await core.ownerOnly(actor, botId);
      if (!m.ok) return m;
      const r = store.run(runId);
      if (!r || r.botId !== botId || r.kind !== 'tidy' || r.undoVersion === null) return err(notFound('这次整理不能撤销'));
      if (r.undone) return err(conflict('已经撤销过了'));
      const cur = await core.doc(botId, MEMORY_PATH);
      if (!cur || cur.updatedBy !== `routine:tidy:${runId}`) return err(conflict('整理之后记忆又改过：去「人设与记忆」的历史里手动恢复'));
      const target = (await core.docHistory(botId, MEMORY_PATH, 200)).find((d) => d.version === r.undoVersion);
      if (!target) return err(notFound('原来的版本找不到了'));
      if (!store.claimUndo(runId)) return err(conflict('已经撤销过了'));
      const w = await core.putDoc(botId, MEMORY_PATH, target.body, `owner:${actor!.user.id}`, now(), cur.version);
      return w.ok ? ok(w.doc) : err(conflict('记忆刚被改过，请刷新'));
    },
    /** 节拍：开着的、到点的就跑。 */
    async tick() {
      if (ticking) return;
      ticking = true;
      try {
        for (const botId of store.botIds()) {
          const profile = await core.profile(botId);
          if (!profile || profile.paused) continue;
          for (const kind of ROUTINE_KINDS) {
            const last = store.lastAt(botId, kind);
            const activeSince = kind === 'tidy' && core.activeSince ? await core.activeSince(botId, last ?? 0) : undefined;
            if (!routineDue(kind, settingOf(profile, kind), last, now(), { timeZone: profile.settings.timeZone ?? DEFAULT_BOT_TIMEZONE, ...(activeSince !== undefined ? { activeSince } : {}) })) continue;
            const out = await run(profile, kind);
            if (!out.ok) {
              // 记一次失败，免得每个节拍都重试（下一次按节奏再来）。
              const id = `rt_${newId()}`;
              store.start({ id, botId, kind, at: now() });
              store.finish(id, 'failed', out.error.message);
            }
          }
        }
      } finally { ticking = false; }
    },
    /** 巡视会话只能调只读工具；返回拒绝原因，null = 放行。 */
    async toolGuard(sessionId: string, tool: string): Promise<string | null> {
      const chat = await core.chatBySession(sessionId);
      return chat && isLookAroundOrigin(chat.origin) && !lookAroundAllows(tool) ? lookAroundRefusal(tool) : null;
    },
    removeBot(botId: string) { store.removeBot(botId); }
  };
}
export type BotRoutinesService = ReturnType<typeof createBotRoutinesService>;
