import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES_DIR = resolve(HERE, '../src/shared/styles');

describe('shared primitives.css contract (Wave 22C)', () => {
  const primitivesCss = readFileSync(resolve(STYLES_DIR, 'primitives.css'), 'utf8');
  const globalCss = readFileSync(resolve(STYLES_DIR, 'global.css'), 'utf8');

  it('stays <= 300 lines, zero Tailwind, and imported by global.css', () => {
    const lines = primitivesCss.split(/\r?\n/).length;
    expect(lines).toBeLessThanOrEqual(300);
    expect(primitivesCss).not.toMatch(/@tailwind\b|@apply\b/);
    expect(globalCss).toMatch(/@import\s+["']\.\/primitives\.css["']\s*;/);
  });

  it('wraps all selectors in @layer closure-primitives and :where() for zero specificity clash', () => {
    expect(primitivesCss).toMatch(/@layer\s+closure-primitives\s*\{/);
    expect(primitivesCss).toContain(':where(.closure-fui-icon)');
    expect(primitivesCss).toContain(':where(.closure-stack)');
    expect(primitivesCss).toContain(':where(.closure-row)');
    expect(primitivesCss).toContain(':where(.closure-surface)');
    expect(primitivesCss).toContain(':where(.closure-section-header)');
    expect(primitivesCss).toContain(':where(.closure-chip)');
    expect(primitivesCss).toContain(':where(.closure-empty-inline)');
  });

  it('uses Fluent v9 Light/Dark CSS tokens with zero raw colors or pill radii', () => {
    expect(primitivesCss).toContain('--colorNeutralBackground');
    expect(primitivesCss).toContain('--colorNeutralForeground');
    expect(primitivesCss).toContain('--borderRadiusMedium');
    expect(primitivesCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(primitivesCss).not.toMatch(/999\d*px|--radius-pill/);
  });
});
