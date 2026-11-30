import { useAccount } from '../auth.tsx';
import { Icon } from '../../atoms/icons.tsx';
import { ghostControl } from '../../ui/button.tsx';
import { AppShell } from '../page-shell.tsx';
import { GlobalMenuButton } from '../workbench-shell.tsx';
import { formatRoute, type AdminTab } from '../route.ts';
import { Overview } from './overview.tsx';
import { Users } from './users.tsx';
import { Audit } from './audit.tsx';
import { Components } from './components.tsx';
import { Assets, useUpgradableCount } from './assets.tsx';
import { ADMIN_PAGE_TABS, resolveAdminTab } from './tabs.ts';

const tabIcon = {
  overview: 'home',
  users: 'shield',
  assets: 'layers',
  components: 'wrench',
  audit: 'clock',
  settings: 'settings',
  workers: 'terminal'
} satisfies Record<AdminTab, Parameters<typeof Icon>[0]['name']>;

/**
 * 运营后台（#/admin/<分页>），只有主人能进；服务端对 /api/admin/* 同样只认主人。
 * 窄屏下分页是顶部横向滚动的一排，宽屏是左侧栏。分页清单在 ./tabs.ts，和单测共用一份。
 */
export function AdminPage({ tab }: { tab: AdminTab }) {
  const account = useAccount();
  const upgradable = useUpgradableCount(account?.clusterAdmin === true);
  // 别名映射：收藏夹或旧消息里的 #/admin/settings 不该白屏。
  const active: AdminTab = resolveAdminTab(tab);
  if (account?.clusterAdmin !== true) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-head text-primary">只有 hub 管理员能进运营后台</p>
        <a className="text-meta text-link" href={formatRoute({ page: 'home' })}>
          回首页
        </a>
      </div>
    );
  }
  return (
    <AppShell>
      <header data-testid="page-header" className="flex h-[52px] shrink-0 items-center gap-2 border-b border-hair px-3 md:px-5">
        <a href={formatRoute({ page: 'home' })} aria-label="返回首页" title="首页" className={`${ghostControl} -ml-1 grid size-[44px] shrink-0 place-items-center lg:hidden`}>
          <Icon name="chevron-left" />
        </a>
        <h1 className="min-w-0 flex-1 truncate text-head font-medium text-fg">运营后台</h1>
        <GlobalMenuButton />
      </header>
      <div className="flex min-h-0 flex-1 flex-col md:grid md:grid-cols-[178px_minmax(0,1fr)] lg:grid-cols-[210px_minmax(0,1fr)]">
        <nav aria-label="后台分页" className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-hair bg-panel px-2 py-1 md:flex-col md:gap-1 md:overflow-y-auto md:border-r md:border-b-0 md:p-3">
          {ADMIN_PAGE_TABS.map((item) => (
            <a
              key={item.id}
              href={formatRoute({ page: 'admin', tab: item.id })}
              aria-current={item.id === active ? 'page' : undefined}
              className={`${ghostControl} flex min-h-[44px] shrink-0 items-center justify-center gap-2 whitespace-nowrap px-2.5 text-sub aria-[current=page]:font-semibold md:justify-start md:pointer-fine:min-h-[34px]`}
            >
              <Icon name={tabIcon[item.id]} className="hidden shrink-0 md:block" />
              <span>{item.label}</span>
              {item.id === 'assets' && upgradable > 0 ? (
                <span data-testid="asset-update-badge" title={`${upgradable} 个资产有新版本`} className="rounded-full bg-action px-1.5 text-meta tabular-nums text-action-fg md:ml-auto">
                  {upgradable}
                </span>
              ) : null}
            </a>
          ))}
        </nav>
        <main className="min-h-0 min-w-0 flex-1 overflow-y-auto px-3 py-4 md:px-5 lg:px-7 lg:py-5">
          <div className="mx-auto max-w-[960px]">
            {active === 'overview' && <Overview />}
            {active === 'users' && <Users />}
            {active === 'assets' && <Assets />}
            {active === 'components' && <Components />}
            {active === 'audit' && <Audit />}
          </div>
        </main>
      </div>
    </AppShell>
  );
}
