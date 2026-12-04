import { coarsePointer } from './device.ts';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { accessApi, authApi, teamApi, RequestFailed, type RoleKey, UNAUTHORIZED_EVENT, type AccountDto, type AuthState, type LoginDeviceDto } from './api.ts';
import { AuditView } from './admin/audit.tsx';
import { TeamGrants, TeamRoles, roleName } from './team-roles.tsx';
import { AgentDefaultsSection } from './agent-defaults.tsx';
import { GitHostTokenPanel } from '../surfaces/workbench/git-dialog.tsx';
import { managementAction, managementDanger, managementField, managementPrimary } from '../ui/management.tsx';

/**
 * 登录闸门：没登录只渲染登录/注册页；登录后把当前账号放进 context。
 */
import { AccountContext, useAccount } from './account-context.ts';

export { useAccount };

const STATE_KEY = ['auth'] as const;

/** 邮件里的链接是 `#/verify?token=…` / `#/reset?token=…`：令牌只在 hash 里，不进服务端日志和 Referer。 */
type MailLink = { kind: 'verify' | 'reset' | 'invite'; token: string };
function takeMailLink(): MailLink | null {
  const match = /^#\/(verify|reset|invite)\?(.*)$/.exec(window.location.hash);
  if (!match) return null;
  const token = new URLSearchParams(match[2]).get('token');
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/`);
  return token ? { kind: match[1] as MailLink['kind'], token } : null;
}

const message = (error: unknown): string | null =>
  error instanceof RequestFailed ? error.detail.message : error ? '网络出错了，再试一次' : null;

export function AuthGate({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [mailLink, setMailLink] = useState<MailLink | null>(() => (typeof window === 'undefined' ? null : takeMailLink()));
  const state = useQuery({ queryKey: STATE_KEY, queryFn: authApi.state, staleTime: Infinity, retry: false, networkMode: 'always' });

  useEffect(() => {
    // 已经开着 hub 的标签页里再点信里的链接：只变 hash，不会重新加载
    const onHash = () => {
      const link = takeMailLink();
      if (link) setMailLink(link);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const onUnauthorized = () => {
      queryClient.setQueryData<AuthState | undefined>(STATE_KEY, (old) => (old ? { ...old, user: null } : old));
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [queryClient]);

  if (mailLink?.kind === 'reset') return <ResetPasswordPage token={mailLink.token} onDone={() => setMailLink(null)} />;
  if (mailLink?.kind === 'invite') return <AcceptInvitePage token={mailLink.token} onDone={() => setMailLink(null)} />;
  if (mailLink?.kind === 'verify') return <VerifyLinkPage token={mailLink.token} onDone={() => setMailLink(null)} />;
  if (state.isPending) return <Splash text="正在确认身份…" />;
  if (state.isError) {
    const status = state.error instanceof RequestFailed ? state.error.status : undefined;
    const text = status === 401 ? '登录已失效，请重新确认身份' : status === 403 ? '没有权限确认身份' : '身份确认失败，请检查连接后重试';
    return <div className="flex h-full items-center justify-center px-4 text-center"><div role="alert" className="text-meta text-tertiary"><p>{text}</p><button type="button" className="min-h-[44px] min-w-[44px] text-sage underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring" disabled={state.isFetching} onClick={() => void state.refetch()}>{state.isFetching ? '正在确认…' : '重试'}</button></div></div>;
  }
  if (!state.data.user) return <LoginPage state={state.data} />;
  if (!state.data.user.emailVerified) return <VerifyEmailPage user={state.data.user} mailDelivery={state.data.mailDelivery} />;
  return <AccountContext.Provider value={state.data.user}>{children}</AccountContext.Provider>;
}

function Splash({ text }: { text: string }) {
  return <div className="flex h-full items-center justify-center text-meta text-tertiary">{text}</div>;
}

const INPUT = `${managementField} w-full min-w-0 [@media(any-pointer:coarse)]:!min-h-[44px]`;
const PRIMARY = `${managementPrimary} w-full [@media(any-pointer:coarse)]:!min-h-[44px]`;
const TEXT_ACTION = 'min-h-[44px] text-meta text-tertiary outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring md:pointer-fine:min-h-[30px] [@media(any-pointer:coarse)]:!min-h-[44px]';

type Mode = 'login' | 'register' | 'forgot';

function LoginPage({ state }: { state: AuthState }) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');

  const [forgotSent, setForgotSent] = useState(false);
  const [registerSent, setRegisterSent] = useState(false);
  const submit = useMutation({
    mutationFn: async () => {
      if (mode === 'forgot') {
        await authApi.forgotPassword(email.trim());
        setForgotSent(true);
        return;
      }
      if (mode === 'register') {
        const result = await authApi.register(email, password, displayName.trim() || undefined);
        // 自助注册：不管邮箱是否已存在都是同一个回应，要去邮箱点链接后再登录
        if ('checkEmail' in result) setRegisterSent(true);
        return result;
      }
      return authApi.login(email, password);
    },
    onSuccess: async (result) => {
      if (mode === 'forgot') return;
      if (result && 'checkEmail' in result) return;
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'auth' });
      await queryClient.invalidateQueries({ queryKey: STATE_KEY });
    }
  });
  const error = message(submit.error);
  const ready = mode === 'forgot' ? email.trim() !== '' : email.trim() !== '' && password !== '';
  const switchTo = (next: Mode) => {
    setMode(next);
    setForgotSent(false);
    setRegisterSent(false);
    submit.reset();
  };

  const tabs: { id: Mode; label: string }[] = [
    { id: 'login', label: '登录' },
    ...(state.registration ? [{ id: 'register' as const, label: '注册' }] : [])
  ];

  return (
    <main className="flex h-full min-h-full items-start justify-center overflow-y-auto overscroll-contain px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(12vh,env(safe-area-inset-top))]">
      <div className="w-full max-w-[380px]">
        <p className="mb-6 text-head text-primary">agent-hub</p>

        <div role="tablist" className="mb-5 flex gap-1 border-b border-hair">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              role="tab"
              aria-selected={mode === tab.id || (mode === 'forgot' && tab.id === 'login')}
              className={`-mb-px min-h-[44px] border-b-2 px-3 py-2 text-sub outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                mode === tab.id || (mode === 'forgot' && tab.id === 'login') ? 'border-fg text-primary' : 'border-transparent text-tertiary hover:text-secondary'
              }`}
              onClick={() => switchTo(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {!state.registration && mode === 'login' && (
          <p className="mb-4 rounded-sm border border-hair bg-card px-3 py-2 text-meta text-tertiary">
            暂不开放注册，请联系管理员。
          </p>
        )}
        {mode === 'register' && registerSent ? (
          <div className="flex flex-col gap-3" role="status">
            <p className="text-body text-primary">去邮箱看看</p>
            <p className="text-meta text-secondary">
              我们给 <span className="text-primary">{email.trim()}</span> 发了一封信，点里面的链接验证邮箱后就能登录。没收到的话看看垃圾箱。
            </p>
            <button type="button" className={`mt-2 ${PRIMARY}`} onClick={() => switchTo('login')}>
              回到登录
            </button>
          </div>
        ) : mode === 'forgot' && forgotSent ? (
          <div className="flex flex-col gap-3" role="status">
            <p className="text-body text-primary">去邮箱看看</p>
            <p className="text-meta text-secondary">
              如果 <span className="text-primary">{email.trim()}</span> 注册过，我们已经发了一封重置密码的信，链接 30 分钟内有效。没收到的话看看垃圾箱。
            </p>
            <button type="button" className={`mt-2 ${PRIMARY}`} onClick={() => switchTo('login')}>
              回到登录
            </button>
          </div>
        ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready && !submit.isPending) submit.mutate();
          }}
        >
          <>
            <label className="text-meta text-secondary" htmlFor="auth-email">邮箱</label>
              <input
                id="auth-email"
                // 打开登录页就能直接输入（触屏不主动弹键盘）
                autoFocus={!coarsePointer()}
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="none"
                className={INPUT}
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              {mode !== 'forgot' && mode === 'register' && (
                <>
                  <label className="text-meta text-secondary" htmlFor="auth-name">名字（可留空）</label>
                  <input id="auth-name" autoComplete="nickname" className={INPUT} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
                </>
              )}
              {mode !== 'forgot' && (
                <>
                  <div className="flex items-baseline justify-between">
                    <label className="text-meta text-secondary" htmlFor="auth-password">密码{mode === 'register' ? '（至少 10 位）' : ''}</label>
                    {mode === 'login' && (
                      <button type="button" className="min-h-[44px] text-meta text-tertiary outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring md:pointer-fine:min-h-[30px] [@media(any-pointer:coarse)]:!min-h-[44px]" onClick={() => switchTo('forgot')}>
                        忘记密码？
                      </button>
                    )}
                  </div>
                  <input
                    id="auth-password"
                    type="password"
                    autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                    className={INPUT}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </>
              )}
            {mode === 'forgot' && <p className="text-meta text-tertiary">输入注册时用的邮箱，我们会发一封重置密码的信。</p>}
          </>
          {error && (
            <p role="alert" className="text-meta text-rust">
              {error}
            </p>
          )}
          <button type="submit" className={`mt-2 ${PRIMARY}`} disabled={!ready || submit.isPending}>
            {submit.isPending ? '请稍候…' : mode === 'register' ? '注册' : mode === 'forgot' ? '发送重置邮件' : '登录'}
          </button>
          {mode === 'forgot' && (
            <button type="button" className={TEXT_ACTION} onClick={() => switchTo('login')}>
              想起来了，回到登录
            </button>
          )}
        </form>
        )}
      </div>
    </main>
  );
}

/** 窄屏优先的居中卡片：图标 + 标题 + 正文 + 操作。 */
function Card({ icon, title, children }: { icon: string; title: string; children: ReactNode }) {
  return (
    <main className="flex h-full min-h-full items-start justify-center overflow-y-auto overscroll-contain px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(12vh,env(safe-area-inset-top))]">
      <div className="w-full max-w-[380px]">
        <div aria-hidden className="mb-4 flex h-12 w-12 items-center justify-center rounded-full border border-hair bg-card text-[22px]">
          {icon}
        </div>
        <p className="text-head text-primary">{title}</p>
        <div className="mt-3 flex flex-col gap-3">{children}</div>
      </div>
    </main>
  );
}

const SECONDARY = `${managementAction} w-full [@media(any-pointer:coarse)]:!min-h-[44px]`;

function mailboxHint(email: string): string {
  const domain = email.split('@')[1] ?? '';
  return domain ? `去 ${domain} 邮箱查收` : '去邮箱查收';
}

/** 登录了但邮箱没验证：只给这一页。 */
function VerifyEmailPage({ user, mailDelivery }: { user: AccountDto; mailDelivery: boolean }) {
  const queryClient = useQueryClient();
  const [cooldown, setCooldown] = useState(0);
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((n) => n - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);
  const resend = useMutation({
    mutationFn: authApi.resendVerification,
    onSuccess: async (result) => {
      setCooldown(60);
      if (result.alreadyVerified) await queryClient.invalidateQueries({ queryKey: STATE_KEY });
    }
  });
  const refresh = useMutation({ mutationFn: () => queryClient.invalidateQueries({ queryKey: STATE_KEY }) });
  const leave = useMutation({
    mutationFn: authApi.logout,
    onSettled: () => queryClient.setQueryData<AuthState | undefined>(STATE_KEY, (old) => (old ? { ...old, user: null } : old))
  });
  return (
    <Card icon="✉️" title="去验证邮箱">
      <p className="text-meta text-secondary">
        我们给 <span className="text-primary">{user.email}</span> 发了一封确认信，点里面的链接就能开始用。链接 30 分钟内有效。
      </p>
      <p className="text-meta text-tertiary">{mailboxHint(user.email)}，没看到的话翻翻垃圾箱。</p>
      {!mailDelivery && (
        <p className="rounded-sm border border-hair bg-card px-3 py-2 text-meta text-tertiary">
          这个 hub 还没配置发信服务，信不会真的寄出。请联系管理员在后台把你标记为已验证。
        </p>
      )}
      {resend.isSuccess && cooldown > 0 && <p role="status" className="text-meta text-secondary">已重新发送。</p>}
      {resend.error && <p role="alert" className="text-meta text-rust">{message(resend.error)}</p>}
      <button className={PRIMARY} onClick={() => refresh.mutate()} disabled={refresh.isPending}>
        我已经点过链接了
      </button>
      <button className={SECONDARY} onClick={() => resend.mutate()} disabled={resend.isPending || cooldown > 0}>
        {cooldown > 0 ? `重新发送（${cooldown} 秒）` : resend.isPending ? '发送中…' : '重新发送验证邮件'}
      </button>
      <button className={`${TEXT_ACTION} hover:text-rust`} onClick={() => leave.mutate()}>
        换个账号登录
      </button>
    </Card>
  );
}

/** 打开邮件里的验证链接。 */
function VerifyLinkPage({ token, onDone }: { token: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const verify = useMutation({
    mutationFn: () => authApi.verifyEmail(token),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: STATE_KEY })
  });
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    verify.mutate();
  }, [verify]);
  if (verify.isError)
    return (
      <Card icon="⚠️" title="链接用不了">
        <p className="text-meta text-secondary">{message(verify.error)}</p>
        <button className={PRIMARY} onClick={onDone}>
          回到 agent-hub
        </button>
      </Card>
    );
  if (verify.isSuccess)
    return (
      <Card icon="✅" title="邮箱已验证">
        <p className="text-meta text-secondary">{verify.data.user.email} 已确认，可以开始用了。</p>
        <button className={PRIMARY} onClick={onDone}>
          进入 agent-hub
        </button>
      </Card>
    );
  return <Splash text="正在验证邮箱…" />;
}

/** 打开邮件里的重置密码链接：设新密码，成功后直接登录。 */
function ResetPasswordPage({ token, onDone }: { token: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const reset = useMutation({
    mutationFn: () => authApi.resetPassword(token, password),
    onSuccess: async () => {
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'auth' });
      await queryClient.invalidateQueries({ queryKey: STATE_KEY });
    }
  });
  const mismatch = again !== '' && again !== password;
  if (reset.isSuccess)
    return (
      <Card icon="🔑" title="密码已更新">
        <p className="text-meta text-secondary">其他设备上的登录都已退出，这台已经帮你登录好了。</p>
        <button className={PRIMARY} onClick={onDone}>
          进入 agent-hub
        </button>
      </Card>
    );
  return (
    <Card icon="🔑" title="设置新密码">
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (password && !mismatch && !reset.isPending) reset.mutate();
        }}
      >
        <label className="text-meta text-secondary" htmlFor="reset-password">新密码（至少 10 位）</label>
        <input id="reset-password" type="password" autoComplete="new-password" className={INPUT} value={password} onChange={(e) => setPassword(e.target.value)} />
        <label className="text-meta text-secondary" htmlFor="reset-again">再输一遍</label>
        <input id="reset-again" type="password" autoComplete="new-password" className={INPUT} value={again} onChange={(e) => setAgain(e.target.value)} />
        {mismatch && <p className="text-meta text-rust">两次输入不一样</p>}
        {reset.error && <p role="alert" className="text-meta text-rust">{message(reset.error)}</p>}
        <button type="submit" className={`mt-2 ${PRIMARY}`} disabled={!password || again !== password || reset.isPending}>
          {reset.isPending ? '请稍候…' : '保存并登录'}
        </button>
        <button type="button" className={TEXT_ACTION} onClick={onDone}>
          取消
        </button>
      </form>
    </Card>
  );
}

function describeDevice(ua: string | null): string {
  if (!ua) return '未知设备';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : null;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : null;
  return [browser, os].filter(Boolean).join(' · ') || ua.slice(0, 40);
}

const when = (ms: number) => new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** 我的登录设备：逐台登出，或一键登出其他所有设备。 */
export function DeviceSettings() {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ['auth', 'logins'], queryFn: authApi.logins });
  const afterRevoke = async (result?: { current?: boolean }) => {
    if (result?.current) {
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'auth' });
      queryClient.setQueryData<AuthState | undefined>(STATE_KEY, (old) => (old ? { ...old, user: null } : old));
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ['auth', 'logins'] });
  };
  const revoke = useMutation({ mutationFn: authApi.revokeLogin, onSuccess: afterRevoke });
  const others = useMutation({ mutationFn: authApi.revokeOtherLogins, onSuccess: () => afterRevoke() });
  const devices: LoginDeviceDto[] = list.data ?? [];
  return (
    <>
      <p className="text-sub text-primary">登录设备</p>
      {list.isPending ? (
        <p className="mt-4 text-meta text-tertiary">加载中…</p>
      ) : (
        <ul className="mt-3 flex flex-col gap-2">
          {devices.map((device) => (
            <li key={device.id} className="flex items-center gap-3 rounded-sm border border-hair bg-card px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-meta text-primary">
                  {describeDevice(device.userAgent)}
                  {device.current && <span className="ml-2 rounded-sm bg-selected px-1.5 py-0.5 text-[11px] text-primary">这台</span>}
                </p>
                <p className="truncate text-[11px] text-tertiary">
                  {device.ip ?? '未知 IP'} · 最近 {when(device.lastSeenAt)} · {device.method === 'password' ? '密码登录' : '令牌登录'}
                </p>
              </div>
              <button
                className={`${managementDanger} shrink-0 [@media(any-pointer:coarse)]:!min-h-[44px]`}
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(device.id)}
              >
                登出
              </button>
            </li>
          ))}
        </ul>
      )}
      {(revoke.error || others.error) && <p role="alert" className="mt-2 text-meta text-rust">{message(revoke.error ?? others.error)}</p>}
      <button
        className={`${managementDanger} mt-4 w-full [@media(any-pointer:coarse)]:!min-h-[44px]`}
        disabled={others.isPending || devices.length <= 1}
        onClick={() => others.mutate()}
      >
        {others.isSuccess && devices.length <= 1 ? '其他设备都已登出' : '登出其他所有设备'}
      </button>
    </>
  );
}

export function useLogout() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: authApi.logout,
    onSettled: () => {
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'auth' });
      queryClient.setQueryData<AuthState | undefined>(STATE_KEY, (old) => (old ? { ...old, user: null } : old));
    }
  });
}

const BUILTIN_LABEL: Record<string, string> = { owner: '主人', admin: '管理员', member: '成员', viewer: '只读' };
export const roleLabel = (role: string, custom?: ReadonlyMap<string, string>) => BUILTIN_LABEL[role] ?? custom?.get(role) ?? '自定义角色';
const SMALL_DANGER = `${managementDanger} shrink-0 [@media(any-pointer:coarse)]:!min-h-[44px]`;

/** 我的团队：人人能看成员；团队 owner（和 hub 管理员）能邀请、撤销邀请、改角色、删人。 */
export function TeamSettings({ modelsOnly = false, hideDefaults = false }: { modelsOnly?: boolean; hideDefaults?: boolean }) {
  const queryClient = useQueryClient();
  const me = useAccount();
  const team = useQuery({ queryKey: ['team'], queryFn: teamApi.team });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['team'] });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<RoleKey>('member');
  const roles = useQuery({ queryKey: ['team', 'roles'], queryFn: accessApi.roles, enabled: team.data?.canManage === true });
  const customNames = new Map((roles.data ?? []).filter((r) => !r.builtin).map((r) => [r.key as string, r.name]));
  // admin 不能给出 owner / admin，也不能改 owner / admin（服务端同样拦）
  const actorIsOwner = me?.role === 'owner' || me?.clusterAdmin === true;
  const assignable = (roles.data ?? []).filter((r) => actorIsOwner || (r.key !== 'owner' && r.key !== 'admin'));
  const [overLimit, setOverLimit] = useState(false);
  const invite = useMutation({
    mutationFn: () => teamApi.invite(email.trim(), role, overLimit),
    onSuccess: async () => {
      setEmail('');
      setOverLimit(false);
      await refresh();
    }
  });
  const act = useMutation({
    mutationFn: async (input: { kind: 'revoke' | 'role' | 'remove'; id: string; role?: RoleKey }) => {
      if (input.kind === 'revoke') return teamApi.revokeInvite(input.id);
      if (input.kind === 'role') return teamApi.setRole(input.id, input.role!);
      return teamApi.remove(input.id);
    },
    onSuccess: refresh
  });
  const data = team.data;
  const full = data?.seatsLeft !== null && data?.seatsLeft !== undefined && data.seatsLeft <= 0;
  return (
    <>
      {!modelsOnly && <p className="text-sub text-primary">{data?.name ?? '我的团队'}</p>}
      {!modelsOnly && data?.seatsLeft !== null && data?.seatsLeft !== undefined ? (
        <p className="mt-1 text-meta text-tertiary">剩余名额 {Math.max(0, data.seatsLeft)}</p>
      ) : null}
      {team.isPending ? (
        <p className="mt-4 text-meta text-tertiary">加载中…</p>
      ) : team.isError ? (
        <p role="alert" className="mt-4 text-meta text-rust">{message(team.error)}</p>
      ) : (
        <>
          {/* 人人能看（成员的输入框只读）；保存按 canManage 收在区块里 */}
          {!hideDefaults && <AgentDefaultsSection canManage={data!.canManage} />}
          {!modelsOnly && <>
          <ul className="mt-3 flex flex-col gap-2">
            {data!.members.map((member) => (
              <li key={member.id} data-testid="team-member" className="flex flex-wrap items-center gap-2 rounded-control border border-hair bg-panel px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-meta text-primary">
                    {member.displayName}
                    {member.id === me?.id && <span className="ml-2 text-[11px] text-tertiary">你</span>}
                  </p>
                  <p className="truncate text-[11px] text-tertiary">
                    {member.email} · {member.teamOwner ? '团队主人' : roleLabel(member.role, customNames)}
                    {member.disabled ? ' · 已停用' : ''}
                  </p>
                </div>
                {data!.canManage && !member.teamOwner && member.id !== me?.id && (
                  <>
                    <select
                      aria-label={`${member.email} 的角色`}
                      data-testid="member-role"
                      className={`${managementField} max-w-[7.5rem] shrink-0 [@media(any-pointer:coarse)]:!min-h-[44px]`}
                      disabled={act.isPending || (!actorIsOwner && (member.role === 'owner' || member.role === 'admin'))}
                      value={member.role}
                      onChange={(e) => act.mutate({ kind: 'role', id: member.id, role: e.target.value as RoleKey })}
                    >
                      {!assignable.some((r) => r.key === member.role) && <option value={member.role}>{roleLabel(member.role, customNames)}</option>}
                      {assignable.map((r) => <option key={r.key} value={r.key}>{roleName(r)}</option>)}
                    </select>
                    <button
                      className={SMALL_DANGER}
                      disabled={act.isPending}
                      onClick={() => {
                        if (window.confirm(`删除 ${member.email}？账号会被匿名化、立刻掉线，TA 的项目转给团队主人。不能撤销。`))
                          act.mutate({ kind: 'remove', id: member.id });
                      }}
                    >
                      删除
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
          {data!.canManage && (
            <>
              {data!.invites.length > 0 && (
                <>
                  <p className="mt-4 text-meta text-secondary">待接受的邀请</p>
                  <ul className="mt-2 flex flex-col gap-2">
                    {data!.invites.map((pending) => (
                      <li key={pending.id} data-testid="team-invite" className="flex items-center gap-2 rounded-sm border border-dashed border-hair px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-meta text-primary">{pending.email}</p>
                          <p className="truncate text-[11px] text-tertiary">
                            {roleLabel(pending.role)} · {when(pending.expiresAt)} 前有效{pending.allowOverLimit ? ' · 超出名额' : ''}
                          </p>
                        </div>
                        <button className={SMALL_DANGER} disabled={act.isPending} onClick={() => act.mutate({ kind: 'revoke', id: pending.id })}>
                          撤销
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <form
                className="mt-4 flex flex-col gap-2 rounded-control border border-hair bg-panel p-3 md:p-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (email.trim() && !invite.isPending) invite.mutate();
                }}
              >
                <label className="text-meta text-secondary" htmlFor="invite-email">邀请成员</label>
                <div className="flex flex-wrap gap-2">
                  <input
                    id="invite-email"
                    type="email"
                    autoCapitalize="none"
                    className={INPUT}
                    placeholder="name@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                  <select aria-label="角色" className={`${managementField} [@media(any-pointer:coarse)]:!min-h-[44px]`} value={role} onChange={(e) => setRole(e.target.value as RoleKey)}>
                    {(assignable.length ? assignable.map((r) => ({ key: r.key, label: roleName(r) })) : [{ key: 'member' as RoleKey, label: '成员' }]).map((r) => (
                      <option key={r.key} value={r.key}>{r.label}</option>
                    ))}
                  </select>
                </div>
                {full && data!.isTeamOwner && (
                  <label className="flex min-h-[44px] items-center gap-2 text-meta text-secondary md:pointer-fine:min-h-[30px] [@media(any-pointer:coarse)]:!min-h-[44px]">
                    <input type="checkbox" checked={overLimit} onChange={(e) => setOverLimit(e.target.checked)} />
                    名额已满，仍然邀请（超出 HUB_MAX_USERS）
                  </label>
                )}
                {invite.isSuccess && <p role="status" className="text-meta text-secondary">邀请已发出。</p>}
                {invite.error && <p role="alert" className="text-meta text-rust">{message(invite.error)}</p>}
                <button type="submit" className={PRIMARY} disabled={!email.trim() || invite.isPending}>
                  {invite.isPending ? '发送中…' : '发送邀请'}
                </button>
              </form>
            </>
          )}
          {act.error && <p role="alert" className="mt-2 text-meta text-rust">{message(act.error)}</p>}
          <details className="mt-4" data-testid="team-roles">
            <summary className="min-h-[44px] cursor-pointer py-3 text-meta text-secondary outline-none focus-visible:ring-2 focus-visible:ring-ring md:pointer-fine:min-h-[30px] md:pointer-fine:py-1 [@media(any-pointer:coarse)]:!min-h-[44px]">角色与权限</summary>
            <div className="mt-2">
              <TeamRoles canEdit={data!.isTeamOwner || me?.role === 'owner'} />
            </div>
          </details>
          {data!.canManage && (
            <details className="mt-4">
              <summary className="min-h-[44px] cursor-pointer py-3 text-meta text-secondary outline-none focus-visible:ring-2 focus-visible:ring-ring md:pointer-fine:min-h-[30px] md:pointer-fine:py-1 [@media(any-pointer:coarse)]:!min-h-[44px]">单独授权</summary>
              <div className="mt-2">
                <TeamGrants names={new Map(data!.members.map((m) => [m.id, m.displayName]))} />
              </div>
            </details>
          )}
          {data!.canManage && <GitHostTokenPanel />}
          {data!.canManage && !me?.clusterAdmin && (
            <details className="mt-4">
              <summary className="min-h-[44px] cursor-pointer py-3 text-meta text-secondary outline-none focus-visible:ring-2 focus-visible:ring-ring md:pointer-fine:min-h-[30px] md:pointer-fine:py-1 [@media(any-pointer:coarse)]:!min-h-[44px]">团队安全审计</summary>
              <div className="mt-2">
                <AuditView source="team" />
              </div>
            </details>
          )}
          </>}
        </>
      )}
    </>
  );
}

/** 个人设置：改显示名；改密码要原密码，改完其他设备都会退出。 */
export function ProfileSettings() {
  const queryClient = useQueryClient();
  const me = useAccount();
  const [name, setName] = useState(me?.displayName ?? '');
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [again, setAgain] = useState('');
  const profile = useMutation({
    mutationFn: () => authApi.updateProfile(name.trim()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: STATE_KEY })
  });
  const password = useMutation({
    mutationFn: () => authApi.changePassword(oldPassword, newPassword),
    onSuccess: async () => {
      setOldPassword('');
      setNewPassword('');
      setAgain('');
      await queryClient.invalidateQueries({ queryKey: ['auth', 'logins'] });
    }
  });
  const mismatch = again !== '' && again !== newPassword;
  return (
    <>
      <p className="text-sub text-primary">个人设置</p>
      <form
        className="mt-3 flex flex-col gap-2 rounded-control border border-hair bg-panel p-3 md:p-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && !profile.isPending) profile.mutate();
        }}
      >
        <label className="text-meta text-secondary" htmlFor="settings-name">显示名</label>
        <input id="settings-name" className={INPUT} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
        {profile.isSuccess && <p role="status" className="text-meta text-secondary">已保存。</p>}
        {profile.error && <p role="alert" className="text-meta text-rust">{message(profile.error)}</p>}
        <button type="submit" className={SECONDARY} disabled={!name.trim() || name.trim() === me?.displayName || profile.isPending}>
          保存显示名
        </button>
      </form>
      <form
        className="mt-5 flex flex-col gap-2 rounded-control border border-hair bg-panel p-3 md:p-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (oldPassword && newPassword && !mismatch && !password.isPending) password.mutate();
        }}
      >
        <p className="text-meta text-secondary" title="改完后其他设备会退出，并发一封通知">修改密码</p>
        <label className="text-meta text-secondary" htmlFor="settings-old">原密码</label>
        <input id="settings-old" type="password" autoComplete="current-password" className={INPUT} value={oldPassword} onChange={(e) => setOldPassword(e.target.value)} />
        <label className="text-meta text-secondary" htmlFor="settings-new">新密码（至少 10 位）</label>
        <input id="settings-new" type="password" autoComplete="new-password" className={INPUT} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
        <label className="text-meta text-secondary" htmlFor="settings-again">再输一遍</label>
        <input id="settings-again" type="password" autoComplete="new-password" className={INPUT} value={again} onChange={(e) => setAgain(e.target.value)} />
        {mismatch && <p className="text-meta text-rust">两次输入不一样</p>}
        {password.isSuccess && <p role="status" className="text-meta text-secondary">密码已修改，其他设备已退出。</p>}
        {password.error && <p role="alert" className="text-meta text-rust">{message(password.error)}</p>}
        <button type="submit" className={PRIMARY} disabled={!oldPassword || !newPassword || again !== newPassword || password.isPending}>
          {password.isPending ? '请稍候…' : '修改密码'}
        </button>
      </form>
    </>
  );
}

/** 打开邀请信里的链接：看是谁邀请、进哪个团队，设密码就加入（邮箱算已验证）。 */
function AcceptInvitePage({ token, onDone }: { token: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const preview = useQuery({ queryKey: ['auth', 'invite', token], queryFn: () => authApi.previewInvite(token), retry: false });
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const accept = useMutation({
    mutationFn: () => authApi.acceptInvite(token, password, name.trim() || undefined),
    onSuccess: async () => {
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'auth' });
      await queryClient.invalidateQueries({ queryKey: STATE_KEY });
      onDone();
    }
  });
  const mismatch = again !== '' && again !== password;
  if (preview.isPending) return <Splash text="正在打开邀请…" />;
  if (preview.isError)
    return (
      <Card icon="⚠️" title="邀请用不了">
        <p className="text-meta text-secondary">{message(preview.error)}</p>
        <button className={PRIMARY} onClick={onDone}>回到 agent-hub</button>
      </Card>
    );
  return (
    <Card icon="👋" title={`加入「${preview.data.teamName}」`}>
      <p className="text-meta text-secondary">
        {preview.data.inviterName} 邀请 <span className="text-primary">{preview.data.email}</span> 以{roleLabel(preview.data.role)}身份加入。设个密码就能开始用。
      </p>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (password && !mismatch && !accept.isPending) accept.mutate();
        }}
      >
        <label className="text-meta text-secondary" htmlFor="invite-name">名字（可留空）</label>
        <input id="invite-name" autoComplete="nickname" className={INPUT} value={name} onChange={(e) => setName(e.target.value)} />
        <label className="text-meta text-secondary" htmlFor="invite-password">密码（至少 10 位）</label>
        <input id="invite-password" type="password" autoComplete="new-password" className={INPUT} value={password} onChange={(e) => setPassword(e.target.value)} />
        <label className="text-meta text-secondary" htmlFor="invite-again">再输一遍</label>
        <input id="invite-again" type="password" autoComplete="new-password" className={INPUT} value={again} onChange={(e) => setAgain(e.target.value)} />
        {mismatch && <p className="text-meta text-rust">两次输入不一样</p>}
        {accept.error && <p role="alert" className="text-meta text-rust">{message(accept.error)}</p>}
        <button type="submit" className={`mt-2 ${PRIMARY}`} disabled={!password || again !== password || accept.isPending}>
          {accept.isPending ? '请稍候…' : '加入并登录'}
        </button>
      </form>
    </Card>
  );
}
