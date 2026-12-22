import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as browserEntry from '../src/browser-index';
import * as rendererEntry from '../src/renderer';
import {
  DEFAULT_ALL_AGES_TRACK_POLICY,
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  DEFAULT_R18_TRACK_POLICY,
  createDefaultTavernTrackConfig,
  enhancedGenerationConfigSchema,
  isAnyTavernTrackEnabled,
  matchTavernModelOverrideRule,
  patchTavernBindingForTrack,
  resolveEffectiveTavernTrackConfig,
  resolveEnhancedGenerationForTrack,
  resolveTavernBindingForTrack,
  resolveTavernTrackConfig,
  tavernModelOverridesSchema,
  tavernModelPresetRuleSchema,
  tavernProjectBindingSchema,
  tavernProjectTrackBindingsSchema,
  tavernTrackConfigSchema,
  type TavernProjectBinding,
} from '../src/index';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW_ISO = '2026-12-13T10:30:00.000Z';

function makeLegacyBinding(enabledTracks: {
  allAges: boolean;
  r18: boolean;
}): TavernProjectBinding {
  return tavernProjectBindingSchema.parse({
    enabledTracks,
    activationPolicy: 'always_on',
    styleSovereignty: 'full_stack',
    routingMode: 'raw_st_passthrough',
    activePresetId: 'preset-legacy',
    enabledScriptIds: ['scr-1'],
    isolatedScriptIds: ['scr-1'],
    enabledRegexIds: ['rx-1'],
    sceneOverrides: { chapter_draft: { enabled: true, presetId: 'preset-scene' } },
    matrixUserOverrides: [
      {
        role: 'prose_writer',
        promptId: 'main',
        action: 'replace',
        replacesSlots: ['anti_ai_slop'],
        conditionTags: ['intimacy'],
      },
    ],
    derivedLeaderExcerpts: [
      {
        id: 'ex-1',
        sourcePresetId: 'preset-legacy',
        sourcePromptId: 'main',
        title: 'Excerpt',
        excerpt: 'Keep sharp cadence.',
        createdAt: NOW_ISO,
      },
    ],
    inlineCustomPrompt: { enabled: true, content: 'Inline legacy prompt', role: 'system' },
    promptEnabledOverrides: { main: true, extra: false },
    promptContentOverrides: {
      main: {
        content: 'Novelized legacy prompt',
        mode: 'deep_fusion',
        source: 'manual',
        updatedAt: NOW_ISO,
      },
    },
    autoStripRpInNovel: false,
    regexDisabledOverrides: { 'rx-1': true },
    macroVarOverrides: { tone: 'noir' },
    agySanitizeJailbreakMarkers: false,
    samplingOverridePolicy: 'preset_wins',
    updatedAt: NOW_ISO,
  });
}

describe('Enhanced generation new-app per-track defaults & legacy preservation', () => {
  it('defaults all_ages to tagged-direct and r18 to tavern-compat while materializing tracks on DEFAULT_ENHANCED_GENERATION_CONFIG', () => {
    expect(DEFAULT_ALL_AGES_TRACK_POLICY.executionMode).toBe('tagged-direct');
    expect(DEFAULT_R18_TRACK_POLICY.executionMode).toBe('tavern-compat');
    expect(DEFAULT_ENHANCED_GENERATION_CONFIG.executionMode).toBe('tagged-direct');
    expect(DEFAULT_ENHANCED_GENERATION_CONFIG.tracks).toEqual({
      allAges: DEFAULT_ALL_AGES_TRACK_POLICY,
      r18: DEFAULT_R18_TRACK_POLICY,
    });

    for (const cfg of [undefined, DEFAULT_ENHANCED_GENERATION_CONFIG]) {
      expect(resolveEnhancedGenerationForTrack(cfg, 'all_ages').executionMode).toBe(
        'tagged-direct',
      );
      expect(resolveEnhancedGenerationForTrack(cfg, 'r18').executionMode).toBe('tavern-compat');
    }
  });

  it('preserves explicit top-level executionMode for legacy configs without tracks and isolates partial split tracks', () => {
    const legacyTvd = enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      manualEnabled: true,
    });
    expect(legacyTvd.tracks).toBeUndefined();
    expect(resolveEnhancedGenerationForTrack(legacyTvd, 'all_ages').executionMode).toBe('tvd');
    expect(resolveEnhancedGenerationForTrack(legacyTvd, 'r18').executionMode).toBe('tvd');

    const partialSplit = enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      tracks: {
        allAges: { executionMode: 'tvd' },
      },
    });
    expect(resolveEnhancedGenerationForTrack(partialSplit, 'all_ages').executionMode).toBe('tvd');
    expect(resolveEnhancedGenerationForTrack(partialSplit, 'r18').executionMode).toBe(
      'tavern-compat',
    );
  });
});

