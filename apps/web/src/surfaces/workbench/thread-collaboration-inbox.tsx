import { useCallback, useEffect, useRef, useState } from 'react';
import { useAccount } from '../../shell/account-context.ts';
import { managedRequest } from './managed-thread-steer.ts';

type Invitation = { id: string; teamId: string; accountId?: string; scope: 'read' | 'write'; expiresAt: number; status: string };
type SharedThread = { threadId: string; teamId: string; scope: 'read' | 'write'; title?: string };
type Section = 'invites' | 'approvals';
type Unknown = { section: Section; id: string };
const decisionLabels: Record<string, string> = { accepted: '已接受', declined: '已婉拒', approved: '已批准', rejected: '已拒绝', revoked: '已撤销', expired: '已过期' };
/** Mount on an authenticated landing surface, including outside any project. */
export function ThreadCollaborationInbox() {
  const account = useAccount();
  return account?.id ? <Inbox key={account.id} accountId={account.id} /> : null;
}
function Inbox({ accountId }: { accountId: string }) {
  const [invites, setInvites] = useState<Invitation[]>([]);
  const [approvals, setApprovals] = useState<Invitation[]>([]);
  const [threads, setThreads] = useState<SharedThread[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState('');
  const key = `agent-hub.collaboration-inbox-unknown:${encodeURIComponent(accountId)}`;
  const [unknown, setUnknown] = useState<Unknown[]>(() => { try { const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]'); if (!Array.isArray(stored)) return []; return stored.flatMap((item: unknown) => typeof item === 'string' ? [{ section: 'invites' as const, id: item }, { section: 'approvals' as const, id: item }] : item && typeof item === 'object' && 'section' in item && 'id' in item && (item.section === 'invites' || item.section === 'approvals') && typeof item.id === 'string' ? [{ section: item.section, id: item.id }] : []); } catch { return []; } });
  const unknownRef = useRef(unknown);
  const saveUnknown = (next: Unknown[]) => { localStorage.setItem(key, JSON.stringify(next)); unknownRef.current = next; setUnknown(next); };
  const isUnknown = (section: Section, id: string) => unknown.some(item => item.section === section && item.id === id);
  const controllerRef = useRef<AbortController | null>(null);
  const loadVersion = useRef(0);
  const load = useCallback(async () => {
    const controller = controllerRef.current;
    if (!controller) return;
    const version = ++loadVersion.current;
    setLoading(true);
    try {
      const [mine, pending, shared] = await Promise.all([
        managedRequest<{ invites: Invitation[] }>(accountId, '/api/me/thread-collaboration/invites', { signal: controller.signal }),
        managedRequest<{ invites: Invitation[] }>(accountId, '/api/me/thread-collaboration/approvals', { signal: controller.signal }),
        managedRequest<{ threads: SharedThread[] }>(accountId, '/api/me/thread-collaboration/threads', { signal: controller.signal })
      ]);
      if (controller.signal.aborted || version !== loadVersion.current) return;
      if (mine.status !== 200 || pending.status !== 200 || shared.status !== 200 || !Array.isArray(mine.data.invites) || !Array.isArray(pending.data.invites) || !Array.isArray(shared.data.threads)) throw new Error();
      setInvites(mine.data.invites); setApprovals(pending.data.invites); setThreads(shared.data.threads); setError('');
    } catch { if (!controller.signal.aborted && version === loadVersion.current) { setInvites([]); setApprovals([]); setThreads([]); setError('无法读取协作信息，请重试。'); } }
    finally { if (!controller.signal.aborted && version === loadVersion.current) setLoading(false); }
  }, [accountId]);
  useEffect(() => { const controller = new AbortController(); controllerRef.current = controller; void load(); return () => { controller.abort(); if (controllerRef.current === controller) controllerRef.current = null; }; }, [load]);
  const act = async (section: Section, id: string, action: 'accept' | 'decline' | 'approve' | 'reject') => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (busy || isUnknown(section, id)) return;
    try { saveUnknown([...unknownRef.current, { section, id }]); } catch { setStatus('无法保存操作状态，请检查浏览器存储。'); return; }
    setBusy(id); setStatus('');
    try {
      const response = await managedRequest<{ threadId?: string; pendingApproval?: boolean }>(accountId, `/api/me/thread-collaboration/${section}/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}', signal: controller.signal });
      if (response.status >= 500) throw new Error('unknown');
      saveUnknown(unknownRef.current.filter(item => item.section !== section || item.id !== id));
      if (response.status === 403) { loadVersion.current++; setLoading(false); setInvites([]); setApprovals([]); setThreads([]); setError('当前账号无法读取邀请。'); return; }
      if (response.status < 200 || response.status >= 300) { setStatus('操作未完成，请刷新后核对。'); await load(); return; }
      if (action === 'accept' && !response.data.pendingApproval && typeof response.data.threadId === 'string' && response.data.threadId) { window.location.hash = `#/threads/${encodeURIComponent(response.data.threadId)}`; }
      else setStatus(action === 'accept' ? (response.data.pendingApproval ? '已接受，等待管理员批准。' : '已提交接受请求；未取得对话地址，请刷新核对。') : '操作已提交。');
      await load();
    } catch { if (!controller.signal.aborted) setStatus('操作结果未知，请核对结果，勿重复提交。'); }
    finally { if (!controller.signal.aborted) setBusy(''); }
  };
  const check = async (item: Unknown) => {
    const controller = controllerRef.current;
    if (!controller || busy) return;
    setBusy(`${item.section}:${item.id}`); setStatus('');
    try {
      const result = await managedRequest<{ decision?: string }>(accountId, `/api/me/thread-collaboration/${item.section}/${encodeURIComponent(item.id)}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (result.status === 403) { loadVersion.current++; setLoading(false); setInvites([]); setApprovals([]); setThreads([]); setError('当前账号无法读取邀请。'); }
      const label = result.status === 200 && typeof result.data?.decision === 'string' ? decisionLabels[result.data.decision] : undefined;
      if (!label) { setStatus('暂时无法确认结果，请稍后再次核对。'); return; }
      saveUnknown(unknownRef.current.filter(value => value.section !== item.section || value.id !== item.id));
      setStatus(`核对结果：${label}。`);
      await load();
    } catch { if (!controller.signal.aborted) setStatus('暂时无法确认结果，请稍后再次核对。'); }
    finally { if (!controller.signal.aborted) setBusy(''); }
  };
  return <section aria-label="协作邀请" className="space-y-3"><div className="flex items-center justify-between"><h2 className="text-body font-medium">协作邀请</h2><button type="button" className="min-h-[44px] text-sub text-link" onClick={() => void load()}>刷新</button></div>{loading ? <p role="status" className="text-sub text-secondary">正在读取协作信息…</p> : null}{error ? <p role="alert" className="text-sub text-secondary">{error}</p> : null}{status ? <p role="status" className="text-sub text-secondary">{status}</p> : null}{!loading && !error && !invites.length && !approvals.length && !threads.length ? <p className="text-sub text-tertiary">暂无协作邀请或团队对话。</p> : null}
    {unknown.map(item => <div key={`${item.section}:${item.id}`} className="rounded-md border border-hair p-3 text-sub"><p>此前{item.section === 'invites' ? '邀请' : '审批'}操作结果未知。</p><button type="button" disabled={!!busy} className="min-h-[44px] text-link underline disabled:opacity-40" onClick={() => void check(item)}>核对结果</button></div>)}
    {invites.map(invite => <div key={`i:${invite.id}`} className="rounded-md border border-hair p-3 text-sub"><p>团队 {invite.teamId} · {invite.scope === 'write' ? '参与' : '只读'} · {invite.status}</p><p className="text-secondary">有效期至 {new Date(invite.expiresAt).toLocaleString()}</p><div className="flex gap-4"><button type="button" disabled={!!busy || isUnknown('invites', invite.id)} className="min-h-[44px] text-link disabled:opacity-40" onClick={() => void act('invites', invite.id, 'accept')}>接受邀请</button><button type="button" disabled={!!busy || isUnknown('invites', invite.id)} className="min-h-[44px] text-link disabled:opacity-40" onClick={() => void act('invites', invite.id, 'decline')}>婉拒</button></div></div>)}
    {approvals.map(invite => <div key={`a:${invite.id}`} className="rounded-md border border-hair p-3 text-sub"><p>团队 {invite.teamId} · 账号 {invite.accountId} · {invite.scope === 'write' ? '参与' : '只读'} · {invite.status}</p><p className="text-secondary">有效期至 {new Date(invite.expiresAt).toLocaleString()}</p><div className="flex gap-4"><button type="button" disabled={!!busy || isUnknown('approvals', invite.id)} className="min-h-[44px] text-link disabled:opacity-40" onClick={() => void act('approvals', invite.id, 'approve')}>批准</button><button type="button" disabled={!!busy || isUnknown('approvals', invite.id)} className="min-h-[44px] text-link disabled:opacity-40" onClick={() => void act('approvals', invite.id, 'reject')}>拒绝</button></div></div>)}
    {threads.length ? <div className="space-y-2"><h3 className="text-sub font-medium">团队对话</h3>{threads.map(thread => <a key={thread.threadId} href={`#/threads/${encodeURIComponent(thread.threadId)}`} className="block rounded-md border border-hair p-3 text-sub text-link"><span className="break-all">{typeof thread.title === 'string' && thread.title.trim() ? thread.title : `对话 ${thread.threadId}`}</span><span className="block text-secondary">团队 {thread.teamId} · {thread.scope === 'write' ? '参与' : '只读'}</span></a>)}</div> : null}
  </section>;
}
