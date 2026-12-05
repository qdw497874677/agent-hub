import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { piProviderLaunch, piSessionModelChoices } from './pi-provider.ts';
import { ensurePiMcpConfig, piHasBuiltinMcp, piToolEnv } from './pi-mcp.ts';
import { execProbe } from './exec-probe.ts';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { AsyncQueue, jsonlRecords } from '@agent-hub/contract';
import type {
  AgentDescriptor,
  AgentRuntime,
  DomainError,
  OptionValue,
  PromptInput,
  Result,
  RuntimeOption,
  RuntimeSession,
  SessionEvent,
  StartSpec
} from '@agent-hub/domain';
import { invalid, unavailable } from '@agent-hub/domain';
import { piDescriptorFor } from './descriptor.ts';
import { compactionResult, createPiEventMapper, usageFromStats } from './map-event.ts';

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

export class PiSession implements RuntimeSession {
  readonly sessionId: RuntimeSession['sessionId'];
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly queue = new AsyncQueue<SessionEvent>();
  private readonly pending = new Map<string, Pending>();
  private readonly mapper = createPiEventMapper();
  private counter = 0;
  private compactionsSeen = 0;
  private disposed = false;
  /**
   * 已确认 `started`、还在等 `agent_settled` 的那一轮。Pi 一条会话同时只跑一轮；
   * ended 只有落在这一轮的 settled 上才带 deliveryId，空闲的 settled 一律不带。
   */
  private prompting = false;
  /** prompt RPC 的 ack 还没回来：这时不让第二条 prompt 插进来。 */
  private sending = false;
  private turnDeliveryId: string | null = null;
  /**
   * 归属不明的 keyed 投递（`queued` / 没见过的 disposition）：这条消息被 Pi 收下了，
   * 但它到底落在哪一轮跑、哪个 settled 算它的终态都说不清，不能按到达顺序认。
   * 先压住，等进程真的退出（唯一还能确认的证据）再把它算成这条投递的终态。
   */
  private heldDeliveryId: string | null = null;
  /** finished 只允许走一次（事件流断 + 进程退出可能先后到）。 */
  private finished = false;
  /**
   * Pi 的可调项不是一次问完的：模型清单在本机探测时就已知，
   * 但思考档位取决于**当前模型**（不支持的模型只给 `['off']`），
   * 所以换模型之后必须重新问一次，否则会给用户一个按下去就报错的档位。
   */
  private readonly modelChoices: readonly string[];
  private current: readonly RuntimeOption[] = [];
  private optionsGeneration = 0;
  private readonly onOptions: ((options: readonly RuntimeOption[]) => void) | undefined;
  /** Pi 的失败原因几乎都在 stderr 上（比如模型名有歧义），丢掉它等于把可诊断性丢了。 */
  private lastStderr = '';
  /** spawn 的 error 事件。工作目录没了时退出码是 libuv 的 -2，单看数字不像失败原因。 */
  private spawnError: NodeJS.ErrnoException | null = null;
  private readonly workspaceRoot: string | null;
  /**
   * 事件按到达顺序推，串成一条链。一轮结束（agent_settled）时的 ended 立即推出；
   * 这一轮的 entryId（get_fork_messages）在 ended 之后旁路查询，查询丢了 / 迟到都不能挡住终态（#288）。
   */
  private tail: Promise<void> = Promise.resolve();
  private readonly onTurnRef: ((turnRef: string, deliveryId?: string) => void) | undefined;
  private promptGeneration = 0;
  private preparation: Promise<Result<void, DomainError>> | null = null;

  setPreparation(preparation: Promise<Result<void, DomainError>>): void {
    this.preparation = preparation;
  }

  async prepareForPrompt(): Promise<Result<void, DomainError>> {
    return this.preparation ?? { ok: false, error: unavailable('Pi 未请求受管启动准备') };
  }

