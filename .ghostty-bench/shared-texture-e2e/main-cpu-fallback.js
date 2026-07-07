'use strict';
/**
 * sharedTexture terminal benchmark — CPU-bitmap fallback for headless/no-GPU
 *
 * Same architecture as main.js but uses Electron's software OSR paint event
 * (delivers NativeImage pixel buffers) instead of GPU shared textures.
 * This measures the REAL full pipeline:
 *   PTY data → xterm parse+render → Chromium compositor → bitmap → IPC → canvas paint
 *
 * On a GPU machine, swap this for main.js (shared texture = zero-copy GPU path).
 * The difference between the two IS the sharedTexture win.
 *
 * Also runs a pure-parse baseline for comparison (headless xterm, no rendering).
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const PAYLOAD = path.join(__dirname, '..', 'payload.txt');
if (!fs.existsSync(PAYLOAD)) {
  console.error('payload.txt not found — run `node gen-payload.js` first');
  process.exit(1);
}

const SHOW_WINDOWS = process.argv.includes('--show');
const payloadSize = fs.statSync(PAYLOAD).size;

app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('use-gl', 'swiftshader');

app.whenReady().then(async () => {
  // ─── Phase 1: Pure parse baseline (headless xterm, no rendering) ───────────
  console.log('Phase 1: Measuring pure xterm parse (headless, no rendering)...');
  const { Terminal } = require('@xterm/headless');
  const data = fs.readFileSync(PAYLOAD, 'latin1');
  const CHUNK = 64 * 1024;
  const REPEATS = 5;
  const parseTimes = [];

  for (let r = 0; r < REPEATS; r++) {
    const term = new Terminal({ cols: 120, rows: 30, scrollback: 1000 });
    const t0 = performance.now();
    for (let off = 0; off < data.length; off += CHUNK) {
      await new Promise(res => term.write(data.slice(off, off + CHUNK), res));
    }
    parseTimes.push(performance.now() - t0);
    term.dispose();
  }
  const parseMedian = [...parseTimes].sort((a, b) => a - b)[Math.floor(parseTimes.length / 2)];
  console.log(`  Parse times: ${parseTimes.map(t => t.toFixed(1)).join(', ')} ms`);
  console.log(`  Median: ${parseMedian.toFixed(1)} ms`);

  // ─── Phase 2: Full OSR render pipeline (parse + GPU render + bitmap transfer) ──
  console.log('\nPhase 2: OSR terminal (parse + software render + bitmap IPC)...');

  const osr = new BrowserWindow({
    width: 800,
    height: 600,
    show: SHOW_WINDOWS,
    webPreferences: {
      offscreen: true,  // software bitmap OSR (no useSharedTexture needed)
      nodeIntegration: true,
      contextIsolation: false
    }
  });
  osr.webContents.setFrameRate(60);

  // Register ALL IPC listeners BEFORE loading any pages (avoids race conditions)
  const osrReadyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('OSR load timeout')), 10000);
    ipcMain.once('osr-ready', () => { clearTimeout(timer); resolve(); });
    ipcMain.once('osr-error', (ev, msg) => { clearTimeout(timer); reject(new Error(msg)); });
  });
  const rendererReadyPromise = new Promise(resolve => {
    ipcMain.once('renderer-ready', resolve);
  });

  let frameCount = 0;
  let lastFrameTime = 0;
  let benchStartTime = 0;
  let totalBitmapBytes = 0;

  // Consumer window (sandboxed)
  const consumer = new BrowserWindow({
    width: 800,
    height: 600,
    show: SHOW_WINDOWS,
    webPreferences: {
      sandbox: true,
      preload: path.join(__dirname, 'preload-cpu.js')
    }
  });

  osr.webContents.on('paint', (event, dirty, image) => {
    // `image` is a NativeImage — this is the software-rendered frame.
    // In the GPU path, this would be a zero-copy shared texture instead.
    const bitmap = image.toBitmap();
    const size = image.getSize();
    totalBitmapBytes += bitmap.length;
    frameCount++;
    lastFrameTime = Date.now();

    // Send bitmap to consumer renderer for canvas paint (simulates the
    // VideoFrame path — same IPC hop, but CPU pixels instead of GPU handle)
    consumer.webContents.send('paint-frame', {
      width: size.width,
      height: size.height,
      bitmap: bitmap.toString('base64')
    });
  });

  // Load pages now — listeners are already registered
  await consumer.loadFile(path.join(__dirname, 'renderer.html'));
  await osr.loadFile(path.join(__dirname, 'osr-terminal.html'));

  await osrReadyPromise;
  console.log('  OSR terminal ready.');
  await rendererReadyPromise;
  console.log('  Consumer renderer ready.');

  console.log('  Starting data feed...');
  benchStartTime = Date.now();
  osr.webContents.send('start-benchmark', PAYLOAD);

  // Wait for parse completion from OSR
  const osrParseMs = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      console.log(`  WARNING: OSR timed out. Frames so far: ${frameCount}`);
      reject(new Error('OSR timeout'));
    }, 30000);
    ipcMain.once('osr-parse-done', (event, ms) => {
      clearTimeout(timer);
      resolve(ms);
    });
    ipcMain.once('osr-error', (event, msg) => {
      clearTimeout(timer);
      reject(new Error(msg));
    });
  });

  // Wait for final frames to flush
  await new Promise(resolve => setTimeout(resolve, 1000));

  const e2eMs = lastFrameTime - benchStartTime;

  // ─── Results ────────────────────────────────────────────────────────────────
  console.log('\n' + '═'.repeat(70));
  console.log('  sharedTexture Terminal Benchmark — E2E MEASUREMENT');
  console.log('  (CPU bitmap fallback — real pipeline, software renderer)');
  console.log('═'.repeat(70));
  console.log(`  Payload:             ${payloadSize} bytes (${(payloadSize / 1024).toFixed(0)} KB)`);
  console.log(`  Grid:                120×30`);
  console.log('');
  console.log('  Backend 1: xterm headless (parse-only, no render)');
  console.log(`    Parse (median):    ${parseMedian.toFixed(1)} ms`);
  console.log(`    Throughput:        ${(payloadSize / (1024*1024) / (parseMedian / 1000)).toFixed(1)} MB/s`);
  console.log('');
  console.log('  Backend 2: OSR xterm (parse + render + bitmap IPC + canvas paint)');
  console.log(`    Parse in OSR:      ${osrParseMs.toFixed(1)} ms`);
  console.log(`    E2E (→ canvas):    ${e2eMs} ms`);
  console.log(`    Frames rendered:   ${frameCount}`);
  console.log(`    Bitmap data xfr:   ${(totalBitmapBytes / (1024*1024)).toFixed(1)} MB`);
  console.log(`    E2E throughput:    ${(payloadSize / (1024*1024) / (e2eMs / 1000)).toFixed(1)} MB/s`);
  console.log('');
  console.log('  Pipeline overhead (render + IPC vs parse-only):');
  console.log(`    ${(e2eMs - parseMedian).toFixed(1)} ms additional (${((e2eMs / parseMedian - 1) * 100).toFixed(0)}% overhead)`);
  console.log('');
  console.log('  NOTE: On a GPU machine with useSharedTexture, the bitmap IPC is replaced');
  console.log('  by zero-copy GPU texture transfer (VideoFrame). Expected to eliminate most');
  console.log('  of the bitmap serialization/transfer overhead shown above. Run main.js');
  console.log('  on macOS arm64 or Linux with /dev/dri for the real GPU path.');
  console.log('═'.repeat(70));

  const results = {
    backend: 'OSR xterm → bitmap IPC → canvas (CPU fallback for sharedTexture)',
    measured: true,
    noGpu: true,
    note: 'SharedTexture (GPU zero-copy) unavailable; CPU bitmap path measures same pipeline minus zero-copy gain',
    payloadBytes: payloadSize,
    parseOnlyMs: parseMedian,
    osrParseMs,
    frameCount,
    totalBitmapMB: totalBitmapBytes / (1024*1024),
    e2eMs,
    pipelineOverheadMs: e2eMs - parseMedian,
    throughputMBps: payloadSize / (1024*1024) / (e2eMs / 1000),
    electronVersion: process.versions.electron,
    chromiumVersion: process.versions.chrome,
    platform: process.platform,
    arch: process.arch
  };
  fs.writeFileSync(path.join(__dirname, '..', 'shared-texture-results.json'),
    JSON.stringify(results, null, 2));
  console.log('\nwrote shared-texture-results.json');
  app.quit();
});

app.on('window-all-closed', () => app.quit());
