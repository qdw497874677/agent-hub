import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

test('host probe permits finite in-viewport points and strips all extra data', async () => {
  const source = await readFile(new URL('../../../integrations/t3-browser/host/host.mjs', import.meta.url), 'utf8');
  const section = source.slice(source.indexOf('const inViewport ='), source.indexOf('const safeInput ='));
  assert.ok(section.startsWith('const inViewport =') && section.includes('const probeOutput ='));
  const api = runInNewContext(`${section}\n({ probeInput, probeOutput })`) as {
    probeInput: (value: object, viewport: object | null) => unknown;
    probeOutput: (value: object, viewport: object | null) => unknown;
  };
  const view = { width: 800, height: 600 };
  assert.equal(JSON.stringify(api.probeInput({ type: 'probe', x: 0, y: 599.5, secret: 'no' }, view)), '{"type":"probe","x":0,"y":599.5}');
  assert.equal(JSON.stringify(api.probeOutput({ _tag: 'probe', x: 1, y: 2, editable: true, contents: 'no' }, view)), '{"type":"probe","x":1,"y":2,"editable":true}');
  for (const point of [{ x: -1, y: 0 }, { x: 800, y: 0 }, { x: 0, y: 600 }, { x: Infinity, y: 0 }, { x: NaN, y: 0 }, { x: '1', y: 0 }]) assert.equal(api.probeInput(point, view), null);
  assert.equal(api.probeInput({ x: 1, y: 1 }, null), null);
  assert.equal(api.probeOutput({ x: 1, y: 1, editable: 'yes' }, view), null);
  assert.match(source, /canOperate && message\?\.type === 'probe'/);
  assert.match(source, /viewer\.input\(probe\)/);
  assert.match(source, /JSON\.stringify\(probe\)/);
});
