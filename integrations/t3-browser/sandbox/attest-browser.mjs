import { readdir, readFile } from 'node:fs/promises';

// One Host owns one Browser. The private Playwright pipe and the process tree
// must identify the same new generation before any product context is exposed.
let occupied = false;
const requiredRows = new Map([
  ['Layer 1 Sandbox', 'Namespace'],
  ['PID namespaces', 'Yes'],
  ['Network namespaces', 'Yes'],
  ['Seccomp-BPF sandbox', 'Yes'],
  ['Seccomp-BPF sandbox supports TSYNC', 'Yes'],
]);

async function processes() {
  const result = new Map();
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const [status, stat, cmdline] = await Promise.all([
        readFile(`/proc/${name}/status`, 'utf8'), readFile(`/proc/${name}/stat`, 'utf8'), readFile(`/proc/${name}/cmdline`),
      ]);
      const field = key => new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(status)?.[1];
      const tail = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      const pid = Number(name), parent = Number(field('PPid'));
      const ns = field('NSpid')?.trim().split(/\s+/).map(Number);
      if (!Number.isSafeInteger(parent) || !ns?.length || ns[0] !== pid || !/^\d+$/.test(tail[19] ?? '')) throw Error('invalid proc record');
      result.set(pid, { pid, parent, ns, start: tail[19], seccomp: field('Seccomp'), name: field('Name'), args: cmdline.toString().split('\0').filter(Boolean) });
    } catch (error) {
      // A process may legitimately disappear while scanning; a relevant missing
      // process cannot satisfy the ancestry and stability checks below.
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
  return result;
}

function ancestry(rows, pid, ancestor) {
  const chain = [];
  const seen = new Set();
  while (pid !== ancestor) {
    if (seen.has(pid)) return null;
    seen.add(pid);
    const row = rows.get(pid);
    if (!row || row.parent <= 0) return null;
    chain.push(row);
    pid = row.parent;
  }
  const root = rows.get(ancestor);
  if (!root) return null;
  chain.push(root);
  return chain;
}
const same = (a, b) => a && b && a.pid === b.pid && a.parent === b.parent && a.start === b.start && a.ns.join(',') === b.ns.join(',');
const browserChildren = rows => [...rows.values()].filter(row => row.name === 'chromium' && row.ns.length === 2 && rows.get(row.parent)?.name === 'bwrap' && ancestry(rows, row.pid, process.pid));

function verifyGeneration(first, second, info1, info2, anchor) {
  const browsers1 = browserChildren(first), browsers2 = browserChildren(second);
  if (browsers1.length !== 1 || browsers2.length !== 1 || !same(browsers1[0], browsers2[0])) throw Error('ambiguous browser generation');
  const browser = browsers1[0];
  for (const snapshot of [first, second]) {
    for (const row of snapshot.values()) {
      if (row.name === 'chromium' && ancestry(snapshot, row.pid, process.pid) && !ancestry(snapshot, row.pid, browser.pid)) throw Error('multiple browser process trees');
    }
  }
  const browserChain1 = ancestry(first, browser.pid, process.pid), browserChain2 = ancestry(second, browser.pid, process.pid);
  if (!browserChain1 || !browserChain2 || browserChain1.length !== 4 || browserChain2.length !== 4 || browserChain1[1].name !== 'bwrap' || browserChain1[2].name !== 'bwrap' || browserChain1.some((entry, i) => !same(entry, browserChain2[i])) || !browser.args.includes('--remote-debugging-pipe')) throw Error('browser ancestry mismatch');
  const types = info => info.processInfo.filter(x => x.type === 'browser');
  const b1 = types(info1), b2 = types(info2);
  if (b1.length !== 1 || b2.length !== 1 || b1[0].id !== b2[0].id || browser.ns.length !== 2 || browser.ns[1] !== b1[0].id) throw Error('browser pipe identity mismatch');
  if (anchor.browser && !same(anchor.browser, browser)) throw Error('browser generation changed');
  anchor.browser ??= browser;
  const renderers1 = info1.processInfo.filter(x => x.type === 'renderer').map(x => x.id).sort((a, b) => a - b);
  const renderers2 = info2.processInfo.filter(x => x.type === 'renderer').map(x => x.id).sort((a, b) => a - b);
  if (!renderers1.length || new Set(renderers1).size !== renderers1.length || renderers1.join(',') !== renderers2.join(',')) throw Error('unstable renderer generation');
  for (const id of renderers1) {
    const matches = [...first.values()].filter(row => row.ns.length >= 2 && row.ns[1] === id && ancestry(first, row.pid, browser.pid));
    if (matches.length !== 1) throw Error('ambiguous renderer');
    const row = matches[0], after = second.get(row.pid);
    if (row.name !== 'chromium' || row.seccomp !== '2' || !same(row, after) || after.seccomp !== '2') throw Error('renderer sandbox mismatch');
    const beforeChain = ancestry(first, row.pid, process.pid), afterChain = ancestry(second, row.pid, process.pid);
    if (!beforeChain || !afterChain || beforeChain.length !== afterChain.length || beforeChain.some((entry, i) => !same(entry, afterChain[i]))) throw Error('unstable ancestry');
  }
}

