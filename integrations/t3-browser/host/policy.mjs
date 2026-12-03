// Private host policy, installed before the first page is created. This is an
// additional restriction, not a substitute for the outer network namespace.
let origin;
export function configureTargetOrigin(value) {
  const url = URL.parse(value);
  if (origin || !url || url.origin !== value || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) throw Error('invalid or repeated preview origin');
  origin = value;
}

export async function createRestrictedContext(browser, options) {
  if (!origin) throw Error('preview origin unavailable');
  const context = await browser.newContext({ ...options, serviceWorkers: 'block', acceptDownloads: false });
  try {
    // Only the first page is a viewer tab; popup requests are denied even if
    // they race the asynchronous popup close event.
    const primary = () => context.pages()[0];
    await context.route('**/*', async route => {
      const request = route.request();
      let page;
      try { page = request.frame().page(); } catch { return route.abort('blockedbyclient'); }
      const url = URL.parse(request.url());
      if (page !== primary() || !url || url.origin !== origin || url.protocol !== 'http:') return route.abort('blockedbyclient');
      return route.continue();
    });
    await context.routeWebSocket('**/*', ws => {
      const url = URL.parse(ws.url());
      if (url && url.protocol === 'ws:' && `http://${url.host}` === origin) ws.connectToServer();
      else ws.close({ code: 1008, reason: 'blocked' });
    });
    context.on('page', page => { if (page !== primary()) void page.close().catch(() => {}); });
    return context;
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}
