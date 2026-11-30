import { useQuery, useQueryClient } from '@tanstack/react-query';
import { runtimeAssetsApi } from '../api/runtime-assets.ts';
import { ManagementStatus as Empty, ManagementPanel as Panel, ManagementSection as Section, managementAction, managementRow } from '../../ui/management.tsx';
import { useAccount } from '../account-context.ts';
import type { AuthState } from '../api.ts';

export function RuntimeAssetsCatalog() {
  const account = useAccount();
  const queryClient = useQueryClient();
  const catalog = useQuery({ queryKey: ['admin', 'runtime-assets', account?.id], queryFn: () => runtimeAssetsApi.catalog(() => queryClient.getQueryData<AuthState>(['auth'])?.user?.id === account?.id), enabled: !!account?.id, retry: false });
  return (
    <Section title="运行时" aside={<span className="text-meta text-tertiary">版本目录</span>}>
      <Panel>
        <div data-testid="runtime-assets-catalog">
          {catalog.isLoading ? <Empty text="正在读取运行时版本…" state="loading" /> : catalog.isError ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 px-3 py-3 text-meta text-rust">
              无法读取运行时版本。
              <button className={managementAction} onClick={() => void catalog.refetch()}>刷新</button>
            </div>
          ) : catalog.data?.releases.length ? (
            <ul>
              {catalog.data.releases.map((release) => (
                <li key={release.id} data-testid="runtime-asset-release" data-release-id={release.id} className={managementRow}>
                  <div className="flex flex-wrap items-center gap-2 text-body text-primary">
                    <span className="font-medium [overflow-wrap:anywhere]">{release.name}</span>
                    <span className="rounded-sm border border-hair px-1.5 text-meta text-secondary">OpenCode {release.runtimeVersion}</span>
                    {release.pluginVersion ? <span className="rounded-sm border border-hair px-1.5 text-meta text-secondary">omo-slim {release.pluginVersion}</span> : null}
                  </div>
                  <p className="mt-1 text-meta text-tertiary">{release.installable ? '可在支持的机器上安装' : '候选版本，暂不可安装'} · 暂不支持在会话中启用</p>
                </li>
              ))}
            </ul>
          ) : <Empty text="没有运行时版本。" />}
        </div>
      </Panel>
    </Section>
  );
}
