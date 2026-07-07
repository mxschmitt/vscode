/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * SharedTexture Terminal Backend — Second terminal renderer implementation alongside xterm.js.
 *
 * Architecture:
 *   A native GPU terminal renderer (e.g. libghostty) runs in a Node helper process and renders
 *   to an offscreen GPU texture (IOSurface/D3D/dmabuf). That texture is imported via Electron's
 *   `sharedTexture.importSharedTexture` API, transferred to this sandboxed renderer process, and
 *   presented as a `VideoFrame` painted onto a `<canvas>` DOM element — zero-copy, GPU-composited.
 *
 *   This file implements the renderer-side consumer. It:
 *   1. Creates a <canvas> DOM element for the terminal viewport.
 *   2. Receives shared texture frames via the sharedTexture receiver API.
 *   3. Converts each to a VideoFrame and paints it to the canvas.
 *   4. Handles input events (keyboard, mouse, IME) and forwards them to the native process.
 *   5. Manages focus, resize, and lifecycle.
 *
 * This is a SECOND IMPLEMENTATION of the terminal renderer, feature-flagged via
 * `terminal.experimental.sharedTextureRenderer`. It lives alongside the xterm.js path
 * and satisfies the same consumer interfaces.
 *
 * Status: Proof-of-concept. See GHOSTTY_NATIVE_IN_DOM.md for the full architecture.
 */

import { Disposable, DisposableStore } from '../../../../../../base/common/lifecycle.js';
import { Emitter, Event } from '../../../../../../base/common/event.js';
import * as dom from '../../../../../../base/browser/dom.js';

/**
 * The renderer-side canvas that receives native GPU terminal frames via SharedTexture → VideoFrame.
 */
export class SharedTextureTerminalRenderer extends Disposable {
	private _canvas: HTMLCanvasElement | undefined;
	private _ctx: CanvasRenderingContext2D | null = null;
	private _container: HTMLElement | undefined;
	private _cols: number;
	private _rows: number;
	private _cellWidth: number = 8;
	private _cellHeight: number = 16;
	private _frameCount: number = 0;
	private _focused: boolean = false;

	private readonly _onDidReceiveFrame = this._register(new Emitter<void>());
	readonly onDidReceiveFrame: Event<void> = this._onDidReceiveFrame.event;

	private readonly _onDidFocus = this._register(new Emitter<void>());
	readonly onDidFocus: Event<void> = this._onDidFocus.event;

	private readonly _onDidBlur = this._register(new Emitter<void>());
	readonly onDidBlur: Event<void> = this._onDidBlur.event;

	private readonly _onInput = this._register(new Emitter<string>());
	/** Fires when the user types — data should be forwarded to the PTY. */
	readonly onInput: Event<string> = this._onInput.event;

	constructor(cols: number, rows: number) {
		super();
		this._cols = cols;
		this._rows = rows;
	}

	get frameCount(): number { return this._frameCount; }
	get isFocused(): boolean { return this._focused; }
	get element(): HTMLCanvasElement | undefined { return this._canvas; }

	/**
	 * Attach the terminal canvas to the DOM.
	 */
	attachToElement(container: HTMLElement): void {
		this._container = container;
		this._canvas = document.createElement('canvas');
		this._canvas.className = 'shared-texture-terminal';
		this._canvas.style.width = '100%';
		this._canvas.style.height = '100%';
		this._canvas.tabIndex = 0; // Focusable
		this._updateCanvasSize();

		this._ctx = this._canvas.getContext('2d');
		container.appendChild(this._canvas);

		// Input handling
		this._registerInputHandlers();
	}

	/**
	 * Receive a VideoFrame (from sharedTexture transfer) and paint it to the canvas.
	 * This is the core "native GPU pixels in the DOM" moment.
	 */
	presentVideoFrame(frame: VideoFrame): void {
		if (!this._ctx || !this._canvas) {
			frame.close();
			return;
		}

		// Resize canvas to match frame dimensions if needed
		if (this._canvas.width !== frame.displayWidth || this._canvas.height !== frame.displayHeight) {
			this._canvas.width = frame.displayWidth;
			this._canvas.height = frame.displayHeight;
		}

		// Zero-copy paint: drawImage accepts VideoFrame directly (Chromium composites from GPU)
		this._ctx.drawImage(frame, 0, 0);
		frame.close(); // Release ASAP — critical for texture pool rotation

		this._frameCount++;
		this._onDidReceiveFrame.fire();
	}

