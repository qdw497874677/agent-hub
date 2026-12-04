import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, filesApi, RequestFailed, type FileContentDto } from '../shell/api.ts';
import { useAccount } from '../shell/account-context.ts';
import { resolveWorker } from '../shell/workers.tsx';
import { decodeText, filesErrorText, humanSize, parentOf } from './files-core.ts';
import { Notice } from './notice.tsx';
import { workspaceResourceKey, type WorkspaceFileResource } from './workspace-resource.ts';

type Props = { resource: WorkspaceFileResource; revealNonce: number };
type Reading =
  | { phase: 'pending' }
  | { phase: 'error'; message: string }
  | { phase: 'sensitive' }
  | { phase: 'ready'; file: FileContentDto };

const button = 'min-h-8 rounded-md px-2 text-meta hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-[44px]';
const markdownComponents: Components = {
  // File links in a document are relative to the document, not the session cwd or the Hub.
  // Until document-relative navigation is supported, only absolute HTTP(S) links are clickable.
  a: ({ href, children }) => href && /^https?:\/\//i.test(href)
    ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="break-all text-link underline">{children}</a>
    : <span>{children}</span>,
  img: ({ alt }) => <span className="text-tertiary">[图片{alt ? `：${alt}` : ''}]</span>,
  table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>
};

function errorText(error: unknown) {
  if (error instanceof RequestFailed) return filesErrorText(error.status, error.detail.message);
  return error instanceof Error ? error.message : '文件暂不可读';
}

