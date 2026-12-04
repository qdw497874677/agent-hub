/** Only explicit, public-looking web links may become workspace resources. */
export function workspaceWebTarget(href: string | undefined, hubOrigin?: string): string | null {
  if (!href || !/^https?:\/\/[^/\\\s?#]+/i.test(href) || /[\u0000-\u0020\\]/.test(href)) return null;
  try {
    const url = new URL(href);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    // IP literals, single-label names and local/private namespaces are not service identities.
    if (!host.includes('.') || host.includes(':') || /^[\d.]+$/.test(host) || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(host)) return null;
    if (hubOrigin && host === new URL(hubOrigin).hostname.toLowerCase().replace(/\.$/, '')) return null;
    return url.href;
  } catch { return null; }
}

export function workspaceWebTitle(href: string): string {
  try { return new URL(href).hostname; } catch { return '网页'; }
}

/** Classify loopback separately from public links, even when it cannot be opened. */
export function loopbackWebTarget(href: string | undefined): { port: number; root: boolean; valid: boolean } | null {
  if (!href || !/^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(href)) return null;
  const protocolRelative = href.startsWith('//');
  try {
    const url = new URL(protocolRelative ? `http:${href}` : href);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (host !== 'localhost' && !host.endsWith('.localhost') && host !== '[::1]' && !/^127(?:\.\d{1,3}){3}$/.test(host)) return null;
    const tail = href.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, '');
    return { port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), root: tail === '' || tail === '/', valid: !protocolRelative && !host.endsWith('.localhost') && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !/[\u0000-\u0020\\]/.test(href) };
  } catch {
    // Invalid ports and other malformed authorities must not become native links.
    return /^(?:[a-z][a-z\d+.-]*:)?\/\/(?:[^/?#@]*@)?(?:[\w.-]*localhost\.?|127(?:\.\d{1,3}){3}|\[::1\])(?=[:/?#]|$)/i.test(href)
      ? { port: 0, root: false, valid: false } : null;
  }
}

/** Split only a GFM bare loopback autolink; retain all intervening prose. */
export function splitBareLoopbackLinks(raw: string, href: string | undefined): Array<{ kind: 'link' | 'text'; value: string }> | null {
  if (!href || !/^https?:\/\//i.test(raw)) return null;
  const punctuation = /[，。！？；：（）【】、「」《》]/u;
  const firstBoundary = raw.search(punctuation);
  if (firstBoundary < 0 || !loopbackWebTarget(raw.slice(0, firstBoundary))) return null;
  // A full-width character can itself belong to a query or fragment. Never
  // shorten one and accidentally change the target the user selected.
  if (/[?#]/.test(raw.slice(0, firstBoundary))) return null;
  const parts: Array<{ kind: 'link' | 'text'; value: string }> = [];
  const urls = /https?:\/\/[^\s，。！？；：（）【】、「」《》]+/giu;
  let last = 0;
  for (const match of raw.matchAll(urls)) {
    const start = match.index;
    // A URL-looking substring inside an earlier query or fragment is not a new target.
    if (start < last || !loopbackWebTarget(match[0])) continue;
    if (start > 0 && !punctuation.test(raw.slice(last, start))) continue;
    if (start > last) parts.push({ kind: 'text', value: raw.slice(last, start) });
    const end = start + match[0].length;
    const value = /[?#]/.test(match[0]) ? raw.slice(start) : match[0];
    parts.push({ kind: 'link', value });
    last = start + value.length;
    if (last > end) break;
  }
  if (last < raw.length) parts.push({ kind: 'text', value: raw.slice(last) });
  return parts;
}
