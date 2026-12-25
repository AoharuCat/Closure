import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CanonicalVisualIR, PromptCardCrossoverRequest } from '@closure/shared-contracts';
import {
  compileHybridVisualPrompt,
  evaluateOpusZeroAnlas,
  groundSingleToken,
} from '@closure/media-research/imageStudio/hybridPromptCompiler';
import {
  computeSplitBetaCurvePoints,
  createSeededRng,
  evolvePromptCardGeneration,
  expandBatchMatrix,
  expandPromptCardTokens,
  exportPromptCardPackJson,
  exportPromptCardsToXlsxBuffer,
  formatPromptCardArtistMix,
  importPromptCardPackJson,
  parsePromptCardsFromXlsxBuffer,
  sampleSplitBetaWeight,
  softBalanceWeights,
  splitTopLevel,
  toFixedTenths,
  type PromptCardItem,
} from '@closure/media-research/imageStudio/promptCardEngine';
import { VisualDictionaryService } from '@closure/media-research/imageStudio/visualDictionaryService';

function makeBaseIr(overrides: Partial<CanonicalVisualIR> = {}): CanonicalVisualIR {
  return {
    irVersion: 1,
    subjectCountTags: ['1girl'],
    cameraAndCompositionTags: ['cowboy shot', 'from side', 'depth of field'],
    artistMix: [
      { artistId: 'wlop', weight: 0.7, role: 'primary' },
      { artistId: 'ask_(askzy)', weight: 0.55, role: 'companion' },
    ],
    environmentTags: ['hanfu', 'bamboo forest', 'paper lantern', 'rain'],
    spatialAndLightingNlu: [
      'Cold silver moonlight cuts diagonally through wet bamboo leaves while a warm amber hanging paper lantern glows on the far left',
    ],
    atmosphereTags: ['night', 'chiaroscuro', 'backlighting'],
    characters: [
      {
        slotIndex: 0,
        cardId: 'char-lin-wanzhao',
        genderAndSpeciesTags: ['1girl'],
        permanentDnaTags: ['long black hair', 'sharp grey eyes', 'mole under eye'],
        attireAndPropsNlu:
          'wearing a rain-dampened dark indigo Song-dynasty cross-collar silk hanfu with a faded crimson silk waist sash',
        poseAndActionNlu:
          'right thumb pushing a straight slender dark-iron Chinese jian half an inch out of its scabbard',
        interactionTags: [],
        negativeCaption: '',
        center: { x: 0.5, y: 0.5 },
      },
    ],
    textOverlays: [],
    globalNegativeTags: [],
    antiHanfuDriftUc: false,
    ...overrides,
  };
}

