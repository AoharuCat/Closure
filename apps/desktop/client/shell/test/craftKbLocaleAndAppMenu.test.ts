import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _setCraftKbBundledDirForTest,
  _setCraftKbUserDirForTest,
  getActiveCraftKbLocale,
  getBundledCraftRatingScopes,
  listBundledCraftMdFiles,
  listCraftMdFiles,
  listMdFilesIn,
  normalizeCraftKbLocale,
  resolveBundledCraftKbFile,
  setActiveCraftKbLocale,
} from '@closure/storage-engine/db/craftKbPaths';
import {
  APP_MENU_LABELS,
  APP_MENU_SUPPORTED_LOCALES,
  applyApplicationMenu,
  buildApplicationMenuTemplate,
  buildMainAiCollaborationLanguageDirective,
  getAppliedAppMenuLocale,
  resolveAppMenuLocale,
} from '../main/appMenu';

describe('10-locale craftKb lazy loader (craftKbPaths)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    _setCraftKbBundledDirForTest(undefined);
    _setCraftKbUserDirForTest(null);
    setActiveCraftKbLocale('zh-CN');
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes locales/ from bundled scan and lazily resolves locale -> en-US -> root zh-CN', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-craftkb-i18n-'));
    tempDirs.push(root);
    const bundled = path.join(root, 'bundled');
    const userDir = path.join(root, 'user');
    fs.mkdirSync(userDir, { recursive: true });

    const writeDoc = (rel: string, id: string, title: string, scope = 'general') => {
      const full = path.join(bundled, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(
        full,
        `---\nid: ${id}\ncraft_type: character\nrating_scope: ${scope}\ntitle: ${title}\n---\n# ${title}\nBody\n`,
        'utf8',
      );
    };

    // Base zh-CN docs (2 docs)
    writeDoc('character/g1.md', 'g1', '中文指南1', 'general');
    writeDoc('playbook/g2.md', 'g2', '中文指南2', 'adult_only');
    // en-US localized docs (only g1 present; g2 intentionally absent to test zh-CN fallback)
    writeDoc('locales/en-US/character/g1.md', 'g1', 'English Guide 1', 'general');
    // ja-JP localized docs (only g1 present)
    writeDoc('locales/ja-JP/character/g1.md', 'g1', '日本語ガイド1', 'general');
    // de-DE localized docs (both present)
    writeDoc('locales/de-DE/character/g1.md', 'g1', 'Deutscher Leitfaden 1', 'general');
    writeDoc('locales/de-DE/playbook/g2.md', 'g2', 'Deutscher Leitfaden 2', 'adult_only');

    _setCraftKbBundledDirForTest(bundled);
    _setCraftKbUserDirForTest(userDir);

    // 1. Default zh-CN scan returns ONLY the 2 base files, never scanning locales/
    const zhFiles = listBundledCraftMdFiles('zh-CN');
    expect(zhFiles).toHaveLength(2);
    expect(zhFiles.every((f) => !f.includes(`${path.sep}locales${path.sep}`))).toBe(true);

    // Direct listMdFilesIn(bundled) also excludes locales/
    expect(listMdFilesIn(bundled)).toHaveLength(2);

    // 2. Single-file lazy resolution with 3-tier fallback: locales/<locale> -> locales/en-US -> root zh-CN
    expect(resolveBundledCraftKbFile('character/g1.md', 'ja-JP')).toBe(
      path.join(bundled, 'locales', 'ja-JP', 'character', 'g1.md'),
    );
    // fr-FR missing -> falls back to en-US for g1, and root zh-CN for g2 (missing in en-US too)
    expect(resolveBundledCraftKbFile('character/g1.md', 'fr-FR')).toBe(
      path.join(bundled, 'locales', 'en-US', 'character', 'g1.md'),
    );
    expect(resolveBundledCraftKbFile('playbook/g2.md', 'fr-FR')).toBe(
      path.join(bundled, 'playbook', 'g2.md'),
    );
    // Path traversal rejected
    expect(resolveBundledCraftKbFile('../outside.md', 'en-US')).toBeNull();

    // 3. Active locale switch routes listCraftMdFiles() without reading other locales
    setActiveCraftKbLocale('de-DE');
    expect(getActiveCraftKbLocale()).toBe('de-DE');
    const deDocs = listCraftMdFiles();
    expect(deDocs).toHaveLength(2);
    expect(
      deDocs.every((d) => d.filePath.includes(`${path.sep}locales${path.sep}de-DE${path.sep}`)),
    ).toBe(true);

    // 4. Canonical rating scopes always read base bundled docs cleanly
    const scopes = getBundledCraftRatingScopes();
    expect(scopes.get('g1')).toBe('general');
    expect(scopes.get('g2')).toBe('adult_only');
  });

  it('scans the real bundled resources/craft-kb with exactly 39 canonical guides and zero locales/ duplication', () => {
    const zhFiles = listBundledCraftMdFiles('zh-CN');
    expect(zhFiles).toHaveLength(39);
    expect(zhFiles.every((f) => !f.includes(`${path.sep}locales${path.sep}`))).toBe(true);

    // en-US localized guides are present and resolved lazily
    const enFiles = listBundledCraftMdFiles('en-US');
    expect(enFiles).toHaveLength(39);
    expect(enFiles.every((f) => f.includes(`${path.sep}locales${path.sep}en-US${path.sep}`))).toBe(
      true,
    );
  });

  it('normalizes all 10 locale tags including Traditional Chinese & Brazilian Portuguese variants', () => {
    expect(normalizeCraftKbLocale('zh-Hant-HK')).toBe('zh-TW');
    expect(normalizeCraftKbLocale('zh-MO')).toBe('zh-TW');
    expect(normalizeCraftKbLocale('zh-Hans')).toBe('zh-CN');
    expect(normalizeCraftKbLocale('pt')).toBe('pt-BR');
    expect(normalizeCraftKbLocale('es-MX')).toBe('es-ES');
    expect(normalizeCraftKbLocale('fr-CA')).toBe('fr-FR');
    expect(normalizeCraftKbLocale('de-CH')).toBe('de-DE');
    expect(normalizeCraftKbLocale('ja')).toBe('ja-JP');
    expect(normalizeCraftKbLocale('ko')).toBe('ko-KR');
    expect(normalizeCraftKbLocale('ru')).toBe('ru-RU');
  });
});

