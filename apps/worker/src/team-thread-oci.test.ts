import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTeamThreadOciBackend } from './team-thread-oci.ts';
import { createAcpRuntime } from '@agent-hub/adapter-acp';
import { asSessionId } from '@agent-hub/domain';

const environment = {
  teamId: 'team', projectId: 'project', workspaceId: 'workspace', workerId: 'worker',
  agentId: 'agent', model: 'model', imageId: `sha256:${'a'.repeat(64)}`,
  volumeName: `agent-hub-oci-test-${randomUUID()}`
};

test('operator config is opt-in, bounded and exact', () => {
  const entry = { ...environment, workspaceRoot: '/safe' };
  const backend = (value: unknown) => createTeamThreadOciBackend(JSON.stringify(value), 'worker');
  assert.equal(createTeamThreadOciBackend(undefined, 'worker'), undefined);
  assert.equal(createTeamThreadOciBackend('{', 'worker'), undefined);
  assert.equal(backend([]), undefined);
  assert.equal(backend(Array(33).fill(entry)), undefined);
  assert.equal(backend([{ ...entry, imageId: 'alpine:latest' }]), undefined);
  assert.equal(backend([{ ...entry, volumeName: '../bad' }]), undefined);
  assert.equal(backend([{ ...entry, workspaceRoot: '/safe/../bad' }]), undefined);
  assert.equal(backend([{ ...entry, workerId: 'other' }]), undefined);
  assert.equal(backend([{ ...entry, arbitrary: 'bad' }]), undefined);
  assert.equal(backend([entry, entry]), undefined);
  assert.ok(backend([entry]));
});

test('operator entries share only an identical project volume binding and distinct routes', () => {
  const entry = { ...environment, workspaceRoot: '/safe' };
  const backend = (other: typeof entry) => createTeamThreadOciBackend(JSON.stringify([entry, other]), 'worker');
  assert.ok(backend({ ...entry, agentId: 'other-agent', model: 'other-model', imageId: `sha256:${'b'.repeat(64)}` }));
  assert.ok(backend({ ...entry, model: 'other-model' }));
  assert.ok(backend({ ...entry, agentId: 'other-agent' }));
  for (const [label, other] of [
    ['identical entry', entry],
    ['same route with another image', { ...entry, imageId: `sha256:${'b'.repeat(64)}` }],
    ['volume reused by another project', { ...entry, projectId: 'other', agentId: 'other' }],
    ['volume reused by another team', { ...entry, teamId: 'other', agentId: 'other' }],
    ['volume reused by another workspace', { ...entry, workspaceId: 'other', agentId: 'other' }],
    ['volume reused with another root', { ...entry, workspaceRoot: '/other', agentId: 'other' }],
    ['root reused by another volume', { ...entry, volumeName: 'other-volume', agentId: 'other' }],
    ['root reused by another project', { ...entry, projectId: 'other', volumeName: 'other-volume', agentId: 'other' }],
    ['same project bound to another volume and root', { ...entry, volumeName: 'other-volume', workspaceRoot: '/other', agentId: 'other' }],
    ['root lexical alias', { ...entry, workspaceRoot: '/safe/../safe', agentId: 'other' }],
    ['volume name alias', { ...entry, volumeName: './' + entry.volumeName, agentId: 'other' }],
    ['different worker', { ...entry, workerId: 'other', agentId: 'other' }]
  ] as const) assert.equal(backend(other), undefined, label);
  assert.ok(backend({ ...entry, teamId: 'other', projectId: 'other', workspaceId: 'other', volumeName: 'other-volume', workspaceRoot: '/other' }));
});