describe('TavernProjectBinding per-track isolation schemas & zero-Zod helpers', () => {
  it('exports all 5 track helpers from index, browser-index, and renderer with zero Zod runtime imports', () => {
    for (const entry of [browserEntry, rendererEntry]) {
      expect(entry.createDefaultTavernTrackConfig).toBe(createDefaultTavernTrackConfig);
      expect(entry.resolveTavernTrackConfig).toBe(resolveTavernTrackConfig);
      expect(entry.resolveTavernBindingForTrack).toBe(resolveTavernBindingForTrack);
      expect(entry.patchTavernBindingForTrack).toBe(patchTavernBindingForTrack);
      expect(entry.isAnyTavernTrackEnabled).toBe(isAnyTavernTrackEnabled);
    }

    const helperSrc = readFileSync(
      resolve(HERE, '../src/contracts/tavernTrackBindingHelpers.ts'),
      'utf8',
    );
    expect(helperSrc).not.toMatch(/\bfrom\s+['"]zod['"]/);
    expect(helperSrc).not.toMatch(/\bfrom\s+['"]node:/);
    const nonTypeImports = helperSrc
      .split(/\r?\n/)
      .filter((line) => /^\s*import\s+(?!type\b)/.test(line));
    expect(nonTypeImports).toEqual([]);
  });

  it('validates tavernTrackConfigSchema, tavernProjectTrackBindingsSchema, and optional tracks on v1 binding', () => {
    const defaultTrack = tavernTrackConfigSchema.parse({});
    expect(defaultTrack).toEqual(createDefaultTavernTrackConfig());

    const tracks = tavernProjectTrackBindingsSchema.parse({
      allAges: {
        enabled: true,
        activePresetId: 'preset-public',
        samplingOverridePolicy: 'closure_wins',
      },
      r18: { enabled: true, activePresetId: 'preset-r18', samplingOverridePolicy: 'preset_wins' },
    });
    const binding = tavernProjectBindingSchema.parse({ tracks });
    expect(binding.version).toBe(1);
    expect(binding.tracks?.allAges?.activePresetId).toBe('preset-public');
    expect(binding.tracks?.r18?.activePresetId).toBe('preset-r18');
  });

  it('enforces strict zero-cross-leak migration across all 4 legacy enabledTracks states', () => {
    // 1. allAges-only legacy binding must NEVER leak into r18
    const allAgesOnly = makeLegacyBinding({ allAges: true, r18: false });
    expect(resolveTavernTrackConfig(allAgesOnly, 'all_ages')).toMatchObject({
      enabled: true,
      activePresetId: 'preset-legacy',
      enabledScriptIds: ['scr-1'],
      samplingOverridePolicy: 'preset_wins',
    });
    expect(resolveTavernTrackConfig(allAgesOnly, 'r18')).toEqual(createDefaultTavernTrackConfig());
    expect(resolveTavernBindingForTrack(allAgesOnly, 'r18')).toMatchObject({
      enabledTracks: { allAges: false, r18: false },
      activePresetId: null,
      enabledScriptIds: [],
    });

    // 2. r18-only legacy binding must NEVER leak into all_ages
    const r18Only = makeLegacyBinding({ allAges: false, r18: true });
    expect(resolveTavernTrackConfig(r18Only, 'all_ages')).toEqual(createDefaultTavernTrackConfig());
    expect(resolveTavernTrackConfig(r18Only, 'r18')).toMatchObject({
      enabled: true,
      activePresetId: 'preset-legacy',
      macroVarOverrides: { tone: 'noir' },
    });
    expect(resolveTavernBindingForTrack(r18Only, 'r18').enabledTracks).toEqual({
      allAges: false,
      r18: true,
    });
    expect(resolveTavernBindingForTrack(r18Only, 'all_ages').enabledTracks).toEqual({
      allAges: false,
      r18: false,
    });

    // 3. both enabled: independent deep-cloned copies on each track
    const bothEnabled = makeLegacyBinding({ allAges: true, r18: true });
    const aBoth = resolveTavernTrackConfig(bothEnabled, 'all_ages');
    const rBoth = resolveTavernTrackConfig(bothEnabled, 'r18');
    expect(aBoth.enabled).toBe(true);
    expect(rBoth.enabled).toBe(true);
    expect(aBoth.activePresetId).toBe('preset-legacy');
    expect(rBoth.activePresetId).toBe('preset-legacy');
    aBoth.enabledScriptIds.push('mutated');
    expect(rBoth.enabledScriptIds).toEqual(['scr-1']);

    // 4. neither enabled: both inherit staged legacy config with enabled: false
    const neitherEnabled = makeLegacyBinding({ allAges: false, r18: false });
    expect(resolveTavernTrackConfig(neitherEnabled, 'all_ages')).toMatchObject({
      enabled: false,
      activePresetId: 'preset-legacy',
    });
    expect(resolveTavernTrackConfig(neitherEnabled, 'r18')).toMatchObject({
      enabled: false,
      activePresetId: 'preset-legacy',
    });
    expect(isAnyTavernTrackEnabled(neitherEnabled)).toBe(false);
    expect(isAnyTavernTrackEnabled(r18Only)).toBe(true);
    expect(isAnyTavernTrackEnabled(allAgesOnly)).toBe(true);
    expect(isAnyTavernTrackEnabled(undefined)).toBe(false);
  });

  it('never falls back to other track or top-level legacy fields once binding.tracks is present', () => {
    const splitWithLegacyShadow = tavernProjectBindingSchema.parse({
      activePresetId: 'legacy-shadow-preset',
      enabledScriptIds: ['legacy-scr'],
      macroVarOverrides: { secret: 'shadow' },
      tracks: {
        r18: {
          enabled: true,
          activePresetId: 'r18-preset',
          enabledScriptIds: ['r18-scr'],
        },
      },
    });
    expect(resolveTavernTrackConfig(splitWithLegacyShadow, 'all_ages')).toEqual(
      createDefaultTavernTrackConfig(),
    );
    expect(resolveTavernTrackConfig(splitWithLegacyShadow, 'r18')).toMatchObject({
      enabled: true,
      activePresetId: 'r18-preset',
      enabledScriptIds: ['r18-scr'],
    });
    expect(isAnyTavernTrackEnabled(splitWithLegacyShadow)).toBe(true);
  });

  it('patchTavernBindingForTrack isolates edits, syncs enabledTracks, and clears legacy top-level mirrors', () => {
    const legacyR18 = makeLegacyBinding({ allAges: false, r18: true });

    const patchedAllAges = patchTavernBindingForTrack(legacyR18, 'all_ages', {
      enabled: true,
      activePresetId: 'preset-all-ages',
      enabledScriptIds: ['scr-public'],
      samplingOverridePolicy: 'sampling_only',
      macroVarOverrides: { mood: 'bright' },
    });

    // Valid schema round-trip
    expect(() => tavernProjectBindingSchema.parse(patchedAllAges)).not.toThrow();

    // Top-level enabledTracks strictly synced, legacy mutable mirrors reset
    expect(patchedAllAges.enabledTracks).toEqual({ allAges: true, r18: true });
    expect(patchedAllAges.activePresetId).toBeNull();
    expect(patchedAllAges.enabledScriptIds).toEqual([]);
    expect(patchedAllAges.inlineCustomPrompt).toBeUndefined();
    expect(patchedAllAges.macroVarOverrides).toBeUndefined();
    expect(patchedAllAges.samplingOverridePolicy).toBeUndefined();
    expect(patchedAllAges.updatedAt).toBe(NOW_ISO);

    // R18 track remained 100% untouched; all_ages received only its own patch
    expect(resolveTavernTrackConfig(patchedAllAges, 'r18')).toMatchObject({
      enabled: true,
      activePresetId: 'preset-legacy',
      enabledScriptIds: ['scr-1'],
      macroVarOverrides: { tone: 'noir' },
      samplingOverridePolicy: 'preset_wins',
    });
    expect(resolveTavernTrackConfig(patchedAllAges, 'all_ages')).toMatchObject({
      enabled: true,
      activePresetId: 'preset-all-ages',
      enabledScriptIds: ['scr-public'],
      macroVarOverrides: { mood: 'bright' },
      samplingOverridePolicy: 'sampling_only',
    });

    // Patching r18 (including disabling and clearing optional macroVarOverrides) leaves all_ages untouched
    const patchedR18 = patchTavernBindingForTrack(patchedAllAges, 'r18', {
      enabled: false,
      activePresetId: null,
      macroVarOverrides: undefined,
    });
    expect(patchedR18.enabledTracks).toEqual({ allAges: true, r18: false });
    expect(resolveTavernTrackConfig(patchedR18, 'r18').macroVarOverrides).toBeUndefined();
    expect(resolveTavernTrackConfig(patchedR18, 'all_ages')).toMatchObject({
      enabled: true,
      activePresetId: 'preset-all-ages',
      macroVarOverrides: { mood: 'bright' },
    });

    // Projection reflects only the requested track
    const projectedAllAges = resolveTavernBindingForTrack(patchedR18, 'all_ages');
    const projectedR18 = resolveTavernBindingForTrack(patchedR18, 'r18');
    expect(projectedAllAges.enabledTracks).toEqual({ allAges: true, r18: false });
    expect(projectedAllAges.activePresetId).toBe('preset-all-ages');
    expect(projectedR18.enabledTracks).toEqual({ allAges: false, r18: false });
    expect(projectedR18.activePresetId).toBeNull();
  });

  it('exports 5-tier resolver from browser/renderer with zero Zod/Node imports and enforces modelOverrides schema', () => {
    for (const entry of [browserEntry, rendererEntry]) {
      expect(entry.resolveEffectiveTavernTrackConfig).toBe(resolveEffectiveTavernTrackConfig);
      expect(entry.matchTavernModelOverrideRule).toBe(matchTavernModelOverrideRule);
    }

    const resolverSrc = readFileSync(
      resolve(HERE, '../src/contracts/tavernBindingResolver.ts'),
      'utf8',
    );
    expect(resolverSrc).not.toMatch(/\bfrom\s+['"]zod['"]/);
    expect(resolverSrc).not.toMatch(/\bfrom\s+['"]node:/);

    expect(
      tavernModelPresetRuleSchema.safeParse({ id: 'r1', presetId: 'p1', enabled: true }).success,
    ).toBe(false);
    expect(
      tavernModelPresetRuleSchema.safeParse({ id: 'r1', keyId: 'k1', presetId: null }).success,
    ).toBe(true);
    expect(
      tavernModelOverridesSchema.safeParse([
        { id: 'r1', keyId: 'k1', modelId: 'm1', presetId: 'p1' },
        { id: 'r2', keyId: 'k1', modelId: 'm1', presetId: 'p2' },
      ]).success,
    ).toBe(false);
    expect(
      tavernModelOverridesSchema.safeParse([
        { id: 'r1', keyId: 'k1', presetId: 'p1' },
        { id: 'r2', keyId: 'k1', modelId: null, presetId: 'p2' },
      ]).success,
    ).toBe(false);
  });

  it('enforces strict 5-tier priority (global modelOverrides > project track default), null disable, and zero cross-track leakage', () => {
    const globalBinding = tavernProjectBindingSchema.parse({
      tracks: {
        allAges: {
          enabled: true,
          activePresetId: 'global-all-default',
          sceneOverrides: { chapter_draft: { presetId: 'global-scene-draft' } },
          modelOverrides: [
            { id: 'g-km', keyId: 'k1', modelId: 'm1', presetId: 'global-k1-m1', enabled: true },
            { id: 'g-m', modelId: 'm1', presetId: 'global-m1-only', enabled: true },
            { id: 'g-k', keyId: 'k1', presetId: 'global-k1-only', enabled: true },
            { id: 'g-null', keyId: 'k2', modelId: 'm-off', presetId: null, enabled: true },
            { id: 'g-disabled', keyId: 'k3', modelId: 'm3', presetId: 'ignored', enabled: false },
          ],
        },
        r18: {
          enabled: true,
          activePresetId: 'global-r18-secret',
          modelOverrides: [
            { id: 'g-r18-m', modelId: 'm-r18-only', presetId: 'global-r18-model', enabled: true },
          ],
        },
      },
    });

    const projectBinding = tavernProjectBindingSchema.parse({
      tracks: {
        allAges: {
          enabled: true,
          activePresetId: 'project-all-default',
          sceneOverrides: {
            chapter_revision: { presetId: 'project-scene-rev' },
            batch_write: { presetId: null },
          },
          modelOverrides: [
            { id: 'p-km', keyId: 'k1', modelId: 'm2', presetId: 'project-k1-m2', enabled: true },
            { id: 'p-m', modelId: 'm2', presetId: 'project-m2-only', enabled: true },
            { id: 'p-k', keyId: 'k9', presetId: null, enabled: true },
          ],
        },
      },
    });

    // Tier 1: Project scene override (including explicit null) beats everything
    const t1 = resolveEffectiveTavernTrackConfig({
      globalBinding,
      projectBinding,
      policyTrack: 'all_ages',
      scene: 'chapter_revision',
      targetModel: { keyId: 'k1', modelId: 'm2' },
    });
    expect(t1.activePresetId).toBe('project-scene-rev');
    expect(t1.matchedSource).toBe('project_scene_override');

    const t1Null = resolveEffectiveTavernTrackConfig({
      globalBinding,
      projectBinding,
      policyTrack: 'all_ages',
      scene: 'batch_write',
      targetModel: { keyId: 'k1', modelId: 'm1' },
    });
    expect(t1Null.activePresetId).toBeNull();
    expect(t1Null.matchedSource).toBe('project_scene_override');

    // Tier 2: Project modelOverrides (key+model > model > key, including null)
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k1', modelId: 'm2' },
      }),
    ).toMatchObject({
      activePresetId: 'project-k1-m2',
      matchedSource: 'project_model_override_key_model',
    });
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k-other', modelId: 'm2' },
      }),
    ).toMatchObject({
      activePresetId: 'project-m2-only',
      matchedSource: 'project_model_override_model',
    });
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k9', modelId: 'm1' },
      }),
    ).toMatchObject({ activePresetId: null, matchedSource: 'project_model_override_key' });

    // Tier 3: Global modelOverrides (key+model > model > key, including null) STRICTLY beats Tier 4 project track default!
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k1', modelId: 'm1' },
      }),
    ).toMatchObject({
      activePresetId: 'global-k1-m1',
      matchedSource: 'global_model_override_key_model',
    });
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k-other', modelId: 'm1' },
      }),
    ).toMatchObject({
      activePresetId: 'global-m1-only',
      matchedSource: 'global_model_override_model',
    });
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k1', modelId: 'm-other' },
      }),
    ).toMatchObject({
      activePresetId: 'global-k1-only',
      matchedSource: 'global_model_override_key',
    });
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k2', modelId: 'm-off' },
      }),
    ).toMatchObject({ activePresetId: null, matchedSource: 'global_model_override_key_model' });

    // Tier 4: Project track default (when disabled global rule or no model match)
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k3', modelId: 'm3' },
      }),
    ).toMatchObject({
      activePresetId: 'project-all-default',
      matchedSource: 'project_track_default',
    });

    // Tier 4 presetInheritance: 'none' prevents falling back to Tier 5 global default
    const projectInheritNone = tavernProjectBindingSchema.parse({
      tracks: {
        allAges: { enabled: true, activePresetId: null, presetInheritance: 'none' },
      },
    });
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding: projectInheritNone,
        policyTrack: 'all_ages',
        scene: 'leader_chat',
        targetModel: { keyId: 'k-unmatched', modelId: 'm-unmatched' },
      }),
    ).toMatchObject({ activePresetId: null, matchedSource: 'project_inherit_none' });

    // Tier 5: No project override -> checks global scene override first, then global track default
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding: null,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k-unmatched', modelId: 'm-unmatched' },
      }),
    ).toMatchObject({
      enabled: true,
      hasProjectOverride: false,
      activePresetId: 'global-scene-draft',
      matchedSource: 'global_scene_override',
    });
    expect(
      resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding: null,
        policyTrack: 'all_ages',
        scene: 'leader_chat',
        targetModel: { keyId: 'k-unmatched', modelId: 'm-unmatched' },
      }),
    ).toMatchObject({
      enabled: true,
      hasProjectOverride: false,
      activePresetId: 'global-all-default',
      matchedSource: 'global_track_default',
    });

    // Zero cross-track leakage: all_ages MUST NEVER read global r18 modelOverrides or activePresetId
    const leakCheck = resolveEffectiveTavernTrackConfig({
      globalBinding,
      projectBinding: null,
      policyTrack: 'all_ages',
      scene: 'leader_chat',
      targetModel: { keyId: 'k-any', modelId: 'm-r18-only' },
    });
    expect(leakCheck.activePresetId).toBe('global-all-default');
    expect(leakCheck.effectiveBinding.enabledTracks).toEqual({ allAges: true, r18: false });
  });
});
