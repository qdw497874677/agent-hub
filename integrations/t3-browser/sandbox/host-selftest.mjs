// Executed in a disposable outer namespace. Exercise the actual packaged host
// and launcher with a private UDS fixture, never a development service.
import { createServer } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

let served = false;
const sockets = new Set();
const target = createServer(socket => {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  socket.on('error', () => {});
  socket.once('data', data => {
    if (!data.toString('latin1').startsWith('GET / HTTP/1.1\r\n')) { socket.destroy(); return; }
    served = true;
    socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n<!doctype html><title>preview readiness fixture</title>');
  });
});
target.listen('/bridge/target.sock');
await once(target, 'listening');
const launcher = spawn('/runtime-bin/node', ['/launcher.mjs'], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
launcher.stdin.on('error', () => {});
try {
  const lines = createInterface({ input: launcher.stdout });
  const result = new Promise((resolve, reject) => {
    launcher.once('error', reject);
    launcher.once('exit', () => reject(Error('packaged host exited before ready')));
    lines.once('line', line => {
      try {
        if (line.length > 1024 || JSON.parse(line)?.ready !== true) throw Error('invalid readiness');
        resolve();
      } catch (error) { reject(error); }
    });
  });
  launcher.stdin.write(JSON.stringify({ threadId: 'worker-selftest', tabId: 'worker-selftest', token: '0'.repeat(64) }) + '\n');
  await result;
  if (!served) throw Error('packaged host did not navigate to fixture');
  process.stdout.write('{"ok":true}\n');
} finally {
  launcher.kill('SIGTERM');
  for (const socket of sockets) socket.destroy();
  target.close();
}
