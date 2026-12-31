import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  CORE_HOISTED_KEY_PATHS,
  I18N_CORE_DOMAINS,
  I18N_FEATURE_DOMAINS,
} from '../src/shared/i18n/domains';
import {
  I18nMergeCollisionError,
  compileLocaleCoreAndDomains,
  compileLocaleDirectory,
  deepMergeI18nMessages,
} from '../vite-plugins/i18nPrecompilePlugin';
import {
  LOCALE_REGISTRY,
  SUPPORTED_LOCALES,
  _resetI18nCacheForTest,
  availableLocales,
  buildAiCollaborationLanguageDirective,
  detectSystemLocale,
  ensureI18nDomains,
  getActiveRequestedDomains,
  getLoadedDomains,
  getLoadedLocales,
  getLocaleMeta,
  hasTranslationKey,
  isDomainLoaded,
  isLocaleCoreLoaded,
  isLocaleLoaded,
  loadLocale,
  loadLocaleCore,
  normalizeLocaleTag,
  preloadLocaleForSwitch,
  topKeyToDomain,
  translate,
  translateOr,
  useI18n,
} from '../src/shared/i18n/useI18n';

function Probe({ locale, msgKey }: { locale: string; msgKey: string }) {
  const { t, ready } = useI18n(locale);
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-testid': 'ready' }, String(ready)),
    React.createElement('span', { 'data-testid': 'value' }, t(msgKey)),
  );
}

