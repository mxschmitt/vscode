# Native libghostty rendering inside the VS Code DOM — it's possible, and without a Chromium fork

## TL;DR

You do **not** need to patch Chromium to put native GPU-rendered content inside the
Chromium DOM. Electron already ships the exact seam: the `sharedTexture` module
(Electron 41+, and **VS Code bundles Electron 42.5.0 / Chromium 151**). It takes a
native GPU handle — macOS `IOSurfaceRef`, Windows D3D11 NT `HANDLE`, Linux dmabuf FDs —
and hands it to the renderer as a standard **`VideoFrame`**, which draws **zero-copy**
into a `<canvas>` (WebGL/WebGPU/`drawImage`). A `<canvas>` is a DOM node. That is
"native window inside the browser," achieved through the compositor instead of fighting it.

Ghostty renders its terminal grid to an offscreen GPU texture → that texture is shared →
the renderer imports it as a `VideoFrame` → we paint it onto the terminal `<canvas>`.
It composites, clips, scrolls, and z-orders like any other DOM element, because to
Chromium it *is* one.

## Why the "impossible" verdict was wrong (and what it missed)

The blocker everyone cites is real: **a DOM element owns no OS GPU surface, and
Chromium's Viz/cc compositor exclusively owns the renderer window's framebuffer.** You
cannot hand the compositor a raw Metal/GL surface and say "composite this div from my
output." True.

But that framing assumes the *only* way in is a raw native surface. Chromium already has
a first-class citizen for "externally-produced GPU content that participates in
compositing": **`SharedImage` → `VideoFrame` → media/canvas pipeline.** That's how
`<video>`, WebRTC, and camera frames get GPU content on screen without a fork. Electron's
`sharedTexture` module (authored upstream, MIT, `electron_api_shared_texture.cc`) opens
that door to *arbitrary* externally-created textures.

## The exact source seam (verified in `/home/maxshmi/Developer/tmp/electron-src/src`)

| Fact | Location |
|---|---|
| `sharedTexture` binding is registered for **all processes** (browser + renderer) | `electron/shell/common/node_bindings.cc:107` (`V(electron_common_shared_texture)`) |
| GPU interface resolves in the **renderer** via Blink's shared GPU context, not just browser | `electron_api_shared_texture.cc:56,69` (`blink::SharedGpuContext::…`) |
| `ImportSharedTexture` accepts `IOSurfaceRef` / NT `HANDLE` / dmabuf | `electron_api_shared_texture.cc:657`, struct `:541-556` |
| Handle → `SharedImage` → **`VideoFrame`** (`WrapSharedImage`) | `CreateVideoFrame`, `:228-249` |
| Renderer JS API is exposed even under **`sandbox: true`** | `electron/lib/sandboxed_renderer/api/module-list.ts:19` |
| Renderer receiver API (`setSharedTextureReceiver` → `getVideoFrame`) | `electron/lib/renderer/api/shared-texture.ts:16-32` |
| Main→renderer transfer with SyncToken lifetime mgmt | `electron/lib/browser/api/shared-texture.ts` (`sendSharedTexture`) |
| README blesses producing the texture in-renderer too | `electron/shell/common/api/shared_texture/README.md:45` |
| **VS Code bundles Electron 42.5.0** (has this API) | `vscode/package.json` → `"electron": "42.5.0"` |
| VS Code workbench renderer is sandboxed | `vscode/src/vs/platform/windows/electron-main/windows.ts:161` (`sandbox: true`) |

## The one real constraint, and how it shapes the design

VS Code's workbench renderer is `sandbox: true`, so it **cannot load a native node addon
directly**. That means Ghostty's native code (Zig → C ABI → N-API) cannot run *in* the
renderer. Fine — it doesn't need to. Two clean options:

- **Option A (recommended): Ghostty runs in a Node context (main or a dedicated
  utility/helper process) that has a GPU context.** It renders to an offscreen texture,
  imports it via `sharedTexture.importSharedTexture`, then `sendSharedTexture(frame, …)`
  transfers the `SharedImage` reference to the sandboxed workbench renderer, which calls
  `getVideoFrame()` and paints it. Cross-process `SyncToken` handshaking is already
  implemented for us (`setReleaseSyncToken` / `getFrameCreationSyncToken`).
- **Option B: a single unsandboxed renderer** hosting only the terminal, with the addon
  loaded in-renderer (README path). Simpler texture flow (no cross-process transfer) but
  weakens VS Code's sandbox posture — not worth it for the main window.

Either way **no Chromium patch and no Electron patch is required for the render path.**
A fork only becomes attractive if we want to skip the per-frame `VideoFrame`
create/import/release churn with a persistent pooled path — an optimization, not a
prerequisite (see "Optional Electron patch" below).

## End-to-end architecture (Option A)

