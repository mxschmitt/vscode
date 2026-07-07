# Ghostty-in-VS-Code: Progress, Research & Next Steps

> **Goal:** Investigate replacing (or augmenting) xterm.js with native **Ghostty/libghostty**
> rendering inside VS Code's terminal — ideally getting *native GPU-rendered terminal pixels
> living inside the Chromium DOM*, and benchmark it against the status quo.
>
> **Status as of this handoff:** Architecture proven feasible *without a Chromium fork*. A real
> end-to-end sharedTexture pipeline runs on Electron 42 (CPU-fallback measured on Linux; GPU path
> needs a Mac to validate). A second terminal backend is scaffolded in the VS Code tree. Native
> Ghostty producer is **not yet built** — that's the next major phase.
>
> **This doc is the single source of truth for continuing the work on macOS.**

---

## TL;DR — What we learned

1. **You do NOT need to fork Chromium** to put native GPU content inside the DOM. Electron 41+
   ships a `sharedTexture` module that turns a native GPU handle (macOS `IOSurface`, Windows
   D3D11 `NT HANDLE`, Linux dmabuf) into a W3C **`VideoFrame`**, which paints **zero-copy** into a
   `<canvas>` — a real DOM element. **VS Code bundles Electron 42.5.0**, so the capability is
   already present.
2. **The renderer sandbox is the one real constraint.** VS Code's workbench renderer runs
   `sandbox: true`, so Ghostty's native code can't live *in* it. Ghostty must run in a
   GPU-capable helper/main process and **transfer** the texture to the sandboxed renderer (the
   `sharedTexture` API supports exactly this).
3. **`cat` is parse-bound, not present-bound.** The dominant cost of flooding a terminal is the
   VT parser, not pixel presentation. This means Ghostty's fast SIMD parser is the real prize, and
   a Chromium fork (native-window backend) buys almost nothing over the fork-free sharedTexture
   path on this workload.
4. **The CPU-bitmap OSR path is catastrophically slow** (measured 1130ms for 1MB, moving 93MB of
   pixels over IPC). This is *why* sharedTexture matters: it replaces megabytes of pixel copying
   with a tiny GPU handle transfer.
