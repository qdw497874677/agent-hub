import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * 工作日志正文按 markdown 渲染。安全性：
 * - react-markdown 默认不渲染原始 HTML（没有 rehype-raw），`<script>` 等只会显示成文本；
 * - 链接经它默认的 urlTransform 过滤（javascript: 之类被清空），且一律新窗口 + noopener noreferrer；
 * - 图片不加载（防跟踪像素 / 外链），只留替代文字。
 * 排版照 t3code 的 ChatMarkdown：标题有层级、表格只画横线、代码块是一块抬起的面。
 */
const components: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-link underline break-all">
      {children}
    </a>
  ),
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

export function LogMarkdown({ body, className }: { body: string; className?: string }) {
  return (
    <div className={`break-words ${className ?? ''}`} data-testid="log-body">
      <Markdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
        {body}
      </Markdown>
    </div>
  );
}
