import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsyncQueue } from '@agent-hub/contract';
import type { ServerToWorker, WorkerToServer } from '@agent-hub/contract';
import {
  CAPABILITY_NAMES,
  asAgentId,
  asSessionId,
  available,
  capabilityMatrix,
  type AgentRuntime,
  type Capability,
  type CapabilityName,
  type RuntimeSession,
  type SessionEvent
} from '@agent-hub/domain';
import { createLinkCtx } from './ctx.ts';
import type { WorkerLinkOptions } from './ctx.ts';
import { installSessions } from './sessions.ts';
import type { Transport } from './transport.ts';
import { TurnOutbox } from './turn-outbox.ts';
import { teamThreadEnvironmentDigest } from '../team-thread-environment.ts';

type StartCommand = Extract<ServerToWorker, { kind: 'start_session' }>;
interface TaggedSession extends RuntimeSession {
  readonly tag: string;
}

const startCommand = (sessionId: string, workspaceRoot: string, extra: Partial<StartCommand> = {}): StartCommand => ({
  kind: 'start_session',
  sessionId: asSessionId(sessionId),
  taskId: null,
  agentId: 'echo',
  workspaceRoot,
  origin: { kind: 'derive' },
  resume: null,
  options: {},
  ...extra
});

function descriptor(): AgentRuntime['descriptor'] {
  const all = Object.fromEntries(CAPABILITY_NAMES.map((name) => [name, available])) as Record<CapabilityName, Capability>;
  return {
    id: asAgentId('echo'),
    label: 'Echo',
    capabilities: capabilityMatrix(all),
    models: [],
    defaultModel: '',
    options: []
  };
}

function fakeSession(sessionId: string, tag: string, log: string[]): TaggedSession {
  const queue = new AsyncQueue<SessionEvent>();
  return {
    sessionId: asSessionId(sessionId),
    tag,
    async prompt() {
      return { ok: true, value: undefined };
    },
    async interrupt() {
      log.push(`interrupt:${tag}`);
    },
    events: () => queue,
    async adopt() {},
    options: () => [],
    async changeOption() {
      return { ok: true, value: [] };
    },
    async dispose() {
      log.push(`dispose:${tag}`);
      queue.close();
    }
  };
}

function setup(runtime: AgentRuntime, extra: Partial<WorkerLinkOptions> = {}) {
  const ctx = createLinkCtx({
    url: 'ws://127.0.0.1:9/worker',
    token: 't',
    workerId: 'w1',
    label: 'test',
    runtimes: [runtime],
    // 测试里不要空闲回收 / 保活上限：只观察 start 的串行关系。
    sessionIdleMs: 0,
    keepAliveMax: 0,
    ...extra
  });
  const handlers = new Map<string, (input: any, context: { signal: AbortSignal }) => Promise<unknown>>();
  const channel = {
    request: async () => ({ ok: false as const, error: { code: 'closed', message: '测试没有 hub' } }),
    handle: (method: { name: string }, handler: (input: any, context: { signal: AbortSignal }) => Promise<unknown>) => handlers.set(method.name, handler)
  };
  const frames: WorkerToServer[] = [];
  const transport = {
    channel: channel as unknown as Transport['channel'],
    send: (frame: WorkerToServer) => frames.push(frame),
    sendTurnReceipt: (frame: WorkerToServer) => frames.push(frame),
    sendTurnStarted: (frame: WorkerToServer) => frames.push(frame),
    originOf: () => ({}),
    isOrigin: (_command: ServerToWorker, socket: object) => ctx.socket === socket,
    sendOnOrigin: (_command: ServerToWorker, frame: WorkerToServer) => {
      if (frame.type === 'branch_attempt_result' && frame.outcome !== 'both_failed') assert.equal(ctx.sessions.has(frame.sessionId), true);
      frames.push(frame);
    }
  } as unknown as Transport;
  return { ctx, sessions: installSessions(ctx, transport), frames, handlers };
}

test('team environment starts require negotiated exact isolated runtime and never reuse legacy processes', async () => {
  let legacy = 0, isolated = 0, resolved = 0;
  const log: string[] = [];
  const legacyRuntime: AgentRuntime = { descriptor: descriptor(), async start(spec) { legacy++; return { ok: true, value: fakeSession(spec.sessionId, 'legacy', log) }; } };
  const isolatedRuntime: AgentRuntime = { descriptor: descriptor(), async start(spec) { isolated++; return { ok: true, value: fakeSession(spec.sessionId, `isolated${isolated}`, log) }; } };
  const environment = { teamId: 't', projectId: 'p', workspaceId: 'ws', workerId: 'w1', agentId: 'echo', model: 'm', imageId: `sha256:${'a'.repeat(64)}`, volumeName: 'project-volume' };
  const { ctx, sessions } = setup(legacyRuntime, { teamThreadRuntime: { async readyEnvironments() { return [{ environment, workspaceRoot: '/volume' }]; }, async resolve(input) { resolved++; return input.workspaceRoot === '/volume' ? isolatedRuntime : null; } } });
  ctx.socket = Object.assign(new EventEmitter(), { readyState: 1 }) as typeof ctx.socket;
  const command = startCommand('s', '/volume', { startAttemptId: 'one', options: { model: 'm' }, teamThreadEnvironment: environment });
  try {
    await sessions.run(command);
    assert.equal(resolved, 0); assert.equal(legacy, 0);
    ctx.accepted = true; ctx.teamThreadEnvironmentAccepted = true;
    ctx.teamThreadProofs.add(teamThreadEnvironmentDigest(environment, '/volume')); ctx.teamThreadProofExpiresAt = Date.now() + 30_000;
    await sessions.run({ ...command, teamThreadEnvironment: { ...environment, workerId: 'wrong' } });
    await sessions.run({ ...command, provider: { slug: 'x', name: 'x', protocol: 'openai-chat', baseUrl: 'http://x', apiKey: 'secret', models: [], via: 'direct' } });
    assert.equal(resolved, 0); assert.equal(legacy, 0);
    await sessions.run(command);
    assert.equal(isolated, 1); assert.equal(legacy, 0);
    await sessions.run({ ...command, startAttemptId: 'two' });
    assert.equal(isolated, 2); assert.ok(log.includes('dispose:isolated1'));
    await sessions.run({ ...command, workspaceRoot: '/wrong', startAttemptId: 'three' });
    assert.equal(isolated, 2); assert.equal(legacy, 0);
  } finally { await sessions.closeAll(); }
});

test('team environment prompts require the exact current isolated start generation', async () => {
  let prompts = 0;
  const environment = { teamId:'t', projectId:'p', workspaceId:'ws', workerId:'w1', agentId:'echo', model:'m', imageId:`sha256:${'a'.repeat(64)}`, volumeName:'v' };
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) { return {ok:true,value:{...fakeSession(spec.sessionId,'isolated',[]),async prompt(){prompts++;return {ok:true,value:undefined};}}}; } };
  const {ctx,sessions} = setup(runtime,{teamThreadRuntime:{async readyEnvironments(){return [{environment,workspaceRoot:'/volume'}];},async resolve(){return runtime;}}});
  ctx.socket = Object.assign(new EventEmitter(),{readyState:1}) as typeof ctx.socket;
  ctx.accepted = true; ctx.teamThreadEnvironmentAccepted = true;
  const digest = teamThreadEnvironmentDigest(environment,'/volume');
  ctx.teamThreadProofs.add(digest); ctx.teamThreadProofExpiresAt = Date.now()+30_000;
  const prompt = {kind:'prompt' as const,sessionId:'s',text:'hello',parts:[],startAttemptId:'gen',expectedTeamThreadEnvironment:digest};
  try {
    await sessions.run(startCommand('s','/volume',{startAttemptId:'gen',options:{model:'m'},teamThreadEnvironment:environment}));
    await sessions.run({...prompt,expectedTeamThreadEnvironment:'a'.repeat(64)});
    await sessions.run({...prompt,startAttemptId:'wrong'});
    await sessions.run({...prompt,expectedTeamThreadEnvironment:undefined});
    assert.equal(prompts,0);
    await sessions.run(prompt);
    assert.equal(prompts,1);
    ctx.teamThreadProofs.clear();
    await sessions.run(prompt);
    assert.equal(prompts,1);
  } finally {await sessions.closeAll();}
});

test('model proof is rechecked after asynchronous attachment work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'turn-model-attachment-'));
  let release!: () => void, entered!: () => void, calls = 0, current = 'expected';
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writing = new Promise<void>(resolve => { entered = resolve; });
  const files = { check: async () => null, writeFile: async () => { entered(); await gate; } } as unknown as WorkerLinkOptions['files'];
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    return { ok: true, value: { ...fakeSession('s', 'x', []), nativeSessionRef: () => 'native', reportedModelCurrent: () => current,
      async prompt() { calls++; return { ok: true, value: undefined }; } } };
  } };
  const { ctx, sessions, frames } = setup(runtime, { files });
  ctx.turnOutbox = new TurnOutbox(root, 'ws://hub/worker', 'w'); ctx.turnReceiptAccepted = true; ctx.turnModelAccepted = true;
  ctx.socket = Object.assign(new EventEmitter(), { readyState: 1 }) as typeof ctx.socket;
  try {
    await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'start' }));
    const pending = sessions.run({ kind: 'prompt', sessionId: 's', text: '', startAttemptId: 'start', dispatchAttemptId: 'dispatch', deliveryId: 'd',
      expectedTurnModel: { agentId: 'opencode', model: 'expected', agentSessionRef: 'native' },
      parts: [{ kind: 'file', path: '/tmp/.agent-hub/attachments/x', data: 'eA==', mimeType: 'text/plain', name: 'x' }] });
    await writing; current = 'changed'; release(); await pending;
    assert.equal(calls, 0);
    assert.ok(frames.some(f => f.type === 'prompt_start_refused' && f.deliveryId === 'd'));
  } finally { release(); await sessions.closeAll(); ctx.turnOutbox.close(); rmSync(root, { recursive: true, force: true }); }
});

