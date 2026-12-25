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

describe('Visual Director, Export Extensions, IPC Registration & Stealth PNG Parser', () => {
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
