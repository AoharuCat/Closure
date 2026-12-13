/**
 * Atlas i18n parity & creator-native vocabulary guard (Wave 8 Stage 0.1).
 *
 * 1. 1:1 flattened key parity between zh-CN/atlas.yaml and en-US/atlas.yaml.
 * 2. Every leaf value is a non-empty string and interpolation placeholders match 1:1.
 * 3. All newly added Wave 8 creator-native namespaces in zh-CN are free of engineering jargon.
 * 4. Existing legacy keys remain intact and resolvable through the live i18n loader.
 */
import { describe, expect, it } from 'vitest';
import { parse as loadYaml } from 'yaml';
import zhRaw from '../src/shared/i18n/zh-CN/atlas.yaml?raw';
import enRaw from '../src/shared/i18n/en-US/atlas.yaml?raw';
import { loadLocale, SUPPORTED_LOCALES, translate } from '../src/shared/i18n/useI18n';

function flattenLeaves(node: unknown, prefix: string, out: Map<string, string>): void {
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flattenLeaves(value, path, out);
    } else if (typeof value === 'string') {
      out.set(path, value);
    } else {
      throw new Error(`Non-string leaf at ${path}: ${typeof value}`);
    }
  }
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
}

const zhDoc = loadYaml(zhRaw) as Record<string, unknown>;
const enDoc = loadYaml(enRaw) as Record<string, unknown>;
const zhLeaves = new Map<string, string>();
const enLeaves = new Map<string, string>();
flattenLeaves(zhDoc.atlas, 'atlas', zhLeaves);
flattenLeaves(enDoc.atlas, 'atlas', enLeaves);

const CREATOR_NATIVE_NAMESPACES = [
  'sandbox',
  'viewMode',
  'temporal',
  'fog',
  'onboarding',
  'overlays',
  'inspector',
  'passageEditor',
  'evolution',
  'syncConflict',
  'anchors',
] as const;

describe('atlas i18n parity & creator-native foundation', () => {
  it('maintains 100% 1:1 key parity between zh-CN and en-US', () => {
    expect(zhLeaves.size).toBeGreaterThan(700);
    expect([...zhLeaves.keys()].sort()).toEqual([...enLeaves.keys()].sort());
  });

  it('has non-empty values and matching interpolation placeholders on both sides', () => {
    for (const [key, zhValue] of zhLeaves) {
      const enValue = enLeaves.get(key);
      expect(enValue, `missing en-US key ${key}`).toBeDefined();
      expect(zhValue.trim().length, `empty zh-CN value at ${key}`).toBeGreaterThan(0);
      expect(enValue!.trim().length, `empty en-US value at ${key}`).toBeGreaterThan(0);
      expect(extractPlaceholders(zhValue), `placeholder mismatch at ${key}`).toEqual(
        extractPlaceholders(enValue!),
      );
    }
  });

  it('preserves legacy keys and resolves new creator-native namespaces via translate()', () => {
    const legacyKeys = [
      'atlas.title',
      'atlas.openFromCard',
      'atlas.openFromScene',
      'atlas.workspace.authored',
      'atlas.reading.title',
      'atlas.reading.horizon',
      'atlas.generate',
      'atlas.adopt',
      'atlas.discard',
      'atlas.baseImage.remap',
    ];
    for (const key of legacyKeys) {
      expect(translate('zh-CN', key)).not.toBe(key);
      expect(translate('en-US', key)).not.toBe(key);
    }
    for (const ns of CREATOR_NATIVE_NAMESPACES) {
      const nsKeys = [...zhLeaves.keys()].filter((k) => k.startsWith(`atlas.${ns}.`));
      expect(nsKeys.length, `namespace atlas.${ns} must not be empty`).toBeGreaterThan(0);
      for (const key of nsKeys) {
        expect(translate('zh-CN', key)).not.toBe(key);
        expect(translate('en-US', key)).not.toBe(key);
      }
    }
  });

  it('keeps new creator-native zh-CN copy free of engineering jargon', () => {
    const banned =
      /\b(JSON|as-of|POV|patch(es)?|schema|annotationId|patchId|slice(s)?|payload|spatial-travel-conflict|art_overrides)\b/i;
    for (const ns of CREATOR_NATIVE_NAMESPACES) {
      for (const [key, value] of zhLeaves) {
        if (!key.startsWith(`atlas.${ns}.`)) continue;
        const stripped = value.replace(/\{[^}]+\}/g, '');
        expect(stripped, `engineering jargon in ${key}: ${value}`).not.toMatch(banned);
      }
    }
  });

  it('CR-waves-acd-11 & 12: resolves common.close and atlas.onboarding fallback place titles across all 10 locales without bare keys', async () => {
    const keys = [
      'common.close',
      'atlas.onboarding.fallbackStart',
      'atlas.onboarding.fallbackHub',
      'atlas.onboarding.fallbackDestination',
    ] as const;
    for (const locale of SUPPORTED_LOCALES) {
      await loadLocale(locale);
      for (const key of keys) {
        const value = translate(locale, key);
        expect(value, `${locale} ${key} must not render bare key`).not.toBe(key);
        expect(value.trim().length, `${locale} ${key} must not be empty`).toBeGreaterThan(0);
      }
    }
  });
});
