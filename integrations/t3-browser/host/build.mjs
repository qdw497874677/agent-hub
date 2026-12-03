import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir, realpath, symlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.T3_SOURCE || !process.env.T3_REFERENCE) throw new Error('Set T3_SOURCE and T3_REFERENCE explicitly');
const source = await realpath(process.env.T3_SOURCE);
const reference = await realpath(process.env.T3_REFERENCE);
const require = createRequire(path.join(source, 'apps/server/package.json'));
const esbuild = require(path.join(source, 'node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild'));
const outdir = path.join(here, 'build');
await mkdir(outdir, { recursive: true });
const result = await esbuild.build({
  absWorkingDir: source,
  stdin: { contents: `export * as Manager from './preview/Manager.ts';\nexport * as ServerBrowser from './preview/ServerBrowser.ts';\nexport * as ServerBrowserStream from './preview/ServerBrowserStream.ts';\nexport * as ServerBrowserContexts from './preview/ServerBrowserContexts.ts';\nexport * as Broker from './mcp/PreviewAutomationBroker.ts';\nexport * as PreviewBrowser from './preview/PreviewBrowser.ts';\nexport * as DesktopChannel from './preview/DesktopBrowserChannel.ts';\nexport * as PreviewAgentActivity from './preview/PreviewAgentActivity.ts';\nexport * as ServerEnvironment from './environment/ServerEnvironment.ts';\nexport * as ServerConfig from './config.ts';\nexport * as Effect from 'effect/Effect';\nexport * as Layer from 'effect/Layer';\nexport * as Queue from 'effect/Queue';\nexport * as Scope from 'effect/Scope';\nexport * as NodeServices from '@effect/platform-node/NodeServices';\nexport * as NodeCrypto from '@effect/platform-node/NodeCrypto';`, resolveDir: path.join(source, 'apps/server/src'), sourcefile: 'preview-entry.ts', loader: 'ts' },
  plugins: [{ name: 'host-boundaries', setup(build) {
    build.onResolve({ filter: /.*/ }, args => {
      if (!args.resolveDir || !args.path.startsWith('.')) return;
      const relative = path.relative(source, path.resolve(args.resolveDir, args.path));
      if (relative === 'apps/server/src/http.ts') return { path: 'http', namespace: 'host-boundary' };
      if (relative === 'apps/server/src/environment/ServerEnvironment.ts') return { path: 'environment', namespace: 'host-boundary' };
    });
    build.onLoad({ filter: /.*/, namespace: 'host-boundary' }, args => ({ contents: args.path === 'http'
      ? `export const assetResponseHeaders = () => { throw new Error('file transfer disabled'); };`
      : `import * as Context from 'effect/Context'; import * as Layer from 'effect/Layer'; export class ServerEnvironment extends Context.Service()('t3/environment/ServerEnvironment') {} export class ServerEnvironmentIdentity extends Context.Service()('t3/environment/ServerEnvironment/ServerEnvironmentIdentity') {} export const layerIdentity = Layer.empty;`,
      resolveDir: path.join(source, 'apps/server/src'), loader: 'js' }));
    build.onLoad({ filter: /ServerBrowserContexts\.ts$/ }, async args => {
      if (path.relative(source, args.path) !== 'apps/server/src/preview/ServerBrowserContexts.ts') return;
      const original = await readFile(args.path, 'utf8');
      const lock = JSON.parse(await readFile(path.join(here, 'upstream-hashes.json'), 'utf8'));
      const name = 'apps/server/src/preview/ServerBrowserContexts.ts';
      if (createHash('sha256').update(original).digest('hex') !== lock.files[name]) throw Error('ServerBrowserContexts original hash mismatch');
      const replacements = [
        ['(executablePath) =>\n          chromium.launch({ ...options, executablePath })', `async (executablePath) =>\n          (await import('/runtime/attest-browser.mjs')).launchAttestedChromium(chromium, { ...options, executablePath })`],
        ['const context = await (await launched).newContext(options);', `const context = await (await import('/runtime/policy.mjs')).createRestrictedContext(await launched, options);`],
        ['    const directory = this.profileDirectory(profileId);', `    throw new Error('persistent profiles disabled');\n    const directory = this.profileDirectory(profileId);`],
        ['    const { chromium } = loadPlaywright();\n    // Only a same-machine desktop backend gets the browser channel', `    throw new Error('desktop attach disabled');\n    const { chromium } = loadPlaywright();\n    // Only a same-machine desktop backend gets the browser channel`],
      ];
      let contents = original;
      for (const [before, after] of replacements) {
        if (contents.split(before).length !== 2) throw Error(`Context adapter anchor must match exactly once: ${before}`);
        contents = contents.replace(before, after);
      }
      return { contents, loader: 'ts', resolveDir: path.dirname(args.path) };
    });
    build.onLoad({ filter: /ServerBrowser\.ts$/ }, async args => {
      const name = 'apps/server/src/preview/ServerBrowser.ts';
      if (path.relative(source, args.path) !== name) return;
      const original = await readFile(args.path, 'utf8');
      const lock = JSON.parse(await readFile(path.join(here, 'upstream-hashes.json'), 'utf8'));
      if (createHash('sha256').update(original).digest('hex') !== lock.files[name]) throw Error('ServerBrowser original hash mismatch');
      const replacements = [
        ['page.on("download", (download) => void saveDownload(tab, download));', 'page.on("download", (download) => void download.cancel().catch(constVoid));'],
        ['page.on("popup", (popup) => void adoptPopup(tab, popup));', 'page.on("popup", (popup) => void popup.close().catch(constVoid));'],
        ['.then(() => offerFileChooser(tab, chooser))', '.then(() => chooser.setFiles([]).catch(constVoid))'],
        ['  return ServerBrowser.of({\n    attachViewer,', `  return ServerBrowser.of({\n    privateOpenTarget: (input: { threadId: string; tabId: string }) => Effect.gen(function* () { const tab = yield* findTab(input.threadId, input.tabId); yield* Effect.tryPromise(() => navigate(tab, "http://127.0.0.1:41931/", "load", NAVIGATION_TIMEOUT_MS)); }),\n    attachViewer,`],
      ];
      let contents = original;
      for (const [before, after] of replacements) {
        if (contents.split(before).length !== 2) throw Error(`ServerBrowser adapter anchor must match exactly once: ${before}`);
        contents = contents.replace(before, after);
      }
      return { contents, loader: 'ts', resolveDir: path.dirname(args.path) };
    });
  } }],
  bundle: true, platform: 'node', format: 'esm', target: 'node26',
  outfile: path.join(outdir, 'upstream.mjs'), metafile: true,
  banner: { js: `import { createRequire as __nodeCreateRequire } from 'node:module'; const require = __nodeCreateRequire(import.meta.url);` },
  external: ['playwright-core', '/runtime/attest-browser.mjs', '/runtime/policy.mjs'], logLevel: 'warning',
});
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const upstream = {};
const dependencies = {};
for (const name of Object.keys(result.metafile.inputs).sort()) {
  if (name === 'apps/server/src/preview-entry.ts' || name === 'preview-entry.ts' || name.startsWith('<') || name.startsWith('host-boundary:')) continue;
  const absolute = path.resolve(source, name);
  let bytes;
  try { bytes = await readFile(absolute); } catch (error) { if (error.code === 'ENOENT' && name.includes('preview-entry.ts')) continue; throw error; }
  if (name.includes('node_modules/')) { dependencies[name] = digest(bytes); continue; }
  const expected = await readFile(path.join(reference, name));
  if (digest(bytes) !== digest(expected)) throw new Error(`Upstream input mismatch: ${name}`);
  upstream[name] = digest(bytes);
}
if (process.env.INIT_PIN === '1') {
  const head = (await readFile(path.join(reference, '.git/refs/heads/main'), 'utf8')).trim();
  if (head !== '0fbd32628b41e1de98f14b2ac178b50409cabc91') throw new Error('Reference is not at the specified commit');
  await writeFile(path.join(here, 'upstream-hashes.json'), JSON.stringify({ commit: head, files: upstream }, null, 2) + '\n', { flag: 'wx' });
}
const lock = JSON.parse(await readFile(path.join(here, 'upstream-hashes.json'), 'utf8'));
if (lock.commit !== '0fbd32628b41e1de98f14b2ac178b50409cabc91') throw new Error('Incorrect upstream pin');
for (const [name, hash] of Object.entries(upstream)) if (lock.files[name] !== hash) throw new Error(`Unpinned upstream input: ${name}`);
const dependencyLock = JSON.parse(await readFile(path.join(here, 'dependency-hashes.json'), 'utf8'));
if (process.env.INIT_DEPENDENCIES === '1') await writeFile(path.join(here, 'dependency-hashes.json'), JSON.stringify({ ...dependencyLock, ...dependencies }, Object.keys({ ...dependencyLock, ...dependencies }).sort(), 2) + '\n');
if (process.env.INIT_DEPENDENCIES === '1') Object.assign(dependencyLock, dependencies);
for (const [name, hash] of Object.entries(dependencies)) if (dependencyLock[name] !== hash) throw new Error(`Unpinned bundled dependency: ${name}`);
const modules = path.join(outdir, 'node_modules');
try { await symlink(path.join(source, 'apps/server/node_modules'), modules, 'dir'); }
catch (error) { if (error.code !== 'EEXIST' || await realpath(modules) !== await realpath(path.join(source, 'apps/server/node_modules'))) throw error; }
await writeFile(path.join(outdir, 'closure.json'), JSON.stringify({ upstream, dependencies, external: ['playwright-core'] }, null, 2) + '\n');
console.log(`Built upstream preview closure: ${Object.keys(upstream).length} upstream files, ${Object.keys(dependencies).length} dependency files`);