  /** Validate actual RPC state and acknowledged changes, without sending an inference prompt. */
  async prepareManaged(options: StartSpec['options'], onRef: (ref: string) => void): Promise<void> {
    if (this.disposed) throw new Error('Pi 会话已结束');
    const response = await this.send({ type: 'get_state' });
    if (this.disposed) throw new Error('Pi 会话已结束');
    const data = response['data'] as Record<string, unknown> | undefined;
    if (!data || typeof data['sessionId'] !== 'string' || !data['sessionId']) throw new Error('Pi 未提供有效会话标识');
    onRef(data['sessionId']);
    const model = options['model'];
    if (model !== undefined && model !== '') {
      if (typeof model !== 'string') throw new Error('模型必须是一个字符串');
      const actual = data['model'] as { provider?: unknown; id?: unknown } | undefined;
      const slash = model.indexOf('/');
      if (!actual || typeof actual.id !== 'string' || (slash > 0
        ? actual.provider !== model.slice(0, slash) || actual.id !== model.slice(slash + 1)
        : actual.id !== model)) throw new Error(`Pi 未确认请求的模型：${model}`);
    }
    for (const [id, value] of Object.entries(options)) {
      if (id === 'model' || value === '') continue;
      if (id !== 'thinking') throw new Error(`Pi 无法确认配置项：${id}`);
      if (typeof value !== 'string') throw new Error('思考档位必须是一个字符串');
      await this.send({ type: 'set_thinking_level', level: value });
      if (this.disposed) throw new Error('Pi 会话已结束');
      const state = await this.send({ type: 'get_state' });
      if (this.disposed) throw new Error('Pi 会话已结束');
      if ((state['data'] as Record<string, unknown> | undefined)?.['thinkingLevel'] !== value) {
        throw new Error(`Pi 未确认请求的思考档位：${value}`);
      }
    }
  }

  isDisposed(): boolean { return this.disposed; }

  pid(): number | null {
    return this.child.pid ?? null;
  }

