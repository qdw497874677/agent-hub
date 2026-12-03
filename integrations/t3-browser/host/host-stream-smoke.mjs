// Disposable private Worker-shaped sandbox only; no real service or data.
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { WebSocket } from '/runtime/node_modules/ws/wrapper.mjs';
const net = JSON.parse(execFileSync('/usr/bin/ip', ['-j', 'address', 'show'], { encoding: 'utf8' }));
if (process.getuid() === 0 || net.length !== 1 || net[0].ifname !== 'lo') throw Error('private non-root network required');
let observedClick;
const clicked = new Promise(resolve => { observedClick = resolve; });
let requests = 0;
const fixture = createHttpServer((request, response) => {
  requests++;
  if (request.url === '/clicked') { observedClick(); response.end('ok'); return; }
  response.setHeader('content-type', 'text/html');
  response.end(`<!doctype html><title>fixture</title><button style="position:absolute;left:10px;top:10px;width:200px;height:100px" onclick="fetch('/clicked')">click</button><script>setInterval(()=>document.body.style.backgroundColor=document.body.style.backgroundColor==='white'?'#eee':'white',500)</script>`);
});
fixture.listen('/bridge/target.sock'); await once(fixture, 'listening');
const launcher = spawn('/runtime-bin/node', ['/launcher.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] });
launcher.stdin.on('error', () => {});
const lines = createInterface({ input: launcher.stdout });
const timeout = setTimeout(() => { console.error('host stream fixture timed out'); launcher.kill('SIGKILL'); process.exit(1); }, 45000);
let ws;
try {
  const ready = new Promise((resolve, reject) => {
    launcher.once('error', reject); launcher.once('exit', () => reject(Error('launcher exited before ready')));
    lines.once('line', line => { try { if (JSON.parse(line)?.ready !== true) throw Error('bad ready'); resolve(); } catch (e) { reject(e); } });
  });
  const token = 'f'.repeat(64);
  launcher.stdin.write(JSON.stringify({ threadId: 'fixture', tabId: 'fixture', token }) + '\n');
  await ready;
  if (requests < 1) throw Error('ready before fixture navigation');
  ws = new WebSocket('ws+unix:///control/host.sock:/api/preview-stream/ws?threadId=fixture&tabId=fixture', { headers: { Authorization: `Bearer ${token}` } });
  await once(ws, 'open');
  let frames = 0;
  ws.on('message', (bytes, binary) => {
    if (!binary) return;
    if (bytes.length < 100) throw Error('empty frame');
    frames++;
    ws.send(JSON.stringify({ type: 'ack' }));
    if (frames === 1) {
      ws.send(JSON.stringify({ type: 'mouse', action: 'down', x: 50, y: 50, buttons: 1, button: 'left' }));
      ws.send(JSON.stringify({ type: 'mouse', action: 'up', x: 50, y: 50, buttons: 0, button: 'left' }));
    }
  });
  await clicked;
  console.log(`private host fixture: ready after navigation, JPEG/ACK ${frames}, mouse /clicked received`);
} finally {
  clearTimeout(timeout);
  ws?.close(); launcher.stdin.end(); fixture.close();
}
