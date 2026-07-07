'use strict';
/**
 * preload-cpu.js — sandboxed renderer preload for CPU bitmap fallback.
 * Receives bitmap frames over IPC and paints them to canvas.
 * On a GPU machine, preload.js uses sharedTexture.getVideoFrame() instead.
 */
const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  const canvas = document.getElementById('terminal-canvas');
  const ctx = canvas.getContext('2d');

  ipcRenderer.on('paint-frame', (event, frameData) => {
    const { width, height, bitmap } = frameData;

    // Resize canvas if needed
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    // Decode base64 bitmap and paint to canvas
    const raw = atob(bitmap);
    const arr = new Uint8ClampedArray(raw.length);
    for (let i = 0; i < raw.length; i++) {
      arr[i] = raw.charCodeAt(i);
    }
    const imageData = new ImageData(arr, width, height);
    ctx.putImageData(imageData, 0, 0);
  });

  ipcRenderer.send('renderer-ready');
});
