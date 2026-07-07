'use strict';
/**
 * preload.js — sandboxed renderer preload for the canvas consumer.
 * Registers the sharedTexture receiver so the main process can transfer
 * GPU textures to this renderer.
 */
const { sharedTexture, ipcRenderer } = require('electron');

// Register receiver BEFORE signaling ready (ordering matters — main waits for this)
sharedTexture.setSharedTextureReceiver(async (data) => {
  const { importedSharedTexture: imported } = data;
  try {
    // Get VideoFrame from the transferred shared texture (zero-copy GPU)
    const frame = imported.getVideoFrame();

    // Paint to the canvas — this is the actual "native pixels in the DOM" moment
    const canvas = document.getElementById('terminal-canvas');
    if (canvas) {
      const ctx = canvas.getContext('2d');
      // Resize canvas to match frame if needed
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
      }
      ctx.drawImage(frame, 0, 0);
    }

    // Release the VideoFrame — CRITICAL for frame pool rotation
    frame.close();
  } catch (err) {
    console.error('Error rendering shared texture frame:', err);
  }

  // Release our reference to the imported texture
  imported.release();
});

// Signal to main that we're ready to receive textures
window.addEventListener('DOMContentLoaded', () => {
  ipcRenderer.send('renderer-ready');
});
