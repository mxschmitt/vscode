/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * SharedTexture Terminal Host — Main-process side of the sharedTexture terminal pipeline.
 *
 * Responsible for:
 *   1. Managing the native terminal renderer process (e.g. libghostty) that produces GPU textures.
 *   2. Importing textures via Electron's sharedTexture.importSharedTexture API.
 *   3. Transferring them to the workbench renderer via sharedTexture.sendSharedTexture.
 *   4. Forwarding PTY data to the native renderer and input events back to the PTY.
 *   5. Handling resize, lifecycle, and frame rate coordination.
 *
 * In the current PoC, we use Electron's built-in OSR (offscreen rendering) with
 * `useSharedTexture: true` as the producer — this runs xterm in an offscreen BrowserWindow
 * that GPU-renders and emits shared textures. In the Ghostty target architecture, this
 * would be replaced by a Zig/C native addon that drives libghostty's GPU renderer.
 *
 * This runs in the Electron MAIN PROCESS (or a utility process with GPU access).
 */

// NOTE: This file is meant to run in Electron's main process context.
// It uses Electron APIs (BrowserWindow, sharedTexture, ipcMain) directly.
// In VS Code's architecture, this would live in src/vs/platform/terminal/electron-main/
// and communicate with the renderer via the existing IPC infrastructure.

export interface ISharedTextureHostOptions {
	/** Initial terminal columns */
	cols: number;
	/** Initial terminal rows */
	rows: number;
	/** Frame rate cap (default: 60) */
	frameRate?: number;
	/** Whether to use GPU sharedTexture (true) or CPU bitmap fallback (false) */
	useGpuTexture?: boolean;
}

export interface ISharedTextureFrame {
	/** Frame sequence number */
	seq: number;
	/** Timestamp when the frame was captured */
	timestamp: number;
	/** Whether this frame was transferred via GPU shared texture (true) or CPU bitmap (false) */
	isGpuFrame: boolean;
}

/**
 * Protocol messages between the host (main process) and the renderer.
 * These flow over VS Code's existing Electron IPC infrastructure.
 */
export const SharedTextureHostProtocol = {
	// Main → Renderer
	FRAME_READY: 'sharedTexture:frameReady',
	BITMAP_FRAME: 'sharedTexture:bitmapFrame',

	// Renderer → Main
	INPUT: 'sharedTexture:input',
	RESIZE: 'sharedTexture:resize',
	FOCUS: 'sharedTexture:focus',
	BLUR: 'sharedTexture:blur',

	// Lifecycle
	READY: 'sharedTexture:ready',
	DISPOSE: 'sharedTexture:dispose',
} as const;

/**
 * Configuration for the sharedTexture terminal feature flag.
 */
export const SharedTextureTerminalConfig = {
	/**
	 * Setting ID for enabling the experimental sharedTexture renderer.
	 * When enabled, new terminals use the SharedTexture backend instead of xterm.js rendering.
	 */
	SETTING_ID: 'terminal.experimental.sharedTextureRenderer' as const,

	/**
	 * Whether the current environment supports GPU shared textures.
	 * Requires: Electron 41+, GPU available, platform support (macOS arm64 fully tested,
	 * Windows/Linux with appropriate drivers).
	 */
	isSupported(): boolean {
		// Check Electron version (need 41+ for sharedTexture import-to-VideoFrame)
		const electronVersion = process.versions?.electron;
		if (!electronVersion) {
			return false;
		}
		const major = parseInt(electronVersion.split('.')[0], 10);
		if (major < 41) {
			return false;
		}

		// Platform check (all desktop platforms supported, Linux needs DRI)
		const platform = process.platform;
		if (platform !== 'darwin' && platform !== 'win32' && platform !== 'linux') {
			return false;
		}

		return true;
	}
};
