/**
 * buildThemes.ts — 扫描 themes/*.yaml（+ palettes/<preset>.<mode>.yaml），生成 tokens.css
 * 支持 slots.yaml 中的 {token-ref} 引用解析。
 *
 * 单源：electron.vite.config.ts 的 theme 插件（构建 / YAML 热更新）与本 CLI 共用
 * generateTokensCss——两份平行生成器曾各写一份，预设块只进一份就会在下次构建被覆盖。
 *
 * 用法：npx tsx apps/desktop/client/ui/src/shared/themes/buildThemes.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { loadYamlDocument } from '../utils/yaml';
import { validatePresetOverrides } from './paletteRules';
import { DEFAULT_FONT_FAMILY, MONOSPACE_FONT_FAMILY } from './fontFamilies';

type ColorMap = Record<string, string>;
type Mode = 'light' | 'dark';

export type ThemeSources = {
  palettes: Record<string, ColorMap>;
  slotsBase: ColorMap;
  slotsLight: ColorMap;
  slotsDark: ColorMap;
  /** preset id → per-mode override record (already validated). */
  presets: Record<string, Partial<Record<Mode, ColorMap>>>;
};

const staticTokens = `
  --font-ui: ${DEFAULT_FONT_FAMILY};
  --font-display: var(--font-ui);
  --font-mono: ${MONOSPACE_FONT_FAMILY};
  --inspector-width: 300px;
`;

export function loadYaml(filePath: string): ColorMap {
  if (!fs.existsSync(filePath)) return {};
  return (loadYamlDocument(fs.readFileSync(filePath, 'utf-8')) as ColorMap) || {};
}

export function resolveSlots(slots: ColorMap, palette: ColorMap): ColorMap {
  const resolved: ColorMap = {};
  for (const [key, val] of Object.entries(slots)) {
    const match = val.match(/^\{(.+)\}$/);
    if (match) {
      const ref = match[1];
      resolved[key] = palette[ref] ?? `var(--${ref})`;
    } else {
      resolved[key] = val;
    }
  }
  return resolved;
}

export function toVars(obj: ColorMap, indent = '  '): string {
  return Object.entries(obj)
    .map(([key, val]) => `${indent}--${key}: ${val};`)
    .join('\n');
}

/** Validates preset override records against the base palettes; throws with file + key. */
export function validatePresetSources(
  presets: Record<string, Partial<Record<Mode, unknown>>>,
  palettes: Record<string, ColorMap>,
): Record<string, Partial<Record<Mode, ColorMap>>> {
  const result: Record<string, Partial<Record<Mode, ColorMap>>> = {};
  for (const [id, modes] of Object.entries(presets)) {
    result[id] = {};
    for (const mode of ['light', 'dark'] as const) {
      if (!(mode in modes)) continue;
      const label = `palettes/${id}.${mode}.yaml`;
      const overrides = validatePresetOverrides(label, modes[mode]);
      const base = palettes[mode] ?? {};
      for (const key of Object.keys(overrides)) {
        if (!(key in base)) throw new Error(`${label}: "${key}" has no base value in ${mode}.yaml`);
      }
      result[id][mode] = overrides;
    }
  }
  return result;
}

