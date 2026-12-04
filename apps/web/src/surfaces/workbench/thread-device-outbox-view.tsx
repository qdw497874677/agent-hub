import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { listIntents, processDeviceIntent, subscribeOutbox } from './thread-device-outbox.ts';

/** Mount once under QueryClientProvider with the currently verified account id. */
export function ThreadDeviceOutbox({ accountId }: { accountId: string | null }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState(false);
  useEffect(() => {
    setError(false);
    if (!accountId) return;
    const controller = new AbortController();
    let running = false;
    let again = false;
    let probe: ReturnType<typeof setTimeout> | undefined;
    let probes = 0;
    // Some routes have no live stream and loopback may remain navigator-online.
    // Probe only while a clicked, waiting intent is unavailable; never replay a POST.
    const scheduleProbe = () => {
      if (probe || probes >= 20 || controller.signal.aborted) return;
      probe = setTimeout(async () => {
        probe = undefined;
        probes += 1;
        try {
          const timeout = AbortSignal.timeout(4000);
          const result = await fetch('/api/health', { credentials: 'omit', cache: 'no-store', signal: AbortSignal.any([controller.signal, timeout]) });
          if (result.ok) { void scan(); return; }
        } catch { /* offline or unreachable */ }
        scheduleProbe();
      }, Math.min(30000, 5000 * 2 ** Math.min(probes, 3)));
    };
    const scan = async () => {
      if (running) { again = true; return; }
      running = true;
      try {
        do {
          again = false;
          const intents = await listIntents(accountId);
          if (controller.signal.aborted) break;
          setError(false);
          let waitingUnavailable = false;
          for (const intent of intents) {
            if (controller.signal.aborted) break;
            if (intent.state === 'sent') continue;
            const result = await processDeviceIntent(intent, controller.signal);
            if (intent.state === 'waiting' && result === 'unavailable') waitingUnavailable = true;
            if (result === 'sent') void queryClient.invalidateQueries({ queryKey: ['thread-drafts', accountId] });
          }
          if (waitingUnavailable) scheduleProbe();
          else { clearTimeout(probe); probe = undefined; probes = 0; }
        } while (again && !controller.signal.aborted);
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally { running = false; }
    };
    const onFocus = () => { if (document.visibilityState === 'visible') { probes = 0; void scan(); } };
    const onChange = () => { probes = 0; void scan(); };
    const unsubscribe = subscribeOutbox(onChange);
    void scan();
    window.addEventListener('online', onChange);
    window.addEventListener('agent-hub:hub-reachable', onChange);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      controller.abort();
      clearTimeout(probe);
      window.removeEventListener('online', onChange);
      window.removeEventListener('agent-hub:hub-reachable', onChange);
      window.removeEventListener('focus', onFocus);
      unsubscribe();
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [accountId, queryClient]);
  return error ? <p role="alert" className="border-b border-rust bg-canvas px-4 py-2 text-sub text-rust">本机待发送存储不可用，请检查浏览器存储后重试。</p> : null;
}