describe('HybridPromptCompiler (5-Stage NovelAI V4.5/V5 + GPT-Image-1.5 + Gemini/Imagen 4)', () => {
  let dictService: VisualDictionaryService;

  beforeAll(() => {
    dictService = new VisualDictionaryService();
  });

  afterAll(() => {
    dictService.close();
  });

  it('grounds tokens across all 4 layers + NLU prose preservation + slop interception', () => {
    const v5Ctrl = groundSingleToken('high_complexity', dictService);
    expect(v5Ctrl.tier).toBe('nai_control');
    expect(v5Ctrl.verifiedInDictionary).toBe(true);

    const meta = groundSingleToken('watercolor (medium)', dictService);
    expect(meta.tier).toBe('danbooru_meta');
    expect(meta.normalized).toBe('watercolor (medium)');

    const dso = groundSingleToken('hanfu', dictService);
    expect(dso.tier).toBe('danbooru_dso');
    expect(dso.verifiedInDictionary).toBe(true);

    const artist = groundSingleToken('artist:wlop', dictService);
    expect(artist.tier).toBe('artist_whitelist');
    expect(artist.verifiedInDictionary).toBe(true);

    const prose = groundSingleToken(
      'wearing a rain-dampened dark indigo hanfu beneath curved timber eaves',
      dictService,
    );
    expect(prose.tier).toBe('nlu_prose_phrase');

    const slop1 = groundSingleToken('8k_uhd', dictService);
    expect(slop1.tier).toBe('dropped_slop');
    expect(slop1.replacementHint).toContain('absurdres');

    const slop2 = groundSingleToken('xianxia_sword_qi', dictService);
    expect(slop2.tier).toBe('dropped_slop');
    expect(slop2.replacementHint).toContain('sword');
  });

  it('enforces Text: overlay guard (tag_hint_qt=0, strips no text/speech bubble from UC, appends final-line Text:)', () => {
    const ir = makeBaseIr({
      globalNegativeTags: ['text', 'no text', 'speech bubble', 'comic', '-1.2::blurry::'],
      textOverlays: [{ text: '长夜剑鸣', kind: 'title' }],
    });

    const compiled = compileHybridVisualPrompt(ir, {
      engine: 'novelai_v5_full',
      dictionaryService: dictService,
    });

    expect(compiled.llmTokensConsumed).toBe(0);
    expect(compiled.novelAi.tagHintQt).toBe(0);
    expect(compiled.novelAi.textOverlayGuardActive).toBe(true);
    expect(compiled.novelAiWireParameters.tag_hint_qt).toBe(0);

    // Final line MUST be `\nText: "长夜剑鸣"` and base caption must NOT contain `no text`
    const lines = compiled.novelAi.baseCaption.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toMatch(/\bno text\b/i);
    expect(lines[1]).toBe('Text: "长夜剑鸣"');

    // Negative UC must strip text / no text / speech bubble / comic AND strip negative weight `-1.2::`
    const ucLower = compiled.novelAi.negativeCaption.toLowerCase();
    expect(ucLower).not.toMatch(/(?:^|,\s*)(?:no\s+text|text|speech\s+bubble|comic)(?:,|$)/);
    expect(ucLower).not.toContain('-1.2::');
    expect(compiled.diagnostics.some((d) => d.code === 'uc_negative_weight_stripped')).toBe(true);
    expect(compiled.diagnostics.some((d) => d.code === 'text_overlay_guard_active')).toBe(true);
  });

  it('separates overlapping multi-character centers (< 0.18 -> >= 0.22), injects mutual anti-bleed UC, and validates source#/target#', () => {
    const ir = makeBaseIr({
      subjectCountTags: ['1girl', '1boy'],
      characters: [
        {
          slotIndex: 0,
          cardId: 'char-a',
          genderAndSpeciesTags: ['1girl'],
          permanentDnaTags: ['silver hair', 'crimson eyes'],
          attireAndPropsNlu: 'wearing a white hanfu with gold sash',
          poseAndActionNlu: 'pointing sword forward',
          interactionTags: ['source#pointing', 'mutual#looking at another'],
          negativeCaption: '',
          center: { x: 0.45, y: 0.5 },
        },
        {
          slotIndex: 1,
          cardId: 'char-b',
          genderAndSpeciesTags: ['1boy'],
          permanentDnaTags: ['black hair', 'amber eyes'],
          attireAndPropsNlu: 'wearing a dark indigo coat',
          poseAndActionNlu: 'raising iron shield defensively',
          interactionTags: ['target#pointing', 'mutual#looking at another'],
          negativeCaption: '',
          center: { x: 0.5, y: 0.5 }, // Distance = 0.05 < 0.18 -> must be pushed to >= 0.22!
        },
      ],
    });

    const compiled = compileHybridVisualPrompt(ir, {
      engine: 'novelai_v5_full',
      dictionaryService: dictService,
    });

    expect(compiled.novelAi.useCoords).toBe(true);
    expect(compiled.novelAi.charCaptions).toHaveLength(2);
    const c0 = compiled.novelAi.charCaptions[0].centers[0];
    const c1 = compiled.novelAi.charCaptions[1].centers[0];
    const finalDist = Math.hypot(c1.x - c0.x, c1.y - c0.y);
    expect(finalDist).toBeGreaterThanOrEqual(0.22);
    expect(compiled.diagnostics.some((d) => d.code === 'spatial_centers_pushed')).toBe(true);

    // Mutual anti-bleed UC: char 0 negates char 1's black hair/amber eyes (not its own silver hair)
    expect(compiled.novelAi.charCaptions[0].negativeCaption).toContain('black hair');
    expect(compiled.novelAi.charCaptions[0].negativeCaption).toContain('amber eyes');
    expect(compiled.novelAi.charCaptions[0].negativeCaption).not.toContain('silver hair');

    expect(compiled.novelAi.charCaptions[1].negativeCaption).toContain('silver hair');
    expect(compiled.novelAi.charCaptions[1].negativeCaption).toContain('crimson eyes');
    expect(compiled.novelAi.charCaptions[1].negativeCaption).not.toContain('black hair');

    // Properly paired source#/target# and mutual# should produce zero unpaired warnings
    expect(compiled.diagnostics.some((d) => d.code === 'interaction_unpaired')).toBe(false);

    // Verify unpaired warning triggers when target# is missing
    const brokenIr = makeBaseIr({
      characters: [
        { ...ir.characters[0], interactionTags: ['source#hugging'] },
        { ...ir.characters[1], interactionTags: [] },
      ],
    });
    const brokenCompiled = compileHybridVisualPrompt(brokenIr);
    expect(brokenCompiled.diagnostics.some((d) => d.code === 'interaction_unpaired')).toBe(true);
  });

  it('applies Anti-Split vs Blend, V5 artist spacing before ::, anti-hanfu-drift UC, and slop/Variety+ interception', () => {
    const ir = makeBaseIr({
      environmentTags: [
        'hanfu',
        '8k_uhd',
        'Variety+',
        '(moonlight:1.3)',
        '{{{dramatic lighting}}}',
      ],
    });

    const antiSplit = compileHybridVisualPrompt(ir, {
      engine: 'novelai_v5_full',
      antiSplitMode: 'anti_split',
      dictionaryService: dictService,
    });

    // V5 artist decimal format MUST include space before closing `::`
    expect(antiSplit.novelAi.baseCaption).toContain('0.7::artist:wlop ::');
    expect(antiSplit.novelAi.baseCaption).toContain('0.55::artist:ask_(askzy) ::');
    // Anti-Split injects negative inline weights + UC lock
    expect(antiSplit.novelAi.baseCaption).toContain(
      '-1.5::artist collaboration::, -2::multiple views::',
    );
    expect(antiSplit.novelAi.negativeCaption).toContain('artist collaboration');
    expect(antiSplit.novelAi.negativeCaption).toContain('multiple views');
    // Anti-Hanfu drift UC auto-triggered by `hanfu`
    expect(antiSplit.novelAi.negativeCaption).toContain('kimono');
    expect(antiSplit.novelAi.negativeCaption).toContain('obi');
    // Slop & Variety+ intercepted, SD/brace weights normalized
    expect(antiSplit.novelAi.baseCaption).not.toContain('8k_uhd');
    expect(antiSplit.novelAi.baseCaption).not.toContain('Variety+');
    expect(antiSplit.novelAi.baseCaption).toContain('1.3::moonlight::');
    expect(antiSplit.droppedSlop.some((s) => s.token === '8k_uhd')).toBe(true);
    expect(antiSplit.diagnostics.some((d) => d.code === 'variety_plus_routed')).toBe(true);

    // Blend mode omits Anti-Split negative weights
    const blend = compileHybridVisualPrompt(ir, {
      engine: 'novelai_v5_full',
      antiSplitMode: 'blend',
      dictionaryService: dictService,
    });
    expect(blend.novelAi.baseCaption).not.toContain('-1.5::artist collaboration::');
    expect(blend.novelAi.antiSplitMode).toBe('blend');
  });

  it('detects Opus 0-Anlas, locks V5 Effort Medium to 14 steps, clamps CFG 5.0–6.0, and checks CRef DNA conflicts', () => {
    expect(
      evaluateOpusZeroAnlas({ width: 832, height: 1216, steps: 28, confirmedOpusTier: true })
        .opusZeroAnlas,
    ).toBe(true);
    expect(
      evaluateOpusZeroAnlas({ width: 1216, height: 832, steps: 28, confirmedOpusTier: true })
        .opusZeroAnlas,
    ).toBe(true);
    expect(
      evaluateOpusZeroAnlas({ width: 1024, height: 1024, steps: 28, confirmedOpusTier: true })
        .opusZeroAnlas,
    ).toBe(true);
    expect(evaluateOpusZeroAnlas({ width: 832, height: 1216, steps: 28 }).opusZeroAnlas).toBe(
      false,
    );
    expect(
      evaluateOpusZeroAnlas({ width: 832, height: 1216, steps: 28 }).estimatedAnlas,
    ).toBeGreaterThan(0);
    expect(
      evaluateOpusZeroAnlas({ width: 1024, height: 1024, steps: 29, confirmedOpusTier: true })
        .opusZeroAnlas,
    ).toBe(false);
    expect(
      evaluateOpusZeroAnlas({ width: 1280, height: 1024, steps: 28, confirmedOpusTier: true })
        .opusZeroAnlas,
    ).toBe(false);
    expect(
      evaluateOpusZeroAnlas({
        width: 832,
        height: 1216,
        steps: 28,
        hasCref: true,
        confirmedOpusTier: true,
      }).estimatedAnlas,
    ).toBe(5);
    expect(
      evaluateOpusZeroAnlas({
        width: 832,
        height: 1216,
        steps: 28,
        vibeCount: 6,
        confirmedOpusTier: true,
      }).estimatedAnlas,
    ).toBe(4);

    const ir = makeBaseIr();
    const medium = compileHybridVisualPrompt(ir, {
      engine: 'novelai_v5_full',
      effort: 'Medium',
      steps: 28,
      scale: 7.5, // above 5.0–6.0 safe window -> clamped to 6.0
      width: 832,
      height: 1216,
      crefCheck: {
        characterName: '林晚照',
        dnaTags: ['silver hair', 'blue eyes'], // conflicts with prompt's black hair & grey eyes!
        mode: 'outfit_change',
      },
    });

    expect(medium.effortMediumLocked).toBe(true);
    expect(medium.novelAi.steps).toBe(14);
    expect(medium.novelAi.scale).toBe(6.0);
    expect(medium.novelAi.noiseSchedule).toBe('karras');
    expect(medium.novelAi.decrisper).toBe(false);
    expect(medium.diagnostics.some((d) => d.code === 'effort_medium_locked')).toBe(true);
    expect(medium.diagnostics.some((d) => d.code === 'cfg_safe_window_clamped')).toBe(true);
    expect(medium.diagnostics.some((d) => d.code === 'cref_dna_conflict')).toBe(true);
    expect(medium.diagnostics.some((d) => d.code === 'v5_cref_relay_recommended')).toBe(true);
    expect(medium.crefRecommendation).toEqual({
      strength: 1.0,
      fidelity: 0.58,
      secondaryStrength: 0.42,
    });
  });

  it('simultaneously compiles OpenAI GPT-Image-1.5 (Reverse 5-Section + Character Anchor + Rule of One Change) & Google Gemini/Imagen 4 (< 150 words, positive, zero weight syntax)', () => {
    const verboseIr = makeBaseIr({
      spatialAndLightingNlu: [
        'Cold silver moonlight cuts diagonally through rain-wet bamboo leaves across ancient mossy stone steps while warm amber paper lanterns glow softly along the curved timber corridor',
        'Fine mist rises from the flooded courtyard reflecting shimmering lantern halos and drifting willow petals in cinematic atmospheric depth',
      ],
      characters: [
        {
          slotIndex: 0,
          cardId: 'char-lin',
          genderAndSpeciesTags: ['1girl'],
          permanentDnaTags: ['long black hair', 'sharp grey eyes', 'mole under eye'],
          attireAndPropsNlu:
            'wearing an intricate multi-layered rain-dampened dark indigo Song-dynasty cross-collar silk hanfu embroidered with subtle silver cloud motifs, faded crimson silk waist sash, plain white jade hairpin, and woven straw sandals',
          poseAndActionNlu:
            'standing poised on wet stone steps with her right thumb pushing a straight slender dark-iron Chinese jian half an inch out of its lacquered wooden scabbard while gazing steadily toward the dark gate',
          interactionTags: [],
          negativeCaption: '',
        },
      ],
    });

    const compiled = compileHybridVisualPrompt(verboseIr, {
      engine: 'novelai_v5_full',
      referenceAssetIds: ['asset-cref-01', 'asset-bg-02'],
      ruleOfOneChangeDirective: 'change only the lantern glow from amber to pale jade green',
    });

    // OpenAI GPT-Image-1.5 Reverse 5-Section Order
    const gpt = compiled.openaiGptImage15;
    expect(gpt.target).toBe('openai_gpt_image_1_5');
    const idxEnv = gpt.prompt.indexOf('[Environment & Background]');
    const idxSub = gpt.prompt.indexOf('[Subject & Action]');
    const idxMat = gpt.prompt.indexOf('[Material & Details]');
    const idxLit = gpt.prompt.indexOf('[Lighting & Atmosphere]');
    const idxSty = gpt.prompt.indexOf('[Style & Medium]');
    expect(idxEnv).toBeGreaterThanOrEqual(0);
    expect(idxSub).toBeGreaterThan(idxEnv);
    expect(idxMat).toBeGreaterThan(idxSub);
    expect(idxLit).toBeGreaterThan(idxMat);
    expect(idxSty).toBeGreaterThan(idxLit);
    expect(gpt.characterAnchor).toContain('long black hair');
    expect(gpt.driftShield).toContain('Rule of One Change');
    expect(gpt.driftShield).toContain('pale jade green');

    // Google Gemini / Imagen 4: strictly < 150 words, zero :: / {} / artist: / no text
    const gemini = compiled.googleGeminiImagen4;
    expect(gemini.target).toBe('google_gemini_imagen_4');
    const wordCount = gemini.prompt.split(/\s+/).filter(Boolean).length;
    expect(wordCount).toBeLessThan(150);
    expect(gemini.prompt).not.toContain('::');
    expect(gemini.prompt).not.toContain('{');
    expect(gemini.prompt).not.toContain('artist:');
    expect(gemini.prompt).toContain('[Ref 1]');
  });
});

