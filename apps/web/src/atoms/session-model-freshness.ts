import { modelScope, sameModelScope } from './model-scope.ts';

/** A ready process does not by itself bind a persisted option snapshot to that process. */
export type FreshnessInput = {
  open: boolean;
  startup: string | undefined;
  startupFetching: boolean;
  startupError: boolean;
  workerId: string | null;
  workerState: string | undefined;
  workersFailed: boolean;
  agentId: string;
  switchState: string | undefined;
  switchChecking: boolean;
  reportedModel: string;
  savedModel: string;
};

export function sessionModelFreshness(input: FreshnessInput): { agent: boolean; model: boolean } {
  const agent = input.open && !input.startupFetching && !input.startupError && input.startup === 'ready'
    && !!input.workerId && input.workerState === 'online' && !input.workersFailed;
  // OpenCode's available state is backed by its exact-session/model proof when
  // the startup is ready. An untracked inspection is not a running process.
  const model = agent && input.agentId === 'opencode' && !input.switchChecking
    && input.switchState === 'available' && !!input.reportedModel && input.reportedModel === input.savedModel;
  return { agent, model };
}

/** Only a proof observed in this opening can bridge an in-flight refresh. */
export function retainSessionModelFreshness(input: FreshnessInput, previous: { agent: boolean; model: boolean } | null, switchUnsafe: boolean): { agent: boolean; model: boolean } {
  return sessionModelFreshness({ ...input,
    startupFetching: input.startupFetching && !previous?.agent,
    switchChecking: switchUnsafe || (input.switchChecking && !previous?.model) });
}

/** Recheck the latest shared state at consent, not only when the dialog opened. */
export function modelSwitchAllowed(state: string, body: { model: string; expectedModel?: string; mode?: 'hot' } | { restore: true }, original: string | undefined, durableUnknown: boolean, hot?: { source?: string; models?: readonly string[] }): boolean {
  if (!('model' in body)) return state === 'unknown' && durableUnknown;
  if (body.mode === 'hot') return state === 'available' && !!original && body.expectedModel === original && hotTargetAllowed(original, body.model, hot?.source, hot?.models);
  if (body.expectedModel !== undefined) return state === 'verification_required' && !!original && body.expectedModel === original;
  return state === 'available';
}

export function hotTargetAllowed(current: string, target: string, source?: string, models?: readonly string[]): boolean {
  return modelScope(current).kind === 'hub' && modelScope(target).kind === 'hub' && !sameModelScope(current, target)
    && source === current && models?.includes(target) === true;
}

/** A saved value alone is not a receipt, and neither value may be empty. */
export function checkedModel(saved: string | undefined, reported: unknown, expected: readonly (string | undefined)[]): boolean {
  return !!saved && typeof reported === 'string' && saved === reported && expected.some((value) => !!value && value === saved);
}

/** Old servers exposed durable restart records by target alone; never infer that for a known hot operation. */
export function restoreOffered(state: { state: string; target?: string; mode?: 'hot'; restoreAllowed?: boolean }, previousMode?: 'hot'): boolean {
  return state.state === 'unknown' && (state.restoreAllowed ?? (!!state.target && state.mode !== 'hot' && previousMode !== 'hot'));
}

/** A hot target is not confirmed merely by a later read after a lost receipt. */
export function switchObservationExpected(target: string | undefined, original: string | undefined, mode: 'hot' | undefined, receipt: boolean | undefined, allowOriginal: boolean, saved: string): readonly (string | undefined)[] {
  if (mode === 'hot' && !receipt) return allowOriginal ? [original] : [];
  return target ? [target, ...(allowOriginal ? [original] : [])] : [saved];
}

/** A 4xx response is an explicit pre-dispatch denial; a server failure is not. */
export function hotRequestDenied(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500;
}

/** Both eligibility reads must attest the same live source as the intervening session read. */
export function hotCurrentRechecked(
  before: { state: string; hotSource?: string; hotModels?: readonly string[] },
  saved: string | undefined,
  reportedModels: readonly unknown[],
  after: { state: string; hotSource?: string; hotModels?: readonly string[] }
): boolean {
  return !!saved && reportedModels.length === 1 && reportedModels[0] === saved
    && before.state === 'available' && before.hotSource === saved && Array.isArray(before.hotModels)
    && after.state === 'available' && after.hotSource === saved && Array.isArray(after.hotModels);
}
