/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { SharedTextureTerminalRenderer } from '../../browser/sharedTexture/sharedTextureTerminal.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';

suite('SharedTextureTerminalRenderer', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('can be instantiated', () => {
		const renderer = store.add(new SharedTextureTerminalRenderer(120, 30));
		assert.strictEqual(renderer.frameCount, 0);
		assert.strictEqual(renderer.isFocused, false);
		assert.strictEqual(renderer.element, undefined); // Not yet attached
	});

	test('attachToElement creates canvas', () => {
		const renderer = store.add(new SharedTextureTerminalRenderer(120, 30));
		const container = document.createElement('div');
		// Give it dimensions (JSDOM won't have real layout)
		Object.defineProperty(container, 'getBoundingClientRect', {
			value: () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 })
		});
		document.body.appendChild(container);

		renderer.attachToElement(container);

		assert.ok(renderer.element);
		assert.strictEqual(renderer.element.tagName, 'CANVAS');
		assert.strictEqual(renderer.element.className, 'shared-texture-terminal');
		assert.strictEqual(renderer.element.tabIndex, 0); // Focusable

		document.body.removeChild(container);
	});

	test('presentBitmap paints to canvas and increments frame count', () => {
		const renderer = store.add(new SharedTextureTerminalRenderer(120, 30));
		const container = document.createElement('div');
		Object.defineProperty(container, 'getBoundingClientRect', {
			value: () => ({ width: 100, height: 100, top: 0, left: 0, right: 100, bottom: 100 })
		});
		document.body.appendChild(container);
		renderer.attachToElement(container);

		// Create a small 2x2 bitmap (RGBA)
		const bitmap = new Uint8ClampedArray(2 * 2 * 4);
		bitmap[0] = 255; bitmap[3] = 255; // Red pixel at (0,0)

		renderer.presentBitmap(bitmap, 2, 2);
		assert.strictEqual(renderer.frameCount, 1);

		renderer.presentBitmap(bitmap, 2, 2);
		assert.strictEqual(renderer.frameCount, 2);

		document.body.removeChild(container);
	});

	test('fires onInput for keyboard events', () => {
		const renderer = store.add(new SharedTextureTerminalRenderer(120, 30));
		const container = document.createElement('div');
		Object.defineProperty(container, 'getBoundingClientRect', {
			value: () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 })
		});
		document.body.appendChild(container);
		renderer.attachToElement(container);

		const inputs: string[] = [];
		store.add(renderer.onInput(data => inputs.push(data)));

		// Simulate Enter key
		const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
		renderer.element!.dispatchEvent(enterEvent);
		assert.strictEqual(inputs[0], '\r');

		// Simulate character 'a'
		const aEvent = new KeyboardEvent('keydown', { key: 'a', bubbles: true });
		renderer.element!.dispatchEvent(aEvent);
		assert.strictEqual(inputs[1], 'a');

		// Simulate Ctrl+C
		const ctrlCEvent = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true });
		renderer.element!.dispatchEvent(ctrlCEvent);
		assert.strictEqual(inputs[2], '\x03'); // ETX

		// Simulate arrow up
		const upEvent = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true });
		renderer.element!.dispatchEvent(upEvent);
		assert.strictEqual(inputs[3], '\x1b[A');

		document.body.removeChild(container);
	});

	test('fires focus/blur events', () => {
		const renderer = store.add(new SharedTextureTerminalRenderer(120, 30));
		const container = document.createElement('div');
		Object.defineProperty(container, 'getBoundingClientRect', {
			value: () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 })
		});
		document.body.appendChild(container);
		renderer.attachToElement(container);

		let focusCount = 0;
		let blurCount = 0;
		store.add(renderer.onDidFocus(() => focusCount++));
		store.add(renderer.onDidBlur(() => blurCount++));

		renderer.element!.dispatchEvent(new FocusEvent('focus'));
		assert.strictEqual(focusCount, 1);
		assert.strictEqual(renderer.isFocused, true);

		renderer.element!.dispatchEvent(new FocusEvent('blur'));
		assert.strictEqual(blurCount, 1);
		assert.strictEqual(renderer.isFocused, false);

		document.body.removeChild(container);
	});

	test('resize updates dimensions', () => {
		const renderer = store.add(new SharedTextureTerminalRenderer(80, 24));
		const container = document.createElement('div');
		Object.defineProperty(container, 'getBoundingClientRect', {
			value: () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 })
		});
		document.body.appendChild(container);
		renderer.attachToElement(container);

		// Should not throw
		renderer.resize(120, 30);

		document.body.removeChild(container);
	});

	test('dispose cleans up DOM', () => {
		const renderer = store.add(new SharedTextureTerminalRenderer(120, 30));
		const container = document.createElement('div');
		Object.defineProperty(container, 'getBoundingClientRect', {
			value: () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 })
		});
		document.body.appendChild(container);
		renderer.attachToElement(container);

		assert.strictEqual(container.childElementCount, 1);
		renderer.dispose();
		assert.strictEqual(container.childElementCount, 0);
		assert.strictEqual(renderer.element, undefined);

		document.body.removeChild(container);
	});
});
