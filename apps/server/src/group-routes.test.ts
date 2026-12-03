import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { GroupChat, Subject } from '@agent-hub/domain';
import { installGroupRoutes } from './group-routes.ts';

test('group post and receipt routes preserve legacy shape and map validation and access errors', async () => {
  const calls: unknown[][] = [];
  let denied = false;
  const post = { id: 'p1', body: 'hello', reactions: [] };
  const groups = {
    post: async (...args: unknown[]) => {
      calls.push(args);
      if (denied) return { ok: false, error: { code: 'forbidden', message: 'denied' } };
      if (args[2] === 'different') return { ok: false, error: { code: 'conflict', message: 'conflict' } };
      return { ok: true, value: post };
    },
    postReceipt: async (...args: unknown[]) => {
      calls.push(args);
      if (args[2] === 'bad!') return { ok: false, error: { code: 'invalid', message: 'clientMessageId 格式不对' } };
      if (args[2] === 'unavailable') return { ok: false, error: { code: 'unavailable', message: 'unavailable' } };
      return denied ? { ok: false, error: { code: 'forbidden', message: 'denied' } } : { ok: true, value: { postId: args[2] === 'known' ? 'p1' : null } };
    }
  } as unknown as GroupChat;
  const subject = { user: { id: 'alice', role: 'member', teamId: 'team', clusterAdmin: false, disabledAt: null, deletedAt: null } } as Subject;
  let authenticated = true;
  const app = new Hono();
  installGroupRoutes(app, { groups }, () => authenticated ? subject : null);
  const send = (body: unknown) => app.request('/api/groups/g/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const legacy = await send({ body: 'hello' });
  assert.equal(legacy.status, 201);
  assert.deepEqual(await legacy.json(), post);
  assert.equal(calls.at(-1)?.[3], undefined);
  const first = await send({ body: 'hello', clientMessageId: 'known' });
  const replay = await send({ body: 'hello', clientMessageId: 'known' });
  assert.equal(first.status, 201);
  assert.equal(replay.status, 201);
  assert.deepEqual(await replay.json(), post);
  assert.equal(calls.at(-1)?.[3], 'known');
  assert.equal((await send({ body: 'different', clientMessageId: 'known' })).status, 409);
  for (const clientMessageId of ['x'.repeat(129), 'a/b', 123, '']) {
    const response = await send({ body: 'hello', clientMessageId });
    assert.equal(response.status, 400);
    assert.match((await response.json() as { error: { message: string } }).error.message, /clientMessageId/);
  }
  const badBody = await send({ body: '' });
  assert.equal(badBody.status, 400);
  assert.match((await badBody.json() as { error: { message: string } }).error.message, /body/);
  const known = await app.request('/api/groups/g/post-receipts/known');
  assert.equal(known.status, 200);
  assert.equal(known.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await known.json(), { postId: 'p1' });
  const unknown = await app.request('/api/groups/g/post-receipts/unknown');
  assert.equal(unknown.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await unknown.json(), { postId: null });
  for (const [key, status] of [['bad!', 400], ['unavailable', 503]] as const) {
    const response = await app.request(`/api/groups/g/post-receipts/${key}`);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  denied = true;
  const forbidden = await app.request('/api/groups/g/post-receipts/known');
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get('cache-control'), 'no-store');
  assert.equal((await send({ body: 'hello', clientMessageId: 'known' })).status, 403);
  authenticated = false;
  const anonymous = await app.request('/api/groups/g/post-receipts/known');
  assert.equal(anonymous.status, 403);
  assert.equal(anonymous.headers.get('cache-control'), 'no-store');
});
