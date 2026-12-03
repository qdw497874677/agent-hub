import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docToText, plainParagraphs, textToDoc } from './composer-doc.ts';

const samples = [
  '', ' ', '\n', '\n\n\n', 'a  b', 'trailing   ', '  lead', '多行\n\n\n中间空行',
  '**粗体**', '**a****b**', '***x***', '*a **b** c*', '**x***y', 'a * b * c', '** x**', '`code` and `more`',
  '~~del~~', '~~~~', '``', '****', '原来的草稿\n\n> **第一行**\n> \n> `第二行`\n',
  '```\ncode\n```', '```js\nconst a = 1;\n\n```', '```\n```', '```\n```\n```', '```\n\n```', '```py\nunclosed',
  'please-write:b.txt=two', '@src/a.ts 看看', '/compact', 'x\r\ny', '`a**b**`', '**`a`**', 'a**b**c', '*', '**', '_x_ __y__'
];

test('任何文字经过编辑器再写回去一个字不变', () => {
  for (const sample of samples) assert.equal(docToText(textToDoc(sample)), sample, JSON.stringify(sample));
});

test('随机文字往返不变', () => {
  const alphabet = ['*', '**', '`', '~', '~~', ' ', '\n', 'a', '中', '```', '```js', '>', '_'];
  let seed = 7;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  for (let round = 0; round < 3000; round += 1) {
    let text = '';
    const length = next() % 14;
    for (let index = 0; index < length; index += 1) text += alphabet[next() % alphabet.length];
    assert.equal(docToText(textToDoc(text)), text, JSON.stringify(text));
  }
});

test('成对的符号渲染成样式', () => {
  assert.deepEqual(textToDoc('a **b** `c`').content?.[0], {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'a ' },
      { type: 'text', text: 'b', marks: [{ type: 'bold' }] },
      { type: 'text', text: ' ' },
      { type: 'text', text: 'c', marks: [{ type: 'code' }] }
    ]
  });
  assert.equal(textToDoc('```ts\nx\n```').content?.[0]?.type, 'codeBlock');
});

test('输入时叠出来的样式写成合法的嵌套符号', () => {
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'text', text: 'a', marks: [{ type: 'bold' }] },
    { type: 'text', text: 'b', marks: [{ type: 'bold' }, { type: 'italic' }] },
    { type: 'text', text: 'c' }
  ] }, { type: 'paragraph', content: [{ type: 'text', text: 'x' }, { type: 'hardBreak' }, { type: 'text', text: 'y' }] }] };
  assert.equal(docToText(doc), '**a*b***c\nx\ny');
});

test('纯文字按行变段落', () => {
  assert.deepEqual(plainParagraphs('a\n\nb'), [
    { type: 'paragraph', content: [{ type: 'text', text: 'a' }] },
    { type: 'paragraph' },
    { type: 'paragraph', content: [{ type: 'text', text: 'b' }] }
  ]);
});
