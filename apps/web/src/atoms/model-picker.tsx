import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ComboboxCollection, ComboboxEmpty, ComboboxGroup, ComboboxGroupLabel, ComboboxInput, ComboboxItem, ComboboxList, InlineCombobox } from '../ui/combobox.tsx';
import { Sheet } from '../shell/dialog-shell.tsx';
import { useNarrow } from '../shell/device.ts';
import { groupModels, pushRecent, type ModelItem } from './model-list.ts';
import { FavoriteStar, useModelFavorites } from './model-favorites.tsx';

const recentKey = (scope: string) => `agent-hub.recent-models.${scope}`;

/** 底栏空间有限：`provider/model` 只留 `model`，完整值仍在 aria-label/title 里。 */
function modelName(label: string): string {
  const slash = label.lastIndexOf('/');
  return slash >= 0 ? label.slice(slash + 1) : label;
}

function readRecent(scope: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(recentKey(scope)) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * 全站唯一的模型选择器（输入框、派生对话框、Bot 设置共用）：照 VS Code Quick Pick / Raycast 的做法，一个按钮打开「搜索框 + 分组列表」。
 * 不论清单长短都用它，不替人自动选：值为空就显示占位。
 * 按提供方分组，最近用过的置顶（按 agent 记在本机浏览器里）。
 * 宽屏是居中的浮层，窄屏走底部抽屉（Sheet：贴底、占满宽度、可拖把手关），行高够手指点。
 * 用 portal 挂到 body，画布的缩放变换不影响它。
 */
export function ModelPicker({
  items,
  value,
  onChange,
  scope,
  label = '模型',
  disabled = false,
  pending = false,
  className = '',
  id,
  short = false,
  note,
  agentLabel,
  sessionPicker = false,
  triggerText,
  dialogTitle,
  deferPick = false,
  newSessionModels,
  onNewSession,
  testId,
  controlledOpen,
  onOpenChange,
  restoreFocusRef,
  notifyReselect = false,
  placeholder = '默认',
  favoriteAgentId,
  favoriteModelIds
}: {
  items: readonly ModelItem[];
  value: string;
  onChange: (value: string) => void;
  /** 「最近用过」按什么记：一般是 agent id。 */
  scope: string;
  label?: string;
  disabled?: boolean;
  /** 请求还在飞：按钮写「切换中…」，不先显示还没被确认的目标值。 */
  pending?: boolean;
  className?: string;
  id?: string;
  /** 窄屏底栏只显示模型名本身，不把提供方前缀也塞进去。 */
  short?: boolean;
  /** 清单底部的一行说明：这轮有哪些模型被收起来了（不可选、也不能聚焦）。 */
  note?: string;
  /** 仅会话入口显示 Hub Agent；其他调用方仍是普通模型选择器。 */
  agentLabel?: string;
  /** 会话选项不应在手机打开时弹出软键盘。 */
  sessionPicker?: boolean;
  triggerText?: string;
  dialogTitle?: string;
  /** 选择后将打开另一个对话框，等待本选择器退出。 */
  deferPick?: boolean;
  newSessionModels?: ReadonlySet<string>;
  onNewSession?: (value: string) => void;
  testId?: string;
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  restoreFocusRef?: RefObject<HTMLButtonElement | null>;
  /** 调用方需要区分明确重选与从未选择时才启用。 */
  notifyReselect?: boolean;
  /** 值为空时按钮上写什么（派生对话框里只能用 hub 模型时写「选择模型…」）。 */
  placeholder?: string;
  /** 只有明确的 agent 才能跨入口共享收藏，不能从最近使用的 scope 推断。 */
  favoriteAgentId?: string;
  /** 候选中包含默认或清单外项目时，限制可收藏的模型。 */
  favoriteModelIds?: readonly string[];
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => { if (controlledOpen === undefined) setInternalOpen(next); else onOpenChange?.(next); };
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = () => requestAnimationFrame(() => {
    const target = restoreFocusRef?.current ?? trigger.current;
    if (target && !target.disabled) target.focus({ preventScroll: true });
  });
  const current = items.find((item) => item.value === value);
  const full = current?.label ?? value;
  const shown = short ? modelName(full) : full;
  const display = triggerText ?? (agentLabel ? shown || '当前模型未确认' : shown || placeholder);
  return (
    <>
      {controlledOpen === undefined ? <button
        ref={trigger}
        type="button"
        data-testid={testId ?? (sessionPicker ? (triggerText ? 'agent-handoff-trigger' : 'session-model-trigger') : undefined)}
        id={id}
        aria-label={triggerText ?? `${label}：${agentLabel ? `${agentLabel} · ` : ''}${full || (agentLabel ? '当前模型未确认' : placeholder)}${pending ? '（切换中…）' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={pending || undefined}
        disabled={sessionPicker ? undefined : disabled || pending}
        aria-disabled={sessionPicker && (disabled || pending) ? true : undefined}
        title={`${agentLabel ? `${agentLabel} · ` : ''}${full || placeholder}${pending ? ' · 正在等 agent 确认' : ''}`}
        className={`flex min-w-0 items-center justify-between gap-1 text-left ${className}`}
        onClick={(event) => {
          event.stopPropagation();
          if (disabled || pending) return;
          setOpen(true);
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <span className="min-w-0 truncate">{display}{pending ? ' · 切换中…' : ''}</span>
        <span aria-hidden className="shrink-0 text-tertiary">
          ▾
        </span>
      </button> : null}
      {open
        ? createPortal(
            <ModelSheet
              items={items}
              value={value}
              label={label}
              scope={scope}
              favoriteAgentId={favoriteAgentId}
              favoriteModelIds={favoriteModelIds}
              note={note}
              agentLabel={agentLabel}
              sessionPicker={sessionPicker}
              dialogTitle={dialogTitle}
              recordRecent={!deferPick}
              newSessionModels={newSessionModels}
              onNewSession={(picked) => { setOpen(false); requestAnimationFrame(() => onNewSession?.(picked)); }}
              onClose={() => { setOpen(false); restoreFocus(); }}
              onPick={(picked) => {
                setOpen(false);
                if (deferPick) {
                  // 等抽屉卸载并还焦点后再打开确认框，避免两个模态框争焦点。
                  if (picked !== value || notifyReselect) requestAnimationFrame(() => onChange(picked));
                } else {
                  restoreFocus();
                  if (picked !== value || notifyReselect) onChange(picked);
                }
              }}
            />,
            document.body
          )
        : null}
    </>
  );
}

function ModelSheet({
  items,
  value,
  label,
  scope,
  favoriteAgentId,
  favoriteModelIds,
  note,
  agentLabel,
  sessionPicker,
  dialogTitle,
  recordRecent,
  newSessionModels,
  onNewSession,
  onPick,
  onClose
}: {
  items: readonly ModelItem[];
  value: string;
  label: string;
  scope: string;
  favoriteAgentId?: string;
  favoriteModelIds?: readonly string[];
  note?: string;
  agentLabel?: string;
  sessionPicker: boolean;
  dialogTitle?: string;
  recordRecent: boolean;
  newSessionModels?: ReadonlySet<string>;
  onNewSession: (value: string) => void;
  onPick: (value: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const narrow = useNarrow();
  const recent = useMemo(() => readRecent(scope), [scope]);
  const favorites = useModelFavorites(Boolean(favoriteAgentId));
  const favoriteAllowed = (item: ModelItem) => Boolean(favoriteAgentId && item.value && !item.disabled && (!favoriteModelIds || favoriteModelIds.includes(item.value)));
  const groups = useMemo(() => groupModels(items, query, recent), [items, query, recent]);
  // 最近用过和提供方组可能包含同一模型；行身份与模型值分开。
  const rows = groups.map((group, groupIndex) => {
    const isRecent = !query.trim() && groupIndex === 0 && recent.some((id) => items.some((item) => item.value === id));
    const occurrences = new Map<string, number>();
    return {
      ...group,
      items: group.items.map((item) => {
        const occurrence = occurrences.get(item.value) ?? 0;
        occurrences.set(item.value, occurrence + 1);
        return { item, id: JSON.stringify([isRecent ? 'recent' : 'provider', group.heading, item.value, occurrence]) };
      })
    };
  });
  if (!query.trim() && favoriteAgentId && favorites.ready) {
    const seen = new Set<string>();
    const favoriteItems = items.filter((item) => {
      if (!favoriteAllowed(item) || seen.has(item.value) || !favorites.has(favoriteAgentId, item.value)) return false;
      seen.add(item.value);
      return true;
    });
    if (favoriteItems.length) rows.unshift({ heading: '收藏', items: favoriteItems.map((item) => ({ item, id: JSON.stringify(['favorite', item.value]) })) });
  }
  const title = dialogTitle ?? `选择${label}`;
  const composing = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    // Sheet 和外层对话框都在 window 监听 Escape；最上层先截获，避免同时关闭。
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopImmediatePropagation();
      if (composing.current || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const pick = (picked: string) => {
    if (recordRecent) {
      try {
        localStorage.setItem(recentKey(scope), JSON.stringify(pushRecent(readRecent(scope), picked)));
      } catch {
        // 隐私模式等存不了就算了，只是少了「最近用过」
      }
    }
    onPick(picked);
  };

  const command = (
        <InlineCombobox<(typeof rows)[number]['items'][number]> inline items={rows} filteredItems={rows} filter={null}
          value={null} inputValue={query} autoHighlight highlightItemOnHover={false}
          itemToStringLabel={(row) => row.item.label} itemToStringValue={(row) => row.id}
          onInputValueChange={(next, details) => { if (details.reason === 'input-change' || details.reason === 'input-clear') setQuery(next); }}
          onValueChange={(row) => { if (!row || row.item.disabled) return; newSessionModels?.has(row.item.value) ? onNewSession(row.item.value) : pick(row.item.value); }}>
        <div className={`flex min-h-0 flex-1 flex-col ${narrow ? 'pb-[env(safe-area-inset-bottom)]' : ''}`}
          onKeyDownCapture={(event) => {
            if (event.key === 'Enter' && (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) event.stopPropagation();
          }}>
          <div className="flex items-center gap-2 border-b border-hair px-3">
            <span aria-hidden className="text-tertiary">
              ⌕
            </span>
            <ComboboxInput
              autoFocus={!sessionPicker || !narrow}
              aria-label={`搜索${label}`}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onBlur={() => { composing.current = false; }}
              placeholder={agentLabel ? '搜索模型或提供方…' : `搜索${label}或提供方…（共 ${items.length} 个）`}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              className="flex-1 rounded-control px-1"
            />
            <button
              type="button"
              className="-mr-1 min-h-[44px] shrink-0 rounded-control px-2 text-meta text-secondary hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [@media(pointer:fine)]:min-h-0 [@media(pointer:fine)]:py-1"
              onClick={onClose}
            >
              取消
            </button>
          </div>
          {agentLabel ? <p className="shrink-0 px-3 py-2 text-meta text-secondary" data-testid="session-model-current">当前会话：{agentLabel} · {items.find((item) => item.value === value)?.label ?? (value || '当前模型未确认')}<span className="block text-tertiary">只更改当前运行时的模型</span></p> : null}
          {note !== undefined ? (
            // 窄屏：抽屉一打开就在搜索框下面，还没选模型就先看见「换提供方会重启进程」。
            // 放在列表外面，滚动候选时也不会被推走。
            <p
              data-testid="model-scope-note"
              className="mx-1.5 mb-1 shrink-0 border-l-2 border-rust/60 bg-rust/5 px-2 py-1.5 text-meta leading-snug text-secondary"
            >
              {note}
            </p>
          ) : null}
          {favoriteAgentId && favorites.error ? <div role="status" className="flex items-center gap-2 px-3 text-meta text-rust"><span>{favorites.error}</span><button type="button" className="min-h-[44px] rounded-control px-2 underline focus-visible:outline-2 focus-visible:outline-ring" onClick={favorites.retry}>重试</button></div> : null}
          <ComboboxList data-testid={sessionPicker && agentLabel ? 'session-model-list' : undefined} className="flex-1 p-1.5">
            {rows.map((group) => (
              <ComboboxGroup key={`${group.heading}:${group.items[0]?.id}`} items={group.items}>
                <ComboboxGroupLabel className="px-3 pb-1 pt-2 text-meta text-tertiary">{group.heading}</ComboboxGroupLabel>
                <ComboboxCollection>{(row: (typeof group.items)[number]) => {
                  const { item } = row;
                  return <div key={row.id} className="flex min-w-0 items-center">
                  <ComboboxItem
                    key={row.id}
                    value={row}
                    disabled={item.disabled === true}
                    aria-label={newSessionModels?.has(item.value) ? `${item.label}，用此模型新开会话` : item.label}
                    data-testid={newSessionModels?.has(item.value) ? 'new-session-with-model' : undefined}
                    className="min-h-[44px] min-w-0 flex-1 cursor-pointer gap-2 px-3 text-body text-secondary data-[disabled]:opacity-45 [&:not([data-disabled]):hover]:bg-hover [@media(pointer:fine)]:min-h-0 [@media(pointer:fine)]:py-1.5"
                  >
                    <span aria-hidden className="w-4 shrink-0 text-center text-primary">
                      {item.value === value ? '✓' : ''}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2">
                        <span className="min-w-0 truncate font-mono text-sub" title={item.label}>
                          {/* 组名已经是提供方了，行里不再重复前缀 */}
                          {item.label.startsWith(`${group.heading}/`) ? item.label.slice(group.heading.length + 1) : item.label}
                        </span>
                        {agentLabel && item.value === value ? <span className="shrink-0 text-meta text-secondary">当前</span> : null}
                        {item.meta ? <span className="ml-auto shrink-0 text-meta text-tertiary">{item.meta}</span> : null}
                      </span>
                      {item.description ? <span className="block text-meta text-tertiary">{item.description}</span> : null}
                      {newSessionModels?.has(item.value) ? <span className="block text-meta text-link">用此模型新开会话 →</span> : null}
                    </span>
                  </ComboboxItem>
                  {favoriteAgentId && favorites.ready && favoriteAllowed(item) ? <FavoriteStar
                    label={item.label}
                    favorite={favorites.has(favoriteAgentId, item.value)}
                    disabled={favorites.pending(favoriteAgentId, item.value)}
                    onToggle={() => favorites.set(favoriteAgentId, item.value, !favorites.has(favoriteAgentId, item.value))}
                  /> : null}
                  </div>;
                }}</ComboboxCollection>
              </ComboboxGroup>
            ))}
          </ComboboxList>
          <ComboboxEmpty className="px-3 py-3 text-meta text-tertiary empty:hidden">没有匹配的{label}</ComboboxEmpty>
        </div>
        </InlineCombobox>
  );

  // 窄屏：底部抽屉，把手能拖、遮罩能点、Esc 能关（都收在 dialog-shell 里）
  if (narrow) {
    return (
      <Sheet title={title} onClose={onClose} testId="model-sheet" scroll={false} zClassName="z-[60]">
        {command}
      </Sheet>
    );
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center glass-backdrop sm:items-start sm:pt-[12vh]"
      onClick={onClose}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex max-h-[60vh] w-full flex-col overflow-hidden rounded-overlay border border-border glass-dialog shadow-overlay sm:max-w-[440px]"
        onClick={(event) => event.stopPropagation()}
      >
        {command}
      </div>
    </div>
  );
}
