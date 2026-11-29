import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RequestFailed, type AuthState } from './api.ts';
import { runtimeAssetsApi, type MachineRuntimeAssets } from './api/runtime-assets.ts';
import { SMALL_BUTTON } from './dialog-shell.tsx';

type Pending = { requestId: string; releaseId: string };
const baseId = 'opencode-2.4.2';
const storageKey = (accountId: string, workerId: string) => `agent-hub:runtime-asset-pending:v2:${encodeURIComponent(accountId)}:${encodeURIComponent(workerId)}`;
const legacyKey = (workerId: string) => `agent-hub:runtime-asset-pending:${workerId}`;
const operationText = { installing: '安装中', installed: '安装完成', failed: '安装失败', interrupted: '安装中断' } as const;

function readPending(accountId: string, workerId: string): Pending | null {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(accountId, workerId)) ?? localStorage.getItem(legacyKey(workerId)) ?? 'null') as Pending | null;
    return value && typeof value.requestId === 'string' && typeof value.releaseId === 'string' ? value : null;
  } catch { return null; }
}

function requestId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function MachineRuntimeAssetsSection({ accountId, workerId }: { accountId: string; workerId: string }) {
  const queryClient = useQueryClient();
  const key = ['worker', workerId, 'runtime-assets', accountId] as const;
  const [pending, setPending] = useState<Pending | null>(() => readPending(accountId, workerId));
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const currentAccount = () => mounted.current && queryClient.getQueryData<AuthState>(['auth'])?.user?.id === accountId;
  const query = useQuery({ queryKey: key, queryFn: () => runtimeAssetsApi.machine(workerId, currentAccount), retry: false, refetchInterval: pending ? 3_000 : false });
  const data = query.data;
  const matching = pending && data?.operation?.id === pending.requestId && data.operation.releaseId === pending.releaseId ? data.operation : null;

  useEffect(() => {
    if (pending && matching && matching.state !== 'installing' && currentAccount()) {
      try {
        for (const key of [storageKey(accountId, workerId), legacyKey(workerId)]) {
          const stored = JSON.parse(localStorage.getItem(key) ?? 'null') as Pending | null;
          if (stored?.requestId === pending.requestId && stored.releaseId === pending.releaseId) localStorage.removeItem(key);
        }
      } catch { return; }
      setPending(null);
    }
  }, [pending, matching, workerId, accountId]);

  const submit = async () => {
    if (!currentAccount() || lock.current || pending || sending || !data?.available || !data.releases.some((r) => r.id === baseId && r.installable)) return;
    let request: Pending;
    try { request = { requestId: requestId(), releaseId: baseId }; } catch {
      setMessage('无法生成请求编号，未发送安装请求。');
      return;
    }
    // Keep the request identity across navigation/reload so an uncertain write is never silently retried.
    try {
      if (localStorage.getItem(storageKey(accountId, workerId)) || localStorage.getItem(legacyKey(workerId))) {
        setMessage('已有待核对的安装请求，请刷新页面核对。');
        return;
      }
      localStorage.setItem(storageKey(accountId, workerId), JSON.stringify(request));
    } catch {
      setMessage('无法保存请求编号，未发送安装请求。');
      return;
    }
    lock.current = true;
    setPending(request);
    setSending(true);
    setMessage(null);
    try {
      const response = await runtimeAssetsApi.install(workerId, request, currentAccount);
      if (!currentAccount()) return;
      if (response.operation?.id === request.requestId && response.operation.releaseId === request.releaseId) {
        queryClient.setQueryData<MachineRuntimeAssets>(key, response);
      } else {
        setMessage('未收到匹配的安装回执，请刷新核对；不会自动重发。');
      }
    } catch (error) {
      if (!currentAccount()) return;
      // The server rechecks authorization after dispatch; a 401/403 can arrive after a write.
      if (error instanceof RequestFailed && error.status === 400) {
        try {
          const stored = readPending(accountId, workerId);
          if (stored?.requestId !== request.requestId || stored.releaseId !== request.releaseId) return;
          localStorage.removeItem(storageKey(accountId, workerId));
        } catch { return; }
        setPending(null);
        setMessage(`安装请求未受理：${error.message}`);
      } else {
        setMessage('安装结果未知，请刷新核对；不会自动重发。');
      }
    } finally {
      lock.current = false;
      if (currentAccount()) setSending(false);
    }
  };

  if (query.error instanceof RequestFailed && query.error.status === 403) return null;
  return (
    <>
      <dt className="text-tertiary">批准的运行时</dt>
      <dd className="min-w-0" data-testid="runtime-assets-machine">
        {query.isLoading ? <p className="text-tertiary">正在读取安装状态…</p> : query.isError ? (
          <p role="alert" className="text-rust">无法读取安装状态，请刷新核对。</p>
        ) : data ? (
          <>
            {!data.available ? <p className="break-words text-tertiary">暂不可安装{data.reason ? `：${data.reason}` : ''}</p> : null}
            <ul className="flex flex-col gap-2">
              {data.releases.map((release) => (
                <li key={release.id} data-testid="runtime-assets-machine-release" data-release-id={release.id} className="min-w-0 rounded-sm border border-hair px-2 py-2">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-secondary">{release.name}</span>
                    <span className="text-meta text-tertiary">OpenCode {release.runtimeVersion}{release.pluginVersion ? ` · omo-slim ${release.pluginVersion}` : ''}</span>
                    <span className="text-meta text-tertiary">{data.installed.includes(release.id) ? '已安装' : '未报告安装'}</span>
                    {release.id === baseId && release.installable ? (
                      <button data-testid={`runtime-assets-install-${release.id}`} className={SMALL_BUTTON} disabled={!data.available || !!pending || sending || query.isError || data.operation?.state === 'installing' || data.installed.includes(release.id)} onClick={() => void submit()}>
                        安装 OpenCode {release.runtimeVersion}
                      </button>
                    ) : <span className="text-meta text-tertiary">候选，暂不可安装</span>}
                  </div>
                  <p className="mt-1 text-meta text-tertiary">暂不支持在会话中启用</p>
                </li>
              ))}
            </ul>
            {data.operation ? <p data-testid="runtime-assets-operation" role="status" className="mt-1 break-words text-meta text-secondary">{data.operation.releaseId} · {operationText[data.operation.state]}{data.operation.reason ? `：${data.operation.reason}` : ''}</p> : null}
          </>
        ) : null}
        {pending && !matching ? <p data-testid="runtime-assets-unknown" role="status" className="mt-1 break-words text-meta text-warning">安装请求结果待核对（{pending.requestId}），请刷新查看；不会自动重发。</p> : null}
        {message ? <p role="alert" className="mt-1 break-words text-meta text-warning">{message}</p> : null}
        <button data-testid="runtime-assets-refresh" className={`${SMALL_BUTTON} mt-1.5`} disabled={query.isFetching} onClick={() => void query.refetch()}>刷新状态</button>
      </dd>
    </>
  );
}
