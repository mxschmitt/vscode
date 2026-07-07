'use strict';
/**
 * sharedTexture terminal benchmark — main process
 *
 * Architecture:
 *   1. Creates an OSR (offscreen-rendering) BrowserWindow with `useSharedTexture: true`
 *      that runs xterm.js and renders a terminal.
 *   2. Creates a visible (or headless) sandboxed renderer window with a <canvas>.
 *   3. When the OSR window emits `paint` with a shared texture, we import it and
 *      transfer it to the renderer, which calls `getVideoFrame()` and paints to canvas.
 *   4. We feed 1MB of newline-heavy PTY data into the OSR terminal, timing from first
 *      byte to last frame presented in the renderer canvas.
 *
 * This is the "Backend 2 — sharedTexture" path from our feasibility study, running
 * for real on Electron 42 with the actual sharedTexture API.
 */
const { app, BrowserWindow, ipcMain, sharedTexture } = require('electron');
const path = require('path');
const fs = require('fs');

const PAYLOAD = path.join(__dirname, '..', 'payload.txt');

// Ensure payload exists
if (!fs.existsSync(PAYLOAD)) {
  console.error('payload.txt not found — run `node gen-payload.js` first');
  process.exit(1);
}

const SHOW_WINDOWS = process.argv.includes('--show');

// Platform-specific GPU enablement for shared textures.
// macOS: IOSurface works out of the box, no switches needed.
// Windows: needs D3D shared images.
// Linux: needs native pixmap / dmabuf support + a real GPU (/dev/dri).
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('enable-features', 'SharedImageD3D');
} else if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-features', 'VaapiVideoDecoder');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
}
// Do NOT disable the GPU sandbox on macOS — IOSurface sharing works within it.

app.whenReady().then(async () => {
  // ─── OSR Terminal Window (producer) ─────────────────────────────────────────
  const osr = new BrowserWindow({
    width: 800,
    height: 600,
    show: SHOW_WINDOWS,
    webPreferences: {
      offscreen: {
        useSharedTexture: true
      },
      nodeIntegration: true,
      contextIsolation: false
    }
  });
  osr.webContents.setFrameRate(60);
  await osr.loadFile(path.join(__dirname, 'osr-terminal.html'));

  // ─── Renderer Canvas Window (consumer, sandboxed) ──────────────────────────
  const renderer = new BrowserWindow({
    width: 800,
    height: 600,
    show: SHOW_WINDOWS,
    webPreferences: {
      sandbox: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  await renderer.loadFile(path.join(__dirname, 'renderer.html'));

  // ─── SharedTexture pipeline ─────────────────────────────────────────────────
  let frameCount = 0;
  let lastFrameTime = 0;
  let benchStartTime = 0;
  let benchDone = false;

  osr.webContents.on('paint', async (event) => {
    if (benchDone) return;
    const texture = event.texture;
    if (!texture) {
      console.error('paint event has no texture (GPU unavailable?)');
      return;
    }

    try {
      // Import texture in main process
      const imported = sharedTexture.importSharedTexture({
        textureInfo: texture.textureInfo,
        allReferencesReleased: () => {
          texture.release();
        }
      });

      // Transfer to sandboxed renderer
      await sharedTexture.sendSharedTexture({
        frame: renderer.webContents.mainFrame,
        importedSharedTexture: imported
      });

      // Release main-process reference (renderer still holds it until canvas paint completes)
      imported.release();

      frameCount++;
      lastFrameTime = Date.now();
    } catch (err) {
      // Transfer timeout or renderer not ready — skip this frame
      if (!benchDone) {
        console.error('Frame transfer error:', err.message);
      }
    }
  });

  // ─── Benchmark coordination ─────────────────────────────────────────────────
  ipcMain.on('renderer-ready', () => {
    console.log('Renderer canvas ready, starting benchmark...');
    benchStartTime = Date.now();
    // Tell the OSR terminal to start feeding data
    osr.webContents.send('start-benchmark', PAYLOAD);
  });

  ipcMain.on('osr-parse-done', (event, parseMs) => {
    console.log(`OSR terminal parse complete: ${parseMs.toFixed(1)}ms`);
    // Wait for a few more frames to flush through the pipeline, then report
    const waitForPipeline = () => {
      // Give the sharedTexture pipeline time to flush the last frame
      setTimeout(() => {
        benchDone = true;
        const e2eMs = lastFrameTime - benchStartTime;
        console.log('\n═══════════════════════════════════════════════════════════════');
        console.log('  sharedTexture Terminal Benchmark — REAL E2E MEASUREMENT');
        console.log('═══════════════════════════════════════════════════════════════');
        console.log(`  Payload:         ${fs.statSync(PAYLOAD).size} bytes`);
        console.log(`  Parse time:      ${parseMs.toFixed(1)} ms (xterm in OSR, measured)`);
        console.log(`  Frames sent:     ${frameCount}`);
        console.log(`  E2E time:        ${e2eMs} ms (first byte → last canvas frame)`);
        console.log(`  Throughput:      ${(fs.statSync(PAYLOAD).size / (1024*1024) / (e2eMs / 1000)).toFixed(1)} MB/s`);
        console.log('═══════════════════════════════════════════════════════════════');

        // Write results
        const results = {
          backend: 'sharedTexture (OSR xterm → VideoFrame → canvas)',
          measured: true,
          payloadBytes: fs.statSync(PAYLOAD).size,
          parseMs,
          frameCount,
          e2eMs,
          throughputMBps: fs.statSync(PAYLOAD).size / (1024*1024) / (e2eMs / 1000),
          electronVersion: process.versions.electron,
          chromiumVersion: process.versions.chrome,
          platform: process.platform,
          arch: process.arch
        };
        fs.writeFileSync(path.join(__dirname, '..', 'shared-texture-results.json'),
          JSON.stringify(results, null, 2));
        console.log('wrote shared-texture-results.json');
        app.quit();
      }, 500); // Wait for final frame to transit
    };
    waitForPipeline();
  });

  ipcMain.on('osr-error', (event, msg) => {
    console.error('OSR error:', msg);
    app.quit();
  });
});

app.on('window-all-closed', () => app.quit());
