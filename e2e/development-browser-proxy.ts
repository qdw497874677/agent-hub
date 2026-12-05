import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { createServer } from 'node:https';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

// Test-only HTTPS edge: its proof never reaches the browser, and incoming proxy
// headers cannot impersonate it. The hub and enrolled Worker remain loopback-only.
export async function developmentBrowserProxy(root: string, hubPort: number, port: number) {
  const host = `127.0.0.1:${port}`;
  const origin = `https://${host}`;
  const proof = randomBytes(32).toString('hex');
  const key = join(root, 'proxy.key');
  const cert = join(root, 'proxy.crt');
  const openssl = spawnSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { encoding: 'utf8' });
  if (openssl.status !== 0) throw new Error(`proxy certificate: ${openssl.stderr}`);

  const headers = (req: IncomingMessage) => {
    const result = { ...req.headers };
    for (const name of Object.keys(result)) {
      if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('proxy-') || name.startsWith('x-forwarded-') || name.startsWith('x-hub-browser-proxy-')) delete result[name];
    }
    result.host = host;
    result['x-forwarded-proto'] = 'https';
    result['x-hub-browser-proxy-proof'] = proof;
    return result;
  };
  const streams = new Set<Duplex>();
  const sockets = new Set<Socket>();
  const upgrades = new Map<string, number>();
  let rejectStreams = false;
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const upstream = request({ host: '127.0.0.1', port: hubPort, path: req.url, method: req.method, headers: headers(req) }, response => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, downstream, head) => {
    const isStream = (req.url ?? '').includes('/stream/ws');
    if (isStream && rejectStreams) { downstream.destroy(); return; }
    const pathname = new URL(req.url ?? '/', origin).pathname;
    upgrades.set(pathname, (upgrades.get(pathname) ?? 0) + 1);
    const upstream = connect(hubPort, '127.0.0.1', () => {
      const lines = Object.entries(headers(req)).flatMap(([name, value]) => value === undefined ? [] : Array.isArray(value) ? value.map(v => `${name}: ${v}`) : [`${name}: ${value}`]);
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
    upstream.on('error', () => downstream.destroy());
    downstream.on('error', () => upstream.destroy());
    downstream.on('close', () => upstream.destroy());
    upstream.on('close', () => downstream.destroy());
    if (isStream) { streams.add(downstream); downstream.on('close', () => streams.delete(downstream)); }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return {
    origin, proof, cert,
    upgrades(pathname: string) { return upgrades.get(pathname) ?? 0; },
    disconnectStreams() { rejectStreams = true; for (const socket of streams) socket.destroy(); },
    allowStreams() { rejectStreams = false; },
    async close() { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); }
  };
}
