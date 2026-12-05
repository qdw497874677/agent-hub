import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { AttachmentInputDto, CapabilityDto, ModelSelection, SessionDto } from '../shell/api.ts';
import { api } from '../shell/api.ts';
import { checkAdd, filterCommands, formatBytes, mentionDraft, toInput, triggerAt, type SlashCommand } from './attachments.ts';
import { readDraft } from './commands.ts';
import type { ComposerCommand } from './commands-host.ts';
import { ComposerEditor, type ComposerEditorHandle } from './composer-editor.tsx';
import { OptionControls, OptionFeedbackNotice } from './options.tsx';
import { useSessionOptions } from './session-options.tsx';
import { coarsePointer } from '../shell/device.ts';
import { useOfflineNotice } from '../shell/workers.tsx';
import { ActionDot, OfflineNotice } from './composer-parts.tsx';
import { Icon } from './icons.tsx';
import { composerKeyAction, currentPlatform, sendKeyHint } from './composer-keys.ts';
import { useDisplaySettings } from './display-preferences.tsx';
import { useWorkbenchDraft } from './workbench-drafts.tsx';
import { useModelSwitch } from './model-switch.ts';
import { useQueryClient } from '@tanstack/react-query';
import { ComposerInlineContext, promptModelSelection, switchBlocksPrompt, deferredModel, setDeferredModel, useDeferredModel, type DeferredModel } from './model-choice.ts';


interface Props {
  readonly session: SessionDto;
  readonly agentLabel: string;
  readonly draft: string;
  readonly onDraftChange: (text: string) => void;
  /** 返回 false 表示没发出去：输入框和附件都原样留着，别让人重写一遍。 */
  readonly onSend: (text: string, attachments: readonly AttachmentInputDto[], modelSelection?: ModelSelection) => Promise<boolean | 'unknown'>;
  /**
   * 「发送并新建会话」（⌘/Ctrl+Shift+Enter）：草稿先照常走 onSend 发出去，发成功了才调它。
   * 宿主不传就退回普通发送，并在输入框下面说一句——手势只对硬件键盘有意义，不额外出按钮。
   */
  readonly onSendAndNew?: () => void | Promise<void>;
  readonly onInterrupt: () => void;
  readonly busy: boolean;
  readonly error: string | null;
  /** 「这一轮还在跑」：决定按钮是 ■ 还是 ↑。 */
  readonly awaiting: boolean;
  readonly canInterrupt?: boolean;
  /** 专注对话里盒子更大、能长高；画布右栏里它受限于 320px 宽。 */
  readonly large?: boolean;
  /** 已授权的专注页可让服务端持久排队，即使 Worker 离线。 */
  readonly allowOfflineSend?: boolean;
  /** agent 自己报上来的可调项（模型、思考强度、模式…），原样渲染。 */
  readonly onChangeOption: (optionId: string, value: string | boolean) => void | Promise<unknown>;
  readonly handoffConflict?: string;
  readonly disableModelSelection?: boolean;
  /** 这个 agent 收不收附件：denied 时按钮灰掉并说原因，limited 时提示怎么降级。 */
  readonly capability: CapabilityDto;
  /** `/` 命令面板里能选的动作。 */
  readonly commands: readonly SlashCommand[];
  /** `@` 选择器去哪个项目里找文件。 */
  readonly projectId: string;
  /**
   * 从 diff 里「引用到对话」：宿主已经算好了新草稿（原有文字一个字没动），
   * 这里负责写回输入框、收起还开着的 `@` 菜单、光标落到末尾。nonce 变了才做一次。
   */
  readonly quote?: { readonly text: string; readonly nonce: number; readonly focus?: boolean } | null;
  /** 输入框正上方的插槽（排队消息那一摞）。 */
  readonly above?: ReactNode;
  /**
   * 正在改一条排队消息（设计 01）：原文进输入框，主按钮变「保存」，Esc 取消。
   * 进入时把手上的草稿（文字和附件）先收起来，退出时放回；保存失败（409）时文字留在输入框。
   * onSave 抛错 = 没保存，错误文案显示在输入框下面。
   */
  readonly editing?: { readonly key: string; readonly text: string; readonly onSave: (text: string) => Promise<void>; readonly onCancel: () => void } | null;
}