test('model bound prompts require exact fresh proof and fence model changes until terminal receipt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'turn-model-'));
  const queue = new AsyncQueue<SessionEvent>();
  let model = 'provider/model', ref = 'native', calls = 0, changes = 0;
  let release!: () => void;
  let entered!: () => void;
  const enteredChange = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    return { ok: true, value: { ...fakeSession('s', 'x', []), events: () => queue,
      nativeSessionRef: () => ref, reportedModelCurrent: () => model,
      async prompt() { calls++; return { ok: true, value: undefined }; },
      async changeOption() { changes++; entered(); await gate; return { ok: true, value: [] }; },
      async dispose() { queue.close(); } } };
  } };
  const { ctx, sessions, frames } = setup(runtime);
  ctx.turnOutbox = new TurnOutbox(root, 'ws://hub/worker', 'w');
  ctx.turnReceiptAccepted = true; ctx.turnModelAccepted = true;
  ctx.socket = Object.assign(new EventEmitter(), { readyState: 1 }) as typeof ctx.socket;
  const expectedTurnModel = { agentId: 'opencode', model: 'provider/model', agentSessionRef: 'native' };
  const prompt = (deliveryId: string, extra: Partial<Extract<ServerToWorker, { kind: 'prompt' }>> = {}) => sessions.run({ kind: 'prompt', sessionId: 's', text: '', parts: [], startAttemptId: 'start', dispatchAttemptId: `dispatch-${deliveryId}`, deliveryId, expectedTurnModel, ...extra });
  try {
    await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'start' }));
    await prompt('generation', { startAttemptId: 'wrong' });
    await prompt('ref', { expectedTurnModel: { ...expectedTurnModel, agentSessionRef: 'wrong' } });
    await prompt('agent', { expectedTurnModel: { ...expectedTurnModel, agentId: 'echo' } });
    model = 'wrong'; await prompt('model'); model = 'provider/model';
    ref = 'wrong'; await prompt('current-ref'); ref = 'native';
    ctx.turnModelAccepted = false; await prompt('old'); ctx.turnModelAccepted = true;
    ctx.granted = []; await prompt('denied'); ctx.granted = null;
    const change = sessions.run({ kind: 'set_option', sessionId: 's', optionId: 'model', value: 'other', requestId: 'pending' });
    await enteredChange; await prompt('pending'); release(); await change;
    assert.equal(calls, 0);
    assert.equal(frames.filter(f => f.type === 'prompt_start_refused').length, 8);
    await prompt('accepted'); assert.equal(calls, 1);
    await sessions.run({ kind: 'set_option', sessionId: 's', optionId: 'model', value: 'other', requestId: 'blocked' });
    assert.equal(changes, 1);
    assert.ok(frames.some(f => f.type === 'option_receipt' && f.requestId === 'blocked' && f.outcome === 'rejected'));
    queue.push({ kind: 'ended', outcome: 'done', deliveryId: 'accepted' });
    for (let i = 0; i < 100 && !frames.some(f => f.type === 'turn_receipt_v1'); i++) await new Promise(resolve => setTimeout(resolve, 5));
    await sessions.run({ kind: 'set_option', sessionId: 's', optionId: 'model', value: 'other', requestId: 'after' });
    assert.equal(changes, 2);
    await sessions.run({ kind: 'prompt', sessionId: 's', text: '', parts: [], startAttemptId: 'start', deliveryId: 'legacy' });
    assert.equal(calls, 2);
  } finally { release(); await sessions.closeAll(); ctx.turnOutbox.close(); rmSync(root, { recursive: true, force: true }); }
});

test('bound approval requires exact active receipt, runtime proof, generation and socket capability', async () => {
  const root=mkdtempSync(join(tmpdir(),'approval-fence-'));
  const queue=new AsyncQueue<SessionEvent>(); let calls=0; let proof:string|null='delivery';
  const runtime:AgentRuntime={descriptor:descriptor(),async start(){return {ok:true,value:{...fakeSession('s','x',[]),events:()=>queue,
    approvalDeliveryId:(id)=>id==='a'?proof:null,async respondApproval(){calls++;return {ok:true,value:undefined};},async dispose(){queue.close();}}};}};
  const {ctx,sessions,handlers}=setup(runtime); ctx.turnOutbox=new TurnOutbox(root,'ws://hub/worker','w');
  ctx.turnReceiptAccepted=true;ctx.turnApprovalAccepted=true;ctx.turnApprovalInspectAccepted=true;ctx.socket=Object.assign(new EventEmitter(),{readyState:1}) as typeof ctx.socket;
  const expectedTurnApproval={deliveryId:'delivery',startAttemptId:'start',dispatchAttemptId:'dispatch'};
  const approve=(extra:Partial<typeof expectedTurnApproval>={})=>sessions.run({kind:'approval',sessionId:'s',approvalId:'a',decision:'allow',expectedTurnApproval:{...expectedTurnApproval,...extra}});
  const inspect=(extra:Partial<typeof expectedTurnApproval & {approvalId:string;sessionId:string}>={})=>handlers.get('session.turn_approval_inspect')!({sessionId:'s',approvalId:'a',...expectedTurnApproval,...extra},{signal:new AbortController().signal});
  try {
    assert.deepEqual(await inspect(),{matched:false});
    await sessions.run(startCommand('s','/tmp',{startAttemptId:'start'}));
    await sessions.run({kind:'prompt',sessionId:'s',text:'',parts:[],startAttemptId:'start',dispatchAttemptId:'dispatch',deliveryId:'delivery'});
    assert.deepEqual(await inspect(),{matched:true});assert.equal(calls,0);
    assert.deepEqual(await inspect({startAttemptId:'other'}),{matched:false});assert.deepEqual(await inspect({dispatchAttemptId:'other'}),{matched:false});
    assert.deepEqual(await inspect({deliveryId:'other'}),{matched:false});assert.deepEqual(await inspect({approvalId:'other'}),{matched:false});
    ctx.granted=[];assert.deepEqual(await inspect(),{matched:false});ctx.granted=null;
    ctx.turnApprovalInspectAccepted=false;assert.deepEqual(await inspect(),{matched:false});ctx.turnApprovalInspectAccepted=true;
    proof=null;assert.deepEqual(await inspect(),{matched:false});proof='delivery';
    await approve({deliveryId:'other'});await approve({startAttemptId:'other'});await approve({dispatchAttemptId:'other'});
    proof=null;await approve();proof='delivery';ctx.turnApprovalAccepted=false;await approve();ctx.turnApprovalAccepted=true;
    ctx.granted=[];await approve();ctx.granted=null;assert.equal(calls,0);
    await approve();assert.equal(calls,1);
    queue.push({kind:'ended',outcome:'done',deliveryId:'delivery'});await new Promise<void>(resolve=>setImmediate(resolve));
    await approve();assert.equal(calls,1);assert.deepEqual(await inspect(),{matched:false});
    await sessions.run({kind:'approval',sessionId:'s',approvalId:'a',decision:'deny'});assert.equal(calls,2);
  } finally {await sessions.closeAll();ctx.turnOutbox.close();rmSync(root,{recursive:true,force:true});}
});

test('steer requires current durable receipt and native target, and reserves each message once',async()=>{
  const root=mkdtempSync(join(tmpdir(),'steer-fence-'));const queue=new AsyncQueue<SessionEvent>();let calls=0,active=true;
  const runtime:AgentRuntime={descriptor:{...descriptor(),id:asAgentId('codex')},async start(){return {ok:true,value:{...fakeSession('s','x',[]),events:()=>queue,
    inspectThreadSteer:(delivery,model)=>active && delivery==='d' && model==='m',async steerThreadTurn(){calls++;return 'accepted' as const;},async dispose(){queue.close();}}};}};
  const {ctx,sessions,handlers}=setup(runtime);ctx.turnOutbox=new TurnOutbox(root,'ws://hub/worker','w');ctx.accepted=true;ctx.turnReceiptAccepted=true;ctx.threadSteerAccepted=true;ctx.socket=Object.assign(new EventEmitter(),{readyState:1}) as typeof ctx.socket;
  const target={sessionId:'s',startAttemptId:'start',dispatchAttemptId:'dispatch',deliveryId:'d',agentId:'codex',model:'m'};
  const inspect=(x:object={})=>handlers.get('session.thread_steer_inspect')!({...target,...x},{signal:new AbortController().signal});
  const write=(messageId:string,x:object={})=>handlers.get('session.thread_steer')!({...target,messageId,text:'hello',...x},{signal:new AbortController().signal});
  try {
    assert.deepEqual(await inspect(),{matched:false});await sessions.run(startCommand('s','/tmp',{agentId:'codex',startAttemptId:'start'}));
    await sessions.run({kind:'prompt',sessionId:'s',text:'',parts:[],startAttemptId:'start',dispatchAttemptId:'dispatch',deliveryId:'d'});
    assert.deepEqual(await inspect(),{matched:true});assert.deepEqual(await inspect({model:'wrong'}),{matched:false});assert.deepEqual(await inspect({dispatchAttemptId:'wrong'}),{matched:false});
    assert.deepEqual(await write('1'),{outcome:'accepted'});assert.deepEqual(await write('1'),{outcome:'unknown'});assert.equal(calls,1);
    active=false;assert.deepEqual(await write('2'),{outcome:'not_sent'});active=true;queue.push({kind:'ended',outcome:'done',deliveryId:'d'});await new Promise<void>(r=>setImmediate(r));
    assert.deepEqual(await inspect(),{matched:false});assert.deepEqual(await write('3'),{outcome:'not_sent'});assert.deepEqual(await write('1'),{outcome:'unknown'});assert.equal(calls,1);
  } finally {await sessions.closeAll();ctx.turnOutbox.close();rmSync(root,{recursive:true,force:true});}
});

test('tagged dispatch reserves before adapter and only matching definitive runtime ended becomes receipt', async () => {
  const root = mkdtempSync('/tmp/opencode/receipt-session-');
  const queue = new AsyncQueue<SessionEvent>();
  let calls = 0;
  const runtime: AgentRuntime = { descriptor: descriptor(), async start() {
    return { ok: true, value: { ...fakeSession('s', 'x', []), events: () => queue, async prompt() { calls++; return { ok: true, value: undefined }; }, async dispose() { queue.close(); } } };
  } };
  const { ctx, sessions, frames } = setup(runtime);
  ctx.turnOutbox = new TurnOutbox(root, 'ws://hub/worker', 'w');
  ctx.turnReceiptAccepted = true;
  ctx.socket = Object.assign(new EventEmitter(), { readyState: 1 }) as typeof ctx.socket;
  try {
    await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'start' }));
    await sessions.run({ kind: 'prompt', sessionId: 's', text: '', parts: [], startAttemptId: 'start', deliveryId: 'delivery', dispatchAttemptId: 'dispatch' });
    assert.equal(calls, 1); assert.deepEqual(ctx.turnOutbox.pending(), []);
    queue.push({ kind: 'ended', outcome: 'done', deliveryId: 'wrong' });
    queue.push({ kind: 'ended', outcome: 'done', deliveryId: 'delivery', outcomeUnknown: true });
    queue.push({ kind: 'ended', outcome: 'done', deliveryId: 'delivery' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const receipts = frames.filter((frame) => frame.type === 'turn_receipt_v1');
    assert.equal(receipts.length, 1); assert.equal(ctx.turnOutbox.pending().length, 1);
    assert.equal(frames.some((frame) => frame.type === 'event' && frame.event.kind === 'ended'), false);
    assert.equal(frames.some((frame) => frame.type === 'status' && frame.status === 'idle'), false);
  } finally { await sessions.closeAll(); ctx.turnOutbox.close(); rmSync(root, { recursive: true, force: true }); }
});

