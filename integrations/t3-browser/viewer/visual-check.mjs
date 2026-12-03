// Isolated renderer smoke only: fake WebSocket data is not a Worker/E2E test.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
const js = await readFile(new URL('./module.js', import.meta.url));
const server = createServer((req,res) => { if (req.url === '/module.js') { res.setHeader('content-type','text/javascript'); res.end(js); } else { res.setHeader('content-type','text/html'); res.end('<!doctype html><style>html,body,#root{height:100%;margin:0}#root{display:flex}</style><div id="root"></div>'); }});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium' });
try {
  for (const width of [390,1280]) {
    const page = await browser.newPage({viewport:{width,height:800}, hasTouch: width === 390});
    const requests = [];
    page.on('request', request => requests.push(request.url()));
    await page.addInitScript(() => {
      window.sentInputs = [];
      window.clipboardWrites = 0;
      Object.defineProperty(navigator, 'clipboard', {value: {writeText: () => { window.clipboardWrites++; return Promise.resolve(); }}});
      class Socket extends EventTarget {
        static OPEN=1; readyState=1; binaryType='';
        constructor() { super(); setTimeout(async () => {
          this.dispatchEvent(new Event('open'));
          this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({type:'control',canOperate:true,controller:'you',generation:1,dialog:null})}));
          this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({type:'viewport',width:800,height:600})}));
          for (const message of [
            {type:'clipboard',text:'secret'},
            {type:'download',id:'d',fileName:'x',sizeBytes:1},
            {type:'fileChooser',id:'f',multiple:false,accept:''},
            {type:'popup',tabId:'popup'},
            {type:'selectMenu',id:'m',options:[],selectedIndex:0,x:0,y:0,width:100,height:20},
            {type:'control',canOperate:true,controller:'you',generation:1,dialog:{type:'prompt',message:'Do not show'}}
          ]) this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify(message)}));
          const canvas=document.createElement('canvas');canvas.width=800;canvas.height=600;
          const ctx=canvas.getContext('2d');ctx.fillStyle='#f1f5f9';ctx.fillRect(0,0,800,600);ctx.fillStyle='#172b43';ctx.font='bold 42px sans-serif';ctx.fillText('Isolated test page',45,80);ctx.font='24px sans-serif';ctx.fillText('Fake frame — not a Worker connection',45,130);
          const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg'));this.dispatchEvent(new MessageEvent('message',{data:await blob.arrayBuffer()}));
        },30); }
        send(value) {window.sentInputs.push(value)} close() {this.readyState=3;}
      }
      window.WebSocket=Socket;
    });
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.evaluate(async () => {const {mount}=await import('/module.js');const id='00000000-0000-4000-8000-000000000001';const path=`/api/development-services/browser-tabs/${id}/stream`;mount(document.querySelector('#root'),{tabId:id,threadId:id,httpBase:location.origin+path,wsBase:`ws://${location.host}${path}`,onFirstFrame:()=>document.body.dataset.frame='yes'});});
    await page.waitForFunction(()=>document.body.dataset.frame==='yes');
    const input = page.locator('#root').locator('textarea');
    await input.focus();
    await page.keyboard.press('Control+c');
    await page.keyboard.press('Control+v');
    await page.keyboard.press('Shift+Delete');
    await page.evaluate(() => {
      const shadow = document.querySelector('#root > div').shadowRoot;
      const input = shadow.querySelector('textarea');
      input.value = 'pasted secret';
      input.dispatchEvent(new InputEvent('input', {bubbles:true,inputType:'insertFromPaste'}));
    });
    const result = await page.evaluate(() => ({writes:window.clipboardWrites, sent:window.sentInputs, text:document.querySelector('#root > div').shadowRoot.textContent, embedded:document.querySelector('#root > div').shadowRoot.querySelector('embed,input[type=file],select')}));
    if (result.writes || result.embedded || result.text.includes('Do not show') || result.sent.some(s => /"key":"[cv]"|"key":"Delete"|pasted secret/.test(s)) || requests.some(url => !url.endsWith('/') && !url.endsWith('/module.js'))) throw new Error(`Unsupported action escaped: ${JSON.stringify({result,requests})}`);
    await page.screenshot({path:`/tmp/opencode/t3-viewer-${width}.png`});
    console.log(`${width}px: fake frame painted; unsupported actions blocked; screenshot /tmp/opencode/t3-viewer-${width}.png`);
    await page.close();
  }
} finally { await browser.close(); server.close(); }
