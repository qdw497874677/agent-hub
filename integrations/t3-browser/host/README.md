# T3 browser host

The packaged host is intended only for the dedicated Worker sandbox. Readiness
requires the Worker guard's per-browser-generation sandbox
and managed-policy attestation, product-context restrictions, and successful
navigation to the one fixed target. Real Chromium demonstrated that Playwright
`context.route('**/*')` does **not** intercept top-level `data:` navigation;
the Chromium-managed policy is a necessary independent layer, not optional.
The Worker checks that managed navigation policy in each browser generation.
The combined boundaries still require integration and security review.

## Build and boundary

The normal `npm run build` builds the standalone viewer and runs
`provision.mjs` offline. It verifies the tracked `packaged-runtime.json.gz`
and installs its exact contents at the ignored `host/runtime-c0d430bb6db317c4/`, or verifies an
already installed tree. It never replaces or deletes an existing tree; a stale,
tampered or interrupted installation fails the build. After inspecting it, an
operator may manually remove that specific generated directory and rebuild.
This release uses a new immutable destination; previous `host/runtime/` and
other existing runtime trees are not inspected, replaced, or deleted.
No T3 source, Chromium download, or root OS installation is performed.

With both `HUB_T3_BROWSER_BUILD_DIR` and `HUB_T3_BROWSER_MANIFEST_SHA256`
unset, the embedded Worker uses this fixed runtime and manifest SHA-256
`c0d430bb6db317c4b4f8d28642cc9b34de9a59459271f3116b317dac2bb2a3f3`.
To use a custom immutable runtime, set **both** variables; neither a partial
configuration nor a digest computed from the custom tree grants trust. Set
`HUB_T3_BROWSER=0` to disable the browser before runtime probing. On missing
or invalid runtime, unsupported platform, failed sandbox or Chromium checks,
the browser is unavailable; the Worker never skips verification. Runtime
dependencies include Node 26, Linux bubblewrap and a compatible system
Chromium with managed policies; this package does not install them.

The archive SHA-256 is
`cb7c0041f7df9243093a0e70ee951f3e3d98eeb5841f83e8c0e7c4b3a403940e`.
It contains 218 regular files (including the manifest and all license texts),
encoded as sorted `[relativePath, base64Bytes]` entries in a version-1 JSON
object and gzip-compressed at level 9. This release was assembled from the
previous pinned archive, replacing only `host.mjs` and `attest-browser.mjs`
and updating their manifest digests; all 215 other content files, including
license texts, are byte-identical. No browser binaries or machine paths
are included. Both hashes are pinned in `provision.mjs`, while the Worker pins
the manifest independently. The manifest inventories runtime bytes; its license
inventory and bundled and copied dependency license files remain in the archive.
To update, independently rebuild and review the runtime and sandbox together,
repackage deterministically, review provenance/licenses, and update both pins.

T3 source is pinned to `0fbd32628b41e1de98f14b2ac178b50409cabc91`.
`upstream-hashes.json` checks the original source inputs, and the build also
compares them to the provided reference tree; `dependency-hashes.json` pins
bundled dependency inputs. `runtime-dependency-hashes.json` pins every copied
Playwright and ws file. Node 26 and the specified upstream esbuild are needed.

```sh
T3_SOURCE=/absolute/installed/t3src \
T3_REFERENCE=/absolute/pinned/t3code \
T3_RUNTIME_NAME=runtime-new node runtime-build.mjs
```

The runtime name must not already exist. The build emits the SHA-256 of the
runtime's `manifest.json`, which inventories all regular runtime files and
rejects symlinks. `build/` is a development artifact with a source-tree symlink,
not a portable runtime. Runtime snapshots are immutable historical outputs,
not automatically refreshed when sources or sandbox artifacts change.
The runtime assumes `/runtime` as its mountpoint, with a separately supplied
Node executable, Linux tools and Chromium. It does not vendor the OS.

T3 Code copyright 2026 T3 Tools Inc. is MIT licensed; see `LICENSE-T3`.
Runtime packaging includes bundled third-party license texts and an inventory,
plus the original license files of copied dependencies.

