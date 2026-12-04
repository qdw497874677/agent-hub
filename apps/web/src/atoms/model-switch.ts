import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, modelSwitchApi, RequestFailed, type ModelSwitchStatus } from '../shell/api.ts';
import { checkedModel, hotCurrentRechecked, hotRequestDenied, modelSwitchAllowed, restoreOffered, switchObservationExpected } from './session-model-freshness.ts';

type State = ModelSwitchStatus & { readonly original?: string; readonly error?: string; readonly writing?: boolean; readonly eligibilityChecking?: boolean; readonly durableUnknown?: boolean; readonly polls?: number; readonly mode?: 'hot'; readonly rejected?: boolean; readonly receipt?: boolean };
const key = (id: string) => ['model-switch', id] as const;
const MAX_POLLS = 30;
const canRefresh = (state: State | undefined) => !state || (!state.writing && !state.eligibilityChecking && state.state !== 'restarting' && state.state !== 'switching' && state.state !== 'unknown');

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
    refetchInterval: (q) => (q.state.data?.state === 'restarting' || q.state.data?.state === 'switching') && !q.state.data.writing ? 1000 : false,
    queryFn: async ({ signal }) => {
      const previous = client.getQueryData<State>(key(sessionId));
      if (previous?.writing || previous?.eligibilityChecking || previous?.state === 'unknown') return previous;
      try {
        const status = await modelSwitchApi.get(sessionId);
        // A delivery-owned operation is observed, not a manual write by this
        // client. Never synthesize a receipt or a manual timeout for it.
        if (('deliveryOwned' in status && status.deliveryOwned) || (previous && 'deliveryOwned' in previous && previous.deliveryOwned)) {
          return { ...status, mode: status.state === 'switching' ? 'hot' : 'mode' in status ? status.mode : undefined, durableUnknown: restoreOffered(status, previous?.mode) };
        }
        if (previous?.state !== 'restarting' && previous?.state !== 'switching') return { ...status, mode: status.state === 'switching' ? 'hot' : 'mode' in status ? status.mode : undefined, durableUnknown: restoreOffered(status, previous?.mode) };
        if (status.state === 'available') {
          if (previous.state === 'switching' && !previous.receipt) return { state: 'unknown', target: previous.target, original: previous.original, mode: previous.mode, error: '未收到切换回执，请重新查看状态' };
          return await settle(previous, status, undefined, signal);
        }
        if (status.state === 'verification_required') return { state: 'unknown', target: previous.target, original: previous.original, mode: previous.mode, receipt: previous.receipt, error: '尚未确认原会话，请重新查看状态' };
        if (status.state === 'unavailable') return previous.mode === 'hot' ? { state: 'unknown', target: previous.target, original: previous.original, mode: 'hot', receipt: previous.receipt, error: '当前无法确认切换结果，请重新查看状态' } : status;
        const polls = (previous.polls ?? 0) + 1;
        if ((status.state === 'restarting' || status.state === 'switching') && polls >= MAX_POLLS) return { ...previous, state: 'unknown', error: '等待时间较长，请重新查看状态' };
        return { ...status, target: status.target ?? previous.target, original: previous.original, mode: status.mode ?? previous.mode, receipt: previous.receipt, polls, durableUnknown: restoreOffered(status, previous.mode) };
      } catch (error) { return { state: 'unknown', target: previous?.target, original: previous?.original, mode: previous?.mode, receipt: previous?.receipt, error: (error as Error).message }; }
    }
  });
  const state = enabled ? query.data : undefined;
  const blocked = enabled && (!state || state.writing === true || state.state === 'restarting' || state.state === 'switching' || state.state === 'unknown');
  const write = (next: State) => client.setQueryData<State>(key(sessionId), next);

  async function settle(previous: State, status: ModelSwitchStatus, target?: string, signal?: AbortSignal, allowOriginal = false): Promise<State> {
    const fresh = await api.session(sessionId);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const observed = fresh.optionSpec.find((option) => option.category === 'model')?.current;
    const expected = target ?? status.target ?? previous.target;
    const permitted = switchObservationExpected(expected, previous.original, previous.mode, previous.receipt, allowOriginal, fresh.model);
    if (!checkedModel(fresh.model, observed, permitted)) {
      return { state: 'unknown', target: expected, original: previous.original, mode: previous.mode, receipt: previous.receipt, error: '运行时尚未报告所选模型' };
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
        if (status.state === 'verification_required' && (previous.state === 'restarting' || previous.state === 'switching' || previous.state === 'unknown')) {
          // Only an explicit recheck may clear a transient unknown. Check the
          // exact session, then check the guard again before releasing the lock.
          if (allowOriginal && lock && !previous.durableUnknown && previous.original && (previous.mode !== 'hot' || previous.receipt)) {
            const fresh = await api.session(sessionId);
            const observed = fresh.optionSpec.find((option) => option.category === 'model')?.current;
            const after = await modelSwitchApi.get(sessionId);
            if (client.getQueryData<State>(key(sessionId)) !== lock) return;
            if (after.state === 'verification_required' && checkedModel(fresh.model, observed, switchObservationExpected(previous.target, previous.original, previous.mode, previous.receipt, true, fresh.model))) {
              client.setQueryData(['session', sessionId], fresh);
              await client.invalidateQueries({ queryKey: ['canvas', projectId] });
              if (client.getQueryData<State>(key(sessionId)) === lock) write(after);
              return;
            }
            if (restoreOffered(after, previous.mode)) {
              write({ ...after, original: previous.original, durableUnknown: true }); return;
            }
          }
          if (!lock || client.getQueryData<State>(key(sessionId)) === lock) write({ state: 'unknown', target: previous.target, original: previous.original, mode: previous.mode, receipt: previous.receipt, durableUnknown: previous.durableUnknown, error: '尚未确认原会话，请重新查看状态' }); return;
        }
        if (status.state === 'unavailable') {
          write(previous.mode === 'hot' ? { state: 'unknown', target: previous.target, original: previous.original, mode: 'hot', receipt: previous.receipt, error: '当前无法确认切换结果，请重新查看状态' } : status); return;
        }
        write({ ...status, target: status.target ?? previous.target, original: previous.original, mode: status.mode ?? previous.mode, receipt: previous.receipt, durableUnknown: restoreOffered(status, previous.mode) }); return;
      }
      if (previous.state === 'available' || previous.state === 'unavailable') { write(status); return; }
      if (allowOriginal && lock && previous.mode === 'hot' && !previous.receipt) {
        // A lost response is not an applied receipt. Only two live source-bound
        // eligibility reads around a fresh session can release this lock.
        const fresh = await api.session(sessionId);
        const models = fresh.optionSpec.filter((option) => option.category === 'model').map((option) => option.current);
        const after = await modelSwitchApi.get(sessionId);
        if (client.getQueryData<State>(key(sessionId)) !== lock) return;
        if (hotCurrentRechecked(status, fresh.model, models, after)) {
          client.setQueryData(['session', sessionId], fresh);
          await client.invalidateQueries({ queryKey: ['canvas', projectId] });
          if (client.getQueryData<State>(key(sessionId)) === lock) write(after);
        } else if (restoreOffered(after, previous.mode)) {
          write({ ...after, original: previous.original, mode: previous.mode, durableUnknown: true });
        } else {
          write({ state: 'unknown', target: previous.target, original: previous.original, mode: 'hot', error: '当前模型尚未核对，请重新查看状态' });
        }
        return;
      }
      if (allowOriginal && !previous.target && !previous.original && previous.mode !== 'hot') {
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
      if (!lock || client.getQueryData<State>(key(sessionId)) === lock) write({ state: 'unknown', target: target ?? previous.target, original: previous.original, mode: previous.mode, receipt: previous.receipt, durableUnknown: previous.durableUnknown, error: (error as Error).message });
    }
  }

  async function change(body: { model: string; expectedModel?: string; mode?: 'hot' } | { restore: true }, original?: string) {
    const previous = client.getQueryData<State>(key(sessionId));
    if (!previous || previous.writing || previous.eligibilityChecking || client.isFetching({ queryKey: key(sessionId) }) > 0 || !modelSwitchAllowed(previous.state, body, original, previous.durableUnknown === true, previous.state === 'available' ? { source: previous.hotSource, models: previous.hotModels } : undefined)) return;
    const target = 'model' in body ? body.model : original;
    const hot = 'model' in body && body.mode === 'hot';
    const next: State = { state: hot ? 'switching' : 'restarting', target, original, writing: true, ...(hot ? { mode: 'hot' } : {}) };
    const cancellation = client.cancelQueries({ queryKey: key(sessionId) }, { revert: false });
    write(next);
    await cancellation;
    try {
      const result = await modelSwitchApi.set(sessionId, body);
      if (result.state === 'applied' && (!hot || result.target === target) || (!hot && result.state === 'available')) await observe({ ...next, writing: false, receipt: result.state === 'applied' }, target);
      else if (result.state === 'applied') write({ ...next, state: 'unknown', writing: false, error: '切换回执与所选模型不一致，请重新查看状态' });
      else if (hot && result.state === 'available') write({ ...next, state: 'unknown', writing: false, error: '未收到切换回执，请重新查看状态' });
      else if (result.state === 'verification_required' || result.state === 'unavailable') write({ state: 'unknown', target, original, mode: next.mode, error: '操作结果未确认，请重新查看状态' });
      else write({ ...result, target: result.target ?? target, original, mode: next.mode, durableUnknown: restoreOffered(result, next.mode) });
    } catch (error) {
      if (error instanceof RequestFailed && hotRequestDenied(error.status) && previous.state === 'available') { write({ ...previous, ...(hot ? { hotModels: undefined } : {}), error: error.message, rejected: true }); return; }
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
