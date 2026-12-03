import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Principal } from '@agent-hub/domain';
import { createDevelopmentBrowserBridge } from './development-browser-bridge.ts';
import { installDevelopmentBrowserRoutes } from './development-browser-routes.ts';

const actor = { user: { id: 'alice', disabledAt: null, deletedAt: null, emailVerifiedAt: 1 } } as Principal;
test('browser routes enforce local origin, login and CSRF; serve only fixed module', async () => {
  const port = { viewerModule: 'fixed viewer', available: () => true, start: async () => ({ connect: () => { throw new Error('unused'); }, close() {} }) };
  const authenticate = async (token: string) => token === 'good' ? actor : null;
  const bridge = createDevelopmentBrowserBridge({ port, directory: { selectOpen: async () => null }, authenticate, hubPort: 7878 });
  const app = new Hono(); installDevelopmentBrowserRoutes(app, bridge, { port, authenticate, hubPort: 7878 });
  const headers = { host: '127.0.0.1:7878', origin: 'http://127.0.0.1:7878', cookie: 'hub_login=good; hub_csrf=csrf', 'x-hub-csrf': 'csrf', 'content-type': 'application/json' };
  try {
    const module = await app.request('http://127.0.0.1:7878/api/development-services/browser-viewer/module.js', { headers });
    assert.equal(module.status, 200); assert.equal(await module.text(), 'fixed viewer');
    assert.equal((await app.request('http://127.0.0.1:7878/api/development-services/browser-viewer/module.js', { headers: { ...headers, cookie: '' } })).status, 404);
    const post = (h: Record<string, string>, body = '{"serviceId":"s"}') => app.request('http://127.0.0.1:7878/api/development-services/browser-tabs', { method: 'POST', headers: h, body });
    assert.equal((await post({ ...headers, origin: 'http://evil.test' })).status, 404);
    assert.equal((await post({ ...headers, 'x-hub-csrf': 'wrong' })).status, 404);
    assert.equal((await post(headers, '{"serviceId":"s","url":"http://evil"}')).status, 400);
    assert.equal((await post(headers)).status, 404);
  } finally { bridge.close(); }
});

test('service advertises the browser independently of external proxy, only for an authorized local selection', async () => {
  const { installDevelopmentServicesRoutes } = await import('./development-services-routes.ts');
  const selected = { id: 's', name: 'dev', port: 1234, workerId: 'w', workspaceId: 'ws', root: '/r', cwd: '/r', listenerIdentity: 'listener', openable: false, browserOpenable: true };
  let enabled = true;
  const directory = { service: async () => selected } as unknown as import('./development-services-routes.ts').DevelopmentServicesRoutes['directory'];
  const app = new Hono();
  installDevelopmentServicesRoutes(app, { directory, preview: null, hubPort: 7878, browser: { available: () => enabled } }, () => actor);
  const get = async (headers: Record<string, string>) => {
    const response = await app.request('http://127.0.0.1:7878/api/development-services/services/s', { headers });
    return (await response.json() as { service: { browserAvailable?: boolean; openable: boolean } }).service;
  };
  assert.equal((await get({ host: '127.0.0.1:7878' })).browserAvailable, true);
  assert.equal((await get({ host: '127.0.0.1:7878' })).openable, false);
  assert.equal((await get({ host: '127.0.0.1:7878', origin: 'http://evil.test' })).browserAvailable, undefined);
  assert.equal((await get({ host: 'remote:7878' })).browserAvailable, undefined);
  assert.equal((await get({ host: '127.0.0.1:7878', 'x-forwarded-host': 'evil.test' })).browserAvailable, undefined);
  enabled = false;
  assert.equal((await get({ host: '127.0.0.1:7878' })).browserAvailable, undefined);
  enabled = true;
  selected.browserOpenable = false;
  assert.equal((await get({ host: '127.0.0.1:7878' })).browserAvailable, undefined);
});
