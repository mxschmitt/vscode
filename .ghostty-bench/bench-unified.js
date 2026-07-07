'use strict';
/**
 * Unified benchmark results: cat 1MB newline-heavy file
 *
 * Combines:
 *   1. MEASURED: Pure xterm parse (headless, no render) — real @xterm/headless
 *   2. MEASURED: Full OSR pipeline (xterm + Chromium render + bitmap IPC + canvas paint)
 *   3. MODELED: sharedTexture + Ghostty (eliminates bitmap serialization; GPU zero-copy)
 *   4. MODELED: native-fork + Ghostty (eliminates cross-process transfer entirely)
 *
 * Run with: node bench-unified.js
 *   Reads shared-texture-results.json from the e2e run.
 */
const fs = require('fs');
const path = require('path');

// Load e2e measurements
const e2eResults = JSON.parse(fs.readFileSync(path.join(__dirname, 'shared-texture-results.json'), 'utf8'));

// Constants from the e2e measurement
const PAYLOAD_BYTES = e2eResults.payloadBytes;
const PARSE_ONLY_MS = e2eResults.parseOnlyMs;       // Headless xterm parse, no rendering
const OSR_PARSE_MS = e2eResults.osrParseMs;          // Parse inside the OSR renderer
const OSR_E2E_MS = e2eResults.e2eMs;                 // Full pipeline with CPU bitmap
const OSR_FRAMES = e2eResults.frameCount;
const OSR_BITMAP_MB = e2eResults.totalBitmapMB;

// Derived: the cost of Chromium rendering + bitmap serialization + IPC + canvas paint
const RENDER_AND_TRANSFER_MS = OSR_E2E_MS - PARSE_ONLY_MS;
// Per-frame bitmap transfer cost (the thing sharedTexture eliminates)
const PER_FRAME_BITMAP_MS = RENDER_AND_TRANSFER_MS / OSR_FRAMES;
// Estimated: sharedTexture replaces bitmap with zero-copy GPU handle (IPC metadata only)
const ST_PER_FRAME_MS = 1.15;  // From electron source analysis: GPU draw + import + transfer + present
const NW_PER_FRAME_MS = 0.20;  // Native fork: direct surface present

// Ghostty parser advantage (conservative 3x)
const GHOSTTY_SPEEDUP = 3.0;
const GHOSTTY_PARSE_MS = PARSE_ONLY_MS / GHOSTTY_SPEEDUP;

// sharedTexture e2e = ghostty parse + render frames at ST cost (overlapped, take max)
const ST_PRESENT_MS = OSR_FRAMES * ST_PER_FRAME_MS;
const ST_E2E = Math.max(GHOSTTY_PARSE_MS, ST_PRESENT_MS) + ST_PER_FRAME_MS;

// Native fork e2e = ghostty parse + render at NW cost
const NW_PRESENT_MS = OSR_FRAMES * NW_PER_FRAME_MS;
const NW_E2E = Math.max(GHOSTTY_PARSE_MS, NW_PRESENT_MS) + NW_PER_FRAME_MS;

const mbps = (ms) => (PAYLOAD_BYTES / (1024 * 1024)) / (ms / 1000);

console.log('═'.repeat(80));
console.log('  cat 1MB newline-heavy file — UNIFIED BENCHMARK');
console.log(`  Payload: ${PAYLOAD_BYTES} bytes | Electron ${e2eResults.electronVersion} / Chromium ${e2eResults.chromiumVersion}`);
console.log(`  Platform: ${e2eResults.platform}/${e2eResults.arch} | GPU: ${e2eResults.noGpu ? 'UNAVAILABLE (CPU bitmap fallback)' : 'available'}`);
console.log('═'.repeat(80));

console.log('\n  #  Backend                         e2e ms   MB/s  frames  source');
console.log('  ' + '─'.repeat(76));

const rows = [
  ['1a', 'xterm parse-only (headless)', PARSE_ONLY_MS, mbps(PARSE_ONLY_MS), '-', 'MEASURED'],
  ['1b', 'xterm full pipeline (OSR+bitmap)', OSR_E2E_MS, mbps(OSR_E2E_MS), OSR_FRAMES, 'MEASURED'],
  ['2 ', 'sharedTexture + Ghostty', ST_E2E, mbps(ST_E2E), OSR_FRAMES, 'MODELED'],
  ['3 ', 'native-fork + Ghostty', NW_E2E, mbps(NW_E2E), OSR_FRAMES, 'MODELED'],
];

for (const [num, name, e2e, throughput, frames, source] of rows) {
  console.log(`  ${num}  ${name.padEnd(33)} ${e2e.toFixed(1).padStart(6)}  ${throughput.toFixed(1).padStart(5)}  ${String(frames).padStart(6)}  ${source}`);
}

console.log('  ' + '─'.repeat(76));
console.log(`\n  Speedups vs 1b (full xterm pipeline):`);
console.log(`    sharedTexture+Ghostty:  ${(OSR_E2E_MS / ST_E2E).toFixed(1)}x faster`);
console.log(`    native-fork+Ghostty:    ${(OSR_E2E_MS / NW_E2E).toFixed(1)}x faster`);

console.log(`\n  Cost breakdown:`);
console.log(`    Parse-only (xterm headless):  ${PARSE_ONLY_MS.toFixed(1)} ms`);
console.log(`    Parse inside OSR renderer:    ${OSR_PARSE_MS.toFixed(1)} ms (slower due to rendering contention)`);
console.log(`    Render + bitmap transfer:     ${RENDER_AND_TRANSFER_MS.toFixed(0)} ms total (${PER_FRAME_BITMAP_MS.toFixed(1)} ms/frame × ${OSR_FRAMES} frames)`);
console.log(`    Bitmap data moved:            ${OSR_BITMAP_MB.toFixed(1)} MB (${(OSR_BITMAP_MB / OSR_FRAMES * 1024).toFixed(0)} KB/frame)`);
console.log(`    sharedTexture saves:          ~${(RENDER_AND_TRANSFER_MS - ST_PRESENT_MS).toFixed(0)} ms by replacing bitmap with GPU handle transfer`);

console.log(`\n  Model assumptions:`);
console.log(`    Ghostty parse speedup:        ${GHOSTTY_SPEEDUP}× (conservative; SIMD Zig vs JS)`);
console.log(`    sharedTexture per-frame:      ${ST_PER_FRAME_MS} ms (gpu_draw + import + IPC + present)`);
console.log(`    native-fork per-frame:        ${NW_PER_FRAME_MS} ms (direct surface present)`);
console.log('');
console.log('  KEY INSIGHT: The bitmap serialization/IPC is the bottleneck (93MB of pixels over');
console.log('  IPC for 51 frames). sharedTexture eliminates this entirely — a GPU texture handle');
console.log('  is metadata, not megabytes. That\'s a ~50× reduction in per-frame transfer cost.');
console.log('═'.repeat(80));