The closure uses upstream Manager, ServerBrowser, ServerBrowserContexts and
ServerBrowserStream. A private WS adapter uses the upstream `attachViewer`
service and frame/ack shape, but is not the original upstream stream handler;
it filters input and output rather than exposing uploads, downloads or clipboard.
Editable-field probes are restricted to finite coordinates inside the current
reported viewport and return only the coordinates and an editable boolean.
The asset header helper is stubbed to throw; the environment service uses
same-key minimal tags. These boundaries do not establish browser isolation.

`build.mjs` verifies original upstream SHA before exact, unique source edits:

* `ServerBrowserContexts.ts`: launch through worker-owned attestation, create
  shared contexts through `policy.mjs`, reject persistent/desktop contexts.
* `ServerBrowser.ts`: cancel downloads, close popups rather than adopt them,
  clear file chooser selections instead of offering file upload, and expose a
  private fixed-target-only method using the original navigation operation.

The context policy sets no downloads and blocks service workers, filters HTTP
requests by exact loopback origin, closes popups and filters WS destinations.
Non-network navigations bypass Playwright routing, so the Worker guard mounts a
managed URL policy and attestation checks its actual effect on every new
browser. File chooser, downloads, popups and navigation have not received a
comprehensive security audit. Parent Worker isolation remains mandatory.

The launcher sends one JSON stdin line with `threadId`, `tabId`,
`token`, `targetUrl`; on success it emits `{"ready":true}` and serves the
authenticated WS over `/control/host.sock`. It rejects upgrades before ready
and shuts down on stdin EOF/SIGTERM. Outer filesystem/network isolation and per-generation
Chromium attestation are mandatory prerequisites, not implied by the token.

## Focused evidence and limits

Upstream focused tests (`vitest.config.mjs`) previously passed 39 cases across
Manager, SessionControl and ServerBrowserStream; stream tests mock the browser.
Set `T3_SOURCE` to an absolute installed-source path when running them. An
earlier experimental Playwright routing probe showed that `data:` navigation
bypasses request interception; partial HTTP blocking and popup checks alone
were not proof of the managed policy or the Worker isolation boundary.

The Worker integration uses the identical fixed
loopback origin `http://127.0.0.1:41931` in each separate tab network namespace.
The Worker must mount a read-only managed policy at
`/etc/chromium/policies/managed/agent-hub.json` in the inner browser sandbox,
copied unchanged from `sandbox/chromium-policy.json` into the runtime manifest. The
Host rejects any other target. Managed policy and sandbox diagnostics are
checked during generation attestation; host fixture testing used Chromium
155.0.8059.84. Different browser versions and configurations need revalidation.

`host-stream-smoke.mjs` exercises the actual packaged host and Worker launcher
in a disposable network namespace: the loopback fixture must receive a real
request before ready, a WS client receives and ACKs JPEG frames, and mouse
input must cause the fixture `/clicked` request. With `RUNTIME` set to a fresh
absolute runtime path and `NODE` to an absolute Node 26 binary:

```sh
bwrap --tmpfs / --ro-bind /usr /usr --symlink usr/lib /lib \
  --symlink usr/lib64 /lib64 --symlink usr/bin /bin \
  --unshare-user --uid 1000 --gid 1000 --unshare-net --unshare-pid \
  --proc /proc --dev /dev --die-with-parent --dir /tmp --dir /runtime \
  --ro-bind "$RUNTIME" /runtime --dir /control --dir /bridge \
  --ro-bind "$PWD/host-stream-smoke.mjs" /tmp/test.mjs \
  --ro-bind "$PWD/../sandbox/launcher.mjs" /launcher.mjs \
  --dir /runtime-bin --ro-bind "$NODE" /runtime-bin/node -- /runtime-bin/node /tmp/test.mjs
```

The test does not cover two viewport sizes, Hub routing, session authorization,
malicious pages, or production deployment. Per-generation attestation and policy
inputs are checked against reviewed SHA-256 values in `runtime-build.mjs`; any
change requires review and updating those pins before a new build.
