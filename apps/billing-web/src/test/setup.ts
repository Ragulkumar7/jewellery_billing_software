import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';

afterEach(() => cleanup());

// jsdom ships no canvas implementation, so `getContext('2d')` returns null and
// JsBarcode's text measurement throws when it tries to set `ctx.font`. A real
// browser has canvas, so this stub restores browser behaviour rather than
// working around a defect. The width is an approximation that JsBarcode only
// uses to centre the human-readable digits under the bars.
Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
  configurable: true,
  value: () => ({ font: '', measureText: (text: string) => ({ width: text.length * 7 }) }),
});