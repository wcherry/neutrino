import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { contrast, parseHex } from '@/lib/accent';
import { BUILTIN_THEME_TOKENS } from '@/components/theme/builtinThemeTokens';

/** `rgba(r, g, b, a)` over `under`, or the hex as it is. */
function solid(value: string, under: string): [number, number, number] {
  const hex = parseHex(value);
  if (hex) return hex;
  const [r, g, b, a] = value.match(/[\d.]+/g)!.map(Number);
  const u = parseHex(under)!;
  return [r, g, b].map((v, i) => Math.round(u[i] + (v - u[i]) * a)) as [number, number, number];
}

describe('every built-in theme is legible (WCAG 2.2 AA, 1.4.3)', () => {
  for (const [theme, { tokens }] of Object.entries(BUILTIN_THEME_TOKENS)) {
    const colour = (name: string) => solid(tokens[`--color-${name}` as keyof typeof tokens], tokens['--color-bg']);
    const surfaces = ['bg', 'bg-subtle', 'surface', 'surface-raised', 'surface-overlay'];
    const reads = (text: string, on: string) =>
      expect(contrast(colour(text), colour(on)), `${text} on ${on}`).toBeGreaterThanOrEqual(4.5);

    it(`${theme}: text on its surfaces`, () => {
      for (const text of ['text-primary', 'text-secondary', 'text-muted', 'accent', 'accent-text', 'success', 'warning', 'error', 'info']) {
        for (const surface of surfaces) reads(text, surface);
      }
      for (const status of ['success', 'warning', 'error', 'info']) reads(status, `${status}-subtle`);
      reads('accent-text', 'accent-subtle');
    });

    it(`${theme}: text on the accent`, () => {
      reads('text-on-accent', 'accent');
      reads('text-on-accent', 'accent-hover');
    });
  }

  it('is what the stylesheet says', () => {
    const css = readFileSync(resolve(__dirname, '../../../../packages/tokens/src/colors.css'), 'utf8');
    for (const [theme, { tokens }] of Object.entries(BUILTIN_THEME_TOKENS)) {
      const start = theme === 'light' ? css.indexOf(':root {') : css.indexOf(`[data-theme="${theme}"]`);
      const block = css.slice(start, css.indexOf('\n}', start));
      const neutral = (v: string) => v.replace(/var\((--color-neutral-\d+)\)/, (_, n) => new RegExp(`${n}: (#\\w+)`).exec(css)![1]);
      for (const [name, value] of Object.entries(tokens)) {
        const written = neutral(new RegExp(`${name}: ([^;]+);`).exec(block)![1]);
        // The mirror has one solid colour where the stylesheet has a gradient.
        if (!written.includes('gradient')) expect(written, `${theme} ${name}`).toBe(value);
      }
    }
  });
});