export function loadThemeSources(themesDir: string): ThemeSources {
  const paletteFiles = fs
    .readdirSync(themesDir)
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('slots'));
  const palettes: Record<string, ColorMap> = {};
  for (const file of paletteFiles) {
    const name = path.basename(file, '.yaml');
    palettes[name] = loadYaml(path.join(themesDir, file));
  }

  const rawPresets: Record<string, Partial<Record<Mode, unknown>>> = {};
  const presetsDir = path.join(themesDir, 'palettes');
  if (fs.existsSync(presetsDir)) {
    for (const file of fs
      .readdirSync(presetsDir)
      .filter((f) => f.endsWith('.yaml'))
      .sort()) {
      const match = file.match(/^([a-z0-9-]+)\.(light|dark)\.yaml$/);
      if (!match)
        throw new Error(`palettes/${file}: preset files must be named <preset>.<light|dark>.yaml`);
      const [, id, mode] = match;
      if (id === 'serene')
        throw new Error(`palettes/${file}: "serene" is the base palette (light.yaml / dark.yaml)`);
      (rawPresets[id] ??= {})[mode as Mode] =
        loadYamlDocument(fs.readFileSync(path.join(presetsDir, file), 'utf-8')) ?? {};
    }
  }

  return {
    palettes,
    slotsBase: loadYaml(path.join(themesDir, 'slots.yaml')),
    slotsLight: loadYaml(path.join(themesDir, 'slots.light.yaml')),
    slotsDark: loadYaml(path.join(themesDir, 'slots.dark.yaml')),
    presets: validatePresetSources(rawPresets, palettes),
  };
}

function themeVarMap(sources: ThemeSources, mode: string, palette: ColorMap): ColorMap {
  const override = mode === 'dark' ? sources.slotsDark : sources.slotsLight;
  const slots = { ...sources.slotsBase, ...override };
  return { ...palette, ...resolveSlots(slots, palette) };
}

/** Every CSS variable value for mode (+ optional preset) exactly as tokens.css resolves it. */
export function resolveThemeVars(sources: ThemeSources, mode: Mode, presetId?: string): ColorMap {
  const base = sources.palettes[mode] ?? {};
  const overrides = presetId ? (sources.presets[presetId]?.[mode] ?? {}) : {};
  return themeVarMap(sources, mode, { ...base, ...overrides });
}

/** Override keys + every slot whose resolved value changes under the preset. */
export function presetVarDiff(sources: ThemeSources, presetId: string, mode: Mode): ColorMap {
  const base = sources.palettes[mode];
  const overrides = sources.presets[presetId]?.[mode];
  if (!base || !overrides) return {};
  const baseVars = themeVarMap(sources, mode, base);
  const presetVars = themeVarMap(sources, mode, { ...base, ...overrides });
  return Object.fromEntries(
    Object.entries(presetVars).filter(([key, value]) => baseVars[key] !== value),
  );
}

function buildPresetBlocks(sources: ThemeSources): string {
  let css = '';
  for (const id of Object.keys(sources.presets)) {
    const light = presetVarDiff(sources, id, 'light');
    const dark = presetVarDiff(sources, id, 'dark');
    if (Object.keys(light).length > 0) {
      css += `[data-theme="light"][data-palette="${id}"] {\n${toVars(light)}\n}\n\n`;
    }
    if (Object.keys(dark).length > 0) {
      css += `[data-theme="dark"][data-palette="${id}"] {\n${toVars(dark)}\n}\n\n`;
    }
    // system: light preset outside the media query; the dark media block must
    // re-assert every key the light block touched (same specificity, later wins).
    if (Object.keys(light).length > 0) {
      css += `[data-theme="system"][data-palette="${id}"] {\n${toVars(light)}\n}\n\n`;
    }
    const darkBase = sources.palettes.dark;
    if (darkBase && (Object.keys(light).length > 0 || Object.keys(dark).length > 0)) {
      const darkAll = themeVarMap(sources, 'dark', {
        ...darkBase,
        ...(sources.presets[id]?.dark ?? {}),
      });
      const keys = [...new Set([...Object.keys(light), ...Object.keys(dark)])];
      const systemDark = Object.fromEntries(
        keys.filter((key) => key in darkAll).map((key) => [key, darkAll[key]]),
      );
      css += `@media (prefers-color-scheme: dark) {\n  [data-theme="system"][data-palette="${id}"] {\n${toVars(systemDark, '    ')}\n  }\n}\n\n`;
    }
  }
  return css;
}