describe('i18nEngine (precompiled JSON lazy-loading + 10-locale registry)', () => {
  const originalClosureDesktop = (window as unknown as Record<string, unknown>).closureDesktop;

  afterEach(() => {
    cleanup();
    if (originalClosureDesktop === undefined) {
      delete (window as unknown as Record<string, unknown>).closureDesktop;
    } else {
      (window as unknown as Record<string, unknown>).closureDesktop = originalClosureDesktop;
    }
  });

  afterAll(async () => {
    // Restore baseline zh-CN & en-US for any downstream tests sharing a worker.
    await Promise.all([loadLocale('zh-CN'), loadLocale('en-US')]);
  });

  it('defines the authoritative 10 LTR locales with native names and BCP-47 tags', () => {
    expect(SUPPORTED_LOCALES).toEqual([
      'zh-CN',
      'zh-TW',
      'en-US',
      'ja-JP',
      'ko-KR',
      'es-ES',
      'fr-FR',
      'de-DE',
      'pt-BR',
      'ru-RU',
    ]);
    expect(LOCALE_REGISTRY).toHaveLength(10);
    for (const meta of LOCALE_REGISTRY) {
      expect(meta.dir).toBe('ltr');
      expect(meta.nativeName.trim().length).toBeGreaterThan(0);
      expect(meta.bcp47.trim().length).toBeGreaterThan(0);
      expect(getLocaleMeta(meta.code)).toEqual(meta);
    }
    expect(availableLocales).toContain('zh-CN');
    expect(availableLocales).toContain('en-US');
  });

  it('detectSystemLocale & normalizeLocaleTag accurately map all 10 system languages and regional variants', () => {
    const cases: Array<[string, string]> = [
      ['zh-CN', 'zh-CN'],
      ['zh-Hans', 'zh-CN'],
      ['zh-SG', 'zh-CN'],
      ['zh', 'zh-CN'],
      ['zh-TW', 'zh-TW'],
      ['zh-HK', 'zh-TW'],
      ['zh-MO', 'zh-TW'],
      ['zh-Hant', 'zh-TW'],
      ['zh-Hant-HK', 'zh-TW'],
      ['en-US', 'en-US'],
      ['en-GB', 'en-US'],
      ['ja', 'ja-JP'],
      ['ja-JP', 'ja-JP'],
      ['ko', 'ko-KR'],
      ['ko-KR', 'ko-KR'],
      ['es', 'es-ES'],
      ['es-MX', 'es-ES'],
      ['fr', 'fr-FR'],
      ['fr-CA', 'fr-FR'],
      ['de', 'de-DE'],
      ['de-AT', 'de-DE'],
      ['pt', 'pt-BR'],
      ['pt-BR', 'pt-BR'],
      ['pt-PT', 'pt-BR'],
      ['ru', 'ru-RU'],
      ['ru-RU', 'ru-RU'],
      ['sv-SE', 'en-US'],
    ];

    for (const [raw, expected] of cases) {
      expect(normalizeLocaleTag(raw)).toBe(expected);
    }

    // Exercise detectSystemLocale() via window.closureDesktop.getLocale() for all available locales
    for (const locale of availableLocales) {
      (window as unknown as Record<string, unknown>).closureDesktop = {
        system: { getLocale: () => locale },
      };
      expect(detectSystemLocale()).toBe(locale);
    }

    // Traditional Chinese variants resolve to zh-TW when present in availableLocales, else en-US
    (window as unknown as Record<string, unknown>).closureDesktop = {
      system: { getLocale: () => 'zh-Hant-HK' },
    };
    const expectedHant = availableLocales.includes('zh-TW') ? 'zh-TW' : 'en-US';
    expect(detectSystemLocale()).toBe(expectedHant);
  });

  it('lazily loads only the requested locale and hot-switches cleanly with caching', async () => {
    _resetI18nCacheForTest();
    expect(getLoadedLocales()).toEqual([]);
    expect(isLocaleLoaded('zh-CN')).toBe(false);
    expect(isLocaleLoaded('en-US')).toBe(false);

    // Load only zh-CN: en-US must NOT be eagerly loaded
    const zhMessages = await loadLocale('zh-CN');
    expect(zhMessages).not.toBeNull();
    expect(isLocaleLoaded('zh-CN')).toBe(true);
    expect(isLocaleLoaded('en-US')).toBe(false);
    expect(getLoadedLocales()).toEqual(['zh-CN']);

    // Concurrent calls for en-US deduplicate and cache cleanly
    const [en1, en2] = await Promise.all([loadLocale('en-US'), loadLocale('en-US')]);
    expect(en1).not.toBeNull();
    expect(en1).toBe(en2);
    expect(isLocaleLoaded('en-US')).toBe(true);
    expect(getLoadedLocales().sort()).toEqual(['en-US', 'zh-CN']);

    // Verify backward-compatible non-hook APIs
    expect(hasTranslationKey('zh-CN', 'fileEditor.confirmCloseDesc')).toBe(true);
    expect(translate('zh-CN', 'fileEditor.confirmCloseDesc', { name: 'ch01.md' })).toContain(
      'ch01.md',
    );
    expect(translate('en-US', 'fileEditor.confirmCloseDesc', { name: 'ch01.md' })).toContain(
      'ch01.md',
    );
    expect(translateOr('en-US', 'non.existent.key', 'Hello {who}', { who: 'Closure' })).toBe(
      'Hello Closure',
    );
  });

  it('useI18n hot-loads and re-renders when switching from unloaded locale to loaded locale', async () => {
    _resetI18nCacheForTest();
    const { rerender } = render(
      React.createElement(Probe, { locale: 'zh-CN', msgKey: 'fileEditor.cancel' }),
    );

    await waitFor(() => {
      expect(screen.getByTestId('ready').textContent).toBe('true');
    });
    const zhCancel = screen.getByTestId('value').textContent;
    expect(zhCancel).not.toBe('fileEditor.cancel');

    rerender(React.createElement(Probe, { locale: 'en-US', msgKey: 'fileEditor.cancel' }));
    await waitFor(() => {
      expect(screen.getByTestId('value').textContent).toBe('Cancel');
    });
  });

  it('deep-merges nested YAML trees and throws I18nMergeCollisionError on duplicate leaf keys or shape conflicts', () => {
    const merged: Record<string, unknown> = {};
    const origins = new Map<string, string>();

    deepMergeI18nMessages(
      merged,
      { settings: { general: { title: 'General' } } },
      { locale: 'en-US', currentFile: 'a.yaml', keyOrigin: origins },
    );
    deepMergeI18nMessages(
      merged,
      { settings: { general: { subtitle: 'Preferences' }, theme: { dark: 'Dark' } } },
      { locale: 'en-US', currentFile: 'b.yaml', keyOrigin: origins },
    );

    expect(merged).toEqual({
      settings: {
        general: { title: 'General', subtitle: 'Preferences' },
        theme: { dark: 'Dark' },
      },
    });

    // Duplicate leaf collision must throw
    expect(() =>
      deepMergeI18nMessages(
        merged,
        { settings: { general: { title: 'Overwrite' } } },
        { locale: 'en-US', currentFile: 'c.yaml', keyOrigin: origins },
      ),
    ).toThrow(I18nMergeCollisionError);

    // Object vs scalar structural collision must throw
    expect(() =>
      deepMergeI18nMessages(
        merged,
        { settings: { theme: 'not-an-object' } },
        { locale: 'en-US', currentFile: 'd.yaml', keyOrigin: origins },
      ),
    ).toThrow(I18nMergeCollisionError);

    // End-to-end compileLocaleDirectory on a temp directory verifies deep merge & collision fail-fast
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-i18n-merge-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'a.yaml'), 'shared:\n  one: "1"\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'b.yaml'), 'shared:\n  two: "2"\n', 'utf8');
      const ok = compileLocaleDirectory(tmpDir, 'test-LOC');
      expect(ok.messages).toEqual({ shared: { one: '1', two: '2' } });

      fs.writeFileSync(path.join(tmpDir, 'c.yaml'), 'shared:\n  one: "dup"\n', 'utf8');
      expect(() => compileLocaleDirectory(tmpDir, 'test-LOC')).toThrow(I18nMergeCollisionError);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('includes the 3 cleaned YAML copy fixes with intact keys (M-P1-19 / M-P2-36 / M-P2-16)', async () => {
    await Promise.all([loadLocale('zh-CN'), loadLocale('en-US')]);

    // M-P1-19: ~/.orison/skills/ -> ~/.closure/skills/
    expect(translate('zh-CN', 'agent.methodologyPickerEmptyHint')).toContain('~/.closure/skills/');
    expect(translate('zh-CN', 'agent.methodologyPickerEmptyHint')).not.toContain(
      '~/.orison/skills/',
    );
    expect(translate('zh-CN', 'agent.noSkillPackages')).toContain('~/.closure/skills/');
    expect(translate('en-US', 'agent.methodologyPickerEmptyHint')).toContain('~/.closure/skills/');
    expect(translate('en-US', 'agent.noSkillPackages')).toContain('~/.closure/skills/');

    // M-P2-36: remove leading "+ " from personaCustomCreateBlankBtn
    expect(translate('zh-CN', 'overviewSetup.personaCustomCreateBlankBtn').startsWith('+')).toBe(
      false,
    );
    expect(translate('en-US', 'overviewSetup.personaCustomCreateBlankBtn').startsWith('+')).toBe(
      false,
    );

    // M-P2-16: no leftover Chinese title samples in en-US
    expect(
      translate('en-US', 'outlineMirrorPrecheck.titleRules.sampleTitlesPlaceholder'),
    ).not.toMatch(/[\u4e00-\u9fff]/);
    expect(translate('en-US', 'outlineMirrorPrecheck.titleRules.fillDemoSample')).not.toMatch(
      /[\u4e00-\u9fff]/,
    );
    expect(
      translate('en-US', 'writingRulesStudio.titleRules.volumeExamplePlaceholder'),
    ).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('builds clear AI collaboration language directives for UI locale and optional manuscript language', () => {
    const jaDirective = buildAiCollaborationLanguageDirective('ja-JP');
    expect(jaDirective).toContain('Japanese');
    expect(jaDirective).toContain('[ja-JP]');

    const splitDirective = buildAiCollaborationLanguageDirective('en-US', 'zh-TW');
    expect(splitDirective).toContain('English');
    expect(splitDirective).toContain('[en-US]');
    expect(splitDirective).toContain('Traditional Chinese');
    expect(splitDirective).toContain('[zh-TW]');
  });

  it('splits locale YAML domains into core + 12 disjoint feature domains whose merge equals full compile', async () => {
    const ruDir = path.resolve(__dirname, '../src/shared/i18n/ru-RU');
    const full = compileLocaleDirectory(ruDir, 'ru-RU');
    const split = compileLocaleCoreAndDomains(ruDir, 'ru-RU');

    expect(split.coreFiles).toHaveLength(4);
    expect(Object.keys(split.domains)).toHaveLength(12);

    const coreBytes = Buffer.byteLength(JSON.stringify(split.core), 'utf8');
    expect(coreBytes).toBeLessThan(480 * 1024);

    for (const [domain, tree] of Object.entries(split.domains)) {
      const bytes = Buffer.byteLength(JSON.stringify(tree), 'utf8');
      expect(bytes, `ru-RU-${domain} exceeds 220 KiB`).toBeLessThan(220 * 1024);
    }

    // Merging core + all 12 feature domains reproduces full compile verbatim
    const merged: Record<string, unknown> = {};
    const origins = new Map<string, string>();
    for (const file of Object.values(split.domains)) {
      deepMergeI18nMessages(merged, file, {
        locale: 'ru-RU',
        currentFile: 'feature',
        keyOrigin: origins,
      });
    }
    const coreOnly: Record<string, unknown> = {};
    for (const topKey of Object.keys(split.core)) {
      if (!(topKey in split.topKeyToDomain)) {
        coreOnly[topKey] = split.core[topKey];
      }
    }
    deepMergeI18nMessages(merged, coreOnly, {
      locale: 'ru-RU',
      currentFile: 'core',
      keyOrigin: origins,
    });
    expect(merged).toEqual(full.messages);

    // Runtime virtual loader in test mode returns the complete merged tree cleanly
    _resetI18nCacheForTest();
    const loadedRu = await loadLocale('ru-RU');
    expect(loadedRu).toEqual(full.messages);
  });

  it('hoists every CORE_HOISTED_KEY_PATHS leaf verbatim into core for en-US, zh-CN, and ru-RU', () => {
    const i18nRoot = path.resolve(__dirname, '../src/shared/i18n');
    const readPath = (obj: unknown, kp: string): unknown =>
      kp.split('.').reduce<unknown>((acc, seg) => {
        if (acc && typeof acc === 'object') return (acc as Record<string, unknown>)[seg];
        return undefined;
      }, obj);
    expect(I18N_CORE_DOMAINS).toHaveLength(4);
    expect(I18N_FEATURE_DOMAINS).toHaveLength(12);

    for (const locale of ['en-US', 'zh-CN', 'ru-RU'] as const) {
      const split = compileLocaleCoreAndDomains(path.join(i18nRoot, locale), locale);
      for (const kp of CORE_HOISTED_KEY_PATHS) {
        const expected = readPath(split.messages, kp);
        expect(expected, `${locale} missing source key ${kp}`).toBeDefined();
        expect(readPath(split.core, kp), `${locale} missing hoisted key ${kp}`).toEqual(expected);
      }
      expect(Buffer.byteLength(JSON.stringify(split.core), 'utf8')).toBeLessThan(480 * 1024);
    }
  });

  it('loadLocaleCore loads only core + hoisted chrome keys with zero feature domains fetched', async () => {
    _resetI18nCacheForTest();
    await loadLocaleCore('ru-RU');
    expect(isLocaleCoreLoaded('ru-RU')).toBe(true);
    expect(getLoadedDomains('ru-RU')).toEqual([]);
    expect(getActiveRequestedDomains()).toEqual([]);

    for (const key of [
      'welcome.brand',
      'settings.closeDialogMinimizeToTray',
      'settings.modelReadiness.missingTextModelTitle',
      'fileEditor.close',
      'kbIndex.indexedSuccess',
      'guide.v3.helpMenuOnboarding',
    ]) {
      expect(translate('ru-RU', key)).not.toBe(key);
    }
    expect(getLoadedDomains('ru-RU')).toEqual([]);
  });

  it('ensureI18nDomains loads only requested domains and preserves hoisted keys on deep merge', async () => {
    _resetI18nCacheForTest();
    await loadLocaleCore('en-US');
    const hoistedClose = translate('en-US', 'fileEditor.close');
    const hoistedBrand = translate('en-US', 'welcome.brand');
    expect(isDomainLoaded('visualStudio', 'en-US')).toBe(false);
    expect(isDomainLoaded('outline', 'en-US')).toBe(false);

    await ensureI18nDomains(['visualStudio', 'outline'], 'en-US');
    expect(getLoadedDomains('en-US').sort()).toEqual(['outline', 'visualStudio']);
    expect(getActiveRequestedDomains().sort()).toEqual(['outline', 'visualStudio']);
    expect(isDomainLoaded('settings', 'en-US')).toBe(false);
    expect(translate('en-US', 'fileEditor.close')).toBe(hoistedClose);
    expect(translate('en-US', 'welcome.brand')).toBe(hoistedBrand);
    expect(translate('en-US', 'fileEditor.confirmCloseDesc', { name: 'ch1.md' })).toContain(
      'ch1.md',
    );
    expect(translate('en-US', 'structure.visualBadge.adoptedTitle')).not.toBe(
      'structure.visualBadge.adoptedTitle',
    );
  });

  it('preloadLocaleForSwitch preloads core + activeRequestedDomains only for zero-flash switching', async () => {
    _resetI18nCacheForTest();
    await loadLocaleCore('en-US');
    await ensureI18nDomains(['atlas', 'decon'], 'en-US');

    expect(await preloadLocaleForSwitch('zh-CN')).toBe('zh-CN');
    expect(isLocaleCoreLoaded('zh-CN')).toBe(true);
    expect(getLoadedDomains('zh-CN').sort()).toEqual(['atlas', 'decon']);
    expect(isDomainLoaded('outline', 'zh-CN')).toBe(false);
    expect(isDomainLoaded('settings', 'zh-CN')).toBe(false);
  });

  it('self-heals missing feature keys via topKeyToDomain lookup in useI18n', async () => {
    expect(topKeyToDomain.decon).toBe('decon');
    expect(topKeyToDomain.atlas).toBe('atlas');
    expect(topKeyToDomain.structure).toBe('outline');
    expect(topKeyToDomain.tavernCompat).toBe('models');

    _resetI18nCacheForTest();
    await loadLocaleCore('en-US');
    expect(isDomainLoaded('visualStudio', 'en-US')).toBe(false);

    render(React.createElement(Probe, { locale: 'en-US', msgKey: 'fileEditor.confirmCloseDesc' }));
    await waitFor(() => {
      expect(screen.getByTestId('ready').textContent).toBe('true');
      expect(isDomainLoaded('visualStudio', 'en-US')).toBe(true);
      expect(screen.getByTestId('value').textContent).not.toBe('fileEditor.confirmCloseDesc');
    });
  });

  it('deep-merges guide namespaces cleanly without clobbering sibling hoisted branches', async () => {
    _resetI18nCacheForTest();
    await loadLocaleCore('zh-CN');
    const helpMenu = translate('zh-CN', 'guide.v3.helpMenuOnboarding');
    const reopenWizard = translate('zh-CN', 'guide.v2.reopenWizard');
    expect(isDomainLoaded('guide', 'zh-CN')).toBe(false);

    await ensureI18nDomains(['guide'], 'zh-CN');
    expect(isDomainLoaded('guide', 'zh-CN')).toBe(true);
    expect(translate('zh-CN', 'guide.v3.helpMenuOnboarding')).toBe(helpMenu);
    expect(translate('zh-CN', 'guide.v2.reopenWizard')).toBe(reopenWizard);
  });
});
