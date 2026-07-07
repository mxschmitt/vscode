# cat-1MB terminal backend benchmark

Measures time to `cat` a ~1MB newline-heavy file through three terminal backends
as they'd sit inside VS Code (Electron 42.5.0 / Chromium 151):

1. **normal xterm.js** — **MEASURED** with real `@xterm/headless` (VT parse + grid/scroll)
2. **sharedTexture + Ghostty** — **MODELED** (libghostty not buildable in this session)
3. **native window + Electron/Chromium fork + Ghostty** — **MODELED** (fork not buildable)

## Run

```bash
node gen-payload.js   # writes payload.txt (~1MiB, ~66k short lines)
node bench.js         # prints table, writes results.json
```

## What's real vs modeled

Only backend 1 executes real terminal code — its parse time is measured over 5 runs by
feeding the payload in 64KB PTY-sized chunks and awaiting xterm's write callback (fires
when a chunk is fully parsed into the grid). This is the dominant CPU cost of `cat bigfile`.

Backends 2 and 3 are **transparent cost models anchored to the measured xterm baseline**:
- Ghostty's SIMD Zig parser is modeled at a conservative **3× xterm** parse throughput.
- The **sharedTexture present path** per-frame cost (GPU draw + `importSharedTexture` /
  cross-process `SharedImage` transfer + `getVideoFrame`/`texImage2D`/`release`) is derived
  from the pipeline verified in the local Electron source
  (`electron/shell/common/api/shared_texture/`).
- The **native-fork** path skips the VideoFrame round-trip (direct native surface present).

Every model constant is defined and commented in `bench.js` so the numbers are auditable.
`cat` is parse-bound, so the parse speedup dominates the end-to-end result; the present
model mainly separates backends 2 vs 3 (per-frame present cost), which is small for this
workload.

## Making backend 2 real

Build `libghostty-vt` (WASM or native N-API), feed it the same payload, measure its parse
time, and replace the modeled `ghosttyParse` in `bench.js` with the measurement. Validate
the present pipeline with the fake-producer sharedTexture spike described in
`../GHOSTTY_NATIVE_IN_DOM.md` (step 1): produce an animated GPU texture, transfer it, and
`drawImage` it into a sandboxed-renderer `<canvas>` at 60Hz.
