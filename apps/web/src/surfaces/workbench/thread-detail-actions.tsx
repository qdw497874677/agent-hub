import { useEffect, useRef, useState } from 'react';
import type { ThreadDetailsDto, ThreadDetailsRepo, ThreadDetailsSubject } from '@agent-hub/contract';
import { managementAction, managementField } from '../../ui/management.tsx';
import { RequestFailed } from '../../shell/api/http.ts';
import { threadDetailActionsApi as api, type ProjectScripts, type ScriptResult, type ThreadAutomations } from '../../shell/api/thread-detail-actions.ts';

const button = `${managementAction} min-h-11`;
const input = `${managementField} min-h-11 w-full`;
const section = 'space-y-2 border-t border-hair py-3';
const statuses = { accepted: '已受理', running: '运行中', completed: '已完成', failed: '失败', 'not-sent': '未发送', unknown: '结果未知' } as const;
const date = (value: number) => new Date(value).toLocaleString();
const denied = (error: unknown) => error instanceof RequestFailed && (error.status === 403 || error.status === 404 || error.status === 401);

/** Latest request wins, including failed reads; no operation is ever retried here. */
function useOptions<T>(read: (signal: AbortSignal) => Promise<T>, apply: (value: T | null, error?: unknown) => void) {
  const readRef = useRef(read); readRef.current = read;
  const applyRef = useRef(apply); applyRef.current = apply;
  const controller = useRef<AbortController | null>(null);
  const generation = useRef(0);
  async function refresh(): Promise<T | null> {
    const c = controller.current;
    if (!c) return null;
    const id = ++generation.current;
    try {
      const value = await readRef.current(c.signal);
      if (c.signal.aborted || id !== generation.current) return null;
      applyRef.current(value);
      return value;
    } catch (error) {
      if (!c.signal.aborted && id === generation.current) applyRef.current(null, error);
      return null;
    }
  }
  const refreshRef = useRef(refresh); refreshRef.current = refresh;
  useEffect(() => {
    const c = new AbortController(); controller.current = c;
    void refreshRef.current();
    const update = () => { if (document.visibilityState === 'visible') void refreshRef.current(); };
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    const interval = window.setInterval(update, 15_000);
    return () => { generation.current++; c.abort(); controller.current = null; window.clearInterval(interval); window.removeEventListener('focus', update); document.removeEventListener('visibilitychange', update); };
  }, []);
  return { refresh, controller, invalidate: () => { generation.current++; } };
}

