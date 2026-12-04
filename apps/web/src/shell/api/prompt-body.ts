import type { AttachmentInputDto } from '@agent-hub/contract';
import type { ModelSelection } from './model-selection.ts';

/** Preserve the original generic request shape when no model intent is supplied. */
export function promptBody(text: string, attachments: readonly AttachmentInputDto[], clientMessageId?: string, modelSelection?: ModelSelection) {
  return { text, attachments, ...(clientMessageId ? { clientMessageId } : {}), ...(modelSelection ? { modelSelection } : {}) };
}