export function WorkspaceFileDocument({ resource, revealNonce }: Props) {
  const account = useAccount();
  // navigator.onLine reflects the browser's global network heuristic, not whether
  // a private Hub is reachable. Only an actual offline event invalidates a live
  // reader; an online event mounts a fresh reader and reauthorizes it.
  const [offline, setOffline] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [accessEpoch, setAccessEpoch] = useState(0);
  useEffect(() => {
    const onOffline = () => { setAccessEpoch((n) => n + 1); setOffline(true); };
    const onOnline = () => setOffline(false);
    const onVisibility = () => {
      if (document.hidden) setAccessEpoch((n) => n + 1);
      setVisible(!document.hidden);
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  const scope = JSON.stringify([account?.id, account?.role, account?.clusterAdmin, workspaceResourceKey(resource), accessEpoch]);
  return (
    <section aria-label={`文件：${resource.path}`} data-testid="workspace-file-document" className="flex h-full min-h-0 min-w-0 flex-col bg-panel">
      <header className="flex shrink-0 items-baseline gap-3 border-b border-hair px-4 py-2">
        <h2 className="min-w-0 flex-1 truncate font-mono text-sub font-medium text-primary" title={resource.path}>{resource.path}</h2>
        <span className="shrink-0 text-meta text-tertiary">只读</span>
      </header>
      {!account || !visible || offline ? <Problem message={account ? '页面不可见或网络已断开，已停止读取文件' : '请先登录再查看文件'} />
        : <AuthorizedDocument key={scope} resource={resource} revealNonce={revealNonce} scope={scope} />}
    </section>
  );
}

function Problem({ message }: { message: string }) {
  return <p role="status" data-testid="files-error" className="p-4 text-sub text-rust">{message}</p>;
}

function AuthorizedDocument({ resource, revealNonce, scope }: Props & { scope: string }) {
  const { sessionId, workspaceId, member } = resource;
  // TanStack Query's default network mode also consults navigator.onLine and
  // can indefinitely pause requests to a reachable private Hub.
  const workers = useQuery({ queryKey: ['document-workers', scope], queryFn: api.workers, networkMode: 'always', retry: false, gcTime: 0, refetchOnMount: 'always', refetchInterval: 5000 });
  // Only metadata enters the query cache. Recheck permissions even when a live file is idle:
  // the file SSE authorizes its subscription but does not push subsequent ACL changes.
  const context = useQuery({
    queryKey: ['files', sessionId, 'document-access', scope],
    queryFn: async () => {
      const [source, session] = await Promise.all([filesApi.context(sessionId, member), api.session(sessionId)]);
      if (!source.root || source.sessionId !== sessionId || session.id !== sessionId ||
        (source.group
          ? member === null || member !== workspaceId || source.member !== member || !source.group.members.some((item) => item.workspaceId === member && item.state === 'ready')
          : member !== null || session.workspaceId !== workspaceId)) throw new Error('文件的来源工作目录已变更，请从文件列表重新打开');
      return { root: source.root, workerId: source.workerId };
    },
    staleTime: 0, gcTime: 0, retry: false, networkMode: 'always', refetchOnMount: 'always', refetchOnWindowFocus: 'always', refetchInterval: 5000
  });
  if (context.isError) return <Problem message={errorText(context.error)} />;
  if (workers.isError) return <Problem message="无法确认机器状态" />;
  if (!context.data || !context.isFetchedAfterMount || !workers.data || !workers.isFetchedAfterMount) return <p role="status" className="p-4 text-meta text-tertiary">正在确认文件来源…</p>;
  const worker = resolveWorker(workers.data, context.data.workerId);
  if (!worker || worker.state !== 'online') return <Problem message="机器离线或不可见，无法读取文件" />;
  // An offline -> online transition, new source, or explicit reveal starts a new read.
  // In particular it cannot inherit a previous sensitive-file confirmation.
  return <LiveFile key={JSON.stringify([context.data.root, worker.workerId, revealNonce, resource.line])} resource={resource} />;
}

function LiveFile({ resource: { sessionId, member, path, line } }: { resource: WorkspaceFileResource }) {
  const markdown = /\.(?:md|markdown|mdown)$/i.test(path);
  const [preview, setPreview] = useState(markdown && line === null);
  const [reading, setReading] = useState<Reading>({ phase: 'pending' });
  const confirmRead = useRef<(() => void) | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // The response lives only in this reader. A late success must not undo a reset,
    // failed authorization, or the user's cancellation.
    let generation = 0;
    let disposed = false;
    let stream: EventSource | null = null;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    const read = async (confirmed = false) => {
      const mine = ++generation;
      setReading({ phase: 'pending' });
      try {
        const file = await filesApi.read(sessionId, path, confirmed, member);
        if (disposed || generation !== mine) return;
        if (file.path !== path) throw new Error('返回的文件与请求不一致');
        setReading({ phase: 'ready', file });
      } catch (error) {
        if (disposed || generation !== mine) return;
        if (!confirmed && error instanceof RequestFailed && error.status === 400 && error.detail.message.includes('敏感文件')) {
          setReading({ phase: 'sensitive' });
        } else setReading({ phase: 'error', message: errorText(error) });
      }
    };
    confirmRead.current = () => {
      if (window.confirm(`「${path}」可能含密钥或凭据。确定要打开吗？（会记入审计）`)) void read(true);
      else {
        generation++;
        setReading({ phase: 'sensitive' });
      }
    };
    const disconnect = (message: string) => {
      generation++;
      setReading({ phase: 'error', message });
    };
    const connect = () => {
      // Watch the containing directory so an atomic replacement of the file is seen too.
      stream = new EventSource(filesApi.eventsUrl(sessionId, [parentOf(path)], member));
      stream.addEventListener('ready', () => { if (!disposed) void read(); });
      stream.addEventListener('changed', (event) => {
        if (disposed) return;
        const notice = JSON.parse((event as MessageEvent<string>).data) as { paths: string[]; reset?: boolean };
        if (notice.reset) disconnect('机器连接已中断，正在重新连接…');
        else if (notice.paths.includes(path)) void read();
      });
      stream.addEventListener('error', () => {
        if (disposed) return;
        disconnect('文件连接已中断，正在重新连接…');
        if (stream?.readyState === EventSource.CLOSED) {
          stream.close();
          reconnect = setTimeout(connect, 3000);
        }
      });
    };
    if (typeof EventSource !== 'undefined') connect();
    else void read();
    return () => {
      disposed = true;
      confirmRead.current = null;
      clearTimeout(reconnect);
      stream?.close();
    };
  }, [sessionId, member, path, attempt]);

  const file = reading.phase === 'ready' ? reading.file : null;
  const text = useMemo(() => file && !file.binary ? decodeText(file.data) : null, [file]);
  if (reading.phase === 'pending') return <p role="status" className="p-4 text-meta text-tertiary">读取中…</p>;
  if (reading.phase === 'error') return <div><Problem message={reading.message} /><button type="button" className={`${button} ml-2 text-link`} onClick={() => setAttempt((n) => n + 1)}>重试</button></div>;
  if (reading.phase === 'sensitive') return (
    <div className="space-y-2 p-4">
      <p className="text-sub text-secondary">此文件可能含密钥或凭据。确认后才会读取，并记入审计。</p>
      <button type="button" className={`${button} border border-hair text-primary`} onClick={() => confirmRead.current?.()}>打开敏感文件</button>
    </div>
  );
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hair px-4 py-1 text-meta text-tertiary">
        <span className="mr-auto font-mono">{humanSize(reading.file.size)}{line !== null && !preview ? ` · 行 ${line}` : ''}</span>
        {markdown && text !== null ? (
          <div role="group" aria-label="Markdown 显示方式" className="inline-flex gap-1">
            <button type="button" className={`${button} ${preview ? 'bg-selected text-primary' : ''}`} aria-pressed={preview} onClick={() => setPreview(true)}>预览</button>
            <button type="button" className={`${button} ${!preview ? 'bg-selected text-primary' : ''}`} aria-pressed={!preview} onClick={() => setPreview(false)}>源码</button>
          </div>
        ) : null}
      </div>
      {reading.file.truncated ? <Notice tone="warning" className="px-4 pt-2">文件超过 1 MB，只显示前 1 MB</Notice> : null}
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {text === null ? <p className="p-4 text-sub text-tertiary">二进制文件，不支持文本预览</p>
          : preview ? (
            <article data-testid="file-content" className="mx-auto max-w-[78ch] break-words px-4 py-3 text-sub leading-relaxed text-primary md:px-6 [&_blockquote]:border-l-2 [&_blockquote]:border-hair [&_blockquote]:pl-3 [&_h1]:my-3 [&_h1]:text-xl [&_h1]:font-semibold [&_h2]:my-3 [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:font-semibold [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-surface-2 [&_pre]:p-3 [&_td]:border-b [&_td]:border-hair [&_td]:p-2 [&_th]:p-2 [&_ul]:list-disc [&_ul]:pl-5">
              <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents} skipHtml>{text}</Markdown>
            </article>
          ) : <RawFile text={text} line={line} />}
      </div>
    </>
  );
}

