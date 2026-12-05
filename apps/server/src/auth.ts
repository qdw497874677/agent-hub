import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { getConnInfo } from '@hono/node-server/conninfo';
import { createHmac, randomBytes } from 'node:crypto';
import {
  acceptInviteRequest,
  changePasswordRequest,
  profileRequest,
  forgotPasswordRequest,
  loginRequest,
  registerRequest,
  resetPasswordRequest,
  tokenRequest
} from '@agent-hub/contract';
import type { AccountDto, AuthState, LoginDeviceDto } from '@agent-hub/contract';
import type { AccessAdminDeps, AccessRepos, AccountDeps, DomainError, IssuedLogin, Principal, Result, Subject, User, UserId } from '@agent-hub/domain';
import { withAccess } from '@agent-hub/domain';
import {
  ok,
  acceptInvite,
  changePassword,
  previewInvite,
  securityEvent,
  updateProfile,
  asLoginId,
  authenticate,
  isEmailVerified,
  listMyLogins,
  loginWithPassword,
  logout,
  normalizeEmail,
  registerUser,
  registrationFull,
  requestPasswordReset,
  resendVerification,
  resetPassword,
  revokeMyLogin,
  revokeMyOtherLogins,
  verifyEmail
} from '@agent-hub/domain';
import { sameSecret } from './request-guard.ts';
import { createRateLimiter } from './rate-limit.ts';
import { createLoginBackoff } from './login-backoff.ts';
import { WORKDIR_TERMINAL_LOGIN_COOKIE } from './workdir-terminal-ingress.ts';
import { DEVELOPMENT_BROWSER_LOGIN_COOKIE } from './development-browser-ingress.ts';

/**
 * 账号的 HTTP 外壳（docs/design/accounts.md §8–§10）：
 * - 登录态放 httpOnly cookie；https 下才加 Secure 并用 `__Host-` 前缀，http 测试照样能用。
 * - CSRF 用双提交：非 httpOnly 的 hub_csrf cookie + X-Hub-CSRF 请求头，cookie 认证的写请求必须带。
 * - 旧共享 HUB_TOKEN 的登录通道（Bearer / ?token= / token-login）已下线，SEC-1b；它现在只用于 worker 通道。
 */
export interface AuthOptions {
  readonly accounts: AccountDeps;
  /** 邀请要用（接受邀请建账号）；没给就没有邀请接口。 */
  readonly team?: import('./team.ts').TeamRouteDeps;
  /** ADR 0017：自定义角色、显式授权、临时进入、集群管理员。 */
  readonly accessAdmin?: AccessAdminDeps;
  /** 限流：15 分钟内每个 IP 最多登录几次（不分邮箱），默认 30；e2e 用 HUB_LOGIN_RATE_MAX 放宽。另有按邮箱的退避（login-backoff.ts）。 */
  readonly loginRateMax?: number;
  /** 发信类接口（忘记密码、重发验证）每小时每 IP / 每邮箱最多几次，默认 5（设计 §9）。 */
  readonly mailRateMax?: number;
  /** 真能发信（不是只记日志）。 */
  readonly mailDelivery?: boolean;
  /** 自定义角色 + 显式授权（ADR 0017）：认证时挂到 Principal 上。 */
  readonly access?: AccessRepos;
  readonly credentialAdmin?: ManagedCredentialLogin;
  readonly workdirTerminalLogin?: Pick<ManagedCredentialLogin, 'issue'>;
  readonly browserLogin?: Pick<ManagedCredentialLogin, 'issue'>;
}

export const CSRF_HEADER = 'x-hub-csrf';
const LOGIN = 'hub_login';
const CSRF = 'hub_csrf';
// 不走登录态的入口。新机器兑换接入码不在 HTTP 上：走 /worker 长连接的 enroll 握手。
// /api/v2/hooks/：Bot 自动化的 webhook，只认自动化自己的密钥（路由里校验），不认登录态。
const OPEN = ['/api/health', '/api/auth/', '/api/v2/hooks/'];


