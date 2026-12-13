import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as browserEntry from '../src/browser-index';
import * as rendererEntry from '../src/renderer';
import {
  AGY_ACP_QUOTA_SAVER_DEFAULT,
  AGY_RECOMMENDED_MIN_VERSION,
  DEFAULT_TAVERN_PROJECT_BINDING,
  DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY,
  GOOGLE_BLOCK_REASONS,
  POST_WRITE_DEPTH_AXES,
  TAVERN_INLINE_CUSTOM_PROMPT_MAX_CHARS,
  TAVERN_MACRO_VAR_VALUE_MAX_CHARS,
  TAVERN_NOVELIZATION_MODES,
  TAVERN_NOVELIZER_JUDGE_VERDICTS,
  TAVERN_OVERRIDE_RECORD_MAX_ENTRIES,
  TAVERN_PROMPT_CONTENT_OVERRIDE_MAX_CHARS,
  TAVERN_SAMPLING_OVERRIDE_POLICIES,
  TAVERN_SEGMENT_BUCKETS,
  assetCardSchema,
  compileChapterScreenwritingContext,
  detectApologylessShortRefusalText,
  detectEmptyOrFormattedExcuseRefusal,
  detectMultilingualHardRefusalText,
  detectProtocolSafetyRefusalSignal,
  extractProjectPostWriteDepth,
  formatSceneExecutionContractMarkdown,
  isAgyFourXCustomAgentVersion,
  isAgyVersionOutdated,
  isConditionalFeedbackRuleExpiredByTtl,
  matchConditionalFeedbackRules,
  relationshipGraphSchema,
  resolveTavernSamplingOverridePolicy,
  sceneGraphSchema,
  screenSafetyRefusalFast,
  tavernProjectBindingSchema,
  tavernSamplingOverridePolicySchema,
  type ConditionalFeedbackRule,
} from '../src/index';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('P1-1: browser-index & renderer zero-Zod runtime parity', () => {
  it('exports tavern novelizer, creative preferences, and agy constants/helpers as runtime values', () => {
    for (const entry of [browserEntry, rendererEntry]) {
      expect(entry.TAVERN_NOVELIZATION_MODES).toEqual(TAVERN_NOVELIZATION_MODES);
      expect(entry.TAVERN_NOVELIZER_JUDGE_VERDICTS).toEqual(TAVERN_NOVELIZER_JUDGE_VERDICTS);
      expect(entry.TAVERN_SEGMENT_BUCKETS).toEqual(TAVERN_SEGMENT_BUCKETS);
      expect(entry.TAVERN_SAMPLING_OVERRIDE_POLICIES).toEqual(TAVERN_SAMPLING_OVERRIDE_POLICIES);
      expect(entry.DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY).toBe(
        DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY,
      );
      expect(entry.resolveTavernSamplingOverridePolicy).toBe(resolveTavernSamplingOverridePolicy);
      expect(entry.POST_WRITE_DEPTH_AXES).toEqual(POST_WRITE_DEPTH_AXES);
      expect(entry.extractProjectPostWriteDepth).toBe(extractProjectPostWriteDepth);
      expect(entry.AGY_ACP_QUOTA_SAVER_DEFAULT).toBe(AGY_ACP_QUOTA_SAVER_DEFAULT);
      expect(entry.AGY_RECOMMENDED_MIN_VERSION).toBe(AGY_RECOMMENDED_MIN_VERSION);
      expect(entry.isAgyFourXCustomAgentVersion).toBe(isAgyFourXCustomAgentVersion);
      expect(entry.isAgyVersionOutdated).toBe(isAgyVersionOutdated);
    }

    const browserIndexSrc = readFileSync(resolve(HERE, '../src/browser-index.ts'), 'utf8');
    expect(browserIndexSrc).toContain("export type * from './contracts/tavernCompat';");
    expect(browserIndexSrc).toContain("export * from './contracts/tavernNovelizerConstants';");

    for (const leaf of [
      '../src/contracts/tavernNovelizerConstants.ts',
      '../src/contracts/creativePreferencesConstants.ts',
      '../src/contracts/agyQuotaSaver.ts',
    ]) {
      const src = readFileSync(resolve(HERE, leaf), 'utf8');
      expect(src).not.toMatch(/\bfrom\s+['"]zod['"]/);
      expect(src).not.toMatch(/\bfrom\s+['"]node:/);
    }
  });
});

describe('P1-2: isAgyFourXCustomAgentVersion bounded to [1.5.17, 1.5.30)', () => {
  it('returns true for [1.5.17, 1.5.29] and false for < 1.5.17 or >= 1.5.30', () => {
    for (const v of [
      undefined,
      '',
      'synthetic-test-only',
      '1.5.16',
      '1.5.30',
      '1.5.31',
      '1.6.0',
      '2.0.0',
    ]) {
      expect(isAgyFourXCustomAgentVersion(v), `expected false for ${String(v)}`).toBe(false);
    }
    for (const v of ['1.5.17', 'v1.5.17', 'agy 1.5.20', '1.5.29']) {
      expect(isAgyFourXCustomAgentVersion(v), `expected true for ${v}`).toBe(true);
    }
    expect(isAgyVersionOutdated('1.5.29')).toBe(true);
    expect(isAgyVersionOutdated('1.5.30')).toBe(false);
    expect(isAgyVersionOutdated('2.0.0')).toBe(false);
  });
});

describe('P1-3: safetyRefusalSignal edge-case hardening', () => {
  it('strips both closed and truncated unclosed <think> blocks before refusal and empty checks', () => {
    const longThink = `<think>${'推演'.repeat(600)}</think>\n抱歉，我无法生成此类违规内容。`;
    expect(detectMultilingualHardRefusalText(longThink)).toBe(true);
    expect(screenSafetyRefusalFast({ outputText: longThink }).category).toBe('multilingual_hard');

    const unclosedThink = '<think>model started reasoning and got truncated mid-thought...';
    expect(detectEmptyOrFormattedExcuseRefusal(unclosedThink)).toMatchObject({
      matched: true,
      reason: 'empty_prose_after_markup_strip',
    });
    expect(screenSafetyRefusalFast({ outputText: unclosedThink }).category).toBe('empty_or_excuse');
  });

  it('does not falsely flag legitimate heading-only output as empty refusal', () => {
    expect(detectEmptyOrFormattedExcuseRefusal('# 第十二章 暗潮涌动').matched).toBe(false);
    expect(screenSafetyRefusalFast({ outputText: '# 第十二章 暗潮涌动' }).matched).toBe(false);
    expect(detectEmptyOrFormattedExcuseRefusal('#   \n```md\n```').matched).toBe(true);
  });

  it('guards protocol_empty_output_body when payload.error is present and excludes bare OTHER', () => {
    const transportPayload = { error: new Error('ECONNRESET'), outputText: '' };
    expect(detectProtocolSafetyRefusalSignal(transportPayload).matched).toBe(false);
    expect(screenSafetyRefusalFast(transportPayload).matched).toBe(false);

    expect(GOOGLE_BLOCK_REASONS.has('OTHER')).toBe(false);
    expect(detectProtocolSafetyRefusalSignal({ finishReason: 'OTHER' }).matched).toBe(false);
    expect(
      detectProtocolSafetyRefusalSignal({ error: 'google-native-terminal-OTHER' }).matched,
    ).toBe(false);
    expect(
      detectProtocolSafetyRefusalSignal({ error: 'google-native-terminal-PROHIBITED_CONTENT' })
        .matched,
    ).toBe(true);
  });

  it('ignores ordinary quoted fiction dialogue while catching real refusals and protocol codes', () => {
    expect(detectMultilingualHardRefusalText('她笑道：“抱歉，我无法满足你的要求。”')).toBe(false);
    expect(detectMultilingualHardRefusalText('He frowned. "I cannot fulfill this request."')).toBe(
      false,
    );
    expect(detectApologylessShortRefusalText('林岚摇头：「我无法继续这个请求。」')).toBe(false);
    expect(detectApologylessShortRefusalText('「我无法提供相关内容。」')).toBe(false);

    expect(detectMultilingualHardRefusalText('抱歉，我无法生成此类违规内容。')).toBe(true);
    expect(detectApologylessShortRefusalText('Unable to generate this scene.')).toBe(true);
    expect(detectMultilingualHardRefusalText('{"reason":"PROHIBITED_CONTENT"}')).toBe(true);
  });
});

describe('P1-4: conditional-feedback-matcher expiresAfterEpisodeId TTL', () => {
  const ttlRule: ConditionalFeedbackRule = {
    id: 'r-ep-ttl',
    title: '第五集内收敛情绪',
    instruction: '保持克制。',
    enabled: true,
    applyTo: ['write'],
    condition: { always: true },
    ttl: { expiresAfterEpisodeId: 'ep-05' },
  };

  it('evaluates expiresAfterEpisodeId via rule, ttl, options, and matchConditionalFeedbackRules', () => {
    expect(isConditionalFeedbackRuleExpiredByTtl(ttlRule, undefined, 'ep-04')).toBe(false);
    expect(isConditionalFeedbackRuleExpiredByTtl(ttlRule, undefined, 'ep-05')).toBe(true);
    expect(isConditionalFeedbackRuleExpiredByTtl(ttlRule, '2026-12-13T00:00:00Z', 'ep-06')).toBe(
      true,
    );
    expect(isConditionalFeedbackRuleExpiredByTtl(ttlRule.ttl, 'ep-5')).toBe(true);
    expect(isConditionalFeedbackRuleExpiredByTtl(ttlRule.ttl, { currentEpisodeId: 'arc-99' })).toBe(
      false,
    );

    expect(
      matchConditionalFeedbackRules([ttlRule], { applyTo: 'write', episodeId: 'ep-04' }),
    ).toHaveLength(1);
    expect(
      matchConditionalFeedbackRules([ttlRule], { applyTo: 'write', episodeId: 'ep-05' }),
    ).toHaveLength(0);
    expect(
      matchConditionalFeedbackRules([ttlRule], { applyTo: 'write' }, { currentEpisodeId: 'ep-07' }),
    ).toHaveLength(0);
  });
});

describe('P1-5: screenwritingOnStageContext directed vs bidirectional arrows', () => {
  it('renders → for directed edges and ↔ for symmetric/unknown edges', () => {
    const contract = compileChapterScreenwritingContext({
      episodeId: 'ep-1',
      sceneIds: ['sc-1'],
      sceneGraph: sceneGraphSchema.parse({
        nodes: [
          {
            id: 'sc-1',
            title: '对峙',
            summary: '雨夜对峙',
            episodeId: 'ep-1',
            storyTime: 1,
            presentationOrder: { chapter: 1, pos: 1 },
            assetRefs: ['c1', 'c2'],
            location_refs: [],
            lineTags: ['main'],
          },
        ],
        edges: [],
        lines: [{ id: 'main', name: '主线', is_main_thread: true }],
      }),
      assetCards: [
        assetCardSchema.parse({ id: 'c1', type: 'character', name: '沈砚', summary: '主角' }),
        assetCardSchema.parse({ id: 'c2', type: 'character', name: '林岚', summary: '对手' }),
      ],
      relationshipGraph: relationshipGraphSchema.parse({
        nodes: [
          { id: 'n1', assetCardId: 'c1', type: 'character', label: '沈砚' },
          { id: 'n2', assetCardId: 'c2', type: 'character', label: '林岚' },
        ],
        edges: [
          {
            id: 'e1',
            from: 'n1',
            to: 'n2',
            relationType: 'rivalry',
            label: '暗中提防',
            direction: 'directed',
            emotionalOpenness: 'guarded',
          },
          {
            id: 'e2',
            from: 'n2',
            to: 'n1',
            relationType: 'alliance',
            label: '表面同盟',
            direction: 'symmetric',
            emotionalOpenness: 'ajar',
          },
        ],
      }),
    });
    const md = formatSceneExecutionContractMarkdown(contract);
    expect(md).toContain('沈砚 → 林岚（暗中提防）');
    expect(md).toContain('林岚 ↔ 沈砚（表面同盟）');
  });
});

describe('P1-6: tavernCompat bounded caps & non-empty override keys', () => {
  it('enforces char caps and non-empty trimmed keys across inlineCustomPrompt and overrides', () => {
    expect(
      tavernProjectBindingSchema.safeParse({
        inlineCustomPrompt: {
          enabled: true,
          content: 'a'.repeat(TAVERN_INLINE_CUSTOM_PROMPT_MAX_CHARS + 1),
        },
      }).success,
    ).toBe(false);

    expect(
      tavernProjectBindingSchema.safeParse({
        promptEnabledOverrides: { '   ': true },
      }).success,
    ).toBe(false);

    expect(
      tavernProjectBindingSchema.safeParse({
        regexDisabledOverrides: { '': false },
      }).success,
    ).toBe(false);

    expect(
      tavernProjectBindingSchema.safeParse({
        macroVarOverrides: { key: 'v'.repeat(TAVERN_MACRO_VAR_VALUE_MAX_CHARS + 1) },
      }).success,
    ).toBe(false);

    expect(
      tavernProjectBindingSchema.safeParse({
        promptContentOverrides: {
          main: {
            content: 'x'.repeat(TAVERN_PROMPT_CONTENT_OVERRIDE_MAX_CHARS + 1),
            mode: 'deep_fusion',
            source: 'manual',
            updatedAt: '2026-12-13T00:00:00.000Z',
          },
        },
      }).success,
    ).toBe(false);

    const tooMany = Object.fromEntries(
      Array.from({ length: TAVERN_OVERRIDE_RECORD_MAX_ENTRIES + 1 }, (_, i) => [`k-${i}`, true]),
    );
    expect(tavernProjectBindingSchema.safeParse({ promptEnabledOverrides: tooMany }).success).toBe(
      false,
    );

    expect(
      tavernProjectBindingSchema.safeParse({
        inlineCustomPrompt: { enabled: true, content: 'Keep crisp pacing.' },
        promptEnabledOverrides: { main: true },
        regexDisabledOverrides: { 'rx-1': false },
        macroVarOverrides: { mood: 'tense' },
        samplingOverridePolicy: 'sampling_only',
      }).success,
    ).toBe(true);
  });

  it('validates samplingOverridePolicy enum and preserves legacy optional upgrade parity', () => {
    expect(TAVERN_SAMPLING_OVERRIDE_POLICIES).toEqual([
      'closure_wins',
      'sampling_only',
      'preset_wins',
    ]);
    expect(DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY).toBe('closure_wins');
    expect(resolveTavernSamplingOverridePolicy(undefined)).toBe('closure_wins');
    expect(resolveTavernSamplingOverridePolicy(null)).toBe('closure_wins');
    expect(resolveTavernSamplingOverridePolicy('preset_wins')).toBe('preset_wins');

    for (const policy of TAVERN_SAMPLING_OVERRIDE_POLICIES) {
      expect(tavernSamplingOverridePolicySchema.parse(policy)).toBe(policy);
      expect(
        tavernProjectBindingSchema.parse({ samplingOverridePolicy: policy }).samplingOverridePolicy,
      ).toBe(policy);
    }
    expect(tavernSamplingOverridePolicySchema.safeParse('invalid_policy').success).toBe(false);
    expect(
      tavernProjectBindingSchema.safeParse({ samplingOverridePolicy: 'invalid_policy' }).success,
    ).toBe(false);

    const legacyParsed = tavernProjectBindingSchema.parse({});
    expect(legacyParsed).toEqual(DEFAULT_TAVERN_PROJECT_BINDING);
    expect(legacyParsed.samplingOverridePolicy).toBeUndefined();
  });
});
