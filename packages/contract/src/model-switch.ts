import { z } from 'zod';

const model = z.string().min(1).max(2048);

/** These are distinct user intents. A denied hot switch must not fall through to a restart. */
export const modelSwitchRequest = z.union([
  z.object({ model, expectedModel: model, mode: z.literal('hot') }).strict(),
  z.object({ model, expectedModel: model.optional() }).strict(),
  z.object({ restore: z.literal(true) }).strict(),
  z.object({ verify: z.literal(true), expectedModel: model }).strict(),
]);
export type ModelSwitchRequest = z.infer<typeof modelSwitchRequest>;

export type ModelSwitchUnavailableReason = 'worker_offline' | 'worker_upgrade_required' | 'runtime_starting' | 'runtime_unverified'
  | 'original_model_missing' | 'original_model_mismatch' | 'original_session_unverified' | 'workspace_unverified' | 'runtime_busy';

/** GET describes current eligibility or an outstanding operation; it never acknowledges the caller's write. */
export type ModelSwitchStatus =
  | { readonly state: 'unavailable'; readonly reason?: ModelSwitchUnavailableReason; readonly target?: string }
  | { readonly state: 'available'; readonly target?: string; readonly hotModels?: readonly string[]; readonly hotSource?: string }
  | { readonly state: 'verification_required' | 'restarting' | 'switching' | 'unknown'; readonly target?: string; readonly mode?: 'hot'; readonly restoreAllowed?: boolean; readonly deliveryOwned?: true };

export type ModelSwitchReply = ModelSwitchStatus | { readonly state: 'applied'; readonly target: string };
