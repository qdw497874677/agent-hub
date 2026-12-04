import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import {
  authorizeWorker,
  checkProviderModel,
  createProvider,
  deleteProvider,
  invalid,
  forbidden,
  notFound,
  listProviders,
  newId,
  parseHubModel,
  sameModelScope,
  principalOfSubject,
  PROVIDER_PROTOCOLS,
  providerActor,
  providerUsableIn,
  recordProviderCheck,
  routingFor,
  setProviderKey,
  setWorkerProviderRouting,
  canManageProvider,
  canUseProvider,
  hubModelId,
  err,
  ok,
  type AccessPolicy,
  type DomainError,
  type ModelProvider,
  type Principal,
  type ProviderModel,
  type ProviderProtocol,
  type Subject,
  type ProviderDeps,
  type ProviderGrant,
  type ProviderRouting,
  type Result,
  type WorkerCommand,
  updateProvider
} from '@agent-hub/domain';
import { DEFAULT_PROXY_LIMITS, PayloadTooLarge, authHeaders, errorResponse, forwardProvider, offeredToken, readLimited, type ProxyLimits } from '@agent-hub/node-gateway';
import { visibleWorkerRouting } from './visible-worker-routing.ts';
import { fail } from './http-error.ts';

/**
 * 模型提供商的组合根（ADR 0013）：
 * - start_session 发出前配上 ProviderGrant（D3：只给选中的那一个）；
 * - 经 hub 中转（via=hub）的 /provider-relay/:handle/*：每个请求都重新核对提供商、作用域和会话落点，
 *   真密钥只在这里换到发往上游的请求头上，不离开 hub；
 * - /api/providers 的增删改查、密钥、连通测试（从 worker 发起，D4）与按 worker 的路由覆盖。
 */
export interface ProviderWiring {
  readonly deps: ProviderDeps;
  /** 项目的团队（null = 不分团队）。 */
  projectTeam(taskId: string): Promise<string | null>;
  /** 按项目 id 查团队（项目设置里挑提炼模型用）。 */
  projectTeamOf?(projectId: string): Promise<string | null>;
  /** personal 提供商主人所在团队。 */
  userTeam(userId: string): Promise<string | null>;
  hostOf(sessionId: string): string | null;
  testFromWorker(workerId: string, input: { protocol: ModelProvider['protocol']; baseUrl: string; apiKey: string }): Promise<Result<{ ok: boolean; status: number; message: string; models: string[] }, DomainError>>;
  /** 机器授权（ADR 0014）：probe 点名 workerId 时先过 worker.use，不能把请求打进别的团队的机器。 */
  readonly access?: AccessPolicy;
  /** 把 provider 的新模型定义推给已建立的 direct 会话（只有 extra 这类请求参数即时生效）。离线/失败返回 false。 */
  updateProvider?(sessionId: string, workerId: string, models: readonly ProviderModel[]): boolean;
  log(line: string): void;
  limits?: ProxyLimits;
  /** 中转句柄的路径前缀（worker 按自己连的 hub 地址补全）。 */
  readonly relayPath?: string;
  /** Trusted composition-root capability check and current session identity; null disables catalog mode. */
  hotRelaySupported?(command: Extract<WorkerCommand, { kind: 'start_session' }>): boolean;
  hotRelayStart?(command: Extract<WorkerCommand, { kind: 'start_session' }>): Promise<HotRelayContext | null>;
  hotRelayContext?(sessionId: string, workerId: string): Promise<HotRelayContext | null>;
}

/** Supplied by composition root from current creator and immutable session origin, never client input. */
export interface HotRelayContext {
  readonly principal: Principal;
  readonly taskId: string | null;
  readonly projectTeamId: string | null;
  readonly originProjectId: string | null;
  readonly currentModel: string;
  readonly supported: boolean;
}
interface CatalogProvider {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly protocol: ProviderProtocol;
  readonly models: readonly ProviderModel[];
}

function catalogModels(models: readonly ProviderModel[]): ProviderModel[] {
  // Only metadata needed to register the local runtime. Provider-supplied extras
  // are applied on the Hub; arbitrary extra values must not leak credentials.
  return models.map(({ id, name, contextWindow, maxTokens }) => ({ id, ...(name ? { name: name.slice(0, 256) } : {}), ...(contextWindow ? { contextWindow } : {}), ...(maxTokens ? { maxTokens } : {}) }));
}

interface CatalogState {
  readonly taskId: string | null;
  readonly originProjectId: string | null;
  readonly ownerId: string;
  readonly providers: readonly CatalogProvider[];
  model: string;
  pending: { readonly token: string; readonly nextModel: string; validated: boolean } | null;
  denied: boolean;
  settling: boolean;
  revision: number;
  last: { readonly token: string; readonly action: 'commit' | 'abort' } | null;
}

interface Handle {
  readonly sessionId: string;
  readonly workerId: string;
  readonly providerId: string;
  readonly projectTeam: string | null;
  readonly token: Buffer;
  /** 测试句柄：不绑会话，过期即作废。 */
  readonly expiresAt: number | null;
  readonly catalog?: CatalogState;
}

export const RELAY_PATH = '/provider-relay';

/** 出 HTTP 的供应商对象。密钥只进保险箱，任何响应都不带 apiKey 字段，也不带明文。 */
export function publicProvider<T extends object>(value: T): Omit<T, 'apiKey'> {
  const copy = { ...value } as Record<string, unknown>;
  delete copy['apiKey'];
  return copy as Omit<T, 'apiKey'>;
}

