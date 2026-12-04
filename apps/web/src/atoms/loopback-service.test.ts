import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loopbackWebTarget, splitBareLoopbackLinks } from './workspace-web-target.ts';
import { resolveLoopbackService } from './loopback-service-resolver.ts';

test('loopback target recognizes roots, forbids non-root and malformed addresses', () => {
  for (const href of ['http://localhost:3000', 'http://127.0.0.1:3000/', 'http://[::1]:3000/', 'http://127.1:3000']) assert.deepEqual(loopbackWebTarget(href), { port: 3000, root: true, valid: true }, href);
  for (const href of ['http://localhost:3000/path', 'http://localhost:3000/?token=private', 'http://localhost:3000/#x', 'http://localhost:3000/a/..', 'http://localhost:3000/?']) assert.equal(loopbackWebTarget(href)?.root, false, href);
  for (const href of ['ftp://localhost:3000/', 'http://u:p@localhost:3000/', 'http://localhost:99999/', '//localhost:3000', 'http://app.localhost:3000/']) assert.equal(loopbackWebTarget(href)?.valid, false, href);
  assert.equal(loopbackWebTarget('https://example.com'), null);
});

test('split merged bare loopback URLs without losing punctuation or prose', () => {
  const split = (raw: string) => splitBareLoopbackLinks(raw, raw);
  assert.deepEqual(split('http://localhost:5174，后端http://127.0.0.1:3002'), [
    { kind: 'link', value: 'http://localhost:5174' }, { kind: 'text', value: '，后端' }, { kind: 'link', value: 'http://127.0.0.1:3002' }
  ]);
  assert.deepEqual(split('http://localhost:5174，http://127.0.0.1:3002'), [
    { kind: 'link', value: 'http://localhost:5174' }, { kind: 'text', value: '，' }, { kind: 'link', value: 'http://127.0.0.1:3002' }
  ]);
  assert.deepEqual(split('http://localhost:3000，打开页面。'), [{ kind: 'link', value: 'http://localhost:3000' }, { kind: 'text', value: '，打开页面。' }]);
  const withQuery = 'http://localhost:5174/?token=secret#part，后端http://127.0.0.1:3002';
  assert.equal(split(withQuery), null);
  assert.equal(loopbackWebTarget(withQuery)?.root, false);
  const withFragment = split('http://localhost:5174，http://127.0.0.1:3002/#fragment，更多');
  assert.deepEqual(withFragment, [{ kind: 'link', value: 'http://localhost:5174' }, { kind: 'text', value: '，' }, { kind: 'link', value: 'http://127.0.0.1:3002/#fragment，更多' }]);
  assert.equal(loopbackWebTarget(withFragment![2]!.value)?.root, false);
  assert.equal(split('http://localhost:3000/?next=http://127.0.0.1:3002，文本'), null);
  assert.equal(splitBareLoopbackLinks('[页面](http://localhost:3000/路径)', 'http://localhost:3000/路径'), null);
  assert.equal(split('http://localhost:3000'), null);
  assert.equal(split('https://example.com，http://localhost:3000'), null);
  assert.deepEqual(split('http://localhost:3000，https://example.com'), [{ kind: 'link', value: 'http://localhost:3000' }, { kind: 'text', value: '，https://example.com' }]);
});

test('discovery is read-only, exact scoped, and fails closed on ambiguity or changed identity', async () => {
  const requests: string[] = [];
  let groups = [{ workspaceId: 'w', name: 'Workspace', services: [{ id: 's', port: 3000, name: 'Dev', openable: true }] }, { workspaceId: 'other', name: 'Other', services: [{ id: 'other', port: 3000, name: 'Other', openable: true }] }];
  let fresh = { id: 's', workerId: 'worker', workspaceId: 'w', port: 3000, name: 'Dev', openable: true };
  let offline = false;
  let denied = false;
  const api = {
    workers: async () => { requests.push('workers'); return { workers: [{ id: 'worker', name: 'Machine', state: offline ? 'offline' as const : 'online' as const }] }; },
    worker: async (id: string) => { requests.push(`worker:${id}`); return { state: 'ready' as const, manualAvailable: false, groups }; },
    service: async (id: string) => { requests.push(`service:${id}`); if (denied) throw new Error('403'); return { service: fresh }; }
  };
    const result = await resolveLoopbackService(api, 'worker', 'w', 3000);
    assert.ok('resource' in result);
    if ('resource' in result && result.resource.source.kind === 'service') assert.deepEqual([result.resource.source.serviceId, result.resource.source.workspaceId, result.resource.source.workerId], ['s', 'w', 'worker']);
    assert.deepEqual(requests, ['workers', 'worker:worker', 'service:s']);
    groups[0]!.services.push({ id: 's2', port: 3000, name: 'Other', openable: true });
    assert.match((await resolveLoopbackService(api, 'worker', 'w', 3000) as { error: { message: string } }).error.message, /多个同端口/);
    groups[0]!.services.pop();
    fresh = { ...fresh, workspaceId: 'other' };
    assert.match((await resolveLoopbackService(api, 'worker', 'w', 3000) as { error: { message: string } }).error.message, /身份或所属范围/);
    fresh = { ...fresh, workspaceId: 'w', openable: false };
    assert.ok('resource' in await resolveLoopbackService(api, 'worker', 'w', 3000));
    denied = true;
    assert.match((await resolveLoopbackService(api, 'worker', 'w', 3000) as { error: { message: string } }).error.message, /访问被拒绝/);
    denied = false;
    offline = true;
    assert.match((await resolveLoopbackService(api, 'worker', 'w', 3000) as { error: { message: string } }).error.message, /离线/);
});
