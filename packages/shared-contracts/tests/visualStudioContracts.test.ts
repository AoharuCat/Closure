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

describe('Visual Studio Contracts — targets, edit commands, operations & recipes', () => {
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
});
