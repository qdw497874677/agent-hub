import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ManagementPanel, ManagementSection } from '../../ui/management.tsx';
import { threadRequest } from './thread-draft-storage.ts';

type PersonalPolicy = { personal: 'inherit' | 'disabled'; globalEnabled: boolean; effective: boolean };
type AdminPolicy = { enabled: boolean };
function validPersonal(value: PersonalPolicy): boolean {
  return (value?.personal === 'inherit' || value?.personal === 'disabled') && typeof value.globalEnabled === 'boolean' && typeof value.effective === 'boolean';
}

export function ThreadToolSettings({ accountId, admin = false }: { accountId: string; admin?: boolean }) {
  const path = admin ? '/api/admin/thread-tool-policy' : '/api/me/thread-tool-policy';
  const headers = { 'X-Hub-Expected-Account': accountId };
  const settings = useQuery({ queryKey: ['thread-tool-policy', accountId, admin], retry: false, queryFn: async () => {
    const response = await threadRequest<PersonalPolicy | AdminPolicy>(path, { headers });
    if (response.status !== 200 || !(admin ? typeof (response.data as AdminPolicy)?.enabled === 'boolean' : validPersonal(response.data as PersonalPolicy))) throw new Error('读取失败');
    return response.data;
  } });
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [notice, setNotice] = useState('');
  async function refresh() {
    try { await settings.refetch({ throwOnError: true }); setLocked(false); return true; }
    catch { setLocked(true); return false; }
  }
  async function save(patch: { enabled: boolean } | { personal: 'inherit' | 'disabled' }) {
    if (busy || locked || settings.isFetching) return;
    setBusy(true); setNotice('');
    let confirmed = false;
    try {
      const response = await threadRequest<PersonalPolicy | AdminPolicy>(path, { method: 'PATCH', headers, body: JSON.stringify(patch) });
      confirmed = response.status === 200 && ('enabled' in patch
        ? (response.data as AdminPolicy)?.enabled === patch.enabled
        : validPersonal(response.data as PersonalPolicy) && (response.data as PersonalPolicy).personal === patch.personal);
    } catch { /* Re-read instead of claiming success or replaying the write. */ }
    const refreshed = await refresh();
    // The refresh is the authority; never announce success merely because the PATCH returned 200.
    setNotice(!refreshed ? '保存结果未确认，无法读取最新设置。请先重新读取。' : confirmed ? '已重新读取设置。' : '保存未确认，已重新读取当前设置，请核对。');
    setBusy(false);
  }
  const data = settings.data;
  const disabled = busy || locked || settings.isFetching || settings.isError;
  const contents = <ManagementPanel><div className="space-y-3 p-3 md:p-4">
    {!data && !settings.isError && <p role="status" className="text-sub text-tertiary">正在读取设置…</p>}
    {settings.isError && <p role="alert" className="text-sub text-rust">无法读取对话工具设置。</p>}
    {data && (admin ? <label className="flex min-h-11 items-start gap-4"><span className="flex-1"><span className="block text-body text-primary">允许 Agent 使用对话工具</span><span className="block text-meta text-tertiary">关闭后所有账号都不能使用此工具；已有对话不受影响。</span></span><input type="checkbox" role="switch" aria-label="允许 Agent 使用对话工具" className="mt-1 size-4 accent-[var(--color-fg)]" checked={(data as AdminPolicy).enabled} disabled={disabled} onChange={(event) => void save({ enabled: event.target.checked })} /></label> : <>
      <p className="text-sub text-secondary">控制 Agent 是否可以代表你使用对话工具。个人设置不能覆盖管理员的关闭决定。</p>
      <label className="block text-sub text-primary">个人设置<select aria-label="个人设置" className="mt-2 block min-h-11 w-full rounded-control border border-hair bg-panel px-3 text-body text-primary" value={(data as PersonalPolicy).personal} disabled={disabled} onChange={(event) => void save({ personal: event.target.value as PersonalPolicy['personal'] })}><option value="inherit">跟随 Hub 设置</option><option value="disabled">关闭</option></select></label>
      <p className="text-sub text-secondary">Hub 设置：{(data as PersonalPolicy).globalEnabled ? '开启' : '关闭'} · <strong>{(data as PersonalPolicy).effective ? '当前可用' : '当前不可用'}</strong></p>
    </>)}
    {notice && <p role="status" className="text-sub text-secondary">{notice}</p>}
    {(settings.isError || locked) && <button type="button" className="min-h-11 text-sub text-link underline" disabled={busy || settings.isFetching} onClick={() => void refresh().then((ok) => setNotice(ok ? '已读取当前设置，请核对。' : '仍无法读取设置。'))}>重新读取</button>}
  </div></ManagementPanel>;
  return admin ? <ManagementSection title="对话工具">{contents}</ManagementSection> : contents;
}
