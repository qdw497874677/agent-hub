import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { DEFAULT_PROXY_LIMITS, PayloadTooLarge, errorResponse, forwardProvider, offeredToken, readLimited, safeSubpath, type ProxyLimits, type Upstream } from './provider-proxy.ts';
import type { ProviderRelayDescriptor } from '@agent-hub/domain';

/**
 * Worker 本机的模型提供商中继（ADR 0013 D1）：只听 127.0.0.1，每个会话一个随机句柄 + 令牌。
 * agent 只拿到 http://127.0.0.1:<port>/r/<handle> 和令牌；真密钥（direct）或 hub 中转令牌（via hub）
 * 留在 worker 进程里，由这里换到发往上游的请求头上。令牌和密钥都不进日志。
 */
export interface RelaySession {
  readonly handle: string;
  /** agent 用的 base URL（不含协议路径，agent 自己拼 /chat/completions 等）。 */
  readonly baseUrl: string;
  readonly token: string;
}

export interface ProviderRelay {
  open(sessionId: string, upstream: Upstream, catalog?: readonly ProviderRelayDescriptor[]): Promise<RelaySession>;
  /**
   * 会话进行中热更新上游的模型定义（只有 extra 这类请求参数即时生效；contextWindow / maxTokens 由 agent 启动配置决定）。
   * 中继不存在就静默忽略；handle / token / 监听端口都不动。
   */
  update(sessionId: string, upstream: Pick<Upstream, 'models'>): void;
  close(sessionId: string): void;
  stop(): Promise<void>;
  /** 测试用：当前监听地址。 */
  address(): string | null;
}

interface Entry {
  readonly handle: string;
  readonly token: Buffer;
  /** 热更新时整个换掉（模型定义变了，地址和密钥不变）。 */
  upstream: Upstream;
  readonly catalog?: ReadonlyMap<string, Upstream>;
}

const same = (offered: string, expected: Buffer): boolean => {
  const given = Buffer.from(offered, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
};

export function createProviderRelay(options: { readonly limits?: ProxyLimits; readonly log?: (line: string) => void } = {}): ProviderRelay {
  const limits = options.limits ?? DEFAULT_PROXY_LIMITS;
  const byHandle = new Map<string, Entry>();
  const bySession = new Map<string, string>();
  let server: Server | null = null;
  let listening: Promise<string> | null = null;
  let base: string | null = null;

  async function send(response: ServerResponse, out: Response): Promise<void> {
    const headers: Record<string, string> = {};
    out.headers.forEach((value, name) => (headers[name] = value));
    response.writeHead(out.status, headers);
    if (!out.body) {
      response.end();
      return;
    }
    const body = Readable.fromWeb(out.body as import('node:stream/web').ReadableStream<Uint8Array>);
    response.on('close', () => body.destroy());
    body.on('error', () => response.destroy());
    body.pipe(response);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const matched = /^\/r\/([A-Za-z0-9_-]{16,64})(\/.*)?$/.exec(request.url ?? '');
    const entry = matched ? byHandle.get(matched[1] ?? '') : undefined;
    const headers = { get: (name: string) => { const v = request.headers[name]; return Array.isArray(v) ? (v[0] ?? null) : (v ?? null); } };
    if (!matched || !entry) return send(response, errorResponse(404, '没有这个中继会话（会话已结束？）'));
    if (!same(offeredToken(headers), entry.token)) return send(response, errorResponse(401, '中继令牌不对'));
    let subpath = matched[2] ?? '/';
    let upstream = entry.upstream;
    if (entry.catalog) {
      if (!safeSubpath(subpath)) return send(response, errorResponse(400, '路径不合法'));
      const route = /^\/catalog\/([a-z0-9][a-z0-9-]{0,30})(\/[^?]*)?(\?.*)?$/.exec(subpath);
      const selected = route && entry.catalog.get(route[1] ?? '');
      if (!route || !selected) return send(response, errorResponse(404, '没有这个提供商'));
      upstream = selected;
      subpath = (route[2] ?? '/') + (route[3] ?? '');
    }
    let body: Uint8Array;
    try {
      body = await readLimited(request, limits.maxRequestBytes);
    } catch (failure) {
      return send(response, errorResponse(failure instanceof PayloadTooLarge ? 413 : 400, failure instanceof PayloadTooLarge ? '请求体太大' : '请求体读不完'));
    }
    const out = await forwardProvider({ method: request.method ?? 'GET', subpath, headers, body }, upstream, limits);
    return send(response, out);
  }

  function listen(): Promise<string> {
    if (listening) return listening;
    listening = new Promise((resolve, reject) => {
      const created = createServer((request, response) => {
        handle(request, response).catch(() => {
          if (!response.headersSent) response.writeHead(500);
          response.end();
        });
      });
      // 流式响应可能很长：交给 forwardProvider 的总时长控制
      created.requestTimeout = 0;
      created.headersTimeout = 60_000;
      created.once('error', reject);
      created.listen(0, '127.0.0.1', () => {
        const address = created.address();
        if (address === null || typeof address === 'string') return reject(new Error('中继没有拿到端口'));
        server = created;
        base = `http://127.0.0.1:${address.port}`;
        resolve(base);
      });
    });
    return listening;
  }

  return {
    async open(sessionId, upstream, catalog) {
      let routes: Map<string, Upstream> | undefined;
      if (catalog !== undefined) {
        const url = new URL(upstream.baseUrl);
        if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || !/^\/provider-relay\/[A-Za-z0-9_-]{16,64}\/?$/.test(url.pathname)) throw new Error('Invalid Hub relay URL');
        const baseUrl = url.origin + url.pathname.replace(/\/+$/, '');
        routes = new Map();
        for (const descriptor of catalog) {
          if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(descriptor.slug) || routes.has(descriptor.slug)) throw new Error('Invalid Hub relay catalog');
          routes.set(descriptor.slug, { baseUrl: `${baseUrl}/catalog/${descriptor.slug}`, apiKey: upstream.apiKey, protocol: descriptor.protocol });
        }
      }
      const root = await listen();
      this.close(sessionId);
      const handle = randomBytes(18).toString('base64url');
      const token = randomBytes(32).toString('base64url');
      byHandle.set(handle, { handle, token: Buffer.from(token, 'utf8'), upstream, ...(routes ? { catalog: routes } : {}) });
      bySession.set(sessionId, handle);
      return { handle, baseUrl: `${root}/r/${handle}`, token };
    },
    close(sessionId) {
      const handle = bySession.get(sessionId);
      if (handle) byHandle.delete(handle);
      bySession.delete(sessionId);
    },
    update(sessionId, upstream) {
      const handle = bySession.get(sessionId);
      const entry = handle === undefined ? undefined : byHandle.get(handle);
      if (!entry) return;
      entry.upstream = { ...entry.upstream, models: upstream.models };
    },
    async stop() {
      byHandle.clear();
      bySession.clear();
      const current = server;
      server = null;
      listening = null;
      if (current) {
        current.closeAllConnections();
        await new Promise<void>((resolve) => current.close(() => resolve()));
      }
    },
    address: () => base
  };
}
