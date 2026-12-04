import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { createProviderRelay } from './provider-relay.ts';
import { safeSubpath } from './provider-proxy.ts';

const SECRET = 'sk-upstream-secret';

test('catalog isolates routes and credentials, preserves model bodies and revokes replaced session', async () => {
  const seen: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => { seen.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() }); res.writeHead(302, { location: 'http://example.invalid/leak' }); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;
  const relay = createProviderRelay();
  const catalog = [
    { slug: 'main', name: 'Main', protocol: 'openai-chat' as const, models: [{ id: 'same', extra: { temperature: 1 } }] },
    { slug: 'other', name: 'Other', protocol: 'anthropic' as const, models: [{ id: 'same', extra: { temperature: 2 } }] }
  ];
  try {
    const upstreamGrant = { baseUrl: `http://127.0.0.1:${port}/provider-relay/abcdefghijklmnop/`, apiKey: SECRET, protocol: 'openai-chat' as const };
    const session = await relay.open('s', upstreamGrant, catalog);
    const post = (path: string, token = session.token) => fetch(session.baseUrl + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', cookie: 'private=1' }, body: '{"model":"same"}', redirect: 'manual' });
    for (const slug of ['main', 'other']) {
      const response = await post(`/catalog/${slug}/v1/messages?x=1`);
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), null);
      assert.equal(seen.at(-1)?.url, `/provider-relay/abcdefghijklmnop/catalog/${slug}/v1/messages?x=1`);
      assert.equal(seen.at(-1)?.body, '{"model":"same"}');
      assert.equal(seen.at(-1)?.headers.cookie, undefined);
      assert.equal(slug === 'other' ? seen.at(-1)?.headers['x-api-key'] : seen.at(-1)?.headers.authorization, slug === 'other' ? SECRET : `Bearer ${SECRET}`);
    }
    for (const path of ['/catalog/missing/messages', '/messages', '/catalog/%2e%2e/messages', '/catalog/main/%2fsecret']) assert.notEqual((await post(path)).status, 302);
    assert.equal((await post('/catalog/main/messages', 'wrong')).status, 401);
    assert.equal(seen.length, 2);
    await assert.rejects(relay.open('s', { ...upstreamGrant, baseUrl: `http://127.0.0.1:${port}/provider-relay/abcdefghijklmnop?x=y` }, catalog));
    const replacement = await relay.open('s', upstreamGrant, catalog);
    assert.equal((await post('/catalog/main/messages')).status, 404);
    relay.close('s');
    assert.equal((await fetch(`${replacement.baseUrl}/catalog/main/messages`, { headers: { authorization: `Bearer ${replacement.token}` } })).status, 404);
  } finally { await relay.stop(); upstream.closeAllConnections(); upstream.close(); }
});

test('本机中继：令牌、剥凭据头、注入真 key、SSE、413、关掉后 404', async () => {
  const seen: IncomingHttpHeaders[] = [];
  const upstream = createServer((request, response) => {
    seen.push(request.headers);
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': 'leak=1' });
      response.write('data: 1\n\n');
      setTimeout(() => response.end('data: [DONE]\n\n'), 10);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;
  const relay = createProviderRelay({ limits: { maxRequestBytes: 1024, headersTimeoutMs: 5000, totalTimeoutMs: 10_000 } });
  try {
    const anthropic = await relay.open('s2', { baseUrl: `http://127.0.0.1:${port}`, apiKey: SECRET, protocol: 'anthropic' });
    const session = await relay.open('s1', { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: SECRET, protocol: 'openai-chat' });
    assert.match(session.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/r\//);
    const post = (url: string, token: string, body = '{}', extra: Record<string, string> = {}) =>
      fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra }, body });

    const wrong = await post(`${session.baseUrl}/chat/completions`, 'nope');
    assert.equal(wrong.status, 401);
    await wrong.text();

    const good = await post(`${session.baseUrl}/chat/completions`, session.token, '{}', { cookie: 'c=1', 'x-api-key': 'other', 'proxy-authorization': 'x' });
    assert.equal(good.status, 200);
    assert.equal(good.headers.get('set-cookie'), null);
    assert.match(await good.text(), /\[DONE\]/);
    const last = seen.at(-1)!;
    assert.equal(last.authorization, `Bearer ${SECRET}`);
    assert.equal(last.cookie, undefined);
    assert.equal(last['x-api-key'], undefined);
    assert.equal(last['proxy-authorization'], undefined);

    const viaAnthropic = await fetch(`${anthropic.baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': anthropic.token }, body: '{}' });
    assert.equal(viaAnthropic.status, 200);
    await viaAnthropic.text();
    assert.equal(seen.at(-1)!['x-api-key'], SECRET);
    assert.equal(seen.at(-1)!.authorization, undefined);

    const big = await post(`${session.baseUrl}/chat/completions`, session.token, 'x'.repeat(4096));
    assert.equal(big.status, 413);
    await big.text();

    relay.close('s1');
    const gone = await post(`${session.baseUrl}/chat/completions`, session.token);
    assert.equal(gone.status, 404);
    await gone.text();
  } finally {
    await relay.stop();
    upstream.closeAllConnections();
    upstream.close();
  }
});

test('update：热更新后新请求立刻用新的 extra，不重开端口', async () => {
  const bodies: string[] = [];
  const upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;
  const relay = createProviderRelay({ limits: { maxRequestBytes: 4096, headersTimeoutMs: 5000, totalTimeoutMs: 10_000 } });
  try {
    const session = await relay.open('s1', {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: SECRET,
      protocol: 'openai-chat',
      models: [{ id: 'm', extra: { temperature: 0.1 } }]
    });
    const post = async () => {
      const response = await fetch(`${session.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', messages: [] })
      });
      await response.text();
    };
    await post();
    assert.equal(JSON.parse(bodies.at(-1)!).temperature, 0.1);

    relay.update('s1', { models: [{ id: 'm', extra: { temperature: 0.9, reasoning: { effort: 'high' } } }] });
    await post();
    const updated = JSON.parse(bodies.at(-1)!) as Record<string, unknown>;
    assert.equal(updated['temperature'], 0.9);
    assert.deepEqual(updated['reasoning'], { effort: 'high' });
    assert.match(session.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/r\//);

    // 没有这个会话：静默忽略，不影响别的会话
    relay.update('nope', { models: [] });
    await post();
    assert.equal((JSON.parse(bodies.at(-1)!) as Record<string, unknown>)['temperature'], 0.9);
  } finally {
    await relay.stop();
    upstream.closeAllConnections();
    upstream.close();
  }
});

test('safeSubpath 挡住穿越和绝对地址', () => {
  assert.equal(safeSubpath('/chat/completions?x=1'), '/chat/completions?x=1');
  for (const bad of ['//evil.com/x', '/../x', '/a/./b', '/%2e%2e/x', '/a%2fb', 'http://x', '/a\\b']) assert.equal(safeSubpath(bad), null, bad);
});