test('start telemetry requires live matching generation and accepts one observation only', async () => {
  for (const scenario of ['duplicate', 'stale', 'closed', 'unsupported', 'late-denied'] as const) {
    const root = mkdtempSync(join(tmpdir(), 'start-observation-'));
    let confirm: (() => void) | undefined;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const runtime: AgentRuntime = { descriptor: descriptor(), async start() {
      return { ok: true, value: { ...fakeSession('s', 'x', []), async prompt(_input, observation) { confirm = observation?.onStarted; await gate; return scenario === 'late-denied' ? { ok: false, error: { code: 'unavailable', message: 'denied' } } : { ok: true, value: undefined }; } } };
    } };
    const { ctx, sessions, frames } = setup(runtime);
    ctx.turnOutbox = new TurnOutbox(root, 'ws://hub/worker', 'w');
    ctx.turnReceiptAccepted = true;
    ctx.turnStartedAccepted = true;
    ctx.socket = Object.assign(new EventEmitter(), { readyState: 1 }) as typeof ctx.socket;
    try {
      await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'start' }));
      const prompting = sessions.run({ kind: 'prompt', sessionId: 's', text: '', parts: [], startAttemptId: 'start', deliveryId: 'delivery', dispatchAttemptId: 'dispatch' });
      for (let i = 0; i < 100 && !confirm; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(confirm, scenario);
      if (scenario === 'stale') await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'replacement' }));
      if (scenario === 'closed') ctx.closed = true;
      if (scenario === 'unsupported') ctx.turnStartedAccepted = false;
      if (scenario === 'late-denied') { release(); await prompting; }
      confirm(); confirm();
      assert.equal(ctx.turnOutbox.pendingStarts().length, scenario === 'duplicate' ? 1 : 0, scenario);
      assert.equal(frames.filter(frame => frame.type === 'turn_started_v1').length, scenario === 'duplicate' ? 1 : 0, scenario);
      release(); await prompting;
    } finally { release(); await sessions.closeAll(); ctx.turnOutbox.close(); rmSync(root, { recursive: true, force: true }); }
  }
});

test('full receipt store refuses new tagged dispatch without adapter execution, restart duplicate stays uncertain', async () => {
  const root = mkdtempSync('/tmp/opencode/receipt-capacity-');
  let calls = 0;
  const runtime: AgentRuntime = { descriptor: descriptor(), async start() {
    return { ok: true, value: { ...fakeSession('s', 'x', []), async prompt() { calls++; return { ok: true, value: undefined }; } } };
  } };
  const { ctx, sessions, frames } = setup(runtime);
  const key = { sessionId: 's', startAttemptId: 'start', dispatchAttemptId: 'dispatch', deliveryId: 'delivery' };
  ctx.turnOutbox = new TurnOutbox(root, 'ws://hub/worker', 'w');
  ctx.turnOutbox.reserve(key); ctx.turnOutbox.close();
  ctx.turnOutbox = new TurnOutbox(root, 'ws://hub/worker', 'w');
  ctx.turnReceiptAccepted = true;
  ctx.socket = Object.assign(new EventEmitter(), { readyState: 1 }) as typeof ctx.socket;
  try {
    await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'start' }));
    await sessions.run({ kind: 'prompt', text: '', parts: [], ...key });
    assert.equal(calls, 0); assert.equal(frames.some((f) => f.type === 'prompt_start_refused'), false);
    for (let i = 0; i < 63; i++) assert.equal(ctx.turnOutbox.reserve({ ...key, sessionId: `other${i}`, deliveryId: `d${i}` }), 'reserved');
    await sessions.run({ kind: 'prompt', text: '', parts: [], ...key, deliveryId: 'new', dispatchAttemptId: 'new-dispatch' });
    assert.equal(calls, 0);
    assert.ok(frames.some((f) => f.type === 'prompt_start_refused' && f.deliveryId === 'new' && f.dispatchAttemptId === 'new-dispatch'));
  } finally { await sessions.closeAll(); ctx.turnOutbox.close(); rmSync(root, { recursive: true, force: true }); }
});

test('restarted durable reservation suppresses early tagged refusal and storage errors fail closed', async () => {
  const root = mkdtempSync('/tmp/opencode/receipt-refusal-');
  const runtime: AgentRuntime = { descriptor: descriptor(), async start() { return { ok: true, value: fakeSession('s', 'x', []) }; } };
  const { ctx, sessions, frames } = setup(runtime);
  const key = { sessionId: 's', startAttemptId: 'start', dispatchAttemptId: 'dispatch', deliveryId: 'delivery' };
  let box = new TurnOutbox(root, 'ws://hub/worker', 'w'); box.reserve(key); box.close();
  box = new TurnOutbox(root, 'ws://hub/worker', 'w'); ctx.turnOutbox = box;
  const command = { kind: 'prompt' as const, text: '', parts: [], ...key };
  try {
    await sessions.run(command); sessions.refuse(command);
    assert.equal(frames.some((f) => f.type === 'prompt_start_refused'), false);
    box.close();
    await sessions.run({ ...command, deliveryId: 'other' });
    sessions.refuse({ ...command, deliveryId: 'other' });
    assert.equal(frames.some((f) => f.type === 'prompt_start_refused'), false);
  } finally { await sessions.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

test('tagged definitive end preserves background subagent resync without idle status', async () => {
  const root = mkdtempSync('/tmp/opencode/receipt-resync-');
  const queue = new AsyncQueue<SessionEvent>(); let resyncs = 0;
  const runtime: AgentRuntime = { descriptor: descriptor(), async start() {
    return { ok: true, value: { ...fakeSession('s', 'x', []), events: () => queue, pendingSubagents: () => 1, async resync() { resyncs++; return []; }, async dispose() { queue.close(); } } };
  } };
  const { ctx, sessions, frames } = setup(runtime, { resyncIntervalMs: 5 });
  ctx.turnOutbox = new TurnOutbox(root, 'ws://hub/worker', 'w'); ctx.turnReceiptAccepted = true;
  ctx.socket = Object.assign(new EventEmitter(), { readyState: 1 }) as typeof ctx.socket;
  try {
    await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'start' }));
    await sessions.run({ kind: 'prompt', sessionId: 's', text: '', parts: [], startAttemptId: 'start', deliveryId: 'delivery', dispatchAttemptId: 'dispatch' });
    queue.push({ kind: 'ended', outcome: 'done', deliveryId: 'delivery' });
    for (let i = 0; i < 100 && !resyncs; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(resyncs > 0);
    assert.equal(frames.filter((f) => f.type === 'turn_receipt_v1').length, 1);
    assert.equal(frames.some((f) => f.type === 'status' && f.status === 'idle'), false);
  } finally { await sessions.closeAll(); ctx.turnOutbox.close(); rmSync(root, { recursive: true, force: true }); }
});

test('provider limits request only reads exact live Codex generation on originating socket', async () => {
  let calls=0, release: (()=>void)|undefined, wait=false;
  const runtime: AgentRuntime = { descriptor:{...descriptor(),id:asAgentId('codex')}, async start() {
    return {ok:true,value:{...fakeSession('s','live',[]),nativeSessionRef:()=> 'ref',async readProviderLimits() {
      calls++; if(wait) await new Promise<void>(resolve=>{release=resolve;});
      return [{label:'Codex primary (300 min)',remaining:50,total:100}];
    }}};
  }};
  const {ctx,sessions,handlers}=setup(runtime);
  const socket=Object.assign(new EventEmitter(),{readyState:1}); ctx.socket=socket as typeof ctx.socket; ctx.accepted=true;
  const read=handlers.get('session.provider_limits_read')!;
  assert.ok(read);
  const signal=new AbortController().signal, input={sessionId:'s',startAttemptId:'start',workspaceRoot:'/tmp',agentSessionRef:'ref'};
  assert.deepEqual(await read(input,{signal}),{limits:null});
  await sessions.run(startCommand('s','/tmp',{agentId:'codex',startAttemptId:'start'}));
  assert.deepEqual(await read({...input,agentSessionRef:'wrong'},{signal}),{limits:null});
  assert.deepEqual(await read({...input,startAttemptId:'wrong'},{signal}),{limits:null});
  assert.deepEqual(await read({...input,workspaceRoot:'/wrong'},{signal}),{limits:null});
  ctx.accepted=false;
  assert.deepEqual(await read(input,{signal}),{limits:null});
  ctx.accepted=true;
  assert.equal(calls,0);
  assert.deepEqual(await read(input,{signal}),{limits:[{label:'Codex primary (300 min)',remaining:50,total:100}]});
  wait=true; const pending=read(input,{signal});
  await new Promise<void>(resolve=>setImmediate(resolve));
  ctx.socket=Object.assign(new EventEmitter(),{readyState:1}) as typeof ctx.socket;
  release!(); assert.deepEqual(await pending,{limits:null});
  await sessions.closeAll();
});

test('live inspection is read-only, hello-bound and fenced through reserve and cutover', async () => {
  const log: string[] = [];
  let current: string | null = 'old', ref = 'ref';
  let finish!: () => void;
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    return { ok: true, value: { ...fakeSession('s', 'live', log), nativeSessionRef: () => ref,
      reportedModelCurrent: () => current,
      prompt: () => new Promise((resolve) => { finish = () => resolve({ ok: true, value: undefined }); }) } };
  } };
  const { ctx, sessions, handlers } = setup(runtime);
  const socket = Object.assign(new EventEmitter(), { readyState: 1 }); ctx.socket = socket as typeof ctx.socket;
  const inspect = handlers.get('session.model_resume_inspect')!, prepare = handlers.get('session.model_resume_prepare')!;
  const signal = new AbortController().signal, input = { sessionId: 's', workspaceRoot: '/tmp', agentSessionRef: 'ref', model: 'old' };
  assert.deepEqual(await inspect(input, { signal }), { state: 'absent' });
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'old' }));
  assert.deepEqual(await inspect(input, { signal }), { state: 'unverified' });
  sessions.captureHello();
  const proof = await inspect(input, { signal }) as { state: string; generation: string };
  assert.equal(proof.state, 'matched'); assert.ok(proof.generation);
  assert.deepEqual(log, []); assert.equal(socket.listenerCount('close'), 0);
  assert.deepEqual(await inspect({ ...input, model: 'wrong' }, { signal }), { state: 'mismatch' });
  assert.deepEqual(await inspect({ ...input, agentSessionRef: 'wrong' }, { signal }), { state: 'unverified' });
  current = null; assert.deepEqual(await inspect(input, { signal }), { state: 'unverified' }); current = 'old';
  const prompt = sessions.run({ kind: 'prompt', sessionId: 's', text: '', parts: [], startAttemptId: 'old', deliveryId: 'd' });
  assert.deepEqual(await inspect(input, { signal }), { state: 'busy' });
  await new Promise<void>((resolve) => setImmediate(resolve)); finish(); await prompt;
  const reserve = { ...input, phase: 'reserve', attemptId: 'new', agentId: 'opencode', model: 'new', expectedLiveModelResume: { generation: proof.generation, model: 'old' } };
  await prepare(reserve, { signal });
  current = 'changed'; await assert.rejects(prepare({ ...reserve, phase: 'cutover' }, { signal }));
  assert.deepEqual(log, []); current = 'old';
  await prepare({ ...reserve, phase: 'cutover' }, { signal });
  assert.deepEqual(log, ['dispose:live']);
  socket.emit('close'); await sessions.closeAll();
});

test('live inspection rejects replaced generation and cold absent race', async () => {
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    return { ok: true, value: { ...fakeSession('s', 'live', []), nativeSessionRef: () => 'ref', reportedModelCurrent: () => 'old' } };
  } };
  const { ctx, sessions, handlers } = setup(runtime);
  const socket = Object.assign(new EventEmitter(), { readyState: 1 }); ctx.socket = socket as typeof ctx.socket;
  const inspect = handlers.get('session.model_resume_inspect')!, prepare = handlers.get('session.model_resume_prepare')!;
  const signal = new AbortController().signal, input = { sessionId: 's', workspaceRoot: '/tmp', agentSessionRef: 'ref', model: 'old' };
  assert.deepEqual(await inspect(input, { signal }), { state: 'absent' });
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'a' }));
  const cold = { ...input, phase: 'reserve', attemptId: 'new', agentId: 'opencode', expectedLiveModelResume: { absent: true } };
  await assert.rejects(prepare(cold, { signal }));
  sessions.captureHello();
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'b', options: { different: 'wiring' } }));
  assert.deepEqual(await inspect(input, { signal }), { state: 'unverified' });
  await sessions.closeAll();
  await prepare(cold, { signal });
  ctx.sessions.set('s', fakeSession('s', 'unexpected', []));
  await assert.rejects(prepare({ ...cold, phase: 'cutover' }, { signal }));
  socket.emit('close'); await sessions.closeAll();
});

