/** Theme preset pipeline guards (W1-B):
 *  - buildThemes rejects semantic / unknown keys in preset files with a message
 *    naming the file and key (a preset must never redefine error/diff meaning);
 *  - tokens.css on disk is exactly the generator output (hand edits or a stale
 *    regeneration would drift the preset blocks);
 *  - serene output is unchanged by the preset section (zero regression);
 *  - fluentTheme falls back per preset with a diagnostic, never globally;
 *  - bundled defaults stay aligned across generated CSS and every Fluent theme.
 */
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  generateTokensCss,
  loadThemeSources,
  validatePresetSources,
  writeTokensCss,
} from '../src/shared/themes/buildThemes';
import {
  closurePaletteThemes,
  closureThemes,
  loadClosurePaletteThemes,
  uiFontFamily,
  UI_FONT_FAMILY,
} from '../src/shared/themes/fluentTheme';
import lightSource from '../src/shared/themes/light.yaml?raw';
import darkSource from '../src/shared/themes/dark.yaml?raw';
import skylineLight from '../src/shared/themes/palettes/skyline.light.yaml?raw';
import skylineDark from '../src/shared/themes/palettes/skyline.dark.yaml?raw';
import sakuraLight from '../src/shared/themes/palettes/sakura.light.yaml?raw';
import sakuraDark from '../src/shared/themes/palettes/sakura.dark.yaml?raw';
import { DEFAULT_FONT_FAMILY, MONOSPACE_FONT_FAMILY } from '../src/shared/themes/fontFamilies';

const here = dirname(fileURLToPath(import.meta.url));
const themesDir = resolve(here, '../src/shared/themes');
const sources = loadThemeSources(themesDir);

