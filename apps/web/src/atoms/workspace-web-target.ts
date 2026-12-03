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
