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
  const controller = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  async function load(signal: AbortSignal) {
    const next = await api.automations(threadId, accountId, signal);
    if (!signal.aborted) { setData(next); setError(''); }
  }
  useEffect(() => {
    const c = new AbortController(); controller.current = c;
    void load(c.signal).catch((e: unknown) => { if (!c.signal.aborted) { setData(null); if (!denied(e)) setError('无法读取自动化，请重试。'); } });
    return () => { c.abort(); controller.current = null; };
  }, [threadId, accountId]);
  async function operation(action: (signal: AbortSignal) => Promise<unknown>, message: string) {
    const c = controller.current; if (!c || busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setNotice('');
    try {
      await action(c.signal);
      if (c.signal.aborted) return;
      setNotice(message);
      await load(c.signal);
      if (!c.signal.aborted) return true;
    } catch (e) {
      if (!c.signal.aborted) { if (denied(e)) { setData(null); setNotice(''); } else setError('操作结果未确认，请重新读取后核对。'); }
    } finally { busyRef.current = false; if (!c.signal.aborted) setBusy(false); }
  }
  if ((!data && !error) || (data && data.automations.length === 0 && !data.capabilities.create && !error)) return null;
  return <section className={section} aria-label="自动化">
    <h3 className="text-sub font-semibold text-primary">自动化</h3>
    {error && <div role="alert" className="text-meta text-rust">{error} <button type="button" className={button} onClick={() => { const c = controller.current; if (c) void load(c.signal).catch((e: unknown) => { if (!c.signal.aborted) { setData(null); setNotice(''); setError(denied(e) ? '' : '无法读取自动化，请重试。'); } }); }}>重试</button></div>}
    {notice && <p role="status" className="text-meta text-tertiary">{notice}</p>}
    {data?.automations.map(item => <div key={item.id} className="space-y-1 py-1">
      <div className="flex items-baseline justify-between gap-2"><span className="text-sub text-primary">{item.name}</span><span className="text-meta text-tertiary">{item.enabled ? '启用' : '已暂停'}</span></div>
      <p className="text-meta text-tertiary">{item.cron} · {item.timeZone}</p>
      {item.nextRunAt != null && <p className="text-meta text-tertiary">下次：{date(item.nextRunAt)}</p>}
      {item.lastRun && <p className="text-meta text-tertiary">最近：{statuses[item.lastRun.state]} · {date(item.lastRun.at)}</p>}
      <div className="flex flex-wrap gap-2">
        {(item.enabled ? item.capabilities.pause : item.capabilities.resume) && <button className={button} type="button" disabled={busy} onClick={() => void operation(signal => api.setAutomation(threadId, item.id, accountId, signal, !item.enabled), '请求已提交，请以当前状态为准。')}>{item.enabled ? '暂停' : '恢复'}</button>}
        {item.capabilities.run && <button className={button} type="button" disabled={busy} onClick={() => void operation(signal => api.runAutomation(threadId, item.id, accountId, signal, crypto.randomUUID()), '已受理，执行结果以最近状态为准。')}>立即运行</button>}
      </div>
    </div>)}
    {data?.capabilities.create && data.selection && <>
      {!creating ? <button type="button" className={button} onClick={() => setCreating(true)}>添加自动化</button> : <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (!data.selection) return; const selection = data.selection; void operation(signal => api.createAutomation(threadId, accountId, signal, { name, prompt, cron, timeZone, selection }), '请求已提交，请以当前列表为准。').then(success => { if (success) { setCreating(false); setPrompt(''); } }); }}>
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
  const controller = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  async function load(signal: AbortSignal) {
    const next = await api.scripts(subject, accountId, signal);
    if (!signal.aborted) { setData(next); setError(''); }
  }
  useEffect(() => {
    const c = new AbortController(); controller.current = c;
    void load(c.signal).catch((e: unknown) => { if (!c.signal.aborted) { setData(null); if (!denied(e)) setError('无法读取项目脚本，请重试。'); } });
    return () => { c.abort(); controller.current = null; };
  }, [accountId, subject.kind, subject.id]);
  async function operation(action: (signal: AbortSignal) => Promise<void>) {
    const c = controller.current; if (!c || busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setResult(null);
    try { await action(c.signal); }
    catch (e) {
      if (!c.signal.aborted) {
        if (denied(e)) { setData(null); setEditing(false); }
        else if (e instanceof RequestFailed && e.status === 409) { setData(null); setEditing(false); setError('脚本版本或执行目标已变化，请重新读取；不会自动运行。'); }
        else setError('操作结果未确认，请重新读取后核对，不会自动重试。');
      }
    } finally { busyRef.current = false; if (!c.signal.aborted) setBusy(false); }
  }
  if ((!data && !error) || (data && data.scripts.length === 0 && !data.canConfigure && !error)) return null;
  const workerId = environment.workerId;
  const targets = repositories.filter(repo => repo.state === 'ready');
  const validTarget = targets.some(repo => repo.workspaceId === target);
  const bindingId = subject.kind === 'thread' ? environment.bindingId : undefined;
  const canTarget = Boolean(workerId && validTarget && (subject.kind === 'session' || bindingId));
  return <section className={section} aria-label="项目脚本">
    <h3 className="text-sub font-semibold text-primary">项目脚本</h3>
    {error && <div role="alert" className="text-meta text-rust">{error} <button type="button" className={button} onClick={() => { const c = controller.current; if (c) void load(c.signal).catch((e: unknown) => { if (!c.signal.aborted) { setData(null); setResult(null); setError(denied(e) ? '' : '无法读取项目脚本，请重试。'); } }); }}>重试</button></div>}
    {data?.canRun && data.scripts.length > 0 && <>
      {targets.length ? <label className="block text-meta text-tertiary">运行目标仓库<select className={input} disabled={busy} value={target} onChange={e => { setTarget(e.target.value); setResult(null); }}><option value="">请选择仓库</option>{targets.map(repo => <option key={repo.workspaceId} value={repo.workspaceId}>{repo.name}</option>)}</select></label> : <p className="text-meta text-tertiary">没有可核验的 Git 仓库，不能运行脚本。</p>}
      <p className="text-meta text-tertiary">机器：{environment.workerLabel ?? workerId ?? '不可用'} · 版本 {data.revision}</p>
    </>}
    {data?.scripts.map(script => <div key={script.id} className="flex items-center justify-between gap-2"><span className="text-sub text-primary">{script.label}</span>{data.canRun && <button type="button" className={button} disabled={busy || !canTarget} onClick={() => { if (!workerId || !canTarget) return; void operation(async signal => { const next = await api.runScript(subject, accountId, signal, { revision: data.revision, scriptId: script.id, workerId, workspaceId: target, ...(bindingId ? { bindingId } : {}) }); if (!signal.aborted) setResult(next); }); }} aria-label={`运行 ${script.label}`}>运行</button>}</div>)}
    {result && <div role="status" className="space-y-1 text-meta text-tertiary"><p>{result.timedOut ? '运行超时' : `退出码：${result.exitCode ?? '未知'}`} · {repositories.find(repo => repo.workspaceId === result.workspaceId)?.name ?? result.workspaceId} · {environment.workerLabel ?? result.workerId}</p>{result.output && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{result.output}</pre>}</div>}
    {data?.canConfigure && (!editing ? <button type="button" className={button} onClick={() => { setDraft(data.scripts.map(script => script.command ?? '').join('\n')); setEditing(true); }}>{data.scripts.length ? '配置脚本' : '添加脚本'}</button> : <form className="space-y-2" onSubmit={event => { event.preventDefault(); void operation(async signal => { const next = await api.saveScripts(subject, accountId, signal, { revision: data.revision, checks: draft.split('\n').map(line => line.trim()).filter(Boolean) }); if (!signal.aborted) { setData(next); setEditing(false); } }); }}><label className="block text-meta text-tertiary">脚本命令，一行一条<textarea className={input} rows={4} disabled={busy} value={draft} onChange={e => setDraft(e.target.value)} /></label><div className="flex gap-2"><button className={button} type="submit" disabled={busy}>保存</button><button className={button} type="button" disabled={busy} onClick={() => setEditing(false)}>取消</button></div></form>)}
  </section>;
}
