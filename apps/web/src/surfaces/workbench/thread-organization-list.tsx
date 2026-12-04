import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../atoms/icons.tsx';
import { MenuShell } from '../../atoms/menu-shell.tsx';
import { formatRoute } from '../../shell/route.ts';
import { ghostControl } from '../../ui/button.tsx';
import { sectionLabel } from '../../ui/management.tsx';
import { threadRequest } from './thread-draft-storage.ts';

interface Organization { threadId: string; title: string | null; pinned: boolean; archived: boolean; updatedAt: number }
interface ListedOrganization extends Organization { canonicalTitle: string }
type Action = 'rename' | 'pin' | 'archive';
type Row = { canonicalTitle: string; organization: Organization };
const rowClass = `${ghostControl} flex min-h-[44px] min-w-0 items-center gap-2 px-2 text-left text-sub`;

async function page(projectId: string, accountId: string, archived: boolean, cursor: string | undefined, signal: AbortSignal) {
  const path = `/api/me/thread-organization?projectId=${encodeURIComponent(projectId)}&archived=${archived ? '1' : '0'}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
  const response = await threadRequest<{ threads: ListedOrganization[]; nextCursor?: string }>(path, { signal, headers: { 'x-hub-expected-account': accountId } });
  if (response.status !== 200 || !Array.isArray(response.data.threads) || (response.data.nextCursor !== undefined && (typeof response.data.nextCursor !== 'string' || !response.data.nextCursor || response.data.nextCursor === cursor))) throw new Error('unavailable');
  const rows = response.data.threads.map(organization => {
    if (typeof organization.canonicalTitle !== 'string') throw new Error('canonical title unavailable');
    return { canonicalTitle: organization.canonicalTitle, organization };
  });
  return { rows, cursor: response.data.nextCursor };
}

export function ThreadOrganizationList({ projectId, accountId, onClose }: { projectId: string; accountId: string; onClose?: (() => void) | undefined }) {
  const bufferKey = `agent-hub.thread-organization-edit:${encodeURIComponent(accountId)}:${encodeURIComponent(projectId)}`;
  const [rows, setRows] = useState<Row[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [showArchived, setShowArchived] = useState(false);
  const [menu, setMenu] = useState<{ row: Row; x: number; y: number; trigger: HTMLButtonElement } | null>(null);
  const [edit, setEdit] = useState<{ row: Row; value: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadingPage, setLoadingPage] = useState(false);
  const [activeCursor, setActiveCursor] = useState<string | undefined>();
  const [archivedCursor, setArchivedCursor] = useState<string | undefined>();
  const [archivedLoaded, setArchivedLoaded] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const alive = useRef(false);
  const seenCursors = useRef({ active: new Set<string>(), archived: new Set<string>() });
  const archivedOpen = useRef(false);
  const buffer = (value: { threadId: string; value: string } | null) => {
    try { if (value) sessionStorage.setItem(bufferKey, JSON.stringify(value)); else sessionStorage.removeItem(bufferKey); } catch { /* in-memory buffer remains available */ }
  };
  const load = useCallback(async () => {
    controller.current?.abort();
    const request = new AbortController(); controller.current = request;
    setMenu(null); setRows([]); setState('loading'); setLoadingPage(false);
    setActiveCursor(undefined); setArchivedCursor(undefined); setArchivedLoaded(false);
    seenCursors.current = { active: new Set(), archived: new Set() };
    try {
      const [active, archived] = await Promise.all([
        page(projectId, accountId, false, undefined, request.signal),
        archivedOpen.current ? page(projectId, accountId, true, undefined, request.signal) : Promise.resolve(null)
      ]);
      if (request.signal.aborted) return;
      const next = [...active.rows, ...(archived?.rows ?? [])];
      setActiveCursor(active.cursor); setArchivedCursor(archived?.cursor); setArchivedLoaded(!!archived);
      if (active.cursor) seenCursors.current.active.add(active.cursor);
      if (archived?.cursor) seenCursors.current.archived.add(archived.cursor);
      setRows(next); setState('ready');
      // Restore unsaved input only after the fresh organization list confirms access.
      try {
        const saved = JSON.parse(sessionStorage.getItem(bufferKey) ?? 'null') as { threadId?: unknown; value?: unknown } | null;
        const row = next.find(item => item.organization.threadId === saved?.threadId);
        if (row && typeof saved?.value === 'string') setEdit(current => current ?? { row, value: saved.value as string });
      } catch { /* storage unavailable or invalid */ }
    } catch {
      if (!request.signal.aborted) { setRows([]); setMenu(null); setState('error'); }
    }
  }, [projectId, accountId, bufferKey]);
  const more = async (archived: boolean, cursor?: string) => {
    if (loadingPage || writing.current) return;
    controller.current?.abort();
    const request = new AbortController(); controller.current = request;
    setLoadingPage(true);
    try {
      const result = await page(projectId, accountId, archived, cursor, request.signal);
      if (request.signal.aborted) return;
      const seen = archived ? seenCursors.current.archived : seenCursors.current.active;
      if (result.cursor && seen.has(result.cursor)) throw new Error('invalid cursor');
      if (result.cursor) seen.add(result.cursor);
      setRows(previous => {
        const next = new Map(previous.map(row => [row.organization.threadId, row]));
        for (const row of result.rows) next.set(row.organization.threadId, row);
        return [...next.values()];
      });
      if (archived) { setArchivedCursor(result.cursor); setArchivedLoaded(true); }
      else setActiveCursor(result.cursor);
      // A buffered edit from a later page is shown only once that page is freshly authorized.
      try {
        const saved = JSON.parse(sessionStorage.getItem(bufferKey) ?? 'null') as { threadId?: unknown; value?: unknown } | null;
        const row = result.rows.find(item => item.organization.threadId === saved?.threadId);
        if (row && typeof saved?.value === 'string') setEdit(current => current ?? { row, value: saved.value as string });
      } catch { /* storage unavailable or invalid */ }
    } catch {
      if (!request.signal.aborted) { setRows([]); setMenu(null); setState('error'); }
    } finally { if (!request.signal.aborted) setLoadingPage(false); }
  };
  useEffect(() => {
    alive.current = true;
    void load();
    const refresh = () => { if (!writing.current) void load(); };
    const accountChanged = (event: Event) => { if ((event as CustomEvent<unknown>).detail === accountId) { controller.current?.abort(); setRows([]); setMenu(null); setState('error'); } };
    window.addEventListener('focus', refresh);
    window.addEventListener('agent-hub:thread-account-changed', accountChanged);
    return () => { alive.current = false; controller.current?.abort(); window.removeEventListener('focus', refresh); window.removeEventListener('agent-hub:thread-account-changed', accountChanged); };
  }, [load, accountId]);

  const save = async (row: Row, patch: Partial<Pick<Organization, 'title' | 'pinned' | 'archived'>>) => {
    if (writing.current) return;
    writing.current = true; setSaving(true); setLoadingPage(false); setError('');
    // A stale in-flight list must not overwrite a successful acknowledgement.
    controller.current?.abort();
    const value = { title: row.organization.title, pinned: row.organization.pinned, archived: row.organization.archived, ...patch };
    try {
      const result = await threadRequest<{ organization?: Organization }>(`/api/me/thread-organization/${encodeURIComponent(row.organization.threadId)}`, { method: 'PUT', headers: { 'x-hub-expected-account': accountId }, body: JSON.stringify(value) });
      const ack = result.data.organization;
      if (result.status !== 200 || !ack || ack.threadId !== row.organization.threadId || ack.title !== value.title || ack.pinned !== value.pinned || ack.archived !== value.archived) throw new Error('not acknowledged');
      if (!alive.current) { if (Object.hasOwn(patch, 'title')) buffer(null); return; }
      setRows(previous => previous.map(item => item.organization.threadId === ack.threadId ? { ...item, organization: ack } : item));
      if (Object.hasOwn(patch, 'title')) { buffer(null); setEdit(null); }
    } catch {
      if (!alive.current) return;
      setError('保存未确认，请重试。你的修改仍保留在这里。');
      // Recheck access after a failed write; the edit buffer stays independent of the list.
      void load();
    } finally { writing.current = false; setSaving(false); }
  };
  const pinned = rows.filter(row => !row.organization.archived && row.organization.pinned);
  const active = rows.filter(row => !row.organization.archived && !row.organization.pinned);
  const archived = rows.filter(row => row.organization.archived);
  const visibleEdit = edit && state === 'ready' ? rows.find(row => row.organization.threadId === edit.row.organization.threadId) : null;
  const renderRows = (items: Row[]) => items.map(row => {
    const title = (row.organization.title ?? row.canonicalTitle) || '未命名对话';
    return <div key={row.organization.threadId} className="flex items-center" data-testid="organization-thread-row">
      <a className={`${rowClass} flex-1`} href={formatRoute({ page: 'thread', threadId: row.organization.threadId })} onClick={onClose} title={title}><Icon name="chat" className="shrink-0 text-tertiary" /><span className="truncate">{title}</span></a>
      <button type="button" className={`${ghostControl} flex size-[44px] shrink-0 items-center justify-center text-tertiary`} aria-label={`${title} 的对话操作`} aria-haspopup="menu" aria-expanded={menu?.row.organization.threadId === row.organization.threadId} disabled={saving || !!edit} onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); setMenu({ row, x: rect.right, y: rect.bottom, trigger: event.currentTarget }); }}><Icon name="more" size={16} /></button>
    </div>;
  });
  return <section className="mb-2 border-b border-hair pb-2" aria-label="最近对话" data-thread-organization>
    <h2 className={`${sectionLabel} px-2 py-1`}>最近对话</h2>
    {state === 'loading' ? <p role="status" className="px-2 py-2 text-meta text-tertiary">正在读取对话…</p> : null}
    {state === 'error' ? <p role="alert" className="px-2 py-2 text-meta text-rust">对话读取失败 <button type="button" className="min-h-[44px] underline" onClick={() => void load()}>重试</button></p> : null}
    {error ? <p role="alert" className="px-2 py-2 text-meta text-rust">{error}</p> : null}
    {state === 'ready' && !pinned.length && !active.length && !activeCursor ? <p className="px-2 py-2 text-meta text-tertiary">还没有已发送的对话</p> : null}
    {pinned.length ? <><h3 className={`${sectionLabel} px-2 py-1`}>置顶</h3>{renderRows(pinned)}</> : null}
    {active.length ? <><h3 className={`${sectionLabel} px-2 py-1`}>对话</h3>{renderRows(active)}</> : null}
    {state === 'ready' && activeCursor ? <button type="button" className={`${rowClass} w-full text-link`} disabled={loadingPage || saving} onClick={() => void more(false, activeCursor)}>更多对话</button> : null}
    <button type="button" className={`${rowClass} w-full text-secondary`} aria-expanded={showArchived} disabled={state !== 'ready' || loadingPage} onClick={() => { const next = !showArchived; archivedOpen.current = next; setShowArchived(next); if (next && !archivedLoaded) void more(true); }}><Icon name={showArchived ? 'chevron-down' : 'chevron-right'} size={14} />已归档</button>
    {showArchived && state === 'ready' ? <div>{renderRows(archived)}{archivedLoaded && !archived.length && !archivedCursor ? <p className="px-2 py-2 text-meta text-tertiary">没有已归档的对话</p> : null}{archivedCursor ? <button type="button" className={`${rowClass} w-full text-link`} disabled={loadingPage || saving} onClick={() => void more(true, archivedCursor)}>更多已归档对话</button> : null}</div> : null}
    {menu ? <MenuShell<Action> label="对话操作" anchor={{ x: menu.x, y: menu.y }} items={[{ id: 'rename', label: '重命名' }, { id: 'pin', label: menu.row.organization.pinned ? '取消置顶' : '置顶' }, { id: 'archive', label: menu.row.organization.archived ? '恢复' : '归档' }]} itemClassName="flex min-h-[44px] items-center px-3 text-left text-sub outline-none" itemTestId={id => `thread-action-${id}`} onClose={refocus => { const trigger = menu.trigger; setMenu(null); if (refocus) trigger.focus(); }} onPick={action => { const row = menu.row; setMenu(null); setError(''); if (action === 'rename') { const value = row.organization.title ?? row.canonicalTitle; setEdit({ row, value }); buffer({ threadId: row.organization.threadId, value }); } else if (action === 'pin') void save(row, { pinned: !row.organization.pinned }); else void save(row, { archived: !row.organization.archived }); }} /> : null}
    {edit && visibleEdit ? <form className="space-y-2 rounded-control border border-hair p-2" onSubmit={event => { event.preventDefault(); const title = edit.value.trim(); if (Array.from(title).length > 120 || /[\u0000-\u001f\u007f-\u009f]/u.test(title)) { setError('名称最多 120 个字符，且不能包含控制字符。'); return; } void save(visibleEdit, { title: title || null }); }}>
      <label className="block text-meta text-secondary" htmlFor="thread-private-title">个人名称（留空使用原名称）</label>
      <input id="thread-private-title" autoFocus className="min-h-[44px] w-full rounded-control border border-hair bg-canvas px-2 text-body text-primary" value={edit.value} onChange={event => { setEdit({ ...edit, value: event.target.value }); buffer({ threadId: edit.row.organization.threadId, value: event.target.value }); }} />
      <div className="flex gap-2"><button type="submit" disabled={saving} className={`${ghostControl} min-h-[44px] min-w-[44px] px-2 text-sub text-link`}>{saving ? '保存中…' : '保存'}</button><button type="button" disabled={saving} className={`${ghostControl} min-h-[44px] min-w-[44px] px-2 text-sub text-secondary`} onClick={() => { buffer(null); setEdit(null); setError(''); }}>取消</button></div>
      <p className="text-meta text-tertiary">仅影响你的列表，不会更改或停止共享工作。</p>
    </form> : null}
  </section>;
}
