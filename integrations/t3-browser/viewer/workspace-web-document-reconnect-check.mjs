// Isolated mocked Host + real viewer bundle; not a real Worker/E2E test.
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const bundle = await build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {WorkspaceWebDocument} from './apps/web/src/atoms/workspace-web-document.tsx'; import {DevelopmentLaunchScope} from './apps/web/src/atoms/development-service-launch.ts'; createRoot(document.getElementById('root')).render(React.createElement(DevelopmentLaunchScope.Provider,{value:'scope'},React.createElement(WorkspaceWebDocument,{resource:{kind:'web',source:{kind:'service',workerId:'worker',workspaceId:'workspace',serviceId:'service',name:'service',workspaceName:'workspace',workerName:'worker'}}})));`, resolveDir: process.cwd(), loader:'tsx' }, bundle:true, write:false, format:'esm', platform:'browser' });
const viewer = await readFile(new URL('./module.js', import.meta.url));
const id = '00000000-0000-4000-8000-000000000001';
const server = createServer((req,res) => {
  if (req.url === '/app.js') { res.setHeader('content-type','text/javascript'); return res.end(bundle.outputFiles[0].contents); }
  if (req.url === '/api/development-services/browser-viewer/module.js') { res.setHeader('content-type','text/javascript'); return res.end(viewer); }
  if (req.url === '/api/development-services/services/service') { res.setHeader('content-type','application/json'); return res.end(JSON.stringify({service:{id:'service',workerId:'worker',workspaceId:'workspace',openable:true,browserAvailable:true}})); }
  if (req.url === '/api/development-services/browser-tabs' && req.method === 'POST') { res.setHeader('content-type','application/json'); return res.end(JSON.stringify({tabId:id,threadId:id})); }
  if (req.url === `/api/development-services/browser-tabs/${id}` && req.method === 'DELETE') { res.statusCode=204; return res.end(); }
  res.setHeader('content-type','text/html'); res.end('<!doctype html><style>html,body,#root{height:100%;margin:0}#root{display:flex}</style><div id="root"></div><script type="module" src="/app.js"></script>');
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const browser = await chromium.launch({headless:true,executablePath:'/usr/bin/chromium'});
try {
  for (const width of [390,1280]) {
    for (const deniedCode of [4404,4401]) {
      const page = await browser.newPage({viewport:{width,height:800},hasTouch:width===390});
      await page.addInitScript(() => {
        window.sockets=[];
        const originalBitmap = window.createImageBitmap.bind(window);
        window.createImageBitmap = (...args) => window.holdDecode ? new Promise((resolve,reject) => { window.releaseDecode = () => originalBitmap(...args).then(resolve,reject); }) : originalBitmap(...args);
        class Socket extends EventTarget {
          static OPEN=1; readyState=0; binaryType=''; sent=[];
          constructor() { super(); window.sockets.push(this); }
          open() { this.readyState=1; this.dispatchEvent(new Event('open')); }
          control() { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'control',canOperate:true,controller:'you',generation:1,dialog:null})})); this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'viewport',width:800,height:600})})); }
          async frame() { const c=document.createElement('canvas');c.width=800;c.height=600;const ctx=c.getContext('2d');ctx.fillStyle='#123456';ctx.fillRect(0,0,800,600);const blob=await new Promise(resolve=>c.toBlob(resolve,'image/jpeg'));this.dispatchEvent(new MessageEvent('message',{data:await blob.arrayBuffer()})); }
          send(value) {this.sent.push(value)}
          disconnect(code=1006) {this.readyState=3;this.dispatchEvent(new CloseEvent('close',{code}));}
          close() {this.readyState=3;}
        }
        window.WebSocket=Socket;
      });
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.getByTestId('workspace-web-service-view').click();
      const status = page.getByTestId('workspace-browser-viewer').getByRole('status').first();
      await status.getByText('正在连接，等待页面画面…').waitFor();
      await page.waitForFunction(() => window.sockets.length === 1);
      await page.evaluate(() => {window.sockets[0].open();window.sockets[0].control();});
      await status.getByText('正在连接，等待页面画面…').waitFor();
      await page.evaluate(() => window.sockets[0].frame());
      await status.getByText('页面已连接').waitFor();
      const input = page.locator('textarea');
      await input.focus(); await page.keyboard.press('a');
      await page.evaluate(() => window.sockets[0].disconnect());
      await status.getByText('正在重新连接，等待新画面…').waitFor();
      await page.waitForFunction(() => window.sockets.length === 2);
      await page.evaluate(() => {window.sockets[1].open();window.sockets[1].control();});
      await status.getByText('正在重新连接，等待新画面…').waitFor();
      if (await page.evaluate(() => window.sockets[1].sent.some(s => s.includes('"key":"a"') || s.includes('"text":"a"')))) throw new Error('input was replayed');
      await page.evaluate(async () => {window.holdDecode=true; await window.sockets[1].frame();});
      await page.waitForFunction(() => typeof window.releaseDecode === 'function');
      await status.getByText('正在重新连接，等待新画面…').waitFor();
      await page.evaluate(() => window.releaseDecode());
      await status.getByText('页面已连接').waitFor();
      await page.evaluate(code => window.sockets[1].disconnect(code), deniedCode);
      await status.getByText('连接失败，请返回来源后重试或在浏览器中打开。').waitFor();
      console.log(`${width}px: initial/reconnect wait for painted frame, no input replay, ${deniedCode} failed`);
      await page.close();
    }
  }
} finally { await browser.close(); server.close(); }
