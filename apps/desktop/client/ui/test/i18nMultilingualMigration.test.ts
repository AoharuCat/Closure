import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultWritingRulesConfig } from '@closure/shared-contracts';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import { SUPPORTED_LOCALES } from '../src/shared/i18n/locales';
import { buildLeaderAutoRemediatePrompt } from '../src/features/outline/preWriteReadinessStore';
import { promiseText, promiseMessageKeys } from '../src/features/foreshadow/promiseMessages';
import { getTourCopy, TOUR_STEP_I18N_KEY_MAP, TOUR_STEPS } from '../src/features/tour/tourSteps';
import {
  BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESETS,
  arbitrateWritingRules,
  resolveLocalizedSuiteName,
  resolveLocalizedSuiteTagline,
  resolveLocalizedTitlePresetLabel,
} from '../src/features/writing-rules/builtInSuites';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../../..');

beforeAll(async () => {
  await Promise.all(SUPPORTED_LOCALES.map((loc) => loadLocale(loc)));
});

describe('Closure 0.5.0 P1R1 — 10-locale i18n migration & binary-locale guard', () => {
  it('loads all 10 official locales and resolves pre-write readiness remediation prompt without zh-only hardcoding', () => {
    const check = {
      domain: 'plot_hierarchy' as const,
      checkId: 'plot.episode_scenes',
      passed: false as const,
      remediationTrack: 'auto_remediable_by_leader' as const,
      summaryZh: 'Missing scenes',
      suggestedTools: ['scene_graph_update'],
    };
    const prompts = new Map<string, string>();
    for (const locale of SUPPORTED_LOCALES) {
      const prompt = buildLeaderAutoRemediatePrompt({
        episode: { id: 'ep-1', index: 0, title: '' },
        checks: [check],
        locale,
      });
      expect(prompt).not.toContain('outlinePage.readinessValve.');
      expect(prompt).toContain('scene_graph_update');
      expect(prompt).toContain('ep-1');
      if (!locale.startsWith('zh') && locale !== 'ja-JP') {
        expect(prompt).not.toMatch(/请针对第|请先自动补齐|建议工具/);
      }
      prompts.set(locale, prompt);
    }
    // Non-zh/non-en locales (e.g., ja-JP, ko-KR, fr-FR, de-DE, ru-RU) produce distinct localized prompts
    expect(prompts.get('ja-JP')).not.toBe(prompts.get('en-US'));
    expect(prompts.get('ko-KR')).not.toBe(prompts.get('en-US'));
    expect(prompts.get('fr-FR')).not.toBe(prompts.get('en-US'));
    expect(prompts.get('de-DE')).not.toBe(prompts.get('en-US'));
    expect(prompts.get('ru-RU')).not.toBe(prompts.get('en-US'));
  });

  it('resolves all 158 promise catalog keys & revisionFormat across all 10 locales', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const p = promiseText(locale);
      for (const key of promiseMessageKeys) {
        const val = p(key);
        expect(val.trim().length, `${locale} ${key} non-empty`).toBeGreaterThan(0);
        expect(val, `${locale} ${key} no raw key`).not.toContain('structure.promise.');
      }
      const rev = translate(locale, 'structure.promise.revisionFormat', { rev: 7 });
      expect(rev).toContain('7');
      expect(rev).not.toContain('{rev}');
    }
  });

  it('resolves all 12 built-in style suites, 8 title presets, and arbitration warnings across all 10 locales', () => {
    const baseCfg = createDefaultWritingRulesConfig();
    const conflictCfg = {
      ...baseCfg,
      bookDistributionProfile: 'public_serialized' as const,
      adultIntimacy: {
        ...baseCfg.adultIntimacy,
        arousalGatePolicy: 'unrestricted_erotica' as const,
      },
      cameraDiscipline: {
        ...baseCfg.cameraDiscipline,
        pov: {
          ...baseCfg.cameraDiscipline.pov,
          mode: 'omniscient_observer' as const,
        },
        mind: {
          ...baseCfg.cameraDiscipline.mind,
          introspectionMode: 'anchor_introspection_only' as const,
        },
      },
    };
    const warnings = arbitrateWritingRules(conflictCfg);
    expect(warnings.length).toBeGreaterThanOrEqual(2);

    for (const locale of SUPPORTED_LOCALES) {
      const t = (key: string, vars?: Record<string, string | number>) =>
        translate(locale, key, vars);
      for (const suite of BUILT_IN_STYLE_SUITES) {
        const name = resolveLocalizedSuiteName(suite, t);
        const tagline = resolveLocalizedSuiteTagline(suite, t);
        expect(name.trim().length).toBeGreaterThan(0);
        expect(tagline.trim().length).toBeGreaterThan(0);
        expect(name).not.toContain('writingRulesStudio.');
      }
      for (const preset of BUILTIN_TITLE_PRESETS) {
        const label = resolveLocalizedTitlePresetLabel(preset, t);
        expect(label.trim().length).toBeGreaterThan(0);
        expect(label).not.toContain('writingRulesStudio.');
      }
      for (const warning of warnings) {
        const msg = t(warning.messageKey, warning.messageVars);
        expect(msg.trim().length).toBeGreaterThan(0);
        expect(msg).not.toBe(warning.messageKey);
      }
    }
  });

  it('resolves spotlight tour copy and all 6 step titles/bodies/hints across all 10 locales', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const copy = getTourCopy(locale);
      expect(copy.bannerTitle.trim().length).toBeGreaterThan(0);
      expect(copy.stepCounter(2, 6)).toContain('2');
      expect(copy.stepCounter(2, 6)).toContain('6');
      for (const step of TOUR_STEPS) {
        const shortKey = TOUR_STEP_I18N_KEY_MAP[step.id];
        for (const field of ['title', 'body', 'hint'] as const) {
          const fullKey = `guide.tour.steps.${shortKey}.${field}`;
          const val = translate(locale, fullKey);
          expect(val, `${locale} ${fullKey}`).not.toBe(fullKey);
          expect(val.trim().length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('passes scripts/check-i18n-parity.mjs --require-all-10 with 0 binary-locale violations', () => {
    const raw = execFileSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts/check-i18n-parity.mjs'), '--require-all-10', '--json'],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    const report = JSON.parse(raw) as {
      ok: boolean;
      ui: { ok: boolean; baselineLeafCount: number };
      craftKb: { ok: boolean };
      binaryHardcode: { ok: boolean; scannedFiles: number; violationCount: number };
    };
    expect(report.ok).toBe(true);
    expect(report.ui.ok).toBe(true);
    expect(report.craftKb.ok).toBe(true);
    expect(report.binaryHardcode.ok).toBe(true);
    expect(report.binaryHardcode.scannedFiles).toBeGreaterThan(500);
    expect(report.binaryHardcode.violationCount).toBe(0);
  });

  it('static binary-locale guard catches regressions without trailing-comment leakage or block-comment misparsing', async () => {
    const mod = (await import(
      /* @vite-ignore */ new URL(
        'file:///' + resolve(REPO_ROOT, 'scripts/check-i18n-parity.mjs').replace(/\\/g, '/'),
      ).href
    )) as {
      scanBinaryLocaleViolationsInSource: (
        relPath: string,
        content: string,
      ) => Array<{ file: string; line: number; rule: string; snippet: string }>;
    };

    const sample = [
      "import { isChineseLocale } from './useI18n';",
      "const sep = resolvedLocale === 'zh-CN' ? '、' : ', '; // i18n-guard-allow: punctuation only",
      "const leaked = isZh ? '中文' : 'English';", // line 3: MUST be caught (line 2 was NOT a comment-only line)
      '// i18n-guard-allow: legitimate pure comment exemption for next line',
      "const allowed = resolvedLocale.startsWith('zh') ? 'a' : 'b';", // line 5: allowed by pure comment on line 4
      "const prefix = 'ok'; /* start trailing block comment",
      "  const insideComment = isEnglish ? 'en' : 'zh';", // line 7: inside block comment -> ignored
      "*/ const afterBlockClose = locale === 'en-US' ? 'A' : 'B';", // line 8: code after */ -> MUST be caught
      'const helperLeak = isEnglishLocale(locale);', // line 9: MUST be caught
    ].join('\n');

    const violations = mod.scanBinaryLocaleViolationsInSource('synthetic/sample.tsx', sample);
    expect(violations.map((v) => v.line)).toEqual([3, 8, 9]);
  });
});