describe('PromptCardEngine (Split-Beta, Gen-1 Backcross, Cycle-Safe Recursion, Batch Matrix, WPS XLSX)', () => {
  it('samples Split-Beta weights with closed-form inverse CDF and fixed-point tenths (zero drift)', () => {
    const rng = createSeededRng(123456);
    const cfg = {
      lower: 0.1,
      upper: 1.5,
      mode: 0.4,
      leftDispersion: 0.3,
      rightDispersion: 0.6,
      softBalanceStrength: 0.5,
      minArtistCount: 2,
      maxArtistCount: 6,
    };

    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const w = sampleSplitBetaWeight(cfg, rng);
      expect(w).toBeGreaterThanOrEqual(cfg.lower);
      expect(w).toBeLessThanOrEqual(cfg.upper);
      // Exact tenths check (zero float drift)
      expect(Math.round(w * 10) / 10).toBe(w);
      samples.push(w);
    }

    const balanced = softBalanceWeights(
      [
        { artistId: 'wlop', weight: 1.2, role: 'primary' },
        { artistId: 'freng', weight: 1.0, role: 'companion' },
      ],
      0.5,
      { lower: 0.1, upper: 1.5, mode: 0.4 },
    );
    expect(toFixedTenths(balanced[0].weight)).toBeLessThan(12);
    expect(formatPromptCardArtistMix(balanced)).toMatch(
      /^\d\.\d::artist:wlop ::, \d\.\d::artist:freng ::$/,
    );

    const curve = computeSplitBetaCurvePoints(cfg, 20);
    expect(curve).toHaveLength(21);
    expect(Math.max(...curve.map((p) => p.density))).toBe(1);
  });

  it('performs aesthetic_branch_backcross (Gen-1 Backcross) anchoring root ancestor genetics', () => {
    const req: PromptCardCrossoverRequest = {
      requestId: 'req-backcross-1',
      projectId: 'proj-1',
      mode: 'aesthetic_branch_backcross',
      familyId: 'fam-ink',
      rootParentSetId: 'root-gen1',
      parents: [
        {
          parentId: 'gen1-ancestor-a',
          artistWeights: [
            { artistId: 'wlop', weight: 0.6, role: 'primary' },
            { artistId: 'ask_(askzy)', weight: 0.5, role: 'companion' },
          ],
          preference: 2.0,
          isRootAncestor: true,
        },
        {
          parentId: 'gen4-evolved-b',
          artistWeights: [
            { artistId: 'yoneyama_mai', weight: 0.8, role: 'primary' },
            { artistId: 'freng', weight: 0.4, role: 'companion' },
          ],
          preference: 3.0,
          isRootAncestor: false,
        },
      ],
      samplingConfig: {
        lower: 0.2,
        upper: 1.0,
        mode: 0.4,
        leftDispersion: 0.4,
        rightDispersion: 0.4,
        softBalanceStrength: 0.3,
        minArtistCount: 2,
        maxArtistCount: 5,
      },
      candidateCount: 4,
      seed: 98765,
    };

    const res1 = evolvePromptCardGeneration(req);
    const res2 = evolvePromptCardGeneration(req);
    expect(res1.candidates).toHaveLength(4);
    // Deterministic seeded reproduction
    expect(res1.candidates).toEqual(res2.candidates);

    for (const c of res1.candidates) {
      expect(c.backcrossApplied).toBe(true);
      expect(c.ancestorParentId).toBe('gen1-ancestor-a');
      expect(c.evolvedParentId).toBe('gen4-evolved-b');
      expect(c.weightChanges.length).toBeGreaterThan(0);
      expect(c.formattedPrompt).toContain(' ::');
    }
  });

  it('expands <分类:名称>/<分类:随机>/<分类:顺序> with cycle detection & max depth 20 guard, and expands Cartesian batch matrices', () => {
    const cards: PromptCardItem[] = [
      { id: 'c1', category: '画风', name: '古风水墨', prompt: '0.7::artist:wlop ::, <光影:月夜>' },
      { id: 'c2', category: '光影', name: '月夜', prompt: 'cold silver moonlight, rim lighting' },
      { id: 'c3', category: '光影', name: '黄昏', prompt: 'warm sunset glow, long shadows' },
      { id: 'c4', category: '环测', name: 'A', prompt: 'tag_a, <环测:B>' },
      { id: 'c5', category: '环测', name: 'B', prompt: 'tag_b, <环测:A>' },
    ];

    const seqCursors = new Map<string, number>();
    const exp1 = expandPromptCardTokens('<画风:古风水墨>, <光影:顺序>', cards, {
      seed: 7,
      sequentialCursors: seqCursors,
    });
    expect(exp1.cycleDetected).toBe(false);
    expect(exp1.expandedPrompt).toBe(
      '0.7::artist:wlop ::, cold silver moonlight, rim lighting, cold silver moonlight, rim lighting',
    );

    const exp2 = expandPromptCardTokens('<光影:顺序>', cards, {
      seed: 7,
      sequentialCursors: seqCursors,
    });
    expect(exp2.expandedPrompt).toBe('warm sunset glow, long shadows');

    // Cycle protection preserves offending token instead of infinite recursion
    const cyclic = expandPromptCardTokens('<环测:A>', cards);
    expect(cyclic.cycleDetected).toBe(true);
    expect(cyclic.expandedPrompt).toContain('<环测:A>');

    // Max depth 20 enforcement
    const deepChain: PromptCardItem[] = [];
    for (let i = 0; i < 25; i++) {
      deepChain.push({
        id: `d-${i}`,
        category: '深层',
        name: `N${i}`,
        prompt: i < 24 ? `step_${i}, <深层:N${i + 1}>` : 'leaf',
      });
    }
    const deepRes = expandPromptCardTokens('<深层:N0>', deepChain);
    expect(deepRes.maxDepthReached).toBe(true);
    expect(deepRes.expandedPrompt).toContain('<深层:N20>');

    // splitTopLevel preserves commas inside weight blocks
    expect(splitTopLevel('1girl, 0.7::artist:wlop, ink ::, <画风:古风水墨>')).toEqual([
      '1girl',
      '0.7::artist:wlop, ink ::',
      '<画风:古风水墨>',
    ]);

    // Cartesian batch matrix expansion with coefficient & weight
    const matrix = expandBatchMatrix(
      [
        {
          category: '角色',
          items: [
            { id: 'r1', label: '林晚照', prompt: 'long black hair', coefficient: 2 },
            { id: 'r2', label: '沈砚', prompt: 'short silver hair', weight: 1.2 },
          ],
        },
        {
          category: '动作',
          items: [
            { id: 'a1', label: '拔剑', prompt: 'drawing sword' },
            { id: 'a2', label: '撑伞', prompt: 'holding oil-paper umbrella' },
          ],
        },
      ],
      { basePrefix: 'very aesthetic' },
    );
    expect(matrix.totalCombinations).toBe(6); // (2 + 1) * 2
    expect(matrix.items).toHaveLength(6);
    expect(matrix.items[4].prompt).toContain('1.2::short silver hair ::');
  });

  it('imports and exports zero-dep .xlsx with WPS DISPIMG() embedded cover images & JSON style packs', async () => {
    const fakePngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
      'base64',
    );
    const sourceCards: PromptCardItem[] = [
      {
        id: 'card-1',
        category: '古风',
        name: '雨夜执剑',
        prompt: 'hanfu, rain, holding sword',
        negativePrompt: 'kimono, obi',
        weight: 0.8,
        imageBase64: fakePngBase64,
        imageMimeType: 'image/png',
      },
      {
        id: 'card-2',
        category: '古风',
        name: '雨夜执剑', // duplicate name -> must become `雨夜执剑 (1)` without overwriting
        prompt: 'hanfu, moonlight, bamboo forest',
      },
    ];

    const xlsxBuf = await exportPromptCardsToXlsxBuffer(sourceCards, { embedWpsDispImg: true });
    const parsedCards = await parsePromptCardsFromXlsxBuffer(xlsxBuf);
    expect(parsedCards).toHaveLength(2);
    expect(parsedCards[0].name).toBe('雨夜执剑');
    expect(parsedCards[0].prompt).toBe('hanfu, rain, holding sword');
    expect(parsedCards[0].negativePrompt).toBe('kimono, obi');
    expect(parsedCards[0].weight).toBe(0.8);
    expect(parsedCards[0].imageBase64).toBe(fakePngBase64);
    expect(parsedCards[0].imageMimeType).toBe('image/png');
    expect(parsedCards[1].name).toBe('雨夜执剑 (1)');

    const packJson = exportPromptCardPackJson('测试风格包', parsedCards);
    const reimported = importPromptCardPackJson(packJson);
    expect(reimported.packName).toBe('测试风格包');
    expect(reimported.cards).toHaveLength(2);
  });
});
