import { chromium } from '/runtime/node_modules/playwright-core/index.mjs';
import { launchAttestedChromium } from '/runtime/attest-browser.mjs';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';

const markers = [];
let browser;
try {
  for (const path of ['/control/host.sock', '/bridge/target.sock']) {
    const server = createServer(socket => socket.destroy());
    markers.push(server);
    server.listen(path);
    await once(server, 'listening');
  }
  const site = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<title>ah-isolation-check</title>');
  });
  markers.push(site);
  site.listen(41931, '127.0.0.1');
  await once(site, 'listening');
  browser = await launchAttestedChromium(chromium, { headless: true });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:41931/');
  if (await page.title() !== 'ah-isolation-check') throw new Error('chromium failed');
  process.stdout.write('{"ok":true}\n');
} finally {
  await browser?.close();
  for (const server of markers) server.close();
}
