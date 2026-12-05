import { useEffect, useRef, useState } from 'react';
import type { RuntimeOptionDto } from '../shell/api.ts';
import { SessionModelPicker, type SessionModelRow } from './session-model-picker.tsx';
import type { ModelItem } from './model-list.ts';
import { modelScope, sameModelScope } from './model-scope.ts';
import { providerOf } from './model-list.ts';
import { useOptionFeedback } from './option-feedback.tsx';
import { useHandoffCandidates } from './agent-handoff.tsx';
import type { SessionDto } from '../shell/api.ts';
import { useNewSessionWithModel } from '../shell/new-session-with-model.ts';
import { useNarrow } from '../shell/device.ts';
import { DialogShell, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../shell/dialog-shell.tsx';
import { useModelSwitch } from './model-switch.ts';
import { createPortal } from 'react-dom';
import { modelPick, switchBlocksPrompt, setDeferredModel, useComposerInline, useDeferredModel } from './model-choice.ts';
import { useQuery } from '@tanstack/react-query';
import { sessionStartupApi } from '../shell/api.ts';
import { useWorkers } from '../shell/workers.tsx';
import { retainSessionModelFreshness } from './session-model-freshness.ts';
import { useWorkbenchDraft } from './workbench-drafts.tsx';

interface Props {
  readonly options: readonly RuntimeOptionDto[];
  readonly values: Readonly<Record<string, string | boolean>>;
  readonly onChange: (optionId: string, value: string | boolean) => void | Promise<unknown>;
  /** 卡片里空间只有 320px：只留模型、Agent、模式与思考强度，其余在检查器里。 */
  readonly compact?: boolean;
  readonly mobileLayout?: boolean;
  readonly disabled?: boolean;
  readonly sessionId: string;
  readonly agentLabel: string;
  readonly session: SessionDto;
  readonly projectId: string;
  /** 已知存在发送、排队、进行中或未核对的回合。只限制跨 Agent，不改变已存在的模型与发送行为。 */
  readonly handoffConflict?: string;
  /** 已知不支持逐条选模型时隐藏入口，不影响不带选择的发送。 */
  readonly disableModelSelection?: boolean;
}

const COMPACT_CATEGORIES: readonly string[] = ['model', 'agent', 'mode', 'thought_level'];
/** 底栏顺序：先选模型，再选 agent/模式，最后是思考强度。 */
const COMPACT_ORDER: readonly string[] = ['model', 'thought_level', 'agent', 'mode'];

export function currentOf(
  options: readonly RuntimeOptionDto[],
  values: Readonly<Record<string, string | boolean>>,
  option: RuntimeOptionDto
): string | boolean {
  return values[option.id] ?? option.current ?? options.length === 0;
}

/**
 * 可调项不是我们发明的清单，是 agent 报上来的清单（ACP 的 config options）。
 *
 * 所以这里**没有**任何硬编码的选项名或候选值：agent 报几条就画几条，
 * 报未知 category 也照画（收在「其它」里），换模型后候选项变了也跟着变。
 * 这与 ADR 0003「模型清单来自 agent」是同一条纪律。
 */
/** 输入框底栏里的可调项画成小胶囊：透明底、细边、悬停才加深（参照 t3code 的 composer chips）。 */
const CHIP = 'rounded-full border border-hair bg-transparent px-2.5 hover:bg-hover';


export function OptionControls({ options, values, onChange, sessionId, agentLabel, session, projectId, compact = false, mobileLayout = false, disabled = false, handoffConflict, disableModelSelection = false }: Props) {
  const { store, entry } = useWorkbenchDraft(sessionId);
  const feedback = useOptionFeedback(sessionId);
  const modelSwitch = useModelSwitch(sessionId, session.agentId, projectId);
  // 专注页的输入框：跨来源切换与换 Agent 的确认都内嵌在输入框上方，不弹框（参照 t3code）。
  const inline = useComposerInline();
  const deferred = useDeferredModel(sessionId);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [manualSwitch, setManualSwitch] = useState<{ target: string; original: string } | null>(null);
  // Only retain proof established in this opening, for the same worker and model.
  const verified = useRef<{ key: string; agent: boolean; model: boolean } | null>(null);
  const workers = useWorkers();
  const startup = useQuery({ queryKey: ['session-startup', sessionId], queryFn: () => sessionStartupApi.get(sessionId),
    enabled: pickerOpen, retry: false, staleTime: 0, refetchInterval: pickerOpen ? 5000 : false, refetchIntervalInBackground: false });
  const modelFeedback = feedback[options.find((option) => option.category === 'model')?.id ?? 'model'];
  const handoff = useHandoffCandidates(session, projectId, !!inline?.slot, handoffConflict ?? (modelSwitch.blocked ? '模型切换状态未确认，暂不能交接' : undefined)
    ?? (modelFeedback?.state === 'pending' ? '正在等待模型切换回执，暂不能交接'
      : modelFeedback?.state === 'unconfirmed' && modelFeedback.observed === undefined ? '当前模型切换结果未确认，请重新查看设置后再交接' : undefined));
  const openNewSession = useNewSessionWithModel();
  const narrow = useNarrow();
  const mobile = compact && mobileLayout && narrow;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!settingsOpen) return;
    const dismiss = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setSettingsOpen(false); };
    window.addEventListener('pointerdown', dismiss);
    return () => window.removeEventListener('pointerdown', dismiss);
  }, [settingsOpen]);
  // 一次请求没回来之前，这个可调项显示“切换中…”，但绝不显示还没被确认的目标值。
  const [pending, setPending] = useState<Readonly<Record<string, true>>>({});
  const runChange = (optionId: string, value: string | boolean) => {
    const result = onChange(optionId, value);
    if (!(result instanceof Promise)) return;
    setPending((current) => ({ ...current, [optionId]: true }));
    const clear = () =>
      setPending((current) => {
        if (current[optionId] !== true) return current;
        const next = { ...current };
        delete next[optionId];
        return next;
      });
    // 失败由调用方呈现；这里只负责把“切换中”收掉，别留下未处理的 rejection。
    void result.then(clear, clear);
  };
  const hasModel = options.some((option) => option.category === 'model');
  const availableOptions: readonly RuntimeOptionDto[] = hasModel ? options : [
    { id: 'model', label: '模型', category: 'model', kind: 'select', current: '', choices: [] },
    ...options
  ];
  const visible = compact
    ? availableOptions
        .filter((option) => COMPACT_CATEGORIES.includes(option.category))
        .slice()
        .sort((left, right) => COMPACT_ORDER.indexOf(left.category) - COMPACT_ORDER.indexOf(right.category))
    : availableOptions;
  if (visible.length === 0) return null;

  const controls = visible.map((option) => {
        const status = feedback[option.id];
        // 模型的 options 是保存的启动设置，只有 optionSpec.current 是运行时报告的值。
        const current = !hasModel && option.category === 'model' ? ''
          : status?.state === 'pending' ? status.original
          : option.category === 'model' ? option.current : currentOf(options, values, option);
        const waiting = pending[option.id] === true || status?.state === 'pending';
        if (option.kind === 'boolean') {
          return (
            <label
              key={option.id}
              className="flex min-h-[44px] min-w-[44px] items-center gap-1 text-meta text-tertiary md:min-h-0"
              title={option.description ?? option.label}
            >
              <input
                type="checkbox"
                aria-label={option.label}
                checked={current === true}
                disabled={disabled || waiting || modelSwitch.blocked}
                aria-busy={waiting || undefined}
                onChange={(event) => runChange(option.id, event.target.checked)}
              />
              {option.label}
            </label>
          );
        }
        const items = flatChoices(option);
        if (option.category === 'model') {
          if (session.agentId === 'opencode' && disableModelSelection) return null;
          const currentModel = modelSwitch.blocked && modelSwitch.state?.original ? modelSwitch.state.original : String(current);
          const proofKey = JSON.stringify([sessionId, session.workerId, session.agentId, currentModel, session.model]);
          if (!pickerOpen || verified.current?.key !== proofKey) verified.current = null;
          const freshnessInput = { open: pickerOpen, startup: startup.data?.state,
            startupFetching: startup.isFetching, startupError: startup.isError,
            workerId: session.workerId, workerState: workers.byId(session.workerId)?.state, workersFailed: workers.failed,
            agentId: session.agentId, switchState: modelSwitch.state?.state, switchChecking: modelSwitch.eligibilityChecking || modelSwitch.blocked || waiting || status?.state === 'unconfirmed',
            reportedModel: currentModel, savedModel: session.model };
          const previous = verified.current;
          const freshness = retainSessionModelFreshness(freshnessInput, previous, modelSwitch.blocked || waiting || status?.state === 'unconfirmed');
          // Drop proof immediately on changed association, worker loss, failed read or changed state.
          verified.current = pickerOpen ? { key: proofKey, agent: freshness.agent, model: freshness.model } : null;
          const uncertain = status?.state === 'unconfirmed' && status.observed === undefined;
          const canStartNew = openNewSession !== null && session.taskId !== null && session.kind !== 'side' && !session.parentSessionId && !!session.workerId && (!!session.workspaceId || !!session.groupId);
          const unique = [...new Map(items.map((item) => [item.value, item])).values()].filter((item) => item.value !== '');
          const rows: SessionModelRow[] = session.agentId === 'opencode'
            ? unique.map((item) => {
              const provider = providerOf({ ...item, group: undefined });
              return {
                id: item.value, label: item.label, keywords: item.keywords,
                source: `${modelScope(item.value).kind === 'hub' ? 'Hub' : '本机'}${provider === '其它' ? '' : ` · ${provider}`}`,
                unavailable: item.disabled ? item.description ?? '运行时不允许选择此模型' : undefined,
                detail: '选择后随下一条消息发送。',
                select: () => { if (!disabled && !item.disabled) store.setModelSelection(sessionId, { agentId: session.agentId, model: item.value }); }
              };
            })
            : unique.map((item) => {
              const crossScope = currentModel !== '' && !sameModelScope(item.value, currentModel);
              const provider = providerOf(item);
              const unavailable = item.disabled ? item.description ?? '运行时不允许选择此模型'
                : modelSwitch.checking ? '正在核对切换资格'
                : modelSwitch.blocked ? '模型切换状态未确认，请重新查看'
                : waiting ? '正在等待模型切换回执'
                : uncertain ? '当前切换结果未确认，请重新查看设置'
                : !currentModel ? '当前模型未确认，暂不能切换'
                : crossScope && !canStartNew ? '不同来源，当前会话不能切换；此处暂不能新建会话' : undefined;
              return {
                id: item.value, label: item.label, keywords: item.keywords,
                source: `${modelScope(item.value).kind === 'hub' ? 'Hub' : '本机'}${provider === '其它' ? '' : ` · ${provider}`}`,
                unavailable, checking: !item.disabled && modelSwitch.checking,
                newSession: crossScope && !unavailable,
                detail: crossScope ? '不同来源，不能在当前会话切换。用此模型新开会话，不带旧对话。' : item.description ?? item.meta,
                select: () => {
                  if (unavailable || disabled) return;
                  if (crossScope) { openNewSession?.(session, item.value); return; }
                  const pick = modelPick({ same: item.value === currentModel, restart: false, running: inline?.running === true, inline: !!inline?.slot });
                  if (pick === 'clear') { setDeferredModel(sessionId, null); return; }
                  if (pick === 'defer-option') { setDeferredModel(sessionId, { kind: 'option', optionId: option.id, model: item.value, label: item.label }); return; }
                  setDeferredModel(sessionId, null);
                  runChange(option.id, item.value);
                }
              };
            });
          const targetRow = status && rows.find((row) => row.id === status.target);
          const target = targetRow ? `${targetRow.label} · ${targetRow.source}` : status && String(status.target);
          const deferredRow = deferred && rows.find((row) => row.id === deferred.model);
          const nextText = deferred ? (deferred.kind === 'restart' ? '发送时切换' : '本轮结束后切换')
            : status?.state === 'pending' ? '等待切换回执'
            : status?.state === 'saved' && status.target !== currentModel ? '待下次启动生效'
            : status?.state === 'unconfirmed' ? '切换未确认'
            : session.model && session.model !== currentModel ? '保存的启动模型' : undefined;
          const nextTarget = status && ['pending', 'saved', 'unconfirmed'].includes(status.state) ? target : session.model;
          if (session.agentId === 'opencode') rows.unshift({
            id: '', label: '沿用会话模型', source: '会话', detail: '不为此消息指定模型，沿用会话设置。',
            select: () => { if (!disabled) store.setModelSelection(sessionId); }
          });
          const selected = entry.modelSelection?.agentId === 'opencode' ? entry.modelSelection.model : undefined;
          const canManualSwitch = session.agentId === 'opencode' && !!selected && !!currentModel && currentModel === session.model
            && !sameModelScope(currentModel, selected) && modelSwitch.state?.state === 'available'
            && !(modelSwitch.state.hotSource === currentModel && modelSwitch.state.hotModels?.includes(selected));
          return (
            <div key={`${sessionId}:${option.id}`} className="flex min-w-0 items-center gap-1">
            <SessionModelPicker
              current={{ id: session.agentId, label: agentLabel, rows, notice: session.agentId === 'opencode' ? undefined : !hasModel ? { text: '运行时未报告模型', warning: true }
                : !currentModel && !nextText ? { text: '当前模型未确认', warning: true }
                : undefined }}
              currentModel={currentModel} startupModel={session.model} draftModel={session.agentId === 'opencode' ? entry.modelSelection?.agentId === session.agentId ? entry.modelSelection.model : '' : undefined} freshness={freshness} onOpenChange={setPickerOpen} alternatives={handoff.alternatives} catalogNotice={handoff.notice}
              next={session.agentId === 'opencode' ? undefined : deferred && deferredRow ? { text: nextText!, target: `${deferredRow.label} · ${deferredRow.source}` } : nextText && nextTarget ? { text: nextText, target: nextTarget } : undefined} disabled={disabled} pending={waiting} onOpen={modelSwitch.recheckEligibility}
              className={`${compact ? `min-w-[44px] ${mobile ? 'min-h-[44px] flex-1 basis-0' : 'shrink basis-auto option-control'} ${CHIP}` : 'rounded-sm border border-hair bg-card px-1 py-0.5'} max-w-[180px] text-meta text-secondary outline-none hover:border-strong focus:border-ring`}
            />
            {canManualSwitch ? <button type="button" data-testid="manual-model-switch" className="min-h-[44px] whitespace-nowrap text-meta text-link underline md:min-h-0" disabled={disabled} onClick={() => setManualSwitch({ target: selected!, original: currentModel })}>手动切换…</button> : null}
            {manualSwitch ? <DialogShell title="手动切换模型" testId="manual-model-switch-confirm" onClose={() => setManualSwitch(null)}
              footer={<><button type="button" className={SECONDARY_BUTTON} onClick={() => setManualSwitch(null)}>取消</button><button type="button" className={PRIMARY_BUTTON} disabled={!canManualSwitch || selected !== manualSwitch.target || currentModel !== manualSwitch.original} onClick={() => { const choice = manualSwitch; setManualSwitch(null); void modelSwitch.change({ model: choice.target }, choice.original); }}>确认重启并切换</button></>}>
              <p className="text-sub text-secondary">将重启运行时以切换到 {manualSwitch.target}，保留对话和草稿。请先撤销排队消息并等待当前工作结束；无法安全切换时不会继续。</p>
            </DialogShell> : null}
            </div>
          );
        }
        // 短清单走原生 <select>，塞不进额外一行说明，就把说明放进控件的 title。
        const title = option.description ?? option.label;
        return (
          <label key={option.id} className={mobile ? 'flex items-center justify-between gap-2' : 'contents'}>
            {mobile ? <span className="shrink-0 text-meta text-secondary">{option.category === 'thought_level' ? '思考强度' : option.category === 'mode' ? '模式' : option.label}</span> : null}
          <select
            aria-label={option.label}
            title={title}
            data-category={option.category}
            className={`${mobile ? 'max-w-[180px]' : option.category === 'agent' ? 'max-w-[112px]' : 'max-w-[72px] sm:max-w-[132px]'} ${compact ? `${mobile ? '' : 'option-control'} appearance-none ${CHIP}` : 'rounded-sm border border-hair bg-card px-1 py-0.5'} min-h-[44px] min-w-[44px] md:min-h-0 truncate text-meta text-secondary outline-none hover:border-strong focus:border-ring`}
            value={String(current)}
            disabled={disabled || waiting || modelSwitch.blocked}
            aria-busy={waiting || undefined}
            // 下拉里选东西不该顺手把卡片拖走
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onChange={(event) => runChange(option.id, event.target.value)}
          >
            <>
                {option.choices.length === 0 ? <option value={String(current)}>{String(current)}</option> : null}
                {option.choices.map((choice, index) =>
                  choice.kind === 'group' ? (
                    <optgroup key={`${option.id}-${index}`} label={choice.label}>
                      {choice.values.map((value) => (
                        <option key={value.value} value={value.value} disabled={value.metadata?.selectable === false}>
                          {value.label}
                        </option>
                      ))}
                    </optgroup>
                  ) : (
                    <option key={choice.value.value} value={choice.value.value} disabled={choice.value.metadata?.selectable === false}>
                      {choice.value.label}
                    </option>
                  )
                )}
            </>
          </select></label>
        );
      });
  return <>
    <div ref={root} data-testid={compact ? 'option-controls-compact' : 'option-controls'} className={`relative flex min-w-0 items-center gap-0.5 ${compact ? 'flex-1 flex-nowrap' : 'flex-wrap'}`}
      onKeyDown={(event) => { if (event.key === 'Escape' && settingsOpen) { event.stopPropagation(); setSettingsOpen(false); root.current?.querySelector<HTMLButtonElement>('[data-testid="session-options-trigger"]')?.focus(); } }}>
      {mobile ? controls.filter((_, index) => visible[index]?.category === 'model') : controls}
      {mobile && settingsOpen ? <div data-testid="session-options-panel" className="absolute bottom-full right-0 z-20 mb-2 flex w-64 max-w-[80vw] flex-col gap-1 rounded-lg border border-border glass-overlay pop-in p-3 shadow-overlay">{controls.filter((_, index) => visible[index]?.category !== 'model')}{visible.every((option) => option.category === 'model') ? <p className="text-meta text-tertiary">当前会话没有其他可调选项</p> : null}</div> : null}
      {mobile ? <button type="button" data-testid="session-options-trigger" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((open) => !open)} className="min-h-[44px] shrink-0 px-2 text-meta text-tertiary hover:text-primary">设置</button> : null}
    </div>{handoff.dialog && inline?.slot ? createPortal(handoff.dialog, inline.slot) : handoff.dialog}</>;
}

