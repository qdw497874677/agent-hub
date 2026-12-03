// Run only inside the same outer bwrap as the Worker selftest, with empty
// /control and /bridge. Uses real Chromium and real Unix socket listeners.
import { chromium } from '/runtime/node_modules/playwright-core/index.mjs';
import { launchAttestedChromium } from '/runtime/attest-browser.mjs';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { unlink, writeFile } from 'node:fs/promises';

const servers = [];
async function marker(path) {
  const server = createServer(socket => socket.destroy());
  servers.push(server);
  server.listen(path);
  await once(server, 'listening');
}
async function rejects(label, f) {
  let returned;
  try { returned = await f(); } catch { console.log(`${label}: rejected`); return; }
  await returned?.close();
  throw Error(`${label}: unexpectedly accepted`);
}
let browser;
try {
  await rejects('missing markers', () => launchAttestedChromium(chromium, { headless: true }));
  await marker('/control/host.sock');
  await writeFile('/bridge/target.sock', 'not a socket');
  await rejects('non-socket marker', () => launchAttestedChromium(chromium, { headless: true }));
  await unlink('/bridge/target.sock');
  await marker('/bridge/target.sock');
  const site = createHttpServer((_request, response) => response.end('<title>attested</title>'));
  servers.push(site);
  site.listen(41931, '127.0.0.1');
  await once(site, 'listening');
  await rejects('unsafe argument', () => launchAttestedChromium(chromium, { headless: true, args: ['--no-sandbox'] }));
  await rejects('unsafe sandbox option', () => launchAttestedChromium(chromium, { chromiumSandbox: false }));
  // An existing browser has the same trusted guard but is not this generation.
  browser = await chromium.launch({ executablePath: '/runtime/chromium-guard', chromiumSandbox: true, headless: true });
  await rejects('existing generation', () => launchAttestedChromium(chromium, { headless: true }));
  await browser.close(); browser = undefined;
  browser = await launchAttestedChromium(chromium, { headless: true });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:41931/');
  if (await page.title() !== 'attested') throw Error('wrong title');
  await rejects('concurrent generation', () => launchAttestedChromium(chromium, { headless: true }));
  console.log('attested generation: passed');
} finally {
  await browser?.close();
  for (const server of servers) server.close();
}