  constructor(
    sessionId: RuntimeSession['sessionId'],
    child: ChildProcessWithoutNullStreams,
    modelChoices: readonly string[],
    onOptions?: (options: readonly RuntimeOption[]) => void,
    onTurnRef?: (turnRef: string, deliveryId?: string) => void,
    workspaceRoot: string | null = null
  ) {
    this.onTurnRef = onTurnRef;
    this.workspaceRoot = workspaceRoot;
    this.sessionId = sessionId;
    this.child = child;
    child.on('error', (error: NodeJS.ErrnoException) => {
      this.spawnError = error;
    });
    // 进程先走了再写会有 EPIPE：交给 write 回调 / pending 处理，别让未接的 error 事件打崩 worker
    child.stdin.on('error', () => undefined);
    this.modelChoices = modelChoices;
    this.onOptions = onOptions;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text === '') return;
      this.lastStderr = text;
      this.queue.push({ kind: 'diagnostic', level: 'warn', text });
    });
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for await (const line of jsonlRecords(this.child.stdout)) {
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          this.queue.push({ kind: 'diagnostic', level: 'warn', text: '无法解析的 Pi 记录' });
          continue;
        }
        const head = record as Record<string, unknown>;
        if (head['type'] === 'response' && typeof head['id'] === 'string') {
          const pending = this.pending.get(head['id']);
          if (pending) {
            this.pending.delete(head['id']);
            if (head['success'] === true) pending.resolve(head);
            else pending.reject(new Error(String(head['error'] ?? '命令失败')));
          }
          continue;
        }
        const mapped = this.mapper.map(record);
        // settled 是 armed 那一轮（disposition=started）的确切终态：先把这一轮认下来（到点即清），
        // 之后再推的 ended 才带 deliveryId；空闲 / 归属不明的 settled 拿到 null，不编造归属。
        const settled = head['type'] === 'agent_settled' ? this.consumeTurn() : null;
        this.tail = this.tail.then(() => {
          for (const event of mapped) {
            this.queue.push(
              settled?.deliveryId && event.kind === 'ended' ? { ...event, deliveryId: settled.deliveryId } : event
            );
          }
        });
        // #288：分叉标识只是可选的附加信息（hub 不收无 deliveryId 的 Pi 标识），绝不能挡住真实终态。
        // 以前 ended 串在 get_fork_messages 应答之后：这一次查询丢了 / 迟到，投递就永远停在 sending。
        // 现在终态先推，查询在旁路跑；generation 守住迟到结果，不会把后一轮的历史算到这一轮。
        if (head['type'] === 'agent_settled' && this.onTurnRef) {
          const generation = this.promptGeneration;
          this.tail = this.tail.then(() => { void this.reportTurnRef(generation); });
        }
        // 一轮结束 / 压缩结束后问一次真实用量（ADR 0020 L1）。不能在 pump 里 await：响应也是 pump 读的。
        if (head['type'] === 'agent_settled' || head['type'] === 'compaction_end') {
          if (head['type'] === 'compaction_end') this.compactionsSeen += 1;
          void this.reportUsage();
        }
      }
    } catch (error) {
      this.queue.push({
        kind: 'diagnostic',
        level: 'error',
        text: `Pi 事件流中断：${(error as Error).message}`
      });
    } finally {
      await this.tail;
      // stdout 的 EOF 只说明事件流断了，不说明 Pi 进程走了（进程可以先关 stdout 再继续活着）。
      // 挂在管道上的 pending 再也等不到响应，先全部拒掉；终态等真实 exit 再定，别替它编。
      for (const [, pending] of this.pending) pending.reject(new Error('Pi 进程已退出'));
      this.pending.clear();
      if (this.child.exitCode !== null || this.child.signalCode !== null) this.finish();
      else this.child.once('exit', () => this.finish());
    }
  }

  /**
   * 会话终态：只有**子进程确实退出**（exitCode / signalCode 有值，不是流关掉）才调用。
   * 退出码 + 最后一行 stderr 一起进 ended.reason：卡片上要能看出为什么失败。
   */
  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    const code = this.child.exitCode;
    const root = this.workspaceRoot;
    const directoryGone = root !== null && root !== '' && !existsSync(root);
    // 目录没了时退出码常常是 libuv 的 -2，stderr 可能还有 Pi 自己的说明。两样都留，不把原文吞掉。
    const reason = this.disposed
      ? undefined
      : directoryGone
        ? [`工作目录不存在：${root}`, this.lastStderr].filter((part) => part !== '').join('：')
        : [code === null ? 'Pi 进程已退出' : `Pi 退出码 ${code}`, this.spawnError?.code ?? '', this.lastStderr]
            .filter((part) => part !== '')
            .join('：');
    // 只有「这一轮真的在飞」时进程退出才是这一轮的终态；空闲退出 / 主动 dispose 不挂 deliveryId。
    // held 是收下了但归属不明的那条：进程退出同样能确认它没有正常收尾，把 key 还给这条投递。
    const turn = this.disposed ? null : this.consumeTurn();
    const held = this.disposed ? null : this.heldDeliveryId;
    this.heldDeliveryId = null;
    const deliveryId = turn?.deliveryId ?? held;
    this.queue.push({
      kind: 'ended',
      outcome: this.disposed ? 'stopped' : 'failed',
      ...(reason ? { reason } : {}),
      ...(deliveryId ? { deliveryId } : {})
    });
    this.queue.close();
  }

  /** 认下正在飞的那一轮（`agent_settled` 到时用）：返回它的 deliveryId，并清掉在飞状态。 */
  private consumeTurn(): { readonly deliveryId: string | null } | null {
    if (!this.prompting) return null;
    const turn = { deliveryId: this.turnDeliveryId };
    this.prompting = false;
    this.turnDeliveryId = null;
    return turn;
  }

  /** 分叉标识查询的等待上限：超时只放弃这一次可选查询，不影响任何终态。 */
  static FORK_LOOKUP_TIMEOUT_MS = 10_000;

  /** 带上限的 RPC：超时返回 null 并撤掉挂起项，迟到的应答会被 pump 当成无主响应丢弃。 */
  private sendWithin(command: Record<string, unknown>, ms: number): Promise<Record<string, unknown> | null> {
    const id = `c${this.counter + 1}`;
    return new Promise<Record<string, unknown> | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        resolve(null);
      }, ms);
      timer.unref?.();
      this.send(command).then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error: unknown) => { clearTimeout(timer); reject(error as Error); }
      );
    });
  }

  private send(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.counter += 1;
    const id = `c${this.counter}`;
    const payload = { id, ...command };
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      // 会话已 dispose（stdin 已 end）或进程已走：直接拒。往 end 过的流写会抛 ERR_STREAM_WRITE_AFTER_END，
      // 那是个没人接的 error 事件，会把整个 worker 进程带走（e2e 里 loadOptions 和 dispose 撞上时出现过）。
      const stdin = this.child.stdin;
      if (stdin.writableEnded || stdin.destroyed) {
        reject(new Error('Pi 进程已退出'));
        return;
      }
      this.pending.set(id, { resolve, reject });
      stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async prompt(input: PromptInput, observation?: { readonly onStarted?: () => void }): Promise<Result<void, DomainError>> {
    // Pi 一条会话同时只跑一轮：并发会把两轮的 update 混在一起，ended 也没法说清属于谁。
    // sending：ack 还没回，这一条也已经发出去了，不能让第二条插进来。
    // held：上一条 keyed 投递归属不明还压着，也不能再叠一条。
    if (this.prompting || this.sending || this.heldDeliveryId !== null) {
      return { ok: false, error: unavailable('Pi 上一轮还没结束，不能并发发送') as DomainError };
    }
    this.promptGeneration += 1;
    this.sending = true;
    try {
      const image = input.parts.find((part) => part.kind === 'image');
      if (image) {
        // 纯文本模型会把图默默丢掉，用户还以为 agent 看过了：先问一句当前模型收不收图。
        const state = await this.send({ type: 'get_state' });
        const refused = imageRefusal(state['data'], image.name);
        if (refused) return { ok: false, error: invalid(refused) };
      }
      const response = await this.send(toPiPrompt(input));
      const deliveryId = input.deliveryId && input.deliveryId.length > 0 ? input.deliveryId : null;
      // Pi 的 prompt 应答带 disposition（上游 agent-session.ts preflightResult → rpc-mode.ts）：
      // - started：这条 prompt 真的开了一轮，后面 FIFO 的 agent_settled 就是它的终态；
      // - handled：扩展命令 / 输入处理器直接消费了这条，Pi 不会为它跑 agent，也就没有 settled；
      // - queued：Pi 当时在 streaming，这条被排进后台，settled 归属说不清。
      const disposition = promptDisposition(response);
      if (disposition === 'handled') {
        // 现在就是这条投递的确切终态：立刻报掉，不等一个不会来的 settled。
        // 扩展自己随后触发的后台输出 / settled 与这条无关，不能让它替这条收尾（也不认给下一条）。
        this.queue.push({ kind: 'ended', outcome: 'done', ...(deliveryId ? { deliveryId } : {}) });
        return { ok: true, value: undefined };
      }
      if (disposition === 'started' || deliveryId === null) {
        // started：ack 之后 Pi 才开跑，第一条 settled 必属于这一轮。
        // 没有 key 的老路径（含老版本 Pi 不带 disposition 的应答）保持原行为：认下一次 settled。
        this.prompting = true;
        this.turnDeliveryId = deliveryId;
        if (disposition === 'started' && deliveryId !== null && !this.disposed) {
          try { observation?.onStarted?.(); } catch { /* telemetry must not affect delivery */ }
        }
        return { ok: true, value: undefined };
      }
      // keyed 且归属不明：不猜 settled，压到进程退出再收尾。
      this.heldDeliveryId = deliveryId;
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, error: unavailable((error as Error).message) as DomainError };
    } finally {
      this.sending = false;
    }
  }

  async interrupt(): Promise<void> {
    if (this.disposed) return;
    if (!this.child.stdin.writableEnded && !this.child.stdin.destroyed) this.child.stdin.write(`${JSON.stringify({ type: 'abort' })}\n`, () => undefined);
  }

  /** 这一轮的用户消息在 Pi 会话树里的 entryId（get_fork_messages 最后一条）；从这里重来时 `fork` 它。 */
  private async reportTurnRef(generation: number): Promise<void> {
    if (this.disposed || generation !== this.promptGeneration) return;
    try {
      const response = await this.sendWithin({ type: 'get_fork_messages' }, PiSession.FORK_LOOKUP_TIMEOUT_MS);
      if (response === null) {
        // 只记协议类型和结果，不带任何会话内容。
        if (!this.disposed) this.queue.push({ kind: 'diagnostic', level: 'info', text: 'Pi get_fork_messages 未按时应答：本轮不记录原生分叉标识' });
        return;
      }
      const messages = (response['data'] as { messages?: unknown } | undefined)?.messages;
      const last = Array.isArray(messages) ? (messages.at(-1) as { entryId?: unknown } | undefined) : undefined;
      // RPC returns the current history, not an entry tied to settled. Even without a
      // later prompt this cannot prove ownership (extensions can mutate history), so
      // retain the legacy untagged report only. Never report a later prompt's history.
      if (!this.disposed && generation === this.promptGeneration && typeof last?.entryId === 'string' && last.entryId) this.onTurnRef?.(last.entryId);
    } catch {
      /* 老版本 Pi 没有 get_fork_messages：这一轮只能摘要交接 */
    }
  }

  /** 原生分叉（ADR 0028）：Pi 新建一个会话，历史停在 entryId 那条用户消息之前，进程切到新会话。 */
  async fork(entryId: string): Promise<void> {
    const response = await this.send({ type: 'fork', entryId });
    const data = response['data'] as { cancelled?: unknown } | undefined;
    if (data?.cancelled === true) throw new Error('Pi 取消了分叉');
  }

  private async reportUsage(): Promise<void> {
    if (this.disposed) return;
    try {
      const response = await this.send({ type: 'get_session_stats' });
      const event = usageFromStats(response['data']);
      if (event && !this.disposed) this.queue.push(event);
    } catch {
      /* 老版本 Pi 没有 get_session_stats：界面退回 hub 估算 */
    }
  }

  /** 手动压缩：Pi RPC `compact`。Pi 自己会发 compaction_start / end；没发的话按响应补一条 end。 */
  async compact(instructions?: string): Promise<Result<void, DomainError>> {
    if (this.disposed) return { ok: false, error: unavailable('会话已结束') as DomainError };
    const seen = this.compactionsSeen;
    try {
      const response = await this.send({ type: 'compact', ...(instructions ? { customInstructions: instructions } : {}) });
      if (this.compactionsSeen === seen) {
        const data = response['data'];
        if (typeof data === 'object' && data !== null) this.queue.push(compactionResult(data as Record<string, unknown>, 'manual'));
        void this.reportUsage();
      }
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, error: unavailable((error as Error).message) as DomainError };
    }
  }

  events(): AsyncIterable<SessionEvent> {
    return this.queue;
  }

  /**
   * 双权威：送给模型的上下文由 Pi 自己的会话文件负责，平台只记住自己确认到哪。
   * 所以这里是记账，不是重放——重放会把同一段上下文送两遍。
   */
  async adopt(_cursor: number): Promise<void> {
    return;
  }

  /** 问 Pi 要它自己的会话 id：这是双权威之间那座桥的锚点。 */
  async identify(): Promise<string | null> {
    try {
      const response = await this.send({ type: 'get_state' });
      const data = response['data'] as Record<string, unknown> | undefined;
      const id = data?.['sessionId'];
      return typeof id === 'string' && id ? id : null;
    } catch {
      return null;
    }
  }

  private async modelOption(): Promise<RuntimeOption | null> {
    if (this.modelChoices.length === 0) return null;
    let current = this.modelChoices[0] ?? '';
    try {
      const response = await this.send({ type: 'get_state' });
      const data = response['data'] as Record<string, unknown> | undefined;
      const model = data?.['model'] as { id?: unknown; provider?: unknown } | undefined;
      if (typeof model?.id === 'string' && typeof model.provider === 'string') {
        current = `${model.provider}/${model.id}`;
      }
    } catch {
      /* 问不到就用第一个：至少选择器不是空的 */
    }
    return {
      id: 'model',
      label: '模型',
      category: 'model',
      kind: 'select',
      current,
      choices: this.modelChoices.map<{ kind: 'value'; value: OptionValue }>((model) => ({
        kind: 'value',
        value: { value: model, label: model }
      }))
    };
  }

  private async thinkingOption(): Promise<RuntimeOption | null> {
    try {
      const response = await this.send({ type: 'get_available_thinking_levels' });
      const data = response['data'] as Record<string, unknown> | undefined;
      const raw = data?.['levels'] ?? data?.['thinkingLevels'];
      const levels = Array.isArray(raw) ? raw.filter((level): level is string => typeof level === 'string') : [];
      if (levels.length === 0) return null;
      const state = await this.send({ type: 'get_state' });
      const stateData = state['data'] as Record<string, unknown> | undefined;
      const current = typeof stateData?.['thinkingLevel'] === 'string' ? stateData['thinkingLevel'] : levels[0];
      return {
        id: 'thinking',
        label: '思考强度',
        category: 'thought_level',
        kind: 'select',
        current: current ?? levels[0] ?? 'off',
        choices: levels.map<{ kind: 'value'; value: OptionValue }>((level) => ({
          kind: 'value',
          value: { value: level, label: level }
        }))
      };
    } catch {
      return null;
    }
  }

  /** 问 Pi 一遍：模型 + 思考档位。两次往返换来一个「不撒谎」的选择器，值得。 */
  async loadOptions(): Promise<readonly RuntimeOption[]> {
    const generation = ++this.optionsGeneration;
    const options: RuntimeOption[] = [];
    const model = await this.modelOption();
    if (model) options.push(model);
    const thinking = await this.thinkingOption();
    if (thinking) options.push(thinking);
    if (this.disposed || generation !== this.optionsGeneration) return options;
    this.current = options;
    if (options.length === 0) return options;
    this.onOptions?.(options);
    return options;
  }

  options(): readonly RuntimeOption[] {
    return this.current;
  }

  async changeOption(
    id: string,
    value: string | boolean
  ): Promise<Result<readonly RuntimeOption[], DomainError>> {
    this.optionsGeneration += 1;
    try {
      if (id === 'model') {
        if (typeof value !== 'string') return { ok: false, error: unavailable('模型必须是一个字符串') };
        const slash = value.indexOf('/');
        if (slash <= 0) return { ok: false, error: unavailable(`模型名要写成 provider/model：${value}`) };
        await this.send({
          type: 'set_model',
          provider: value.slice(0, slash),
          modelId: value.slice(slash + 1)
        });
      } else if (id === 'thinking') {
        if (typeof value !== 'string') return { ok: false, error: unavailable('思考档位必须是一个字符串') };
        await this.send({ type: 'set_thinking_level', level: value });
      } else {
        // 没上报过的键：忽略而不是失败（bot 的默认值可能来自别的 agent 的配置），
        // 否则一个多余键会让这条 bot 的每次派生都起不来。
        console.warn(`[pi] 跳过未知配置项 ${id}`);
        return { ok: true, value: await this.loadOptions() };
      }
      // 换模型会连带改变可用档位，所以整份重新问一遍。
      return { ok: true, value: await this.loadOptions() };
    } catch (error) {
      return { ok: false, error: unavailable((error as Error).message) };
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 3000);
    this.child.once('exit', () => clearTimeout(timer));
  }
}

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)))]).finally(() => clearTimeout(timer));
}

