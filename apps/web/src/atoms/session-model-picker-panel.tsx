import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { ComboboxCollection, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, InlineCombobox } from '../ui/combobox.tsx';
import { Icon } from './icons.tsx';
import { SessionAgentMark } from './session-agent-mark.tsx';
import { FavoriteStar, useModelFavorites } from './model-favorites.tsx';
import { visibleFavorites } from './model-favorites-filter.ts';
import type { SessionModelPickerProps, SessionModelRow } from './session-model-picker.tsx';

export { PopoverContent } from '../ui/popover.tsx';

const FOCUS = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';

export function PickerPanel({ current, currentModel, startupModel, draftModel, freshness, next, alternatives, catalogNotice, search, close, select }: Pick<SessionModelPickerProps, 'current' | 'currentModel' | 'startupModel' | 'draftModel' | 'freshness' | 'next' | 'alternatives' | 'catalogNotice'> & {
  search: RefObject<HTMLInputElement | null>;
  close: () => void;
  select: (row: SessionModelRow) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const favorites = useModelFavorites(true);
  const scopes = [current, ...alternatives];
  const [browsingId, setBrowsingId] = useState(() => {
    const needsAttention = current.unavailable || current.notice?.warning || catalogNotice?.warning
      || current.rows.some((row) => row.id === currentModel && !!row.unavailable);
    return !needsAttention && scopes.some((agent) => agent.rows.some((row) => !row.unavailable && favorites.has(agent.id, row.id)))
      ? '__favorites__' : current.id;
  });
  const [query, setQuery] = useState('');
  const browsingFavorites = browsingId === '__favorites__';
  const scope = alternatives.find((agent) => agent.id === browsingId) ?? current;
  const filter = query.trim().toLowerCase();
  const items = browsingFavorites
    ? visibleFavorites(scopes, favorites.favorites)
    : scope.rows.map((row) => ({ agent: scope, row }));
  const rows = items.filter(({ agent, row }) => !filter || [row.label, row.source, row.id, agent.label, ...(row.keywords ?? [])].some((text) => text.toLowerCase().includes(filter)));
  const browsingCurrent = !browsingFavorites && scope.id === current.id;
  const isCurrent = (agentId: string, row: SessionModelRow) => agentId === current.id && row.id === currentModel;
  const isDraft = (agentId: string, row: SessionModelRow) => draftModel !== undefined && agentId === current.id && row.id === draftModel;
  const observed = current.rows.find((row) => row.id === currentModel);
  const emptyCatalogWarning = scope.rows.length === 0 && catalogNotice?.warning ? catalogNotice : undefined;
  const notice = emptyCatalogWarning ?? scope.notice ?? catalogNotice;
  const sourceNotices = [...new Set(rows.map(({ row }) => row.sourceNotice).filter((text): text is string => !!text))];

  useLayoutEffect(() => { if (list.current) list.current.scrollTop = 0; }, [filter, browsingId]);

  const clear = () => { setQuery(''); search.current?.focus(); };
  const guardIme = (event: KeyboardEvent) => {
    const native = event.nativeEvent;
    if ((event.key === 'Enter' || event.key === 'Escape') && (composing.current || native.isComposing || native.keyCode === 229)) {
      // Do not prevent the input method's browser default; just stop UI selection/dismiss handlers.
      event.stopPropagation();
    }
  };
  return <>
    <div role="group" aria-label="浏览 Agent" tabIndex={-1}
      className="nowheel nopan nodrag min-h-0 touch-pan-y overflow-y-auto overscroll-contain border-r border-hair bg-card/55 p-0.5 [scrollbar-width:none]">
      <button type="button" aria-label="收藏模型" title="收藏模型" aria-pressed={browsingFavorites}
        onClick={() => { if (!browsingFavorites) { setBrowsingId('__favorites__'); setQuery(''); } }}
        className={`relative grid size-[44px] place-items-center rounded-control text-lg text-secondary hover:bg-hover aria-pressed:bg-selected aria-pressed:text-primary aria-pressed:before:absolute aria-pressed:before:left-0 aria-pressed:before:h-5 aria-pressed:before:w-0.5 aria-pressed:before:rounded-full aria-pressed:before:bg-ring ${FOCUS}`}><span aria-hidden="true">★</span></button>
      {scopes.map((agent) => {
        const label = `${agent.label}${agent.id === current.id ? ' · 会话 Agent' : agent.unavailable ? ' · 不可用' : ''}`;
        return <button key={agent.id} type="button" aria-label={label} title={label} aria-pressed={!browsingFavorites && agent.id === scope.id}
          data-current-agent={agent.id === current.id || undefined}
          onClick={() => { if (agent.id !== browsingId) { setBrowsingId(agent.id); setQuery(''); } }}
          className={`relative grid size-[44px] place-items-center rounded-control text-secondary hover:bg-hover aria-pressed:bg-selected aria-pressed:text-primary aria-pressed:before:absolute aria-pressed:before:left-0 aria-pressed:before:h-5 aria-pressed:before:w-0.5 aria-pressed:before:rounded-full aria-pressed:before:bg-ring ${FOCUS}`}>
          <SessionAgentMark agentId={agent.id} />
          {agent.id === current.id && freshness.agent ? <span aria-hidden="true" className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-success" /> : null}
        </button>;
      })}
    </div>
    <InlineCombobox<{ agent: typeof current; row: SessionModelRow }> key={browsingId} inline items={items} filteredItems={rows} filter={null}
      value={null} inputValue={query}
      onInputValueChange={(value, details) => { if (details.reason === 'input-change' || details.reason === 'input-clear') setQuery(value); }}
      highlightItemOnHover={false} itemToStringLabel={(item) => item.row.label} itemToStringValue={(item) => JSON.stringify([item.agent.id, item.row.id])}
      onValueChange={(item) => { if (!item) return; if (draftModel === undefined && isCurrent(item.agent.id, item.row) && !next) close(); else if (!item.row.unavailable) select(item.row); }}>
      <div className="flex min-h-0 min-w-0 max-h-[min(298px,calc(var(--available-height)-2px))] flex-col" onKeyDownCapture={guardIme}>
        <div className="relative flex min-h-[44px] shrink-0 items-center border-b border-hair px-1">
          <Icon name="search" size={15} className="pointer-events-none absolute left-3 text-secondary" />
          <ComboboxInput ref={search} aria-label={browsingFavorites ? '搜索收藏的模型' : `搜索 ${scope.label} 的模型`} placeholder={browsingFavorites ? '搜索收藏的模型…' : `搜索 ${scope.label} 的模型…`}
            className="flex-1 truncate rounded-control pl-8 pr-1"
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
            onBlur={() => { composing.current = false; }} />
          {query ? <button type="button" onClick={clear} aria-label="清空搜索" title="清空搜索"
            className={`grid size-[44px] shrink-0 place-items-center rounded-control text-secondary hover:bg-hover ${FOCUS}`}><Icon name="x" size={15} /></button> : null}
        </div>
        <div data-testid="session-model-sources" className="shrink-0 border-b border-hair px-2 py-1 text-meta text-secondary [overflow-wrap:anywhere]">
          {draftModel ? <div>本次选择：{draftModel}</div> : null}
          {currentModel ? <div>{freshness.model ? '运行时报告' : '最近报告，当前未确认'}：{currentModel}</div> : null}
          {startupModel ? <div>启动设置：{startupModel}</div> : null}
          {!draftModel && !currentModel && !startupModel ? '模型来源尚未报告' : null}
        </div>
        <div className={`flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 border-b border-hair px-2 py-1 text-meta ${notice?.warning ? 'bg-warning-bg' : ''}`}>
          <span className="min-w-0 truncate font-medium text-primary" title={browsingFavorites ? '收藏模型' : scope.label}>{browsingFavorites ? '收藏模型' : scope.label}
            {browsingCurrent ? <span className="font-normal text-secondary"> · 会话 Agent{freshness.agent ? ' · 运行中' : ''}</span> : null}
          </span>
          <span className="sr-only" data-testid="session-model-current">当前会话：{current.label} · {currentModel ? freshness.model ? '当前模型' : '最近报告的模型，当前未确认' : '模型未报告'}：{observed?.label ?? currentModel}{observed ? ` · ${observed.id} · ${observed.source}` : ''}</span>
          {!browsingFavorites && notice ? <span className={`${notice.warning ? 'basis-full items-start text-warning' : 'ml-auto max-w-[74%] items-center text-secondary'} flex min-w-0 shrink-0 gap-1`}
            role="status" title={notice.detail ? `${notice.text}：${notice.detail}` : notice.text} data-testid="session-model-status">
            {notice.warning ? <Icon name="warning" size={13} className="mt-px shrink-0" /> : null}
            <span className="line-clamp-3 [overflow-wrap:anywhere]">{notice.text}{notice.detail ? `：${notice.detail}` : ''}</span>
          </span> : null}
        </div>
        {favorites.error ? <div role="alert" className="flex items-center justify-between border-b border-hair px-2 text-meta text-warning">{favorites.error}<button type="button" onClick={favorites.retry} className="min-h-[44px] px-2 underline">重试</button></div> : null}
        {sourceNotices.map((text) => <div key={text} role="status" data-testid="session-model-source-notice"
          className="shrink-0 border-b border-hair bg-warning-bg px-2 py-1 text-meta text-warning [overflow-wrap:anywhere]">{text}</div>)}
        {browsingCurrent && next ? <div role="status" data-testid="session-model-next" className="shrink-0 border-b border-hair px-2 py-1 text-meta text-secondary [overflow-wrap:anywhere]">{next.text}：{next.target}</div> : null}
        <ComboboxList ref={list} aria-label={browsingFavorites ? '收藏的模型' : `${scope.label} 的模型`} data-testid="session-model-list" className="p-1">
          <ComboboxCollection>{(item: { agent: typeof current; row: SessionModelRow }) => {
            const { agent, row } = item;
            const selected = draftModel === undefined ? isCurrent(agent.id, row) : isDraft(agent.id, row);
            const unavailable = selected ? undefined : row.unavailable;
            const detail = [browsingFavorites ? agent.label : undefined, row.source, row.label === row.id ? undefined : row.id].filter(Boolean).join(' · ');
            const favorite = favorites.has(agent.id, row.id);
            return <div key={JSON.stringify([agent.id, row.id])} className="flex min-w-0 items-center">
              <ComboboxItem value={item} disabled={!!unavailable}
              title={[row.label, detail, unavailable ?? row.detail].filter(Boolean).join('\n')}
              data-model-id={row.id} data-current={draftModel === undefined && selected && freshness.model || undefined}
              data-testid={row.newSession ? 'new-session-with-model' : 'session-model-row'}
              className="h-[46px] min-w-0 flex-1 cursor-pointer justify-between gap-1.5 px-1.5 [&:not([data-disabled]):hover]:bg-hover">
              <span className="grid min-w-0 gap-px leading-tight">
                <span className={`truncate text-sub ${unavailable ? 'text-secondary' : selected ? 'font-semibold text-primary' : 'font-medium text-primary'}`}>{row.label}</span>
                <span className="truncate text-meta text-secondary">{detail}</span>
              </span>
              {selected && draftModel !== undefined ? <span className="shrink-0 text-meta text-secondary">已选</span> : selected ? freshness.model ? <span className="flex shrink-0 items-center gap-1 text-meta text-success"><Icon name="check" size={14} />当前</span> : <span className="shrink-0 text-meta text-secondary">最近报告</span>
                : row.newSession ? <span className="shrink-0 rounded border border-hair px-1 text-meta text-secondary">新建会话</span>
                : row.checking ? <span className="shrink-0 text-meta text-secondary">正在核对…</span>
                : unavailable && !notice?.warning ? <span className="shrink-0 text-meta text-secondary">不可用</span> : null}
              </ComboboxItem>
              {row.id ? <FavoriteStar label={`${agent.label} · ${row.label}`} favorite={favorite} disabled={!favorites.ready || favorites.pending(agent.id, row.id)} onToggle={() => {
                if (browsingFavorites && favorite) search.current?.focus();
                favorites.set(agent.id, row.id, !favorite);
              }} /> : null}
            </div>;
          }}</ComboboxCollection>
        </ComboboxList>
        <ComboboxEmpty className="overflow-y-auto px-2 pb-2 text-sub text-secondary empty:hidden">
          {browsingFavorites ? (favorites.error ? '收藏暂不可用' : !favorites.ready ? '正在加载收藏…' : filter ? '没有匹配的收藏模型' : '还没有收藏模型') : filter ? `${scope.label} 没有匹配的模型` : scope.notice ? '没有可选模型' : '没有可用模型'}
        </ComboboxEmpty>
      </div>
    </InlineCombobox>
  </>;
}
