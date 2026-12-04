import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createDevelopmentBrowserIngress, DEVELOPMENT_BROWSER_LOGIN_COOKIE } from './development-browser-ingress.ts';

function send(port: number, headers: Record<string, string>, method = 'POST'): Promise<{ text: string; cookie: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/', method, headers }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (part: string) => { text += part; });
      res.on('end', () => resolve({ text, cookie: res.headers['set-cookie']?.[0] }));
    });
    req.on('error', reject); req.end();
  });
}

test('trusted ingress requires actual loopback peer, exact proxy contract and matching origin', async () => {
  const ingress = createDevelopmentBrowserIngress({ bind: '127.0.0.1', hubPort: 7878, origin: 'https://browser.example', proxyProof: 'a'.repeat(64) });
  const app = new Hono();
  app.get('/', (c) => c.text(String(ingress.browserAvailable(c))));
  app.post('/', (c) => c.text(String(ingress.http(c, true))));
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const headers = { host: 'browser.example', origin: 'https://browser.example', 'x-forwarded-proto': 'https', 'x-hub-browser-proxy-proof': 'a'.repeat(64) };
  const request = async (h: Record<string, string>, method = 'POST') => (await send(address.port, h, method)).text;
  try {
    assert.equal(await request(headers), 'true');
    assert.equal(await request({ ...headers, origin: 'https://evil.example' }), 'false');
    assert.equal(await request({ ...headers, host: 'evil.example' }), 'false');
    assert.equal(await request({ ...headers, 'x-forwarded-host': 'browser.example' }), 'false');
    assert.equal(await request({ ...headers, 'x-forwarded-proto': 'https,http' }), 'false');
    assert.equal(await request({ ...headers, 'x-hub-browser-proxy-proof': 'b'.repeat(64) }), 'false');
    assert.equal(await request({ host: '127.0.0.1:7878', origin: 'http://127.0.0.1:7878' }), 'false');
    const fake = { headers, socket: { remoteAddress: '203.0.113.10' }, rawHeaders: [] } as unknown as IncomingMessage;
    assert.equal(ingress.socket(fake), false); assert.equal(ingress.workerTransport(fake), false);
    const badBind = createDevelopmentBrowserIngress({ bind: '0.0.0.0', hubPort: 7878, origin: 'https://browser.example', proxyProof: 'a'.repeat(64) });
    assert.equal(badBind.socket({ ...fake, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage), false);
    assert.equal(ingress.remoteOrigin, 'https://browser.example');
    const local = { headers: { host: '127.0.0.1:7878', origin: 'http://127.0.0.1:7878' }, socket: { remoteAddress: '127.0.0.1' }, rawHeaders: [] } as unknown as IncomingMessage;
    assert.equal(ingress.socket(local), false); assert.equal(ingress.workerTransport(local), true);
    assert.equal(ingress.workerTransport({ ...local, headers: { host: 'evil.example' } } as IncomingMessage), false);
    assert.equal(ingress.workerTransport({ ...local, headers: { host: '127.0.0.1:7878', 'x-forwarded-host': 'evil.example' } } as unknown as IncomingMessage), false);
    const badConfig = createDevelopmentBrowserIngress({ bind: '127.0.0.1', hubPort: 7878, origin: 'http://browser.example', proxyProof: 'a'.repeat(64) });
    assert.equal(badConfig.remoteOrigin, null); assert.equal(badConfig.socket(local), false);
    const localOnly = createDevelopmentBrowserIngress({ bind: '127.0.0.1', hubPort: 7878 });
    assert.equal(localOnly.socket(local), true);
  } finally { await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve())); }
});

test('remote cookie is proof-bound to secure login and only issued by trusted origin', async () => {
  const ingress = createDevelopmentBrowserIngress({ bind: '127.0.0.1', hubPort: 7878, origin: 'https://browser.example', proxyProof: 'a'.repeat(64) });
  const app = new Hono();
  app.post('/', (c) => { ingress.issue(c, { token: 'login', expiresAt: Date.now() + 60_000 } as never); return c.text('ok'); });
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  try {
    const response = await send(address.port, { host: 'browser.example', origin: 'https://browser.example', 'x-forwarded-proto': 'https', 'x-hub-browser-proxy-proof': 'a'.repeat(64) });
    const cookie = response.cookie!;
    assert.match(cookie, /Secure/); assert.match(cookie, /HttpOnly/);
    const proof = cookie.split(';')[0]!;
    assert.ok(proof.startsWith(`${DEVELOPMENT_BROWSER_LOGIN_COOKIE}=`));
    assert.equal(ingress.token(`__Host-hub_login=login; ${proof}`, true), 'login');
    assert.equal(ingress.token(`__Host-hub_login=other; ${proof}`, true), '');
    assert.equal(ingress.token('hub_login=login', true), '');
    assert.equal(ingress.token(`__Host-hub_login=other; __Host-hub_login=login; ${proof}`, true), '');
    assert.equal(ingress.token(`__Host-hub_login=login; ${proof}; ${proof}`, true), '');
    assert.equal(ingress.token(`hub_login=other; __Host-hub_login=login; ${proof}`, true), 'login');
    assert.equal(ingress.token(`hub_login=login; __Host-hub_login=other; ${proof}`, true), '');
  } finally { await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve())); }
});