/**
 * Pi RPC `prompt` 应答里的 disposition。上游只有 started / handled / queued 三种；
 * 老版本 Pi 不带这一项（null），按未知处理。
 */
function promptDisposition(response: Record<string, unknown>): 'started' | 'handled' | 'queued' | null {
  const data = response['data'];
  if (typeof data !== 'object' || data === null) return null;
  const disposition = (data as Record<string, unknown>)['disposition'];
  return disposition === 'started' || disposition === 'handled' || disposition === 'queued' ? disposition : null;
}

/**
 * 当前模型不收图时给出拒绝理由；Pi 没报 `input` 清单（老版本）就当它收，交给模型自己说。
 */
export function imageRefusal(state: unknown, imageName: string): string | null {
  const model = (state as { model?: { id?: unknown; provider?: unknown; input?: unknown } } | undefined)?.model;
  if (!Array.isArray(model?.input) || model.input.includes('image')) return null;
  const name = typeof model.provider === 'string' && typeof model.id === 'string' ? `${model.provider}/${model.id}` : '当前模型';
  return `${name} 只收文字，这张图发不过去：${imageName}。换一个支持图片的模型再发。`;
}

/**
 * Pi RPC 的 prompt 只有 message + images 两个口子：图片原样给 images，
 * 文件和 @ 引用没有对应的块，就把绝对路径写进消息，由 Pi 用自己的 read 工具去读。
 */
