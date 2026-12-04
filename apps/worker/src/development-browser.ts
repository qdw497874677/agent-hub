import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, chmod, lstat } from 'node:fs/promises';
import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { verifyDevelopmentBrowserManifest } from './development-browser-manifest.ts';
import { createDevelopmentBrowserTarget } from './development-browser-target.ts';

const sandboxDir = join(dirname(fileURLToPath(import.meta.url)), '../../../integrations/t3-browser/sandbox');
const packagedRuntime = join(sandboxDir, '../host/runtime-c0d430bb6db317c4');
const packagedManifest = 'c0d430bb6db317c4b4f8d28642cc9b34de9a59459271f3116b317dac2bb2a3f3';
export const DEVELOPMENT_BROWSER_TAB_LIMIT = 4;
type Tab = { cleanup: () => void };

function argumentsFor(root: string, directory: string, program: string): string[] {
  return ['--unshare-user', '--uid', '1000', '--gid', '1000', '--unshare-net', '--unshare-pid', '--die-with-parent',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--dir', '/etc', '--ro-bind-try', '/etc/fonts', '/etc/fonts', '--ro-bind-try', '/etc/ssl', '/etc/ssl',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/home',
    '--ro-bind', root, '/runtime', '--dir', '/runtime-bin', '--ro-bind', process.execPath, '/runtime-bin/node',
    '--ro-bind', join(sandboxDir, 'launcher.mjs'), '/launcher.mjs',
    '--ro-bind', join(sandboxDir, program), '/entry.mjs',
    '--bind', join(directory, 'control'), '/control', '--bind', join(directory, 'bridge'), '/bridge',
    '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp', '--setenv', 'PATH', '/usr/bin',
    '--setenv', 'XDG_CACHE_HOME', '/tmp/cache', '--setenv', 'XDG_CONFIG_HOME', '/tmp/config',
    '--', '/runtime-bin/node', '/entry.mjs'];
}

function waitLine(child: ChildProcessWithoutNullStreams, timeout: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(new Error('startup timeout')), timeout);
    function finish(error?: Error, line?: string): void {
      clearTimeout(timer); lines.close(); child.off('error', failed); child.off('exit', exited); signal?.removeEventListener('abort', aborted);
      if (error) reject(error); else resolve(line!);
    }
    function failed(error: Error): void { finish(error); }
    function exited(): void { finish(new Error('sandbox exited')); }
    function aborted(): void { finish(new Error('aborted')); }
    child.once('error', failed); child.once('exit', exited);
    lines.once('line', (line) => line.length > 1024 ? finish(new Error('oversized output')) : finish(undefined, line));
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted();
  });
}

function child(root: string, dir: string, program: string): ChildProcessWithoutNullStreams {
  const result = spawn('/usr/bin/bwrap', argumentsFor(root, dir, program), { stdio: ['pipe', 'pipe', 'pipe'] });
  result.stderr.resume();
  result.on('error', () => {});
  result.stdin.on('error', () => {});
  return result;
}