// Each identity gets an isolated component lifetime. Aborting also prevents stale writes on unmount.
export function ThreadAutomationSection(props: { threadId: string; accountId: string }) {
  return <Automation key={`${props.accountId}:${props.threadId}`} {...props} />;
}
function Automation({ threadId, accountId }: { threadId: string; accountId: string }) {
  const [data, setData] = useState<ThreadAutomations | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState(''); const [prompt, setPrompt] = useState('');
  const [cron, setCron] = useState(''); const [timeZone, setTimeZone] = useState('');
  const busyRef = useRef(false);
  const previousSelection = useRef<string | null>(null);
  const clearDraft = () => { setCreating(false); setName(''); setPrompt(''); setCron(''); setTimeZone(''); };
  const options = useOptions(signal => api.automations(threadId, accountId, signal), (next, failure) => {
    setData(next);
    const selection = next?.capabilities.create && next.selection ? JSON.stringify(next.selection) : null;
    if (!selection || previousSelection.current && selection !== previousSelection.current) clearDraft();
    previousSelection.current = selection;
    if (!next) { setNotice(''); setError(denied(failure) ? '' : '无法读取自动化，请重试。'); }
    else setError('');
  });
  async function operation(action: (signal: AbortSignal) => Promise<unknown>, message: string) {
    const c = options.controller.current; if (!c || busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setNotice(''); options.invalidate();
    try {
      await action(c.signal);
      if (c.signal.aborted) return;
      const next = await options.refresh();
      if (next && !c.signal.aborted) { if (next.capabilities.create || next.automations.some(item => item.capabilities.run || item.capabilities.pause || item.capabilities.resume)) setNotice(message); return true; }
    } catch (e) {
      if (!c.signal.aborted) {
        if (denied(e)) { options.invalidate(); previousSelection.current = null; setData(null); clearDraft(); setNotice(''); }
        else setError('操作结果未确认，请重新读取后核对。');
      }
    } finally { busyRef.current = false; if (!c.signal.aborted) setBusy(false); }
  }
  async function openCreate() {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try { const next = await options.refresh(); if (next?.capabilities.create && next.selection) setCreating(true); }
    finally { busyRef.current = false; if (options.controller.current && !options.controller.current.signal.aborted) setBusy(false); }
  }
  if ((!data && !error) || (data && data.automations.length === 0 && !data.capabilities.create && !error)) return null;
  return <section className={section} aria-label="自动化">
    <h3 className="text-sub font-semibold text-primary">自动化</h3>
    {error && <div role="alert" className="text-meta text-rust">{error} <button type="button" className={button} onClick={() => void options.refresh()}>重试</button></div>}
    {notice && <p role="status" className="text-meta text-tertiary">{notice}</p>}
    {data?.automations.map(item => <div key={item.id} className="space-y-1 py-1">
      <div className="flex items-baseline justify-between gap-2"><span className="text-sub text-primary">{item.name}</span><span className="text-meta text-tertiary">{item.enabled ? '启用' : '已暂停'}</span></div>
      <p className="text-meta text-tertiary">{item.cron} · {item.timeZone}</p>
      {item.nextRunAt != null && <p className="text-meta text-tertiary">下次：{date(item.nextRunAt)}</p>}
      {item.lastRun && <p className="text-meta text-tertiary">最近：{statuses[item.lastRun.state]}{item.lastRun.at !== undefined && Number.isFinite(item.lastRun.at) ? ` · ${date(item.lastRun.at)}` : ''}</p>}
      <div className="flex flex-wrap gap-2">
        {(item.enabled ? item.capabilities.pause : item.capabilities.resume) && <button className={button} type="button" disabled={busy} onClick={() => void operation(signal => api.setAutomation(threadId, item.id, accountId, signal, !item.enabled), '请求已提交，请以当前状态为准。')}>{item.enabled ? '暂停' : '恢复'}</button>}
        {item.capabilities.run && <button className={button} type="button" disabled={busy} onClick={() => void operation(signal => api.runAutomation(threadId, item.id, accountId, signal, crypto.randomUUID()), '已受理，执行结果以最近状态为准。')}>立即运行</button>}
      </div>
    </div>)}
    {data?.capabilities.create && data.selection && <>
      {!creating ? <button type="button" className={button} disabled={busy} onClick={() => void openCreate()}>添加自动化</button> : <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (!data.selection) return; const selection = data.selection; void operation(signal => api.createAutomation(threadId, accountId, signal, { name, prompt, cron, timeZone, selection }), '请求已提交，请以当前列表为准。').then(success => { if (success) { setCreating(false); setPrompt(''); } }); }}>
        <label className="block text-meta text-tertiary">名称<input className={input} required value={name} onChange={e => setName(e.target.value)} /></label>
        <label className="block text-meta text-tertiary">执行内容<textarea className={input} required value={prompt} onChange={e => setPrompt(e.target.value)} /></label>
        <label className="block text-meta text-tertiary">计划（Cron）<input className={input} required value={cron} onChange={e => setCron(e.target.value)} placeholder="0 9 * * *" /></label>
        <label className="block text-meta text-tertiary">时区<input className={input} required value={timeZone} onChange={e => setTimeZone(e.target.value)} placeholder="Asia/Shanghai" /></label>
        <p className="text-meta text-tertiary">执行者：{data.selection.agentId} · {data.selection.model}</p>
        <div className="flex gap-2"><button className={button} disabled={busy} type="submit">创建</button><button className={button} type="button" onClick={() => setCreating(false)}>取消</button></div>
      </form>}
    </>}
  </section>;
}
export function ThreadScriptSection(props: { subject: ThreadDetailsSubject; accountId: string; environment: NonNullable<ThreadDetailsDto['environment']>; repositories: ThreadDetailsRepo[] }) {
  const { subject, accountId, environment, repositories } = props;
  return <Scripts key={JSON.stringify([accountId, subject.kind, subject.id, environment.sessionId, environment.bindingId, environment.workerId, environment.workspaceId, repositories.map(repo => [repo.workspaceId, repo.repoId])])} {...props} />;
}
function Scripts({ subject, accountId, environment, repositories }: { subject: ThreadDetailsSubject; accountId: string; environment: NonNullable<ThreadDetailsDto['environment']>; repositories: ThreadDetailsRepo[] }) {
  const [data, setData] = useState<ProjectScripts | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ScriptResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [target, setTarget] = useState('');
  const busyRef = useRef(false);
  const accessEpoch = useRef(0);
  const current = useRef<ProjectScripts | null>(null);
  const clearSensitive = () => { setEditing(false); setDraft(''); setResult(null); };
  const options = useOptions(signal => api.scripts(subject, accountId, signal), (next, failure) => {
    const previous = current.current;
    if (!next || previous && (previous.canConfigure && !next.canConfigure || previous.canRun && !next.canRun)) {
      accessEpoch.current++;
      setResult(null);
    }
    if (!next || !next.canConfigure) { setEditing(false); setDraft(''); }
    // Never retain commands from a run-only projection, even if the server sends them.
    const safe = next && !next.canConfigure ? { ...next, scripts: next.scripts.map(({ command: _command, ...script }) => script) } : next;
    current.current = safe; setData(safe);
    setError(!next && !denied(failure) ? '无法读取项目脚本，请重试。' : '');
  });
  async function operation(action: (signal: AbortSignal, epoch: number) => Promise<void>) {
    const c = options.controller.current; if (!c || busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setResult(null); options.invalidate();
    const epoch = accessEpoch.current;
    try { await action(c.signal, epoch); }
    catch (e) {
      if (!c.signal.aborted) {
        if (denied(e) || e instanceof RequestFailed && e.status === 409) {
          options.invalidate(); accessEpoch.current++; current.current = null; setData(null); clearSensitive();
          if (!denied(e)) setError('脚本版本或执行目标已变化，请重新读取；不会自动运行。');
        } else setError('操作结果未确认，请重新读取后核对，不会自动重试。');
      }
    } finally { busyRef.current = false; if (!c.signal.aborted) setBusy(false); }
  }
  async function openEditor() {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try {
      const next = await options.refresh();
      if (next?.canConfigure) { setDraft(next.scripts.map(script => script.command ?? '').join('\n')); setEditing(true); }
    } finally { busyRef.current = false; if (options.controller.current && !options.controller.current.signal.aborted) setBusy(false); }
  }
  if ((!data && !error) || (data && data.scripts.length === 0 && !data.canConfigure && !error)) return null;
  const workerId = environment.workerId;
  const targets = repositories.filter(repo => repo.state === 'ready');
  const validTarget = targets.some(repo => repo.workspaceId === target);
  const bindingId = subject.kind === 'thread' ? environment.bindingId : undefined;
  const canTarget = Boolean(workerId && validTarget && (subject.kind === 'session' || bindingId));
  return <section className={section} aria-label="项目脚本">
    <h3 className="text-sub font-semibold text-primary">项目脚本</h3>
    {error && <div role="alert" className="text-meta text-rust">{error} <button type="button" className={button} onClick={() => void options.refresh()}>重试</button></div>}
    {data?.canRun && data.scripts.length > 0 && <>
      {targets.length ? <label className="block text-meta text-tertiary">运行目标仓库<select className={input} disabled={busy} value={target} onChange={e => { setTarget(e.target.value); setResult(null); }}><option value="">请选择仓库</option>{targets.map(repo => <option key={repo.workspaceId} value={repo.workspaceId}>{repo.name}</option>)}</select></label> : <p className="text-meta text-tertiary">没有可核验的 Git 仓库，不能运行脚本。</p>}
      <p className="text-meta text-tertiary">机器：{environment.workerLabel ?? workerId ?? '不可用'} · 版本 {data.revision}</p>
    </>}
    {data?.scripts.map(script => <div key={script.id} className="flex items-center justify-between gap-2"><span className="text-sub text-primary">{script.label}</span>{data.canRun && <button type="button" className={button} disabled={busy || !canTarget} onClick={() => { if (!workerId || !canTarget) return; void operation(async (signal, epoch) => { const next = await api.runScript(subject, accountId, signal, { revision: data.revision, scriptId: script.id, workerId, workspaceId: target, ...(bindingId ? { bindingId } : {}) }); if (!signal.aborted && epoch === accessEpoch.current && current.current?.canRun) setResult(next); }); }} aria-label={`运行 ${script.label}`}>运行</button>}</div>)}
    {result && <div role="status" className="space-y-1 text-meta text-tertiary"><p>{result.timedOut ? '运行超时' : `退出码：${result.exitCode ?? '未知'}`} · {repositories.find(repo => repo.workspaceId === result.workspaceId)?.name ?? result.workspaceId} · {environment.workerLabel ?? result.workerId}</p>{result.output && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{result.output}</pre>}</div>}
    {data?.canConfigure && (!editing ? <button type="button" className={button} disabled={busy} onClick={() => void openEditor()}>{data.scripts.length ? '配置脚本' : '添加脚本'}</button> : <form className="space-y-2" onSubmit={event => { event.preventDefault(); void operation(async signal => { await api.saveScripts(subject, accountId, signal, { revision: data.revision, checks: draft.split('\n').map(line => line.trim()).filter(Boolean) }); if (!signal.aborted) { await options.refresh(); setEditing(false); setDraft(''); } }); }}><label className="block text-meta text-tertiary">脚本命令，一行一条<textarea className={input} rows={4} disabled={busy} value={draft} onChange={e => setDraft(e.target.value)} /></label><div className="flex gap-2"><button className={button} type="submit" disabled={busy}>保存</button><button className={button} type="button" disabled={busy} onClick={() => setEditing(false)}>取消</button></div></form>)}
  </section>;
}