test('two phase model resume reserves before stopping and fences starts and prompts', async () => {
  const log: string[] = [];
  let prompts = 0;
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    const session = fakeSession('s', 'live', log);
    return { ok: true, value: { ...session, nativeSessionRef: () => 'ref', prompt: async () => { prompts++; return { ok: true, value: undefined }; }, options: () => [{ id: 'model', label: 'Model', kind: 'select', category: 'model', current: 'm', choices: [] }] } };
  } };
  const { ctx, sessions, frames, handlers } = setup(runtime);
  const socket = Object.assign(new EventEmitter(), { readyState: 1 });
  ctx.socket = socket as typeof ctx.socket;
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'old' }));
  const prepare = handlers.get('session.model_resume_prepare')!;
  const signal = new AbortController().signal;
  const input = { phase: 'reserve', sessionId: 's', attemptId: 'new', agentId: 'opencode', workspaceRoot: '/tmp', agentSessionRef: 'ref', model: 'm' };
  await assert.rejects(prepare({ ...input, agentSessionRef: 'wrong' }, { signal }));
  assert.deepEqual(log, []);
  await prepare(input, { signal });
  assert.equal(socket.listenerCount('close'), 1);
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'intruder' }));
  await sessions.run({ kind: 'prompt', sessionId: 's', text: '', parts: [], startAttemptId: 'old', deliveryId: 'blocked' });
  assert.equal(prompts, 0);
  assert.ok(frames.some((f) => f.type === 'prompt_start_refused' && f.deliveryId === 'blocked'));
  assert.deepEqual(log, []);
  await prepare({ ...input, phase: 'cutover' }, { signal });
  assert.deepEqual(log, ['dispose:live']);
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'new', resume: { agentSessionRef: 'ref', cursor: 0 }, options: { model: 'm' }, requireModelResume: true, requireModelResumeCutover: true }));
  assert.equal(socket.listenerCount('close'), 0);
  assert.equal(ctx.sessions.has('s'), true);
  await sessions.closeAll();
});

test('model resume reserve refuses busy session and disconnect expires reservation', async () => {
  let done!: () => void;
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    return { ok: true, value: { ...fakeSession('s', 'live', []), nativeSessionRef: () => 'ref', prompt: () => new Promise((resolve) => { done = () => resolve({ ok: true, value: undefined }); }) } };
  } };
  const { ctx, sessions, handlers } = setup(runtime);
  const socket = Object.assign(new EventEmitter(), { readyState: 1 }); ctx.socket = socket as typeof ctx.socket;
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode' }));
  const prompt = sessions.run({ kind: 'prompt', sessionId: 's', text: '', parts: [] });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const prepare = handlers.get('session.model_resume_prepare')!, signal = new AbortController().signal;
  const input = { phase: 'reserve', sessionId: 's', attemptId: 'new', agentId: 'opencode', workspaceRoot: '/tmp', agentSessionRef: 'ref', model: 'm' };
  await assert.rejects(prepare(input, { signal }));
  done(); await prompt;
  await prepare(input, { signal });
  socket.emit('close');
  assert.equal(socket.listenerCount('close'), 0);
  await assert.rejects(prepare({ ...input, phase: 'cutover' }, { signal }));
  assert.equal(ctx.sessions.has('s'), true);
  await sessions.closeAll();
});

test('model resume cold reservations remove listeners across repeated disconnects', async () => {
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() { return { ok: true, value: fakeSession('s', 'cold', []) }; } };
  const { ctx, sessions, handlers } = setup(runtime);
  const socket = Object.assign(new EventEmitter(), { readyState: 1 }); ctx.socket = socket as typeof ctx.socket;
  const prepare = handlers.get('session.model_resume_prepare')!, signal = new AbortController().signal;
  for (let i = 0; i < 20; i++) {
    await prepare({ phase: 'reserve', sessionId: 's', attemptId: `a${i}`, agentId: 'opencode', workspaceRoot: '/tmp', agentSessionRef: 'ref', model: 'm' }, { signal });
    assert.equal(socket.listenerCount('close'), 1);
    socket.emit('close');
    assert.equal(socket.listenerCount('close'), 0);
  }
  await sessions.closeAll();
});

test('model resume leases expire without accumulating listeners or releasing a newer reservation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() { return { ok: true, value: fakeSession('s', 'cold', []) }; } };
  const { ctx, sessions, handlers } = setup(runtime);
  const socket = Object.assign(new EventEmitter(), { readyState: 1 }); ctx.socket = socket as typeof ctx.socket;
  const prepare = handlers.get('session.model_resume_prepare')!, signal = new AbortController().signal;
  const input = { phase: 'reserve', sessionId: 's', attemptId: 'old', agentId: 'opencode', workspaceRoot: '/tmp', agentSessionRef: 'ref', model: 'm' };
  for (let i = 0; i < 12; i++) {
    await prepare({ ...input, attemptId: `a${i}` }, { signal });
    assert.equal(socket.listenerCount('close'), 1);
    t.mock.timers.tick(60_000);
    assert.equal(socket.listenerCount('close'), 0);
  }
  await prepare(input, { signal });
  t.mock.timers.tick(30_000);
  socket.emit('close');
  await prepare({ ...input, attemptId: 'new' }, { signal });
  t.mock.timers.tick(30_000);
  assert.equal(socket.listenerCount('close'), 1);
  await assert.rejects(prepare(input, { signal }));
  t.mock.timers.tick(30_000);
  assert.equal(socket.listenerCount('close'), 0);
  await sessions.closeAll();
});

test('failed cutover retains possibly live runtime and blocks cold replacement', async () => {
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    return { ok: true, value: { ...fakeSession('s', 'live', []), nativeSessionRef: () => 'ref', async dispose() { throw new Error('unknown disposal'); } } };
  } };
  const { ctx, sessions, handlers } = setup(runtime);
  const socket = Object.assign(new EventEmitter(), { readyState: 1 }); ctx.socket = socket as typeof ctx.socket;
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode' }));
  const prepare = handlers.get('session.model_resume_prepare')!, signal = new AbortController().signal;
  const input = { phase: 'reserve', sessionId: 's', attemptId: 'new', agentId: 'opencode', workspaceRoot: '/tmp', agentSessionRef: 'ref', model: 'm' };
  await prepare(input, { signal });
  await assert.rejects(prepare({ ...input, phase: 'cutover' }, { signal }), /unknown disposal/);
  assert.equal(socket.listenerCount('close'), 0);
  assert.equal(ctx.sessions.has('s'), true);
  await assert.rejects(prepare({ ...input, agentSessionRef: 'wrong' }, { signal }));
  await assert.rejects(sessions.closeAll(), /unknown disposal/);
});

test('disconnect during cutover keeps the fence until disposal settles', async () => {
  let finish!: () => void;
  let started = 0;
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    started++;
    return { ok: true, value: { ...fakeSession('s', 'live', []), nativeSessionRef: () => 'ref', dispose: () => new Promise<void>((resolve) => { finish = resolve; }) } };
  } };
  const { ctx, sessions, handlers } = setup(runtime);
  const socket = Object.assign(new EventEmitter(), { readyState: 1 }); ctx.socket = socket as typeof ctx.socket;
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode' }));
  const prepare = handlers.get('session.model_resume_prepare')!, signal = new AbortController().signal;
  const input = { phase: 'reserve', sessionId: 's', attemptId: 'new', agentId: 'opencode', workspaceRoot: '/tmp', agentSessionRef: 'ref', model: 'm' };
  await prepare(input, { signal });
  const cutting = prepare({ ...input, phase: 'cutover' }, { signal });
  socket.readyState = 3; socket.emit('close');
  const replacement = Object.assign(new EventEmitter(), { readyState: 1 }); ctx.socket = replacement as typeof ctx.socket;
  await assert.rejects(prepare(input, { signal }));
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'intruder' }));
  assert.equal(started, 1);
  finish();
  await assert.rejects(cutting);
  assert.equal(socket.listenerCount('close'), 0);
  await prepare(input, { signal });
  replacement.emit('close');
  await sessions.closeAll();
});

test('idle timer deferred by reservation rearms on release and still retires live runtime', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const log: string[] = [];
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    return { ok: true, value: { ...fakeSession('s', 'live', log), nativeSessionRef: () => 'ref' } };
  } };
  const { ctx, sessions, handlers } = setup(runtime, { sessionIdleMs: 1000 });
  const socket = Object.assign(new EventEmitter(), { readyState: 1 }); ctx.socket = socket as typeof ctx.socket;
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode' }));
  const prepare = handlers.get('session.model_resume_prepare')!, signal = new AbortController().signal;
  await prepare({ phase: 'reserve', sessionId: 's', attemptId: 'new', agentId: 'opencode', workspaceRoot: '/tmp', agentSessionRef: 'ref', model: 'm' }, { signal });
  t.mock.timers.tick(1000);
  assert.equal(ctx.sessions.has('s'), true);
  assert.deepEqual(log, []);
  socket.emit('close');
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(ctx.sessions.has('s'), false);
  assert.deepEqual(log, ['dispose:live']);
  await sessions.closeAll();
});

test('provider replacements revoke old loopback relay; native reuse and failed validation preserve the live runtime', async () => {
  const log: string[] = [];
  const specs: Parameters<AgentRuntime['start']>[0][] = [];
  const runtime: AgentRuntime = {
    descriptor: { ...descriptor(), providers: ['openai-chat'] },
    async start(spec) {
      specs.push(spec);
      return { ok: true, value: fakeSession('s', String(specs.length), log) };
    }
  };
  const { ctx, sessions } = setup(runtime);
  const provider: NonNullable<StartCommand['provider']> = {
    slug: 'gw', name: 'GW', protocol: 'openai-chat', models: [{ id: 'm' }],
    via: 'direct', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'secret'
  };
  const status = async (index: number) => {
    const relay = specs[index]!.provider!;
    const response = await fetch(`${relay.baseUrl}/models`, { headers: { authorization: 'Bearer wrong' } });
    await response.text();
    return response.status;
  };
  try {
    await sessions.run(startCommand('s', '/tmp', { provider }));
    assert.equal(await status(0), 401);
    await sessions.run(startCommand('s', '/tmp', { provider: { ...provider, protocol: 'anthropic' } }));
    assert.equal(await status(0), 401);
    await sessions.run(startCommand('s', '/tmp', { provider }));
    assert.equal(await status(0), 404);
    assert.equal(await status(1), 401);
    await sessions.run(startCommand('s', '/tmp'));
    assert.equal(await status(1), 404);
    assert.equal(specs.length, 3);
    await sessions.run(startCommand('s', '/tmp'));
    assert.equal(specs.length, 3);
    assert.deepEqual(log, ['dispose:1', 'dispose:2']);
  } finally {
    await sessions.closeAll();
    await ctx.providerRelay.stop();
  }
});

