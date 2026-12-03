import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { expect, test } from '@playwright/test';
import { reservePort, spawnHub, stop } from '../apps/server/src/test-support/spawn.ts';

type Session = { id: string; workspaceId: string; agentSessionRef: string };
type Delivery = { id: string; state: string; attempt: number };
type Journal = { event: { kind: string; deliveryId?: string; outcome?: string } };
type Receipt = { type: string; sessionId: string; startAttemptId: string; dispatchAttemptId: string;
  event: { kind: string; deliveryId: string; outcome: string } };

/** Private test-only transport: forwards all frames unchanged except the selected receipt/ACK. */
async function relay(upstreamUrl: string) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('relay failed to listen');
  const sockets = new Set<WebSocket>();
  const receipts: Receipt[] = [];
  const forwardedReceipts: string[] = [];
  const forwardedAcks: string[] = [];
  const prompts: Array<{ sessionId: unknown; deliveryId: unknown; startAttemptId: unknown; dispatchAttemptId: unknown }> = [];
  let blockReceipts = false;
  let blockAckFor: string | undefined;
  let droppedReceipts = 0;
  let droppedAcks = 0;
  server.on('connection', (client) => {
    const upstream = new WebSocket(upstreamUrl);
    sockets.add(client); sockets.add(upstream);
    const pending: Array<{ data: RawData; binary: boolean }> = [];
    const send = (target: WebSocket, data: RawData, binary: boolean) => {
      if (target.readyState === WebSocket.OPEN) target.send(data, { binary });
    };
    const parse = (data: RawData): Record<string, unknown> | null => {
      try { return JSON.parse(data.toString()) as Record<string, unknown>; } catch { return null; }
    };
    upstream.on('open', () => { for (const frame of pending) send(upstream, frame.data, frame.binary); pending.length = 0; });
    client.on('message', (data, binary) => {
      const frame = parse(data);
      if (frame?.type === 'turn_receipt_v1') {
        // Retain only protocol identity and outcome, never prompt content or credentials.
        const receipt = frame as unknown as Receipt;
        receipts.push({ type: receipt.type, sessionId: receipt.sessionId, startAttemptId: receipt.startAttemptId,
          dispatchAttemptId: receipt.dispatchAttemptId, event: { kind: receipt.event.kind,
            deliveryId: receipt.event.deliveryId, outcome: receipt.event.outcome } });
        if (blockReceipts) { droppedReceipts++; return; }
        forwardedReceipts.push(receipt.event.deliveryId);
      }
      if (upstream.readyState === WebSocket.CONNECTING) pending.push({ data, binary });
      else send(upstream, data, binary);
    });
    upstream.on('message', (data, binary) => {
      const frame = parse(data);
      if (frame?.kind === 'prompt') prompts.push({ sessionId: frame.sessionId, deliveryId: frame.deliveryId,
        startAttemptId: frame.startAttemptId, dispatchAttemptId: frame.dispatchAttemptId });
      if (frame?.kind === 'turn_receipt_ack_v1' && frame.deliveryId === blockAckFor) { droppedAcks++; return; }
      if (frame?.kind === 'turn_receipt_ack_v1' && typeof frame.deliveryId === 'string') forwardedAcks.push(frame.deliveryId);
      send(client, data, binary);
    });
    const close = () => { client.terminate(); upstream.terminate(); sockets.delete(client); sockets.delete(upstream); };
    client.on('close', close); upstream.on('close', close);
    client.on('error', () => close()); upstream.on('error', () => close());
  });
  return {
    url: `ws://127.0.0.1:${address.port}/worker`, receipts, prompts, forwardedReceipts, forwardedAcks,
    blockReceipts: (value: boolean) => { blockReceipts = value; },
    blockAck: (deliveryId?: string) => { blockAckFor = deliveryId; },
    droppedReceipts: () => droppedReceipts, droppedAcks: () => droppedAcks,
    disconnect: () => { for (const socket of sockets) socket.terminate(); },
    close: async () => { for (const socket of sockets) socket.terminate(); await new Promise<void>((done) => server.close(() => done())); }
  };
}

