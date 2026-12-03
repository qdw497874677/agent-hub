import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { markdownWorkspaceFileTarget as parse } from './workspace-file-target.ts';

test('accepts relative files and optional line numbers', () => {
  assert.deepEqual(parse('src/main.ts#L42'), { path: 'src/main.ts', line: 42 });
  assert.deepEqual(parse('./docs/guide.md:17'), { path: 'docs/guide.md', line: 17 });
  assert.deepEqual(parse('README.md:17'), { path: 'README.md', line: 17 });
  assert.deepEqual(parse('dir/../read me.md'), { path: 'read me.md', line: null });
});

test('rejects ambiguous destinations and paths escaping the workspace', () => {
  for (const value of ['', '#L2', 'https://example.com/a', 'http:42', 'data:12', '//example.com/a', '/etc/passwd', '../a', 'a/../../b', 'a/.', 'a/..', 'a?x=1', 'a%2fb', 'a%2e%2e/b', 'a#section', 'a#L0', 'a:0', 'a:9007199254740992', 'a#L2:3', 'a//b', 'a/', 'a\\b', '~/a', ' a', 'a\0b', 'C:/a']) {
    assert.equal(parse(value), null, value);
  }
  assert.equal(parse('.git/config'), null);
  assert.equal(parse('x'.repeat(4097)), null);
});
