// Runs inside the outer network namespace. Its only page destination is the
// Worker-owned socket; neither this program nor the page receives a host port.
import { createServer, createConnection } from 'node:net';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = input[Symbol.asyncIterator]();
const first = await lines.next();
if (first.done || first.value.length > 8192) process.exit(1);
let config;
try { config = JSON.parse(first.value); } catch { process.exit(1); }
if (!config || typeof config.threadId !== 'string' || typeof config.tabId !== 'string' || typeof config.token !== 'string') process.exit(1);

const connections = new Set();
const server = createServer({ pauseOnConnect: true }, (client) => {
  if (connections.size >= 128) { client.destroy(); return; }
  const target = createConnection('/bridge/target.sock');
  connections.add(client);
  connections.add(target);
  const close = () => { client.destroy(); target.destroy(); };
  for (const socket of [client, target]) {
    socket.on('error', close);
    socket.on('close', () => { connections.delete(socket); close(); });
  }
  target.once('connect', () => { client.pipe(target); target.pipe(client); client.resume(); });
});
server.on('error', () => process.exit(1));
await new Promise((resolve) => server.listen(41931, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') process.exit(1);
const host = spawn('/runtime-bin/node', ['/runtime/host.mjs'], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
host.on('error', () => process.exit(1));
host.on('exit', () => process.exit(1));
host.stdin.write(JSON.stringify({ threadId: config.threadId, tabId: config.tabId, token: config.token, targetUrl: `http://127.0.0.1:${address.port}/` }) + '\n');
const hostLines = createInterface({ input: host.stdout, crlfDelay: Infinity });
const ready = await hostLines[Symbol.asyncIterator]().next();
if (ready.done || ready.value.length > 1024) process.exit(1);
let result;
try { result = JSON.parse(ready.value); } catch { process.exit(1); }
if (result?.ready !== true) process.exit(1);
process.stdout.write('{"ready":true}\n');
// EOF means that the Worker is gone. Keep stdin open for the lifetime of the tab.
await lines.next();
host.kill('SIGTERM');
server.close();
for (const socket of connections) socket.destroy();
process.exit(0);
