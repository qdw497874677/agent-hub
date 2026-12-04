import { awaitDecision, readAttempt, writeAttempt } from './approval-attempt.ts';

/**
 * 审批的提交状态（ADR 0023）：按 (账号, 会话, 审批 id) 共享一份。
 * 时间线里的卡片和输入框上方的审批条读写同一份状态：同时点也只发一次请求，
 * 一处提交后另一处立刻显示「已提交」。刷新后照旧靠 sessionStorage 里的尝试记录防重复。
 * 这里不碰网络细节：提交、读记录、错误分类都由调用方注入（见 approval-answer.ts）。
 */
export type Decision = 'allow' | 'deny';
export type Resolution = { decision: Decision; by: 'user' | 'runtime' | 'timeout'; author?: { id: string; name: string } };

export interface ApprovalState {
  readonly busy: Decision | null;
  readonly submitted: Decision | null;
  readonly error: string | null;
  readonly uncertain: boolean;
  readonly checking: boolean;
  readonly accessDenied: boolean;
  readonly checkedResolution: Resolution | null;
}

export interface ApprovalDeps {
  submit(decision: Decision): Promise<unknown>;
  events(): Promise<unknown>;
  /** 401 / 403。 */
  isAuthError(cause: unknown): boolean;
  /** 只有路由自己的入参校验能确定没发到运行时：返回要展示的原因，否则 null。 */
  invalidDecision(cause: unknown): string | null;
  /** 409：审批已经不接受回答。 */
  isGone(cause: unknown): boolean;
}

export interface AttemptStorage { read(key: string): string | null; write(key: string, value: string | null): boolean }
const sessionAttempts: AttemptStorage = { read: readAttempt, write: writeAttempt };

const AUTH_TEXT = '没有权限提交审批，请检查登录状态或权限。';
const UNKNOWN_TEXT = '提交结果待确认，请核对会话记录；不要重复提交。';

export function initialState(previous: string | null): ApprovalState {
  return {
    busy: null,
    submitted: previous === 'submitted-allow' ? 'allow' : previous === 'submitted-deny' ? 'deny' : null,
    error: previous === 'auth' ? AUTH_TEXT : previous === 'unknown' ? UNKNOWN_TEXT : null,
    uncertain: previous === 'unknown' || previous === 'auth',
    checking: false,
    accessDenied: previous === 'auth',
    checkedResolution: null
  };
}

interface Entry { state: ApprovalState; listeners: Set<() => void>; answering: Promise<void> | null; checkingRun: Promise<void> | null }

export class ApprovalStore {
  private readonly entries = new Map<string, Entry>();
  private readonly storage: AttemptStorage;
  constructor(storage: AttemptStorage = sessionAttempts) { this.storage = storage; }

  private entry(key: string): Entry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { state: initialState(this.storage.read(key)), listeners: new Set(), answering: null, checkingRun: null };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private set(key: string, patch: Partial<ApprovalState>): void {
    const entry = this.entry(key);
    entry.state = { ...entry.state, ...patch };
    for (const listener of [...entry.listeners]) listener();
  }

  get(key: string): ApprovalState { return this.entry(key).state; }

  subscribe(key: string, listener: () => void): () => void {
    const entry = this.entry(key);
    entry.listeners.add(listener);
    return () => entry.listeners.delete(listener);
  }

  /** 同一条审批同时只有一个提交在路上；第二次调用拿到同一个 Promise，不再发请求。 */
  answer(key: string, decision: Decision, deps: ApprovalDeps): Promise<void> {
    const entry = this.entry(key);
    if (entry.answering) return entry.answering;
    const run = (async () => {
      if (!this.storage.write(key, 'unknown')) {
        this.set(key, { error: '无法保存审批状态，本次没有提交。请检查浏览器设置。' });
        return;
      }
      this.set(key, { busy: decision, error: null });
      try {
        const ack = await awaitDecision(deps.submit(decision)) as { requested?: unknown } | null | undefined;
        if (ack?.requested !== true) throw new Error('回执格式不正确');
        // 202 只表示请求已被接单，不是允许/拒绝的结论。先收起按钮，等 journal 的 resolved。
        this.storage.write(key, `submitted-${decision}`);
        this.set(key, { submitted: decision });
      } catch (cause) {
        const invalid = deps.invalidDecision(cause);
        if (invalid !== null) {
          this.storage.write(key, null);
          this.set(key, { error: `未提交：${invalid}` });
        } else if (deps.isAuthError(cause)) {
          this.storage.write(key, 'auth');
          this.set(key, { uncertain: true, accessDenied: true, error: AUTH_TEXT });
        } else {
          this.set(key, { uncertain: true, error: deps.isGone(cause) ? '审批已不再接受回答，请核对会话记录。' : UNKNOWN_TEXT });
        }
      } finally {
        this.set(key, { busy: null });
      }
    })();
    entry.answering = run.finally(() => { entry.answering = null; });
    return entry.answering;
  }

  /** 核对会话记录：只认 journal 里这条审批的 resolved。 */
  check(key: string, approvalId: string, deps: ApprovalDeps): Promise<void> {
    const entry = this.entry(key);
    if (entry.checkingRun) return entry.checkingRun;
    const run = (async () => {
      this.set(key, { checking: true });
      try {
        const entries = await deps.events();
        if (!Array.isArray(entries)) throw new Error('记录格式不正确');
        if (this.get(key).accessDenied) {
          this.storage.write(key, 'unknown');
          this.set(key, { accessDenied: false });
        }
        const event = (entries as Array<{ event?: Record<string, unknown> } | null>)
          .map((item) => item?.event).reverse()
          .find((item) => item?.['kind'] === 'approval' && item['id'] === approvalId && item['phase'] === 'resolved');
        const decision = event?.['decision'];
        const by = event?.['by'];
        if ((decision === 'allow' || decision === 'deny') && (by === 'user' || by === 'runtime' || by === 'timeout')) {
          const author = event?.['author'] as Resolution['author'] | undefined;
          this.set(key, { checkedResolution: { decision, by, ...(author ? { author } : {}) }, error: null });
        } else {
          this.set(key, { error: '记录里还没有这条审批的最终结果，不能重复提交。' });
        }
      } catch (cause) {
        if (deps.isAuthError(cause)) {
          this.storage.write(key, 'auth');
          this.set(key, { accessDenied: true });
        } else this.set(key, { error: '读取会话记录失败，暂时无法确认结果。请稍后再次核对。' });
      } finally {
        this.set(key, { checking: false });
      }
    })();
    entry.checkingRun = run.finally(() => { entry.checkingRun = null; });
    return entry.checkingRun;
  }
}

export const approvalStore = new ApprovalStore();
export const approvalKey = (accountId: string, sessionId: string, approvalId: string): string =>
  `approval-attempt:${JSON.stringify([accountId, sessionId, approvalId])}`;
