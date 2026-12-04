import { forwardRef, useEffect, useImperativeHandle, useRef, type ClipboardEvent as ReactClipboardEvent } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { markInputRule, type JSONContent } from '@tiptap/core';
import { Fragment, Slice, type Node as PmNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import Bold from '@tiptap/extension-bold';
import Italic from '@tiptap/extension-italic';
import { Placeholder } from '@tiptap/extensions';
import { docToText, plainParagraphs, textToDoc, type DocNode } from './composer-doc.ts';

/**
 * 专注对话的富文本输入框（照 t3code 的 Tiptap 输入框）：
 * 打 `**粗体**`、`*斜体*`、`` `代码` ``、`~~删除~~`、```` ``` ```` 就地渲染；存、发、恢复都还是原来那串字（见 composer-doc.ts）。
 *
 * 只换「写字的那块」：附件、`@` / `/` 菜单、快捷键、草稿、发送语义仍由 Composer 管，
 * 这里通过 handle 暴露「读字、写字、光标前的字、替换一段」几件事。
 * 粘贴一律按纯文字（贴什么是什么，和原来的 textarea 一样）；文件粘贴交给 Composer 走附件。
 */

/** 只认 `*`：`_x_` / `__x__` 写回去会变成星号，草稿就和人打的不一样了。 */
const StarBold = Bold.extend({
  addInputRules() {
    return [markInputRule({ find: /(?:^|\s)(\*\*(?!\s+\*\*)((?:[^*]+))\*\*(?!\s+\*\*))$/, type: this.type })];
  },
  addPasteRules() {
    return [];
  }
});
const StarItalic = Italic.extend({
  addInputRules() {
    return [markInputRule({ find: /(?:^|\s)(\*(?!\s+\*)((?:[^*]+))\*(?!\s+\*))$/, type: this.type })];
  },
  addPasteRules() {
    return [];
  }
});

export interface ComposerContext {
  /** 当前段落里光标前的字（硬换行算一个字符）。 */
  readonly before: string;
  /** 这一段的起点（编辑器坐标）：`before[i]` 就在 `blockStart + i`。 */
  readonly blockStart: number;
  readonly caret: number;
  /** 光标在不在第一段：`/` 命令只在整段草稿的开头才算。 */
  readonly first: boolean;
}

export interface ComposerEditorHandle {
  text(): string;
  /** 换掉整段草稿，不触发 onText（宿主自己记账）；光标落到末尾。 */
  setText(text: string, focus?: boolean): void;
  focus(): void;
  context(): ComposerContext | null;
  /** 把 [from, to) 换成纯文字 insert，光标落在插入的末尾。 */
  replace(from: number, to: number, insert: string): void;
  composing(): boolean;
}

interface Props {
  readonly initial: string;
  readonly placeholder: string;
  readonly className: string;
  readonly keyShortcuts: string;
  readonly onText: (text: string) => void;
  readonly onCaret: () => void;
  readonly onBlur: () => void;
  /** 返回 true 表示这一下键盘由 Composer 处理掉了（菜单、发送）。 */
  readonly onKeyDown: (event: KeyboardEvent) => boolean;
  /** 剪贴板里有文件：交给附件；返回 true 表示处理掉了。 */
  readonly onPasteFiles: (files: File[]) => boolean;
}

const serialize = (editor: Editor): string => docToText(editor.getJSON() as DocNode);

function plainSlice(view: EditorView, text: string): Slice | null {
  const { schema } = view.state;
  const nodes = plainParagraphs(text).map((node) => schema.nodeFromJSON(node as JSONContent));
  return nodes.length === 0 ? null : new Slice(Fragment.fromArray(nodes), 1, 1);
}

/** 多行纯文字插到光标处：代码块里保留换行，别处一行一个段落。 */
function insertPlain(view: EditorView, text: string): void {
  const { state } = view;
  const parent = state.selection.$from.parent;
  if (parent.type.spec.code || !text.includes('\n')) {
    view.dispatch(state.tr.insertText(text).scrollIntoView());
    return;
  }
  const slice = plainSlice(view, text);
  if (slice) view.dispatch(state.tr.replaceSelection(slice).scrollIntoView());
}

export const ComposerEditor = forwardRef<ComposerEditorHandle, Props>(function ComposerEditor(props, ref) {
  const latest = useRef(props);
  latest.current = props;
  const editor = useEditor({
    immediatelyRender: true,
    // 样式自己写在 styles.css（.composer-editor）：不往页面里塞 <style>。
    injectCSS: false,
    shouldRerenderOnTransaction: false,
    extensions: [
      StarterKit.configure({
        bold: false,
        italic: false,
        heading: false,
        blockquote: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
        listKeymap: false,
        horizontalRule: false,
        link: false,
        underline: false,
        trailingNode: false,
        dropcursor: false,
        codeBlock: { HTMLAttributes: { class: 'composer-code-block' } }
      }),
      StarBold,
      StarItalic,
      Placeholder.configure({ placeholder: () => latest.current.placeholder })
    ],
    content: textToDoc(props.initial) as JSONContent,
    editorProps: {
      attributes: () => ({
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': '发送消息',
        'aria-autocomplete': 'list',
        'aria-keyshortcuts': latest.current.keyShortcuts,
        'aria-placeholder': latest.current.placeholder,
        'data-model-picker-focus-fallback': '',
        'data-testid': 'composer-editor',
        spellcheck: 'false',
        class: `composer-editor ${latest.current.className}`
      }),
      handleKeyDown: (_view, event) => {
        if (event.isComposing || event.keyCode === 229) return false;
        return latest.current.onKeyDown(event);
      },
      handlePaste: (view, event) => {
        const data = event.clipboardData;
        if (!data) return false;
        const files = [...data.files];
        if (files.length > 0) return latest.current.onPasteFiles(files);
        const text = data.getData('text/plain');
        if (text === '') return false;
        insertPlain(view, text.replace(/\r\n?/g, '\n'));
        return true;
      },
      handleDrop: (_view, event) => (event.dataTransfer?.files.length ?? 0) > 0,
      handleDOMEvents: {
        // Playwright fill / 部分输入法 / 系统听写会一次插入带换行的字：按段落插，不让浏览器自己拆 DOM。
        beforeinput: (view, event) => {
          const input = event as InputEvent;
          if ((input.inputType === 'insertText' || input.inputType === 'insertReplacementText') && input.data?.includes('\n')) {
            event.preventDefault();
            insertPlain(view, input.data);
            return true;
          }
          return false;
        }
      },
      clipboardTextSerializer: (slice) => {
        const doc = { type: 'doc', content: [] as DocNode[] };
        slice.content.forEach((node: PmNode) => {
          (doc.content as DocNode[]).push(node.isTextblock ? (node.toJSON() as DocNode) : { type: 'paragraph', content: [node.toJSON() as DocNode] });
        });
        return docToText(doc);
      }
    },
    onCreate: ({ editor: created }) => {
      Object.defineProperty(created.view.dom, 'composerText', { configurable: true, value: () => serialize(created) });
    },
    onUpdate: ({ editor: updated }) => {
      latest.current.onText(serialize(updated));
    },
    onSelectionUpdate: () => latest.current.onCaret(),
    onBlur: () => latest.current.onBlur()
  });

  useImperativeHandle(ref, () => ({
    text: () => serialize(editor),
    setText: (text, focus = false) => {
      editor.commands.setContent(textToDoc(text) as JSONContent, { emitUpdate: false });
      editor.commands.setTextSelection(editor.state.doc.content.size);
      if (focus) editor.commands.focus('end', { scrollIntoView: true });
    },
    focus: () => {
      editor.commands.focus(undefined, { scrollIntoView: false });
    },
    context: () => {
      const { $from, empty } = editor.state.selection;
      if (!empty || !$from.parent.isTextblock) return null;
      return {
        before: $from.parent.textBetween(0, $from.parentOffset, undefined, '\n'),
        blockStart: $from.start(),
        caret: $from.pos,
        first: $from.index(0) === 0
      };
    },
    replace: (from, to, insert) => {
      const tr = editor.state.tr;
      if (insert === '') tr.delete(from, to);
      else tr.insertText(insert, from, to);
      editor.view.dispatch(tr.scrollIntoView());
    },
    composing: () => editor.view.composing
  }), [editor]);

  // 属性跟着宿主变（发送并新建是否可用会改 aria-keyshortcuts，large 会改字号）：空事务让编辑器重算一次。
  const attrKey = `${props.keyShortcuts}|${props.placeholder}|${props.className}`;
  useEffect(() => {
    if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false));
  }, [attrKey, editor]);

  return <EditorContent editor={editor} className="min-w-0" onPaste={(event: ReactClipboardEvent) => event.stopPropagation()} />;
});
