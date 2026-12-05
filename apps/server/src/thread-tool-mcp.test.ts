import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createToolGateway, ok, restrictedChildScopes, THREAD_OPEN_TOOL_SCOPE, THREAD_OPEN_RECEIPT_TOOL_SCOPE, type Principal } from '@agent-hub/domain';
import { fakeToolGrants } from '@agent-hub/domain/testing';
import { createMcpServer } from './mcp-server.ts';
import { createThreadToolProvider } from './thread-tool-mcp.ts';

test('real MCP call uses only the trusted current execution and rechecks authorization', async () => {
  let allowed = true;
  let enabled = true;
  let actorSession = 'server-session';
  let actorAccount = 'alice';
  const actor = { kind: 'agent' as const, principal: { user: { id: 'alice' } } as Principal, sourceSessionId: 'server-session', sourceTurnId: 'turn', sourceDeliveryId: 'delivery', grantId: '' };
  const calls: unknown[] = [];
  const provider = createThreadToolProvider({
    actorFor: async ctx => allowed ? { ...actor, principal: { ...actor.principal, user: { ...actor.principal.user, id: actorAccount as never } }, sourceSessionId: actorSession, grantId: ctx.grant.id } : null,
    receiptActorFor: async (ctx, key) => key === 'key' ? { ...actor, grantId: ctx.grant.id } : null,
    open: async (who, input) => { calls.push({ who, input }); return ok({ threadId: 'new-thread' }); },
    receipt: async (_who, requestKey) => ok({ requestKey }),
    continueFirst: async (who, requestKey, source) => { calls.push({who,requestKey,source}); return ok({requestKey}); }
  });
  const gateway = createToolGateway({ now: () => 100, toolGrants: fakeToolGrants(), tokens: { issue: () => ({ token: 'token', hash: 'hash' }), hashOf: () => 'hash' }, providers: [provider], scopeCap: () => enabled ? null : [] });
  const issued = await gateway.issue({ id: 'server-session' as never, taskId: 'task' as never, workerId: 'worker' }, [THREAD_OPEN_TOOL_SCOPE,THREAD_OPEN_RECEIPT_TOOL_SCOPE], { userId: 'alice', via: 'web' });
  const server = createMcpServer(gateway, issued.grant);
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'thread-test', version: '1' });
  await client.connect(clientTransport);
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ['thread_continue_first','thread_open', 'thread_open_receipt']);
  const args = { requestKey: 'key', position: 'child', context: { kind: 'fresh' }, firstTurn: { kind: 'none' } };
  const good = await client.callTool({ name: 'thread_open', arguments: args });
  assert.equal(good.isError, undefined);
  assert.deepEqual(good.structuredContent, { threadId: 'new-thread' });
  assert.deepEqual((calls[0] as any).input.source, { kind: 'session', id: 'server-session' });
  for (const forged of [{ ...args, source: { kind: 'session', id: 'other' } }, { ...args, actor: 'alice' }, { ...args, parent: 'other' }]) {
    assert.equal((await client.callTool({ name: 'thread_open', arguments: forged })).isError, true);
  }
  assert.equal((await client.callTool({name:'thread_continue_first',arguments:{requestKey:'key',source:{kind:'session',id:'other'}}})).isError,true);
  assert.equal((await client.callTool({name:'thread_continue_first',arguments:{requestKey:'key',target:{agentId:'other'}}})).isError,true);
  assert.equal((await client.callTool({name:'thread_continue_first',arguments:{requestKey:'key'}})).isError,undefined);
  assert.deepEqual((calls[1] as any).source,{kind:'session',id:'server-session'});
  enabled = false;
  assert.equal((await client.callTool({ name: 'thread_open', arguments: args })).isError, true, 'a previously issued grant must not bypass revoked scope');
  assert.deepEqual(gateway.list((await gateway.authenticate('token'))!), [], 'disabled scope is not discoverable on a fresh request');
  enabled = true;
  actorSession = 'other';
  assert.equal((await client.callTool({ name: 'thread_open', arguments: args })).isError, true);
  actorSession = 'server-session'; actorAccount = 'other';
  assert.equal((await client.callTool({ name: 'thread_open', arguments: args })).isError, true);
  actorAccount = 'alice';
  allowed = false;
  assert.equal((await client.callTool({ name: 'thread_open', arguments: args })).isError, true);
  assert.equal((await client.callTool({ name: 'thread_continue_first', arguments: {requestKey:'key'} })).isError, true);
  assert.deepEqual((await client.callTool({ name: 'thread_open_receipt', arguments: { requestKey: 'key' } })).structuredContent, { requestKey: 'key' });
  assert.equal((await client.callTool({ name: 'thread_open_receipt', arguments: { requestKey: 'unknown' } })).isError, true);
  assert.equal(calls.length, 2);
  assert.ok(!restrictedChildScopes([THREAD_OPEN_TOOL_SCOPE]).includes(THREAD_OPEN_TOOL_SCOPE));
  assert.ok(!restrictedChildScopes([THREAD_OPEN_RECEIPT_TOOL_SCOPE]).includes(THREAD_OPEN_RECEIPT_TOOL_SCOPE));
  await client.close();
});
