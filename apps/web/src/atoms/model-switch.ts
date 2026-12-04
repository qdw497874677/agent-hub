import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, modelSwitchApi, type ModelSwitchStatus } from '../shell/api.ts';
import { checkedModel, modelSwitchAllowed } from './session-model-freshness.ts';

type State = ModelSwitchStatus & { readonly original?: string; readonly error?: string; readonly writing?: boolean; readonly eligibilityChecking?: boolean; readonly durableUnknown?: boolean; readonly polls?: number };
const key = (id: string) => ['model-switch', id] as const;
const MAX_POLLS = 30;
const canRefresh = (state: State | undefined) => !state || (!state.writing && !state.eligibilityChecking && state.state !== 'restarting' && state.state !== 'unknown');

/** Shared by the picker and both composers; a read never starts or retries a switch. */
export function useModelSwitch(sessionId: string, agentId: string, projectId: string) {
  const client = useQueryClient();
  const enabled = agentId === 'opencode';
  const query = useQuery<State>({
    queryKey: key(sessionId), enabled, staleTime: 0, retry: false,
    refetchOnMount: (q) => canRefresh(q.state.data),
    refetchOnWindowFocus: (q) => canRefresh(q.state.data),
    refetchOnReconnect: (q) => canRefresh(q.state.data),
    refetchIntervalInBackground: false,
    refetchInterval: (q) => q.state.data?.state === 'restarting' && !q.state.data.writing ? 1000 : false,
    queryFn: async ({ signal }) => {
      const previous = client.getQueryData<State>(key(sessionId));
      if (previous?.writing || previous?.eligibilityChecking || previous?.state === 'unknown') return previous;
      try {
        const status = await modelSwitchApi.get(sessionId);
        if (previous?.state !== 'restarting') return { ...status, durableUnknown: status.state === 'unknown' && !!status.target };
        if (status.state === 'available') return await settle(previous, status, undefined, signal);
        if (status.state === 'verification_required') return { state: 'unknown', target: previous.target, original: previous.original, error: '尚未确认原会话，请重新查看状态' };
        if (status.state === 'unavailable') return status;
        const polls = (previous.polls ?? 0) + 1;
        if (status.state === 'restarting' && polls >= MAX_POLLS) return { ...previous, state: 'unknown', error: '等待时间较长，请重新查看状态' };
        return { ...status, target: status.target ?? previous.target, original: previous.original, polls, durableUnknown: status.state === 'unknown' && !!status.target };
      } catch (error) { return { state: 'unknown', target: previous?.target, original: previous?.original, error: (error as Error).message }; }
    }
  });
  const state = enabled ? query.data : undefined;
  const blocked = enabled && (!state || state.writing === true || state.state === 'restarting' || state.state === 'unknown');
  const write = (next: State) => client.setQueryData<State>(key(sessionId), next);

  async function settle(previous: State, status: ModelSwitchStatus, target?: string, signal?: AbortSignal, allowOriginal = false): Promise<State> {
    const fresh = await api.session(sessionId);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const observed = fresh.optionSpec.find((option) => option.category === 'model')?.current;
    const expected = target ?? status.target ?? previous.target;
    if (!checkedModel(fresh.model, observed, expected ? [expected, ...(allowOriginal ? [previous.original] : [])] : [fresh.model])) {
      return { state: 'unknown', target: expected, original: previous.original, error: '运行时尚未报告所选模型' };
    }
    client.setQueryData(['session', sessionId], fresh);
    await Promise.all([
      client.invalidateQueries({ queryKey: ['session', sessionId] }),
      client.invalidateQueries({ queryKey: ['canvas', projectId] })
    ]);
    return status;
  }

  async function observe(previous: State, target?: string, allowOriginal = false, lock?: State) {
    try {
      const status = await modelSwitchApi.get(sessionId);
      if (status.state !== 'available') {
        if (status.state === 'verification_required' && (previous.state === 'restarting' || previous.state === 'unknown')) {
          // Only an explicit recheck may clear a transient unknown. Check the
          // exact session, then check the guard again before releasing the lock.
          if (allowOriginal && lock && !previous.durableUnknown && previous.original) {
            const fresh = await api.session(sessionId);
            const observed = fresh.optionSpec.find((option) => option.category === 'model')?.current;
            const after = await modelSwitchApi.get(sessionId);
            if (client.getQueryData<State>(key(sessionId)) !== lock) return;
            if (after.state === 'verification_required' && checkedModel(fresh.model, observed, [previous.original, previous.target])) {
              client.setQueryData(['session', sessionId], fresh);
              await client.invalidateQueries({ queryKey: ['canvas', projectId] });
              if (client.getQueryData<State>(key(sessionId)) === lock) write(after);
              return;
            }
            if (after.state === 'unknown' && after.target) {
              write({ ...after, original: previous.original, durableUnknown: true }); return;
            }
          }
          if (!lock || client.getQueryData<State>(key(sessionId)) === lock) write({ state: 'unknown', target: previous.target, original: previous.original, durableUnknown: previous.durableUnknown, error: '尚未确认原会话，请重新查看状态' }); return;
        }
        if (status.state === 'unavailable') { write(status); return; }
        write({ ...status, target: status.target ?? previous.target, original: previous.original, durableUnknown: status.state === 'unknown' && (!!status.target || previous.durableUnknown === true) }); return;
      }
      if (previous.state === 'available' || previous.state === 'unavailable') { write(status); return; }
      if (allowOriginal && !previous.target && !previous.original) {
        const fresh = await api.session(sessionId);
        const observed = fresh.optionSpec.find((option) => option.category === 'model')?.current;
        if (!fresh.model || observed !== fresh.model) {
          write({ state: 'unknown', error: '运行时尚未报告已保存的模型' }); return;
        }
        client.setQueryData(['session', sessionId], fresh);
        await Promise.all([client.invalidateQueries({ queryKey: ['session', sessionId] }), client.invalidateQueries({ queryKey: ['canvas', projectId] })]);
        write(status); return;
      }
      write(await settle(previous, status, target, undefined, allowOriginal));
    } catch (error) {
      if (!lock || client.getQueryData<State>(key(sessionId)) === lock) write({ state: 'unknown', target: target ?? previous.target, original: previous.original, durableUnknown: previous.durableUnknown, error: (error as Error).message });
    }
  }

  async function change(body: { model: string; expectedModel?: string } | { restore: true }, original?: string) {
    const previous = client.getQueryData<State>(key(sessionId));
    if (!previous || previous.writing || previous.eligibilityChecking || client.isFetching({ queryKey: key(sessionId) }) > 0 || !modelSwitchAllowed(previous.state, body, original, previous.durableUnknown === true)) return;
    const target = 'model' in body ? body.model : original;
    const next: State = { state: 'restarting', target, original, writing: true };
    const cancellation = client.cancelQueries({ queryKey: key(sessionId) }, { revert: false });
    write(next);
    await cancellation;
    try {
      const result = await modelSwitchApi.set(sessionId, body);
      if (result.state === 'applied' || result.state === 'available') await observe({ ...next, writing: false }, target);
      else if (result.state === 'verification_required' || result.state === 'unavailable') write({ state: 'unknown', target, original, error: '操作结果未确认，请重新查看状态' });
      else write({ ...result, target: result.target ?? target, original, durableUnknown: result.state === 'unknown' && !!result.target });
    } catch (error) {
      write({ ...next, state: 'unknown', writing: false, error: (error as Error).message });
    }
  }

  return { state, blocked, checking: enabled && !state, eligibilityChecking: enabled && (state?.eligibilityChecking === true || query.isFetching), change,
    recheck: () => {
      const latest = client.getQueryData<State>(key(sessionId));
      if (!latest || latest.writing) return;
      void client.cancelQueries({ queryKey: key(sessionId) }, { revert: false });
      const lock = write({ ...latest, writing: true });
      void observe(latest, undefined, true, lock);
    },
    recheckEligibility: () => {
      const latest = client.getQueryData<State>(key(sessionId));
      if (!enabled || !latest || !canRefresh(latest) || client.isFetching({ queryKey: key(sessionId) }) > 0) return;
      void client.cancelQueries({ queryKey: key(sessionId) }, { revert: false });
      write({ ...latest, eligibilityChecking: true });
      void observe(latest);
    } };
}