/** Confirmed zero-reference tokens omitted from generated CSS (kept in YAML for compatibility). */
const OMITTED_EMITTED_TOKENS = new Set([
  'provider-dot-gcp',
  'provider-dot-anthropic',
  'sidebar-icon-active',
  'overlay-on-media-scrim-top',
  'overlay-on-media-scrim-bottom',
  'overlay-on-media-control',
  'overlay-on-media-control-hover',
  'overlay-on-media-control-active',
  'overlay-on-media-border-strong',
  'overlay-on-media-danger',
  'overlay-on-media-backdrop',
]);

function filterEmittedVars(vars: ColorMap): ColorMap {
  return Object.fromEntries(
    Object.entries(vars).filter(([key]) => !OMITTED_EMITTED_TOKENS.has(key)),
  );
}

function diffThemeVars(base: ColorMap, target: ColorMap): ColorMap {
  return Object.fromEntries(Object.entries(target).filter(([key, value]) => base[key] !== value));
}

export function generateTokensCss(sources: ThemeSources): string {
  const { palettes } = sources;
  if (!palettes['light']) throw new Error('light.yaml is required as the base theme');

  const lightVars = filterEmittedVars(themeVarMap(sources, 'light', palettes['light']));
  let css = `/* Auto-generated by buildThemes — DO NOT EDIT */\n\n`;

  // Merge :root and [data-theme="light"] so the 200+ base tokens are emitted once.
  css += `:root,\n[data-theme="light"] {\n  color-scheme: light;\n${toVars(lightVars)}\n${staticTokens}}\n\n`;

  // Each non-light palette theme emits only keys that differ from light.
  for (const name of Object.keys(palettes)) {
    if (name === 'light') continue;
    const scheme = name === 'dark' ? 'dark' : 'light';
    const diff = diffThemeVars(
      lightVars,
      filterEmittedVars(themeVarMap(sources, name, palettes[name])),
    );
    css += `[data-theme="${name}"] {\n  color-scheme: ${scheme};\n${toVars(diff)}\n}\n\n`;
  }

  // system theme follows prefers-color-scheme (inherits light tokens from :root otherwise)
  if (palettes['dark']) {
    const darkDiff = diffThemeVars(
      lightVars,
      filterEmittedVars(themeVarMap(sources, 'dark', palettes['dark'])),
    );
    css += `@media (prefers-color-scheme: dark) {\n  [data-theme="system"] {\n    color-scheme: dark;\n${toVars(darkDiff, '    ')}\n  }\n}\n`;
  }

  // Theme presets (serene = base, no extra block)
  const presetCss = buildPresetBlocks(sources);
  if (presetCss) css += `\n/* ── Theme presets (palettes/*.yaml) ── */\n\n${presetCss.trimEnd()}\n`;

  // Global reset
  css += `\n* {\n  box-sizing: border-box;\n}\n\nhtml,\nbody,\n#root {\n  margin: 0;\n  min-height: 100%;\n}\n\nbody {\n  background: var(--background);\n  color: var(--on-surface);\n  font-family: var(--font-ui);\n}\n`;
  return css;
}

export function writeTokensCss(themesDir: string, outFile: string): void {
  const css = generateTokensCss(loadThemeSources(themesDir));
  const temporaryFile = `${outFile}.${randomUUID()}.tmp`;
  // Replace a complete file: Windows watchers can hold the previous file open,
  // and a failed generation must not truncate the last usable token sheet.
  try {
    fs.writeFileSync(temporaryFile, css, { encoding: 'utf-8', flag: 'wx' });
    fs.renameSync(temporaryFile, outFile);
  } finally {
    fs.rmSync(temporaryFile, { force: true });
  }
}

// CLI entry — importing this module (vite config, tests) must not write files.
const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === selfPath) {
  const themesDir = path.dirname(selfPath);
  const outFile = path.resolve(themesDir, '../styles/tokens.css');
  writeTokensCss(themesDir, outFile);
  console.log(`Generated ${outFile}`);
}