export function toPiPrompt(input: PromptInput): Record<string, unknown> {
  const images = input.parts.flatMap((part) =>
    part.kind === 'image' ? [{ type: 'image', data: part.data, mimeType: part.mimeType }] : []
  );
  const files = input.parts.flatMap((part) => (part.kind === 'image' ? [] : [`- ${part.path}`]));
  const message = files.length === 0 ? input.text : `${input.text}\n\n附带文件（请按需读取）：\n${files.join('\n')}`.trim();
  return { type: 'prompt', message, ...(images.length > 0 ? { images } : {}) };
}

/**
 * hub 下发的资产（docs/design/asset-hub.md）：每个技能目录一次 `--skill`，每条指令一次 `--append-system-prompt`。
 * 都是这次启动的参数，不改 Pi 的全局目录。
 */
export function piAssetArgs(assets: StartSpec['assets']): string[] {
  if (!assets) return [];
  const args: string[] = [];
  for (const skill of assets.skills) args.push('--skill', skill.path.replace(/\/SKILL\.md$/, ''));
  for (const instruction of assets.instructions) args.push('--append-system-prompt', instruction.path);
  return args;
}

export interface PiRuntimeOptions {
  readonly command?: string;
  readonly sessionDir?: string;
  /** 本机 Pi 认得的模型列表。空数组表示「用 Pi 自己的默认」。 */
  readonly models?: readonly string[];
  readonly defaultModel?: string;
  readonly onAgentSessionRef?: (sessionId: string, agentSessionRef: string) => void;
  /** 可调项当前值上报（模型、思考强度）。 */
  readonly onOptions?: (sessionId: string, options: readonly RuntimeOption[]) => void;
  /** 每轮的原生标识（ADR 0028）。 */
  readonly onTurnRef?: (sessionId: string, turnRef: string, deliveryId?: string) => void;
  /** Pi 的 agent 目录（放 MCP 配置）；null = 不碰（测试）。默认 PI_CODING_AGENT_DIR 或 ~/.pi/agent。 */
  readonly piAgentDir?: string | null;
  /** worker 的 stdio MCP 垫片；不给就不写 mcp.json（Pi 拿不到工具）。 */
  readonly toolShim?: { readonly command: string; readonly args: readonly string[] };
  /** 每会话的提供商扩展文件放哪（测试用）；默认系统临时目录。 */
  readonly providerDir?: string;
  /** hub 装的组件包目录，开会话时现查并以 `-e <dir>` 加载（本地目录，不联网）。 */
  readonly extensions?: () => readonly string[];
  /** hub 自带的 hub-managed 上下文扩展（P3）；null = 不加载。只在会话有工具授权时加载。 */
  readonly hubContextExtension?: string | null;
}

