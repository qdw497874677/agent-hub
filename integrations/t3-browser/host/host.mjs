// Private preview host. Isolation and generation attestation are prerequisites.
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline';
import { WebSocketServer, WebSocket } from 'ws';
import { Manager, ServerBrowser, Broker, PreviewBrowser, DesktopChannel, PreviewAgentActivity, ServerEnvironment, ServerConfig, Effect, Layer, Queue } from './upstream.mjs';
import { NodeServices, NodeCrypto } from './upstream.mjs';
import { configureTargetOrigin } from './policy.mjs';

const MAX_BUFFER = 8 * 1024 * 1024;
const MAX_INPUT = 16 * 1024;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const iterator = lines[Symbol.asyncIterator]();
const initial = await iterator.next();
if (initial.done || initial.value.length > 8192) throw Error('invalid configuration');
let config;
try { config = JSON.parse(initial.value); } catch { throw Error('invalid configuration'); }
const validString = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
if (!config || !validString(config.threadId) || !validString(config.tabId) || !validString(config.token) || config.token.length < 32 || typeof config.targetUrl !== 'string') throw Error('invalid configuration');
const target = URL.parse(config.targetUrl);
if (!target || config.targetUrl !== 'http://127.0.0.1:41931/') throw Error('invalid target');
if (process.getuid?.() === 0 || process.env.T3CODE_SERVER_BROWSER_SANDBOX === '0') throw Error('unsafe browser configuration');
configureTargetOrigin(target.origin);

const token = Buffer.from(`Bearer ${config.token}`);
const authenticated = value => {
  const candidate = Buffer.from(typeof value === 'string' ? value : '');
  return token.length === candidate.length && timingSafeEqual(token, candidate);
};
const allowed = new Set(['mouse', 'wheel', 'key', 'text', 'resize', 'viewport', 'takeControl', 'releaseControl', 'selectMenu']);
const inViewport = (x, y, viewport) => viewport !== null && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < viewport.width && y < viewport.height;
const probeInput = (value, viewport) => inViewport(value.x, value.y, viewport) ? { type: 'probe', x: value.x, y: value.y } : null;
const probeOutput = (value, viewport) => inViewport(value.x, value.y, viewport) && typeof value.editable === 'boolean' ? { type: 'probe', x: value.x, y: value.y, editable: value.editable } : null;
const safeInput = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !allowed.has(value.type)) return false;
  // Do not allow browser or system clipboard shortcuts, including Shift+Insert.
  if (value.type === 'key' && ((Number(value.modifiers || 0) & 6) !== 0 || ['Control', 'Meta', 'Insert', 'Copy', 'Cut', 'Paste'].includes(value.key))) return false;
  return true;
};

