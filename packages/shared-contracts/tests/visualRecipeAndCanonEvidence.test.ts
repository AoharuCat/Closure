import { gzipSync, gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  STUDIO_EDIT_COMMANDS,
  STUDIO_WAVE9B_EXTENDED_EDIT_COMMANDS,
  extendedStudioReturnTargetSchema,
  mediaUseSchema,
  visualOperationProposalSchema,
  visualPipelineJobSchema,
  visualStylePackSchema,
  visualArtistMixEntrySchema,
  visualAssetRecordSchema,
  visualCriticReviewSchema,
  visualRecipeSchema,
  visualTagSuggestionSchema,
  promptCardCrossoverRequestSchema,
  BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG,
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS,
  COMMUNITY_DICTIONARY_PACK_IDS,
  PERSONAL_CODEX_SUPPORTED_EXTENSIONS,
  assertVisualRailAccess,
  communityDictionaryInstallProgressSchema,
  communityDictionaryInstallRequestSchema,
  communityDictionaryPackDescriptorSchema,
  filterByVisualRail,
  personalCodexImportRequestSchema,
  personalCodexSourceSummarySchema,
  personalPromptCodexSchema,
  visualCreditAttributionSchema,
  visualDictionaryScopePreferencesSchema,
  visualRailQueryScopeSchema,
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META,
  optionalLocalVisualToolDescriptorSchema,
  visualPosterExportSpecSchema,
  visualPublishArtifactSchema,
  visualPublishPipelineRequestSchema,
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  COVER_OPUS_FREE_SPEC,
  VISUAL_ASSET_CLASSES,
  VISUAL_CADENCE_PRESETS,
  VISUAL_DIRECTOR_POLICIES,
  validateVisualProductionDag,
  visualOpportunityCandidateSchema,
  visualProductionPlanSchema,
  exportVisualPreflightReportSchema,
  manuscriptExportRequestSchema,
  manuscriptExportVisualOptionsSchema,
  VISUAL_STUDIO_EVENT_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
  desktopIpcSchema,
} from '../src/index';
import {
  CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES,
  canonicalVisualEvidenceSchema,
} from '../src/agent-tools';
import {
  buildSyntheticPngWithTextChunks,
  embedNovelAiStealthPngAlpha,
  extractNovelAiStealthPng,
  parseNaiV4VibeJson,
  parsePngTextChunks,
  selectNearestVibeEncoding,
} from '../src/server';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const NOW = '2026-11-20T13:30:00.000Z';

