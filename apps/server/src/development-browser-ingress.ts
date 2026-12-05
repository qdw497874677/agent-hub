import type { IncomingMessage } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { IssuedLogin } from '@agent-hub/domain';
import { sameSecret } from './request-guard.ts';
import { loginTokenOf } from './terminal-bridge.ts';

const loopback = (address: string | undefined) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
const proofHeader = 'x-hub-browser-proxy-proof';
export const DEVELOPMENT_BROWSER_LOGIN_COOKIE = '__Host-hub_browser_login';

export function createDevelopmentBrowserIngress(input: { bind: string; hubPort: number; origin?: string | null; proxyProof?: string | null; previewPrefix?: string | null }) {
  const key = randomBytes(32);
  const sign = (token: string, expiry: string) => createHmac('sha256', key).update(`${expiry}:${token}`).digest('base64url');
  let remote: URL | null = null;
  try {
    const parsed = new URL(input.origin ?? '');
    if (parsed.protocol === 'https:' && parsed.origin === input.origin && !input.previewPrefix && /^[a-f0-9]{64}$/.test(input.proxyProof ?? '') && loopback(input.bind)) remote = parsed;
  } catch { /* remote disabled */ }
  const localHost = `127.0.0.1:${input.hubPort}`;
  function mode(req: IncomingMessage): 'local' | 'remote' | null {
    if (!loopback(input.bind) || !loopback(req.socket?.remoteAddress)) return null;
    const h = req.headers;
    // Reject duplicate security headers even where Node would otherwise merge or discard them.
    const names = ['host', 'origin', 'x-forwarded-proto', proofHeader, 'cookie'];
    const raw = req.rawHeaders ?? [];
    if (names.some((name) => raw.filter((_, i) => i % 2 === 0 && raw[i]!.toLowerCase() === name).length > 1)) return null;
    if (Object.keys(h).some((name) => name === 'forwarded' || (name.startsWith('x-forwarded-') && name !== 'x-forwarded-proto'))) return null;
    if (h.host === localHost && h['x-forwarded-proto'] === undefined && h[proofHeader] === undefined) return 'local';
    if (remote && h.host === remote.host && h['x-forwarded-proto'] === 'https' && typeof h[proofHeader] === 'string' && sameSecret(h[proofHeader], input.proxyProof!)) return 'remote';
    return null;
  }
  function allowed(req: IncomingMessage, requireOrigin: boolean): boolean {
    const kind = mode(req);
    if (!kind || (input.origin && kind !== 'remote')) return false;
    const origin = kind === 'remote' ? remote!.origin : `http://${localHost}`;
    return req.headers.origin === origin || (!requireOrigin && req.headers.origin === undefined);
  }
  const incoming = (c: Context): IncomingMessage | null => {
    const env = c.env as { incoming?: IncomingMessage; server?: { incoming?: IncomingMessage } } | undefined;
    return env?.server?.incoming ?? env?.incoming ?? null;
  };
  return {
    remoteOrigin: remote?.origin ?? null,
    http(c: Context, requireOrigin: boolean) { const req = incoming(c); return !!req && allowed(req, requireOrigin); },
    browserAvailable(c: Context) { const req = incoming(c); return !!req && allowed(req, false); },
    socket(req: IncomingMessage) { return allowed(req, true); },
    token(cookie: string | undefined, isRemote: boolean) {
      if (!isRemote) return loginTokenOf(cookie);
      const values = (cookie ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith('__Host-hub_login='));
      const token = values.length === 1 ? values[0]!.slice('__Host-hub_login='.length) : '';
      const proofs = (cookie ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${DEVELOPMENT_BROWSER_LOGIN_COOKIE}=`));
      const proof = proofs.length === 1 ? proofs[0]!.slice(DEVELOPMENT_BROWSER_LOGIN_COOKIE.length + 1).match(/^(\d{1,16})\.([\w-]{43})$/) : null;
      return token && proof && Number(proof[1]) > Date.now() && sameSecret(proof[2]!, sign(token, proof[1]!)) ? token : '';
    },
    issue(c: Context, login: IssuedLogin) {
      const req = incoming(c);
      if (!req || mode(req) !== 'remote' || !allowed(req, true)) return;
      const expiry = String(login.expiresAt);
      setCookie(c, DEVELOPMENT_BROWSER_LOGIN_COOKIE, `${expiry}.${sign(login.token, expiry)}`, { path: '/', secure: true, httpOnly: true, sameSite: 'Strict', maxAge: Math.max(0, Math.floor((login.expiresAt - Date.now()) / 1000)) });
    },
    remoteHttp(c: Context) { const req = incoming(c); return !!req && mode(req) === 'remote'; },
    remoteSocket(req: IncomingMessage) { return mode(req) === 'remote'; },
    workerTransport(req: IncomingMessage) {
      if (!loopback(input.bind) || !loopback(req.socket?.remoteAddress)) return false;
      if (mode(req) === 'remote') return true;
      const h = req.headers;
      return h.host === localHost && h[proofHeader] === undefined && !Object.keys(h).some((name) => name === 'forwarded' || name.startsWith('x-forwarded-')) && (req.rawHeaders ?? []).filter((_, i) => i % 2 === 0 && req.rawHeaders[i]!.toLowerCase() === 'host').length <= 1;
    },
  };
}
export type DevelopmentBrowserIngress = ReturnType<typeof createDevelopmentBrowserIngress>;