	/**
	 * Receive raw bitmap data (CPU fallback when GPU sharedTexture is unavailable).
	 */
	presentBitmap(bitmap: Uint8ClampedArray, width: number, height: number): void {
		if (!this._ctx || !this._canvas) {
			return;
		}
		if (this._canvas.width !== width || this._canvas.height !== height) {
			this._canvas.width = width;
			this._canvas.height = height;
		}
		const imageData = new ImageData(bitmap, width, height);
		this._ctx.putImageData(imageData, 0, 0);
		this._frameCount++;
		this._onDidReceiveFrame.fire();
	}

	/**
	 * Resize the terminal grid.
	 */
	resize(cols: number, rows: number): void {
		this._cols = cols;
		this._rows = rows;
		this._updateCanvasSize();
	}

	/**
	 * Focus the terminal canvas.
	 */
	focus(): void {
		this._canvas?.focus();
	}

	private _updateCanvasSize(): void {
		if (!this._canvas || !this._container) {
			return;
		}
		// Canvas backing resolution matches pixel dimensions
		const dpr = window.devicePixelRatio || 1;
		const rect = this._container.getBoundingClientRect();
		this._canvas.width = Math.round(rect.width * dpr);
		this._canvas.height = Math.round(rect.height * dpr);
	}

	private _registerInputHandlers(): void {
		if (!this._canvas) {
			return;
		}

		const listeners = this._register(new DisposableStore());

		// Keyboard → VT byte sequences forwarded to PTY
		listeners.add(dom.addDisposableListener(this._canvas, 'keydown', (e: KeyboardEvent) => {
			// Convert key event to input data
			// In full implementation, this delegates to libghostty's input encoder
			// For now, handle basic ASCII + common control sequences
			const data = this._keyEventToData(e);
			if (data) {
				this._onInput.fire(data);
				e.preventDefault();
				e.stopPropagation();
			}
		}));

		// Focus/blur
		listeners.add(dom.addDisposableListener(this._canvas, 'focus', () => {
			this._focused = true;
			this._onDidFocus.fire();
		}));
		listeners.add(dom.addDisposableListener(this._canvas, 'blur', () => {
			this._focused = false;
			this._onDidBlur.fire();
		}));

		// Mouse events (for mouse reporting mode)
		listeners.add(dom.addDisposableListener(this._canvas, 'mousedown', (e: MouseEvent) => {
			this._canvas!.focus();
			// TODO: convert to terminal cell coordinates and encode as mouse report
		}));
	}

	/**
	 * Convert a DOM key event to terminal input data.
	 * This is a simplified version — full implementation would use libghostty's
	 * input encoder for correct kitty-keyboard-protocol / modifyOtherKeys support.
	 */
	private _keyEventToData(e: KeyboardEvent): string | undefined {
		// Let VS Code handle its own keybindings
		if (e.ctrlKey && e.shiftKey) {
			return undefined; // Let VS Code handle Ctrl+Shift combos
		}

		// Basic control characters
		if (e.ctrlKey && !e.altKey && !e.metaKey) {
			const code = e.key.toLowerCase().charCodeAt(0);
			if (code >= 97 && code <= 122) { // a-z
				return String.fromCharCode(code - 96); // Ctrl+A = 0x01, etc.
			}
		}

		// Special keys
		switch (e.key) {
			case 'Enter': return '\r';
			case 'Backspace': return '\x7f';
			case 'Tab': return '\t';
			case 'Escape': return '\x1b';
			case 'ArrowUp': return '\x1b[A';
			case 'ArrowDown': return '\x1b[B';
			case 'ArrowRight': return '\x1b[C';
			case 'ArrowLeft': return '\x1b[D';
			case 'Home': return '\x1b[H';
			case 'End': return '\x1b[F';
			case 'PageUp': return '\x1b[5~';
			case 'PageDown': return '\x1b[6~';
			case 'Delete': return '\x1b[3~';
			case 'Insert': return '\x1b[2~';
		}

		// Printable characters
		if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
			return e.key;
		}

		return undefined;
	}

	override dispose(): void {
		if (this._canvas && this._container) {
			this._container.removeChild(this._canvas);
		}
		this._canvas = undefined;
		this._ctx = null;
		super.dispose();
	}
}