const same = (offered: string, expected: Buffer): boolean => {
  const given = Buffer.from(offered, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
};

/** hub 直连探测的边界：15 秒、1MB、最多 500 个模型（与 worker 侧一致）。 */
const PROBE_TIMEOUT_MS = 15_000;
const PROBE_MAX_BYTES = 1024 * 1024;
const PROBE_MAX_MODELS = 500;

export interface ProviderProbe {
  readonly ok: boolean;
  readonly status: number;
  readonly message: string;
  readonly models: ProviderModel[];
}

/** 上游元数据只在是正数时才算数：0 / null / 字符串一律当没有。 */
const positiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;

/**
 * 从 GET /models 的 JSON 里尽力富化模型（拿不到元数据就只给 id）：
 * data[]（OpenAI / Anthropic）或 models[]（兼容实现），
 * 认 context_length、max_completion_tokens、max_output_tokens、display_name 与 OpenRouter 的 top_provider.max_completion_tokens。
 */
export function modelsFromProbeBody(value: unknown): ProviderModel[] {
  const rows = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? Array.isArray((value as { data?: unknown }).data)
        ? (value as { data: unknown[] }).data
        : Array.isArray((value as { models?: unknown }).models)
          ? (value as { models: unknown[] }).models
          : []
      : [];
  const out: ProviderModel[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(0, PROBE_MAX_MODELS)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const item = row as Record<string, unknown>;
    if (typeof item['id'] !== 'string' || !item['id'].trim()) continue;
    const id = item['id'].trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const top = item['top_provider'];
    const contextWindow = positiveInt(item['context_length']);
    const maxTokens =
      positiveInt(item['max_completion_tokens']) ??
      positiveInt(item['max_output_tokens']) ??
      (top && typeof top === 'object' ? positiveInt((top as Record<string, unknown>)['max_completion_tokens']) : undefined);
    const display = typeof item['display_name'] === 'string' ? item['display_name'].trim() : typeof item['name'] === 'string' ? item['name'].trim() : '';
    out.push({ id, ...(display ? { name: display } : {}), ...(contextWindow ? { contextWindow } : {}), ...(maxTokens ? { maxTokens } : {}) });
  }
  return out;
}

/** 读完探测响应，超过 1MB 返回 null（不把上游的大响应读进内存）。 */
async function readProbeBody(response: Response): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > PROBE_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * hub 直连探测 GET <baseUrl>/models：15s 超时、1MB 响应上限，按协议带鉴权头。
 * 上游 4xx/5xx 不抛错，照实返回 ok:false（message 里不回显密钥）；连不上 status:0。
 */
export async function probeModelsDirect(input: { readonly protocol: ProviderProtocol; readonly baseUrl: string; readonly apiKey?: string }): Promise<ProviderProbe> {
  const url = input.baseUrl.trim().replace(/\/+$/, '') + '/models';
  const headers: Record<string, string> = { accept: 'application/json' };
  if (input.apiKey) {
    Object.assign(headers, authHeaders(input.protocol, input.apiKey));
    if (input.protocol === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  }
  let response: Response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch (failure) {
    const timedOut = failure instanceof Error && (failure.name === 'TimeoutError' || failure.name === 'AbortError');
    return { ok: false, status: 0, message: timedOut ? '连不上：超时' : `连不上：${failure instanceof Error ? failure.message : String(failure)}`, models: [] };
  }
  const text = await readProbeBody(response);
  if (text === null) return { ok: false, status: response.status, message: `响应太大（超过 ${PROBE_MAX_BYTES} 字节）`, models: [] };
  const scrubbed = input.apiKey ? text.split(input.apiKey).join('***') : text;
  const snippet = scrubbed.replace(/\s+/g, ' ').slice(0, 200);
  if (!response.ok) return { ok: false, status: response.status, message: `HTTP ${response.status}${snippet ? `：${snippet}` : ''}`, models: [] };
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 不是 JSON：照样算通，只是拿不到模型
  }
  const models = modelsFromProbeBody(parsed);
  return { ok: true, status: response.status, message: `通了：${models.length} 个模型`, models };
}

/** 宽松解析模型字段：不认识的值留给领域校验（extra 非法时由 providerModelExtraError 给出中文原因）。 */
function asModel(item: unknown): ProviderModel[] {
  if (typeof item === 'string') return [{ id: item }];
  if (!item || typeof item !== 'object' || typeof (item as { id?: unknown }).id !== 'string') return [];
  const model = item as Record<string, unknown>;
  const extra = model['extra'];
  return [
    {
      id: model['id'] as string,
      ...(typeof model['name'] === 'string' ? { name: model['name'] } : {}),
      ...(typeof model['contextWindow'] === 'number' ? { contextWindow: model['contextWindow'] } : {}),
      ...(typeof model['maxTokens'] === 'number' ? { maxTokens: model['maxTokens'] } : {}),
      ...(extra === undefined || extra === null ? {} : { extra: extra as Record<string, unknown> })
    }
  ];
}

export function createProviderWiring(wiring: ProviderWiring) {
  const { deps } = wiring;
  const limits = wiring.limits ?? DEFAULT_PROXY_LIMITS;
  const relayPath = wiring.relayPath ?? RELAY_PATH;
  const handles = new Map<string, Handle>();
  const bySession = new Map<string, string>();
  /**
   * 已建立的 direct 会话（worker 直连上游）：provider 的请求参数改了要把新模型定义推下去。
   * via=hub 的中继每个请求都重新读库，不用推。
   */
  const directSessions = new Map<string, { readonly providerId: string; readonly workerId: string }>();

  function issue(entry: Omit<Handle, 'token'>): { handle: string; token: string } {
    const handle = randomBytes(18).toString('base64url');
    const token = randomBytes(32).toString('base64url');
    handles.set(handle, { ...entry, token: Buffer.from(token, 'utf8') });
    if (entry.expiresAt === null) {
      const previous = bySession.get(entry.sessionId);
      if (previous) handles.delete(previous);
      bySession.set(entry.sessionId, handle);
    }
    return { handle, token };
  }

  function revoke(sessionId: string): void {
    const handle = bySession.get(sessionId);
    if (handle) handles.delete(handle);
    bySession.delete(sessionId);
    directSessions.delete(sessionId);
  }

  /**
   * 把某 provider 的新模型定义推给仍在跑的 direct 会话（best-effort）：
   * extra 这类请求参数即时生效；contextWindow / maxTokens 已写进 agent 启动配置，要下次启动才变。
   */
  function pushModels(provider: ModelProvider, models: readonly ProviderModel[]): void {
    for (const [sessionId, entry] of directSessions) {
      if (entry.providerId !== provider.id) continue;
      let pushed = false;
      try {
        pushed = wiring.updateProvider?.(sessionId, entry.workerId, models) ?? false;
      } catch (failure) {
        wiring.log(`推送模型参数给会话 ${sessionId} 时出错：${failure instanceof Error ? failure.message : String(failure)}`);
      }
      if (!pushed) wiring.log(`会话 ${sessionId} 没收到「${provider.slug}」的新模型参数（worker 离线或版本过旧），它仍用旧参数`);
    }
  }

  async function ownerTeam(provider: ModelProvider): Promise<string | null> {
    return provider.scope === 'personal' && provider.ownerId ? wiring.userTeam(provider.ownerId) : null;
  }

  // Bound registration, including legacy records that predate provider validation.
  const MAX_CATALOG_PROVIDERS = 32;
  const MAX_MODELS_PER_PROVIDER = 100;
  const MAX_CATALOG_MODELS = 400;
  const MAX_CATALOG_BYTES = 128 * 1024;
  async function catalogUsable(provider: ModelProvider, principal: Subject, team: string | null, workerId: string): Promise<boolean> {
    return canUseProvider(principal, provider, team).ok &&
      providerUsableIn(provider, team, await ownerTeam(provider)).ok &&
      await routingFor(deps, provider, workerId) === 'hub';
  }

  function catalogEntry(sessionId: string, workerId: string): { handle: string; entry: Handle; catalog: CatalogState } | null {
    const handle = bySession.get(sessionId);
    const entry = handle ? handles.get(handle) : undefined;
    if (!handle || !entry?.catalog || entry.workerId !== workerId || wiring.hostOf(sessionId) !== workerId) return null;
    return { handle, entry, catalog: entry.catalog };
  }

  async function catalogProvider(entry: Handle, registered: CatalogProvider, principal: Subject, team: string | null): Promise<ModelProvider | null> {
    const provider = await deps.providers.byId(registered.id);
    if (!provider || provider.slug !== registered.slug || provider.protocol !== registered.protocol ||
        !await catalogUsable(provider, principal, team, entry.workerId)) return null;
    return provider;
  }

  async function catalogContext(entry: Handle) {
    const context = await wiring.hotRelayContext?.(entry.sessionId, entry.workerId);
    if (!context?.supported || !context.principal || !principalOfSubject(context.principal) || context.principal.user.disabledAt !== null || context.principal.user.deletedAt !== null || context.principal.user.id !== entry.catalog?.ownerId || context.taskId !== entry.catalog?.taskId || context.originProjectId !== entry.catalog.originProjectId || wiring.hostOf(entry.sessionId) !== entry.workerId) return null;
    return { context, team: context.projectTeamId };
  }

  /** Ordinary same-provider option writes can settle without a fenced cross-provider transaction. */
  async function reconcileSameProvider(entry: Handle, resolved: NonNullable<Awaited<ReturnType<typeof catalogContext>>>): Promise<boolean> {
    const state = entry.catalog!;
    if (state.settling) return false;
    const before = state.model;
    const current = parseHubModel(before);
    const stored = parseHubModel(resolved.context.currentModel);
    if (!current || !stored || current.slug !== stored.slug) return false;
    const registered = state.providers.find((p) => p.slug === current.slug);
    if (!registered || !registered.models.some((m) => m.id === stored.modelId)) return false;
    const provider = await catalogProvider(entry, registered, resolved.context.principal, resolved.team);
    if (!provider || !provider.models.some((m) => m.id === stored.modelId) || catalogEntry(entry.sessionId, entry.workerId)?.entry !== entry || state.pending || state.denied || state.model !== before) return false;
    if (state.model !== resolved.context.currentModel) state.revision++;
    state.model = resolved.context.currentModel;
    return true;
  }

  async function hotRelayModels(sessionId: string, workerId: string, currentModel: string): Promise<string[]> {
    const found = catalogEntry(sessionId, workerId);
    if (!found || found.catalog.denied || found.catalog.pending) return [];
    const resolved = await catalogContext(found.entry);
    if (!resolved || resolved.context.currentModel !== currentModel) return [];
    if (found.catalog.model !== currentModel && !await reconcileSameProvider(found.entry, resolved)) return [];
    if (found.catalog.model === currentModel) found.catalog.settling = false;
    const revision = found.catalog.revision;
    const checked: { provider: ModelProvider; registered: CatalogProvider }[] = [];
    for (const registered of found.catalog.providers) {
      const provider = await catalogProvider(found.entry, registered, resolved.context.principal, resolved.team);
      if (!provider) continue;
      checked.push({ provider, registered });
    }
    const finalContext = await catalogContext(found.entry);
    if (!finalContext || finalContext.context.currentModel !== currentModel || finalContext.team !== resolved.team || catalogEntry(sessionId, workerId)?.entry !== found.entry || found.catalog.pending || found.catalog.denied || found.catalog.revision !== revision || found.catalog.model !== currentModel) return [];
    return checked.flatMap(({ provider, registered }) => canUseProvider(finalContext.context.principal, provider, finalContext.team).ok ? registered.models.filter((model) => provider.models.some((m) => m.id === model.id)).map((model) => hubModelId(registered.slug, model.id)) : []);
  }

  async function prepareHotRelay(sessionId: string, workerId: string, currentModel: string, nextModel: string): Promise<string | null> {
    if (!(await hotRelayModels(sessionId, workerId, currentModel)).includes(nextModel)) return null;
    const found = catalogEntry(sessionId, workerId);
    if (!found || found.catalog.pending || found.catalog.denied || found.catalog.model !== currentModel) return null;
    const token = randomBytes(24).toString('base64url');
    found.catalog.revision++;
    found.catalog.pending = { token, nextModel, validated: false };
    found.catalog.last = null;
    return token;
  }

  async function revalidateHotRelay(sessionId: string, workerId: string, token: string): Promise<boolean> {
    const found = catalogEntry(sessionId, workerId);
    const pending = found?.catalog.pending;
    if (!found || !pending || pending.token !== token || found.catalog.denied) return false;
    pending.validated = false;
    const parsed = parseHubModel(pending.nextModel);
    const registered = found.catalog.providers.find((p) => p.slug === parsed?.slug);
    const resolved = await catalogContext(found.entry);
    if (!parsed || !registered || !registered.models.some((m) => m.id === parsed.modelId) || !resolved || resolved.context.currentModel !== found.catalog.model) return false;
    const provider = await catalogProvider(found.entry, registered, resolved.context.principal, resolved.team);
    const finalContext = await catalogContext(found.entry);
    if (!provider || !provider.models.some((m) => m.id === parsed.modelId) || !finalContext || finalContext.context.currentModel !== found.catalog.model || finalContext.team !== resolved.team || !canUseProvider(finalContext.context.principal, provider, finalContext.team).ok || catalogEntry(sessionId, workerId)?.entry !== found.entry || found.catalog.pending !== pending || found.catalog.denied) return false;
    pending.validated = true;
    return true;
  }

  function finishHotRelay(sessionId: string, workerId: string, token: string, action: 'commit' | 'abort'): boolean {
    const found = catalogEntry(sessionId, workerId);
    if (!found) return false;
    const state = found.catalog;
    if (state.last?.token === token) return state.last.action === action;
    if (!state.pending || state.pending.token !== token || (action === 'commit' && !state.pending.validated)) return false;
    if (action === 'commit') { state.model = state.pending.nextModel; state.settling = true; }
    else state.denied = true; // An uncertain/cancelled ACK must never restore a possibly stale grant.
    state.pending = null;
    state.last = { token, action };
    return true;
  }
  const commitHotRelay = (sessionId: string, workerId: string, token: string): boolean => finishHotRelay(sessionId, workerId, token, 'commit');
  const abortHotRelay = (sessionId: string, workerId: string, token: string): boolean => finishHotRelay(sessionId, workerId, token, 'abort');

  /** start_session 发出前：选的是 hub-<slug>/… 就配上提供商；不能用就报错（会话以失败收场，不静默换模型）。 */
  async function grantFor(command: WorkerCommand): Promise<Result<WorkerCommand, DomainError>> {
    if (command.kind !== 'start_session') return ok(command);
    const model = typeof command.options['model'] === 'string' ? (command.options['model'] as string) : '';
    const parsed = parseHubModel(model);
    if (!parsed) {
      revoke(command.sessionId);
      return ok(command);
    }
    const provider = await deps.providers.bySlug(parsed.slug);
    if (!provider) return err(invalid(`没有模型提供商「${parsed.slug}」`));
    // command 是 WorkerCommand，不是 Session：容器判据仍是 taskId === null。
    const projectTeam = command.taskId === null ? null : await wiring.projectTeam(command.taskId);
    const via = await routingFor(deps, provider, command.workerId);
    const enabled = via === 'hub' && wiring.hotRelaySupported?.(command) === true;
    const optIn = enabled && wiring.hotRelayContext ? await wiring.hotRelayStart?.(command) : undefined;
    if (enabled && !optIn) return err(forbidden('模型中转授权无效'));
    const usable = providerUsableIn(provider, optIn ? optIn.projectTeamId : projectTeam, await ownerTeam(provider));
    if (!usable.ok) return usable;
    let grant: ProviderGrant;
    if (via === 'hub') {
      let catalog: CatalogState | undefined;
      if (optIn && (!optIn.supported || !optIn.principal || !principalOfSubject(optIn.principal) || optIn.principal.user.disabledAt !== null || optIn.principal.user.deletedAt !== null || optIn.taskId !== command.taskId || optIn.currentModel !== model || !await catalogUsable(provider, optIn.principal, optIn.projectTeamId, command.workerId) || !provider.models.some((item) => item.id === parsed.modelId))) return err(forbidden('模型中转授权无效'));
      if (optIn) {
        const registered: CatalogProvider[] = [];
        const registeredProviders = new Map<string, ModelProvider>();
        let modelCount = 0;
        let catalogBytes = 2;
        const register = (item: ModelProvider, selectedId?: string) => {
          const descriptor: CatalogProvider = { id: item.id, slug: item.slug, name: item.name.slice(0, 256), protocol: item.protocol, models: [] };
          const selected = selectedId ? item.models.find((m) => m.id === selectedId) : undefined;
          const ordered = selected ? [selected, ...item.models.filter((m) => m.id !== selectedId)] : item.models;
          const models: ProviderModel[] = [];
          let bytes = Buffer.byteLength(JSON.stringify(descriptor)) + 1;
          for (const model of catalogModels(ordered)) {
            if (models.length >= MAX_MODELS_PER_PROVIDER || modelCount + models.length >= MAX_CATALOG_MODELS) break;
            const modelBytes = Buffer.byteLength(JSON.stringify(model)) + 1;
            if (catalogBytes + bytes + modelBytes > MAX_CATALOG_BYTES && model.id !== selectedId) continue;
            models.push(model);
            bytes += modelBytes;
          }
          if (!models.length) return;
          registered.push({ ...descriptor, models });
          registeredProviders.set(item.id, item);
          modelCount += models.length;
          catalogBytes += bytes;
        };
        register(provider, parsed.modelId);
        for (const candidate of await deps.providers.list()) {
          if (registered.length >= MAX_CATALOG_PROVIDERS || modelCount >= MAX_CATALOG_MODELS || catalogBytes >= MAX_CATALOG_BYTES) break;
          if (candidate.id === provider.id || !await catalogUsable(candidate, optIn.principal, optIn.projectTeamId, command.workerId)) continue;
          register(candidate);
        }
        // Catalog mode is a one-way decision. Re-read the selected provider and
        // trusted start context after all registration I/O, never fall back to a
        // legacy handle if authorization or scope changed during that I/O.
        const currentProvider = await deps.providers.byId(provider.id);
        if (!currentProvider || currentProvider.slug !== provider.slug || currentProvider.protocol !== provider.protocol ||
            !currentProvider.models.some((item) => item.id === parsed.modelId) ||
            !await catalogUsable(currentProvider, optIn.principal, optIn.projectTeamId, command.workerId)) return err(forbidden('模型中转授权无效'));
        const current = await wiring.hotRelayStart?.(command);
        if (!current?.supported || !current.principal || !principalOfSubject(current.principal) || current.principal.user.disabledAt !== null || current.principal.user.deletedAt !== null ||
            current.principal.user.id !== optIn.principal.user.id || current.taskId !== command.taskId || current.originProjectId !== optIn.originProjectId || current.projectTeamId !== optIn.projectTeamId || current.currentModel !== model ||
            !canUseProvider(current.principal, currentProvider, current.projectTeamId).ok) return err(forbidden('模型中转授权无效'));
        const authorized = registered.filter((item) => canUseProvider(current.principal, registeredProviders.get(item.id)!, current.projectTeamId).ok);
        if (authorized[0]?.id !== provider.id || !authorized[0].models.some((item) => item.id === parsed.modelId)) return err(forbidden('模型中转授权无效'));
        catalog = { taskId: command.taskId, originProjectId: optIn.originProjectId, ownerId: current.principal.user.id, providers: authorized, model, pending: null, denied: false, settling: false, revision: 0, last: null };
      }
      revoke(command.sessionId);
      const issued = issue({ sessionId: command.sessionId, workerId: command.workerId, providerId: provider.id, projectTeam, expiresAt: null, ...(catalog ? { catalog } : {}) });
      grant = { slug: provider.slug, name: provider.name, protocol: provider.protocol, models: catalog ? catalog.providers[0]!.models : provider.models, via, baseUrl: `${relayPath}/${issued.handle}`, apiKey: issued.token, ...(catalog ? { relayCatalog: catalog.providers.slice(1).map(({ slug, name, protocol, models }) => ({ slug, name, protocol, models })) } : {}) };
    } else {
      const apiKey = await deps.providers.revealKey(provider.id);
      if (!apiKey) return err(invalid('这个模型提供商还没有配置密钥'));
      revoke(command.sessionId);
      directSessions.set(command.sessionId, { providerId: provider.id, workerId: command.workerId });
      grant = { slug: provider.slug, name: provider.name, protocol: provider.protocol, models: provider.models, via, baseUrl: provider.baseUrl, apiKey };
    }
    await deps.providers.addUsage(provider.id, { sessions: 1 }, deps.now());
    wiring.log(`会话 ${command.sessionId} 用模型提供商「${provider.slug}」（${via === 'hub' ? '经 hub 中转' : 'worker 直连'}）`);
    return ok({ ...command, provider: grant });
  }

  /** 经 hub 中转的请求。不在 /api 下（worker 没有登录态），凭句柄 + 令牌认。 */
  async function relay(c: Context): Promise<Response> {
    const handle = c.req.param('handle') ?? '';
    const entry = handles.get(handle);
    if (!entry) return errorResponse(404, '没有这个中转会话（会话已结束？）');
    if (!same(offeredToken({ get: (name) => c.req.header(name) ?? null }), entry.token)) return errorResponse(401, '中转令牌不对');
    if (entry.expiresAt !== null && entry.expiresAt < Date.now()) {
      handles.delete(handle);
      return errorResponse(404, '测试句柄已过期');
    }
    // 每个请求重新核对：会话还在这台 worker 上、提供商还在、还启用、作用域仍允许
    if (entry.expiresAt === null && wiring.hostOf(entry.sessionId) !== entry.workerId) return errorResponse(403, '会话不在这台 worker 上');
    if (entry.catalog) return relayCatalog(c, handle, entry);
    const provider = await deps.providers.byId(entry.providerId);
    if (!provider) return errorResponse(403, '模型提供商已删除');
    const usable = providerUsableIn(provider, entry.projectTeam, await ownerTeam(provider));
    if (!usable.ok) return errorResponse(403, usable.error.message);
    const apiKey = await deps.providers.revealKey(provider.id);
    if (!apiKey) return errorResponse(403, '这个模型提供商还没有配置密钥');
    const prefix = `${relayPath}/${handle}`;
    const url = new URL(c.req.url);
    const subpath = url.pathname.slice(url.pathname.indexOf(prefix) + prefix.length) + url.search || '/';
    let body: Uint8Array;
    try {
      body = c.req.raw.body ? await readLimited(c.req.raw.body as unknown as AsyncIterable<Uint8Array>, limits.maxRequestBytes) : new Uint8Array();
    } catch (failure) {
      return errorResponse(failure instanceof PayloadTooLarge ? 413 : 400, failure instanceof PayloadTooLarge ? '请求体太大' : '请求体读不完');
    }
    return forwardProvider(
      { method: c.req.method, subpath, headers: { get: (name) => c.req.header(name) ?? null }, body },
      { baseUrl: provider.baseUrl, apiKey, protocol: provider.protocol, models: provider.models },
      limits,
      (outcome) =>
        void deps.providers
          .addUsage(provider.id, { requests: 1, errors: outcome.ok ? 0 : 1, bytesIn: outcome.bytesIn, bytesOut: outcome.bytesOut }, deps.now())
          .catch(() => undefined)
    );
  }

  async function relayCatalog(c: Context, handle: string, entry: Handle): Promise<Response> {
    const state = entry.catalog!;
    const found = catalogEntry(entry.sessionId, entry.workerId);
    if (!found || found.entry !== entry || state.pending || state.denied) return errorResponse(403, '中转授权未生效');
    const initial = await catalogContext(entry);
    if (!initial) return errorResponse(403, '会话授权已失效');
    if (state.model !== initial.context.currentModel && !await reconcileSameProvider(entry, initial)) return errorResponse(403, '模型尚未确认');
    if (state.model === initial.context.currentModel) state.settling = false;
    const revision = state.revision;
    const path = new URL(c.req.url);
    const prefix = `${relayPath}/${handle}/catalog/`;
    if (!path.pathname.startsWith(prefix) || path.search) return errorResponse(400, '中转路径不合法');
    const rest = path.pathname.slice(prefix.length);
    const slash = rest.indexOf('/');
    const slug = rest.slice(0, slash);
    const subpath = rest.slice(slash);
    const selected = parseHubModel(state.model);
    const registered = state.providers.find((item) => item.slug === slug);
    if (slash < 1 || !selected || selected.slug !== slug || !registered || !registered.models.some((m) => m.id === selected.modelId)) return errorResponse(403, '模型未获授权');
    const paths: Record<ProviderProtocol, readonly string[]> = { 'openai-chat': ['/chat/completions'], 'openai-responses': ['/responses'], anthropic: ['/messages', '/v1/messages'] };
    if (c.req.method !== 'POST' || !paths[registered.protocol].includes(subpath) || !(c.req.header('content-type') ?? '').toLowerCase().includes('application/json')) return errorResponse(400, '不支持的推理请求');
    let body: Uint8Array;
    try { body = await readLimited(c.req.raw.body as unknown as AsyncIterable<Uint8Array> | null, limits.maxRequestBytes); }
    catch (failure) { return errorResponse(failure instanceof PayloadTooLarge ? 413 : 400, '请求体不合法'); }
    let request: unknown;
    try { request = JSON.parse(new TextDecoder().decode(body)); } catch { return errorResponse(400, '请求体不是 JSON'); }
    if (!request || typeof request !== 'object' || Array.isArray(request) || (request as Record<string, unknown>)['model'] !== selected.modelId) return errorResponse(403, '模型未获授权');
    const resolved = await catalogContext(entry);
    if (!resolved) return errorResponse(403, '会话授权已失效');
    const provider = await catalogProvider(entry, registered, resolved.context.principal, resolved.team);
    if (!provider || !provider.models.some((m) => m.id === selected.modelId)) return errorResponse(403, '模型提供商已失效');
    const apiKey = await deps.providers.revealKey(provider.id);
    const freshProvider = await catalogProvider(entry, registered, resolved.context.principal, resolved.team);
    const freshKey = freshProvider ? await deps.providers.revealKey(freshProvider.id) : null;
    const finalContext = await catalogContext(entry);
    if (!apiKey || apiKey !== freshKey || !freshProvider || freshProvider.baseUrl !== provider.baseUrl || !freshProvider.models.some((m) => m.id === selected.modelId) || !finalContext || finalContext.context.currentModel !== state.model || finalContext.team !== resolved.team || !canUseProvider(finalContext.context.principal, freshProvider, finalContext.team).ok || catalogEntry(entry.sessionId, entry.workerId)?.entry !== entry || state.pending || state.denied || state.revision !== revision || state.model !== hubModelId(slug, selected.modelId)) return errorResponse(403, '中转授权已失效');
    return forwardProvider({ method: 'POST', subpath, headers: { get: (name) => c.req.header(name) ?? null }, body }, { baseUrl: freshProvider.baseUrl, apiKey, protocol: freshProvider.protocol, models: freshProvider.models }, limits, (outcome) => void deps.providers.addUsage(freshProvider.id, { requests: 1, errors: outcome.ok ? 0 : 1, bytesIn: outcome.bytesIn, bytesOut: outcome.bytesOut }, deps.now()).catch(() => undefined));
  }

  /** 派生 / 分叉时核对选的 hub 模型。 */
  async function checkModel(principal: Subject | null, model: string | undefined, taskId: string): Promise<Result<ModelProvider['protocol'] | null, DomainError>> {
    if (!parseHubModel(model)) return ok(null);
    const checked = await checkProviderModel(deps, principal, model ?? '', await wiring.projectTeam(taskId));
    return checked.ok ? ok(checked.value?.protocol ?? null) : checked;
  }

  /** 只比较模型地址来源；能否热切换由运行时授权和状态另行判断。 */
  function crossesProviders(currentModel: string, nextModel: string): boolean {
    return !sameModelScope(currentModel, nextModel);
  }

  /** 换提供商前校验新模型能不能用（Hub 模型看团队/权限/密钥；原生模型交给运行时）。 */
  async function modelSwitchable(principal: Subject | null, model: string, teamId: string | null): Promise<Result<true, DomainError>> {
    if (!parseHubModel(model)) return ok(true);
    const checked = await checkProviderModel(deps, principal, model, teamId);
    return checked.ok ? ok(true) : checked;
  }

  /** 跨来源切换仍需走安全切换流程。 */
  function optionAllowed(currentModel: string, optionId: string, value: unknown): Result<true, DomainError> {
    if (optionId !== 'model' || typeof value !== 'string') return ok(true);
    if (crossesProviders(currentModel, value)) {
      return err(invalid('跨来源切换请使用安全模型切换入口，不能当成普通选项改动'));
    }
    return ok(true);
  }


  const textOf = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);

  /** 提取 baseUrl 的主机部分（审计用：只记主机，不记路径 / 查询，更不会记密钥）。 */
  const hostOfUrl = (baseUrl: string): string => {
    try {
      return new URL(baseUrl).host;
    } catch {
      return '';
    }
  };

  /** 探测审计（#261 HIGH2）：成功失败都记目标主机；不记密钥。 */
  async function auditProbe(actor: Subject | null, host: string, workerId: string | null, via: 'worker' | 'hub', reached: boolean): Promise<void> {
    const principal = principalOfSubject(actor);
    if (!deps.audit || !principal || !host) return;
    const who = principal.via?.name ? `${principal.user.email}（经令牌 ${principal.via.name}）` : principal.user.email;
    await deps.audit
      .append({
        id: newId(),
        actorId: principal.user.id,
        actorEmail: principal.user.email,
        action: 'provider.probe',
        target: host,
        detail: `探测 ${host}${workerId ? `（经 ${workerId}）` : ''}，via=${via}，${reached ? '通' : '不通'}；操作者：${who}`,
        at: deps.now()
      })
      .catch(() => undefined);
  }

  /** 探测上游模型列表：给 providerId 用已存密钥，否则用请求里的临时地址 / 密钥。密钥不出现在返回值里。 */
  async function probe(principal: Subject | null, input: Record<string, unknown>): Promise<Result<{ ok: boolean; status: number; message: string; via: 'worker' | 'hub'; models: { id: string }[] }, DomainError>> {
    if (!principal) return err(forbidden('登录后才能探测模型列表'));
    let provider: ModelProvider | null = null;
    const providerId = textOf(input['providerId']);
    if (providerId) {
      provider = await deps.providers.byId(providerId);
      if (!provider) return err(notFound('没有这个模型提供商'));
      if (!canManageProvider(providerActor(principal), provider)) return err(forbidden('无权管理这个模型提供商'));
    }
    const protocol = (textOf(input['protocol']) || provider?.protocol || 'openai-chat') as ProviderProtocol;
    if (!PROVIDER_PROTOCOLS.includes(protocol)) return err(invalid('不支持的协议'));
    const requestedBaseUrl = textOf(input['baseUrl']).trim().replace(/\/+$/, '');
    if (requestedBaseUrl && !/^https?:\/\/[^\s/]+(\/\S*)?$/.test(requestedBaseUrl)) return err(invalid('Base URL 需要是 http(s) 地址'));
    const givenKey = typeof input['apiKey'] === 'string' ? input['apiKey'].trim() : '';
    // #261 HIGH2：已存密钥只打提供商登记的地址——请求里的 baseUrl 一律忽略；要测新地址必须带本次的 apiKey。
    const storedKey = !givenKey && provider ? ((await deps.providers.revealKey(provider.id)) ?? '') : '';
    const baseUrl = (givenKey || !provider ? requestedBaseUrl || provider?.baseUrl || '' : provider.baseUrl).trim().replace(/\/+$/, '');
    if (!baseUrl || !/^https?:\/\/[^\s/]+(\/\S*)?$/.test(baseUrl)) return err(invalid('Base URL 需要是 http(s) 地址'));
    const apiKey = givenKey || storedKey;
    const workerId = textOf(input['workerId']);
    // #261 HIGH2：点名的机器先过 authorizeWorker（worker.use）——本地机器仍限集群管理员，别的团队的机器拒绝。
    if (workerId && wiring.access) {
      const allowed = await authorizeWorker(wiring.access, principal, workerId);
      if (!allowed.ok) return allowed;
    }
    const host = hostOfUrl(baseUrl);
    if (workerId && apiKey) {
      const tested = await wiring.testFromWorker(workerId, { protocol, baseUrl, apiKey });
      if (tested.ok) {
        await auditProbe(principal, host, workerId, 'worker', tested.value.ok);
        return ok({ ok: tested.value.ok, status: tested.value.status, message: tested.value.message, via: 'worker', models: tested.value.models.map((id) => ({ id })) });
      }
    }
    const probed = await probeModelsDirect({ protocol, baseUrl, ...(apiKey ? { apiKey } : {}) });
    await auditProbe(principal, host, workerId || null, 'hub', probed.ok);
    return ok({ ...probed, via: 'hub' });
  }

  /** 从指定 worker 实测提供商连通。经 hub 时用短期中转句柄，真密钥不离开 hub、也不返回。 */
  async function testProvider(principal: Subject | null, id: string, workerId: string): Promise<Result<{ ok: boolean; message: string; at: number; via: ProviderRouting; workerId: string; models: string[] }, DomainError>> {
    const provider = await deps.providers.byId(id);
    if (!provider || !canManageProvider(providerActor(principal), provider)) return err(invalid('没有这个模型提供商，或你无权管理它'));
    if (!workerId) return err(invalid('要选一台 worker 来测'));
    const via = await routingFor(deps, provider, workerId);
    let target: { baseUrl: string; apiKey: string };
    let testHandle: string | null = null;
    if (via === 'hub') {
      if (!provider.hasKey) return err(invalid('这个模型提供商还没有配置密钥'));
      const issued = issue({ sessionId: `test:${provider.id}`, workerId, providerId: provider.id, projectTeam: null, expiresAt: Date.now() + 60_000 });
      testHandle = issued.handle;
      target = { baseUrl: `${relayPath}/${issued.handle}`, apiKey: issued.token };
    } else {
      const apiKey = await deps.providers.revealKey(provider.id);
      if (!apiKey) return err(invalid('这个模型提供商还没有配置密钥'));
      target = { baseUrl: provider.baseUrl, apiKey };
    }
    const result = await wiring.testFromWorker(workerId, { protocol: provider.protocol, ...target });
    if (testHandle) handles.delete(testHandle);
    if (!result.ok) return result;
    const check = { ok: result.value.ok, message: result.value.message, at: deps.now(), via, workerId };
    await recordProviderCheck(deps, principal, provider, check);
    return ok({ ...check, models: result.value.models });
  }

  async function removeProvider(principal: Subject | null, id: string): Promise<Result<void, DomainError>> {
    const provider = await deps.providers.byId(id);
    const result = await deleteProvider(deps, principal, id);
    if (result.ok && provider) {
      pushModels(provider, []);
      for (const [sessionId, entry] of directSessions) if (entry.providerId === provider.id) directSessions.delete(sessionId);
    }
    return result;
  }


  async function updateManaged(principal: Subject | null, id: string, input: Parameters<typeof updateProvider>[3]): Promise<Awaited<ReturnType<typeof updateProvider>>> {
    const result = await updateProvider(deps, principal, id, input);
    if (result.ok) pushModels(result.value, result.value.models);
    return result;
  }

  async function setKeyManaged(principal: Subject | null, id: string, apiKey: string): Promise<Awaited<ReturnType<typeof setProviderKey>>> {
    const result = await setProviderKey(deps, principal, id, apiKey);
    if (result.ok) {
      const provider = await deps.providers.byId(id);
      if (provider) pushModels(provider, provider.models);
    }
    return result;
  }

  function install(app: Hono, principalOf: (c: Context) => Subject | null): void {
    const read = async (c: Context): Promise<Record<string, unknown> | null> => {
      try {
        const value = (await c.req.json()) as unknown;
        return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    };
    const badBody = (c: Context) => fail(c, invalid('请求体不是 JSON 对象'));
    const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);
    const asInput = (input: Record<string, unknown>) => ({
      slug: str(input['slug']),
      name: str(input['name']),
      protocol: str(input['protocol'], 'openai-chat') as ModelProvider['protocol'],
      baseUrl: str(input['baseUrl']),
      models: Array.isArray(input['models']) ? (input['models'] as unknown[]).flatMap(asModel) : [],
      routing: str(input['routing'], 'direct') as ProviderRouting,
      enabled: input['enabled'] !== false
    });

    // LOW6（#261）：机器维度的路由覆盖只给能看见这台机器的人——与开放 API provider_list 共用同一份过滤逻辑；
    // 没有 worker.read 权限（看不见任何机器）时整个字段省略。
    app.get('/api/providers', async (c) => {
      const principal = principalOf(c);
      const providers = (await listProviders(deps, principal)).map(publicProvider);
      const workerRouting = await visibleWorkerRouting(wiring.access, principal, deps.providers.workerRouting);
      return workerRouting === undefined ? c.json({ providers }) : c.json({ providers, workerRouting });
    });

    /** 会话里能选的 hub 模型（按项目团队过滤）：模型选择器用。 */
    app.get('/api/providers/models', async (c) => {
      const principal = principalOf(c);
      const actor = providerActor(principal);
      const taskId = c.req.query('taskId') ?? '';
      const projectId = c.req.query('projectId') ?? '';
      const team = taskId ? await wiring.projectTeam(taskId) : projectId && wiring.projectTeamOf ? await wiring.projectTeamOf(projectId) : null;
      const out = [];
      // explain=1：把被剔掉的提供商连同原因一起返回，界面上能直接说清「为什么没出现」。
      const hidden: { slug: string; name: string; reason: string }[] = [];
      for (const provider of await deps.providers.list()) {
        const usable = canUseProvider(actor, provider, team);
        if (!usable.ok) {
          hidden.push({ slug: provider.slug, name: provider.name, reason: usable.error.message });
          continue;
        }
        out.push({ slug: provider.slug, name: provider.name, protocol: provider.protocol, scope: provider.scope, models: provider.models.map((model) => ({ id: hubModelId(provider.slug, model.id), label: model.name ?? model.id })) });
      }
      return c.json(c.req.query('explain') === '1' ? { providers: out, hidden } : out);
    });

    /**
     * 探测模型列表：给 providerId 就用库里存的密钥（要能管它），否则接受临时填的地址 / 密钥。
     * 指定 worker 且在线时从 worker 发起（D4）；否则 hub 直连 GET /models。
     * 上游 4xx/5xx 也返回 200 + ok:false；连不上 status:0。
     */
    app.post('/api/providers/probe', async (c) => {
      const input = await read(c);
      if (!input) return badBody(c);
      const result = await probe(principalOf(c), input);
      return result.ok ? c.json(result.value) : fail(c, result.error);
    });

    app.post('/api/providers', async (c) => {
      const input = await read(c);
      if (!input) return badBody(c);
      const scope = str(input['scope'], 'personal') as 'personal' | 'team' | 'hub';
      const apiKey = typeof input['apiKey'] === 'string' && input['apiKey'] ? input['apiKey'] : undefined;
      const result = await createProvider(deps, principalOf(c), { ...asInput(input), scope, ...(apiKey ? { apiKey } : {}) });
      return result.ok ? c.json(publicProvider(result.value), 201) : fail(c, result.error);
    });
    app.put('/api/providers/:id', async (c) => {
      const input = await read(c);
      if (!input) return badBody(c);
      const result = await updateProvider(deps, principalOf(c), c.req.param('id'), asInput(input));
      if (result.ok) pushModels(result.value, result.value.models);
      return result.ok ? c.json(publicProvider(result.value)) : fail(c, result.error);
    });
    app.put('/api/providers/:id/key', async (c) => {
      const input = await read(c);
      if (!input) return badBody(c);
      const result = await setProviderKey(deps, principalOf(c), c.req.param('id'), str(input['apiKey']));
      if (result.ok) {
        // 换密钥不影响 extra，但顺手推一次：保证已建立的会话与库里的定义一致
        const provider = await deps.providers.byId(c.req.param('id'));
        if (provider) pushModels(provider, provider.models);
      }
      return result.ok ? c.json({ ok: true }) : fail(c, result.error);
    });
    app.delete('/api/providers/:id', async (c) => {
      const provider = await deps.providers.byId(c.req.param('id'));
      const result = await deleteProvider(deps, principalOf(c), c.req.param('id'));
      if (result.ok && provider) {
        // 提供商没了：已建立的 direct 会话不再带它原来的 extra
        pushModels(provider, []);
        for (const [sessionId, entry] of directSessions) if (entry.providerId === provider.id) directSessions.delete(sessionId);
      }
      return result.ok ? c.json({ ok: true }) : fail(c, result.error);
    });
    app.put('/api/providers/routing/:workerId', async (c) => {
      const input = await read(c);
      if (!input) return badBody(c);
      const routing = input['routing'] === 'direct' || input['routing'] === 'hub' ? input['routing'] : null;
      const result = await setWorkerProviderRouting(deps, principalOf(c), c.req.param('workerId'), routing);
      return result.ok ? c.json({ ok: true }) : fail(c, result.error);
    });

    /** D4：从 worker 发起（直连 = worker→提供商；经 hub = worker→hub→提供商）。 */
    app.post('/api/providers/:id/test', async (c) => {
      const input = await read(c);
      if (!input) return badBody(c);
      const result = await testProvider(principalOf(c), c.req.param('id'), str(input['workerId']));
      return result.ok ? c.json(result.value) : fail(c, result.error);
    });
  }

  return { deps, grantFor, relay, revoke, checkModel, optionAllowed, crossesProviders, modelSwitchable, hotRelayModels, prepareHotRelay, revalidateHotRelay, commitHotRelay, abortHotRelay, install, probe, testProvider, removeProvider, updateManaged, setKeyManaged, asInput: (input: Record<string, unknown>) => ({ slug: textOf(input['slug']), name: textOf(input['name']), protocol: textOf(input['protocol'], 'openai-chat') as ModelProvider['protocol'], baseUrl: textOf(input['baseUrl']), models: Array.isArray(input['models']) ? (input['models'] as unknown[]).flatMap(asModel) : [], routing: textOf(input['routing'], 'direct') as ProviderRouting, enabled: input['enabled'] !== false }), activeHandles: () => handles.size };
}

export type ProviderWiringApi = ReturnType<typeof createProviderWiring>;