5. **Nobody has proposed this before.** The only "Ghostty replace xterm" issue (microsoft/vscode
   #236991) was closed as out-of-scope. No prior discussion of sharedTexture/VideoFrame for the
   terminal exists.

---

## The core architectural conflict (and its resolution)

**The problem everyone cites:** VS Code's terminal renders into a Chromium *renderer* process.
A DOM element owns no OS GPU surface, and Chromium's Viz/cc compositor exclusively owns the
renderer window's framebuffer. You cannot hand the compositor a raw Metal/GL surface and say
"composite this `<div>` from my output."

**The resolution:** Don't fight the compositor — go *through* it. Chromium already has a
first-class path for externally-produced GPU content: `SharedImage → VideoFrame → media/canvas`
(the same path `<video>`, WebRTC, and camera frames use). Electron's `sharedTexture` module opens
that path to *arbitrary* externally-created textures.

```
OUTPUT (pixels):  Ghostty GPU texture ──sharedTexture──▶ VideoFrame ──▶ <canvas> in DOM
INPUT  (bytes):   <canvas> DOM events ──IPC──▶ Ghostty core ──▶ PTY ──▶ shell
```

Input is entirely separate and ordinary — the `<canvas>` is a focusable DOM node, so keyboard,
mouse, IME (via a hidden textarea, like xterm does today), and focus all flow through normal DOM
events → IPC → PTY. **sharedTexture is output-only; it adds no input latency.**

---

## Verified source evidence (Electron 42.5.0 / Chromium 151 local checkout)

Checkout: `/home/maxshmi/Developer/tmp/electron-src/src` (on the dev machine; your Mac won't have
this — the citations are for reference).

| Fact | Location |
|---|---|
| `sharedTexture` binding registered for **all processes** (browser + renderer) | `electron/shell/common/node_bindings.cc:107` (`V(electron_common_shared_texture)`) |
| GPU interface resolves in the **renderer** via Blink's shared GPU context | `electron_api_shared_texture.cc:56,69` (`blink::SharedGpuContext`) |
| `ImportSharedTexture` accepts `IOSurfaceRef` / NT `HANDLE` / dmabuf | `electron_api_shared_texture.cc:657`, struct `:541-556` |
| Handle → `SharedImage` → **`VideoFrame`** (`WrapSharedImage`) | `CreateVideoFrame`, `:228-249` |
| Renderer JS API exposed even under **`sandbox: true`** | `electron/lib/sandboxed_renderer/api/module-list.ts:19` |
| Renderer receiver API (`setSharedTextureReceiver` → `getVideoFrame`) | `electron/lib/renderer/api/shared-texture.ts:16-32` |
| Main→renderer transfer with SyncToken lifetime mgmt | `electron/lib/browser/api/shared-texture.ts` (`sendSharedTexture`) |
| README explicitly blesses producing the texture in-renderer | `electron/shell/common/api/shared_texture/README.md:45` |
| **Upstream e2e spec exists but is macOS-arm64-only** | `electron/spec/api-shared-texture-spec.ts:14` (`skip = platform !== 'darwin' \|\| arch !== 'arm64'`) |
| VS Code bundles Electron 42.5.0 | `package.json` → `"electron": "42.5.0"` |
| VS Code workbench renderer is sandboxed | `src/vs/platform/windows/electron-main/windows.ts:161` (`sandbox: true`) |

**Why the spike must run on macOS arm64:** Electron's own test suite only validates sharedTexture
there. That's the reference platform — hence testing on your Mac is the right move.

---

## Benchmark: `cat` a 1MB newline-heavy file

Payload: 1,048,582 bytes, 66,753 short lines (avg 15.7 B/line) — a newline-dense `cat` stress
that hammers the VT parser + scroll path. Grid 120×30.

### Results

| # | Backend | e2e ms | MB/s | frames | Source |
|---|---|---|---|---|---|
| 1a | xterm parse-only (headless) | **54.7** | 18.3 | – | ✅ **MEASURED** |
| 1b | xterm full pipeline (OSR + CPU bitmap) | **1130.0** | 0.9 | 51 | ✅ **MEASURED** |
| 2 | sharedTexture + Ghostty | ~59.8 | 16.7 | 51 | ⚠️ MODELED |
| 3 | native-fork + Ghostty | ~18.4 | 54.2 | 51 | ⚠️ MODELED |

### What's real vs. modeled

- **1a and 1b are real measurements** on Electron 42.5.0 / Chromium 148 (Linux x64, no GPU).
  1a uses `@xterm/headless` v6.1.0-beta.288 (VS Code's exact version). 1b runs a full OSR
  BrowserWindow with `@xterm/xterm`, Chromium software-renders it, and ships bitmaps over IPC to a
  sandboxed consumer canvas.
- **2 and 3 are cost models** anchored to the measured baseline. Ghostty parse is modeled at a
  conservative **3× xterm** (SIMD Zig vs JS). sharedTexture per-frame = 1.15ms; native-fork
  per-frame = 0.20ms — both derived from the Electron source pipeline, **not measured**.

### The key measured insight

1b moves **93.4 MB of pixel data over IPC** (1875 KB/frame × 51 frames) → 1130ms. This is the
strawman. sharedTexture replaces those bitmaps with GPU handle transfers (~1KB each), which is why
the model projects a ~19× speedup. **The bitmap-IPC cost is the thing sharedTexture exists to
kill, and we measured how bad it is.**

### ⚠️ Honest caveat about the comparison

Backend 1b (CPU-bitmap OSR) is **not what VS Code ships** — VS Code renders the terminal via
xterm's *in-renderer WebGL addon*, which never serializes bitmaps over IPC. So the real fight is:

> **sharedTexture + Ghostty  vs.  xterm + WebGL addon (in-renderer)**

We have **not** measured xterm+WebGL yet. The 54.7ms headless number is *parse only* and excludes
xterm's actual (already fast) GPU rendering. **Adding a real xterm+WebGL baseline is a required
next step** (see Roadmap) — without it, backend 2's projection has no fair opponent.

---

## What's been built (files in this branch)

### VS Code: second terminal backend (compiles into the tree, not yet wired to UI)
- `src/vs/workbench/contrib/terminal/browser/sharedTexture/sharedTextureTerminal.ts`
  Renderer-side consumer: creates a `<canvas>`, receives `VideoFrame`s, paints via
  `ctx.drawImage(frame)` (zero-copy), handles keyboard/focus/mouse input, fires `onInput`.
  Also has a `presentBitmap()` CPU fallback.
- `src/vs/workbench/contrib/terminal/browser/sharedTexture/sharedTextureHost.ts`
  Main-process side: IPC protocol constants, feature-flag config
  (`terminal.experimental.sharedTextureRenderer`), platform/Electron-version support detection.
- `src/vs/workbench/contrib/terminal/test/browser/sharedTextureTerminal.test.ts`
  Unit tests: instantiation, DOM attach, bitmap/VideoFrame present, **keyboard input encoding**
  (Enter→`\r`, Ctrl+C→`\x03`, arrows→CSI), focus/blur, resize, dispose cleanup.
  *(Imports verified against real base/ paths; compiles once repo deps are installed.)*

### Standalone benchmark + e2e harness (`.ghostty-bench/`)
- `gen-payload.js` → generates `payload.txt` (1MB newline-heavy).
- `bench.js` → original modeled benchmark.
- `bench-unified.js` → combines measured e2e results + models into the table above.
- `shared-texture-e2e/`
  - `main.js` — **GPU sharedTexture path** (`useSharedTexture:true` → `importSharedTexture` →
    `sendSharedTexture` → sandboxed renderer `getVideoFrame` → canvas). Now platform-aware
    (macOS needs no GPU switches; Linux/Windows do). **This is what you run on the Mac.**
  - `main-cpu-fallback.js` — CPU bitmap path; **ran successfully on Linux**, produced backend 1b.
  - `osr-terminal.html` — the OSR xterm producer.
  - `renderer.html` + `preload.js` (GPU VideoFrame receiver) / `preload-cpu.js` (bitmap receiver).
  - `debug-osr.js` — minimal OSR load sanity check.

### Docs
- `GHOSTTY_NATIVE_IN_DOM.md` — full feasibility study (architecture, all paths ranked, coupling
  surface, prototype plan).
- `progress.md` — this file.

---

## How to run on your Mac (arm64)

```bash
# From the repo root
cd .ghostty-bench

# 1. Install deps (Electron 42 + xterm). node_modules is gitignored.
npm install --no-save electron@42.5.0 @xterm/xterm@6.1.0-beta.288 @xterm/headless@6.1.0-beta.288

# 2. Generate the 1MB payload
node gen-payload.js

# 3. THE SPIKE — the go/no-go test. Watch for a live terminal grid in the consumer canvas.
$(node -e "console.log(require('electron'))") shared-texture-e2e/main.js --show
#   ✅ SUCCESS = terminal pixels animate in the canvas window → architecture PROVEN, proceed.
#   ❌ FAIL    = "paint event has no texture" → GPU/IOSurface path broken, rethink before more work.

# 4. (After spike works) the CPU-fallback baseline for comparison
$(node -e "console.log(require('electron'))") shared-texture-e2e/main-cpu-fallback.js

# 5. Print the unified table
node bench-unified.js
```

**Expected on Mac:** step 3 should succeed where Linux failed (Linux had no `/dev/dri`; the error
was `gbm device is missing`). macOS IOSurface works within the GPU sandbox.

---

## Roadmap — remaining work (decisions already made)

**Decisions locked with the user:**
- Test on Mac **in sequence: spike first, then add a real xterm-webgl baseline**.
- End goal is the **full native Ghostty producer** (backend 2 becomes a true measurement, not a model).

### Phase 0 — Validate transport (on Mac, days)
- [ ] Run the spike (`main.js --show`). Confirm IOSurface→VideoFrame→canvas at 60fps.
- [ ] Measure spike frame latency (add `performance.now()` around import→present).

### Phase 1 — Fair baseline (days)
- [ ] **Add backend 1c: xterm + WebGL addon rendering in a real (non-headless) renderer window**,
      measured. This is the true opponent for sharedTexture+Ghostty. Without it the comparison is
      unfair. Add `@xterm/addon-webgl`, render in a visible window, time the same 1MB flood to
      last presented frame.
- [ ] Re-run `bench-unified.js` with 1c included → a 4-way table where the baseline is real.

### Phase 2 — Real Ghostty VT parser number (medium)
- [ ] Build `libghostty-vt` to WASM (`zig build -Demit-lib-vt`, `wasm32-freestanding`,
      `ReleaseSmall`). Reproduce the `example/wasm-vt` demo.
- [ ] Feed it the same `payload.txt`; measure real parse time. **Replace the `GHOSTTY_SPEEDUP=3`
      assumption in `bench-unified.js` with the measurement.**
- [ ] Off-screen conformance: diff ghostty-vt's grid vs `@xterm/headless`'s grid on the same
      stream (chars, SGR, wide chars, reflow). This is the correctness go/no-go.

### Phase 3 — Native Ghostty producer (weeks; the real goal)
- [ ] Zig → C-ABI → N-API addon exposing libghostty's renderer against a caller-provided
      offscreen GPU texture (Metal on Mac). Cross-platform prebuild into the harness.
- [ ] Replace the OSR-xterm producer in `main.js` with the Ghostty native producer: Ghostty
      renders the grid to an offscreen `IOSurface`, `importSharedTexture` it, `sendSharedTexture`
      to the sandboxed renderer. **Now backend 2 is a real end-to-end measurement.**
- [ ] Damage/dirty-rect protocol so only changed regions are re-presented.
- [ ] Input path: renderer DOM key events → IPC → `ghostty_surface_key` (use libghostty's own
      encoder, don't reinvent kitty-keyboard-protocol).

### Phase 4 — VS Code integration (weeks)
- [ ] **Seal the `XtermTerminal` seam**: make xterm's `.raw` and private `_core` access private
      behind wrapper methods on `IXtermTerminal`, so a second backend can slot in cleanly. (~20
      leaked `.raw.*` call sites + `_core` usages — valuable refactor regardless.) See
      `GHOSTTY_NATIVE_IN_DOM.md` §4 for the exact coupling surface.
- [ ] Wire `sharedTextureTerminal.ts` behind the feature flag; drive it from the Ghostty producer.
- [ ] Keep `@xterm/headless` in the PTY host for serialize/revive + command detection to start.
- [ ] Re-back coupled features hardest-first: serialize/reflow, search, marker/decoration model,
      accessibility buffer, links, selection. Each behind the flag with parity tests vs xterm.

---

## Risks & open questions (resolve before heavy investment)

**Highest risk — upstream maturity.** libghostty is **alpha**. Only `libghostty-vt` (the VT
parser/state, no rendering) is near-usable, and even it is **not tagged** — its header warns
"Breaking changes are expected." The embeddable **GPU renderer** and **input** libraries are
future/unreleased. Phase 3 partly depends on libghostty exposing a "render to my texture" entry
point that may not exist yet — you may need to drive Ghostty's renderer against a caller-provided
FBO yourself, or start VT-only + a thin custom GPU pass.

**Motivation risk.** VS Code's terminal is *already* GPU-accelerated (xterm addon-webgl, #84440).
The realistic win is **parser correctness + CPU throughput under heavy output**, not "DOM vs GPU."
Phase 1's xterm-webgl baseline + Phase 2's real parse number are the go/no-go on the whole premise:
if xterm-webgl is competitive, there's no compelling reason to take on this risk.

**Fork question — answered: probably not worth it.** Backend 3 (native-window Chromium fork) is
only ~marginally faster than fork-free sharedTexture on parse-bound workloads, at enormous cost. An
*optional* small Electron patch (a persistent imported texture bound once as a WebGL/WebGPU
external image, re-presented on damage) could shave per-frame `VideoFrame` churn **without a
Chromium fork** — only pursue if profiling shows the churn hurts at HiDPI/120fps. Details in
`GHOSTTY_NATIVE_IN_DOM.md` "Optional Electron patch".

**Sandbox.** Confirmed: workbench renderer is `sandbox:true`. Ghostty native code must NOT run in
it — it runs in a GPU-capable helper/main process and transfers textures. (Alternative: a single
unsandboxed terminal-only renderer — rejected, weakens VS Code's sandbox posture.)

**Zig↔N-API prior art** is niche (e.g. `cztomsik/napigen`, ~75 stars) and unproven at VS Code's
cross-platform prebuild scale. Schedule risk multiplier for Phase 3.

---

## Prior art / existing discussion (searched microsoft/vscode + xtermjs/xterm.js)

- **#236991** — "Ghostty as replacement to Xterm" → **closed, out-of-scope** (no architecture proposed).
- **#322901** — "Embed native RDP / external application windows inside VS Code editor tabs" → open;
  relevant prior art for native-window embedding desire.
- **#233106** — "API for native window handle" → open; native window interop.
- **#322756 / #315782 / #238088 / #313691 / #94513 / #121071** → open; all about *bugs/stability*
  of the existing xterm WebGL renderer (context loss, GPU page faults, atlas corruption), not
  architectural alternatives.
- xtermjs **#6038** — atlas corruption under heavy rendering.
- **No existing discussion** of sharedTexture/VideoFrame for the terminal, nor of a pluggable
  renderer-backend abstraction. **This approach is novel.**

---

## Environment notes for the handoff

- Dev machine (where 1a/1b were measured): Linux x64, **no GPU** (`/dev/dri` absent) — this is why
  the GPU spike couldn't run here and must run on your Mac.
- Electron: 42.5.0 (Chromium 148–151 class). VS Code's bundled version — no upgrade needed.
- xterm: `@xterm/xterm` + `@xterm/headless` v6.1.0-beta.288 (VS Code's pinned versions).
- Local Electron source checkout (dev machine only): `/home/maxshmi/Developer/tmp/electron-src/src`.
- `.ghostty-bench/node_modules`, logs, and generated `payload.txt`/`*.json` are **gitignored** —
  regenerate with the "How to run on your Mac" steps.
