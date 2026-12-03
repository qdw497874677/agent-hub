import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.T3_SOURCE || !path.isAbsolute(process.env.T3_SOURCE)) {
  throw new Error('T3_SOURCE must be an absolute path to the installed T3 source tree');
}
export default {
  root: process.env.T3_SOURCE,
  cacheDir: path.join(here, 'build/vite-cache'),
  test: { include: ['apps/server/src/preview/{Manager,SessionControl,ServerBrowserStream}.test.ts'], maxWorkers: 1 },
};