function RawFile({ text, line }: { text: string; line: number | null }) {
  const target = useRef<HTMLSpanElement>(null);
  // One highlighted span, not a DOM node for each line of a 1 MB log.
  const at = useMemo(() => {
    if (line === null || !Number.isSafeInteger(line) || line < 1) return null;
    let start = 0;
    for (let n = 1; n < line; n++) {
      const end = text.indexOf('\n', start);
      if (end < 0) return null;
      start = end + 1;
    }
    const end = text.indexOf('\n', start);
    return { start, end: end < 0 ? text.length : end };
  }, [text, line]);
  useLayoutEffect(() => { target.current?.scrollIntoView({ block: 'center', inline: 'nearest' }); }, [at]);
  return (
    <>
      {line !== null && !at ? <p role="status" className="px-4 pt-2 text-meta text-tertiary">预览范围内没有第 {line} 行</p> : null}
      <pre data-testid="file-content" className="w-max min-w-full whitespace-pre p-4 font-mono text-sub leading-relaxed text-secondary">
        {at === null ? text : <>{text.slice(0, at.start)}<span ref={target} data-target-line={line} className="line inline-block min-w-[1ch] bg-warning/20 text-primary">{text.slice(at.start, at.end)}</span>{text.slice(at.end)}</>}
      </pre>
    </>
  );
}