test('catalog launches only keyed OpenCode hub grants with one local relay and no upstream credential', async () => {
  const specs: Parameters<AgentRuntime['start']>[0][] = [];
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode'), providers: ['openai-chat', 'anthropic'] }, async start(spec) {
    specs.push(spec); return { ok: true, value: fakeSession('s', String(specs.length), []) };
  } };
  const { ctx, sessions } = setup(runtime);
  const provider: NonNullable<StartCommand['provider']> = { slug: 'main', name: 'Main', protocol: 'openai-chat', models: [{ id: 'same' }],
    via: 'hub', baseUrl: '/provider-relay/abcdefghijklmnop', apiKey: 'hub-secret',
    relayCatalog: [{ slug: 'alt', name: 'Alt', protocol: 'anthropic', models: [{ id: 'same' }] }] };
  try {
    await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', provider }));
    assert.equal(specs.length, 0);
    await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'a', provider: { ...provider, baseUrl: 'http://evil.invalid/provider-relay/abcdefghijklmnop' } }));
    assert.equal(specs.length, 0);
    await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'b', provider }));
    assert.equal(specs.length, 1);
    const launched = specs[0]!.provider!;
    assert.match(launched.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/r\//);
    assert.notEqual(launched.token, provider.apiKey);
    assert.deepEqual(launched.relayCatalog, provider.relayCatalog);
    assert.ok(!JSON.stringify(launched).includes('hub-secret'));
    assert.equal((await fetch(`${launched.baseUrl}/catalog/alt/messages`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  } finally { await sessions.closeAll(); await ctx.providerRelay.stop(); }
});

test('strict OpenCode rehost requires a fresh runtime and exact ready proof', async (t) => {
  const log: string[] = [];
  const specs: Parameters<AgentRuntime['start']>[0][] = [];
  let ref = 'original';
  let reported: unknown = 'hub-gw/m';
  const modelOption = { id: 'model', label: 'Model', category: 'model' as const, kind: 'select' as const, current: 'hub-gw/m', choices: [] };
  let values: ReturnType<RuntimeSession['options']> = [modelOption];
  const runtime: AgentRuntime = {
    descriptor: { ...descriptor(), id: asAgentId('opencode') },
    async start(spec) {
      specs.push(spec);
      const session = fakeSession('s', String(specs.length), log);
      const startedRef = ref;
      session.nativeSessionRef = () => startedRef;
      session.options = () => values;
      if (reported !== undefined) (session as TaggedSession & { reportedModelCurrent(): unknown }).reportedModelCurrent = () => reported;
      return { ok: true, value: session };
    }
  };
  const { sessions, frames } = setup(runtime);
  t.after(() => sessions.closeAll());
  const command = (attempt: string) => startCommand('s', '/tmp', {
    agentId: 'opencode', startAttemptId: attempt, resume: { agentSessionRef: 'original', cursor: 0 },
    options: { model: 'hub-gw/m' }, ...{ requireModelResume: true as const }
  });
  await sessions.run(command('one'));
  await sessions.run(command('two'));
  assert.equal(specs.length, 2);
  assert.equal((specs[1] as typeof specs[number] & { requireModelResume?: true }).requireModelResume, true);
  assert.deepEqual(log, ['dispose:1']);
  const ready = frames.filter((f) => f.type === 'session_start_result' && f.state === 'ready');
  assert.deepEqual(ready.map((f) => [f.startAttemptId, f.agentSessionRef, f.options?.[0]?.current]), [
    ['one', 'original', 'hub-gw/m'], ['two', 'original', 'hub-gw/m']
  ]);
  assert.deepEqual(ready.map((f) => (f as typeof f & { modelResume?: string }).modelResume), ['hub-gw/m', 'hub-gw/m']);
  assert.deepEqual(ready.map((f) => f.modelCurrent), ['hub-gw/m', 'hub-gw/m']);

  values = [modelOption, ...Array.from({ length: 65 }, (_, i) => ({ ...modelOption, id: `other-${i}` }))];
  await sessions.run(command('large-catalog'));
  const large = frames.find((f) => f.type === 'session_start_result' && f.startAttemptId === 'large-catalog');
  assert.ok(large && large.type === 'session_start_result' && large.state === 'ready');
  assert.equal(large.options, undefined);
  assert.equal((large as typeof large & { modelResume?: string }).modelResume, 'hub-gw/m');
  assert.equal(large.modelCurrent, 'hub-gw/m');

  for (const [attempt, raw, expected] of [
    ['contradictory-modern', 'other/model', 'other/model'],
    ['missing-modern', undefined, null],
    ['invalid-modern', '', null]
  ] as const) {
    reported = raw;
    await sessions.run(command(attempt));
    const frame = frames.find((f) => f.type === 'session_start_result' && f.startAttemptId === attempt);
    assert.ok(frame && frame.type === 'session_start_result' && frame.state === 'ready');
    assert.equal(frame.modelResume, 'hub-gw/m');
    assert.equal(frame.modelCurrent, expected);
  }

  for (const [name, nextRef, nextOptions] of [
    ['ref', 'other', [modelOption]],
    ['missing', 'original', []],
    ['wrong', 'original', [{ ...modelOption, current: 'other' }]],
    ['duplicate', 'original', [modelOption, modelOption]],
    ['kind', 'original', [{ ...modelOption, kind: 'boolean' as const, current: true }]],
    ['category', 'original', [{ ...modelOption, category: 'custom' as const }]]
  ] as const) {
    ref = nextRef;
    values = [...nextOptions];
    await sessions.run(command(name));
    const result = frames.find((f) => f.type === 'session_start_result' && f.startAttemptId === name);
    assert.ok(result && result.type === 'session_start_result');
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'configuration');
    assert.equal(log.at(-1), `dispose:${specs.length}`);
  }
});

test('strict failed runtime start does not retry or report ready', async (t) => {
  let starts = 0;
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    starts++;
    return { ok: false, error: { code: 'invalid', message: 'load failed' } };
  } };
  const { sessions, frames } = setup(runtime);
  t.after(() => sessions.closeAll());
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'failure', resume: { agentSessionRef: 'ref', cursor: 0 }, options: { model: 'm' }, ...{ requireModelResume: true as const } }));
  assert.equal(starts, 1);
  assert.deepEqual(frames.filter((f) => f.type === 'session_start_result').map((f) => [f.state, f.reason]), [['failed', 'runtime']]);
});

test('strict reverify refuses mismatched or busy live sessions without revoking their relay', async (t) => {
  const log: string[] = [];
  let starts = 0;
  let releasePrompt!: () => void;
  let enteredPrompt!: () => void;
  const entered = new Promise<void>((resolve) => { enteredPrompt = resolve; });
  const blocked = new Promise<void>((resolve) => { releasePrompt = resolve; });
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode'), providers: ['openai-chat'] }, async start() {
    starts++;
    const session = fakeSession('s', String(starts), log);
    session.nativeSessionRef = () => 'actual';
    session.prompt = async () => { enteredPrompt(); await blocked; return { ok: true, value: undefined }; };
    return { ok: true, value: session };
  } };
  const { sessions, frames, ctx } = setup(runtime);
  t.after(async () => { releasePrompt(); await sessions.closeAll(); await ctx.providerRelay.stop(); });
  const provider: NonNullable<StartCommand['provider']> = { slug: 'gw', name: 'GW', protocol: 'openai-chat', models: [{ id: 'm' }], via: 'direct', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'secret' };
  const relay = await ctx.providerRelay.open('s', { baseUrl: provider.baseUrl, apiKey: provider.apiKey, protocol: provider.protocol, models: provider.models });
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode' }));
  const strict = (attempt: string, extra: Partial<StartCommand> = {}) => startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: attempt, resume: { agentSessionRef: 'actual', cursor: 0 }, options: { model: 'm' }, requireModelResume: true, provider, ...extra });
  await sessions.run(strict('ref', { resume: { agentSessionRef: 'other', cursor: 0 } }));
  await sessions.run(strict('workspace', { workspaceRoot: '/elsewhere' }));
  const prompt = sessions.run({ kind: 'prompt', sessionId: 's', text: 'test', parts: [] });
  await entered;
  await sessions.run(strict('busy'));
  assert.equal(starts, 1);
  assert.deepEqual(log, []);
  assert.deepEqual(frames.filter((f) => f.type === 'session_start_result').map((f) => [f.startAttemptId, f.state]), [['ref', 'failed'], ['workspace', 'failed'], ['busy', 'failed']]);
  const response = await fetch(`${relay.baseUrl}/models`, { headers: { authorization: 'Bearer wrong' } });
  assert.equal(response.status, 401);
  await response.text();
  releasePrompt();
  await prompt;
});

test('strict reverify refuses while previous startup is in flight', async (t) => {
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let starts = 0;
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    starts++; entered(); await waiting;
    return { ok: true, value: fakeSession('s', 'live', []) };
  } };
  const { sessions, frames } = setup(runtime);
  t.after(async () => { release(); await sessions.closeAll(); });
  const first = sessions.run(startCommand('s', '/tmp', { agentId: 'opencode' }));
  await started;
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'busy-start', resume: { agentSessionRef: 'actual', cursor: 0 }, options: { model: 'm' }, requireModelResume: true }));
  assert.ok(frames.some((f) => f.type === 'session_start_result' && f.startAttemptId === 'busy-start' && f.state === 'failed'));
  assert.equal(starts, 1);
  release();
  await first;
});

test('strict reverify rechecks the live ref after asynchronous workspace validation', async (t) => {
  const log: string[] = [];
  let ref = 'actual';
  let gate = false;
  let entered!: () => void;
  let release!: () => void;
  const enteredCheck = new Promise<void>((resolve) => { entered = resolve; });
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let starts = 0;
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    starts++;
    const session = fakeSession('s', 'live', log);
    session.nativeSessionRef = () => ref;
    return { ok: true, value: session };
  } };
  const files = { check: async () => { if (gate) { entered(); await waiting; } return null; } } as unknown as NonNullable<WorkerLinkOptions['files']>;
  const { sessions, frames } = setup(runtime, { files });
  t.after(async () => { release(); await sessions.closeAll(); });
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode' }));
  gate = true;
  const verify = sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'race', resume: { agentSessionRef: 'actual', cursor: 0 }, options: { model: 'm' }, requireModelResume: true }));
  await enteredCheck;
  ref = 'changed';
  release();
  await verify;
  assert.equal(starts, 1);
  assert.deepEqual(log, []);
  assert.ok(frames.some((f) => f.type === 'session_start_result' && f.startAttemptId === 'race' && f.state === 'failed'));
});