/** 扩展文件随仓库发布（worker 从仓库运行），SDK 从仓库的 node_modules 解析。 */
export const HUB_CONTEXT_EXTENSION = fileURLToPath(new URL('../extensions/hub-context.ts', import.meta.url));

/**
 * 把 bot / Agent Profile 给的启动选项逐项落到 Pi 上。
 * `model` 已经作为 `--model` 参数传过，这里跳过；未知键由 `changeOption` 告警后忽略，
 * 已知键的非法值则让本次启动失败（与 ACP 运行时一致，不要静默丢掉用户的选择）。
 */
export async function applyStartOptions(
  session: Pick<PiSession, 'changeOption'>,
  options: Readonly<Record<string, string | boolean>>
): Promise<Result<null, DomainError>> {
  for (const [id, value] of Object.entries(options)) {
    if (id === 'model') continue;
    if (typeof value === 'string' && value === '') continue;
    const changed = await session.changeOption(id, value);
    if (!changed.ok) return { ok: false, error: changed.error };
  }
  return { ok: true, value: null };
}

export function createPiRuntime(options: PiRuntimeOptions = {}): AgentRuntime {
  const command = options.command ?? 'pi';
  // Pi 自带 MCP 与否决定 agent-hub 写进哪个文件；问一次 `pi --version` 就缓存
  let builtinMcp: Promise<boolean> | null = null;
  const hasBuiltinMcp = () =>
    (builtinMcp ??= execProbe(command, ['--version'], 15_000).then((r) => r.kind === 'ok' && piHasBuiltinMcp(r.stdout)));

  return {
    correlatedTurnStarted: true,
    descriptor: piDescriptorFor(
      options.models ?? [],
      options.defaultModel ?? ''
    ) satisfies AgentDescriptor,

    async start(spec: StartSpec): Promise<Result<RuntimeSession, DomainError>> {
      // 没选模型意味着「用 Pi 自己的默认」，不要硬塞一个可能不存在的模型名。
      const model = spec.options['model'];
      const args = ['--mode', 'rpc', ...(typeof model === 'string' && model !== '' ? ['--model', model] : [])];
      if (options.sessionDir) args.push('--session-dir', options.sessionDir);
      const branch = spec.branch && spec.branch.turnRef ? spec.branch : null;
      if (spec.branch && !branch) return { ok: false, error: unavailable('这条消息没有 Pi 的 entryId，不能原生分叉') };
      const ref = spec.resume?.agentSessionRef ?? branch?.fromAgentSessionRef ?? null;
      if (ref) args.push('--session-id', ref);
      args.push(...piAssetArgs(spec.assets));
      for (const dir of options.extensions?.() ?? []) args.push('--extension', dir);
      const hubContext = options.hubContextExtension === undefined ? HUB_CONTEXT_EXTENSION : options.hubContextExtension;
      if (spec.tools && hubContext) args.push('--extension', hubContext);

      // 能力层：先确保用户全局 MCP 配置里有 agent-hub 这条（只含变量引用；文件按 Pi 版本选，见 piMcpPath），令牌走 env。
      // 条目是 stdio 垫片（见 pi-mcp.ts：Pi 不展开 url 里的变量）；垫片连 tools.url——hub 的 /mcp 或本机 relay。
      if (spec.tools && options.toolShim && options.piAgentDir !== null) {
        const builtin = await hasBuiltinMcp();
        await ensurePiMcpConfig(options.toolShim, { ...(options.piAgentDir ? { dir: options.piAgentDir } : {}), builtin }).catch(() => false);
      }
      let providerEnv: Record<string, string> | null = null;
      if (spec.provider) {
        try {
          const launch = await piProviderLaunch(spec.sessionId, spec.provider, options.providerDir);
          args.push(...launch.args);
          providerEnv = launch.env;
        } catch (error) {
          return { ok: false, error: unavailable(`写不了模型提供商扩展：${(error as Error).message}`) };
        }
      }
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(command, args, {
          cwd: spec.workspaceRoot,
          stdio: ['pipe', 'pipe', 'pipe'],
          ...(spec.tools || providerEnv ? { env: { ...process.env, ...(spec.tools ? piToolEnv(spec.tools, spec.mcp) : {}), ...providerEnv } } : {})
        });
      } catch (error) {
        return { ok: false, error: unavailable(`无法启动 Pi：${(error as Error).message}`) };
      }

      child.on('error', () => {
        /* 启动失败由 exit 事件与事件流共同反映，这里只避免未处理的 error 崩进程 */
      });

      const session = new PiSession(
        spec.sessionId,
        child,
        piSessionModelChoices(options.models ?? [], spec.provider),
        (reported) => options.onOptions?.(spec.sessionId, reported),
        options.onTurnRef ? (turnRef, deliveryId) => options.onTurnRef?.(spec.sessionId, turnRef, deliveryId) : undefined,
        spec.workspaceRoot
      );

      if (spec.requirePromptReady) {
        const spawned = new Promise<void>((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        const preparation = (async (): Promise<Result<void, DomainError>> => {
          try {
            await withTimeout((async () => {
              await spawned;
              if (session.isDisposed()) throw new Error('Pi 会话已结束');
              if (branch) await session.fork(branch.turnRef!);
              await session.prepareManaged(spec.options, (ref) => options.onAgentSessionRef?.(spec.sessionId, ref));
              if (child.exitCode !== null || child.signalCode !== null) throw new Error('Pi 进程已退出');
            })(), 30_000, 'Pi 启动准备超时');
            void session.loadOptions();
            return { ok: true, value: undefined };
          } catch (error) {
            await session.dispose();
            return { ok: false, error: unavailable(`Pi 启动准备失败：${(error as Error).message}`) };
          }
        })();
        session.setPreparation(preparation);
        if (branch) {
          const ready = await preparation;
          if (!ready.ok) return ready;
        }
        return { ok: true, value: session };
      }

      if (branch) {
        // 先等进程起来、在原会话上 fork 成功，再报新会话 id；失败就收掉进程，worker 会退回新开 + 摘要
        try {
          await new Promise<void>((resolve, reject) => {
            child.once('spawn', () => resolve());
            child.once('error', (error) => reject(error));
          });
          await withTimeout(session.fork(branch.turnRef!), 30_000, 'Pi 分叉超时');
        } catch (error) {
          await session.dispose();
          return { ok: false, error: unavailable(`Pi 原生分叉失败：${(error as Error).message}`) };
        }
        const forked = await session.identify();
        if (forked) options.onAgentSessionRef?.(spec.sessionId, forked);
        const applied = await applyStartOptions(session, spec.options);
        if (!applied.ok) {
          await session.dispose();
          return applied;
        }
        void session.loadOptions();
        return { ok: true, value: session };
      }

      child.once('spawn', () => {
        void (async () => {
          const ref = await session.identify();
          if (ref) options.onAgentSessionRef?.(spec.sessionId, ref);
          const applied = await applyStartOptions(session, spec.options);
          if (!applied.ok) {
            await session.dispose();
            return;
          }
          await session.loadOptions();
        })();
      });

      return { ok: true, value: session };
    }
  } satisfies AgentRuntime;
}
