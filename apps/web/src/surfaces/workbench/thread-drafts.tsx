import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ModelPicker } from '../../atoms/model-picker.tsx';
import { newClientMessageId } from '../../atoms/pending-prompt.ts';
import { workspaceName } from '../../atoms/workspace-format.ts';
import { api, providersApi } from '../../shell/api.ts';
import { useAccount } from '../../shell/account-context.ts';
import { INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../shell/dialog-shell.tsx';
import { modelsFor, withHubModels } from '../../shell/dialogs.tsx';
import { startBlockReason } from '../../shell/harness-gate.ts';
import { useRoute } from '../../shell/use-route.ts';
import { GlobalMenuButton } from '../../shell/workbench-shell.tsx';
import { resolveWorker, useWorkers } from '../../shell/workers.tsx';
import { eligibleWorkdir } from './workdir-model.ts';
import { useWorkspaceViews } from './workspace-chooser.tsx';

import { accountHeaders, forgetIntent, freezeIntent, notifyOutbox, processDeviceIntent, readIntent, subscribeOutbox, withdrawIntent, type DeviceIntent } from './thread-device-outbox.ts';
import { empty, newThreadDraft, read, remove, serial, threadRequest as request, write, type Body, type Draft, type Local, type Receipt } from './thread-draft-storage.ts';

const path = (id: string) => `/api/me/thread-drafts/${encodeURIComponent(id)}`;

export function ThreadDraftPage({ draftId }: { draftId: string | null }) {
  const account = useAccount();
  const accountId = account?.emailVerified ? account.id : null;
  const entry = `${accountId ?? ''}:${draftId ?? ''}`;
  const [verified, setVerified] = useState<{ entry: string; user: string | null }>();
  const confirmed = useRef<{ context: string | null; user: string | null; mismatch: boolean }>({ context: accountId, user: accountId, mismatch: false });
  if (confirmed.current.context !== accountId) confirmed.current = { context: accountId, user: accountId, mismatch: false };
  useEffect(() => {
    let active = true;
    let requestId = 0;
    const check = async () => {
      const sequence = ++requestId;
      try {
        const r = await request<{ user: { id: string; emailVerified: boolean } | null }>('/api/auth/state');
        if (!active || sequence !== requestId) return;
        if (r.status === 200) {
          const user = r.data.user?.emailVerified ? r.data.user.id : null;
          confirmed.current = { context: accountId, user, mismatch: user !== accountId };
          setVerified({ entry, user });
        } else if (r.status === 401 || r.status === 403) {
          confirmed.current = { context: accountId, user: null, mismatch: true };
          setVerified({ entry, user: null });
        } else setVerified({ entry, user: confirmed.current.mismatch ? null : confirmed.current.user });
      } catch { if (active && sequence === requestId) setVerified({ entry, user: confirmed.current.mismatch ? null : confirmed.current.user }); }
    };
    const visible = () => { if (document.visibilityState === 'visible') void check(); };
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== confirmed.current.user) return;
      confirmed.current = { context: accountId, user: null, mismatch: true }; setVerified({ entry, user: null }); void check();
    };
    void check();
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('focus', visible);
    window.addEventListener('agent-hub:thread-account-changed', changed);
    return () => { active = false; document.removeEventListener('visibilitychange', visible); window.removeEventListener('focus', visible); window.removeEventListener('agent-hub:thread-account-changed', changed); };
  }, [accountId, entry]);
  if (verified?.entry !== entry || !verified.user) return null;
  return draftId ? <DraftEditor key={`${verified.user}:${draftId}`} user={verified.user} id={draftId} /> : <DraftList key={verified.user} user={verified.user} />;
}
function Header({ title }: { title: string }) { const [, navigate] = useRoute(); return <header className="flex min-h-14 items-center gap-3 border-b border-hair px-4"><button className="min-h-11 text-sub text-secondary hover:text-primary" onClick={() => navigate({ page: 'thread-drafts', draftId: null })}>我的草稿</button><span className="text-tertiary">/</span><h1 className="min-w-0 flex-1 truncate text-body font-semibold text-primary">{title}</h1><GlobalMenuButton /></header>; }
function DraftList({ user }: { user: string }) {
  const [, navigate] = useRoute();
  const [local] = useState(() => read(user));
  const remote = useQuery({ queryKey: ['thread-drafts', user], queryFn: async ({ signal }) => { const r = await request<{ drafts: Draft[] }>('/api/me/thread-drafts', { signal, headers: accountHeaders(user) }); if (r.status !== 200) throw new Error(); return r.data.drafts; }, retry: false });
  const remoteDrafts = remote.data ?? [];
  const rows = [...local.filter((d) => (d.body.text.trim() || d.pending) && (!remoteDrafts.some((r) => r.draftId === d.draftId && r.acceptedRevision === r.revision) || !!d.pending || serial(d.body) !== d.synced)), ...remoteDrafts.filter((d) => d.revision !== d.acceptedRevision && !local.some((l) => l.draftId === d.draftId)).map((d) => ({ draftId: d.draftId, body: d.body, revision: d.revision, synced: serial(d.body), updatedAt: d.updatedAt, conflict: d.alternatives.length ? d : undefined }))].sort((a, b) => b.updatedAt - a.updatedAt);
  const siblings = remoteDrafts.flatMap((d) => d.alternatives.map((a) => ({ ...a, draftId: d.draftId })));
  const copySibling = (body: Body) => { const draftId = newThreadDraft(user); write(user, { draftId, body, revision: 0, synced: serial(empty()), updatedAt: Date.now() }); navigate({ page: 'thread-drafts', draftId }); };
  return <div className="flex h-full flex-col"><Header title="草稿" /><main className="mx-auto w-full max-w-3xl overflow-y-auto px-5 py-8"><div className="mb-6 flex items-center justify-between gap-4"><div><h2 className="text-head font-semibold text-primary">我的草稿</h2><p className="mt-1 text-meta text-secondary">只属于你的未发送内容</p></div><button className={PRIMARY_BUTTON} onClick={() => navigate({ page: 'thread-drafts', draftId: newThreadDraft(user) })}>新对话</button></div>{remote.isError ? <p role="alert" className="mb-4 text-meta text-rust">无法读取服务器草稿，下面显示本机保存的内容。</p> : null}<div className="divide-y divide-hair border-y border-hair">{rows.map((d) => <button key={d.draftId} className="block min-h-16 w-full py-3 text-left hover:bg-hover" onClick={() => navigate({ page: 'thread-drafts', draftId: d.draftId })}><span className="block truncate text-body text-primary">{d.body.text.trim() || '未命名草稿'}</span><span className="text-meta text-tertiary">{new Date(d.updatedAt).toLocaleString()} {d.conflict ? ' · 有冲突' : ''}</span></button>)}{siblings.map((a) => <button key={`${a.draftId}:${a.id}`} className="block min-h-16 w-full py-3 text-left hover:bg-hover" onClick={() => copySibling(a.body)}><span className="block truncate text-body text-primary">{a.body.text.trim() || '未命名草稿'}</span><span className="text-meta text-tertiary">冲突版本 · 点击另存为新草稿</span></button>)}{!rows.length && !siblings.length ? <p className="py-8 text-sub text-secondary">还没有草稿。新建对话后，输入的内容会保存在这里。</p> : null}</div></main></div>;
}
function DraftEditor({ user, id }: { user: string; id: string }) {
  const [, navigate] = useRoute();
  const [draft, setDraft] = useState<Local>(() => read(user).find((d) => d.draftId === id) ?? { draftId: id, body: empty(), revision: 0, synced: serial(empty()), updatedAt: Date.now() });
  const current = useRef(draft); const alive = useRef(true); const controller = useRef(new AbortController()); const flight = useRef<Promise<boolean> | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [newBlank] = useState(!draft.body.text && draft.revision === 0 && !draft.pending);
  const focusOnLoad = useRef(newBlank);
  const initialFocus = useRef(document.activeElement);
  useEffect(() => {
    const interacted = () => { focusOnLoad.current = false; };
    document.addEventListener('pointerdown', interacted, true);
    document.addEventListener('keydown', interacted, true);
    return () => { document.removeEventListener('pointerdown', interacted, true); document.removeEventListener('keydown', interacted, true); };
  }, []);
  const [intent, setIntent] = useState<DeviceIntent>(); const [outboxLoaded, setOutboxLoaded] = useState(false);
  const [status, setStatus] = useState(''); const [busy, setBusy] = useState(false); const [loaded, setLoaded] = useState(false);
  const update = (next: Local) => { current.current = next; write(user, next); if (alive.current) setDraft(next); };
  useEffect(() => { alive.current = true; controller.current = new AbortController(); const signal = controller.current.signal; void readIntent(user, id).then(async existing => { if (existing) return null; return request<{ draft: Draft }>(path(id), { signal, headers: accountHeaders(user) }); }).then((r) => {
    if (!r) { if (alive.current) setLoaded(true); return; }
    if (!alive.current || signal.aborted) return;
    const local = current.current;
    if (r.status === 200 && r.data.draft) { const remote = r.data.draft; if (local.revision === 0 && serial(local.body) === local.synced && !local.body.text) update({ draftId: id, body: remote.body, revision: remote.revision, synced: serial(remote.body), updatedAt: remote.updatedAt, conflict: remote.alternatives.length ? remote : undefined }); else if (remote.revision !== local.revision && serial(local.body) === local.synced && !local.pending) update({ ...local, body: remote.body, revision: remote.revision, synced: serial(remote.body), updatedAt: remote.updatedAt, conflict: remote.alternatives.length ? remote : undefined }); }
    else if (r.status !== 404) setStatus('服务器草稿读取失败，内容暂存在本机');
    setLoaded(true);
  }).catch(() => { if (alive.current && !signal.aborted) { setStatus('服务器草稿读取失败，内容暂存在本机'); setLoaded(true); } }); return () => { alive.current = false; controller.current.abort(); }; }, [id, user]);
  useEffect(() => { let active = true; const refresh = () => { void readIntent(user, id).then(value => { if (active) { if (value?.state === 'claimed') setStatus('首发结果未知，请核对结果；不要重复发送。'); setIntent(value); setOutboxLoaded(true); } }).catch(() => { if (active) { setStatus('本机待发送存储不可用，无法安全发送。'); setOutboxLoaded(false); } }); }; refresh(); const unsubscribe = subscribeOutbox(refresh); return () => { active = false; unsubscribe(); }; }, [user, id]);
  useEffect(() => {
    if (!loaded || !outboxLoaded || !focusOnLoad.current) return;
    focusOnLoad.current = false;
    if (!intent && !current.current.body.text && current.current.revision === 0 && (document.activeElement === initialFocus.current || document.activeElement === document.body)) editor.current?.focus();
  }, [loaded, outboxLoaded, intent]);
  const notify = notifyOutbox;
  const edit = (patch: Partial<Body>) => { const old = current.current; update({ ...old, body: { ...old.body, ...patch }, updatedAt: Date.now() }); };
  const save = async (): Promise<boolean> => {
    if (flight.current) { await flight.current; if (current.current.conflict) return false; if (serial(current.current.body) === current.current.synced) return true; }
    const op = (async () => { try {
      const local = current.current;
      if (await readIntent(user, id)) return false;
      if (local.conflict || local.pending) return false;
      if (serial(local.body) === local.synced && local.revision > 0) return true;
      const snapshot = local.body; setStatus('正在保存…');
      const r = await request<{ draft?: Draft; alternative?: unknown }>(path(id), { method: 'PUT', signal: controller.current.signal, headers: accountHeaders(user), body: JSON.stringify({ baseRevision: local.revision, body: snapshot }) });
      if (!alive.current) return false;
      if (r.status === 409 && r.data.draft && r.data.alternative) { update({ ...current.current, conflict: r.data.draft }); setStatus('草稿在其他地方有更新，两份内容都已保留。'); return false; }
      if (r.status !== 200 || !r.data.draft) { setStatus('未能同步，内容保留在本机'); return false; }
      update({ ...current.current, revision: r.data.draft.revision, synced: serial(snapshot) }); setStatus('已保存'); return true;
    } catch { if (alive.current) setStatus('未能同步，内容保留在本机'); return false; } })();
    flight.current = op; const result = await op; flight.current = null; return result;
  };
  useEffect(() => { if (!loaded || !outboxLoaded || intent || draft.conflict || draft.pending || serial(draft.body) === draft.synced) return; const timer = window.setTimeout(() => void save(), 900); return () => window.clearTimeout(timer); }, [draft, loaded, outboxLoaded, intent]);
  useEffect(() => { const sync = () => { if (loaded && outboxLoaded && !intent && !current.current.pending && !current.current.conflict) void save(); }; window.addEventListener('online', sync); return () => window.removeEventListener('online', sync); }, [loaded, outboxLoaded, intent]);
  const displayBody = intent?.body ?? draft.body;
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const canvas = useQuery({ queryKey: ['thread-draft-canvas', user, displayBody.projectId], queryFn: () => api.canvas(displayBody.projectId!), enabled: !!displayBody.projectId });
  const views = useWorkspaceViews(displayBody.projectId ?? ''); const workers = useWorkers();
  const hub = useQuery({ queryKey: ['thread-draft-models', user, displayBody.projectId], queryFn: () => providersApi.modelsExplained({ projectId: displayBody.projectId! }), enabled: !!displayBody.projectId, retry: false });
  const eligible = (views.data ?? []).filter(({ workspace, ownerProjectId }) => workspace.kind === 'long_lived' && !!displayBody.projectId && eligibleWorkdir(workspace, ownerProjectId, displayBody.projectId));
  const selected = eligible.find(({ workspace }) => workspace.id === displayBody.workspaceId);
  const worker = selected ? resolveWorker(workers.list, selected.workspace.workerId) : undefined;
  const agents = (canvas.data?.agents ?? []).filter((agent) => worker?.agentModels?.some((item) => item.agentId === agent.id));
  const offered = modelsFor(workers.list, worker?.workerId ?? null, displayBody.agentId ?? '');
  const models = offered ? withHubModels(offered, workers.list, worker?.workerId ?? null, displayBody.agentId ?? '', hub.data?.providers ?? []).models : [];
  const protocol = hub.data?.providers.find((p) => p.models.some((m) => m.id === displayBody.model))?.protocol ?? null;
  const ready = loaded && outboxLoaded && !intent && !draft.conflict && !draft.pending && !!displayBody.text.trim() && displayBody.text.length <= 32000 && !!selected && !!worker && (worker.state === 'online' || !navigator.onLine) && worker.workerId === displayBody.workerId && !!displayBody.agentId && agents.some((a) => a.id === displayBody.agentId) && !!displayBody.model && models.includes(displayBody.model) && (!startBlockReason(worker, displayBody.agentId, displayBody.model, protocol) || (!navigator.onLine && startBlockReason(worker, displayBody.agentId, displayBody.model, protocol) === '机器不在线')) && !displayBody.attachmentIds.length;
  const openReceipt = (receipt: Receipt | null, pending: NonNullable<Local['pending']>, semanticConfirmed = false) => {
    if (!receipt) { setStatus('尚未查到首发结果，请稍后再次核对；不会自动重发。'); return; }
    if (receipt.draftId !== id || (!semanticConfirmed && (receipt.commandId !== pending.commandId || receipt.revision !== pending.revision)) || serial(current.current.body) !== serial(pending.body)) { setStatus('首发记录需要进一步核对，内容已保留。'); return; }
    remove(user, id); navigate({ page: 'thread', threadId: receipt.threadId });
  };
  const recover = async () => {
    const pending = current.current.pending; if (!pending) return; setBusy(true);
    try { const r = await request<{ receipt: Receipt | null }>(`${path(id)}/launch`, { signal: controller.current.signal, headers: accountHeaders(user) });
      if (!alive.current) return;
      if (r.status === 200) openReceipt(r.data.receipt, pending);
      else setStatus('无法核对首发结果，请稍后重试。');
    } catch { if (alive.current) setStatus('无法核对首发结果，请稍后重试。'); } finally { if (alive.current) setBusy(false); }
  };
  const completeIntent = async (frozen: DeviceIntent, receipt: Receipt) => {
    await forgetIntent(user, id, frozen.commandId); notify();
    const saved = read(user).find(d => d.draftId === id);
    if (saved && serial(saved.body) === serial(frozen.body) && !saved.pending) remove(user, id);
    if (alive.current) navigate({ page: 'thread', threadId: receipt.threadId });
  };
  const processIntent = async (frozen: DeviceIntent) => {
    setBusy(true);
    try {
      const result = await processDeviceIntent(frozen, controller.current.signal);
      if (!alive.current) return;
      const latest = await readIntent(user, id);
      if (!alive.current) return;
      setIntent(latest);
      if (latest?.state === 'sent' && latest.receipt) { await completeIntent(latest, latest.receipt); return; }
      setStatus(result === 'conflict' ? '服务器草稿已变化，待发送内容已保留，不会自动覆盖。' : result === 'account' ? '请使用原账号登录后再连接。' : result === 'claimed' ? (frozen.state === 'claimed' ? '尚未查到首发结果，请稍后再次核对；不会自动重发。' : '首发结果未知，请核对结果；不要重复发送。') : result === 'unavailable' ? '暂时无法确认草稿，待发送内容已保留。' : '待联网发送');
    } catch { if (alive.current) setStatus('本机待发送存储不可用，无法安全发送。'); }
    finally { if (alive.current) setBusy(false); }
  };
  const checkIntent = async () => { if (intent && !busy) await processIntent(intent); };
  useEffect(() => {
    if (!intent) return;
    if (intent.state === 'sent' && intent.receipt) { void completeIntent(intent, intent.receipt); return; }
    if (intent.state !== 'waiting') return;
    const run = () => void processIntent(intent);
    run();
    window.addEventListener('online', run);
    return () => window.removeEventListener('online', run);
  }, [intent?.commandId, intent?.state]);
  const send = async () => { if (!ready || busy) return; setBusy(true); try {
    if (flight.current) await flight.current;
    const local = current.current;
    const frozen = await freezeIntent(user, id, `cmd_${newClientMessageId()}`, local.revision, local.body);
    if (!alive.current) return;
    setIntent(frozen); notify(); setStatus(frozen.state === 'waiting' ? '待联网发送' : '首发结果待核对');
  } catch { if (alive.current) setStatus('本机待发送存储不可用，无法安全发送。'); } finally { if (alive.current) setBusy(false); } };
  const withdraw = async () => { if (!intent) return; try {
    if (await withdrawIntent(user, id, intent.commandId)) { setIntent(undefined); notify(); setStatus('已撤回，可继续编辑。'); }
    else { setIntent(await readIntent(user, id)); setStatus('已开始提交，请核对首发结果。'); }
  } catch { setStatus('无法撤回，请稍后再试。'); } };
  const copyPending = () => { const nextId = newThreadDraft(user); write(user, { draftId: nextId, body: intent?.body ?? current.current.body, revision: 0, synced: serial(empty()), updatedAt: Date.now() }); navigate({ page: 'thread-drafts', draftId: nextId }); };
  return <div className="flex h-full min-h-0 flex-col"><Header title="新对话" /><main className="mx-auto flex w-full max-w-3xl flex-1 flex-col overflow-y-auto px-5 py-7"><div className="mb-6"><h2 className="text-head font-semibold text-primary">新对话</h2><p className="mt-1 text-meta text-secondary">先写下想做的事，再选择工作目录和 Agent。</p></div><label className="mb-2 text-sub font-medium text-primary" htmlFor="thread-text">消息</label><textarea id="thread-text" ref={editor} className={`${INPUT} min-h-40 resize-y`} placeholder="说说你想做什么…" value={displayBody.text} disabled={busy || !!draft.pending || !!intent || !outboxLoaded} onChange={(e) => edit({ text: e.target.value })} /><div className="mt-5 grid gap-4 sm:grid-cols-2"><label className="text-meta text-secondary">项目<select aria-label="项目" className={`${INPUT} mt-1`} value={displayBody.projectId ?? ''} disabled={busy || !!draft.pending || !!intent || !outboxLoaded} onChange={(e) => edit({ projectId: e.target.value || null, workspaceId: null, workerId: null, agentId: null, model: null, options: {} })}><option value="">选择项目…</option>{projects.data?.map((p) => <option value={p.id} key={p.id}>{p.name}</option>)}</select></label><label className="text-meta text-secondary">工作目录<select aria-label="工作目录" className={`${INPUT} mt-1`} value={displayBody.workspaceId ?? ''} disabled={busy || !!draft.pending || !!intent || !outboxLoaded || !displayBody.projectId} onChange={(e) => { const ws = eligible.find((v) => v.workspace.id === e.target.value); edit({ workspaceId: ws?.workspace.id ?? null, workerId: ws ? resolveWorker(workers.list, ws.workspace.workerId)?.workerId ?? null : null, agentId: null, model: null, options: {} }); }}><option value="">选择已关联的持久目录…</option>{eligible.map(({ workspace }) => <option key={workspace.id} value={workspace.id}>{workspaceName(workspace)} · {resolveWorker(workers.list, workspace.workerId)?.label ?? '未知机器'}</option>)}</select></label><label className="text-meta text-secondary">Agent<select aria-label="Agent" className={`${INPUT} mt-1`} value={displayBody.agentId ?? ''} disabled={busy || !!draft.pending || !!intent || !outboxLoaded || !worker} onChange={(e) => edit({ agentId: e.target.value || null, model: null, options: {} })}><option value="">选择 Agent…</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.label}</option>)}</select></label><div className="text-meta text-secondary">模型<div className="mt-1"><ModelPicker label="模型" placeholder="选择模型…" scope={`thread:${worker?.workerId}:${displayBody.agentId}`} value={displayBody.model ?? ''} onChange={(model) => edit({ model })} disabled={busy || !!draft.pending || !!intent || !outboxLoaded || !displayBody.agentId} items={models.map((model) => ({ value: model, label: model }))} /></div></div></div><p className="mt-4 text-meta text-tertiary">{worker ? `运行机器：${worker.label}${worker.state === 'online' ? '' : '（离线）'}` : '请选择项目中已关联的持久工作目录。'} 此机器未提供可选择的启动选项，将使用默认值。</p>{draft.conflict ? <div role="alert" className="mt-4 rounded-md border border-rust p-3 text-sub text-primary"><p>服务器草稿已变化，本机内容和其他版本都已保留。暂不能发送。</p><details className="mt-2"><summary>查看服务器版本</summary><pre className="mt-2 whitespace-pre-wrap break-all">{draft.conflict.body.text}</pre>{draft.conflict.alternatives.map((a) => <pre key={a.id} className="mt-2 whitespace-pre-wrap break-all">{a.body.text}</pre>)}</details></div> : null}<div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-hair pt-4"><p role="status" className="text-meta text-secondary">{intent?.state === 'waiting' ? `待联网发送${status && status !== '待联网发送' ? ` · ${status}` : ''}` : status || (intent || draft.pending ? '首发结果待核对' : '草稿仅对你可见')}</p>{intent ? <div className="flex flex-wrap gap-2">{intent.state === 'waiting' ? <><button className={SECONDARY_BUTTON} onClick={() => void withdraw()}>撤回</button><button className={SECONDARY_BUTTON} disabled={busy} onClick={() => void processIntent(intent)}>检查连接</button></> : <button className={SECONDARY_BUTTON} disabled={busy} onClick={() => void checkIntent()}>核对首发结果</button>}<button className={SECONDARY_BUTTON} disabled={busy} onClick={copyPending}>另存新草稿</button></div> : draft.pending ? <div className="flex flex-wrap gap-2"><button className={SECONDARY_BUTTON} disabled={busy} onClick={() => void recover()}>核对首发结果</button><button className={SECONDARY_BUTTON} disabled={busy} onClick={copyPending}>另存新草稿</button></div> : <button className={PRIMARY_BUTTON} disabled={!ready || busy} onClick={() => void send()}>{busy ? '正在提交…' : '发送'}</button>}</div></main></div>;
}