describe('10-locale native Electron application menu (appMenu)', () => {
  afterEach(() => {
    setActiveCraftKbLocale('zh-CN');
  });

  it('provides complete localized menu labels and valid templates for all 10 locales', () => {
    expect(APP_MENU_SUPPORTED_LOCALES).toHaveLength(10);
    for (const locale of APP_MENU_SUPPORTED_LOCALES) {
      const labels = APP_MENU_LABELS[locale];
      expect(labels).toBeDefined();
      for (const value of Object.values(labels)) {
        expect(typeof value).toBe('string');
        expect(value.trim().length).toBeGreaterThan(0);
      }

      const winTemplate = buildApplicationMenuTemplate({ locale, platform: 'win32', isDev: false });
      expect(winTemplate.map((item) => item.label)).toEqual([
        labels.file,
        labels.edit,
        labels.view,
        labels.window,
        labels.help,
      ]);

      const macTemplate = buildApplicationMenuTemplate({ locale, platform: 'darwin', isDev: true });
      expect(macTemplate[0]?.label).toBe('Closure');
      expect(macTemplate).toHaveLength(6);
    }
  });

  it('resolves system locale and dynamically refreshes menu + craftKb locale', () => {
    expect(resolveAppMenuLocale('system', 'ja-JP')).toBe('ja-JP');
    expect(resolveAppMenuLocale('system', 'zh-Hant-TW')).toBe('zh-TW');
    expect(resolveAppMenuLocale('fr-FR', 'en-US')).toBe('fr-FR');

    const fakeMenu = {} as Electron.Menu;
    const buildFromTemplate = vi.fn(() => fakeMenu);
    const setApplicationMenu = vi.fn();

    const applied = applyApplicationMenu({
      locale: 'system',
      systemLocale: 'ko-KR',
      platform: 'win32',
      menuApi: { buildFromTemplate, setApplicationMenu },
    });

    expect(applied.locale).toBe('ko-KR');
    expect(getAppliedAppMenuLocale()).toBe('ko-KR');
    expect(getActiveCraftKbLocale()).toBe('ko-KR');
    expect(buildFromTemplate).toHaveBeenCalledTimes(1);
    expect(setApplicationMenu).toHaveBeenCalledWith(fakeMenu);
    expect(applied.template[0]?.label).toBe(APP_MENU_LABELS['ko-KR'].file);
  });

  it('builds main-process AI collaboration language directive', () => {
    const same = buildMainAiCollaborationLanguageDirective('system', null, 'de-DE');
    expect(same).toContain('German');
    expect(same).toContain('[de-DE]');

    const split = buildMainAiCollaborationLanguageDirective('fr-FR', 'ja-JP');
    expect(split).toContain('French');
    expect(split).toContain('Japanese');
  });
});