function isHttps(c: Context): boolean {
  return new URL(c.req.url).protocol === 'https:' || c.req.header('x-forwarded-proto') === 'https';
}
const loginCookieName = (secure: boolean) => (secure ? `__Host-${LOGIN}` : LOGIN);
const CREDENTIAL_ADMIN = '__Host-hub_credential_admin';

function readLoginCookie(c: Context): string {
  return getCookie(c, loginCookieName(true)) ?? getCookie(c, LOGIN) ?? '';
}

export interface ManagedCredentialLogin {
  issue(c: Context, login: IssuedLogin): void;
  token(c: Context): string;
}

/** The proof is separately minted by Hub on password login at its approved HTTPS entrance. */
export function createManagedCredentialLogin(options: { allows(c: Context): boolean; now(): number }): ManagedCredentialLogin {
  const key = randomBytes(32);
  const sign = (token: string, expiry: string) => createHmac('sha256', key).update(`${expiry}:${token}`).digest('base64url');
  return {
    issue(c, login) {
      if (!options.allows(c)) return;
      const expiry = String(login.expiresAt);
      const maxAge = Math.max(0, Math.floor((login.expiresAt - options.now()) / 1000));
      setCookie(c, CREDENTIAL_ADMIN, `${expiry}.${sign(login.token, expiry)}`, { path: '/', secure: true, httpOnly: true, sameSite: 'Strict', maxAge });
    },
    token(c) {
      if (!options.allows(c)) return '';
      const token = getCookie(c, loginCookieName(true)) ?? '';
      const proof = getCookie(c, CREDENTIAL_ADMIN)?.match(/^(\d{1,16})\.([\w-]{43})$/);
      if (!token || !proof || !proof[1] || !proof[2] || Number(proof[1]) <= options.now()) return '';
      return sameSecret(proof[2], sign(token, proof[1])) ? token : '';
    }
  };
}

function clientKey(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown'; // 单测里直接打 app.request，没有 socket
  }
}

const toDto = (user: User): AccountDto => ({
  id: user.id,
  email: user.email,
  displayName: user.displayName,
  role: user.role,
  emailVerified: isEmailVerified(user),
  clusterAdmin: user.clusterAdmin === true
});

function unauthorized(c: Context, message = '请先登录'): Response {
  return c.json({ error: { code: 'unauthorized', message } }, 401);
}

/** 守门中间件认出的身份；没登录就是 null。 */
export type PrincipalOf = (c: Context) => Principal | null;
/**
 * 授权用的主体：登录的人；没有就 null，can() 一律拒绝（ADR 0017）。
 */
export type SubjectOf = (c: Context) => Subject | null;