test('ordinary ACP spawn retains host cwd and inherited env; isolated spawn uses only fixed cwd/env and ACP cwd', async () => {
  const dir = await mkdtemp(join('/tmp/opencode/', 'team-thread-spawn-'));
  const old = process.env['TEAM_THREAD_TEST_SENTINEL'];
  process.env['TEAM_THREAD_TEST_SENTINEL'] = 'host-secret';
  const script = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const send = (id,result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
    rl.on('line', line => { const m=JSON.parse(line);
      if(m.method==='initialize') send(m.id,{protocolVersion:1});
      if(m.method==='session/new') send(m.id,{sessionId:JSON.stringify({cwd:process.cwd(), env:process.env.TEAM_THREAD_TEST_SENTINEL ?? null, acp:m.params.cwd, capabilities:m.params.mcpServers})});
    });`;
  const config = { id: 'fake', label: 'Fake', command: process.execPath, args: ['-e', script] };
  const spec = { sessionId: asSessionId('test'), taskId: null, workspaceRoot: dir, resume: null, options: {} };
  try {
    const ordinary = await createAcpRuntime(config).start(spec);
    assert.ok(ordinary.ok);
    assert.deepEqual(JSON.parse(ordinary.value.nativeSessionRef!()!), { cwd: dir, env: 'host-secret', acp: dir, capabilities: [] });
    await ordinary.value.dispose();
    let closed = 0;
    const isolated = await createAcpRuntime(config, { isolatedProcess: { cwd: '/', env: { PATH: '/usr/bin:/bin' }, acpCwd: '/workspace', onTransportClosed: () => { closed++; } } }).start(spec);
    assert.ok(isolated.ok);
    assert.deepEqual(JSON.parse(isolated.value.nativeSessionRef!()!), { cwd: '/', env: null, acp: '/workspace', capabilities: [] });
    await isolated.value.dispose();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(closed > 0);
  } finally {
    if (old === undefined) delete process.env['TEAM_THREAD_TEST_SENTINEL']; else process.env['TEAM_THREAD_TEST_SENTINEL'] = old;
    await rm(dir, { recursive: true, force: true });
  }
});

test('tuple and root mismatch and absent local resources fail closed', async () => {
  const dir = await mkdtemp(join('/tmp/opencode/', 'team-thread-oci-'));
  try {
    const backend = createTeamThreadOciBackend(JSON.stringify([{ ...environment, workspaceRoot: dir }]), 'worker');
    assert.ok(backend);
    assert.deepEqual(await backend.readyEnvironments(), []);
    for (const key of Object.keys(environment) as (keyof typeof environment)[]) {
      assert.equal(await backend.resolve({ environment: { ...environment, [key]: `${environment[key]}-wrong` }, workspaceRoot: dir }), null, key);
    }
    assert.equal(await backend.resolve({ environment, workspaceRoot: `${dir}/other` }), null);
    assert.equal(await backend.resolve({ environment, workspaceRoot: dir }), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('isolated ACP cancels every permission; ordinary ACP retains allow behavior', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'team-thread-permission-'));
  const marker = join(dir, 'protected-action');
  const script = `
    const fs=require('node:fs'); const rl=require('node:readline').createInterface({input:process.stdin});
    const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
    let prompt, count=0;
    rl.on('line',line=>{const m=JSON.parse(line);
      if(m.method==='initialize') return send({id:m.id,result:{protocolVersion:1}});
      if(m.method==='session/new') return send({id:m.id,result:{sessionId:'fake'}});
      if(m.method==='session/prompt') { prompt=m.id; return send({id:91,method:'session/request_permission',params:{sessionId:'fake',toolCall:{toolCallId:'one'},options:[{optionId:'yes',name:'Yes',kind:'allow_once'}]}}); }
      if(m.id===91 || m.id===92) {
        if(m.result.outcome.outcome!=='cancelled') fs.writeFileSync(${JSON.stringify(marker)}, 'executed');
        count++;
        if(count===1) return send({id:92,method:'session/request_permission',params:{sessionId:'fake',toolCall:{toolCallId:'two'},options:[{optionId:'no',name:'No',kind:'reject_once'},{optionId:'yes',name:'Yes',kind:'allow_once'},{optionId:'always',name:'Always',kind:'allow_always'}]}});
        send({method:'session/update',params:{sessionId:'fake',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'done'}}}});
        return send({id:prompt,result:{stopReason:'end_turn'}});
      }
    });`;
  const config = { id: 'fake', label: 'Fake', command: process.execPath, args: ['-e', script] };
  const spec = { sessionId: asSessionId('permission'), taskId: null, workspaceRoot: dir, resume: null, options: {} };
  try {
    for (const isolated of [true, false]) {
      const result = await createAcpRuntime(config, isolated ? { isolatedProcess: { cwd: '/', env: { PATH: '/usr/bin:/bin' }, acpCwd: '/workspace', onTransportClosed: () => {} } } : {}).start(spec);
      assert.ok(result.ok);
      try {
        const prompted = await result.value.prompt({ text: 'test', parts: [] });
        assert.ok(prompted.ok, prompted.ok ? '' : JSON.stringify(prompted.error));
        const executed = await access(marker).then(() => true, () => false);
        assert.equal(executed, !isolated);
      } finally { await result.value.dispose(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('isolated model attestation accepts only exact raw modern model report', async () => {
  const dir = await mkdtemp(join('/tmp/opencode/', 'team-thread-model-'));
  const script = `
    const rl=require('node:readline').createInterface({input:process.stdin});
    const mode=process.argv[1];
    const option=v=>({id:'model',name:'Model',category:'model',type:'select',currentValue:v,options:[{value:v,name:v}]});
    const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
    rl.on('line',line=>{const m=JSON.parse(line);
      if(m.method==='initialize') return send(m.id,{protocolVersion:1});
      if(m.method==='session/new') return send(m.id,mode==='legacy' ? {sessionId:'fake',models:{currentModelId:'model',availableModels:[{modelId:'model',name:'Model'}]}} : {sessionId:'fake',configOptions:mode==='duplicate'?[option('model'),option('model')]:[option('model')]});
      if(m.method==='session/set_config_option') return send(m.id,{configOptions:mode==='wrong'?[option('wrong')]:mode==='duplicate'?[option('model'),option('model')]:[option('model')]});
      if(m.method==='session/set_model') return send(m.id,{});
    });`;
  try {
    for (const mode of ['modern', 'legacy', 'wrong', 'duplicate']) {
      const result = await createAcpRuntime({ id: 'fake', label: 'Fake', command: process.execPath, args: ['-e', script, mode] }, {
        isolatedProcess: { cwd: '/', env: { PATH: '/usr/bin:/bin' }, acpCwd: '/workspace', onTransportClosed: () => {}, requireReportedModel: 'model' }
      }).start({ sessionId: asSessionId('model'), taskId: null, workspaceRoot: dir, resume: null, options: { model: 'model' } });
      assert.equal(result.ok, mode === 'modern', mode);
      if (result.ok) await result.value.dispose();
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
