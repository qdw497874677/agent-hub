/** Parse an explicit Markdown destination relative to the source working directory.
 * Reject ambiguous URL encoding, query strings and unsupported fragments rather than guessing.
 */
export function markdownWorkspaceFileTarget(href: string): { path: string; line: number | null } | null {
  if (!href || href !== href.trim() || /[\u0000-\u001f\u007f\\%?]/.test(href) || href.startsWith('/') || href.startsWith('~')) return null;
  // A bare name followed by :digits can be an opaque URI scheme. A dotted
  // filename is the useful, unambiguous-enough exception for line links.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[^/:#]+\.[^/:#]+:[0-9]+$/.test(href)) return null;
  const match = /^(.*?)(?:#L([0-9]+)|:([0-9]+))?$/.exec(href);
  if (!match) return null;
  const raw = match[1] ?? '';
  if (!raw || /[#:]/.test(raw) || /(?:^|\/)\.{1,2}$/.test(raw)) return null;
  const number = match[2] ?? match[3];
  const line = number === undefined ? null : Number(number);
  if (line !== null && (!Number.isSafeInteger(line) || line < 1)) return null;
  const parts: string[] = [];
  for (const part of raw.split('/')) {
    if (part === '') return null;
    if (part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  const path = parts.join('/');
  return parts.length && path.length <= 4096 && !parts.includes('.git') ? { path, line } : null;
}
