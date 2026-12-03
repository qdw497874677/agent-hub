import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { developmentBrowserConfig } from './development-browser.ts';

test('browser runtime defaults, explicit trust and opt-out', () => {
  const defaults = developmentBrowserConfig({});
  assert.ok(defaults);
  assert.ok(defaults.root.endsWith('/integrations/t3-browser/host/runtime'));
  assert.equal(defaults.digest, '6a5e18c64053271c0a1443cd62c8d9c00b81605d462bb3eb8a651da249e5a1ab');
  assert.equal(developmentBrowserConfig({ HUB_T3_BROWSER: '0', HUB_T3_BROWSER_BUILD_DIR: '/custom', HUB_T3_BROWSER_MANIFEST_SHA256: 'digest' }), undefined);
  assert.equal(developmentBrowserConfig({ HUB_T3_BROWSER_BUILD_DIR: '/custom' }), undefined);
  assert.equal(developmentBrowserConfig({ HUB_T3_BROWSER_MANIFEST_SHA256: 'digest' }), undefined);
  assert.equal(developmentBrowserConfig({ HUB_T3_BROWSER_BUILD_DIR: '', HUB_T3_BROWSER_MANIFEST_SHA256: '' }), undefined);
  assert.deepEqual(developmentBrowserConfig({ HUB_T3_BROWSER_BUILD_DIR: '/custom', HUB_T3_BROWSER_MANIFEST_SHA256: 'digest' }), { root: '/custom', digest: 'digest' });
});
