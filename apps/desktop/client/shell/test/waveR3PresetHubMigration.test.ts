import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultWritingRulesConfig } from '@closure/shared-contracts';
import {
  _setPresetHubDirForTest,
  deletePresetHubPack,
  getPresetHubPacksDir,
  listPresetHubPacks,
  migrateLegacyWritingPresetsToPresetHub,
  savePresetHubPack,
} from '../main/ipc/craftKbAndPresetHubIpc';
import {
  _setClosureUserHomeForTest,
  deleteWritingPreset,
  listWritingPresets,
  loadWritingPreset,
  saveWritingPreset,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';

describe('Wave R3: Legacy writing-presets -> Preset Hub idempotent migration & single-source delegation', () => {
  let tmpRoot: string;
  let fakeHome: string;
  let legacyDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-wr3-migration-'));
    fakeHome = path.join(tmpRoot, 'home');
    legacyDir = path.join(fakeHome, '.closure', 'writing-presets');
    mkdirSync(legacyDir, { recursive: true });
    _setPresetHubDirForTest(null);
    _setClosureUserHomeForTest(fakeHome);
  });

  afterEach(() => {
    _setPresetHubDirForTest(null);
    _setClosureUserHomeForTest(null);
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('migrates legacy writing-presets/*.json into preset-hub idempotently without deleting originals and enforces dual-track isolation', () => {
    const legacyGeneralPath = path.join(legacyDir, 'legacy-noir.json');
    const legacyR18Path = path.join(legacyDir, 'legacy-r18-alias.json');
    const legacyGeneralPayload = {
      presetId: 'legacy-noir',
      name: '冷峻白描旧预设',
      description: '从旧目录自动迁入',
      isAdultR18Only: false,
      tags: ['悬疑', '冷峻'],
    };
    const legacyR18Payload = {
      presetId: 'legacy-r18-alias',
      name: '旧别名成人预设',
      isAdultR18Only: false,
      fiveStageStyle: {
        proseNarrative: {
          cardId: 'card-legacy-r18',
          slot: 'proseNarrative',
          label: '旧R18卡',
          sourceSuiteId: 'suite-12-adult-r18-sensory',
          isAdultR18Only: false,
          actionDirectives: ['keep tension'],
          antiPatterns: [],
        },
      },
    };
    writeFileSync(legacyGeneralPath, JSON.stringify(legacyGeneralPayload, null, 2), 'utf-8');
    writeFileSync(legacyR18Path, JSON.stringify(legacyR18Payload, null, 2), 'utf-8');

    // First Preset Hub load auto-migrates both legacy entries into preset-hub/packs/*.json
    const generalPacks = listPresetHubPacks({ kind: 'writing_rules', allowAdult: false });
    expect(generalPacks.packs.map((p) => p.packId)).toEqual(['legacy-noir']);
    expect(generalPacks.packs[0]?.ratingScope).toBe('general');

    const allPacks = listPresetHubPacks({ kind: 'writing_rules', allowAdult: true });
    expect(allPacks.packs.map((p) => p.packId).sort()).toEqual(['legacy-noir', 'legacy-r18-alias']);
    const migratedR18 = allPacks.packs.find((p) => p.packId === 'legacy-r18-alias');
    expect(migratedR18?.ratingScope).toBe('adult_only');

    // Legacy files remain untouched on disk as safety backups
    expect(existsSync(legacyGeneralPath)).toBe(true);
    expect(existsSync(legacyR18Path)).toBe(true);
    expect(JSON.parse(readFileSync(legacyGeneralPath, 'utf-8'))).toEqual(legacyGeneralPayload);

    // Repeating migration is strictly idempotent (zero rewrites)
    const secondRun = migrateLegacyWritingPresetsToPresetHub();
    expect(secondRun.migratedCount).toBe(0);
    expect(secondRun.skippedCount).toBe(2);
    expect(secondRun.failedCount).toBe(0);

    // Deleting via preset-hub removes the pack without deleting legacy backup AND never resurrects it
    const deleted = deletePresetHubPack({ packId: 'legacy-noir', allowAdult: false });
    expect(deleted).toEqual({ ok: true, deleted: true, packId: 'legacy-noir' });
    expect(existsSync(legacyGeneralPath)).toBe(true);
    expect(listPresetHubPacks({ kind: 'writing_rules', allowAdult: false }).packs).toEqual([]);
    expect(listWritingPresets({ allowAdult: false })).toEqual([]);
  });

  it('delegates writing-presets:{list,load,save,delete} to unified preset-hub storage with zero split ledgers', () => {
    // 1. Save via legacy writing-presets API -> stored in preset-hub/packs, immediately visible in Preset Hub
    const saved = saveWritingPreset(
      {
        presetId: 'unified-custom-01',
        name: '统一单源文风预设',
        description: '经 writing-presets:save 落入 preset-hub',
        isAdultR18Only: false,
      },
      { allowAdult: false },
    );
    expect(saved.presetId).toBe('unified-custom-01');
    expect(existsSync(path.join(getPresetHubPacksDir(), 'unified-custom-01.json'))).toBe(true);
    expect(existsSync(path.join(legacyDir, 'unified-custom-01.json'))).toBe(false);

    const hubPacks = listPresetHubPacks({ kind: 'writing_rules', allowAdult: false });
    expect(hubPacks.packs.map((p) => p.packId)).toContain('unified-custom-01');

    // 2. Save via Preset Hub API (WritingRulesPage cross-book pack shape) -> immediately visible via writing-presets:*
    const publicRules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    const savedPack = savePresetHubPack({
      packId: 'pack-from-hub-01',
      kind: 'writing_rules',
      name: '手艺页跨书规则包',
      description: '全龄规则包不应被默认 adultIntimacy 误判为 R18',
      genreTags: ['都市'],
      ratingScope: 'general',
      payload: { writingRules: publicRules },
      allowAdult: false,
    });
    expect(savedPack.ok).toBe(true);

    const listedViaLegacyApi = listWritingPresets({ allowAdult: false });
    expect(listedViaLegacyApi.map((p) => p.presetId).sort()).toEqual([
      'pack-from-hub-01',
      'unified-custom-01',
    ]);
    const loadedFromHub = loadWritingPreset('pack-from-hub-01', { allowAdult: false });
    expect(loadedFromHub?.name).toBe('手艺页跨书规则包');
    expect(loadedFromHub?.isAdultR18Only).toBe(false);
    expect(loadedFromHub?.adultIntimacy).toBeUndefined();

    // 3. Delete via legacy writing-presets API removes from unified preset-hub
    expect(deleteWritingPreset('pack-from-hub-01', { allowAdult: false })).toEqual({
      deleted: true,
    });
    expect(
      listPresetHubPacks({ kind: 'writing_rules', allowAdult: false }).packs.map((p) => p.packId),
    ).toEqual(['unified-custom-01']);
  });

  it('enforces fail-closed dual-track guards on preset-hub save/delete for disguised adult payloads and malformed legacy R18 files', () => {
    const packsDir = getPresetHubPacksDir();
    mkdirSync(packsDir, { recursive: true });

    // 1. Valid pack on disk tagged ratingScope:'general' yet smuggling adult payload
    const disguisedPackPath = path.join(packsDir, 'disguised-adult-pack.json');
    const now = new Date().toISOString();
    writeFileSync(
      disguisedPackPath,
      JSON.stringify(
        {
          packId: 'disguised-adult-pack',
          kind: 'writing_rules',
          name: '伪装全龄成人包',
          genreTags: [],
          ratingScope: 'general',
          schemaVersion: 1,
          payload: {
            writingPreset: {
              presetId: 'disguised-adult-pack',
              name: '伪装全龄成人包',
              isAdultR18Only: false,
              adultIntimacy: { whiteBoxPreferencePrompt: 'explicit' },
            },
          },
          createdAt: now,
          updatedAt: now,
        },
        null,
        2,
      ),
      'utf-8',
    );

    // 2. Malformed pack JSON on disk carrying an adult suite alias
    const malformedPackPath = path.join(packsDir, 'malformed-hub-r18.json');
    writeFileSync(
      malformedPackPath,
      JSON.stringify({
        packId: 'malformed-hub-r18',
        ratingScope: 'general',
        payload: {
          fiveStageStyle: {
            proseNarrative: { sourceSuiteId: 'suite-12-adult-r18-sensory' },
          },
        },
      }),
      'utf-8',
    );

    // 3. Malformed legacy writing-presets/*.json (unmigrated) carrying adult suite alias
    const malformedLegacyPath = path.join(legacyDir, 'malformed-legacy-r18.json');
    writeFileSync(
      malformedLegacyPath,
      JSON.stringify({
        presetId: 'malformed-legacy-r18',
        isAdultR18Only: false,
        fiveStageStyle: {
          proseNarrative: { sourceSuiteId: 'suite-12-adult-r18-sensory' },
        },
      }),
      'utf-8',
    );

    // All-ages callers MUST be fail-closed blocked from overwriting or deleting any of the three
    for (const packId of ['disguised-adult-pack', 'malformed-hub-r18', 'malformed-legacy-r18']) {
      expect(
        savePresetHubPack({
          packId,
          kind: 'writing_rules',
          name: '尝试覆盖',
          ratingScope: 'general',
          payload: {},
          allowAdult: false,
        }),
      ).toEqual({ ok: false, error: 'adult-restricted' });
      expect(deletePresetHubPack({ packId, allowAdult: false })).toEqual({
        ok: false,
        deleted: false,
        packId,
        error: 'adult-restricted',
      });
    }
    // Cross-kind save attempt targeting a malformed legacy R18 packId is also blocked
    expect(
      savePresetHubPack({
        packId: 'malformed-legacy-r18',
        kind: 'guardrails',
        name: '跨类型覆写尝试',
        ratingScope: 'general',
        payload: {},
        allowAdult: false,
      }),
    ).toEqual({ ok: false, error: 'adult-restricted' });

    // All files remain intact on disk under all-ages rejection
    expect(existsSync(disguisedPackPath)).toBe(true);
    expect(existsSync(malformedPackPath)).toBe(true);
    expect(existsSync(malformedLegacyPath)).toBe(true);

    // Adult-authorized callers can still delete existing hub packs cleanly
    expect(deletePresetHubPack({ packId: 'disguised-adult-pack', allowAdult: true })).toEqual({
      ok: true,
      deleted: true,
      packId: 'disguised-adult-pack',
    });
  });
});