test('strict rehost rejects invalid commands before replacing a live runtime', async (t) => {
  const log: string[] = [];
  let starts = 0;
  const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() {
    starts++;
    return { ok: true, value: fakeSession('s', 'live', log) };
  } };
  const { sessions, frames } = setup(runtime);
  t.after(() => sessions.closeAll());
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode' }));
  const base = { agentId: 'opencode', resume: { agentSessionRef: 'original', cursor: 0 }, options: { model: 'm' }, requireModelResume: true as const };
  for (const [name, extra] of [
    ['null-ref', { resume: null }], ['pending', { resume: { agentSessionRef: ' pending ', cursor: 0 } }],
    ['empty-model', { options: { model: ' ' } }], ['long-model', { options: { model: 'x'.repeat(2049) } }],
    ['branch', { branch: { fromAgentSessionRef: 'p', turnRef: null, previousTurnRef: null } }]
  ] as const) {
    await sessions.run(startCommand('s', '/tmp', { ...base, ...extra, startAttemptId: name }));
    assert.ok(frames.some((f) => f.type === 'session_start_result' && f.startAttemptId === name && f.state === 'failed' && f.reason === 'configuration'));
  }
  await sessions.run(startCommand('s', '/tmp', { ...base })); // unkeyed cannot opt in
  assert.equal(starts, 1);
  assert.deepEqual(log, []);

  let otherStarts = 0;
  const other = setup({ descriptor: descriptor(), async start() { otherStarts++; return { ok: true, value: fakeSession('s', 'other', []) }; } });
  t.after(() => other.sessions.closeAll());
  await other.sessions.run(startCommand('s', '/tmp', { ...base, agentId: 'echo', startAttemptId: 'other' }));
  assert.equal(otherStarts, 0);
  assert.ok(other.frames.some((f) => f.type === 'session_start_result' && f.state === 'failed' && f.reason === 'configuration'));
});

test('prompt origin reaches runtime unchanged alongside delivery identity and text', async () => {
  const session = fakeSession('s', 'one', []);
  const received: Parameters<RuntimeSession['prompt']>[0][] = [];
  session.prompt = async (input) => { received.push(input); return { ok: true, value: undefined }; };
  const runtime: AgentRuntime = { descriptor: descriptor(), async start() { return { ok: true, value: session }; } };
  const { sessions } = setup(runtime);
  await sessions.run(startCommand('s', '/tmp'));
  const messageOrigin = { kind: 'agent_message', messageId: 'm', messageKind: 'reply', initiator: 'automatic_reply', sender: 'session', sourceSessionId: 'source' } as const;
  await sessions.run({ kind: 'prompt', sessionId: 's', text: 'wrapped', parts: [], deliveryId: 'd', messageOrigin });
  assert.deepEqual(received, [{ text: 'wrapped', parts: [], deliveryId: 'd', messageOrigin }]);
  await sessions.closeAll();
});

test('keyed option receipts serialize mutations, classify uncertain errors and fence replacement', async () => {
  const log: string[] = [];
  const session = fakeSession('s', 'first', log);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  session.options = () => [{ id: 'effort', label: 'Effort', category: 'thought_level', kind: 'select', current: 'low', choices: [] }];
  session.changeOption = async (_id, value) => {
    log.push(String(value));
    if (value === 'high') await gate;
    if (value === 'error') return { ok: false, error: { code: 'unavailable', message: 'unknown' } };
    return { ok: true, value: [{ ...session.options()[0]!, current: value }] };
  };
  const runtime: AgentRuntime = { descriptor: descriptor(), async start() { return { ok: true, value: session }; } };
  const { sessions, frames } = setup(runtime);
  await sessions.run(startCommand('s', '/tmp'));
  const one = sessions.run({ kind: 'set_option', sessionId: 's', optionId: 'effort', value: 'high', requestId: 'one' });
  const two = sessions.run({ kind: 'set_option', sessionId: 's', optionId: 'effort', value: 'error', requestId: 'two' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(log, ['high']);
  release();
  await Promise.all([one, two]);
  assert.deepEqual(frames.filter((f) => f.type === 'option_receipt').map((f) => f.type === 'option_receipt' && [f.requestId, f.outcome]), [['one', 'applied'], ['two', 'unknown']]);
  await sessions.run({ kind: 'set_option', sessionId: 's', optionId: 'effort', value: true, requestId: 'three' });
  assert.equal(frames.filter((f) => f.type === 'option_receipt').find((f) => f.requestId === 'three')?.outcome, 'rejected');
  await sessions.closeAll();
});

test('hot model attestation requires raw exact model and an idle unchanged keyed runtime', async (t) => {
  for (const scenario of ['exact', 'missing', 'mismatch', 'busy', 'socket', 'overlap'] as const) {
    const session = fakeSession('s', 'first', []) as TaggedSession & { reportedModelCurrent?: () => string | null };
    session.nativeSessionRef = () => 'native';
    session.options = () => [{ id: 'model', label: 'Model', category: 'model', kind: 'select', current: 'new', choices: [] }];
    if (scenario !== 'missing') session.reportedModelCurrent = () => scenario === 'mismatch' ? 'old' : 'new';
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    session.changeOption = async () => { await gate; return { ok: true, value: session.options() }; };
    const runtime: AgentRuntime = { descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() { return { ok: true, value: session }; } };
    const { ctx, sessions, frames } = setup(runtime);
    t.after(() => sessions.closeAll());
    ctx.socket = Object.assign(new EventEmitter(), { readyState:  1 }) as typeof ctx.socket;
    await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'start' }));
    const first = sessions.run({ kind: 'set_option', sessionId: 's', optionId: 'model', value: 'new', requestId: 'first' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    let second: Promise<void> | undefined;
    if (scenario === 'busy') await sessions.run({ kind: 'interrupt', sessionId: 's' });
    if (scenario === 'socket') ctx.socket = Object.assign(new EventEmitter(), { readyState: 1 }) as typeof ctx.socket;
    if (scenario === 'overlap') second = sessions.run({ kind: 'set_option', sessionId: 's', optionId: 'model', value: 'new', requestId: 'second' });
    release();
    await first; await second;
    const receipt = frames.find((frame) => frame.type === 'option_receipt' && frame.requestId === 'first');
    assert.ok(receipt && receipt.type === 'option_receipt', scenario);
    assert.deepEqual(receipt.modelAttestation, scenario === 'exact'
      ? { startAttemptId: 'start', agentSessionRef: 'native', modelCurrent: 'new' } : undefined, scenario);
    if (second) {
      const later = frames.find((frame) => frame.type === 'option_receipt' && frame.requestId === 'second');
      assert.ok(later && later.type === 'option_receipt');
      assert.equal(later.modelAttestation, undefined);
    }
  }
});

test('attested branch installs exact session before result; unknown never falls back', async () => {
  const log: string[] = [];
  let fallbackCalls = 0;
  const runtime: AgentRuntime = {
    descriptor: descriptor(),
    async start() { fallbackCalls++; throw new Error('unexpected fallback'); },
    async startBranchAttempt(spec) {
      if (spec.sessionId === 'unknown') return { state: 'unknown' };
      if (spec.sessionId === 'failed') return { state: 'both_failed' };
      if (spec.sessionId === 'invalid') return { state: 'started', outcome: 'plain', session: fakeSession(spec.sessionId, 'invalid', log), agentSessionRef: 'pending' };
      return { state: 'started', outcome: 'native', session: fakeSession(spec.sessionId, 'exact', log), agentSessionRef: 'ref' };
    }
  };
  const { ctx, sessions, frames } = setup(runtime);
  const keyed = (id: string) => startCommand(id, '/tmp', { branch: { fromAgentSessionRef: 'parent', turnRef: null, previousTurnRef: null }, branchAttemptId: `attempt-${id}` });
  await sessions.run(keyed('unknown'));
  assert.equal(ctx.sessions.has('unknown'), false);
  assert.equal(frames.some((f) => f.type === 'branch_attempt_result' || f.type === 'branch_result'), false);
  await sessions.run(keyed('invalid'));
  assert.equal(ctx.sessions.has('invalid'), false);
  assert.equal(log.includes('dispose:invalid'), true);
  assert.equal(frames.some((f) => f.type === 'branch_attempt_result' || f.type === 'branch_result'), false);
  await sessions.run(keyed('failed'));
  assert.deepEqual(frames.filter((f) => f.type === 'branch_attempt_result'), [{ type: 'branch_attempt_result', sessionId: 'failed', attemptId: 'attempt-failed', outcome: 'both_failed' }]);
  await sessions.run(keyed('success'));
  assert.equal((ctx.sessions.get('success') as TaggedSession).tag, 'exact');
  assert.deepEqual(frames.filter((f) => f.type === 'branch_attempt_result').at(-1), { type: 'branch_attempt_result', sessionId: 'success', attemptId: 'attempt-success', outcome: 'native', agentSessionRef: 'ref' });
  assert.equal(frames.some((f) => f.type === 'branch_result'), false);
  assert.equal(fallbackCalls, 0);
  await sessions.closeAll();
});

test('attested native and plain sessions cannot reuse the source reference', async () => {
  const log: string[] = [];
  let fallbackCalls = 0;
  const runtime: AgentRuntime = {
    descriptor: descriptor(),
    async start() { fallbackCalls++; throw new Error('unexpected fallback'); },
    async startBranchAttempt(spec) {
      const outcome = spec.sessionId === 'native' ? 'native' as const : 'plain' as const;
      return { state: 'started', outcome, session: fakeSession(spec.sessionId, outcome, log), agentSessionRef: 'parent' };
    }
  };
  const { ctx, sessions, frames } = setup(runtime);
  for (const outcome of ['native', 'plain']) {
    await sessions.run(startCommand(outcome, '/tmp', { branch: { fromAgentSessionRef: 'parent', turnRef: null, previousTurnRef: null }, branchAttemptId: `attempt-${outcome}` }));
    assert.equal(ctx.sessions.has(outcome), false);
    assert.equal(log.includes(`dispose:${outcome}`), true);
  }
  assert.equal(frames.some((frame) => frame.type === 'branch_attempt_result' || frame.type === 'branch_result'), false);
  assert.equal(fallbackCalls, 0);
  await sessions.closeAll();
});

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const promptCommand = (sessionId: string, deliveryId: string, startAttemptId?: string): Extract<ServerToWorker, { kind: 'prompt' }> => ({
  kind: 'prompt', sessionId: asSessionId(sessionId), text: 'hello', parts: [], deliveryId,
  ...(startAttemptId === undefined ? {} : { startAttemptId })
});

test('keyed starts fence immediately, serialize, prepare and reject stale prompts without replay', async () => {
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runtime: AgentRuntime = {
    descriptor: descriptor(),
    async start(spec) {
      log.push(`start:${spec.workspaceRoot}:${spec.requirePromptReady}`);
      if (spec.workspaceRoot === '/a') await gate;
      const session = fakeSession(spec.sessionId, spec.workspaceRoot, log);
      session.prompt = async () => { log.push(`prompt:${spec.workspaceRoot}`); return { ok: true, value: undefined }; };
      session.prepareForPrompt = async () => { log.push(`prepare:${spec.workspaceRoot}`); return { ok: true, value: undefined }; };
      return { ok: true, value: session };
    }
  };
  const { sessions, frames } = setup(runtime);
  const a = sessions.run(startCommand('s', '/a', { startAttemptId: 'a' }));
  await until(() => log.includes('start:/a:true'));
  const b = sessions.run(startCommand('s', '/b', { startAttemptId: 'b' }));
  const stale = sessions.run(promptCommand('s', 'old', 'a'));
  release();
  await Promise.all([a, b, stale]);
  assert.deepEqual(frames.filter((f) => f.type === 'session_start_result').map((f) => [f.startAttemptId, f.state]), [['b', 'ready']]);
  assert.deepEqual(frames.filter((f) => f.type === 'prompt_start_refused'), [{ type: 'prompt_start_refused', sessionId: 's', startAttemptId: 'a', deliveryId: 'old' }]);
  await sessions.run(promptCommand('s', 'ok', 'b'));
  await sessions.run(promptCommand('s', 'ok', 'a'));
  assert.deepEqual(log.filter((s) => s.startsWith('prompt:')), ['prompt:/b']);
  assert.equal(frames.filter((f) => f.type === 'prompt_start_refused').length, 1);
  await sessions.closeAll();
});

test('keyed ready proof snapshots the exact fresh and reused session, omitting invalid or unavailable data', async (t) => {
  const log: string[] = [];
  let starts = 0;
  const first = fakeSession('s', 'first', log);
  let ref = 'native-first';
  let values = [{ id: 'model', label: 'Model', category: 'model' as const, kind: 'select' as const, current: 'one', choices: [] }];
  first.nativeSessionRef = () => ref;
  first.options = () => values;
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) {
    starts++;
    if (spec.workspaceRoot === '/one') return { ok: true, value: first };
    const replacement = fakeSession('s', 'replacement', log);
    replacement.nativeSessionRef = () => 'native-replacement';
    replacement.options = () => [{ ...values[0]!, current: 'replacement' }];
    return { ok: true, value: replacement };
  } };
  const { sessions, frames } = setup(runtime);
  t.after(() => sessions.closeAll());
  await sessions.run(startCommand('s', '/one', { startAttemptId: 'first' }));
  ref = 'native-reused';
  values = [{ ...values[0]!, current: 'two' }];
  await sessions.run(startCommand('s', '/one', { startAttemptId: 'reused' }));
  await sessions.run(startCommand('s', '/two', { startAttemptId: 'replacement' }));
  const reports = frames.filter((f) => f.type === 'session_start_result' && f.state === 'ready');
  assert.deepEqual(reports.map((f) => [f.startAttemptId, f.agentSessionRef, f.options?.[0]?.current]), [
    ['first', 'native-first', 'one'], ['reused', 'native-reused', 'two'], ['replacement', 'native-replacement', 'replacement']
  ]);
  assert.ok(reports.every((f) => !('modelResume' in f)), 'non-strict readiness must not assert model resume');
  assert.equal(starts, 2);

  const bad = fakeSession('bad', 'bad', log);
  bad.nativeSessionRef = () => ' pending ';
  bad.options = () => [{ id: 'x'.repeat(2049), label: 'x', category: 'custom', kind: 'boolean', current: true, choices: [] }];
  const invalid = setup({ descriptor: descriptor(), async start() { return { ok: true, value: bad }; } });
  t.after(() => invalid.sessions.closeAll());
  await invalid.sessions.run(startCommand('bad', '/tmp', { startAttemptId: 'bad' }));
  assert.deepEqual(invalid.frames.filter((f) => f.type === 'session_start_result'), [{ type: 'session_start_result', sessionId: 'bad', startAttemptId: 'bad', state: 'ready' }]);
  bad.nativeSessionRef = () => { throw new Error('secret'); };
  bad.options = () => { throw new Error('secret'); };
  await invalid.sessions.run(startCommand('bad', '/tmp', { startAttemptId: 'throws' }));
  assert.deepEqual(invalid.frames.filter((f) => f.type === 'session_start_result').at(-1), { type: 'session_start_result', sessionId: 'bad', startAttemptId: 'throws', state: 'ready' });
  assert.equal(JSON.stringify(invalid.frames).includes('secret'), false);
  await invalid.sessions.run(startCommand('bad', '/tmp'));
  assert.equal(invalid.frames.filter((f) => f.type === 'session_start_result').length, 2);
});

