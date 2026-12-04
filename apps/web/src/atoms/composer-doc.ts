/**
 * 富文本输入框（Tiptap）和「草稿是一串文字」之间的换算。
 *
 * 草稿、发送、排队、失败还原、跨宿主同步都只认字符串，所以编辑器只是这串字的一种显示：
 * 打 `**粗体**`、`` `代码` ``、`~~删除~~`、`*斜体*` 会就地渲染成样式，存回去还是原来那几个符号。
 *
 * 硬约束：`docToText(textToDoc(s)) === s` 对任何 s 都成立——换会话、恢复草稿、引用一段话
 * 之后，发出去的字一个都不能变（多空格、行尾空格、空行、没配对的星号都原样）。
 * 解析只认能原样写回去的片段；拿不准就当普通字。纯函数，node:test 直接测。
 */

export interface DocMark {
  readonly type: string;
}

export interface DocNode {
  readonly type: string;
  readonly text?: string;
  readonly marks?: readonly DocMark[];
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly content?: readonly DocNode[];
}

/** 写回文字时用的分隔符；顺序就是嵌套顺序（code 永远在最里面）。 */
const DELIMITER: Readonly<Record<string, string>> = { bold: '**', italic: '*', strike: '~~', code: '`' };
const ORDER = ['bold', 'italic', 'strike', 'code'];

const FENCE_OPEN = /^```([\w+#.-]*)$/;
const FENCE_CLOSE = '```';

/** 一行里能原样写回去的样式片段。内部不许以空白开头/结尾，也不许带同一个分隔符。 */
const INLINE = /\*\*([^*\s](?:[^*]*[^*\s])?)\*\*|~~([^~\s](?:[^~]*[^~\s])?)~~|`([^`]+)`|\*([^*\s](?:[^*]*[^*\s])?)\*/g;

function inline(line: string): DocNode[] {
  const out: DocNode[] = [];
  const push = (text: string, mark: string | null) => {
    if (text === '') return;
    const last = out[out.length - 1];
    const lastMark = last?.marks?.[0]?.type ?? null;
    if (last && lastMark === mark) {
      // 相邻同样式的两段会被编辑器并成一段，写回去就少了中间那对符号：这一段只好当普通字。
      if (mark !== null) return pushPlainLiteral(text, mark);
      out[out.length - 1] = { type: 'text', text: (last.text ?? '') + text };
      return;
    }
    out.push(mark === null ? { type: 'text', text } : { type: 'text', text, marks: [{ type: mark }] });
  };
  const pushPlainLiteral = (text: string, mark: string) => {
    const d = DELIMITER[mark] ?? '';
    push(`${d}${text}${d}`, null);
  };
  let at = 0;
  INLINE.lastIndex = 0;
  for (let match = INLINE.exec(line); match; match = INLINE.exec(line)) {
    push(line.slice(at, match.index), null);
    const [, bold, strike, code, italic] = match;
    if (bold !== undefined) push(bold, 'bold');
    else if (strike !== undefined) push(strike, 'strike');
    else if (code !== undefined) push(code, 'code');
    else if (italic !== undefined) push(italic, 'italic');
    at = match.index + match[0].length;
  }
  push(line.slice(at), null);
  return out;
}

const paragraph = (line: string): DocNode => {
  const content = inline(line);
  return content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' };
};

/** 文字 → 编辑器文档。每一行一个段落；成对的 ``` 围栏（中间至少一行）变代码块。 */
export function textToDoc(text: string): DocNode {
  const lines = text.split('\n');
  const blocks: DocNode[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const open = FENCE_OPEN.exec(line);
    if (open) {
      const close = lines.indexOf(FENCE_CLOSE, index + 1);
      if (close > index + 1) {
        const code = lines.slice(index + 1, close).join('\n');
        blocks.push({
          type: 'codeBlock',
          attrs: { language: open[1] ? open[1] : null },
          ...(code !== '' ? { content: [{ type: 'text', text: code }] } : {})
        });
        index = close;
        continue;
      }
    }
    blocks.push(paragraph(line));
  }
  return { type: 'doc', content: blocks };
}

function inlineText(nodes: readonly DocNode[]): string {
  let out = '';
  let open: string[] = [];
  const close = (keep: number) => {
    while (open.length > keep) out += DELIMITER[open.pop() as string] ?? '';
  };
  for (const node of nodes) {
    if (node.type === 'hardBreak') {
      close(0);
      out += '\n';
      continue;
    }
    if (node.type !== 'text') continue;
    const wanted = ORDER.filter((name) => node.marks?.some((mark) => mark.type === name));
    let shared = 0;
    while (shared < open.length && shared < wanted.length && open[shared] === wanted[shared]) shared += 1;
    close(shared);
    for (const name of wanted.slice(shared)) {
      out += DELIMITER[name] ?? '';
      open.push(name);
    }
    out += node.text ?? '';
  }
  close(0);
  open = [];
  return out;
}

/** 编辑器文档 → 文字（发送、存草稿、复制都用它）。 */
export function docToText(doc: DocNode): string {
  const lines: string[] = [];
  for (const block of doc.content ?? []) {
    if (block.type === 'codeBlock') {
      const language = typeof block.attrs?.['language'] === 'string' ? (block.attrs['language'] as string) : '';
      const code = (block.content ?? []).map((node) => node.text ?? '').join('');
      lines.push(`\`\`\`${language}\n${code}\n\`\`\``);
      continue;
    }
    lines.push(inlineText(block.content ?? []));
  }
  return lines.join('\n');
}

/** 纯文字（粘贴、Playwright fill、输入法以外的多行插入）→ 段落；不解析样式，保持「贴什么是什么」。 */
export function plainParagraphs(text: string): DocNode[] {
  return text.split('\n').map((line) => (line === '' ? { type: 'paragraph' } : { type: 'paragraph', content: [{ type: 'text', text: line }] }));
}