describe('Visual Recipe, Canon Evidence, Prompt Codex & Local Tools', () => {
  describe('canon-evidence hard <= 3 image ceiling & fallback rules', () => {
    const makeImage = (idx: number, withPrepared = true) => ({
      assetId: `asset-${idx}`,
      sha256: SHA_A,
      scope: (['character', 'location', 'item', 'scene', 'cover'] as const)[idx % 5],
      subjectId: `sub-${idx}`,
      subjectName: `主体-${idx}`,
      slot: 'portrait',
      visualSummaryAnchor: '青衫黑发，左眼角泪痣',
      ...(withPrepared
        ? {
            preparedImage: {
              b64Json: 'AAAA',
              mimeType: 'image/webp' as const,
              width: 768,
              height: 1024,
              estimatedTokens: 1500,
            },
          }
        : {}),
    });

    it('accepts <= 3 images and physically rejects 4 images', () => {
      expect(CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES).toBe(3);
      expect(
        canonicalVisualEvidenceSchema.safeParse({
          version: 1,
          projectId: 'proj-1',
          mode: 'multimodal',
          scopesIncluded: ['character', 'location', 'item'],
          asOfHorizon: 'h1',
          asOfStoryTime: 'ch-5',
          viewpointCharacterId: 'char-mc',
          images: [makeImage(0), makeImage(1), makeImage(2)],
          fallbackTextSummary: '视觉锚点摘要',
          totalEstimatedTokens: 4500,
          spoilerFirewallApplied: true,
        }).success,
      ).toBe(true);

      // 4 images MUST fail
      expect(
        canonicalVisualEvidenceSchema.safeParse({
          version: 1,
          projectId: 'proj-1',
          mode: 'multimodal',
          scopesIncluded: ['character', 'location', 'item', 'scene'],
          asOfHorizon: 'h1',
          asOfStoryTime: 'ch-5',
          viewpointCharacterId: null,
          images: [makeImage(0), makeImage(1), makeImage(2), makeImage(3)],
          fallbackTextSummary: '视觉锚点摘要',
          totalEstimatedTokens: 6000,
          spoilerFirewallApplied: true,
        }).success,
      ).toBe(false);
    });

    it('enforces honest text_anchor_fallback without binary image payloads', () => {
      expect(
        canonicalVisualEvidenceSchema.safeParse({
          version: 1,
          projectId: 'proj-1',
          mode: 'text_anchor_fallback',
          scopesIncluded: ['character'],
          asOfHorizon: null,
          asOfStoryTime: null,
          viewpointCharacterId: null,
          images: [makeImage(0, false)],
          fallbackTextSummary: '[视觉锚点·纯文本降级] 青衫黑发',
          totalEstimatedTokens: 0,
          spoilerFirewallApplied: true,
        }).success,
      ).toBe(true);

      // text_anchor_fallback with preparedImage MUST fail
      expect(
        canonicalVisualEvidenceSchema.safeParse({
          version: 1,
          projectId: 'proj-1',
          mode: 'text_anchor_fallback',
          scopesIncluded: ['character'],
          asOfHorizon: null,
          asOfStoryTime: null,
          viewpointCharacterId: null,
          images: [makeImage(0, true)],
          fallbackTextSummary: '摘要',
          totalEstimatedTokens: 1500,
          spoilerFirewallApplied: true,
        }).success,
      ).toBe(false);
    });
  });

  describe('prompt-codex fail-closed dual rail & all 20 credit attributions', () => {
    it('enforces fail-closed general vs adult_only rail isolation', () => {
      expect(
        visualRailQueryScopeSchema.safeParse({
          requestedRail: 'general',
          projectAdultRailEnabled: false,
        }).success,
      ).toBe(true);
      expect(
        visualRailQueryScopeSchema.safeParse({
          requestedRail: 'adult_only',
          projectAdultRailEnabled: false,
        }).success,
      ).toBe(false);
      expect(
        visualRailQueryScopeSchema.safeParse({
          requestedRail: 'adult_only',
          projectAdultRailEnabled: true,
        }).success,
      ).toBe(true);

      expect(() => assertVisualRailAccess('adult_only', false)).toThrow();
      expect(assertVisualRailAccess('general', false)).toBe('general');

      const mixed = [
        { id: '1', rail: 'general' as const },
        { id: '2', rail: 'adult_only' as const },
      ];
      expect(filterByVisualRail(mixed, 'general', false).map((x) => x.id)).toEqual(['1']);
      expect(filterByVisualRail(mixed, 'adult_only', false).map((x) => x.id)).toEqual(['1']);
      expect(filterByVisualRail(mixed, 'adult_only', true).map((x) => x.id)).toEqual(['1', '2']);

      // Builtin distilled codex MUST reject any adult_only entry
      expect(
        personalPromptCodexSchema.safeParse({
          codexId: 'codex-builtin',
          formatVersion: 1,
          name: '所长法典常规蒸馏',
          sourceOrigin: 'builtin_general_distilled',
          sourceFormat: 'sqlite_seed',
          rail: 'general',
          entries: [
            {
              entryId: 'e1',
              title: '违规混入测试',
              sectionPath: ['test'],
              kind: 'style_recipe',
              targetGeneration: 'nai_v5',
              rail: 'adult_only',
              positivePrompt: 'test',
            },
          ],
          importedAt: NOW,
        }).success,
      ).toBe(false);
    });

    it('validates all 20 built-in open-source & community credit attributions', () => {
      expect(BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS).toHaveLength(20);
      const orders = new Set<number>();
      for (const credit of BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS) {
        const res = visualCreditAttributionSchema.safeParse(credit);
        expect(res.success).toBe(true);
        orders.add(credit.order);
      }
      expect(orders.size).toBe(20);
      const names = BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c) => c.name).join(' | ');
      expect(names).toContain('一般所长《所长NovelAI个人法典（2026.10.13版）》');
      expect(names).toContain('NovelAI Prompt Studio');
      expect(names).toContain('PromptCard-Studio');
      expect(names).toContain('DanbooruSearchOnline');
      expect(names).toContain('a1111-sd-webui-tagcomplete');
      expect(names).toContain('NekoAI-JS');
    });

    it('validates #736 PersonalCodexImportRequest, CommunityDictionaryPackDescriptor catalog, install progress & VisualDictionaryScopePreferences', () => {
      expect(PERSONAL_CODEX_SUPPORTED_EXTENSIONS).toEqual([
        '.docx',
        '.md',
        '.txt',
        '.csv',
        '.json',
        '.xlsx',
        '.zip',
      ]);

      expect(
        personalCodexImportRequestSchema.safeParse({
          mode: 'directory',
          recursive: true,
          paths: ['D:/Workspace/NovelAI/MyPersonalCodex'],
          defaultRatingScope: 'general',
          autoDetectRatingScope: true,
          sourceLabel: '我的本地法典目录',
        }).success,
      ).toBe(true);

      expect(
        personalCodexImportRequestSchema.safeParse({
          mode: 'files',
          paths: ['C:/docs/a.docx', 'C:/docs/b.xlsx'],
          defaultRatingScope: 'adult_only',
        }).success,
      ).toBe(true);

      expect(
        personalCodexSourceSummarySchema.safeParse({
          sourceId: 'src-1',
          label: '我的法典',
          mode: 'directory',
          rootPaths: ['D:/Workspace/Codex'],
          enabled: true,
          generalEntryCount: 120,
          adultOnlyEntryCount: 18,
          importedAt: NOW,
        }).success,
      ).toBe(true);

      expect(COMMUNITY_DICTIONARY_PACK_IDS).toEqual([
        'a1111-danbooru-full',
        'dso-zh-full',
        'promptcard-synonyms-artists',
        'custom-url',
      ]);
      expect(BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG).toHaveLength(4);
      for (const pack of BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG) {
        const res = communityDictionaryPackDescriptorSchema.safeParse(pack);
        expect(res.success).toBe(true);
        expect(pack.bundledInInstaller).toBe(false);
      }

      // custom-url requires customUrl or localArchivePath
      expect(
        communityDictionaryInstallRequestSchema.safeParse({
          packId: 'custom-url',
          explicitUserConfirmed: true,
        }).success,
      ).toBe(false);
      expect(
        communityDictionaryInstallRequestSchema.safeParse({
          packId: 'custom-url',
          customUrl: 'https://example.com/custom-tags.csv',
          format: 'csv',
          expectedSha256: SHA_A,
          explicitUserConfirmed: true,
        }).success,
      ).toBe(true);

      expect(
        communityDictionaryInstallProgressSchema.safeParse({
          packId: 'dso-zh-full',
          stage: 'indexing_fts5',
          bytesDownloaded: 2_500_000,
          totalBytes: 2_500_000,
          indexedEntries: 52475,
          generalCount: 47440,
          adultOnlyCount: 5035,
        }).success,
      ).toBe(true);

      // VisualDictionaryScopePreferences defaults includeLocalAdultRail & linkSafeVisualBlurShield to false (opt-in)
      const defaultPrefs = visualDictionaryScopePreferencesSchema.parse({});
      expect(defaultPrefs.includeLocalAdultRail).toBe(false);
      expect(defaultPrefs.linkSafeVisualBlurShield).toBe(false);
    });
  });

  describe('publish & optional on-demand local tool descriptors', () => {
    it('keeps all 6 optional local tools unbundled and requires SHA-256 verification', () => {
      expect(OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META).toHaveLength(6);
      for (const meta of OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META) {
        expect(meta.bundledByDefault).toBe(false);
        expect(meta.sha256VerificationRequired).toBe(true);
      }
      expect(
        optionalLocalVisualToolDescriptorSchema.safeParse({
          toolId: 'realesrgan_ncnn_vulkan',
          name: 'Real-ESRGAN ncnn-Vulkan',
          category: 'upscaler',
          bundledByDefault: false,
          requiresExplicitUserConfirmation: true,
          license: 'BSD-3-Clause',
          upstreamAuthor: 'xinntao',
          upstreamUrl: 'https://github.com/xinntao/Real-ESRGAN',
          version: 'v0.2.5.0',
          downloadUrl:
            'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan.zip',
          sha256: SHA_A,
          approxSizeBytes: 38_000_000,
          supportedPlatforms: ['win32-x64'],
          supportedScales: [2, 3, 4],
        }).success,
      ).toBe(true);

      // bundledByDefault: true MUST fail
      expect(
        optionalLocalVisualToolDescriptorSchema.safeParse({
          toolId: 'camie_tagger_v2',
          name: 'Camie Tagger v2',
          category: 'reverse_tagger',
          bundledByDefault: true,
          requiresExplicitUserConfirmation: true,
          license: 'GPL-3.0',
          upstreamAuthor: 'Camais03',
          upstreamUrl: 'https://github.com/Camais03/camie-tagger',
          version: '2.0.0',
          downloadUrl: 'https://example.com/camie.onnx',
          sha256: SHA_B,
          approxSizeBytes: 120_000_000,
          supportedPlatforms: ['win32-x64'],
        }).success,
      ).toBe(false);

      expect(
        visualPublishPipelineRequestSchema.safeParse({
          jobId: 'pub-1',
          projectId: 'proj-1',
          sourceAssetIds: ['va-1'],
          detachBeforeWrite: true,
          metadataPolicy: 'wipe_all_for_public_release',
          renameSegments: [{ kind: 'book_title' }, { kind: 'sequence', padWidth: 3 }],
          outputDir: 'C:/exports/book',
        }).success,
      ).toBe(true);

      expect(
        visualPublishArtifactSchema.safeParse({
          artifactId: 'art-1',
          sourceAssetId: 'va-1',
          outputPath: 'C:/exports/book/cover_001.png',
          outputFileName: 'cover_001.png',
          mimeType: 'image/png',
          width: 1664,
          height: 2432,
          byteLength: 450_000,
          sha256: SHA_B,
          upscaledWith: 'realesrgan_ncnn_vulkan',
          metadataPolicyApplied: 'wipe_all_for_public_release',
          createdAt: NOW,
        }).success,
      ).toBe(true);

      expect(
        visualPosterExportSpecSchema.safeParse({
          posterKind: 'character_graph',
          format: 'png',
          width: 2400,
          height: 1600,
        }).success,
      ).toBe(true);
    });
  });
});
