import { useCallback, useEffect, useRef, useState } from 'react';
import { DialogShell } from '../../shell/dialog-shell.tsx';
import { managedRequest } from './managed-thread-steer.ts';

type Member = { accountId: string; scope: 'read' | 'write' };
type Invitation = { id: string; accountId: string; scope: 'read' | 'write'; expiresAt: number; acceptedAt: number | null; approvedAt: number | null };
type Collaboration = { enrolled: boolean; canInvite: boolean; canManage: boolean; canTransfer?: boolean; audience: 'project'; teamId: string; projectId: string; version: number | null; stewardId: string; archived: boolean; members?: Member[]; invites?: Invitation[]; environment?: { state: 'available' | 'unavailable'; root?: string } };

type Props = { threadId: string; accountId: string; onDenied: () => void };
export function ThreadCollaboration({ threadId, accountId, onDenied }: Props) {
  const [open, setOpen] = useState(false);
  return <><div className="flex justify-end border-b border-hair px-4"><button type="button" className="min-h-[44px] px-2 text-sub text-link" onClick={() => setOpen(true)}>邀请协作</button></div>{open ? <CollaborationPanel threadId={threadId} accountId={accountId} onDenied={onDenied} onClose={() => setOpen(false)} /> : null}</>;
}

function CollaborationPanel({ threadId, accountId, onDenied, onClose }: Props & { onClose: () => void }) {
  const base = `/api/threads/${encodeURIComponent(threadId)}/collaboration`;
  const [snapshot, setSnapshot] = useState<Collaboration | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [recipient, setRecipient] = useState('');
  const [scope, setScope] = useState<'read' | 'write'>('read');
  const [busy, setBusy] = useState(false);
  const unknownKey = `agent-hub.collaboration-unknown:${encodeURIComponent(accountId)}:${encodeURIComponent(threadId)}`;
  const [unknown, setUnknown] = useState(() => { try { return localStorage.getItem(unknownKey) === '1'; } catch { return true; } });
  const [target, setTarget] = useState('');
  const controllerRef = useRef<AbortController | null>(null);
  const loadVersion = useRef(0);
  const load = useCallback(async () => {
    const controller = controllerRef.current;
    if (!controller) return;
    const version = ++loadVersion.current;
    try {
      const access = await managedRequest<{ thread?: { threadId?: string } }>(accountId, `/api/threads/${encodeURIComponent(threadId)}`, { signal: controller.signal });
      if (controller.signal.aborted || version !== loadVersion.current) return;
      if (access.status === 403 || access.status === 404) { setSnapshot(null); onDenied(); return; }
      if (access.status !== 200 || access.data.thread?.threadId !== threadId) throw new Error();
      const result = await managedRequest<Collaboration>(accountId, base, { signal: controller.signal });
      if (controller.signal.aborted || version !== loadVersion.current) return;
      const item = result.data;
      if (result.status !== 200 || item.audience !== 'project' || typeof item.canInvite !== 'boolean' || typeof item.canManage !== 'boolean' || !(item.version === null || typeof item.version === 'number') || typeof item.teamId !== 'string' || typeof item.projectId !== 'string') throw new Error();
      setSnapshot(item); setError('');
    } catch { if (!controller.signal.aborted && version === loadVersion.current) { setSnapshot(null); setError('无法读取协作信息，请重试。'); } }
  }, [accountId, base, onDenied, threadId]);
  useEffect(() => { const controller = new AbortController(); controllerRef.current = controller; void load(); return () => { controller.abort(); if (controllerRef.current === controller) controllerRef.current = null; }; }, [load]);
  const write = async (path: string, body?: unknown) => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (busy || unknown) return;
    try { localStorage.setItem(unknownKey, '1'); } catch { setNotice('无法保存操作状态，请检查浏览器存储。'); return; }
    setBusy(true); setNotice('');
    try {
      const result = await managedRequest<unknown>(accountId, `${base}${path}`, { method: 'POST', signal: controller.signal, body: JSON.stringify(body ?? {}) });
      if (controller.signal.aborted) return;
      if (result.status >= 500) throw new Error('unknown');
      localStorage.removeItem(unknownKey);
      if (result.status === 403) { loadVersion.current++; setSnapshot(null); setError(''); setNotice('操作未获授权，正在重新核对访问权限。'); await load(); return; }
      if (result.status === 409) { setNotice('协作信息已变化，请重新确认。'); await load(); return; }
      if (result.status < 200 || result.status >= 300) { setNotice('操作未完成，请检查信息后重试。'); return; }
      setNotice(path === '/invites' ? '请求已提交，是否生效以服务端后续状态为准。' : '操作已提交，请查看最新状态。');
      if (path === '/invites') setRecipient('');
      await load();
    } catch { if (!controller.signal.aborted) { try { localStorage.setItem(unknownKey, '1'); } catch { /* fail closed for this mount */ } setUnknown(true); setNotice('结果未知，请先核对状态，勿重复提交。'); } }
    finally { if (!controller.signal.aborted) setBusy(false); }
  };
  return <DialogShell title="邀请协作" onClose={onClose}>
    <div className="space-y-5 p-4 text-sub text-primary">
      {error ? <p role="alert">{error} <button type="button" className="min-h-[44px] text-link underline" onClick={() => void load()}>重试</button></p> : null}
      {!snapshot && !error ? <p role="status">正在读取协作信息…</p> : null}
      {snapshot ? <>
        <section className="rounded-md border border-hair bg-canvas p-3"><h3 className="font-medium">可查看范围</h3><p className="mt-1 text-secondary">原有项目读者、受邀成员及团队管理员可查看。邀请不会取消原有项目读者的访问权。</p><p className="mt-2 text-secondary">{snapshot.environment?.state === 'available' ? `已验证团队执行环境${snapshot.environment.root ? `：${snapshot.environment.root}` : '（路径未提供）'}` : '尚无已验证团队执行环境，成员暂不能发送。'}</p></section>
        {snapshot.canInvite ? <form className="space-y-3" onSubmit={event => { event.preventDefault(); const value = recipient.trim(); if (!value) return; void write('/invites', { ...(value.includes('@') ? { email: value.toLowerCase() } : { accountId: value }), scope, expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000, version: snapshot.version, teamId: snapshot.teamId, projectId: snapshot.projectId }); }}>
          <label className="block">邮箱或账号 ID<input required maxLength={254} autoComplete="off" value={recipient} onChange={event => setRecipient(event.target.value)} className="mt-1 min-h-[44px] w-full rounded-control border border-hair bg-canvas px-3" /></label>
          <label className="block">权限<select value={scope} onChange={event => setScope(event.target.value as 'read' | 'write')} className="mt-1 min-h-[44px] w-full rounded-control border border-hair bg-canvas px-3"><option value="read">只读</option><option value="write">参与</option></select></label>
          <p className="text-secondary">邀请有效期为 7 天。新成员须接受邀请后才能查看；如需管理员批准，请等待处理。</p>
          <button type="submit" disabled={busy || unknown || !recipient.trim()} className="min-h-[44px] rounded-control bg-fg px-4 text-bg disabled:opacity-40">确认邀请</button>
        </form> : <p className="text-secondary">你没有邀请权限，请联系团队管理员。</p>}
        {snapshot.canManage && snapshot.enrolled ? <section className="space-y-3 border-t border-hair pt-4"><h3 className="font-medium">管理协作</h3>{snapshot.invites?.map(invite => <div key={invite.id} className="flex flex-wrap items-center justify-between gap-2"><span className="break-all">{invite.accountId} · {invite.scope === 'write' ? '参与' : '只读'} · {invite.acceptedAt ? '已接受' : '待接受'}{invite.approvedAt ? ' · 已批准' : ' · 待批准'}</span><button type="button" disabled={busy || unknown} className="min-h-[44px] text-link underline disabled:opacity-40" onClick={() => { if (window.confirm('确定撤销该邀请？')) void write(`/invites/${encodeURIComponent(invite.id)}/revoke`); }}>撤销邀请</button></div>)}{snapshot.members?.map(member => <div key={member.accountId} className="flex flex-wrap items-center justify-between gap-2"><span className="break-all">{member.accountId} · {member.scope === 'write' ? '参与' : '只读'}</span><button type="button" disabled={busy || unknown} className="min-h-[44px] text-link underline disabled:opacity-40" onClick={() => { if (window.confirm('确定撤销该成员的协作资格？')) void write(`/members/${encodeURIComponent(member.accountId)}/revoke`, { version: snapshot.version }); }}>撤销资格</button></div>)}
          {snapshot.canTransfer === true ? <><label className="block">移交负责人账号 ID<input value={target} onChange={event => setTarget(event.target.value)} className="mt-1 min-h-[44px] w-full rounded-control border border-hair bg-canvas px-3" /></label><button type="button" disabled={!target.trim() || busy || unknown} className="min-h-[44px] text-link underline disabled:opacity-40" onClick={() => { if (window.confirm('确定移交此团队对话的负责人？')) void write('/transfer', { accountId: target.trim(), version: snapshot.version }); }}>移交负责人</button></> : null}
          <div><button type="button" disabled={busy || unknown} className="min-h-[44px] text-link underline disabled:opacity-40" onClick={() => { if (window.confirm(snapshot.archived ? '确定恢复此团队对话？' : '确定归档此团队对话？')) void write('/archive', { archived: !snapshot.archived, version: snapshot.version }); }}>{snapshot.archived ? '恢复团队对话' : '归档团队对话'}</button></div>
        </section> : null}
      </> : null}
      {notice ? <p role="status" className="text-secondary">{notice}</p> : null}
      {unknown ? <p role="alert">此前操作结果未知。请联系管理员核对，当前不能重复提交。</p> : null}
    </div>
  </DialogShell>;
}
