import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { useFileLinks } from './file-links.tsx';
import { markdownWorkspaceFileTarget } from './workspace-file-target.ts';
import { useOpenWorkspaceResource } from './workspace-resource-context.ts';
import { loopbackWebTarget, splitBareLoopbackLinks, workspaceWebTarget } from './workspace-web-target.ts';
import { useLoopbackService } from './loopback-service-context.ts';

function LoopbackLink({ href, children }: { href: string; children: ReactNode }) {
  const resolve = useLoopbackService();
  const [state, setState] = useState<{ message: string; retry: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const target = loopbackWebTarget(href)!;
  async function open() {
    if (busy) return;
    resolve?.cancel();
    if (!target.valid) { setState({ message: '此回环地址的协议或格式不支持。', retry: false }); return; }
    if (!target.root) { setState({ message: '当前仅支持打开开发服务根地址，不支持路径、查询或片段。', retry: false }); return; }
    if (!resolve) { setState({ message: '当前会话没有可确认的机器和工作目录，无法打开开发服务。', retry: false }); return; }
    setBusy(true); setState(null);
    try { setState(await resolve.resolve(target.port)); } finally { setBusy(false); }
  }
  return <span><button type="button" className="text-link underline break-all text-left" onClick={() => void open()} disabled={busy}>{children}</button>{busy ? <span role="status" className="ml-1 text-meta text-secondary">正在查找开发服务…</span> : state ? <span role="status" className="ml-1 text-meta text-secondary">{state.message}{state.retry ? <button type="button" className="ml-1 min-h-[44px] text-link underline" onClick={() => void open()}>重试</button> : null}</span> : null}</span>;
}

/**
 * 工作日志正文按 markdown 渲染。安全性：
 * - react-markdown 默认不渲染原始 HTML（没有 rehype-raw），`<script>` 等只会显示成文本；
 * - 链接经默认 urlTransform 过滤；宿主按来源打开文件或网页标签，原生外开保留 noopener noreferrer；
 * - 图片不加载（防跟踪像素 / 外链），只留替代文字。
 * 排版照 t3code 的 ChatMarkdown：标题有层级、表格只画横线、代码块是一块抬起的面。
 */
const components: Components = {
  h1: ({ children }) => <p className="mt-4 mb-2 text-[1.25em] font-semibold leading-snug">{children}</p>,
  h2: ({ children }) => <p className="mt-4 mb-1.5 text-[1.125em] font-semibold leading-snug">{children}</p>,
  h3: ({ children }) => <p className="mt-2 font-semibold">{children}</p>,
  h4: ({ children }) => <p className="mt-2 font-semibold">{children}</p>,
  p: ({ children }) => <p className="my-1.5">{children}</p>,
  ul: ({ children }) => <ul className="my-1 list-disc pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="my-1 list-decimal pl-5">{children}</ol>,
  li: ({ children }) => <li className="my-0.5">{children}</li>,
  blockquote: ({ children }) => <blockquote className="my-1 border-l-2 border-current/30 pl-3 opacity-80">{children}</blockquote>,
  code: ({ children, className }) =>
    className ? (
      <code className={className}>{children}</code>
    ) : (
      <code className="rounded-[5px] bg-fg/[0.08] px-[5px] py-px font-mono text-[0.86em]">{children}</code>
    ),
  pre: ({ children }) => <pre className="my-3 overflow-x-auto rounded-[var(--radius-control)] border border-hair bg-surface-2 px-4 py-3 font-mono text-[0.86em] leading-relaxed">{children}</pre>,
  table: ({ children }) => <div className="my-2 overflow-x-auto"><table className="min-w-full border-collapse text-left">{children}</table></div>,
  th: ({ children }) => <th className="border-b border-current/15 px-2 py-2 font-semibold first:pl-0">{children}</th>,
  td: ({ children }) => <td className="border-b border-current/15 px-2 py-2 first:pl-0">{children}</td>,
  img: ({ alt }) => <span className="opacity-70">[图片{alt ? `：${alt}` : ''}]</span>
};

/**
 * 聊天气泡里的 markdown：段落默认带 `my-1`，气泡里首尾两段要贴边，否则气泡上下忽高忽低。
 * 群里自己的气泡和成员的草稿气泡共用这一份，别各写一套。
 */
export const BUBBLE_MD = 'text-chat text-primary [&>*:first-child]:mt-0 [&>*:last-child]:mb-0';

const MarkdownBodyContext = createContext('');

const Link: NonNullable<Components['a']> = ({ href, children, node }) => {
  const body = useContext(MarkdownBodyContext);
  const openResource = useOpenWorkspaceResource();
  const fileLinks = useFileLinks();
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  const raw = start !== undefined && end !== undefined ? body.slice(start, end) : '';
  const parts = splitBareLoopbackLinks(raw, href);
  if (parts) return <>{parts.map((part, index) => part.kind === 'link' ? <LoopbackLink key={index} href={part.value}>{part.value}</LoopbackLink> : part.value)}</>;
  if (loopbackWebTarget(href) && href) return <LoopbackLink href={href}>{children}</LoopbackLink>;
  const file = href && fileLinks?.openDocument ? markdownWorkspaceFileTarget(href) : null;
  // GFM can synthesize http:// for bare www text; only explicit URLs qualify.
  const explicit = href && raw.includes(href);
  const web = openResource && explicit ? workspaceWebTarget(href, typeof window === 'undefined' ? undefined : window.location.origin) : null;
  if (file && fileLinks?.openDocument) return <button type="button" className="text-link underline break-all text-left" onClick={() => fileLinks.openDocument?.(file)}>{children}</button>;
  if (web && openResource) return <><a href={web} target="_blank" rel="noopener noreferrer nofollow" className="text-link underline break-all" onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); openResource({ kind: 'web', source: { kind: 'link', href: web } }); }}>{children}</a><a href={web} target="_blank" rel="noopener noreferrer nofollow" aria-label="在浏览器中打开链接" title="在浏览器中打开" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-link">↗</a></>;
  return <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-link underline break-all">{children}</a>;
};
const linkComponents: Components = { ...components, a: Link };

export function LogMarkdown({ body, className }: { body: string; className?: string }) {
  return (
    <div className={`break-words ${className ?? ''}`} data-testid="log-body">
      <MarkdownBodyContext.Provider value={body}><Markdown remarkPlugins={[remarkGfm]} components={linkComponents} skipHtml>
        {body}
      </Markdown></MarkdownBodyContext.Provider>
    </div>
  );
}
