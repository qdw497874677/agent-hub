#!/usr/bin/env node
// Controlled app-server for the real Codex adapter. The sole MCP credential and
// endpoint come from the runtime's thread/start config, never from the test.
import readline from 'node:readline';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const dir = process.env.THREAD_AGENT_FIXTURE_DIR;
const threadId = `fake-${process.pid}`;
let config, seq = 0;
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const mark = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
const gate = async name => { while (!existsSync(join(dir, name))) await new Promise(resolve => setTimeout(resolve, 20)); };
const end = turnId => notify('turn/completed', { threadId, turn: { id: turnId, items: [], status: 'completed' } });

async function runSource(turnId) {
  await gate('invoke'); // Test waits for persisted runtimeStartedAt first.
  const server = config?.mcp_servers?.['agent-hub'];
  if (!server) throw new Error('runtime did not supply an authenticated HTTP MCP relay');
  const client = new Client({ name: 'codex-fixture', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.http_headers } }));
    const listed = await client.listTools();
    const args = { requestKey: process.env.THREAD_AGENT_KEY, position: 'child', context: { kind: 'fresh' }, firstTurn: { kind: 'send', text: process.env.THREAD_AGENT_TASK } };
    const first = await client.callTool({ name: 'thread_open', arguments: args });
    const retry = await client.callTool({ name: 'thread_open', arguments: args });
    mark('opened.json', { names: listed.tools.map(tool => tool.name), first, retry });
    await gate('read-disabled');
    const receipt = await client.callTool({ name: 'thread_open_receipt', arguments: { requestKey: args.requestKey } });
    const denied = await client.callTool({ name: 'thread_open', arguments: { ...args, requestKey: `${args.requestKey}-disabled` } });
    mark('read.json', { receipt, denied });
  } finally { await client.close(); }
  end(turnId);
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = msg;
  if (method === 'initialize') return reply(id, { userAgent: 'thread-agent-fixture' });
  if (method === 'thread/start' || method === 'thread/resume') {
    config = params.config;
    return reply(id, { thread: { id: threadId, createdAt: Date.now(), updatedAt: Date.now(), turns: [] }, model: params.model ?? 'gpt-5.1-codex', modelProvider: 'openai', cwd: params.cwd, approvalPolicy: params.approvalPolicy, approvalsReviewer: 'user', sandbox: params.sandbox });
  }
  if (method === 'turn/start') {
    const turnId = `turn-${++seq}`, text = String(params.input?.[0]?.text ?? '');
    appendFileSync(join(dir, 'native-prompts.jsonl'), `${JSON.stringify({ pid: process.pid, threadId, text })}\n`);
    reply(id, { turn: { id: turnId, items: [], status: 'inProgress' } });
    setImmediate(() => {
      notify('turn/started', { threadId, turn: { id: turnId, items: [], status: 'inProgress' } });
      if (text === process.env.THREAD_AGENT_SOURCE) void runSource(turnId).catch(error => { mark('error.json', { message: String(error?.message ?? error).replace(/Bearer\s+\S+/g, 'Bearer [redacted]') }); end(turnId); });
      else end(turnId);
    });
    return;
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unsupported fixture method' } });
});
lines.on('close', () => process.exit(0));
