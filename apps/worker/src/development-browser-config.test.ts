import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { developmentBrowserConfig } from './development-browser.ts';

test('browser runtime defaults, explicit trust and opt-out', () => {
  const defaults = developmentBrowserConfig({});
  assert.ok(defaults);
  assert.ok(defaults.root.endsWith('/integrations/t3-browser/host/runtime-c0d430bb6db317c4'));
  assert.equal(defaults.digest, 'c0d430bb6db317c4b4f8d28642cc9b34de9a59459271f3116b317dac2bb2a3f3');
  assert.equal(developmentBrowserConfig({ HUB_T3_BROWSER: '0', HUB_T3_BROWSER_BUILD_DIR: '/custom', HUB_T3_BROWSER_MANIFEST_SHA256: 'digest' }), undefined);
  assert.equal(developmentBrowserConfig({ HUB_T3_BROWSER_BUILD_DIR: '/custom' }), undefined);
  assert.equal(developmentBrowserConfig({ HUB_T3_BROWSER_MANIFEST_SHA256: 'digest' }), undefined);
  assert.equal(developmentBrowserConfig({ HUB_T3_BROWSER_BUILD_DIR: '', HUB_T3_BROWSER_MANIFEST_SHA256: '' }), undefined);
  assert.deepEqual(developmentBrowserConfig({ HUB_T3_BROWSER_BUILD_DIR: '/custom', HUB_T3_BROWSER_MANIFEST_SHA256: 'digest' }), { root: '/custom', digest: 'digest' });
});