for (const scenario of ['durable-restart', 'lost-ack'] as const) {
  test(`real ACP turn receipt: ${scenario}`, async ({ page }) => {
    test.setTimeout(120_000);
    const root = mkdtempSync(join(tmpdir(), 'ah-receipt-'));
    const protocol = join(root, 'methods');
    const proxy = join(root, 'acp-proxy.mjs');
    // Only method names and the prompt's real end_turn response are recorded.
    writeFileSync(proxy, String.raw`import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const child = spawn(process.execPath, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'] });
const metadata = new Set(), prompts = new Set();
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method) appendFileSync(${JSON.stringify(protocol)}, msg.method + '\n');
  if (msg.method === 'session/new') metadata.add(msg.id);
  if (msg.method === 'session/prompt') prompts.add(msg.id);
  child.stdin.write(line + '\n');
});
createInterface({ input: child.stdout }).on('line', line => {
  const msg = JSON.parse(line);
  if (prompts.delete(msg.id) && msg.result?.stopReason === 'end_turn') appendFileSync(${JSON.stringify(protocol)}, 'prompt/end_turn\n');
  process.stdout.write(line + '\n');
  if (metadata.delete(msg.id) && msg.result?.sessionId) setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.result.sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'init', description: 'fixture' }] } } }) + '\n'), 120);
});
process.stdin.on('end', () => child.stdin.end());
child.on('exit', code => process.exit(code ?? 1));
`);
    const proxyCheck = spawnSync(process.execPath, ['--check', proxy], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, TMPDIR: root } });
    expect(proxyCheck.status, proxyCheck.stderr).toBe(0);
    const calls = (method: string) => existsSync(protocol) ? readFileSync(protocol, 'utf8').split('\n').filter((line) => line === method).length : 0;
    const port = await reservePort();
    const origin = `http://127.0.0.1:${port}`;
    const path = `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
    const env = { PATH: path, HOME: root, TMPDIR: root, HUB_HOST: '127.0.0.1', HUB_PORT: String(port),
      HUB_DATA_DIR: join(root, 'data'), HUB_SPAWN_WORKER: '0', HUB_TEST_ACCOUNT_FILE: join(root, 'account'),
      HUB_MAIL_PROVIDER: 'log', HUB_MAIL_OUTBOX: join(root, 'outbox'), HUB_PUBLIC_URL: origin };
    const startHub = () => spawnHub(process.execPath, ['apps/server/src/main.ts'], { env, logFile: join(root, 'hub.log'), detached: true });
    let hub = startHub();
    let worker: ReturnType<typeof spawnHub> | undefined;
    let transport: Awaited<ReturnType<typeof relay>> | undefined;
    const waitHub = () => expect.poll(async () => {
      try { return (await page.request.get(`${origin}/api/health`)).status(); } catch { return 0; }
    }, { timeout: 30_000 }).toBe(200);
    try {
      await waitHub();
      const login = await page.request.post(`${origin}/api/auth/login`, { data: {
        email: 'test@agent-hub.local', password: readFileSync(join(root, 'account'), 'utf8').trim() } });
      expect(login.ok()).toBe(true);
      const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
      const post = async <T>(endpoint: string, body: unknown): Promise<T> => {
        const response = await page.request.post(`${origin}${endpoint}`, { data: body, headers: { origin, 'x-hub-csrf': csrf } });
        expect(response.ok(), `${endpoint}: HTTP ${response.status()}`).toBe(true);
        return response.json() as Promise<T>;
      };
      const get = async <T>(endpoint: string): Promise<T> => {
        const response = await page.request.get(`${origin}${endpoint}`);
        expect(response.ok(), `${endpoint}: HTTP ${response.status()}`).toBe(true);
        return response.json() as Promise<T>;
      };
      const { code } = await post<{ code: string }>('/api/workers/pairing', {});
      // Enrollment is direct; only the actual Worker connection goes through the relay.
      const enrolled = spawnSync(process.execPath, ['apps/worker/src/enroll.ts'], { env: {
        PATH: path, HOME: root, HUB_URL: `ws://127.0.0.1:${port}/worker`, HUB_PAIR: code, WORKER_LABEL: 'receipt-fixture'
      }, encoding: 'utf8' });
      expect(enrolled.status).toBe(0);
      const [workerId, credential] = enrolled.stdout.trim().split('\n');
      expect(Boolean(workerId && credential)).toBe(true);
      transport = await relay(`ws://127.0.0.1:${port}/worker`);
      const link = transport;
      const startWorker = () => spawnHub(process.execPath, ['apps/worker/src/main.ts'], { logFile: join(root, 'worker.log'), detached: true, env: {
        PATH: path, HOME: root, TMPDIR: root, HUB_URL: link.url, HUB_WORKER_CREDENTIAL: credential,
        WORKER_ID: workerId, WORKER_ORIGIN: 'remote', WORKER_LABEL: 'receipt-fixture', WORKER_ROOTS: root,
        WORKER_STATE_DIR: join(root, 'worker'), WORKER_RUNTIMES_DIR: join(root, 'runtimes'), WORKER_MODEL_CHECK: '0',
        ACP_AGENTS: JSON.stringify([{ id: 'opencode', label: '假 ACP', command: process.execPath,
          args: [proxy, resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs'), '--gate-dir', root] }])
      } });
      const online = async () => (await get<Array<{ workerId?: string; id?: string; state: string }>>('/api/workers'))
        .some((row) => (row.workerId ?? row.id) === workerId && row.state === 'online');
      worker = startWorker();
      await expect.poll(online, { timeout: 40_000 }).toBe(true);
      const project = await post<{ id: string }>('/api/projects', { name: 'receipt fixture', rootPath: root, workerId });
      const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: 'receipt task' });
      const { id } = await post<Session>('/api/sessions/derive', { taskId: task.id, agentId: 'opencode', model: '' });
      const session = `/api/sessions/${id}`;
      const row = () => get<Session>(session);
      const deliveries = () => get<Delivery[]>(`${session}/deliveries`);
      const ended = async (deliveryId: string) => (await get<Journal[]>(`${session}/events`)).filter(({ event }) => event.kind === 'ended' && event.deliveryId === deliveryId);
      await expect.poll(() => get<{ state: string }>(`${session}/startup`), { timeout: 30_000 }).toMatchObject({ state: 'ready' });
      await expect.poll(async () => (await get<Journal[]>(`${session}/events`)).some(({ event }) => event.kind === 'commands')).toBe(true);
      const original = await row();
      expect(calls('session/new')).toBe(1);
      if (scenario === 'durable-restart') link.blockReceipts(true);
      const a = await post<{ deliveryId: string }>(`${session}/prompt`, { text: 'please-hold:a' });
      await expect.poll(() => existsSync(join(root, 'hold-a.started'))).toBe(true);
      const b = scenario === 'lost-ack' ? await post<{ deliveryId: string }>(`${session}/prompt`, { text: 'please-hold:b' }) : null;
      if (b) link.blockAck(a.deliveryId);
      const initialDelivery = (await deliveries()).find((delivery) => delivery.id === a.deliveryId);
      expect(initialDelivery).toMatchObject({ id: a.deliveryId, state: 'sending', attempt: expect.any(Number) });
      const initialAttempt = initialDelivery!.attempt;
      if (b) expect(await deliveries()).toContainEqual(expect.objectContaining({ id: b.deliveryId, state: 'queued' }));
      writeFileSync(join(root, 'hold-a.go'), 'finish');
      await expect.poll(() => calls('prompt/end_turn'), { timeout: 20_000 }).toBe(1);
      await expect.poll(() => link.receipts.filter((r) => r.event.deliveryId === a.deliveryId).length, { timeout: 20_000 }).toBeGreaterThan(0);
      const first = link.receipts.find((r) => r.event.deliveryId === a.deliveryId)!;
      expect(first).toMatchObject({ type: 'turn_receipt_v1', sessionId: id, event: { kind: 'ended', deliveryId: a.deliveryId, outcome: 'done' } });
      expect(first.startAttemptId).toBeTruthy();
      expect(first.dispatchAttemptId).toBeTruthy();
      expect(link.prompts.filter((p) => p.deliveryId === a.deliveryId)).toEqual([{
        sessionId: id, deliveryId: a.deliveryId, startAttemptId: first.startAttemptId, dispatchAttemptId: first.dispatchAttemptId
      }]);
      if (scenario === 'durable-restart') {
        expect(link.droppedReceipts()).toBeGreaterThan(0);
        expect(await ended(a.deliveryId)).toHaveLength(0);
        expect(await deliveries()).toContainEqual(expect.objectContaining({ id: a.deliveryId, state: 'sending', attempt: initialAttempt }));
        await stop(worker); worker = undefined;
        await stop(hub);
        hub = startHub();
        await waitHub();
        expect(await ended(a.deliveryId)).toHaveLength(0);
        expect(await deliveries()).toContainEqual(expect.objectContaining({ id: a.deliveryId, state: 'sending', attempt: initialAttempt }));
        expect(calls('session/prompt')).toBe(1);
        link.blockReceipts(false);
        worker = startWorker();
        await expect.poll(online, { timeout: 40_000 }).toBe(true);
      } else {
        await expect.poll(() => link.droppedAcks(), { timeout: 20_000 }).toBeGreaterThan(0);
        await expect.poll(async () => (await ended(a.deliveryId)).length, { timeout: 20_000 }).toBe(1);
        await expect.poll(() => existsSync(join(root, 'hold-b.started')), { timeout: 20_000 }).toBe(true);
        expect(calls('session/prompt')).toBe(2);
        // The first ACK was lost. Allow its replay ACK on a deliberately new connection.
        link.blockAck();
        link.disconnect();
        await expect.poll(() => link.receipts.filter((r) => r.event.deliveryId === a.deliveryId).length, { timeout: 40_000 }).toBeGreaterThan(1);
      }
      await expect.poll(async () => (await ended(a.deliveryId)).map(({ event }) => event.outcome), { timeout: 30_000 }).toEqual(['done']);
      await expect.poll(deliveries, { timeout: 30_000 }).toContainEqual(expect.objectContaining({ id: a.deliveryId, state: 'delivered', attempt: initialAttempt + 1 }));
      const replay = link.receipts.filter((r) => r.event.deliveryId === a.deliveryId);
      expect(replay.length).toBeGreaterThan(1);
      for (const receipt of replay) expect(receipt).toEqual(first);
      await expect.poll(() => link.forwardedAcks.filter((deliveryId) => deliveryId === a.deliveryId).length, { timeout: 20_000 }).toBeGreaterThan(0);
      if (scenario === 'durable-restart') expect(link.forwardedReceipts.filter((deliveryId) => deliveryId === a.deliveryId)).toHaveLength(1);
      expect(await row()).toMatchObject({ id, workspaceId: original.workspaceId, agentSessionRef: original.agentSessionRef });
      if (b) {
        expect(await deliveries()).toContainEqual(expect.objectContaining({ id: b.deliveryId, state: 'sending' }));
        writeFileSync(join(root, 'hold-b.go'), 'finish');
        await expect.poll(async () => (await ended(b.deliveryId)).length, { timeout: 20_000 }).toBe(1);
        await expect.poll(deliveries).toContainEqual(expect.objectContaining({ id: b.deliveryId, state: 'delivered' }));
        expect(calls('session/prompt')).toBe(2);
      } else expect(calls('session/prompt')).toBe(1);
      expect(await ended(a.deliveryId)).toHaveLength(1);
      expect(link.prompts.filter((p) => p.deliveryId === a.deliveryId)).toHaveLength(1);
      if (b) expect(link.prompts.filter((p) => p.deliveryId === b.deliveryId)).toHaveLength(1);
      expect(calls('session/new')).toBe(1);
      expect(calls('session/load')).toBe(0);
    } finally {
      try { if (worker) await stop(worker); } finally {
        try { await stop(hub); } finally { if (transport) await transport.close(); }
      }
    }
  });
}
