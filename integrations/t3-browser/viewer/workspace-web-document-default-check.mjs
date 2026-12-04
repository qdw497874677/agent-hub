// Run from the repository root: TMPDIR=/dev/shm node integrations/t3-browser/viewer/workspace-web-document-default-check.mjs
// This focused browser fixture deliberately uses StrictMode and mocked service capabilities.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';

const root = process.cwd();
const entry = `import React, {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {WorkspaceWebDocument} from '${root}/apps/web/src/atoms/workspace-web-document.tsx';
import {DevelopmentLaunchScope} from '${root}/apps/web/src/atoms/development-service-launch.ts';
const root=createRoot(document.getElementById('root'));
const service={kind:'web',source:{kind:'service',serviceId:'svc',workerId:'worker',workspaceId:'ws',name:'Service',workerName:'Worker',workspaceName:'Workspace'}};
window.renderCase=(kind)=>root.render(<StrictMode><DevelopmentLaunchScope.Provider value="scope">{kind==='service'?<WorkspaceWebDocument resource={service}/>:kind==='link'?<WorkspaceWebDocument resource={{kind:'web',source:{kind:'link',href:'https://example.com'}}}/>:null}</DevelopmentLaunchScope.Provider></StrictMode>);`;

test('selected embedded-only service opens once, back and rechecks do not reopen it', async () => {
  const bundle = await build({ stdin: { contents: entry, resolveDir: root, loader: 'tsx' }, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage();
    let posts = 0, deletes = 0;
    let holdPost = false, releasePost;
    let service = { id: 'svc', workerId: 'worker', workspaceId: 'ws', openable: false, browserAvailable: true };
    await page.route('http://viewer.test/**', async (route) => {
      const path = new URL(route.request().url()).pathname, method = route.request().method();
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (path.includes('/services/')) return route.fulfill({ json: { service } });
      if (path.endsWith('/browser-tabs') && method === 'POST') { posts++; if (holdPost) await new Promise(resolve => { releasePost = resolve; }); return route.fulfill({ json: { tabId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', threadId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' } }); }
      if (path.includes('/browser-tabs/') && method === 'DELETE') { deletes++; return route.fulfill({ status: 204 }); }
      if (path.endsWith('/module.js')) return route.fulfill({ contentType: 'text/javascript', body: 'export function mount(el,opts){el.textContent="fixture frame";opts.onFirstFrame();return ()=>{}}' });
      return route.fulfill({ status: 404 });
    });
    await page.goto('http://viewer.test/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => window.renderCase('service'));
    await page.getByText('fixture frame').waitFor();
    assert.equal(posts, 1, 'StrictMode creates one tab');
    await page.getByTestId('workspace-browser-back').click();
    await page.getByTestId('workspace-web-service-view').waitFor();
    assert.equal(await page.getByTestId('workspace-web-service-open').isDisabled(), true);
    await page.getByText('可在工作区连接服务；暂不支持在浏览器中打开。').waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.getByText('服务身份已确认；页面响应未检查。').waitFor();
    assert.equal(posts, 1, 'online recheck does not reopen');
    await page.getByTestId('workspace-web-service-view').click();
    await page.getByText('fixture frame').waitFor();
    assert.equal(posts, 2, 'explicit reopen creates one tab');
    await page.evaluate(() => window.renderCase('link'));
    await page.getByTestId('workspace-web-link-open').waitFor();
    service = { ...service, workerId: 'wrong' };
    await page.evaluate(() => window.renderCase('service'));
    await page.getByText('服务不可用或暂不支持打开。').waitFor();
    assert.equal(posts, 2, 'identity mismatch never creates a tab');
    assert.equal(deletes, 2);
    await page.evaluate(() => window.renderCase('link'));
    await page.getByTestId('workspace-web-link-open').waitFor();
    service = { ...service, workerId: 'worker' };
    holdPost = true;
    await page.evaluate(() => window.renderCase('service'));
    await page.waitForRequest(request => request.url().endsWith('/browser-tabs') && request.method() === 'POST');
    await page.evaluate(() => window.renderCase('link'));
    await page.getByTestId('workspace-web-link-open').waitFor();
    releasePost();
    await page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().includes('/browser-tabs/'));
    assert.equal(posts, 3);
    assert.equal(deletes, 3, 'late creation is deleted after unmount');
    holdPost = false;
    service = { ...service, browserAvailable: false, openable: true };
    await page.evaluate(() => window.renderCase('service'));
    await page.getByText('服务身份已确认；页面响应未检查。').waitFor();
    assert.equal(await page.getByTestId('workspace-web-service-open').isEnabled(), true);
    assert.equal(await page.getByTestId('workspace-browser-viewer').count(), 0);
    assert.equal(posts, 3, 'external-only service does not create a browser tab');
  } finally { await browser.close(); }
});
