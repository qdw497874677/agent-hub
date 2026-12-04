import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, chmod } from 'node:fs/promises';
import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { verifyDevelopmentBrowserManifest } from './development-browser-manifest.ts';
import { createDevelopmentBrowserTarget } from './development-browser-target.ts';

const sandboxDir = join(dirname(fileURLToPath(import.meta.url)), '../../../integrations/t3-browser/sandbox');
const packagedRuntime = join(sandboxDir, '../host/runtime');
const packagedManifest = '6a5e18c64053271c0a1443cd62c8d9c00b81605d462bb3eb8a651da249e5a1ab';
const limit = 4;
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

function waitLine(child: ChildProcessWithoutNullStreams, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(new Error('startup timeout')), timeout);
    function finish(error?: Error, line?: string): void {
      clearTimeout(timer); lines.close(); child.off('error', failed); child.off('exit', exited);
      if (error) reject(error); else resolve(line!);
    }
    function failed(error: Error): void { finish(error); }
    function exited(): void { finish(new Error('sandbox exited')); }
    child.once('error', failed); child.once('exit', exited);
    lines.once('line', (line) => line.length > 1024 ? finish(new Error('oversized output')) : finish(undefined, line));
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

async function selftest(root: string, program: string): Promise<boolean> {
  const dir = await makeDir();
  const process = child(root, dir, program);
  try {
    const result = JSON.parse(await waitLine(process, 20_000)) as { ok?: unknown };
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

/** This IPC is only attached to the embedded Worker after verification and self-tests. */
export async function startDevelopmentBrowser(workerId: string, localSecret: string): Promise<() => void> {
  const config = developmentBrowserConfig(process.env);
  if (!config || !localSecret || !process.send || process.platform !== 'linux' || !process.getuid || process.getuid() === 0 || !process.geteuid || process.geteuid() === 0) return () => {};
  const { root, digest } = config;
  if (!await verifyDevelopmentBrowserManifest(root, digest) || !await selftest(root, 'selftest.mjs') || !await selftest(root, 'host-selftest.mjs') || !process.connected) return () => {};
  const tabs = new Map<string, Tab>();
  let stopped = false;
  const send = (message: object): void => { if (process.connected && process.send) process.send(message, () => {}); };
  const stop = (): void => { stopped = true; for (const tab of tabs.values()) tab.cleanup(); tabs.clear(); };
  const onMessage = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const message = raw as Record<string, unknown>;
    if (message.type === 'browser.close' && typeof message.tabId === 'string') { tabs.get(message.tabId)?.cleanup(); return; }
    if (message.type !== 'browser.start' || typeof message.tabId !== 'string' || typeof message.threadId !== 'string' || typeof message.listenerIdentity !== 'string' || typeof message.port !== 'number') return;
    const { tabId, threadId, listenerIdentity, port } = message;
    if (Object.keys(message).some((key) => !['type', 'tabId', 'threadId', 'port', 'listenerIdentity'].includes(key)) || !tabId || tabId.length > 256 || !threadId || threadId.length > 256 || tabs.has(tabId) || tabs.size >= limit) { send({ type: 'browser.failed', tabId }); return; }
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
    const fail = (): void => { if (alive) { if (!published) send({ type: 'browser.failed', tabId }); cleanup(); } };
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
        await chmod(socketPath, 0o600);
        if (!alive || stopped) throw new Error('closed');
        published = true;
        send({ type: 'browser.started', tabId, socketPath, token });
      } catch { if (alive) { send({ type: 'browser.failed', tabId }); cleanup(); } else if (dir) void rm(dir, { recursive: true, force: true }); }
    })();
  };
  process.on('message', onMessage);
  process.once('disconnect', stop);
  send({ type: 'browser.ready', workerId });
  return () => { process.off('message', onMessage); process.off('disconnect', stop); stop(); };
}