/** 与输入区相邻：不阻止发送，但不把未确认的设置说成已生效。 */
export function OptionFeedbackNotice({ sessionId, options, savedModel, agentId, projectId, disableModelSelection = false }: { sessionId: string; options: readonly RuntimeOptionDto[]; savedModel: string; agentId: string; projectId: string; disableModelSelection?: boolean }) {
  const feedback = useOptionFeedback(sessionId);
  const { entry } = useWorkbenchDraft(sessionId);
  const modelSwitch = useModelSwitch(sessionId, agentId, projectId);
  const [confirmRestore, setConfirmRestore] = useState(false);
  // 发送前正在切的那一下，状态已经写在输入框上方的待切换条里，这里不再重复一行“暂不能发送”。
  const pendingChoice = useDeferredModel(sessionId);
  const applying = pendingChoice?.kind === 'restart' && pendingChoice.applying === true;
  const label = (option: RuntimeOptionDto, value: string | boolean) =>
    typeof value === 'boolean' ? (value ? '开启' : '关闭') : (flatChoices(option).find((item) => item.value === value)?.label ?? value);
  const model = options.find((option) => option.category === 'model');
  const statusBlocks = switchBlocksPrompt(agentId, modelSwitch.blocked, modelSwitch.state, disableModelSelection ? undefined : entry.modelSelection);
  const admittingBound = modelSwitch.blocked && !statusBlocks && (modelSwitch.state?.state === 'switching' || modelSwitch.state?.state === 'restarting');
  return <div className="space-y-1">{admittingBound ? <div role="status" className="text-meta text-secondary">模型切换处理中，发送时将由服务端核对是否可以排队。</div> : null}{agentId === 'opencode' && !statusBlocks && modelSwitch.state?.state === 'unknown' && modelSwitch.state.error ? <div role="status" className="text-meta text-warning">模型状态暂不可查看：{modelSwitch.state.error} <button type="button" className="min-h-[44px] text-link underline md:min-h-0" onClick={modelSwitch.recheck}>重新查看状态</button></div> : null}{statusBlocks && !applying ? <div role="status" data-testid="model-switch-status" className="flex flex-wrap items-center gap-x-2 text-meta text-warning">
    <span>{modelSwitch.checking ? '正在查看模型切换状态…' : modelSwitch.state?.state === 'switching' ? '正在切换模型，暂不能发送。' : modelSwitch.state?.state === 'restarting' ? '正在重启运行时，暂不能发送。' : `模型切换结果未确认，暂不能发送。${modelSwitch.state?.error ? ` ${modelSwitch.state.error}` : ''}`}</span>
    {!modelSwitch.checking && !modelSwitch.state?.writing ? <><button type="button" className="min-h-[44px] text-link underline md:min-h-0" onClick={modelSwitch.recheck}>重新查看状态</button>
      {modelSwitch.state?.state === 'unknown' && modelSwitch.state.durableUnknown ? <button type="button" className="min-h-[44px] text-link underline md:min-h-0" onClick={() => setConfirmRestore(true)}>恢复上次确认的模型</button> : null}</> : null}
  </div> : modelSwitch.state?.rejected ? <div role="status" data-testid="model-switch-rejected" className="text-meta text-warning">模型切换未被接受，当前模型未改变。{modelSwitch.state.error ? ` ${modelSwitch.state.error}` : ''}</div> : null}{savedModel && (!model || model.current !== savedModel) ? <div role="status" data-testid="model-observation" className="text-meta text-secondary">
    最近报告的模型：{model && model.current !== '' ? label(model, model.current) : '未报告'}；保存的启动模型：{model ? label(model, savedModel) : savedModel}。
  </div> : null}{options.map((option) => {
    const item = feedback[option.id];
    if (!item || (option.category === 'model' && item.state === 'confirmed')) return null;
    const target = label(option, item.target);
    const text = item.state === 'pending' ? `${option.label}：正在切换到 ${target}，当前仍显示 ${label(option, item.original)}。发送时设置可能尚未生效。`
      : item.state === 'confirmed' ? `${option.label}：之前已确认切换到 ${target}，当前值以选择器为准。`
      : item.state === 'saved' ? `${option.label}：已保存 ${target}，供下次启动使用；当前值以选择器为准。`
      : item.state === 'rejected' ? `${option.label}：上次切换未被接受，当前值以选择器为准。`
      : `${option.label}：未能确认是否切换到 ${target}，发送时使用的设置可能不同。`;
    return <div key={option.id} role="status" data-testid="option-feedback" data-state={item.state} className="flex flex-wrap items-center gap-x-2 text-meta text-secondary">
      <span>{text}{item.observed !== undefined ? ` 最近读取到：${label(option, item.observed)}。这不能确认之前发送的消息使用了什么设置。` : ''}</span>
      {item.recheck ? <button type="button" className="min-h-[44px] rounded-sm text-link underline focus-visible:outline-2 focus-visible:outline-ring md:min-h-0" onClick={item.recheck}>重新查看设置</button> : null}
    </div>;
  })}{confirmRestore ? <DialogShell title="恢复上次确认的模型" testId="model-switch-restore" onClose={() => setConfirmRestore(false)}
    footer={<><button type="button" className={SECONDARY_BUTTON} onClick={() => setConfirmRestore(false)}>取消</button><button type="button" className={PRIMARY_BUTTON} onClick={() => { const original = modelSwitch.state?.original; setConfirmRestore(false); void modelSwitch.change({ restore: true }, original); }}>确认恢复</button></>}>
    <p className="text-sub text-secondary">将重启运行时并保留对话和草稿。请确认恢复上次确认的模型。</p>
  </DialogShell> : null}</div>;
}

