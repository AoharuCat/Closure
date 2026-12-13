/** R2.3 / AC3: every theme preset × light/dark keeps WCAG contrast on the pairs
 * that actually get composed (design §3.2):
 *  - CSS token pairs read through the real token pipeline (buildThemes, i.e. the
 *    exact values tokens.css ships), text 4.5:1, graphics 3:1;
 *  - Fluent theme pairs from closurePaletteThemes (brand ramp included);
 *  - translucent material fills composited over the worst-case backdrop (pure
 *    black and pure white) — body text 4.5:1 on every fill; secondary text 4.5:1
 *    on layer / acrylic / glass and 3:1 on the frame chrome (icons + labels; the
 *    system material under it always carries its own theme tint).
 * serene dark used to ship white `on-accent` on light sage (1.78:1); fixed
 * 2026-09-30 to a dark ink so every combo meets the thresholds with no exceptions.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Theme } from '@fluentui/react-components';
import { loadThemeSources, resolveThemeVars } from '../src/shared/themes/buildThemes';
import {
  closurePaletteThemes,
  themePaletteDiagnostics,
  THEME_PALETTE_IDS,
} from '../src/shared/themes/fluentTheme';

const here = dirname(fileURLToPath(import.meta.url));
const sources = loadThemeSources(resolve(here, '../src/shared/themes'));
const MODES = ['light', 'dark'] as const;

type Rgba = [number, number, number, number];
function parseColor(value: string): Rgba {
  const v = value.trim();
  const hex = v.match(/^#([0-9a-f]{6})$/i);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)).concat(1) as Rgba;
  const rgba = v.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i,
  );
  if (rgba)
    return [
      Number(rgba[1]),
      Number(rgba[2]),
      Number(rgba[3]),
      rgba[4] === undefined ? 1 : Number(rgba[4]),
    ];
  throw new Error(`unparseable color: ${value}`);
}
function over(top: string, backdrop: Rgba): Rgba {
  const [r, g, b, a] = parseColor(top);
  return [
    r * a + backdrop[0] * (1 - a),
    g * a + backdrop[1] * (1 - a),
    b * a + backdrop[2] * (1 - a),
    1,
  ];
}
function luminance([r, g, b]: Rgba): number {
  const [lr, lg, lb] = [r, g, b]
    .map((c) => c / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}
function ratio(fg: Rgba, bg: Rgba): number {
  const a = luminance(fg),
    b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
function opaque(color: string): Rgba {
  const parsed = parseColor(color);
  if (parsed[3] !== 1) throw new Error(`expected opaque color, got ${color}`);
  return parsed;
}

const BLACK: Rgba = [0, 0, 0, 1];
const WHITE: Rgba = [255, 255, 255, 1];
const KNOWN_BASELINE = new Set<string>();

describe('theme preset contrast (6 combos)', () => {
  it('builds every preset from its own source (no diagnostic fallback)', () => {
    expect(themePaletteDiagnostics).toEqual({});
    expect(closurePaletteThemes.sakura.light).not.toBe(closurePaletteThemes.serene.light);
    expect(closurePaletteThemes.skyline.dark).not.toBe(closurePaletteThemes.serene.dark);
  });

  it('CSS token pairs meet 4.5:1 (text) / 3:1 (graphics)', () => {
    const violations: string[] = [];
    const report: string[] = [];
    for (const palette of THEME_PALETTE_IDS) {
      for (const mode of MODES) {
        const vars = resolveThemeVars(sources, mode, palette === 'serene' ? undefined : palette);
        const pairs: Array<[string, string, number]> = [
          ['on-surface', 'surface', 4.5],
          ['on-surface-variant', 'surface', 4.5],
          ['on-accent', 'accent-strong', 4.5],
          ['on-accent', 'accent', 4.5],
          ['accent-strong', 'surface', 4.5],
          ['accent', 'surface', 3],
          ['accent-2', 'surface', 3],
        ];
        for (const [fg, bg, min] of pairs) {
          const value = ratio(opaque(vars[fg]), opaque(vars[bg]));
          const label = `${palette}/${mode} ${fg}/${bg}`;
          report.push(`${label} = ${value.toFixed(2)}`);
          if (value < min && !KNOWN_BASELINE.has(label))
            violations.push(`${label} = ${value.toFixed(2)} < ${min}`);
        }
      }
    }
    expect(violations).toEqual([]);
    expect(report.length).toBe(6 * 7);
  });

  it('Fluent theme pairs meet 4.5:1 for every preset', () => {
    const violations: string[] = [];
    for (const palette of THEME_PALETTE_IDS) {
      for (const mode of MODES) {
        const theme: Theme = closurePaletteThemes[palette][mode];
        const pairs: Array<[keyof Theme, keyof Theme]> = [
          ['colorNeutralForeground1', 'colorNeutralBackground1'],
          ['colorNeutralForeground2', 'colorNeutralBackground2'],
          ['colorBrandForeground1', 'colorNeutralBackground1'],
          ['colorBrandForegroundLink', 'colorNeutralBackground1'],
          ['colorNeutralForegroundOnBrand', 'colorBrandBackground'],
          ['colorNeutralForegroundOnBrand', 'colorBrandBackgroundHover'],
          ['colorNeutralForegroundOnBrand', 'colorBrandBackgroundPressed'],
          ['colorNeutralForegroundOnBrand', 'colorBrandBackgroundSelected'],
          ['colorBrandForeground2', 'colorBrandBackground2'],
          ['colorBrandForeground2', 'colorBrandBackground2Hover'],
          ['colorBrandForeground2', 'colorBrandBackground2Pressed'],
        ];
        for (const [fg, bg] of pairs) {
          const value = ratio(opaque(String(theme[fg])), opaque(String(theme[bg])));
          if (value < 4.5)
            violations.push(`${palette}/${mode} ${String(fg)}/${String(bg)} = ${value.toFixed(2)}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('translucent material fills keep text readable over worst-case black/white backdrops', () => {
    const violations: string[] = [];
    const fills: Array<[string, number]> = [
      ['material-layer-fill', 4.5],
      ['acrylic-tint', 4.5],
      ['glass-fill', 4.5],
      ['material-chrome-fill', 3],
    ];
    for (const palette of THEME_PALETTE_IDS) {
      for (const mode of MODES) {
        const vars = resolveThemeVars(sources, mode, palette === 'serene' ? undefined : palette);
        for (const [fill, secondaryMin] of fills) {
          for (const [name, backdrop] of [
            ['black', BLACK],
            ['white', WHITE],
          ] as const) {
            const bg = over(vars[fill], backdrop);
            const body = ratio(opaque(vars['on-surface']), bg);
            const secondary = ratio(opaque(vars['on-surface-variant']), bg);
            if (body < 4.5)
              violations.push(
                `${palette}/${mode} on-surface on ${fill} over ${name} = ${body.toFixed(2)}`,
              );
            if (secondary < secondaryMin) {
              violations.push(
                `${palette}/${mode} on-surface-variant on ${fill} over ${name} = ${secondary.toFixed(2)} < ${secondaryMin}`,
              );
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('presets never change semantic colors', () => {
    const presetAdaptiveAtlasSlots = new Set([
      'atlas-canvas-bg',
      'atlas-node-card-bg',
      'atlas-node-card-stroke',
      'atlas-pawn-protagonist',
    ]);
    for (const palette of ['sakura', 'skyline'] as const) {
      for (const mode of MODES) {
        const base = resolveThemeVars(sources, mode);
        const preset = resolveThemeVars(sources, mode, palette);
        for (const key of Object.keys(base).filter((k) =>
          /^(error|warning|success|info|diff|plot-reservoir|world-sim|visual)(-|$)/.test(k),
        )) {
          expect(preset[key], `${palette}/${mode} ${key}`).toBe(base[key]);
        }
        for (const key of Object.keys(base).filter(
          (k) => /^atlas-/.test(k) && !presetAdaptiveAtlasSlots.has(k),
        )) {
          expect(preset[key], `${palette}/${mode} ${key}`).toBe(base[key]);
        }
        const theme = closurePaletteThemes[palette][mode];
        const serene = closurePaletteThemes.serene[mode];
        expect(theme.colorStatusDangerForeground1).toBe(serene.colorStatusDangerForeground1);
        expect(theme.colorStatusSuccessForeground1).toBe(serene.colorStatusSuccessForeground1);
        expect(theme.colorStatusWarningForeground1).toBe(serene.colorStatusWarningForeground1);
      }
    }
  });

  it('plot-reservoir and atlas semantic tokens meet WCAG contrast across all 6 theme combos', () => {
    const violations: string[] = [];
    for (const palette of THEME_PALETTE_IDS) {
      for (const mode of MODES) {
        const vars = resolveThemeVars(sources, mode, palette === 'serene' ? undefined : palette);
        const surfaceBg = opaque(vars['surface']);
        const canvasBg = opaque(vars['atlas-canvas-bg']);
        const nodeBg = opaque(vars['atlas-node-card-bg']);

        // Deep indigo crisis reservoir must never reuse --error red (blue channel > red channel).
        expect(vars['plot-reservoir-compress-stroke']).not.toBe(vars['error']);
        const compressStrokeRgb = opaque(vars['plot-reservoir-compress-stroke']);
        expect(
          compressStrokeRgb[2],
          `${palette}/${mode} compress stroke must be indigo (B > R)`,
        ).toBeGreaterThan(compressStrokeRgb[0]);

        // Opaque foreground/stroke pairs against surface & canvas backdrops.
        const directPairs: Array<[string, Rgba, string, number]> = [
          // --plot-reservoir-*
          ['plot-reservoir-compress-stroke', surfaceBg, 'surface', 3],
          ['plot-reservoir-compress-text', surfaceBg, 'surface', 4.5],
          ['plot-reservoir-rebound-stroke', surfaceBg, 'surface', 3],
          ['plot-reservoir-rebound-text', surfaceBg, 'surface', 4.5],
          ['plot-reservoir-override-stroke', surfaceBg, 'surface', 3],
          ['plot-reservoir-override-text', surfaceBg, 'surface', 4.5],
          ['plot-reservoir-arousal-stroke', surfaceBg, 'surface', 3],
          ['plot-reservoir-supply-edge', surfaceBg, 'surface', 3],
          ['plot-reservoir-alert-text', surfaceBg, 'surface', 4.5],
          // --atlas-*
          ['on-surface', nodeBg, 'atlas-node-card-bg', 4.5],
          ['atlas-candidate-stroke', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-candidate-text', canvasBg, 'atlas-canvas-bg', 4.5],
          ['atlas-passage-open', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-passage-secret', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-passage-blocked', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-route-highlight', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-pawn-protagonist', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-pawn-ally', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-pawn-rival', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-threat-stroke', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-threat-text', canvasBg, 'atlas-canvas-bg', 4.5],
          ['atlas-damage-stroke', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-damage-text', canvasBg, 'atlas-canvas-bg', 4.5],
          ['atlas-override-stroke', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-override-fg', surfaceBg, 'surface', 4.5],
          ['atlas-faction-0-stroke', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-faction-1-stroke', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-faction-2-stroke', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-faction-3-stroke', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-faction-4-stroke', canvasBg, 'atlas-canvas-bg', 3],
          ['atlas-faction-5-stroke', canvasBg, 'atlas-canvas-bg', 3],
        ];
        for (const [fg, bg, bgName, min] of directPairs) {
          const value = ratio(opaque(vars[fg]), bg);
          if (value < min)
            violations.push(`${palette}/${mode} ${fg} on ${bgName} = ${value.toFixed(2)} < ${min}`);
        }

        // Text on translucent fills composited over surface or atlas canvas.
        const compositedPairs: Array<[string, string, Rgba, string, number]> = [
          ['plot-reservoir-compress-text', 'plot-reservoir-compress-bg', surfaceBg, 'surface', 4.5],
          ['plot-reservoir-rebound-text', 'plot-reservoir-rebound-bg', surfaceBg, 'surface', 4.5],
          ['plot-reservoir-override-text', 'plot-reservoir-override-bg', surfaceBg, 'surface', 4.5],
          ['plot-reservoir-alert-text', 'plot-reservoir-alert-bg', surfaceBg, 'surface', 4.5],
          ['atlas-candidate-text', 'atlas-candidate-bg', canvasBg, 'atlas-canvas-bg', 4.5],
          ['atlas-threat-text', 'atlas-threat-bg', canvasBg, 'atlas-canvas-bg', 4.5],
          ['atlas-damage-text', 'atlas-damage-bg', canvasBg, 'atlas-canvas-bg', 4.5],
          ['atlas-fog-text', 'atlas-fog-fill', canvasBg, 'atlas-canvas-bg', 4.5],
          ['atlas-override-fg', 'atlas-override-bg', surfaceBg, 'surface', 4.5],
        ];
        for (const [fg, fill, backdrop, backdropName, min] of compositedPairs) {
          const bg = over(vars[fill], backdrop);
          const value = ratio(opaque(vars[fg]), bg);
          if (value < min)
            violations.push(
              `${palette}/${mode} ${fg} on ${fill}(${backdropName}) = ${value.toFixed(2)} < ${min}`,
            );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('world-sim semantic tokens meet WCAG 2.1 AA contrast across all 6 theme combos', () => {
    const groups = [
      ['world-sim-tension', 'world-sim-tension-bg'],
      ['world-sim-belief', 'world-sim-belief-bg'],
      ['world-sim-undercurrent', 'world-sim-undercurrent-bg'],
      ['world-sim-flip-threshold', 'world-sim-flip-threshold-bg'],
      ['world-sim-safe-anchor', 'world-sim-safe-anchor-bg'],
    ] as const;
    const violations: string[] = [];
    let checked = 0;

    for (const palette of THEME_PALETTE_IDS) {
      for (const mode of MODES) {
        const vars = resolveThemeVars(sources, mode, palette === 'serene' ? undefined : palette);
        const backdrops: Array<[string, Rgba]> = [
          ['surface', opaque(vars['surface'])],
          ['surface-container-low', opaque(vars['surface-container-low'])],
        ];
        for (const [fgKey, bgKey] of groups) {
          const fg = opaque(vars[fgKey]);
          for (const [backdropName, backdrop] of backdrops) {
            const direct = ratio(fg, backdrop);
            checked++;
            if (direct < 4.5) {
              violations.push(
                `${palette}/${mode} ${fgKey} on ${backdropName} = ${direct.toFixed(2)} < 4.5`,
              );
            }
            const composited = over(vars[bgKey], backdrop);
            const onTint = ratio(fg, composited);
            checked++;
            if (onTint < 4.5) {
              violations.push(
                `${palette}/${mode} ${fgKey} on ${bgKey}(${backdropName}) = ${onTint.toFixed(2)} < 4.5`,
              );
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
    expect(checked).toBe(6 * groups.length * 4);
  });

  it('visual-* semantic tokens meet WCAG 2.1 AA (>= 4.5:1) contrast across all 6 theme combos', () => {
    const groups = [
      ['visual-director', 'visual-director-bg'],
      ['visual-opus-free', 'visual-opus-free-bg'],
      ['visual-safe-area', 'visual-safe-area-bg'],
      ['visual-mask-stroke', 'visual-mask-fill'],
      ['visual-codex-accent', 'visual-codex-bg'],
    ] as const;
    const violations: string[] = [];
    let checked = 0;

    for (const palette of THEME_PALETTE_IDS) {
      for (const mode of MODES) {
        const vars = resolveThemeVars(sources, mode, palette === 'serene' ? undefined : palette);
        const backdrops: Array<[string, Rgba]> = [
          ['surface', opaque(vars['surface'])],
          ['surface-container-low', opaque(vars['surface-container-low'])],
        ];
        for (const [fgKey, bgKey] of groups) {
          const fg = opaque(vars[fgKey]);
          for (const [backdropName, backdrop] of backdrops) {
            const direct = ratio(fg, backdrop);
            checked++;
            if (direct < 4.5) {
              violations.push(
                `${palette}/${mode} ${fgKey} on ${backdropName} = ${direct.toFixed(2)} < 4.5`,
              );
            }
            const composited = over(vars[bgKey], backdrop);
            const onTint = ratio(fg, composited);
            checked++;
            if (onTint < 4.5) {
              violations.push(
                `${palette}/${mode} ${fgKey} on ${bgKey}(${backdropName}) = ${onTint.toFixed(2)} < 4.5`,
              );
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
    expect(checked).toBe(6 * groups.length * 4);
  });
});