test('ordinary OpenCode ready reports bounded authoritative current separately from options', async (t) => {
  let count = 64;
  let current: unknown = 'actual/model';
  let ref = 'native';
  const session = fakeSession('s', 'test', []);
  session.nativeSessionRef = () => ref;
  session.options = () => [{ id: 'model', label: 'Model', category: 'model', kind: 'select', current: 'synthetic', choices: Array.from({ length: count }, (_, n) => ({ kind: 'value' as const, value: { value: String(n), label: String(n) } })) }];
  (session as TaggedSession & { reportedModelCurrent(): unknown }).reportedModelCurrent = () => current;
  const { sessions, frames } = setup({ descriptor: { ...descriptor(), id: asAgentId('opencode') }, async start() { return { ok: true, value: session }; } });
  t.after(() => sessions.closeAll());
  for (const size of [64, 65, 108]) {
    count = size;
    await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: String(size) }));
    const ready = frames.filter((f) => f.type === 'session_start_result' && f.state === 'ready').at(-1)!;
    assert.equal(ready.modelCurrent, 'actual/model');
    assert.equal(ready.options !== undefined, size === 64);
  }
  for (const value of ['', '  ', '界'.repeat(683), 99, null]) {
    current = value;
    await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: `invalid-${String(value).length}` }));
    assert.equal(frames.filter((f) => f.type === 'session_start_result' && f.state === 'ready').at(-1)?.modelCurrent, null);
  }
  current = 'actual/model'; ref = 'pending';
  await sessions.run(startCommand('s', '/tmp', { agentId: 'opencode', startAttemptId: 'bad-ref' }));
  assert.equal(frames.filter((f) => f.type === 'session_start_result' && f.state === 'ready').at(-1)?.modelCurrent, null);
});

test('keyed adapter errors report sanitized uncertainty on origin, not completion or refusal', async (t) => {
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) {
    const session = fakeSession(spec.sessionId, 'test', []);
    session.prompt = async ({ deliveryId }) => {
      if (deliveryId === 'throw') throw new Error('raw adapter exception');
      return { ok: false, error: { code: 'unavailable', message: 'raw adapter failure' } };
    };
    return { ok: true, value: session };
  } };
  const { sessions, frames } = setup(runtime);
  t.after(() => sessions.closeAll());
  await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'a' }));
  for (const deliveryId of ['result', 'throw', 'throw']) await sessions.run(promptCommand('s', deliveryId, 'a'));
  assert.deepEqual(frames.filter(f => f.type === 'event'), ['result', 'throw'].map(uncertainDeliveryId => ({
    type: 'event', sessionId: 's', event: { kind: 'diagnostic', level: 'warn', text: '暂未确认这一轮的结果', uncertainDeliveryId }
  })));
  assert.equal(frames.some(f => f.type === 'prompt_start_refused'), false);
});

test('failed keyed replacement retains old runtime but fences it; legacy can re-adopt', async () => {
  const log: string[] = [];
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) {
    const session = fakeSession(spec.sessionId, 'old', log);
    session.prompt = async () => { log.push('prompt'); return { ok: true, value: undefined }; };
    session.changeOption = async () => ({ ok: false, error: { code: 'invalid', message: 'bad option' } } as Awaited<ReturnType<RuntimeSession['changeOption']>>);
    return { ok: true, value: session };
  } };
  const { ctx, sessions, frames } = setup(runtime);
  await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'old' }));
  await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'new', options: { model: 'bad' } }));
  assert.equal(ctx.sessions.has('s'), true);
  await sessions.run(promptCommand('s', 'stale', 'old'));
  await sessions.run(promptCommand('s', 'legacy'));
  assert.equal(log.includes('prompt'), false);
  assert.ok(frames.some((f) => f.type === 'session_start_result' && f.startAttemptId === 'new' && f.state === 'failed' && f.reason === 'configuration'));
  await sessions.run(startCommand('s', '/tmp'));
  await sessions.run(promptCommand('s', 'legacy-ok'));
  assert.equal(log.filter((s) => s === 'prompt').length, 1);
  await sessions.closeAll();
});

test('replacement during attachment persistence refuses before adapter boundary', async () => {
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) {
    const session = fakeSession(spec.sessionId, spec.workspaceRoot, log);
    session.prompt = async () => { log.push(`prompt:${spec.workspaceRoot}`); return { ok: true, value: undefined }; };
    return { ok: true, value: session };
  } };
  const files = { check: async () => null, writeFile: async () => { log.push('writing'); await gate; } } as unknown as WorkerLinkOptions['files'];
  const { sessions, frames } = setup(runtime, { files });
  await sessions.run(startCommand('s', '/a', { startAttemptId: 'a' }));
  const prompt = { ...promptCommand('s', 'd', 'a'), parts: [{ kind: 'file' as const, path: '/tmp/.agent-hub/attachments/x', data: 'eA==', mimeType: 'text/plain', name: 'x' }] };
  const sending = sessions.run(prompt);
  await until(() => log.includes('writing'));
  await sessions.run(startCommand('s', '/b', { startAttemptId: 'b' }));
  release();
  await sending;
  assert.equal(log.some((s) => s.startsWith('prompt:')), false);
  assert.ok(frames.some((f) => f.type === 'prompt_start_refused' && f.deliveryId === 'd'));
  await sessions.closeAll();
});

test('managed startup failures and runtime exit use origin-bound classified results', async () => {
  const log: string[] = [];
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) {
    if (spec.workspaceRoot === '/throw') throw new Error('secret');
    const session = fakeSession(spec.sessionId, 'live', log);
    session.prepareForPrompt = async () => ({ ok: true, value: undefined });
    return { ok: true, value: session };
  } };
  const { ctx, sessions, frames } = setup(runtime);
  await sessions.run(startCommand('bad', '/throw', { startAttemptId: 'f' }));
  assert.ok(frames.some((f) => f.type === 'session_start_result' && f.state === 'failed' && f.reason === 'runtime'));
  assert.equal(JSON.stringify(frames).includes('secret'), false);
  await sessions.run(startCommand('s', '/ok', { startAttemptId: 'a' }));
  await ctx.sessions.get('s')!.dispose();
  await until(() => frames.some((f) => f.type === 'session_start_result' && f.sessionId === 's' && f.state === 'ended'));
  assert.equal(frames.some((f) => f.type === 'status' && f.sessionId === 's' && (f.status === 'ended' || f.status === 'gone')), false);
  await sessions.closeAll();
});

test('separate branch and start keys both yield origin results', async () => {
  const log: string[] = [];
  const runtime: AgentRuntime = { descriptor: descriptor(), async start() { throw new Error('unexpected'); }, async startBranchAttempt(spec) {
    return { state: 'started', outcome: 'native', session: fakeSession(spec.sessionId, 'branch', log), agentSessionRef: 'child' };
  } };
  const { sessions, frames } = setup(runtime);
  await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'start', branchAttemptId: 'branch', branch: { fromAgentSessionRef: 'parent', turnRef: null, previousTurnRef: null } }));
  assert.ok(frames.some((f) => f.type === 'branch_attempt_result' && f.attemptId === 'branch'));
  assert.ok(frames.some((f) => f.type === 'session_start_result' && f.startAttemptId === 'start' && f.state === 'ready'));
  await sessions.closeAll();
});

test('evicted delivery dedup cannot produce a false never-attempted refusal', async () => {
  const log: string[] = [];
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) { return { ok: true, value: fakeSession(spec.sessionId, 'live', log) }; } };
  const { sessions, frames } = setup(runtime);
  await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'a' }));
  for (let i = 0; i < 1002; i++) await sessions.run(promptCommand('s', `d-${i}`, 'a'));
  await sessions.run(promptCommand('s', 'd-0', 'stale'));
  assert.equal(frames.some((f) => f.type === 'prompt_start_refused' && f.deliveryId === 'd-0'), false);
  await sessions.closeAll();
});