/**
 * 输入与发送本来是一件事。
 *
 * 拆成「带边框的 textarea + 下面一排按钮」会让人用眼睛搬一次家，
 * 所以它们装在一个盒子里：写的地方无边框，发的地方是个圆点。
 *
 * 附件参考 opencode web：+ 选文件、粘贴/拖入图片、手机上直接拍照；
 * `@` 从项目里挑文件引用，`/` 调出命令。待发的附件以小卡片排在输入框上方，可逐个移除。
 */
export function Composer({
  session,
  agentLabel,
  onDraftChange,
  onSend,
  onSendAndNew,
  onInterrupt,
  busy,
  error,
  awaiting,
  canInterrupt = true,
  large = false,
  allowOfflineSend = false,
  onChangeOption,
  handoffConflict,
  disableModelSelection = false,
  capability,
  commands,
  projectId,
  quote,
  above,
  editing = null
}: Props) {
  // 模型清单要补上 hub 提供商的模型（`session.optionSpec` 里只有 agent 原生模型）。
  const sessionOptions = useSessionOptions(session.optionSpec, projectId, session.workerId, session.agentId);
  const [{ sendKey }] = useDisplaySettings();
  // 输入框是富文本编辑器（composer-editor.tsx），不受控：草稿字符串由 store 记账，编辑器只负责显示和输入。
  const area = useRef<ComposerEditorHandle>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const { store, entry } = useWorkbenchDraft(session.id);
  const [initial] = useState(entry.text);
  const [filled, setFilled] = useState(initial.trim() !== '');
  const items = entry.items;
  const [notice, setNotice] = useState<string | null>(null);
  const [trigger, setTrigger] = useState<ReturnType<typeof triggerAt>>(null);
  const [files, setFiles] = useState<readonly string[]>([]);
  const [active, setActive] = useState(0);
  const [dragging, setDragging] = useState(false);
  const originRef = useRef({ store, sessionId: session.id });
  originRef.current = { store, sessionId: session.id };
  const denied = capability.state === 'denied';

  // 输入框跟着内容长高、到 200px 就自己滚：交给 CSS（max-h + overflow-y:auto），编辑器不用量高度。

  useEffect(() => {
    const element = area.current;
    if (element && store.getEntry(session.id) === entry && element.text() !== entry.text && !element.composing()) {
      element.setText(entry.text);
      setFilled(entry.text.trim() !== '');
    }
  }, [entry.text, session.id]);

  useEffect(() => { setNotice(null); }, [session.id]);

  // diff 里引用了段代码：草稿由宿主拼好（保住原有文字、末尾补空格），这里把它推回不受控的输入框。
  // 顺带把 `@` 菜单收掉——引用里本来就带 `@`，菜单再浮着会让人以为还要挑文件。
  // 记下已经落过的那次 nonce：换会话重挂载时不能把上一条会话的引用又写一遍。
  const appliedQuote = useRef(quote?.nonce ?? null);
  const quoteNonce = quote?.nonce ?? null;
  const quoted = quote?.text;
  const focusQuote = quote?.focus ?? true;
  useEffect(() => {
    const element = area.current;
    if (!element || quoted === undefined || quoteNonce === null || appliedQuote.current === quoteNonce) return;
    appliedQuote.current = quoteNonce;
    element.setText(quoted, focusQuote);
    setFilled(quoted.trim() !== '');
    setTrigger(null);
  }, [quoteNonce, quoted, focusQuote]);

  // 改排队消息：进来时收起手上的草稿，换上原文；退出（保存 / 取消）时放回去。
  // 只有「保存成功」和「取消」会把 keepEditText 置假；宿主自己撤掉编辑（那条已经发出去了、保存 409）时，
  // 改到一半的字留在输入框，收起的草稿接在后面。
  const editKey = editing?.key ?? null;
  const editText = editing?.text ?? '';
  const stash = useRef<{ text: string; items: typeof items } | null>(null);
  const keepEditText = useRef(true);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const element = area.current;
    if (!element) return;
    if (editKey !== null) {
      const current = store.getEntry(session.id);
      if (stash.current === null) stash.current = { text: current.text, items: current.items };
      keepEditText.current = true;
      store.setItems(session.id, () => []);
      element.setText(editText, !coarsePointer());
      store.setText(session.id, editText);
      onDraftChange(editText);
      setFilled(editText.trim() !== '');
      setTrigger(null);
      return;
    }
    const saved = stash.current;
    if (saved === null) return;
    stash.current = null;
    const kept = keepEditText.current ? element.text() : '';
    if (keepEditText.current && notice === null) setNotice('这条已经发出去了，改的字留在输入框里');
    keepEditText.current = true;
    const text = kept.trim() === '' ? saved.text : saved.text.trim() === '' ? kept : `${kept}\n\n${saved.text}`;
    element.setText(text, false);
    store.setText(session.id, text);
    onDraftChange(text);
    store.setItems(session.id, () => saved.items);
    setFilled(text.trim() !== '');
  }, [editKey]);

  async function saveEdit(): Promise<void> {
    if (!editing || saving) return;
    const text = (area.current?.text() ?? '').trim();
    setSaving(true);
    setNotice(null);
    try {
      keepEditText.current = false;
      await editing.onSave(text);
    } catch (failure) {
      keepEditText.current = true;
      setNotice((failure as Error).message);
    } finally {
      setSaving(false);
    }
  }

  // `@` 选择器：每次查询变了就去问服务端；慢的旧回答不能盖掉新的。
  const mentionQuery = trigger?.kind === '@' ? trigger.query : null;
  useEffect(() => {
    if (mentionQuery === null) return;
    let stale = false;
    const timer = setTimeout(() => {
      api
        .projectFiles(projectId, mentionQuery, session.id)
        .then((result) => {
          if (!stale) setFiles(result.files);
        })
        .catch(() => {
          if (!stale) setFiles([]);
        });
    }, 80);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [mentionQuery, projectId]);

  const options: readonly { key: string; label: string; hint: string; disabled?: boolean; pick: () => void }[] =
    trigger === null
      ? []
      : trigger.kind === '/'
        ? filterCommands(commands, trigger.query).map((command) => ({
            key: `${(command as ComposerCommand).source ?? '运行时'}:${command.name}`,
            label: `/${command.name}`,
            hint: `${(command as ComposerCommand).source ?? '运行时'} · ${command.hint}`,
            disabled: (command as ComposerCommand).disabled,
            pick: () => runCommand(command)
          }))
        : denied
          ? []
          : files.map((path) => ({ key: path, label: path, hint: '', pick: () => pickFile(path) }));

  const offline = useOfflineNotice(session.workerId);
  const modelSwitch = useModelSwitch(session.id, session.agentId, projectId);
  const queryClient = useQueryClient();
  const deferred = useDeferredModel(session.id);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const inline = useMemo(() => ({ slot, running: awaiting }), [slot, awaiting]);

  // 本轮还在跑时选的同来源模型：这一轮结束就切，下一条消息用新模型。
  useEffect(() => {
    if (session.agentId === 'opencode' || awaiting || deferred?.kind !== 'option') return;
    setDeferredModel(session.id, null);
    void Promise.resolve(onChangeOption(deferred.optionId, deferred.model)).catch(() => undefined);
  }, [awaiting, deferred, session.id]);

  /** 跨来源的待切换：先切（重启运行时），等运行时报告新模型，再发送。没切成就不发，草稿留着。 */
  async function applyRestart(choice: Extract<DeferredModel, { kind: 'restart' }>): Promise<boolean> {
    setDeferredModel(session.id, { ...choice, applying: true });
    await modelSwitch.change({ model: choice.model }, choice.original);
    const key = ['model-switch', session.id];
    const read = () => queryClient.getQueryData<{ state?: string; writing?: boolean }>(key);
    for (let i = 0; i < 240; i++) {
      const state = read();
      if (state?.state === 'available' && !state.writing) break;
      if (state && state.state !== 'restarting' && !state.writing) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (deferredModel(session.id)?.model === choice.model) setDeferredModel(session.id, null);
    // 只有运行时真的报告了新模型才算切好；否则不发，原因看输入框上方的切换状态。
    const fresh = queryClient.getQueryData<SessionDto>(['session', session.id]);
    const observed = fresh?.optionSpec.find((option) => option.category === 'model')?.current;
    const ok = read()?.state === 'available' && fresh?.model === choice.model && observed === choice.model;
    if (!ok) setNotice('模型没有切换成功，消息未发送');
    return ok;
  }
  const switchBlocksSend = switchBlocksPrompt(session.agentId, modelSwitch.blocked, modelSwitch.state, disableModelSelection ? undefined : entry.modelSelection);
  const canSend = (filled || items.length > 0) && !busy && !entry.pending && !switchBlocksSend && (allowOfflineSend || offline === null);

  /**
   * `@` / `/` 只看光标所在这一段里光标前的字（和原来 textarea 的「光标前」同一条规则）；
   * `/` 命令还要求是整段草稿的第一段。trigger.start 记成编辑器坐标，替换时直接用。
   */
  function refreshTrigger(): void {
    const element = area.current;
    if (!element) return;
    const context = element.context();
    const local = context ? triggerAt(context.before, context.before.length) : null;
    const next = local && context && (local.kind === '@' || context.first) ? { ...local, start: context.blockStart + local.start } : null;
    setTrigger((current) => (current?.kind === next?.kind && current?.query === next?.query && current?.start === next?.start ? current : next));
    setActive(0);
  }

  function replaceTrigger(insert: string): void {
    const element = area.current;
    if (!element || trigger === null) return;
    const caret = element.context()?.caret ?? trigger.start;
    // replace 会走编辑器的 onUpdate → 记草稿、通知宿主，和打字是同一条路
    element.replace(trigger.start, Math.max(trigger.start, caret), insert);
    setTrigger(null);
    element.focus();
  }

  function pickFile(path: string): void {
    replaceTrigger('');
    setNotice(store.addItem(session.id, mentionDraft(path)));
  }

  function runCommand(command: SlashCommand): void {
    if ((command as ComposerCommand).disabled) return;
    if (command.insert !== undefined) {
      replaceTrigger(command.insert);
      area.current?.focus();
      return;
    }
    const original = area.current?.text();
    Promise.resolve().then(() => command.run()).then(
      () => { if (area.current?.text() === original) replaceTrigger(''); setNotice(null); },
      (failure: unknown) => { setTrigger(null); setNotice((failure as Error).message); }
    );
  }

  async function addFiles(list: readonly File[]): Promise<void> {
    if (list.length === 0) return;
    if (denied) {
      setNotice(capability.reason ?? `${agentLabel} 不接收附件`);
      return;
    }
    const origin = session.id;
    let problem: string | null = null;
    for (const file of list) {
      const kind = file.type.startsWith('image/') ? 'image' : 'file';
      const reason = checkAdd(store.getEntry(origin).items, { kind, name: file.name, bytes: file.size });
      if (reason) { problem = reason; continue; }
      try {
        const item = await readDraft(file);
        problem = store.addItem(origin, item) ?? problem;
      } catch (failure) {
        problem = (failure as Error).message;
      }
    }
    if (originRef.current.store === store && originRef.current.sessionId === origin) setNotice(problem);
  }

  function cancelEdit(): void {
    if (!editing) return;
    keepEditText.current = false;
    setNotice(null);
    editing.onCancel();
  }

  async function send(): Promise<void> {
    if (editing) {
      await saveEdit();
      return;
    }
    await dispatch(onSend);
  }

  /**
   * 先发、再新建：发送走的是同一条 onSend（排队、回执、失败把文字还回来都不绕开），
   * 只有真的发出去了才请宿主去派生新会话。失败就留在原地，草稿不丢。
   */
  async function sendAndNew(): Promise<void> {
    const sent = await dispatch(onSend);
    if (!sent) return;
    if (onSendAndNew === undefined) {
      // 没有这个能力的会话（比如还没接上的旧入口）：照常发送，但明说一句，别让人以为新建了
      setNotice('这条会话不支持「发送后新建」，已经照常发送');
      return;
    }
    try {
      await onSendAndNew();
    } catch (failure) {
      setNotice((failure as Error).message);
    }
  }

  /** 发出去的那一下：清空输入框与附件；没发出去就原样还回去。 */
  async function dispatch(action: (text: string, attachments: readonly AttachmentInputDto[], modelSelection?: ModelSelection) => Promise<boolean | 'unknown'>): Promise<boolean> {
    if (busy || switchBlocksSend || (!allowOfflineSend && offline !== null)) return false;
    const pendingModel = session.agentId === 'opencode' ? undefined : deferredModel(session.id);
    if (pendingModel?.kind === 'restart') {
      if (pendingModel.applying || !(filled || items.length > 0)) return false;
      if (!(await applyRestart(pendingModel))) return false;
    }
    const claim = store.claim(session.id);
    if (!claim) return false;
    area.current?.setText('');
    setFilled(false);
    setTrigger(null);
    let sent = false;
    let consumed = false;
    try {
      const result = await action(claim.text.trim(), claim.items.map(toInput), disableModelSelection ? undefined : promptModelSelection(session.agentId, claim.modelSelection));
      if (result === 'unknown') {
        consumed = true;
        return false;
      }
      sent = result;
      if (sent) setNotice(null);
      return sent;
    } catch (failure) {
      setNotice((failure as Error).message);
      return false;
    } finally {
      store.finish(claim, sent || consumed);
    }
  }

  function onPasteFiles(pasted: File[]): boolean {
    if (pasted.length === 0) return false;
    void addFiles(pasted);
    return true;
  }

  /** 编辑器里按下的键：发送 / 发送并新建 / 命令面板导航。返回 true 表示吃掉了这一下。 */
  function onEditorKey(event: KeyboardEvent): boolean {
    if (event.isComposing || event.keyCode === 229 || area.current?.composing()) return false;
    const action = composerKeyAction(event, sendKey, coarsePointer());
    // 发送并新建排在命令面板前面：这是明确要发消息的手势，不该被弹出列表吃掉
    if (action === 'send-and-new') {
      if (editing) {
        void saveEdit();
        return true;
      }
      void sendAndNew();
      return true;
    }
    if (options.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActive((index) => (index + step + options.length) % options.length);
        return true;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        options[Math.min(active, options.length - 1)]?.pick();
        return true;
      }
      if (event.key === 'Escape') {
        setTrigger(null);
        return true;
      }
    }
    if (action === 'send') {
      void send();
      return true;
    }
    if (editing && event.key === 'Escape' && !event.isComposing) {
      cancelEdit();
      return true;
    }
    return false;
  }

  function onDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragging(false);
    void addFiles([...event.dataTransfer.files]);
  }

  const attachTitle = denied
    ? (capability.reason ?? `${agentLabel} 不接收附件`)
    : capability.state === 'limited' && capability.reason
      ? `添加附件（${capability.reason}）`
      : '添加图片或文件（也可以粘贴、拖进来）';

  return (
    <ComposerInlineContext.Provider value={inline}>
    <div className="relative" data-model-picker-focus-scope>
      {error ? <p className="mb-1 text-meta text-rust">{error}</p> : null}
      {entry.recovery.length > 0 ? <p className="mb-1 text-meta text-rust">发送失败的草稿已保留。请先清空当前草稿，<button type="button" className="underline" onClick={() => store.recover(session.id)}>恢复旧草稿</button>（{entry.recovery.length}）</p> : null}
      <OfflineNotice text={offline} />
      <OptionFeedbackNotice sessionId={session.id} options={session.optionSpec} savedModel={session.model} agentId={session.agentId} projectId={projectId} disableModelSelection={disableModelSelection} />
      {session.agentId !== 'opencode' && deferred ? <DeferredModelBar choice={deferred}
        onUndo={() => { setDeferredModel(session.id, null); area.current?.focus(); }}
        onNow={deferred.kind === 'restart' && !deferred.applying ? () => { void applyRestart(deferred); } : undefined} /> : null}
      <div ref={setSlot} data-testid="composer-inline" />
      {above}
      {options.length > 0 ? (
        <ul
          role="listbox"
          aria-label={trigger?.kind === '/' ? '命令' : '项目文件'}
          className="absolute bottom-full left-0 z-20 mb-1 max-h-60 w-full overflow-y-auto rounded-lg border border-border glass-overlay pop-in py-1 shadow-overlay"
        >
          <li role="presentation" className="px-3 pt-1 pb-1 text-[11px] text-tertiary">{trigger?.kind === '/' ? '命令' : '文件'}</li>
          {options.map((option, index) => (
            <li key={option.key} role="option" aria-selected={index === active} className="px-1">
              <button
                type="button"
                disabled={option.disabled}
                aria-disabled={option.disabled}
                className={`flex min-h-11 w-full items-center gap-2 rounded-control px-2 py-2.5 text-left text-sub disabled:opacity-50 md:min-h-0 md:py-1.5 ${
                  index === active ? 'bg-selected text-primary' : 'text-secondary hover:bg-hover'
                }`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={option.pick}
              >
                <Icon name={trigger?.kind === '/' ? 'command' : 'file'} size={13} className="text-tertiary" />
                <span className={`font-mono ${trigger?.kind === '/' ? 'shrink-0' : 'truncate'}`}>{option.label}</span>
                {option.hint ? (
                  <span className="ml-auto min-w-0 truncate text-right text-meta text-tertiary">{option.hint}</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div
        data-testid="composer-surface"
        className={`rounded-[var(--radius-composer)] border glass-surface py-2 focus-within:border-fg/20 motion-safe:transition-[border-color] motion-safe:duration-[var(--dur-fast)] ${large ? 'px-3 pt-3 shadow-composer' : 'px-2.5'} ${
          dragging ? 'border-ring' : 'border-input'
        }`}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        {items.length > 0 ? (
          <ul aria-label="待发送的附件" className="mb-2 flex flex-wrap gap-1.5">
            {items.map((item) => (
              <li
                key={item.id}
                className="group flex max-w-[220px] items-center gap-1.5 rounded-sm border border-hair bg-canvas/60 py-1 pr-1 pl-1.5 text-meta text-secondary"
              >
                {item.kind === 'image' && item.preview ? (
                  <img src={item.preview} alt="" className="size-8 shrink-0 rounded-sm object-cover" />
                ) : (
                  <span className="shrink-0 font-mono text-tertiary">{item.kind === 'mention' ? '@' : '▤'}</span>
                )}
                <span className="min-w-0 truncate font-mono" title={item.kind === 'mention' ? item.path : item.name}>
                  {item.kind === 'mention' ? item.path : item.name}
                </span>
                {item.kind !== 'mention' ? <span className="shrink-0 text-tertiary">{formatBytes(item.bytes)}</span> : null}
                <button
                  type="button"
                  aria-label={`移除 ${item.kind === 'mention' ? item.path : item.name}`}
                  className="grid size-[44px] shrink-0 place-items-center rounded-sm text-tertiary hover:bg-card hover:text-primary md:pointer-fine:size-5 [@media(any-pointer:coarse)]:!size-[44px]"
                  onClick={() => store.setItems(session.id, (current) => current.filter((other) => other.id !== item.id))}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <ComposerEditor
          ref={area}
          initial={initial}
          keyShortcuts={
            onSendAndNew === undefined
              ? 'Meta+Enter Control+Enter'
              : 'Meta+Enter Control+Enter Meta+Shift+Enter Control+Shift+Enter'
          }
          className={`w-full max-h-[200px] overflow-y-auto bg-transparent text-primary outline-none ${large ? 'text-chat min-h-[52px]' : 'text-body min-h-[44px]'}`}
          placeholder={editing ? '改这条排队消息…' : coarsePointer() ? '接着说…（@ 引用文件，/ 命令）' : `接着说…（@ 引用文件，/ 命令，${sendKeyHint(currentPlatform(), sendKey)}）`}
          onText={(text) => {
            setFilled(text.trim() !== '');
            store.setText(session.id, text);
            onDraftChange(text);
            refreshTrigger();
          }}
          onCaret={refreshTrigger}
          onBlur={() => setTrigger(null)}
          onKeyDown={onEditorKey}
          onPasteFiles={onPasteFiles}
        />
        {notice ? <p className="mt-1 text-meta text-rust">{notice}</p> : null}
        <div data-testid="composer-controls" className="mt-2 flex items-center justify-between gap-2 pt-1">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <button
              type="button"
              aria-label="添加附件"
              title={attachTitle}
              disabled={denied}
              className="grid h-[44px] w-[44px] shrink-0 place-items-center rounded-sm text-sub text-tertiary hover:bg-card-raised hover:text-primary disabled:opacity-30 md:h-7 md:w-7"
              onClick={() => filePicker.current?.click()}
            >
              <Icon name="paperclip" size={16} />
            </button>
            {coarsePointer() ? (
              <button
                type="button"
                aria-label="拍照"
                title={attachTitle}
                disabled={denied}
                className="hidden size-[44px] shrink-0 place-items-center rounded-sm text-sub text-tertiary hover:bg-card-raised hover:text-primary disabled:opacity-30 sm:grid md:pointer-fine:size-7 [@media(any-pointer:coarse)]:!size-[44px]"
                onClick={() => camera.current?.click()}
              >
                <Icon name="camera" size={16} />
              </button>
            ) : null}
            <input
              ref={filePicker}
              type="file"
              multiple
              hidden
              data-testid="attach-input"
              onChange={(event) => {
                void addFiles([...(event.target.files ?? [])]);
                event.target.value = '';
              }}
            />
            <input
              ref={camera}
              type="file"
              accept="image/*"
              capture="environment"
              hidden
              onChange={(event) => {
                void addFiles([...(event.target.files ?? [])]);
                event.target.value = '';
              }}
            />
            <OptionControls
              disableModelSelection={disableModelSelection}
              session={session}
              projectId={projectId}
              sessionId={session.id}
              agentLabel={agentLabel}
              options={sessionOptions.options}
              values={session.options}
              onChange={onChangeOption}
              handoffConflict={handoffConflict}
              compact
              mobileLayout
            />
          </div>
          {editing ? (
            <span className="flex shrink-0 items-center gap-1.5">
              <button type="button" data-testid="composer-edit-cancel" aria-keyshortcuts="Escape" className="inline-flex min-h-[44px] items-center px-2 text-meta text-tertiary hover:text-primary md:min-h-7" onClick={cancelEdit}>
                {coarsePointer() ? '取消' : 'Esc 取消'}
              </button>
              <button type="button" data-testid="composer-save" disabled={saving || (!filled && editText.trim() === '')} className="inline-flex min-h-[44px] items-center rounded-control bg-brand px-3 text-meta font-medium text-brand-fg hover:bg-brand/90 disabled:opacity-50 md:min-h-7" onClick={() => void saveEdit()}>
                {saving ? '保存中…' : '保存'}
              </button>
            </span>
          ) : <ActionDot
            running={awaiting}
            canInterrupt={canInterrupt}
            canSend={canSend}
            offline={allowOfflineSend && offline !== null}
            onSend={() => void send()}
            onInterrupt={onInterrupt}
            size={large ? 'md' : 'sm'}
          />}
        </div>
      </div>
    </div>
    </ComposerInlineContext.Provider>
  );
}

/** 输入框上方一行：还没生效的模型选择。撤销随时可点；跨来源的可以「现在切换」。 */
function DeferredModelBar({ choice, onUndo, onNow }: { readonly choice: DeferredModel; readonly onUndo: () => void; readonly onNow?: () => void }) {
  const applying = choice.kind === 'restart' && choice.applying === true;
  const text = applying ? `正在切换到 ${choice.label}…`
    : choice.kind === 'restart' ? `发送时切换到 ${choice.label}，会重启运行时`
    : `本轮结束后切换到 ${choice.label}`;
  const link = 'min-h-[44px] shrink-0 text-link hover:underline md:min-h-0 focus-visible:outline-2 focus-visible:outline-ring';
  return <div role="status" data-testid="model-switch-deferred" data-kind={choice.kind} data-applying={applying || undefined}
    className="mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 rounded-lg border border-hair glass-surface pop-in px-3 py-1.5 text-meta text-secondary">
    <span className="min-w-0 flex-1 truncate" title={text}>{text}</span>
    {onNow ? <button type="button" className={link} onClick={onNow}>现在切换</button> : null}
    {applying ? null : <button type="button" className={link} onClick={onUndo}>撤销</button>}
  </div>;
}
