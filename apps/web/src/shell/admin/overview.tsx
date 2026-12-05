import { useQuery } from '@tanstack/react-query';
import { adminApi } from '../api.ts';
import type { SettingsDto } from '../api.ts';
import { at, errorText, useAdminAction } from './shared.tsx';
import { ManagementSection as Section, ManagementPanel as Panel, ManagementStatus as Empty, managementRow } from '../../ui/management.tsx';
import { WorkdirTerminalSettings } from './workdir-terminal-settings.tsx';
import { ThreadToolSettings } from '../../surfaces/workbench/thread-tool-settings.tsx';
import { useAccount } from '../account-context.ts';

export function Overview() {
  const account = useAccount();
  const overview = useQuery({ queryKey: ['admin', 'overview'], queryFn: adminApi.overview, refetchInterval: 15_000 });
  const data = overview.data;
  const stats: [string, string][] = data
    ? [
        ['用户', `${data.users}${data.disabledUsers ? `（${data.disabledUsers} 停用）` : ''}`],
        ['在线机器', `${data.onlineWorkers} / ${data.workers}`],
        ['运行中会话', String(data.runningSessions)]
      ]
    : [];
  return (
    <>
      <Section title="概览">
        <Panel>
          {stats.length ? (
            <dl className="grid grid-cols-3 divide-x divide-hair">
              {stats.map(([label, value]) => (
                <div key={label} className="min-w-0 px-2.5 py-2.5 md:px-4">
                  <dt className="text-meta text-fg-muted">{label}</dt>
                  <dd className="mt-0.5 text-head tabular-nums text-fg [overflow-wrap:anywhere]">{value}</dd>
                </div>
              ))}
            </dl>
          ) : <Empty text={overview.isError ? '概览读取失败' : '正在读取概览…'} state={overview.isError ? 'error' : 'loading'} />}
        </Panel>
      </Section>
      <Section title="最近注册">
        {data ? <Panel>
          {data?.recentUsers.length ? (
            <ul>
              {data.recentUsers.map((user) => (
                <li
                  key={user.email}
                  className={`${managementRow} flex flex-wrap items-baseline gap-x-2 gap-y-0.5`}
                >
                  <span className="min-w-0 flex-1 text-body text-primary [overflow-wrap:anywhere]">{user.email}</span>
                  <span className="shrink-0 text-meta text-tertiary">
                    {user.role === 'owner' ? '主人' : '成员'} · {at(user.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <Empty text="还没有人注册" />
          )}
        </Panel> : null}
      </Section>
      <Section title="最近登录">
        {data ? <Panel>
          {data?.recentLogins.length ? (
            <ul>
              {data.recentLogins.map((login, index) => (
                <li key={index} className={managementRow}>
                  <div className="flex items-baseline gap-2">
                    <span className="min-w-0 flex-1 text-body text-primary [overflow-wrap:anywhere]">{login.email}</span>
                    <span className="shrink-0 text-meta text-tertiary">{at(login.at)}</span>
                  </div>
                  <p className="text-meta text-tertiary [overflow-wrap:anywhere]">
                    {login.method === 'password' ? '密码' : login.method} · {login.userAgent ?? '未知设备'}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <Empty text="暂无登录记录" />
          )}
        </Panel> : null}
      </Section>
      <PlatformSettings />
      {account?.clusterAdmin && <ThreadToolSettings key={account.id} accountId={account.id} admin />}
      <WorkdirTerminalSettings />
    </>
  );
}

/** 平台设置：hub 级别的两个开关。原先是独立一页，现在并到概览底部（这两个改动不常发生）。 */
function PlatformSettings() {
  const settings = useQuery({ queryKey: ['admin', 'settings'], queryFn: adminApi.settings });
  const save = useAdminAction((patch: Partial<SettingsDto>) => adminApi.saveSettings(patch));
  const data = settings.data;
  return (
    <Section title="平台设置">
      {save.error ? (
        <p role="alert" className="mb-2 text-meta text-rust">
          {errorText(save.error)}
        </p>
      ) : null}
      <Panel>
        {data ? (
          <>
            <Toggle
              label="开放注册"
              hint="允许新用户注册并创建自己的团队。"
              checked={data.openRegistration}
              disabled={save.isPending}
              onChange={(openRegistration) => save.mutate({ openRegistration })}
            />
            <Toggle
              label="允许成员接入机器"
              checked={data.membersCanAddMachines}
              disabled={save.isPending}
              onChange={(membersCanAddMachines) => save.mutate({ membersCanAddMachines })}
            />
          </>
        ) : (
          <Empty text={settings.isError ? '平台设置读取失败' : '载入中…'} state={settings.isError ? 'error' : 'loading'} />
        )}
      </Panel>
    </Section>
  );
}

function Toggle({
  label,
  hint,
  checked,
  onChange,
  disabled
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled: boolean;
}) {
  return (
    <label className={`${managementRow} flex min-h-[44px] cursor-pointer items-start gap-3`}>
      <span className="min-w-0 flex-1">
        <span className="block text-body text-primary">{label}</span>
        {hint ? <span className="block text-meta text-tertiary">{hint}</span> : null}
      </span>
      <input
        type="checkbox"
        role="switch"
        className="mt-1 h-4 w-4 shrink-0 accent-[var(--color-fg)]"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}