test('a bloom collision with four attempted deliveries neither suppresses a fresh prompt nor asserts refusal', async () => {
  const calls: string[] = [];
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) {
    const session = fakeSession(spec.sessionId, 'live', []);
    session.prompt = async (prompt) => { calls.push(prompt.deliveryId!); return { ok: true, value: undefined }; };
    return { ok: true, value: session };
  } };
  const { sessions, frames } = setup(runtime);
  await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'a' }));
  // Each SHA-256 digest contributes one of collision-target's four Bloom bits;
  // none of these exact delivery IDs equals collision-target.
  for (const id of ['collision-filler-399684', 'collision-filler-2280224', 'collision-filler-2617470', 'collision-filler-5530307']) {
    await sessions.run(promptCommand('s', id, 'a'));
  }
  await sessions.run(promptCommand('s', 'collision-target', 'stale'));
  assert.equal(frames.some((f) => f.type === 'prompt_start_refused' && f.deliveryId === 'collision-target'), false);
  await sessions.run(promptCommand('s', 'collision-target', 'a'));
  await sessions.run(promptCommand('s', 'collision-target', 'a'));
  assert.equal(calls.filter((id) => id === 'collision-target').length, 1);
  await sessions.closeAll();
});

test('an in-flight delivery remains exactly deduplicated after recent cache eviction', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: string[] = [];
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) {
    const session = fakeSession(spec.sessionId, 'live', []);
    session.prompt = async (prompt) => { calls.push(prompt.deliveryId!); if (prompt.deliveryId === 'active') await gate; return { ok: true, value: undefined }; };
    return { ok: true, value: session };
  } };
  const { sessions } = setup(runtime);
  await sessions.run(startCommand('s', '/tmp', { startAttemptId: 'a' }));
  const active = sessions.run(promptCommand('s', 'active', 'a'));
  await until(() => calls.includes('active'));
  for (let i = 0; i < 1001; i++) await sessions.run(promptCommand('s', `recent-${i}`, 'a'));
  await sessions.run(promptCommand('s', 'active', 'a'));
  assert.equal(calls.filter((id) => id === 'active').length, 1);
  release();
  await active;
  await sessions.closeAll();
});

test('failed and retired managed sessions refuse stale keyed prompts without bare gone; legacy re-adopts normally', async () => {
  const calls: string[] = [];
  const runtime: AgentRuntime = { descriptor: descriptor(), async start(spec) {
    if (spec.sessionId === 'failed') throw new Error('failed');
    const session = fakeSession(spec.sessionId, 'live', []);
    session.prompt = async (prompt) => { calls.push(prompt.deliveryId!); return { ok: true, value: undefined }; };
    return { ok: true, value: session };
  } };
  const { sessions, frames } = setup(runtime);
  await sessions.run(startCommand('failed', '/tmp', { startAttemptId: 'f' }));
  await sessions.run(promptCommand('failed', 'failure-prompt', 'f'));
  await sessions.run(promptCommand('failed', 'failure-legacy'));
  assert.equal(frames.some((f) => f.type === 'status' && f.sessionId === 'failed' && f.status === 'gone'), false);
  assert.equal(frames.some((f) => f.type === 'prompt_start_refused' && f.deliveryId === 'failure-prompt'), true);
  await sessions.run(startCommand('retired', '/tmp', { startAttemptId: 'r' }));
  await sessions.run({ kind: 'dispose', sessionId: asSessionId('retired') });
  await sessions.run(promptCommand('retired', 'retired-prompt', 'r'));
  await sessions.run(promptCommand('retired', 'retired-legacy'));
  assert.equal(frames.some((f) => f.type === 'status' && f.sessionId === 'retired' && f.status === 'gone'), false);
  assert.equal(frames.some((f) => f.type === 'prompt_start_refused' && f.deliveryId === 'retired-prompt'), true);
  await sessions.run(startCommand('retired', '/tmp'));
  await sessions.run(promptCommand('retired', 'new-legacy'));
  assert.deepEqual(calls, ['new-legacy']);
  await sessions.closeAll();
});

test('同一会话的 start 串行：B 不能抢在被阻塞的 A 前面安装，A 落地后 B 先 dispose 再替换', async () => {
  const log: string[] = [];
  let releaseA!: () => void;
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  let releaseB!: () => void;
  const gateB = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  let s1Starts = 0;

  const runtime: AgentRuntime = {
    descriptor: descriptor(),
    async start(spec) {
      const sessionId = String(spec.sessionId);
      if (sessionId !== 's1') {
        log.push(`start:${sessionId}`);
        return { ok: true, value: fakeSession(sessionId, sessionId, log) };
      }
      s1Starts += 1;
      const tag = s1Starts === 1 ? 'A' : 'B';
      log.push(`start:${tag}`);
      await (tag === 'A' ? gateA : gateB);
      return { ok: true, value: fakeSession('s1', tag, log) };
    }
  };

  const { ctx, sessions } = setup(runtime);
  const a = sessions.run(startCommand('s1', '/tmp/a'));
  await until(() => log.includes('start:A'));

  // B 同一会话、换工作目录（复用不了 → 必须 dispose A 再拉起）。
  const b = sessions.run(startCommand('s1', '/tmp/b'));
  // 普通指令（interrupt）也要等「最近提交」的那次 start（B），不能被 A 的完成提前放行。
  let interruptDone = false;
  const interrupt = sessions.run({ kind: 'interrupt', sessionId: asSessionId('s1') }).then(() => {
    interruptDone = true;
  });
  await flush();
  assert.deepEqual(log, ['start:A'], 'A 还被阻塞时，B 与普通指令都不能越过它');
  assert.equal(interruptDone, false);

  releaseA();
  await a;
  await until(() => log.includes('start:B'));
  // dispose:A 只能来自 B 的替换路径：说明 A 先装进了 sessions，B 再按「先 dispose 后 replace」走。
  assert.deepEqual(log, ['start:A', 'dispose:A', 'start:B'], 'B 拉起前必须先收掉 A');
  // A 的 finally 已经跑过：它不能把 B 登记的等待点删掉（identity-safe）。
  assert.ok(ctx.starting.has('s1'), 'A 结束时不能清掉 B 的 starting 链尾');
  assert.equal(interruptDone, false, '普通指令要等最近提交的 B 落地');

  releaseB();
  await b;
  await interrupt;
  assert.equal((ctx.sessions.get('s1') as TaggedSession | undefined)?.tag, 'B', '最终生效的是后提交的 B');
  assert.deepEqual(log, ['start:A', 'dispose:A', 'start:B', 'interrupt:B'], 'interrupt 作用在 B 的进程上');
  assert.equal(ctx.starting.has('s1'), false, 'B 完成后自己的链尾要清掉');
  await sessions.closeAll();
});

test('不同会话的 start 保持并行：一条被阻塞不影响另一条', async () => {
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const runtime: AgentRuntime = {
    descriptor: descriptor(),
    async start(spec) {
      const sessionId = String(spec.sessionId);
      log.push(`start:${sessionId}`);
      if (sessionId === 's1') await gate;
      return { ok: true, value: fakeSession(sessionId, sessionId, log) };
    }
  };

  const { ctx, sessions } = setup(runtime);
  const a = sessions.run(startCommand('s1', '/tmp/a'));
  await until(() => log.includes('start:s1'));

  const b = sessions.run(startCommand('s2', '/tmp/b'));
  await b;
  assert.equal((ctx.sessions.get('s2') as TaggedSession | undefined)?.tag, 's2', 's2 不等 s1');
  assert.equal(ctx.sessions.has('s1'), false);

  release();
  await a;
  assert.equal((ctx.sessions.get('s1') as TaggedSession | undefined)?.tag, 's1');
  await sessions.closeAll();
});

/** 一次 start 带的工具授权 + MCP 接线（token 是 hub 签的 bearer）。 */
const grants = (token: string): Partial<StartCommand> => ({
  tools: { transport: 'relay', url: '', token },
  mcp: [{ transport: 'http', name: 'gitea', url: '' }]
});

function countingRuntime(log: string[]): { runtime: AgentRuntime; starts: () => number } {
  let starts = 0;
  return {
    starts: () => starts,
    runtime: {
      descriptor: descriptor(),
      async start(spec) {
        starts += 1;
        const tag = `r${starts}`;
        log.push(`start:${tag}`);
        return { ok: true, value: fakeSession(String(spec.sessionId), tag, log) };
      }
    }
  };
}

test('工具授权 / MCP 接线不变：同一会话直接复用进程', async () => {
  const log: string[] = [];
  const counted = countingRuntime(log);
  const { ctx, sessions } = setup(counted.runtime);
  const command = startCommand('s1', '/tmp/a', grants('bearer-a'));

  await sessions.run(command);
  await sessions.run(command);

  assert.equal(counted.starts(), 1, '接线一致时不能重建运行时');
  assert.deepEqual(log, ['start:r1'], '复用不 dispose 旧进程');
  assert.equal((ctx.sessions.get('s1') as TaggedSession | undefined)?.tag, 'r1');
  assert.equal(
    JSON.stringify(log).includes('bearer-a'),
    false,
    '指纹只存摘要，不下发 / 不记录原始令牌'
  );
  await sessions.closeAll();
  await sessions.mcpEndpoint.close();
});

test('新工具令牌：重建运行时，旧进程不能被复用', async () => {
  const log: string[] = [];
  const counted = countingRuntime(log);
  const { ctx, sessions } = setup(counted.runtime);

  await sessions.run(startCommand('s1', '/tmp/a', grants('bearer-old')));
  // hub 撤销旧 bearer 后用新令牌重新托管：ACP 里还留着旧 URL / 旧令牌，必须换进程。
  await sessions.run(startCommand('s1', '/tmp/a', grants('bearer-new')));

  assert.equal(counted.starts(), 2, '换了 bearer 必须重新拉起运行时');
  assert.deepEqual(log, ['start:r1', 'dispose:r1', 'start:r2']);
  assert.equal((ctx.sessions.get('s1') as TaggedSession | undefined)?.tag, 'r2');

  // 再拿已经撤销的旧令牌 start：同样不能复用，也不能复用更早的进程。
  await sessions.run(startCommand('s1', '/tmp/a', grants('bearer-old')));
  assert.equal(counted.starts(), 3);
  assert.deepEqual(log, ['start:r1', 'dispose:r1', 'start:r2', 'dispose:r2', 'start:r3']);
  await sessions.closeAll();
  await sessions.mcpEndpoint.close();
});

test('工具授权被移除：接线从有到无也要重建运行时', async () => {
  const log: string[] = [];
  const counted = countingRuntime(log);
  const { ctx, sessions } = setup(counted.runtime);

  await sessions.run(startCommand('s1', '/tmp/a', grants('bearer-a')));
  await sessions.run(startCommand('s1', '/tmp/a'));

  assert.equal(counted.starts(), 2, '撤销所有工具 / MCP 后旧进程不能继续跑');
  assert.deepEqual(log, ['start:r1', 'dispose:r1', 'start:r2']);
  assert.equal((ctx.sessions.get('s1') as TaggedSession | undefined)?.tag, 'r2');
  await sessions.closeAll();
  await sessions.mcpEndpoint.close();
});
