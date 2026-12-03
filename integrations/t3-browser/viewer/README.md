# T3 browser viewer adapter

Source: T3 Code commit `0fbd32628b41e1de98f14b2ac178b50409cabc91` (verified against upstream repository HEAD); MIT license in `LICENSE`. Hub is not T3 Code and this adapter does not imply endorsement.

## Build

The normal `npm run build` builds this standalone viewer before Vite and
provisions the verified host runtime; it does not require a T3 source checkout.
From the repository root after workspace dependencies are installed, the viewer
can also be built independently:

```sh
node integrations/t3-browser/viewer/build.mjs
sha256sum integrations/t3-browser/viewer/module.js
```

The build produces ignored `module.js`: one self-contained ESM file, including its shadow-root CSS and React runtime. Serve it only from the fixed authenticated Hub endpoint `/api/development-services/browser-viewer/module.js`. No external JS, CSS or viewer assets are required at runtime; the viewer connects to the tab-specific WebSocket. The checked build used React and React DOM 19.3.1, Scheduler 0.28.0, Tailwind CSS and @tailwindcss/node 4.3.3, esbuild 0.28.2; SHA-256 `ec63f7f67cb5e1eac8f0fc0094c6f5d266afcf1db80443721cea6b184d1685fe`. Rebuilds or source/dependency changes can produce a different hash.

### Distribution notices

The build lists packages contributing bytes to the JavaScript using esbuild's metafile; Tailwind CSS is added separately because its generated CSS is compiled outside esbuild. For the checked build, the distributed package list is `react@19.3.1`, `react-dom@19.3.1`, `scheduler@0.28.0`, and `tailwindcss@4.3.3` (all MIT). Full copyright and license texts for these packages and the adapted T3 source are retained in a `/*! ... */` comment at the start of the output; no separate notice route or runtime fetch is needed. Build-only dependencies such as esbuild and `@tailwindcss/node` are not claimed as bundled runtime code. The build fails if an included package lacks metadata or its license is not MIT; dependency changes require reviewing the printed list and any new distribution terms. Preserve the notice comment if further processing or minifying the bundle.

The `mount(element, {tabId, threadId, httpBase, wsBase, onFirstFrame, onDisconnected, onAccessRefused})` export returns an unmount function. `onFirstFrame` fires after an actual painted frame, including after reconnection; `onDisconnected` signals the loss of a previously painted frame. The bases are checked against the tab-specific same-origin endpoint; the host is responsible for authorization, lifecycle and revocation and for deleting the tab. No remote target URL or access token is passed to the viewer. The stream route must implement the pinned T3 protocol. This module is not an authorization boundary.

## Source and modifications

- `ServerBrowserSurface.tsx`: from `apps/web/src/browser/ServerBrowserSurface.tsx`. Original canvas, pointer, touch, keyboard, control and frame logic adapted. Application-specific access resolution replaced by explicit host access; rejected authorization notifies host; disconnect stops decode and clears stale pixels. For the restricted pilot, clipboard, upload/download, PDF embed, native select, dialogs and popups are unavailable; outgoing messages are allowlisted. The server must independently enforce its own restrictions.
- `serverBrowserStream.ts`: from `packages/client-runtime/src/preview/serverBrowserStream.ts`, original protocol, reconnect, input gating and JPEG painter preserved; imports redirected to small local dependencies.
- `hubAccess.ts`, `observeResize.ts`, `useStableCallback.ts`: upstream sources with only local import/build context changes. `contracts.ts` contains the required type subset and close code from `packages/contracts/src/preview.ts`.
- `ui.tsx` and `messages.ts` replace T3 application UI and i18n dependencies. Full i18n remains follow-up work.
- `entry.tsx` constructs a shadow-root mount and enforces same-origin stream bases. `visual-check.mjs` uses a simulated stream to check rendering and that unsupported messages and clipboard actions do not trigger local operations or extra HTTP; it does not prove real host isolation or interaction.

Not a release gate: a dedicated non-root sandboxed Worker, real first-frame/desktop+touch interactions, read-only and unauthorized isolation, revocation, cleanup, network isolation and reconnection must be verified before exposing this capability. If those guarantees are unavailable, the server must omit `browserAvailable`.
