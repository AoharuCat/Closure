import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

describe('Wave 9B.1 Shared Visual Contracts & Pure TS NovelAI Metadata Parser', () => {
  describe('image-studio backward compatibility & +9 STUDIO_EDIT_COMMANDS', () => {
    it('preserves all legacy MediaUseTarget variants and supports Wave 9B targets', () => {
      const validTargets = [
        { kind: 'project-cover', subjectId: 'novel-1', slot: 'cover' },
        { kind: 'character-avatar', subjectId: 'char-1', slot: 'avatar' },
        { kind: 'scene-illustration', subjectId: 'scene-1', slot: 'hero' },
        { kind: 'atlas-base-image', subjectId: 'map-1', slot: 'base' },
        { kind: 'atlas-landmark-visual', subjectId: 'obj-1', slot: 'landmark' },
        { kind: 'volume-cover', subjectId: 'vol-1', slot: 'volume_cover' },
        { kind: 'character-identity-sheet', subjectId: 'char-1', slot: 'identity_sheet' },
        { kind: 'character-portrait', subjectId: 'char-1', slot: 'portrait' },
        {
          kind: 'character-stage-portrait',
          subjectId: 'char-1',
          slot: 'stage:arc2',
          stageId: 'arc2',
        },
        {
          kind: 'character-disguise-portrait',
          subjectId: 'char-1',
          slot: 'persona:p1',
          personaId: 'p1',
        },
        { kind: 'card-visual', subjectId: 'loc-1', slot: 'master_background' },
        {
          kind: 'chapter-passage-illustration',
          subjectId: 'ch-1',
          slot: 'p-1',
          passageAnchorHash: 'abc123',
        },
        { kind: 'world-sim-event', subjectId: 'evt-1', slot: 'cg_snapshot' },
      ];
      for (const target of validTargets) {
        expect(mediaUseSchema.safeParse(target).success).toBe(true);
      }
      expect(
        extendedStudioReturnTargetSchema.safeParse({
          kind: 'chapter-passage',
          chapterId: 'ch-1',
          passageAnchorHash: 'h1',
        }).success,
      ).toBe(true);
    });

    it('exposes all +9 restored generation/refinement STUDIO_EDIT_COMMANDS', () => {
      expect(STUDIO_WAVE9B_EXTENDED_EDIT_COMMANDS).toHaveLength(9);
      for (const cmd of STUDIO_WAVE9B_EXTENDED_EDIT_COMMANDS) {
        expect(STUDIO_EDIT_COMMANDS).toContain(cmd);
      }
    });
  });

  describe('visual-operation schemas', () => {
    it('validates VisualOperationProposal and enforces authorActionId + stopAnlas + maxImages', () => {
      const draftOk = visualOperationProposalSchema.safeParse({
        proposalId: 'prop-1',
        projectId: 'proj-1',
        operationKind: 'generate',
        engine: 'novelai_v5_full',
        opStatus: 'awaiting_author_approval',
        authorActionId: null,
        sourceOrigin: 'visual_director',
        title: '主角三视图',
        targetSubjectKind: 'character',
        targetSubjectId: 'char-1',
        targetSlot: 'identity_sheet',
        sampleCount: 2,
        maxImages: 4,
        estimatedAnlas: 0,
        stopAnlas: 500,
        opusFreeEligible: true,
        width: 1216,
        height: 832,
        createdAt: NOW,
        updatedAt: NOW,
      });
      expect(draftOk.success).toBe(true);

      // Approved without authorActionId MUST fail (zero silent paid execution)
      const approvedWithoutAuth = visualOperationProposalSchema.safeParse({
        proposalId: 'prop-2',
        projectId: 'proj-1',
        operationKind: 'batch_matrix',
        engine: 'novelai_v5_full',
        opStatus: 'approved',
        authorActionId: null,
        sourceOrigin: 'agent_tool',
        title: '未授权生图',
        targetSubjectKind: 'scene',
        targetSubjectId: 'sc-1',
        targetSlot: 'cg',
        sampleCount: 1,
        maxImages: 4,
        estimatedAnlas: 20,
        stopAnlas: 200,
        opusFreeEligible: false,
        width: 1024,
        height: 1024,
        createdAt: NOW,
        updatedAt: NOW,
      });
      expect(approvedWithoutAuth.success).toBe(false);

      // sampleCount > maxImages MUST fail
      const overBudget = visualOperationProposalSchema.safeParse({
        proposalId: 'prop-3',
        projectId: 'proj-1',
        operationKind: 'generate',
        engine: 'novelai_v5_full',
        opStatus: 'draft',
        authorActionId: null,
        sourceOrigin: 'author_ui',
        title: '超预算',
        targetSubjectKind: 'project',
        targetSubjectId: 'proj-1',
        targetSlot: 'cover',
        sampleCount: 5,
        maxImages: 3,
        estimatedAnlas: 0,
        stopAnlas: 100,
        opusFreeEligible: true,
        width: 832,
        height: 1216,
        createdAt: NOW,
        updatedAt: NOW,
      });
      expect(overBudget.success).toBe(false);
    });

    it('validates VisualPipelineJob and VisualStylePack', () => {
      expect(
        visualPipelineJobSchema.safeParse({
          jobId: 'job-1',
          proposalId: 'prop-1',
          projectId: 'proj-1',
          authorActionId: 'act-1',
          operationKind: 'batch_covers',
          engine: 'novelai_v4_5_full',
          opStatus: 'running',
          totalItems: 4,
          completedItems: 2,
          failedItems: 0,
          unknownItems: 1,
          maxImages: 4,
          estimatedAnlas: 20,
          spentAnlas: 10,
          stopAnlas: 100,
          lastObservedAnlas: 1200,
          cooldownRangeMs: { minMs: 4000, maxMs: 6000 },
          createdAssetIds: ['a1', 'a2'],
          checkpointCursor: 3,
          createdAt: NOW,
          updatedAt: NOW,
        }).success,
      ).toBe(true);

      // Sum exceeds totalItems must fail
      expect(
        visualPipelineJobSchema.safeParse({
          jobId: 'job-bad',
          proposalId: 'prop-1',
          projectId: 'proj-1',
          authorActionId: 'act-1',
          operationKind: 'generate',
          engine: 'novelai_v5_full',
          opStatus: 'running',
          totalItems: 2,
          completedItems: 2,
          failedItems: 1,
          unknownItems: 0,
          maxImages: 2,
          estimatedAnlas: 0,
          spentAnlas: 0,
          stopAnlas: 100,
          lastObservedAnlas: 500,
          createdAssetIds: [],
          createdAt: NOW,
          updatedAt: NOW,
        }).success,
      ).toBe(false);

      expect(
        visualStylePackSchema.safeParse({
          packId: 'pack-1',
          formatVersion: 1,
          name: '清冷宋韵水墨',
          scope: 'project',
          projectId: 'proj-1',
          targetPrimaryEngine: 'hybrid',
          genreTags: ['仙侠', '古风'],
          novelAiConfig: {
            defaultModel: 'nai-diffusion-5-full',
            artistString: '0.7::artist:ciloranko ::, 0.4::artist:ask_(askzy) ::',
            artistWeights: [
              { artistId: 'ciloranko', weight: 0.7, role: 'primary' },
              { artistId: 'ask_(askzy)', weight: 0.4, role: 'companion' },
            ],
            eraAndMediumTags: ['year 2025', 'watercolor (medium)'],
            qualityPrefix: 'very aesthetic, masterpiece',
            negativeGuardUc: 'kimono, yukata, obi, multiple views',
            antiSplitMode: 'anti_split',
            sampler: 'k_euler_ancestral',
            steps: 28,
            cfgScale: 5.5,
            cfgRescale: 0.5,
            decrisper: false,
            vibeEncodings: [],
          },
          naturalLanguageStyleGuide: {
            medium: 'Painterly translucent watercolor and ink illustration',
            lighting: 'Cold moonlight rim light with warm lantern fill',
            palette: 'Indigo, celadon, muted crimson accents',
            brushworkAndTexture: 'Crisp linework with soft atmospheric wash',
            cameraLanguage: 'Cinematic medium wide framing',
            avoidances: ['plastic 3D skin', 'Japanese kimono drift'],
          },
          lockedForBook: true,
          createdAt: NOW,
          updatedAt: NOW,
        }).success,
      ).toBe(true);
    });
  });

  describe('visual-recipe schemas', () => {
    it('validates VisualAssetRecord, VisualRecipe (with Text: tagHintQt=0 guard), and PromptCardCrossoverRequest', () => {
      expect(
        visualArtistMixEntrySchema.safeParse({
          artistId: 'yoneyama_mai',
          weight: 0.65,
          role: 'primary',
        }).success,
      ).toBe(true);

      expect(
        visualTagSuggestionSchema.safeParse({
          tag: '1girl',
          zhPrimary: '1个女孩',
          zhAliases: ['单人', '女孩', '人物'],
          category: 'subject',
          tier: 'danbooru_dso',
          postCount: 5000000,
          rail: 'general',
          isV5Control: false,
        }).success,
      ).toBe(true);

      expect(
        visualAssetRecordSchema.safeParse({
          assetId: 'va-1',
          projectId: 'proj-1',
          sha256: SHA_A,
          relativePath: 'assets/media/sha256/aa/aaaa.png',
          mimeType: 'image/png',
          byteLength: 102400,
          width: 832,
          height: 1216,
          originKind: 'generated',
          metadataSource: 'stealth_pnginfo',
          createdAt: NOW,
          updatedAt: NOW,
        }).success,
      ).toBe(true);

      const baseIr = {
        irVersion: 1 as const,
        subjectCountTags: ['1girl'],
        cameraAndCompositionTags: ['cowboy shot', 'rule of thirds'],
        artistMix: [{ artistId: 'ciloranko', weight: 0.6, role: 'primary' as const }],
        environmentTags: ['bamboo forest', 'rain'],
        spatialAndLightingNlu: ['Cold silver moonlight cuts diagonally through wet bamboo leaves.'],
        atmosphereTags: ['mist'],
        characters: [],
        textOverlays: [{ text: '《青霜剑录》', kind: 'title' as const }],
        globalNegativeTags: ['kimono', 'obi'],
        antiHanfuDriftUc: true,
      };

      // Text overlay with tagHintQt = 0 succeeds
      expect(
        visualRecipeSchema.safeParse({
          recipeId: 'rec-1',
          projectId: 'proj-1',
          title: '带书名封面',
          engine: 'novelai_v5_full',
          sourceHash: SHA_A,
          ir: baseIr,
          compiledNovelAi: {
            baseCaption: '1girl, bamboo forest\nText: "《青霜剑录》"',
            negativeCaption: 'kimono, obi',
            charCaptions: [],
            useCoords: false,
            tagHintQt: 0,
            width: 832,
            height: 1216,
            steps: 28,
            scale: 5.5,
            cfgRescale: 0.5,
            sampler: 'k_euler_ancestral',
            textOverlayGuardActive: true,
          },
          createdAt: NOW,
          updatedAt: NOW,
        }).success,
      ).toBe(true);

      // Text overlay with tagHintQt = 1 MUST fail (would inject "no text" and kill Text: rendering)
      expect(
        visualRecipeSchema.safeParse({
          recipeId: 'rec-bad',
          projectId: 'proj-1',
          title: '误杀文字',
          engine: 'novelai_v5_full',
          sourceHash: SHA_A,
          ir: baseIr,
          compiledNovelAi: {
            baseCaption: '1girl\nText: "《青霜剑录》"',
            negativeCaption: '',
            charCaptions: [],
            useCoords: false,
            tagHintQt: 1,
            width: 832,
            height: 1216,
            steps: 28,
            scale: 5.5,
            cfgRescale: 0.5,
            sampler: 'k_euler_ancestral',
            textOverlayGuardActive: false,
          },
          createdAt: NOW,
          updatedAt: NOW,
        }).success,
      ).toBe(false);

      // PromptCardCrossoverRequest: aesthetic_branch_backcross requires rootParentSetId
      expect(
        promptCardCrossoverRequestSchema.safeParse({
          requestId: 'req-1',
          projectId: 'proj-1',
          mode: 'aesthetic_branch_backcross',
          parents: [
            {
              parentId: 'p1',
              artistWeights: [{ artistId: 'ciloranko', weight: 0.7, role: 'primary' }],
              preference: 1.5,
              isRootAncestor: true,
            },
          ],
          samplingConfig: { lower: 0.1, upper: 1.5, mode: 0.4 },
          candidateCount: 12,
        }).success,
      ).toBe(false);

      expect(
        promptCardCrossoverRequestSchema.safeParse({
          requestId: 'req-2',
          projectId: 'proj-1',
          mode: 'aesthetic_branch_backcross',
          familyId: 'fam-1',
          rootParentSetId: 'root-ps-1',
          parents: [
            {
              parentId: 'p1',
              artistWeights: [{ artistId: 'ciloranko', weight: 0.7, role: 'primary' }],
              preference: 1.5,
              isRootAncestor: true,
            },
          ],
          samplingConfig: { lower: 0.1, upper: 1.5, mode: 0.4 },
          candidateCount: 12,
        }).success,
      ).toBe(true);

      expect(
        visualCriticReviewSchema.safeParse({
          reviewId: 'rev-1',
          assetId: 'va-1',
          overallScore: 84,
          failureModes: ['local_anatomy_defect'],
          summaryZh: '构图和面部均理想，仅右手握剑手指轻微错位，建议局部重绘。',
          recommendedAction: 'local_inpaint',
          ruleOfOneChangePatches: [],
          createdAt: NOW,
        }).success,
      ).toBe(true);
    });
  });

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

  describe('visual-director policies, cadence, cover 3-platform 100px safe areas & DAG validation', () => {
    it('validates policies, cadence presets, 6 asset classes, 832x1216 Opus 0-Anlas cover & acyclic DAG', () => {
      expect(VISUAL_DIRECTOR_POLICIES).toEqual(['auto_propose', 'milestone_only', 'manual_only']);
      expect(VISUAL_CADENCE_PRESETS).toEqual([
        'illustrated_light_novel',
        'balanced_webnovel',
        'milestone_cg_only',
        'minimal_cover_avatars',
      ]);
      expect(VISUAL_ASSET_CLASSES).toContain('character_portrait');
      expect(VISUAL_ASSET_CLASSES).toContain('character_sheet_multi_view');
      expect(VISUAL_ASSET_CLASSES).toContain('master_background');
      expect(VISUAL_ASSET_CLASSES).toContain('lighting_variant');
      expect(VISUAL_ASSET_CLASSES).toContain('event_cg');
      expect(VISUAL_ASSET_CLASSES).toContain('book_cover');
      expect(VISUAL_ASSET_CLASSES).toContain('volume_cover');

      expect(COVER_OPUS_FREE_SPEC.width).toBe(832);
      expect(COVER_OPUS_FREE_SPEC.height).toBe(1216);
      expect(COVER_OPUS_FREE_SPEC.totalPixels).toBeLessThanOrEqual(
        COVER_OPUS_FREE_SPEC.maxOpusFreePixels,
      );
      expect(BUILTIN_COVER_PLATFORM_SAFE_AREAS).toHaveLength(4);
      expect(BUILTIN_COVER_PLATFORM_SAFE_AREAS.map((p) => p.platform)).toEqual([
        'qidian_tomato_3_4',
        'light_novel_b6',
        'jjwxc_romance',
        'vertical_webnovel_9_16',
      ]);
      for (const p of BUILTIN_COVER_PLATFORM_SAFE_AREAS) {
        expect(p.thumbnailCheckPx).toBe(100);
      }

      const sheetCandidate = {
        candidateId: 'cand-sheet',
        assetClass: 'character_sheet_multi_view' as const,
        subjectKind: 'character' as const,
        subjectId: 'char-mc',
        subjectLabel: '林晚照',
        characterTier: 'S' as const,
        score: 98,
        decision: 'propose' as const,
        rationaleZh: '主角定妆三视图作为全书锁脸锚点',
        evidence: [
          {
            signalKey: 'tier_s_protagonist',
            deltaScore: 98,
            summaryZh: 'S 级主角',
            sourceIds: ['char-mc'],
          },
        ],
        dependsOnCandidateIds: [],
        requiresBookStyleKit: true,
        recommendedWidth: 1216,
        recommendedHeight: 832,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
      };

      const coverCandidate = {
        candidateId: 'cand-cover',
        assetClass: 'book_cover' as const,
        subjectKind: 'project' as const,
        subjectId: 'proj-1',
        subjectLabel: '全书主封面',
        score: 96,
        decision: 'propose' as const,
        rationaleZh: '立项里程碑 A 概念封面',
        evidence: [
          {
            signalKey: 'milestone_a_ready',
            deltaScore: 96,
            summaryZh: '立项信息完备',
            sourceIds: ['proj-1'],
          },
        ],
        dependsOnCandidateIds: ['cand-sheet'],
        requiresBookStyleKit: true,
        recommendedWidth: 832,
        recommendedHeight: 1216,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        coverSpec: {
          width: 832,
          height: 1216,
          opusZeroAnlas: true,
          compositionScheme: 'single_focal_thumbnail_punch' as const,
          titleRenderMode: 'konva_vector_overlay_no_text' as const,
          platforms: [...BUILTIN_COVER_PLATFORM_SAFE_AREAS],
          milestone: 'milestone_a_concept' as const,
        },
      };

      const cgCandidate = {
        candidateId: 'cand-cg',
        assetClass: 'event_cg' as const,
        eventCgVariant: 'color_cg' as const,
        subjectKind: 'chapter' as const,
        subjectId: 'ch-3',
        subjectLabel: '第三章雨夜拔剑',
        score: 88,
        decision: 'propose' as const,
        rationaleZh: '黄金前三章高潮钩子',
        evidence: [
          {
            signalKey: 'golden_first_3_chapters',
            deltaScore: 22,
            summaryZh: '前三章核心卖点兑现',
            sourceIds: ['ch-3'],
          },
        ],
        dependsOnCandidateIds: ['cand-sheet'],
        requiresBookStyleKit: true,
        recommendedWidth: 1216,
        recommendedHeight: 832,
        opusZeroAnlasEligible: false,
        estimatedAnlas: 5,
      };

      expect(visualOpportunityCandidateSchema.safeParse(coverCandidate).success).toBe(true);
      // event_cg without eventCgVariant MUST fail
      expect(
        visualOpportunityCandidateSchema.safeParse({
          ...cgCandidate,
          eventCgVariant: undefined,
        }).success,
      ).toBe(false);

      // Valid topological DAG plan
      const validPlan = visualProductionPlanSchema.safeParse({
        planId: 'plan-1',
        projectId: 'proj-1',
        policy: 'auto_propose',
        cadencePreset: 'balanced_webnovel',
        bookStyleKitLocked: true,
        candidates: [sheetCandidate, coverCandidate, cgCandidate],
        executionOrder: ['cand-sheet', 'cand-cover', 'cand-cg'],
        totalEstimatedAnlas: 5,
        opusFreeCandidateCount: 2,
        paidCandidateCount: 1,
        llmTokensConsumed: 0,
        generatedAt: NOW,
      });
      expect(validPlan.success).toBe(true);

      // Reversed executionOrder (dependent before dependency) MUST fail
      const badOrder = visualProductionPlanSchema.safeParse({
        planId: 'plan-bad-order',
        projectId: 'proj-1',
        policy: 'auto_propose',
        cadencePreset: 'balanced_webnovel',
        bookStyleKitLocked: true,
        candidates: [sheetCandidate, coverCandidate],
        executionOrder: ['cand-cover', 'cand-sheet'],
        totalEstimatedAnlas: 0,
        opusFreeCandidateCount: 2,
        paidCandidateCount: 0,
        llmTokensConsumed: 0,
        generatedAt: NOW,
      });
      expect(badOrder.success).toBe(false);

      // Cyclic DAG MUST fail
      const cyclicCheck = validateVisualProductionDag(
        [
          { candidateId: 'a', dependsOnCandidateIds: ['b'] },
          { candidateId: 'b', dependsOnCandidateIds: ['a'] },
        ],
        ['a', 'b'],
      );
      expect(cyclicCheck.ok).toBe(false);
    });
  });

  describe('manuscript-export backward-compatible visual extensions', () => {
    it('keeps legacy manuscriptExportRequestSchema valid and validates ExportVisualPreflightReport', () => {
      expect(
        manuscriptExportRequestSchema.safeParse({
          projectPath: 'C:/books/novel-1',
          registryId: '10001',
        }).success,
      ).toBe(true);
      expect(
        manuscriptExportRequestSchema.safeParse({
          projectPath: 'C:/books/novel-1',
          registryId: '10001',
          visualOptions: {
            includeCover: true,
            includeChapterIllustrations: true,
            publicOnlyRedaction: true,
            wipePrivatePromptMetadata: true,
          },
        }).success,
      ).toBe(true);

      const opts = manuscriptExportVisualOptionsSchema.parse({});
      expect(opts.includeCover).toBe(true);
      expect(opts.publicOnlyRedaction).toBe(true);
      expect(opts.wipePrivatePromptMetadata).toBe(true);

      expect(
        exportVisualPreflightReportSchema.safeParse({
          checkedAtMs: 1700000000000,
          readyToExport: true,
          hasCover: true,
          coverDimensions: { width: 832, height: 1216 },
          volumeCoverCoverage: { covered: 2, total: 2 },
          chapterIllustrationCount: 4,
          sceneIllustrationCount: 2,
          characterGalleryCount: 6,
          atlasInsertCount: 1,
          redactedHiddenCount: 1,
          estimatedMediaBytes: 2_400_000,
          issues: [
            {
              code: 'masquerade_spoiler_redacted',
              severity: 'info',
              subjectKind: 'character',
              subjectId: 'char-2',
              messageZh: '已按公开发行模式自动隐藏未揭面马甲真容立绘',
              blocking: false,
            },
          ],
        }).success,
      ).toBe(true);

      // Blocking issue with readyToExport=true MUST fail
      expect(
        exportVisualPreflightReportSchema.safeParse({
          checkedAtMs: 1700000000000,
          readyToExport: true,
          hasCover: false,
          coverDimensions: null,
          volumeCoverCoverage: { covered: 0, total: 1 },
          chapterIllustrationCount: 0,
          sceneIllustrationCount: 0,
          characterGalleryCount: 0,
          atlasInsertCount: 0,
          redactedHiddenCount: 0,
          estimatedMediaBytes: 0,
          issues: [
            {
              code: 'unresolved_asset_file',
              severity: 'error',
              subjectKind: 'scene',
              subjectId: 'sc-1',
              messageZh: '引用的插图文件缺失',
              blocking: true,
            },
          ],
        }).success,
      ).toBe(false);
    });
  });

  describe('IPC channels purity & desktopIpcSchema registration', () => {
    it('registers all Wave 9B invoke channels in desktopIpcSchema and keeps push events separate', () => {
      for (const ch of Object.values(VISUAL_STUDIO_IPC_CHANNELS)) {
        expect(desktopIpcSchema.safeParse({ channel: ch }).success).toBe(true);
      }
      // Explicitly verify all 9 addendum #736 codex & community dictionary channels
      const addendumChannels = [
        'codex:import-local',
        'codex:list-sources',
        'codex:toggle-source',
        'codex:remove-source',
        'visualDict:list-community-packs',
        'visualDict:install-community-pack',
        'visualDict:remove-community-pack',
        'visualDict:get-scope-prefs',
        'visualDict:set-scope-prefs',
      ] as const;
      for (const ch of addendumChannels) {
        expect(Object.values(VISUAL_STUDIO_IPC_CHANNELS)).toContain(ch);
        expect(desktopIpcSchema.safeParse({ channel: ch }).success).toBe(true);
      }
      for (const evt of Object.values(VISUAL_STUDIO_EVENT_CHANNELS)) {
        expect(desktopIpcSchema.safeParse({ channel: evt }).success).toBe(false);
      }
    });

    it('keeps channels.ts import-free and novelAiStealthPng.ts free of static Node built-ins and Zod', () => {
      const channelsSrc = readFileSync(resolve(__dirname, '../src/contracts/channels.ts'), 'utf-8');
      expect(channelsSrc).not.toMatch(/^\s*import\s/m);

      const stealthSrc = readFileSync(
        resolve(__dirname, '../src/utils/novelAiStealthPng.ts'),
        'utf-8',
      );
      expect(stealthSrc).not.toMatch(/\bfrom\s+['"]node:/);
      expect(stealthSrc).not.toMatch(/\bfrom\s+['"](fs|zlib|crypto|path|buffer|zod)['"]/);
      expect(stealthSrc).not.toMatch(/\brequire\s*\(/);
    });
  });

  describe('novelAiStealthPng pure TS parser (tEXt / iTXt / stealth_pnginfo / stealth_pngcomp / .naiv4vibe)', () => {
    it('parses synthetic PNG tEXt and iTXt chunks with NovelAI V4/V5 Comment JSON', () => {
      const commentJson = JSON.stringify({
        prompt: '1girl, solo, bamboo forest, cold moonlight',
        uc: 'lowres, bad anatomy, kimono',
        steps: 28,
        scale: 5.5,
        cfg_rescale: 0.5,
        sampler: 'k_euler_ancestral',
        seed: 123456789,
        width: 832,
        height: 1216,
        v4_prompt: {
          caption: {
            base_caption: '1girl, bamboo forest',
            char_captions: [
              { char_caption: 'girl, black hair, jade hairpin', centers: [{ x: 0.5, y: 0.5 }] },
            ],
          },
          use_coords: true,
          use_order: true,
        },
      });
      const pngBytes = buildSyntheticPngWithTextChunks(832, 1216, [
        { kind: 'tEXt', keyword: 'Software', text: 'NovelAI' },
        { kind: 'tEXt', keyword: 'Description', text: '1girl, solo, bamboo forest' },
        { kind: 'tEXt', keyword: 'Comment', text: commentJson },
        { kind: 'iTXt', keyword: 'Title', text: '青霜剑录·封面', languageTag: 'zh-CN' },
      ]);

      const parsed = parsePngTextChunks(pngBytes);
      expect(parsed.isPng).toBe(true);
      expect(parsed.width).toBe(832);
      expect(parsed.height).toBe(1216);
      expect(parsed.chunks).toHaveLength(4);
      expect(parsed.fields.Title).toBe('青霜剑录·封面');
      expect(parsed.normalized?.software).toBe('NovelAI');
      expect(parsed.normalized?.seed).toBe(123456789);
      expect(parsed.normalized?.scale).toBe(5.5);
      expect(parsed.normalized?.v4Prompt?.useCoords).toBe(true);
      expect(parsed.normalized?.v4Prompt?.charCaptions).toHaveLength(1);
      expect(parsed.normalized?.v4Prompt?.charCaptions[0].caption).toContain('jade hairpin');
    });

    it('extracts synthetic stealth_pnginfo Alpha-LSB payload without Node dependencies', () => {
      const width = 64;
      const height = 64; // 4096 pixels = 512 bytes alpha capacity
      const baseRgba = new Uint8Array(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        baseRgba[i * 4] = 120;
        baseRgba[i * 4 + 1] = 180;
        baseRgba[i * 4 + 2] = 220;
        baseRgba[i * 4 + 3] = 255;
      }

      const stealthEnvelope = JSON.stringify({
        Software: 'NovelAI',
        Description: '1boy, silver sword, rain',
        Comment: JSON.stringify({
          prompt: '1boy, silver sword, rain',
          uc: 'blurry',
          steps: 28,
          scale: 5.0,
          seed: 424242,
        }),
      });

      const encoded = embedNovelAiStealthPngAlpha(
        baseRgba,
        width,
        height,
        stealthEnvelope,
        'stealth_pnginfo',
      );
      const extracted = extractNovelAiStealthPng(encoded, width, height);
      expect(extracted.found).toBe(true);
      expect(extracted.mode).toBe('stealth_pnginfo');
      expect(extracted.normalized?.software).toBe('NovelAI');
      expect(extracted.normalized?.prompt).toBe('1boy, silver sword, rain');
      expect(extracted.normalized?.seed).toBe(424242);
    });

    it('handles stealth_pngcomp gracefully with and without caller-supplied inflateSync/gunzipSync hook', () => {
      const width = 64;
      const height = 64;
      const baseRgba = new Uint8Array(width * height * 4).fill(255);
      const payloadJson = JSON.stringify({
        Software: 'NovelAI',
        Comment: JSON.stringify({ prompt: 'compressed stealth test', seed: 999111 }),
      });
      const gzBytes = new Uint8Array(gzipSync(Buffer.from(payloadJson, 'utf-8')));

      const encoded = embedNovelAiStealthPngAlpha(
        baseRgba,
        width,
        height,
        gzBytes,
        'stealth_pngcomp',
      );

      // Without hook: reports needsInflate=true instead of crashing
      const noHook = extractNovelAiStealthPng(encoded, width, height);
      expect(noHook.found).toBe(true);
      expect(noHook.mode).toBe('stealth_pngcomp');
      expect(noHook.needsInflate).toBe(true);
      expect(noHook.compressedBytes?.byteLength).toBe(gzBytes.byteLength);

      // With caller-supplied inflateSync hook: full decode
      const withHook = extractNovelAiStealthPng(encoded, width, height, {
        inflateSync: (buf) => new Uint8Array(gunzipSync(buf)),
      });
      expect(withHook.found).toBe(true);
      expect(withHook.mode).toBe('stealth_pngcomp');
      expect(withHook.normalized?.prompt).toBe('compressed stealth test');
      expect(withHook.normalized?.seed).toBe(999111);
    });

    it('reads, validates, and selects nearest encoding from .naiv4vibe JSON', () => {
      const vibeJson = JSON.stringify({
        identifier: 'novelai-vibe-transfer',
        version: 1,
        type: 'encoding',
        id: 'vibe-song-ink',
        name: '宋韵水墨定风波',
        encodings: {
          'v4-5full': {
            hash_low: { encoding: 'BASE64_IE_06', params: { information_extracted: 0.6 } },
            hash_high: { encoding: 'BASE64_IE_10', params: { information_extracted: 1.0 } },
          },
        },
        importInfo: { information_extracted: 0.6, strength: 0.7 },
      });

      const res = parseNaiV4VibeJson(vibeJson);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.vibe.name).toBe('宋韵水墨定风波');
        const nearestLow = selectNearestVibeEncoding(res.vibe, 'v4-5full', 0.65);
        expect(nearestLow?.encoding).toBe('BASE64_IE_06');
        const nearestHigh = selectNearestVibeEncoding(res.vibe, 'v4-5full', 0.92);
        expect(nearestHigh?.encoding).toBe('BASE64_IE_10');
        expect(selectNearestVibeEncoding(res.vibe, 'v5full', 1.0)).toBeNull();
      }

      // Invalid identifier must fail
      const bad = parseNaiV4VibeJson({
        identifier: 'wrong',
        version: 1,
        type: 'encoding',
        id: 'x',
        name: 'x',
        encodings: {},
      });
      expect(bad.ok).toBe(false);
    });
  });
});