// Full independent pairs only. The browser identity is pinned even when a pair
// fails solely because a renderer was created or exited during observation.
export async function attestGeneration(browser, session, readProcesses = processes, timeoutMs = 1000) {
  const anchor = {};
  let expired = false;
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(Error('unstable renderer generation')); }, timeoutMs); });
  try {
    return await Promise.race([timeout, (async () => {
      while (!expired) {
        const info1 = await session.send('SystemInfo.getProcessInfo');
        const before = await readProcesses();
        const info2 = await session.send('SystemInfo.getProcessInfo');
        const after = await readProcesses();
        if (expired) return;
        if (!browser.isConnected()) throw Error('browser disconnected');
        try { verifyGeneration(before, after, info1, info2, anchor); return; }
        catch (error) {
          if (error?.message !== 'unstable renderer generation') throw error;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
    })()]);
  } finally { expired = true; clearTimeout(timer); }
}

export async function launchAttestedChromium(chromium, options = {}) {
  if (occupied) throw Error('browser generation already active');
  occupied = true;
  let browser, context, session;
  try {
    if (options.executablePath && options.executablePath !== '/runtime/chromium-guard') throw Error('untrusted executable');
    if (options.chromiumSandbox === false || options.ignoreDefaultArgs === true || (Array.isArray(options.ignoreDefaultArgs) && options.ignoreDefaultArgs.some(x => x === '--remote-debugging-pipe'))) throw Error('unsafe launch options');
    const initial = await processes();
    if ([...initial.values()].some(row => row.name === 'chromium' && ancestry(initial, row.pid, process.pid))) throw Error('existing browser generation');
    browser = await chromium.launch({ ...options, executablePath: '/runtime/chromium-guard', chromiumSandbox: true });
    let handedOff = false;
    browser.once('disconnected', () => { if (handedOff) occupied = false; });
    context = await browser.newContext();
    const page = await context.newPage();
    await page.goto('chrome://sandbox/');
    const rows = await page.locator('tr').evaluateAll(elements => elements.map(row => [...row.querySelectorAll(':scope > td')].map(cell => cell.textContent.trim())));
    for (const [key, value] of requiredRows) {
      const matching = rows.filter(row => row[0] === key);
      if (matching.length !== 1 || matching[0].length !== 2 || matching[0][1] !== value) throw Error('sandbox diagnostics mismatch');
    }
    // This is a browser-internal, request-free policy probe in the temporary
    // diagnostic context. Never visit the real development service here.
    let blocked = false;
    const policyPage = await context.newPage();
    try {
      try { await policyPage.goto('data:text/html,<title>policy-check</title>'); }
      catch (error) { blocked = String(error).includes('ERR_BLOCKED_BY_ADMINISTRATOR'); }
    } finally { await policyPage.close(); }
    if (!blocked) throw Error('managed navigation policy unavailable');
    session = await browser.newBrowserCDPSession();
    await attestGeneration(browser, session);
    await session.detach(); session = undefined;
    await context.close(); context = undefined;
    if (!browser.isConnected()) throw Error('browser disconnected');
    handedOff = true;
    return browser;
  } catch (error) {
    await session?.detach().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    occupied = false;
    throw error;
  }
}