export function installAuth(app: Hono, options: AuthOptions): { principalOf: PrincipalOf; subjectOf: SubjectOf } {
  const { accounts } = options;
  // 守门中间件认出的身份，路由里直接取，不再查一遍库。
  // Body-size middleware may replace req.raw after checking a streamed body.
  // The authenticated identity belongs to this request context, not the body wrapper.
  const principals = new WeakMap<Context, Principal | null>();
  const backoff = createLoginBackoff(accounts.now);
  const limiter = createRateLimiter({ max: options.loginRateMax ?? 30, windowMs: 15 * 60 * 1000, now: accounts.now });
  const mailLimiter = createRateLimiter({ max: options.mailRateMax ?? 5, windowMs: 60 * 60 * 1000, now: accounts.now });
  const client = (c: Context) => ({ userAgent: c.req.header('user-agent') ?? null, ip: clientKey(c) === 'unknown' ? null : clientKey(c) });

  const issueCookies = (c: Context, issued: IssuedLogin) => {
    const secure = isHttps(c);
    const maxAge = Math.max(0, Math.floor((issued.expiresAt - accounts.now()) / 1000));
    setCookie(c, loginCookieName(secure), issued.token, { httpOnly: true, sameSite: 'Lax', secure, path: '/', maxAge });
    setCookie(c, CSRF, randomBytes(18).toString('base64url'), { httpOnly: false, sameSite: 'Lax', secure, path: '/', maxAge });
  };

  const clearCookies = (c: Context) => {
    deleteCookie(c, loginCookieName(true), { path: '/', secure: true });
    if (options.credentialAdmin) deleteCookie(c, CREDENTIAL_ADMIN, { path: '/', secure: true });
    if (options.workdirTerminalLogin) deleteCookie(c, WORKDIR_TERMINAL_LOGIN_COOKIE, { path: '/', secure: true });
    if (options.browserLogin) deleteCookie(c, DEVELOPMENT_BROWSER_LOGIN_COOKIE, { path: '/', secure: true });
    deleteCookie(c, LOGIN, { path: '/' });
    deleteCookie(c, CSRF, { path: '/' });
  };

  const respond = (c: Context, result: Result<IssuedLogin, DomainError>): Response => {
    if (!result.ok) {
      const status = result.error.code === 'conflict' ? 409 : 400;
      return c.json({ error: { code: result.error.code, message: result.error.message } }, status);
    }
    issueCookies(c, result.value);
    return c.json({ user: toDto(result.value.user) });
  };

  const throttled = (c: Context, key: string): Response | null =>
    limiter.hit(key) ? null : c.json({ error: { code: 'rate_limited', message: '尝试太频繁了，过一会儿再试' } }, 429);
  /** 每个 key 都记一次（不短路），任何一个超了就 429。 */
  const mailThrottled = (c: Context, keys: string[]): Response | null => {
    const results = keys.map((key) => mailLimiter.hit(key));
    return results.every(Boolean) ? null : c.json({ error: { code: 'rate_limited', message: '发得太频繁了，过一会儿再试' } }, 429);
  };

  const csrfOk = (c: Context): boolean => {
    const cookie = getCookie(c, CSRF) ?? '';
    return cookie !== '' && sameSecret(c.req.header(CSRF_HEADER) ?? '', cookie);
  };
  const csrfFailed = (c: Context) => c.json({ error: { code: 'forbidden', message: 'CSRF 校验失败，刷新页面再试' } }, 403);
  /** /api/auth/* 是开放前缀，要身份的那几个路由自己查身份和 CSRF。 */
  const signedIn = (c: Context): Principal | Response => {
    const principal = principals.get(c) ?? null;
    if (!principal) return unauthorized(c);
    if (c.req.method !== 'GET' && !csrfOk(c)) return csrfFailed(c);
    return principal;
  };
  const deviceDto = (row: Awaited<ReturnType<typeof listMyLogins>>[number]): LoginDeviceDto => ({
    id: row.login.id,
    method: row.login.method,
    userAgent: row.login.userAgent,
    ip: row.login.ip,
    createdAt: row.login.createdAt,
    lastSeenAt: row.login.lastSeenAt,
    current: row.current
  });

  // 守门：除了健康检查和账号接口本身，/api/* 都要有身份。
  app.use('/api/*', async (c, next) => {
    const path = c.req.path;
    const principal = await withAccess(options.access, await authenticate(accounts, readLoginCookie(c)), accounts.now());
    principals.set(c, principal);
    if (OPEN.some((open) => (open.endsWith('/') ? path.startsWith(open) : path === open))) return next();

    if (principal) {
      const method = c.req.method;
      if (method !== 'GET' && method !== 'HEAD' && !csrfOk(c)) return csrfFailed(c);
      // 没验证邮箱：能登录，但除了账号接口什么都不给（设计 §6.2）。
      if (!isEmailVerified(principal.user)) {
        return c.json({ error: { code: 'email_unverified', message: '先去邮箱点验证链接' } }, 403);
      }
      return next();
    }
    return unauthorized(c);
  });

  app.get('/api/auth/state', async (c) => {
    const principal = principals.get(c) ?? null;
    const state: AuthState = {
      user: principal ? toDto(principal.user) : null,
      // 还没有主人时总能注册（认领第一个账号），否则看开关。
      registration:
        (await accounts.users.firstClusterAdmin()) === null ||
        ((await accounts.settings.get()).openRegistration && !(await registrationFull(accounts))),
      mailDelivery: options.mailDelivery ?? false
    };
    return c.json(state);
  });

  app.post('/api/auth/register', async (c) => {
    const limited = throttled(c, `register:${clientKey(c)}`);
    if (limited) return limited;
    const parsed = registerRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
    const result = await registerUser(accounts, { ...parsed.data, ...client(c) });
    if (!result.ok) return respond(c, result);
    // 防枚举：新邮箱、已注册的邮箱都是这一句，不发 cookie。
    if (result.value.kind === 'check-email') return c.json({ checkEmail: true }, 202);
    await securityEvent(accounts, result.value.issued.user, 'auth.register', result.value.issued.user.email, '首个账号（hub 管理员）', client(c).ip);
    return respond(c, ok(result.value.issued));
  });

  app.post('/api/auth/login', async (c) => {
    const parsed = loginRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
    const email = normalizeEmail(parsed.data.email);
    const limited = throttled(c, `login:${clientKey(c)}`);
    if (limited) return limited;
    // 按邮箱退避：跟邮箱存不存在无关，所以不泄露账号在不在。
    const wait = backoff.wait(email);
    if (wait > 0) {
      const seconds = Math.ceil(wait / 1000);
      c.header('Retry-After', String(seconds));
      return c.json({ error: { code: 'rate_limited', message: `这个邮箱密码错了太多次，${seconds > 90 ? `${Math.ceil(seconds / 60)} 分钟` : `${seconds} 秒`}后再试` } }, 429);
    }
    const ip = client(c).ip;
    const result = await loginWithPassword(accounts, { ...parsed.data, ...client(c) });
    if (result.ok) {
      backoff.succeed(email);
      await securityEvent(accounts, result.value.user, 'auth.login', result.value.user.email, '', ip);
      options.credentialAdmin?.issue(c, result.value);
      options.workdirTerminalLogin?.issue(c, result.value);
      options.browserLogin?.issue(c, result.value);
    } else {
      backoff.fail(email);
      const known = await accounts.users.byEmail(email);
      const actor = known && known.deletedAt === null ? known : { id: '' as UserId, email, teamId: null };
      await securityEvent(accounts, actor, 'auth.login_failed', email, result.error.message, ip);
    }
    return respond(c, result);
  });

  app.post('/api/auth/logout', async (c) => {
    const principal = principals.get(c) ?? null;
    if (principal) {
      await logout(accounts, principal);
      await securityEvent(accounts, principal.user, 'auth.logout', principal.user.email, '', client(c).ip);
    }
    clearCookies(c);
    return c.json({ ok: true });
  });

  // —— 验证邮箱 ——
  app.post('/api/auth/verify-email', async (c) => {
    const limited = throttled(c, `verify:${clientKey(c)}`);
    if (limited) return limited;
    const parsed = tokenRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
    const result = await verifyEmail(accounts, parsed.data.token);
    if (!result.ok) return c.json({ error: { code: result.error.code, message: result.error.message } }, 400);
    return c.json({ user: toDto(result.value) });
  });

  app.post('/api/auth/resend-verification', async (c) => {
    const who = signedIn(c);
    if (who instanceof Response) return who;
    const limited = mailThrottled(c, [`resend-ip:${clientKey(c)}`, `resend-user:${who.user.id}`]);
    if (limited) return limited;
    const result = await resendVerification(accounts, who);
    if (!result.ok) return c.json({ error: { code: result.error.code, message: result.error.message } }, 404);
    return c.json(result.value);
  });

  // —— 找回密码 ——
  // 不管邮箱存不存在都回 204（防枚举）；限流按 IP 和邮箱各算，跟邮箱存不存在无关。
  app.post('/api/auth/password/forgot', async (c) => {
    const parsed = forgotPasswordRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
    const limited = mailThrottled(c, [`forgot-ip:${clientKey(c)}`, `forgot-email:${normalizeEmail(parsed.data.email)}`]);
    if (limited) return limited;
    await requestPasswordReset(accounts, parsed.data.email);
    return c.body(null, 204);
  });

  app.post('/api/auth/password/reset', async (c) => {
    const limited = throttled(c, `reset:${clientKey(c)}`);
    if (limited) return limited;
    const parsed = resetPasswordRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
    const result = await resetPassword(accounts, { ...parsed.data, ...client(c) });
    if (result.ok) await securityEvent(accounts, result.value.user, 'auth.password_reset', result.value.user.email, '', client(c).ip);
    return respond(c, result);
  });

  // —— 个人设置 ——
  app.post('/api/auth/password/change', async (c) => {
    const who = signedIn(c);
    if (who instanceof Response) return who;
    const limited = throttled(c, `change:${who.user.id}`);
    if (limited) return limited;
    const parsed = changePasswordRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
    const result = await changePassword(accounts, who, { ...parsed.data, ip: client(c).ip });
    if (!result.ok) return c.json({ error: { code: result.error.code, message: result.error.message } }, 400);
    return c.json({ user: toDto(result.value) });
  });

  app.patch('/api/auth/profile', async (c) => {
    const who = signedIn(c);
    if (who instanceof Response) return who;
    const parsed = profileRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
    const result = await updateProfile(accounts, who, { displayName: parsed.data.displayName, ip: client(c).ip });
    if (!result.ok) return c.json({ error: { code: result.error.code, message: result.error.message } }, 400);
    return c.json({ user: toDto(result.value) });
  });

  // —— 接受邀请（不用登录：链接里的令牌就是凭证） ——
  const team = options.team;
  if (team) {
    app.post('/api/auth/invite/preview', async (c) => {
      const limited = throttled(c, `invite:${clientKey(c)}`);
      if (limited) return limited;
      const parsed = tokenRequest.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
      const result = await previewInvite(team, parsed.data.token);
      if (!result.ok) return c.json({ error: { code: result.error.code, message: result.error.message } }, 400);
      return c.json(result.value);
    });
    app.post('/api/auth/invite/accept', async (c) => {
      const limited = throttled(c, `invite:${clientKey(c)}`);
      if (limited) return limited;
      const parsed = acceptInviteRequest.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
      return respond(c, await acceptInvite(team, { ...parsed.data, ...client(c) }));
    });
  }

  // —— 我的登录设备 ——
  app.get('/api/auth/logins', async (c) => {
    const who = signedIn(c);
    if (who instanceof Response) return who;
    return c.json((await listMyLogins(accounts, who)).map(deviceDto));
  });

  app.delete('/api/auth/logins/:id', async (c) => {
    const who = signedIn(c);
    if (who instanceof Response) return who;
    const result = await revokeMyLogin(accounts, who, asLoginId(c.req.param('id')));
    if (!result.ok) return c.json({ error: { code: result.error.code, message: result.error.message } }, 404);
    if (result.value.current) clearCookies(c);
    return c.json(result.value);
  });

  app.post('/api/auth/logins/revoke-others', async (c) => {
    const who = signedIn(c);
    if (who instanceof Response) return who;
    await revokeMyOtherLogins(accounts, who);
    return c.json({ ok: true });
  });

  const principalOf: PrincipalOf = (c) => principals.get(c) ?? null;
  const subjectOf: SubjectOf = (c) => principalOf(c);
  return { principalOf, subjectOf };
}