const dependencies = Layer.mergeAll(
  Broker.layer, Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, { getEnvironmentId: Effect.succeed('private-preview'), getDescriptor: Effect.die('unavailable') }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, { executable: Effect.succeed('/runtime/chromium-guard'), installed: Effect.die('unavailable') }),
  DesktopChannel.layer, PreviewAgentActivity.layer,
).pipe(Layer.provideMerge(ServerConfig.layerTest('/tmp', '/tmp/host-state')), Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
let shutdown;
const stopped = new Promise(resolve => { shutdown = resolve; });
let closing = false;
const stop = () => { if (!closing) { closing = true; shutdown(); } };
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
void iterator.next().then(stop, stop); // EOF or any unexpected second line terminates the host.

await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const manager = yield* Manager.PreviewManager;
  // No target URL is passed. In particular no network navigation may occur
  // before a trusted generation-bound isolation receipt is implemented.
  const { tabId } = yield* manager.open({ threadId: config.threadId, runtime: 'server', profileId: 'incognito' });
  const server = createServer((_request, response) => { response.writeHead(404); response.end(); });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_INPUT });
  const clients = new Set();
  let ready = false;
  server.on('upgrade', (request, socket, head) => {
    const url = URL.parse(request.url ?? '', 'http://localhost');
    if (!ready || !url || url.pathname !== '/api/preview-stream/ws' || url.searchParams.get('threadId') !== config.threadId || url.searchParams.get('tabId') !== config.tabId || !authenticated(request.headers.authorization) || closing || clients.size >= 8) { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, ws => { clients.add(ws); wss.emit('connection', ws, url); });
  });
  wss.on('connection', (ws, url) => {
    const canOperate = url.searchParams.get('interactive') !== 'false';
    const boundedInt = (name, fallback, max) => { const n = Number(url.searchParams.get(name)); return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback; };
    const run = Effect.scoped(Effect.gen(function* () {
      const viewer = yield* browser.attachViewer({ threadId: config.threadId, tabId, canOperate, maxWidth: boundedInt('maxWidth', 1280, 7680), maxHeight: boundedInt('maxHeight', 800, 4320), quality: boundedInt('quality', 70, 100) });
      let inFlight = null;
      let pending = null;
      let closed = false;
      // Accept probes only after receiving the actual browser layout viewport.
      let viewport = null;
      const ack = frame => { if (frame) Effect.runFork(frame.ack); };
      const write = (data, binary = false) => {
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount + Buffer.byteLength(data) + 14 > MAX_BUFFER) { ws.terminate(); return false; }
        ws.send(data, { binary }, error => { if (error) ws.terminate(); });
        return true;
      };
      const sendFrame = frame => { inFlight = frame; if (!write(frame.data, true)) { inFlight = null; ack(frame); } };
      const onMessage = (bytes, binary) => {
        if (binary || bytes.length > MAX_INPUT) { ws.terminate(); return; }
        let message;
        try { message = JSON.parse(bytes.toString()); } catch { ws.terminate(); return; }
        if (message?.type === 'ack') {
          const previous = inFlight; inFlight = null; ack(previous);
          const next = pending; pending = null; if (next) sendFrame(next);
        } else if (canOperate && message?.type === 'probe') {
          const probe = probeInput(message, viewport); if (probe) Effect.runFork(viewer.input(probe));
        } else if (canOperate && safeInput(message)) Effect.runFork(viewer.input(message));
      };
      ws.on('message', onMessage);
      const onClose = () => { closed = true; ack(inFlight); ack(pending); inFlight = pending = null; };
      ws.once('close', onClose);
      yield* Effect.addFinalizer(() => Effect.sync(() => { ws.off('message', onMessage); onClose(); ws.close(); }));
      while (!closed) {
        const output = yield* Queue.take(viewer.output);
        if (output._tag === 'frame') { if (inFlight) { ack(pending); pending = output; } else sendFrame(output); }
        else if (output._tag === 'gone' || output._tag === 'reconnect') { ws.close(output._tag === 'gone' ? 1000 : 1012); break; }
        else if (output._tag === 'probe') {
          const probe = probeOutput(output, viewport); if (probe) write(JSON.stringify(probe));
        }
        else if (['viewport', 'control', 'selectMenu', 'selectMenuClosed', 'pointer'].includes(output._tag)) {
          if (output._tag === 'viewport') viewport = Number.isFinite(output.width) && Number.isFinite(output.height) && output.width > 0 && output.height > 0 && output.width <= 7680 && output.height <= 4320 ? { width: output.width, height: output.height } : null;
          const { _tag: type, ...data } = output; write(JSON.stringify({ type, ...data }));
        }
      }
    }));
    const fiber = Effect.runFork(run);
    ws.once('close', () => { clients.delete(ws); fiber.interruptUnsafe(); });
    fiber.addObserver(() => { clients.delete(ws); if (ws.readyState === WebSocket.OPEN) ws.close(); });
  });
  yield* Effect.acquireRelease(
    Effect.promise(() => new Promise((resolve, reject) => server.listen('/control/host.sock', resolve).once('error', reject))),
    () => Effect.promise(() => new Promise(resolve => { for (const ws of clients) ws.terminate(); wss.close(); server.close(resolve); })),
  );
  // The guard checks that this private socket exists. It is already listening,
  // but rejects upgrades until attestation completes for the Browser generation.
  yield* Effect.scoped(browser.attachViewer({ threadId: config.threadId, tabId, canOperate: false, maxWidth: 1280, maxHeight: 800, quality: 70 }));
  // The injected method uses upstream navigation on this exact tab and target.
  // The context was installed and generation attested by attachViewer above.
  yield* browser.privateOpenTarget({ threadId: config.threadId, tabId });
  ready = true;
  process.stdout.write('{"ready":true}\n');
  yield* Effect.promise(() => stopped);
}).pipe(Effect.provide(layer))));