async function makeDir(): Promise<string> {
  const dir = await mkdtemp('/tmp/ahb-');
  try {
    await chmod(dir, 0o700);
    await mkdir(join(dir, 'control'), { mode: 0o700 });
    await mkdir(join(dir, 'bridge'), { mode: 0o700 });
    return dir;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function selftest(root: string, program: string, signal?: AbortSignal): Promise<boolean> {
  const dir = await makeDir();
  if (signal?.aborted) { await rm(dir, { recursive: true, force: true }); return false; }
  const process = child(root, dir, program);
  try {
    const result = JSON.parse(await waitLine(process, 20_000, signal)) as { ok?: unknown };
    return result.ok === true;
  } catch { return false; }
  finally { process.kill('SIGKILL'); await rm(dir, { recursive: true, force: true }); }
}

/** Custom runtimes are trusted only when both an explicit directory and digest are supplied. */
export function developmentBrowserConfig(env: NodeJS.ProcessEnv): { root: string; digest: string } | undefined {
  if (env['HUB_T3_BROWSER'] === '0') return undefined;
  const root = env['HUB_T3_BROWSER_BUILD_DIR'];
  const digest = env['HUB_T3_BROWSER_MANIFEST_SHA256'];
  if (root === undefined && digest === undefined) return { root: packagedRuntime, digest: packagedManifest };
  if (!root || !digest) return undefined;
  return { root, digest };
}

let packagedProvision: Promise<void> | undefined;

/** Once per eligible standalone process, install only the missing pinned built-in tree. */
export function provisionPackagedDevelopmentBrowser(): Promise<void> {
  if (packagedProvision) return packagedProvision;
  packagedProvision = (async () => {
    const config = developmentBrowserConfig(process.env);
    if (!config || config.root !== packagedRuntime || process.env['HUB_T3_BROWSER_BUILD_DIR'] !== undefined || process.platform !== 'linux' || !process.getuid || process.getuid() === 0 || !process.geteuid || process.geteuid() === 0) return;
    try { await lstat(packagedRuntime); return; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
    // Fixed-destination offline installer validates the archive and never replaces a tree.
    const provision = spawn(process.execPath, [join(sandboxDir, '../host/provision.mjs')], { stdio: 'ignore' });
    await new Promise<void>((resolve) => {
      const finish = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { provision.kill('SIGKILL'); }, 30_000);
      provision.once('error', finish);
      provision.once('exit', finish);
    });
  })().catch(() => {});
  return packagedProvision;
}

/** Verify the pinned runtime and sandbox before advertising either transport. */
export async function prepareDevelopmentBrowser(signal?: AbortSignal): Promise<string | undefined> {
  const config = developmentBrowserConfig(process.env);
  if (!config || signal?.aborted || process.platform !== 'linux' || !process.getuid || process.getuid() === 0 || !process.geteuid || process.geteuid() === 0) return undefined;
  if (signal?.aborted || !await verifyDevelopmentBrowserManifest(config.root, config.digest) || signal?.aborted || !await selftest(config.root, 'selftest.mjs', signal) || !await selftest(config.root, 'host-selftest.mjs', signal) || signal?.aborted) return undefined;
  return config.root;
}

type BrowserStart = { tabId: string; threadId: string; listenerIdentity: string; port: number };
type BrowserResult = { socketPath: string; token: string };

/** The same attested, isolated runtime is used by embedded and standalone transports. */
export function createDevelopmentBrowserRuntime(root: string, notify: (tabId: string, result: BrowserResult | null) => void, notifyPublishedFailure = false) {
  const tabs = new Map<string, Tab>();
  let stopped = false;
  const stop = (): void => { stopped = true; for (const tab of tabs.values()) tab.cleanup(); tabs.clear(); };
  const close = (tabId: string): void => { tabs.get(tabId)?.cleanup(); };
  const start = ({ tabId, threadId, listenerIdentity, port }: BrowserStart): void => {
    if (stopped || !tabId || tabId.length > 256 || !threadId || threadId.length > 256 || tabs.has(tabId) || tabs.size >= DEVELOPMENT_BROWSER_TAB_LIMIT) { notify(tabId, null); return; }
    let alive = true;
    let published = false;
    let dir: string | undefined;
    let target: { close: () => void } | undefined;
    let proc: ChildProcessWithoutNullStreams | undefined;
    let server: Server | undefined;
    const sockets = new Set<Socket>();
    const cleanup = (): void => {
      if (!alive) return;
      alive = false; if (tabs.get(tabId)?.cleanup === cleanup) tabs.delete(tabId); target?.close(); proc?.kill('SIGKILL'); if (server?.listening) server.close();
      for (const socket of sockets) socket.destroy();
      if (dir) void rm(dir, { recursive: true, force: true });
    };
    const fail = (): void => { if (alive) { cleanup(); if (!published || notifyPublishedFailure) notify(tabId, null); } };
    tabs.set(tabId, { cleanup });
    void (async () => {
      try {
        dir = await makeDir();
        if (!alive || stopped) throw new Error('closed');
        target = await createDevelopmentBrowserTarget({ socketPath: join(dir, 'bridge/target.sock'), port, listenerIdentity, onInvalid: fail });
        if (!alive || stopped) { target.close(); throw new Error('closed'); }
        const token = randomBytes(32).toString('hex');
        proc = child(root, dir, 'launcher.mjs');
        proc.on('exit', fail);
        proc.stdin.write(JSON.stringify({ threadId, tabId, token }) + '\n');
        const result = JSON.parse(await waitLine(proc, 20_000)) as { ready?: unknown };
        if (result.ready !== true || !alive || stopped) throw new Error('not ready');
        const socketPath = join(dir, 'hub.sock');
        server = createServer((incoming) => {
          if (sockets.size >= 128) { incoming.destroy(); return; }
          const outgoing = createConnection(join(dir!, 'control/host.sock'));
          for (const socket of [incoming, outgoing]) { sockets.add(socket); socket.on('error', () => { incoming.destroy(); outgoing.destroy(); }); socket.on('close', () => { sockets.delete(socket); incoming.destroy(); outgoing.destroy(); }); }
          incoming.pipe(outgoing); outgoing.pipe(incoming);
        });
        await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(socketPath, resolve); });
        server.on('error', fail);
        if (!alive || stopped) { server.close(); throw new Error('closed'); }
        await chmod(socketPath, 0o600);
        if (!alive || stopped) throw new Error('closed');
        published = true;
        notify(tabId, { socketPath, token });
      } catch { if (alive) fail(); else if (dir) void rm(dir, { recursive: true, force: true }); }
    })();
  };
  return { start, close, stop };
}

/** This IPC is only attached to the embedded Worker after verification and self-tests. */
export async function startDevelopmentBrowser(workerId: string, localSecret: string): Promise<() => void> {
  if (!localSecret || !process.send) return () => {};
  const root = await prepareDevelopmentBrowser();
  if (!root || !process.connected) return () => {};
  const send = (message: object): void => { if (process.connected && process.send) process.send(message, () => {}); };
  const runtime = createDevelopmentBrowserRuntime(root, (tabId, result) => send(result ? { type: 'browser.started', tabId, ...result } : { type: 'browser.failed', tabId }));
  const onMessage = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const message = raw as Record<string, unknown>;
    if (message.type === 'browser.close' && typeof message.tabId === 'string') { runtime.close(message.tabId); return; }
    if (message.type !== 'browser.start' || typeof message.tabId !== 'string' || typeof message.threadId !== 'string' || typeof message.listenerIdentity !== 'string' || typeof message.port !== 'number') return;
    const { tabId, threadId, listenerIdentity, port } = message;
    if (Object.keys(message).some((key) => !['type', 'tabId', 'threadId', 'port', 'listenerIdentity'].includes(key))) { send({ type: 'browser.failed', tabId }); return; }
    runtime.start({ tabId, threadId, listenerIdentity, port });
  };
  process.on('message', onMessage);
  process.once('disconnect', runtime.stop);
  send({ type: 'browser.ready', workerId });
  return () => { process.off('message', onMessage); process.off('disconnect', runtime.stop); runtime.stop(); };
}
