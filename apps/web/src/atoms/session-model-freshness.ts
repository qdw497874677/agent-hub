/** A ready process does not by itself bind a persisted option snapshot to that process. */
export function sessionModelFreshness(input: {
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
}): { agent: boolean; model: boolean } {
  const agent = input.open && !input.startupFetching && !input.startupError && input.startup === 'ready'
    && !!input.workerId && input.workerState === 'online' && !input.workersFailed;
  // OpenCode's available state is backed by its exact-session/model proof when
  // the startup is ready. An untracked inspection is not a running process.
  const model = agent && input.agentId === 'opencode' && !input.switchChecking
    && input.switchState === 'available' && !!input.reportedModel && input.reportedModel === input.savedModel;
  return { agent, model };
}

/** Recheck the latest shared state at consent, not only when the dialog opened. */
export function modelSwitchAllowed(state: string, body: { model: string; expectedModel?: string } | { restore: true }, original: string | undefined, durableUnknown: boolean): boolean {
  if (!('model' in body)) return state === 'unknown' && durableUnknown;
  if (body.expectedModel !== undefined) return state === 'verification_required' && !!original && body.expectedModel === original;
  return state === 'available';
}

/** A saved value alone is not a receipt, and neither value may be empty. */
export function checkedModel(saved: string | undefined, reported: unknown, expected: readonly (string | undefined)[]): boolean {
  return !!saved && typeof reported === 'string' && saved === reported && expected.some((value) => !!value && value === saved);
}
