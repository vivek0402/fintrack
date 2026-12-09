import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect } from 'vitest';

// Native dropdown lists, date pickers and scrollbars are drawn by the browser
// in its own colour scheme. If a theme doesn't declare one, the dark theme's
// near-white select text lands on a white list and the options can't be read.
describe('globals.css colour scheme', () => {
    const css = readFileSync(join(__dirname, 'globals.css'), 'utf8');
    const block = (selector: string) => {
        const start = css.indexOf(`${selector} {`);
        expect(start).toBeGreaterThan(-1);
        return css.slice(start, css.indexOf('}', start));
    };

    it('tells the browser the dark theme is dark', () => {
        expect(block(':root, [data-theme="dark"]')).toMatch(/color-scheme:\s*dark;/);
    });

    it('tells the browser the light theme is light', () => {
        expect(block('[data-theme="light"]')).toMatch(/color-scheme:\s*light;/);
    });
});
