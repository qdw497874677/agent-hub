import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatRoute, parseRoute, type Route } from './route.ts';

test('空 hash 表示「没指定」，交给调用方决定（记住的上次项目 / 首页）', () => {
  assert.equal(parseRoute(''), null);
  assert.equal(parseRoute('#/'), null);
});

test('各种路由 format → parse 往返一致', () => {
  const routes: Route[] = [
    { page: 'home' },
    { page: 'settings', target: null },
    { page: 'settings', target: { scope: 'personal', section: 'display' } },
    { page: 'settings', target: { scope: 'project', id: 'p 中文/1', section: 'cleanup' } },
    { page: 'settings', target: { scope: 'team', id: 't1', section: 'default-models' } },
    { page: 'settings', target: { scope: 'providers' } },
    { page: 'admin', tab: 'users' },
    { page: 'assets', tab: 'mine', reviewId: null },
    { page: 'assets', tab: 'pending', reviewId: 's1' },
    { page: 'project', projectId: 'p1', view: 'canvas', sessionId: null },
    { page: 'project', projectId: 'p1', view: 'list', sessionId: 's9' },
    { page: 'project', projectId: 'p 中文', view: 'focus', sessionId: 's/1' },
    { page: 'project', projectId: 'p 中文', view: 'focus', sessionId: 's/1', target: 'messages' },
    { page: 'project', projectId: 'p1', view: 'focus', sessionId: 's1', target: 'timeline' },
    { page: 'project', projectId: 'p 中文', view: 'focus', sessionId: null, draftTaskId: 't/1' },
    { page: 'observe', source: null, id: null },
    { page: 'observe', source: 'connector', id: 'run/1' },
    { page: 'machines', workerId: null, tab: null },
    { page: 'machines', workerId: 'w1', tab: null },
    { page: 'machines', workerId: 'w 中文', tab: 'settings' }
  ];
  for (const route of routes) {
    const hash = formatRoute(route);
    assert.deepEqual(parseRoute(hash), route);
  }
});

test('设置深链缺少上下文或分区不识别时回到可用入口，损坏的编码不让页面崩溃', () => {
  assert.deepEqual(parseRoute('#/settings/personal/unknown'), { page: 'settings', target: null });
  assert.deepEqual(parseRoute('#/settings/project/p1/unknown'), { page: 'settings', target: { scope: 'project', id: 'p1', section: 'general' } });
  assert.deepEqual(parseRoute('#/settings/project/%GG'), { page: 'home' });
});

test('不认识的视图回退列表；没有会话的 focus 也回退列表', () => {
  assert.deepEqual(parseRoute('#/p/p1/zzz'), { page: 'project', projectId: 'p1', view: 'list', sessionId: null });
  assert.deepEqual(parseRoute('#/p/p1/focus'), { page: 'project', projectId: 'p1', view: 'list', sessionId: null });
  assert.deepEqual(parseRoute('#/whatever'), { page: 'home' });
});

test('后台：#/admin 默认概览，不认识的分页也回概览', () => {
  assert.deepEqual(parseRoute('#/admin'), { page: 'admin', tab: 'overview' });
  assert.deepEqual(parseRoute('#/admin/zzz'), { page: 'admin', tab: 'overview' });
  assert.deepEqual(parseRoute('#/admin/audit'), { page: 'admin', tab: 'audit' });
});

test('可观测：列表和一条链', () => {
  assert.deepEqual(parseRoute('#/observe'), { page: 'observe', source: null, id: null });
  assert.deepEqual(parseRoute('#/observe/connector/run-1'), { page: 'observe', source: 'connector', id: 'run-1' });
});

test('bot 页：#/bots[/<项目>]，/new 不算项目之外的段', () => {
  assert.deepEqual(parseRoute('#/bots'), { page: 'bots', projectId: null });
  assert.deepEqual(parseRoute('#/bots/p1/new'), { page: 'bots', projectId: 'p1', section: 'new' });
  assert.deepEqual(parseRoute('#/bots/p1/member/b%20x/settings'), { page: 'bots', projectId: 'p1', memberId: 'b x', section: 'settings' });
  assert.equal(formatRoute({ page: 'bots', projectId: 'p1', memberId: 'b x', section: 'settings' }), '#/bots/p1/member/b%20x/settings');
  assert.deepEqual(parseRoute('#/bots/p1/member/b%20x/work'), { page: 'bots', projectId: 'p1', memberId: 'b x', section: 'work' });
  assert.equal(formatRoute({ page: 'bots', projectId: 'p1', memberId: 'b x', section: 'work' }), '#/bots/p1/member/b%20x/work');
  assert.equal(formatRoute({ page: 'bots', projectId: 'p 1' }), '#/bots/p%201');
  assert.equal(formatRoute({ page: 'bots', projectId: null }), '#/bots');
});

test('机器：#/machines 是列表，/<id> 是那一台，页签可选；不认识的页签回落到上次的', () => {
  assert.deepEqual(parseRoute('#/machines'), { page: 'machines', workerId: null, tab: null });
  assert.deepEqual(parseRoute('#/machines/w1'), { page: 'machines', workerId: 'w1', tab: null });
  assert.deepEqual(parseRoute('#/machines/w1/agent'), { page: 'machines', workerId: 'w1', tab: 'agent' });
  assert.deepEqual(parseRoute('#/machines/w1/zzz'), { page: 'machines', workerId: 'w1', tab: null });
  assert.equal(formatRoute({ page: 'machines', workerId: null, tab: null }), '#/machines');
  // 老地址还能解析（App 里换成新家，门禁之前）
  assert.deepEqual(parseRoute('#/admin/workers'), { page: 'admin', tab: 'workers' });
});