describe('buildThemes preset validation', () => {
  it('rejects semantic colors with the offending file and key', () => {
    for (const key of [
      'error',
      'error-bg',
      'warning',
      'success',
      'info-bg',
      'diff-add-bg',
      'plot-reservoir-compress-bg',
      'atlas-fog-fill',
    ]) {
      expect(() =>
        validatePresetSources({ sakura: { light: { [key]: '#ff0000' } } }, sources.palettes),
      ).toThrow(new RegExp(`palettes/sakura\\.light\\.yaml: "${key}" is a semantic color`));
    }
  });

  it('rejects keys outside the preset allowlist and keys missing from the base palette', () => {
    expect(() =>
      validatePresetSources({ sakura: { dark: { 'sidebar-bg': '#000000' } } }, sources.palettes),
    ).toThrow(/palettes\/sakura\.dark\.yaml: "sidebar-bg" is not an overridable preset key/);
    expect(() =>
      validatePresetSources({ sakura: { dark: { accent: '' } } }, sources.palettes),
    ).toThrow(/"accent" must be a non-empty color string/);
    expect(() =>
      validatePresetSources({ sakura: { light: { accent: '#123456' } } }, { light: {} }),
    ).toThrow(/"accent" has no base value in light\.yaml/);
  });

  it('fails the file-based build on a forbidden key in a preset file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'closure-themes-'));
    try {
      for (const file of readdirSync(themesDir).filter((f) => f.endsWith('.yaml')))
        copyFileSync(join(themesDir, file), join(dir, file));
      mkdirSync(join(dir, 'palettes'));
      writeFileSync(
        join(dir, 'palettes', 'bad.light.yaml'),
        'accent: "#123456"\nwarning: "#ff0000"\n',
      );
      expect(() => loadThemeSources(dir)).toThrow(
        /palettes\/bad\.light\.yaml: "warning" is a semantic color/,
      );
      writeFileSync(join(dir, 'palettes', 'bad.light.yaml'), 'accent: "#123456"\n');
      writeFileSync(join(dir, 'palettes', 'oops.yaml'), 'accent: "#123456"\n');
      expect(() => loadThemeSources(dir)).toThrow(
        /preset files must be named <preset>\.<light\|dark>\.yaml/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('generated tokens.css', () => {
  it('replaces existing output completely and preserves it when source validation fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'closure-token-publish-'));
    const output = join(dir, 'tokens.css');
    try {
      writeFileSync(output, 'old output that must be replaced');
      writeTokensCss(themesDir, output);
      const validOutput = readFileSync(output, 'utf8');
      expect(validOutput).toBe(generateTokensCss(sources));
      writeTokensCss(themesDir, output);
      expect(readFileSync(output, 'utf8')).toBe(validOutput);
      const invalidThemes = join(dir, 'invalid');
      mkdirSync(invalidThemes);
      writeFileSync(join(invalidThemes, 'light.yaml'), 'accent: [');
      expect(() => writeTokensCss(invalidThemes, output)).toThrow();
      expect(readFileSync(output, 'utf8')).toBe(validOutput);
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is exactly the generator output (never hand-edited, never stale)', () => {
    const onDisk = readFileSync(resolve(here, '../src/shared/styles/tokens.css'), 'utf8');
    const normalizeBiomeCss = (css: string) =>
      css
        .replace(/'/g, '"')
        .replace(/\s+/g, ' ')
        .replace(/\s*([:;{},])\s*/g, '$1')
        .trim();
    expect(normalizeBiomeCss(onDisk)).toBe(normalizeBiomeCss(generateTokensCss(sources)));
  });

  it('keeps the serene output identical — presets only append their own section', () => {
    const withPresets = generateTokensCss(sources);
    const serene = generateTokensCss({ ...sources, presets: {} });
    const start = withPresets.indexOf('\n/* ── Theme presets');
    const end = withPresets.indexOf('\n* {', start);
    expect(start).toBeGreaterThan(0);
    expect(withPresets.slice(0, start) + withPresets.slice(end)).toBe(serene);
  });

  it('emits light/dark/system preset blocks with re-resolved dependent slots only', () => {
    const css = generateTokensCss(sources);
    for (const id of ['sakura', 'skyline']) {
      for (const mode of ['light', 'dark']) {
        const block = css.match(
          new RegExp(`\\[data-theme="${mode}"\\]\\[data-palette="${id}"\\] \\{([^}]*)\\}`),
        )?.[1];
        expect(block, `${id}/${mode}`).toBeDefined();
        expect(block).toMatch(/--accent-2:/);
        expect(block).toMatch(/--input-border-focus:/); // slot {accent} re-resolved
        expect(block).not.toMatch(/--(error|warning|success|info|diff)[\w-]*:/);
        expect(block).not.toMatch(/--on-surface:/); // untouched keys are not repeated
      }
      expect(css).toContain(`[data-theme="system"][data-palette="${id}"]`);
    }
    expect(css).not.toContain('data-palette="serene"');
  });
});

describe('Fluent preset themes', () => {
  const presets = {
    sakura: { light: sakuraLight, dark: sakuraDark },
    skyline: { light: skylineLight, dark: skylineDark },
  };

  it('keeps closureThemes as the serene pair for existing callers', () => {
    expect(closureThemes).toBe(closurePaletteThemes.serene);
    expect(closurePaletteThemes.skyline.light.colorBrandForeground1).toBe('#1f5fa6');
    expect(closurePaletteThemes.sakura.dark.colorBrandBackground).toBe('#f29bbe');
  });

  it('falls back only the broken preset to serene, with a diagnostic', () => {
    const semantic = loadClosurePaletteThemes(lightSource, darkSource, {
      ...presets,
      sakura: { light: 'error: "#ff0000"\n', dark: sakuraDark },
    });
    expect(semantic.diagnostics.sakura).toMatch(
      /palettes\/sakura\.light\.yaml: "error" is a semantic color/,
    );
    expect(semantic.themes.sakura).toBe(semantic.themes.serene);
    expect(semantic.diagnostics.skyline).toBeUndefined();
    expect(semantic.themes.skyline.light.colorBrandForeground1).toBe('#1f5fa6');

    const badHex = loadClosurePaletteThemes(lightSource, darkSource, {
      ...presets,
      skyline: { light: skylineLight, dark: 'accent: "blue"\n' },
    });
    expect(badHex.diagnostics.skyline).toMatch(
      /palettes\/skyline\.dark\.yaml: accent must be a #rrggbb color/,
    );
    expect(badHex.themes.skyline).toBe(badHex.themes.serene);
    expect(badHex.diagnostics.sakura).toBeUndefined();

    const missing = loadClosurePaletteThemes(lightSource, darkSource, { sakura: presets.sakura });
    expect(missing.diagnostics.skyline).toMatch(/preset source missing/);
    expect(missing.themes.skyline).toBe(missing.themes.serene);

    const malformed = loadClosurePaletteThemes(lightSource, darkSource, {
      ...presets,
      sakura: { light: 'accent: [', dark: sakuraDark },
    });
    expect(malformed.diagnostics.sakura).toBeTruthy();
    expect(malformed.themes.sakura.light.colorNeutralBackground1).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('an empty preset file equals serene colours (not an error)', () => {
    const empty = loadClosurePaletteThemes(lightSource, darkSource, {
      ...presets,
      sakura: { light: '', dark: '# nothing\n' },
    });
    expect(empty.diagnostics.sakura).toBeUndefined();
    expect(empty.themes.sakura.light.colorBrandBackground).toBe(
      empty.themes.serene.light.colorBrandBackground,
    );
  });
});

describe('uiFontFamily', () => {
  it('prefers bundled Latin and Chinese faces before platform fallbacks', () => {
    for (const platform of ['win32', 'darwin', 'linux', '', 'freebsd']) {
      expect(uiFontFamily(platform).startsWith('"Google Sans", "Noto Sans SC", ')).toBe(true);
    }
    expect(uiFontFamily('win32')).toContain('"Microsoft YaHei UI"');
    expect(uiFontFamily('darwin')).toContain('"PingFang SC"');
    const linuxSans = uiFontFamily('linux');
    expect(linuxSans).toContain('"Noto Sans CJK SC"');
    expect(linuxSans).toContain('"Source Han Sans SC"');
    expect(linuxSans).toContain('"WenQuanYi Micro Hei"');
    expect(linuxSans).toContain('"WenQuanYi Zen Hei"');
    expect(MONOSPACE_FONT_FAMILY).toContain('"Noto Sans Mono CJK SC"');
    expect(MONOSPACE_FONT_FAMILY).toContain('"DejaVu Sans Mono"');
    expect(MONOSPACE_FONT_FAMILY).toContain('"Liberation Mono"');
    expect(MONOSPACE_FONT_FAMILY.indexOf('Consolas')).toBeLessThan(
      MONOSPACE_FONT_FAMILY.indexOf('"Noto Sans Mono CJK SC"'),
    );
    const fallback = uiFontFamily('freebsd');
    for (const family of [
      '"Segoe UI"',
      '-apple-system',
      '"PingFang SC"',
      '"Noto Sans CJK SC"',
      '"WenQuanYi Micro Hei"',
      '"WenQuanYi Zen Hei"',
    ])
      expect(fallback).toContain(family);
    expect(fallback.endsWith('sans-serif')).toBe(true);
  });

  it('keeps all presets, numeric text and generated font roles on the same defaults', () => {
    expect(UI_FONT_FAMILY).toBe(uiFontFamily(''));
    for (const pair of Object.values(closurePaletteThemes)) {
      for (const theme of Object.values(pair)) {
        expect(theme.fontFamilyBase).toBe(UI_FONT_FAMILY);
        expect(theme.fontFamilyNumeric).toBe(UI_FONT_FAMILY);
        expect(theme.fontFamilyMonospace).toBe(MONOSPACE_FONT_FAMILY);
      }
    }
    const css = generateTokensCss(sources);
    expect(css).toContain(`--font-ui: ${DEFAULT_FONT_FAMILY};`);
    expect(css).toContain('--font-display: var(--font-ui);');
    expect(css).toContain(`--font-mono: ${MONOSPACE_FONT_FAMILY};`);
  });
});