```
┌─ Ghostty host process (Node/N-API, has GPU ctx) ─────────────────────┐
│  libghostty renderer → offscreen FBO/texture (Metal / GL / Vulkan)   │
│  wrap as IOSurface / D3D11 shared NT HANDLE / dmabuf                  │
│  sharedTexture.importSharedTexture({ handle, pixelFormat, codedSize })│
│  sharedTexture.sendSharedTexture(workbenchFrame, textureId, dirtyRect)│
└───────────────────────────┬──────────────────────────────────────────┘
                            │  (Chromium IPC moves the SharedImage ref, zero-copy)
┌───────────────────────────▼──────────────────────────────────────────┐
│  Workbench renderer (sandbox:true)                                     │
│  sharedTexture.setSharedTextureReceiver(({importedSharedTexture}) => { │
│     const vf = importedSharedTexture.getVideoFrame();                  │
│     gl.texImage2D(…, vf);  // or ctx2d.drawImage(vf,…)                 │
│     vf.close(); importedSharedTexture.release();                      │
│  })                                                                    │
│  <canvas class="ghostty-terminal"> lives in the terminal DOM, so it    │
│  clips/scrolls/z-orders under the command palette, hovers, splits.     │
└────────────────────────────────────────────────────────────────────────┘
```

PTY bytes still flow through VS Code's existing PTY host over IPC — Ghostty consumes
`onProcessData` and emits `onData`, exactly where xterm.js sits today. Input, focus, IME,
and the accessibility tree stay in the DOM: the `<canvas>` is focusable, and we keep a
transparent overlay (or the existing a11y buffer) for screen readers, selection
hit-testing, and link/decoration positioning.

## What this buys vs. the WASM path

- **Real native GPU rendering** (Metal/GL/Vulkan), Ghostty's actual renderer — ligatures,
  glyph cache, damage tracking — not a WebGL reimplementation.
- No porting Ghostty's GPU backend to WebGL/WebGPU (Path B in the earlier study).
- The terminal element behaves like any DOM node for layout/compositing — no overlay
  window z-order/occlusion/HiDPI nightmare (Path C1).

## What still has to be built (honest cost)

1. **Ghostty offscreen-render + texture-export entry point.** libghostty's embeddable GPU
   surface API is alpha/unreleased; today you'd likely drive Ghostty's renderer against a
   caller-provided FBO/texture yourself, or start with `libghostty-vt` for state + a thin
   custom GPU pass. This is the biggest upstream-maturity risk.
2. **Zig → C-ABI → N-API addon**, built cross-platform into VS Code's prebuild. Niche
   tooling; unproven at VS Code's release scale.
3. **Per-frame lifetime discipline.** Textures rotate from a small pool; `getVideoFrame()`
   → use → `close()`/`release()` promptly or you stall or corrupt frames. The SyncToken
   plumbing exists but must be driven correctly.
4. **Damage/dirty-rect protocol** across the transfer so we don't ship full frames at
   120fps when one cell changed.
5. **Reproduce the coupled feature surface** (links, decorations, shell-integration marks,
   a11y buffer, find, selection, serialize/reflow) — same list as any xterm swap; keep
   `@xterm/headless` in the PTY host for serialize/revive to start.
6. **Input/IME/focus** wiring from the canvas back into Ghostty over IPC.

## Optional Electron patch (only if we want to go further than the public API)

The public path re-imports a `VideoFrame` each frame. If profiling shows that churn hurts
at HiDPI/120fps, a small, upstreamable Electron patch would add a **persistent imported
texture** you bind once as a WebGL/WebGPU external image and re-present on each Ghostty
damage signal, updating only the `SyncToken`. This lives entirely in
`electron_api_shared_texture.cc` (add a `bindPersistent()` returning a stable
`GLuint`/`WGPUTexture` view over the `ClientSharedImage`) — **still no Chromium fork**,
because `SharedImage` already supports `SHARED_IMAGE_USAGE_GLES2_READ` /
`WEBGPU_READ` on the imported image (`electron_api_shared_texture.cc:731-742`).

A genuine Chromium change would only be needed for the theoretical "hand the cc/Viz
compositor my raw native surface as a layer" approach (a `SurfaceLayer` /
`TextureLayer`-backed DOM element fed by an external mailbox). That's more invasive and
unnecessary given the `VideoFrame` route already composites correctly.

## Concrete first spike (smallest thing that proves it)

1. **Prove the pipe with a fake producer (no Ghostty).** In a scratch Electron 42 app,
   main process: create an `IOSurface`/D3D texture, fill it with an animated gradient via
   GL, `importSharedTexture` + `sendSharedTexture` to a sandboxed renderer; renderer:
   `getVideoFrame()` → `drawImage` onto a `<canvas>`. **Goal: a live GPU-produced gradient
   animating inside a DOM canvas at 60fps, zero readback.** This validates the entire
   architecture with none of the Ghostty risk.
2. **Swap the fake producer for Ghostty** rendering to that same offscreen texture; pipe a
   real PTY through VS Code's PTY host. Measure frame latency + CPU vs. the xterm-webgl
   path under `cat bigfile` / `yes` / tmux.
3. **Seal the `XtermTerminal` seam** in VS Code (make `.raw`/`_core` private behind wrapper
   methods) so the Ghostty backend can slot in behind the flag — valuable refactor
   regardless.
4. Only then start re-backing links/decorations/find/serialize behind the flag.

Gate the whole effort on step 1 (proves feasibility in ~days) and step 2's benchmark
(proves it's *worth it* over xterm-webgl).
```