/** agent 报的候选项可能分了组也可能没分：摊平成一列，分组名带上，模型选择器按它分组。 */
type OptionValueDto = Extract<RuntimeOptionDto['choices'][number], { kind: 'value' }>['value'];

export function flatChoices(option: RuntimeOptionDto): ModelItem[] {
  const item = (value: OptionValueDto, group?: string): ModelItem => {
    const meta = modelMeta(value.metadata);
    return {
      value: value.value,
      label: value.label,
      ...(group === undefined ? {} : { group }),
      ...(value.description === undefined ? {} : { description: value.description }),
      ...(value.metadata?.aliases === undefined ? {} : { keywords: value.metadata.aliases }),
      ...(meta === undefined ? {} : { meta }),
      ...(value.metadata?.selectable === false ? { disabled: true } : {})
    };
  };
  return option.choices.flatMap((choice) =>
    choice.kind === 'group'
      ? choice.values.map((value) => item(value, choice.label))
      : [item(choice.value)]
  );
}

function compactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function modelMeta(metadata: OptionValueDto['metadata']): string | undefined {
  if (metadata === undefined) return undefined;
  const parts: string[] = [];
  if (metadata.contextWindow !== undefined) parts.push(`${compactTokens(metadata.contextWindow)} 上下文`);
  if (metadata.maxTokens !== undefined) parts.push(`${compactTokens(metadata.maxTokens)} 输出`);
  if (metadata.tags !== undefined && metadata.tags.length > 0) parts.push(metadata.tags.join(' · '));
  return parts.length === 0 ? undefined : parts.join(' · ');
}
