import { createRoot } from 'react-dom/client';
import { ServerBrowserSurface } from './ServerBrowserSurface.tsx';
import css from './viewer.css?inline';

export interface MountOptions {
  threadId: string;
  tabId: string;
  wsBase: string;
  httpBase: string;
  onFirstFrame?: () => void;
  onDisconnected?: () => void;
  onAccessRefused?: () => void;
}

// The host constructs the bases; independently reject anything other than this tab's same-origin route.
export function mount(element: HTMLElement, options: MountOptions): () => void {
  const path = `/api/development-services/browser-tabs/${encodeURIComponent(options.tabId)}/stream`;
  const http = new URL(options.httpBase, location.origin);
  const ws = new URL(options.wsBase, location.origin);
  if (http.origin !== location.origin || http.pathname !== path || http.search || http.hash ||
      ws.host !== location.host || ws.protocol !== (location.protocol === 'https:' ? 'wss:' : 'ws:') ||
      ws.pathname !== path || ws.search || ws.hash) throw new Error('Invalid browser stream location');
  const host = document.createElement('div');
  host.style.cssText = 'display:block;min-height:0;flex:1;width:100%;height:100%';
  element.append(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = css;
  shadow.append(style);
  const target = document.createElement('div');
  target.style.cssText = 'height:100%;min-height:0';
  shadow.append(target);
  const root = createRoot(target);
  const access = { httpBase: http.href.replace(/\/$/, ''), wsBase: ws.href.replace(/\/$/, ''), query: {}, credentials: true };
  root.render(<ServerBrowserSurface access={access} onAccessRefused={options.onAccessRefused ?? (() => {})} threadId={options.threadId} tabId={options.tabId} visible className="h-full" onFirstFrame={options.onFirstFrame} onDisconnected={options.onDisconnected}/>);
  return () => { root.unmount(); host.remove(); };
}
