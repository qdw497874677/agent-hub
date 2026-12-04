// Type-only subset of T3 contracts/src/preview.ts at the pinned revision.
export const PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE = 4503;
export type PreviewStreamHostSetup = { readonly need: 'sandbox' | 'libraries'; readonly command: string };
export type PreviewViewportSetting =
  | { readonly _tag: 'fill' }
  | { readonly _tag: 'freeform'; readonly width: number; readonly height: number }
  | { readonly _tag: 'preset'; readonly width: number; readonly height: number; readonly presetId: string };
