import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workspaceWebTarget, workspaceWebTitle } from './workspace-web-target.ts';

test('网页标签只接收显式无凭据的公共域名链接，不猜本机或 Hub 服务', () => {
  assert.equal(workspaceWebTarget('https://example.com/path?token=secret#fragment', 'https://hub.example.com'), 'https://example.com/path?token=secret#fragment');
  for (const href of ['//example.com', '/page', 'example.com', 'javascript:alert(1)', 'https://user:pass@example.com/', 'https://\\example.com/', 'http://localhost:3000/', 'http://127.0.0.1:3000/', 'http://[::1]:3000/', 'http://192.168.1.2/', 'http://host.local/', 'https://hub.example.com/admin', 'http://hub.example.com:7878/admin']) {
    assert.equal(workspaceWebTarget(href, 'https://hub.example.com'), null, href);
  }
});

test('标题不包含路径、查询或片段', () => {
  assert.equal(workspaceWebTitle('https://example.com/path?token=secret#fragment'), 'example.com');
});
