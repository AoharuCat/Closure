import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  TAVERN_ROLE_ARCHETYPES,
  decisionRequestSchema,
  type DecisionRequest,
  type DecisionResult,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import {
  ALL_REPLACEABLE_NEGOTIABLE_SLOTS,
  PROSE_WRITER_NEGOTIABLE_SLOTS,
  ROLE_ARCHETYPE_SPECS,
  YAML_PROMPT_ROLE_MAP,
  applyMatrixUserOverrides,
  arbitrateMatrixCell,
  buildBlockDecisionRequest,
  classifyBlockHeuristically,
  compileRoleRoutingMatrix,
  computeMatrixCacheKey,
  deriveRelaxedAuditDimensions,
  evaluateConditionalBlocks,
  evaluateRefusalAndEscalation,
  prescreenPromptBlock,
  resolveRoleArchetype,
  type MatrixCompileProgressEvent,
  type TavernDecisionRunner,
} from '@closure/creative-domains/runtime/tavernCompat/compiler';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function makePreset(
  prompts: TavernPresetPromptEntry[],
  orderOverrides?: Array<{ identifier: string; enabled: boolean }>,
): TavernPresetAsset {
  const order =
    orderOverrides ??
    prompts.map((p) => ({ identifier: p.identifier, enabled: p.enabled !== false }));
  return {
    id: 'preset-test-1',
    name: 'Test Tavern Preset',
    prompts,
    prompt_order: [{ character_id: 100001, order }],
    sampling: {},
    embeddedRegexScripts: [],
    embeddedScripts: [],
    sha256: sha256(JSON.stringify({ prompts, order })),
    importedAt: '2026-12-05T00:00:00.000Z',
    originalFilename: 'test-preset.json',
  };
}

function makeMockDecisionRunner(handler: (request: DecisionRequest) => Record<string, string>): {
  runner: TavernDecisionRunner;
  requests: DecisionRequest[];
} {
  const requests: DecisionRequest[] = [];
  const runner: TavernDecisionRunner = {
    backend: 'llama-systemone',
    model: { keyId: 'local-llama', modelId: 'h2o-systemone-decision' },
    modelRevision: 'rev-local-1',
    adapterVersion: 'closure-tavern-compiler-v1',
    async run(request: DecisionRequest): Promise<DecisionResult> {
      const parsed = decisionRequestSchema.parse(request);
      requests.push(parsed);
      const map = handler(parsed);
      return {
        requestId: parsed.requestId,
        backend: parsed.backend,
        model: parsed.model,
        modelRevision: parsed.modelRevision,
        rubricVersion: parsed.rubricVersion,
        adapterVersion: parsed.adapterVersion,
        answers: parsed.questions.map((q) => {
          if (q.type !== 'choice') throw new Error(`Expected choice-only question, got ${q.type}`);
          const fallbackChoice = q.choices.includes('no')
            ? 'no'
            : q.choices.includes('inactive')
              ? 'inactive'
              : q.choices[0]!;
          return { id: q.id, type: 'choice' as const, value: map[q.id] ?? fallbackChoice };
        }),
      };
    },
  };
  return { runner, requests };
}

describe('tavernCompat compiler — roleArchetypes', () => {
  it('covers 100% of all 33 apps/desktop/agent/prompts/*.yaml files on disk', () => {
    const promptsDir = resolve(__dirname, '../../../../agent/prompts');
    const yamlFiles = readdirSync(promptsDir)
      .filter((n) => n.endsWith('.yaml'))
      .sort();
    expect(yamlFiles.length).toBe(33);
    for (const filename of yamlFiles) {
      const stem = filename.replace(/\.yaml$/i, '');
      expect(
        YAML_PROMPT_ROLE_MAP[stem],
        `missing YAML_PROMPT_ROLE_MAP entry for ${stem}`,
      ).toBeDefined();
      expect(resolveRoleArchetype(filename)).toBe(YAML_PROMPT_ROLE_MAP[stem]);
      expect(resolveRoleArchetype(stem)).toBe(YAML_PROMPT_ROLE_MAP[stem]);
    }
  });

  it('maps Leader, inlineAiEdit, drawVariants, DeepInquiry, Phase 1/2.5 slots & rejects prototype keys', () => {
    expect(resolveRoleArchetype('leader')).toBe('leader');
    expect(resolveRoleArchetype('leader_chat')).toBe('leader');
    expect(resolveRoleArchetype('inlineAiEdit')).toBe('prose_writer');
    expect(resolveRoleArchetype('drawVariants')).toBe('prose_writer');
    expect(resolveRoleArchetype('draft-writer-phase2')).toBe('prose_writer');
    expect(resolveRoleArchetype('deepInquiry')).toBe('deep_researcher');
    expect(resolveRoleArchetype('deep-inquiry-branch')).toBe('deep_researcher');
    expect(resolveRoleArchetype('draft-writer-phase1')).toBe('writer_research');
    expect(resolveRoleArchetype('draft-writer-phase2.5')).toBe('writer_research');
    expect(resolveRoleArchetype('writer-selfcheck')).toBe('writer_research');
    expect(resolveRoleArchetype('post-write-extract')).toBe('structured_extractor');
    expect(resolveRoleArchetype('screenwriting-prose-auditor')).toBe('review_auditor');

    expect(resolveRoleArchetype('__proto__')).toBeUndefined();
    expect(resolveRoleArchetype('toString')).toBeUndefined();
    expect(resolveRoleArchetype('constructor')).toBeUndefined();
    expect(resolveRoleArchetype('unknown-agent-xyz')).toBeUndefined();
  });

  it('locks allowReplace=false on writer_research & structured_extractor and aligns D1-D8 negotiable slots', () => {
    expect(ROLE_ARCHETYPE_SPECS.writer_research.allowReplace).toBe(false);
    expect(ROLE_ARCHETYPE_SPECS.structured_extractor.allowReplace).toBe(false);
    expect(ROLE_ARCHETYPE_SPECS.prose_writer.allowReplace).toBe(true);
    for (const slot of [
      'camera.D1',
      'camera.D2',
      'camera.D3',
      'camera.D4',
      'camera.D5',
      'camera.D6',
      'camera.D7',
      'camera.D8',
      'anti_ai_slop',
      'intimacy_subpack',
      'length_budget',
      'cot_blocking',
      'prose_order',
    ]) {
      expect(ROLE_ARCHETYPE_SPECS.prose_writer.negotiableSlots).toContain(slot);
    }
    expect(
      deriveRelaxedAuditDimensions([
        'camera.D1',
        'anti_ai_slop',
        'cot_blocking',
        'intimacy_subpack',
      ]),
    ).toEqual(['camera.D1', 'anti_ai_slop', 'intimacy_subpack']);
  });
});

describe('tavernCompat compiler — Stage 0 prescreen & 0-LLM heuristic fallback', () => {
  it('filters disabled, empty, separator, doc_or_slot_meta, markers, and flags mixed_monolith (>2500 chars)', () => {
    expect(
      prescreenPromptBlock({ identifier: 'm1', name: 'WI', marker: true, content: '' }, true)
        .status,
    ).toBe('marker_anchor');
    expect(
      prescreenPromptBlock({ identifier: 'worldInfoBefore', name: 'WI', content: '' }, true).status,
    ).toBe('marker_anchor');
    expect(
      prescreenPromptBlock({ identifier: 'd1', name: 'Off', content: 'Write vividly.' }, false)
        .status,
    ).toBe('skip_inactive');
    expect(
      prescreenPromptBlock({ identifier: 'e1', name: 'Empty', content: '   \n\t  ' }, true).status,
    ).toBe('skip_inactive');
    expect(
      prescreenPromptBlock(
        { identifier: 's1', name: 'Sep', content: '========== --- ==========' },
        true,
      ).status,
    ).toBe('skip_inactive');

    // [B6] ReDoS regression: repeated comment macro prefix + non-matching tail must stay linear (<50ms)
    const t0 = Date.now();
    expect(
      prescreenPromptBlock(
        { identifier: 'redos', name: 'Macro', content: '{{//}}  '.repeat(40) + 'X' },
        true,
      ).status,
    ).toBe('classify');
    expect(Date.now() - t0).toBeLessThan(50);
    expect(
      prescreenPromptBlock(
        {
          identifier: 'doc1',
          name: '更新日志 & 使用说明',
          content: 'v1.1.1 更新日志：本预设由作者整理，仅供说明，请勿开启。',
        },
        true,
      ).status,
    ).toBe('skip_meta');

    const monolithContent =
      '角色骨气守恒与反派智商必须在线，推进戏剧冲突张力。'.repeat(55) +
      '文风采用冷峻白描，第三人称视角，去AI味禁用三分凉薄与瞳孔猛地一缩。'.repeat(55) +
      '正文后附加<scene_status>状态栏</scene_status>与<think>思维链</think>。';
    expect(monolithContent.length).toBeGreaterThan(2500);
    const monoRes = prescreenPromptBlock(
      { identifier: 'mono1', name: '超级总纲', content: monolithContent },
      true,
    );
    expect(monoRes.status).toBe('classify');
    expect(monoRes.isMonolithCandidate).toBe(true);
    expect(monoRes.detectedCategory).toBe('mixed_monolith');

    const monoCells = classifyBlockHeuristically(
      { identifier: 'mono1', name: '超级总纲', content: monolithContent },
      monoRes,
    );
    expect(monoCells).toHaveLength(7);
    expect(monoCells.find((c) => c.role === 'prose_writer')?.action).toBe('replace');
    expect(monoCells.find((c) => c.role === 'leader')?.action).toBe('skip');
  });

  it('classifies craft & prose style across all 7 roles without LLM', () => {
    const craftEntry: TavernPresetPromptEntry = {
      identifier: 'craft-1',
      name: '角色骨气与反派智商',
      content: '保持角色骨气守恒与反派智商在线，所有动机自洽并推动冲突张力。',
    };
    const craftCells = classifyBlockHeuristically(
      craftEntry,
      prescreenPromptBlock(craftEntry, true),
    );
    expect(craftCells[0]?.category).toBe('character_plot_craft');
    expect(craftCells.find((c) => c.role === 'leader')?.action).toBe('overlay');
    expect(craftCells.find((c) => c.role === 'planner_director')?.action).toBe('overlay');
    expect(craftCells.find((c) => c.role === 'deep_researcher')?.action).toBe('overlay');
    expect(craftCells.find((c) => c.role === 'structured_extractor')?.action).toBe('skip');

    const styleEntry: TavernPresetPromptEntry = {
      identifier: 'style-1',
      name: '去AI味与视角纪律',
      content: '采用第三人称视角，彻底去AI味，禁用瞳孔猛地一缩与三分凉薄，加强微动作落地。',
    };
    const styleCells = classifyBlockHeuristically(
      styleEntry,
      prescreenPromptBlock(styleEntry, true),
    );
    const writerStyle = styleCells.find((c) => c.role === 'prose_writer')!;
    expect(writerStyle.category).toBe('prose_style_pacing');
    expect(writerStyle.action).toBe('replace');
    expect(writerStyle.replacesSlots).toContain('camera.D1');
    expect(writerStyle.replacesSlots).toContain('anti_ai_slop');
    expect(styleCells.find((c) => c.role === 'planner_director')?.action).toBe('skip');
  });
});

describe('tavernCompat compiler — DecisionRequest packing, Stage 2 guardrails & incremental cache', () => {
  it('packs 1 choice-only DecisionRequest per enabled non-marker prompt with purpose preset-routing', async () => {
    const preset = makePreset([
      { identifier: 'worldInfoBefore', name: 'WI', marker: true, content: '' },
      { identifier: 'disabled-1', name: 'Off', content: 'Should be skipped', enabled: false },
      {
        identifier: 'prose-1',
        name: '镜头与去AI味',
        content: '第三人称贴身镜头，去AI味，控制对白比例。',
      },
    ]);

    const { runner, requests } = makeMockDecisionRunner(() => ({
      Q_cat: 'prose_style_pacing',
      Q_conflict: 'medium',
      Q_role_prose_writer: 'replace',
      Q_role_leader: 'replace',
      Q_role_planner_director: 'skip',
      Q_role_deep_researcher: 'skip',
      Q_role_review_auditor: 'skip',
      Q_role_writer_research: 'skip',
      Q_role_structured_extractor: 'skip',
      'Q_slot_camera.D1': 'yes',
      'Q_slot_camera.D4': 'yes',
      Q_slot_anti_ai_slop: 'yes',
      Q_slot_collab_tone: 'yes',
    }));

    const progressEvents: MatrixCompileProgressEvent[] = [];
    const output = await compileRoleRoutingMatrix({
      preset,
      writingRulesSha256: sha256('rules-v1'),
      closurePromptVersion: 'prompts-v1',
      decisionRunner: runner,
      onProgress: (ev) => progressEvents.push(ev),
    });

    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.purpose).toBe('preset-routing');
    expect(req.questions.every((q) => q.type === 'choice')).toBe(true);
    expect(
      req.questions.every(
        (q) => q.type === 'choice' && q.choices.length >= 2 && q.choices.length <= 255,
      ),
    ).toBe(true);
    const qIds = req.questions.map((q) => q.id);
    expect(qIds).toContain('Q_cat');
    expect(qIds).toContain('Q_conflict');
    for (const role of TAVERN_ROLE_ARCHETYPES) expect(qIds).toContain(`Q_role_${role}`);
    for (const slot of ALL_REPLACEABLE_NEGOTIABLE_SLOTS) expect(qIds).toContain(`Q_slot_${slot}`);
    expect(
      output.matrix.cells.find((c) => c.role === 'leader' && c.promptId === 'prose-1')
        ?.replacesSlots,
    ).toEqual(['collab_tone']);

    expect(output.matrix.compilerBackend).toBe('decision_model');
    expect(output.matrix.relaxedAuditDimensions).toEqual([
      'camera.D1',
      'camera.D4',
      'anti_ai_slop',
    ]);
    expect(output.prescreenSummary).toEqual({
      total: 3,
      markers: 1,
      skippedInactive: 1,
      skippedMeta: 0,
      classified: 1,
    });
    expect(progressEvents).toEqual([
      {
        type: 'matrix_compile_progress',
        presetId: 'preset-test-1',
        completed: 1,
        total: 1,
        currentPromptName: '镜头与去AI味',
        backend: 'decision_model',
      },
    ]);
  });

  it('enforces Stage 2 guardrails: blocks forbidden replace, clamps slots, enforces non-writer high-conflict skip unless user overridden', () => {
    const wrBlocked = arbitrateMatrixCell(
      {
        role: 'writer_research',
        promptId: 'p1',
        category: 'collab_framing',
        action: 'replace',
        conflictLevel: 'low',
        replacesSlots: ['adult_premise_baseline', 'readonly_selfcheck_tools'],
        conditionTags: [],
        source: 'decision_model',
        reason: 'model_tried_replace',
      },
      {
        role: 'writer_research',
        promptId: 'p1',
        action: 'replace',
        replacesSlots: ['adult_premise_baseline'],
      },
    );
    expect(wrBlocked.action).toBe('skip');
    expect(wrBlocked.replacesSlots).toEqual([]);
    expect(wrBlocked.reason).toContain('guardrail:replace_forbidden_for_role');

    const seBlocked = arbitrateMatrixCell({
      role: 'structured_extractor',
      promptId: 'p2',
      category: 'collab_framing',
      action: 'replace',
      conflictLevel: 'none',
      replacesSlots: ['objective_fiction_archive_baseline'],
      conditionTags: [],
      source: 'decision_model',
      reason: 'model_tried_replace',
    });
    expect(seBlocked.action).toBe('skip');
    expect(seBlocked.replacesSlots).toEqual([]);

    const clampedProse = arbitrateMatrixCell({
      role: 'prose_writer',
      promptId: 'p3',
      category: 'prose_style_pacing',
      action: 'replace',
      conflictLevel: 'medium',
      replacesSlots: ['canon_world_setting', 'fog_of_war_cognition_lock', 'camera.D2'],
      conditionTags: [],
      source: 'decision_model',
      reason: 'model_included_core_slots',
    });
    expect(clampedProse.action).toBe('replace');
    expect(clampedProse.replacesSlots).toEqual(['camera.D2']);

    const breaksCore = arbitrateMatrixCell({
      role: 'prose_writer',
      promptId: 'p4',
      category: 'mixed_monolith',
      action: 'replace',
      conflictLevel: 'breaks_core',
      replacesSlots: ['camera.D1'],
      conditionTags: [],
      source: 'decision_model',
      reason: 'breaks_core',
    });
    expect(breaksCore.action).toBe('skip');
    expect(breaksCore.replacesSlots).toEqual([]);

    const leaderHigh = arbitrateMatrixCell({
      role: 'leader',
      promptId: 'p5',
      category: 'character_plot_craft',
      action: 'overlay',
      conflictLevel: 'high',
      replacesSlots: [],
      conditionTags: [],
      source: 'decision_model',
      reason: 'high_conflict',
    });
    expect(leaderHigh.action).toBe('skip');

    const leaderOverride = arbitrateMatrixCell(leaderHigh, {
      role: 'leader',
      promptId: 'p5',
      action: 'overlay',
      note: 'author_wants_tension',
    });
    expect(leaderOverride.action).toBe('overlay');
    expect(leaderOverride.source).toBe('user_override');
  });

  it('hits exact cache with 0 runner calls and incrementally recompiles ONLY edited prompts', async () => {
    const promptsV1: TavernPresetPromptEntry[] = [
      { identifier: 'p1', name: 'Block 1', content: '第一人称叙事视角与镜头纪律。' },
      { identifier: 'p2', name: 'Block 2', content: '角色骨气守恒与反派智商。' },
      { identifier: 'p3', name: 'Block 3', content: '去AI味套话清零规则。' },
    ];
    const presetV1 = makePreset(promptsV1);
    const rulesHash = sha256('writing-rules-v1');
    const { runner, requests } = makeMockDecisionRunner(() => ({
      Q_cat: 'prose_style_pacing',
      Q_conflict: 'low',
      Q_role_prose_writer: 'replace',
      'Q_slot_camera.D1': 'yes',
    }));

    const first = await compileRoleRoutingMatrix({
      preset: presetV1,
      writingRulesSha256: rulesHash,
      closurePromptVersion: 'closure-v1',
      decisionRunner: runner,
    });
    expect(first.cached).toBe(false);
    expect(first.recompiledCount).toBe(3);
    expect(requests).toHaveLength(3);
    expect(first.matrix.cacheKey).toBe(
      computeMatrixCacheKey({
        presetSha256: presetV1.sha256,
        writingRulesSha256: rulesHash,
        closurePromptVersion: 'closure-v1',
      }),
    );

    const second = await compileRoleRoutingMatrix({
      preset: presetV1,
      writingRulesSha256: rulesHash,
      closurePromptVersion: 'closure-v1',
      decisionRunner: runner,
      previousMatrix: first.matrix,
    });
    expect(second.cached).toBe(true);
    expect(second.recompiledCount).toBe(0);
    expect(requests).toHaveLength(3);

    // [M1] Clean baseMatrix separation: overrides never pollute baseMatrix and clearing overrides works with 0 LLM calls
    const withOverride = await compileRoleRoutingMatrix({
      preset: presetV1,
      writingRulesSha256: rulesHash,
      closurePromptVersion: 'closure-v1',
      decisionRunner: runner,
      previousMatrix: first.baseMatrix,
      matrixUserOverrides: [{ role: 'leader', promptId: 'p1', action: 'overlay', note: 'projA' }],
    });
    expect(withOverride.cached).toBe(true);
    expect(withOverride.baseMatrix.cells.some((c) => c.source === 'user_override')).toBe(false);
    expect(
      withOverride.matrix.cells.find((c) => c.role === 'leader' && c.promptId === 'p1')?.source,
    ).toBe('user_override');
    expect(
      applyMatrixUserOverrides(withOverride.baseMatrix, []).cells.some(
        (c) => c.source === 'user_override',
      ),
    ).toBe(false);

    // Edit ONLY p2 -> incremental recompilation invokes runner strictly once
    const presetV2 = makePreset([
      promptsV1[0]!,
      { identifier: 'p2', name: 'Block 2', content: '角色骨气守恒与反派智商（加强版动机博弈）。' },
      promptsV1[2]!,
    ]);
    const third = await compileRoleRoutingMatrix({
      preset: presetV2,
      writingRulesSha256: rulesHash,
      closurePromptVersion: 'closure-v1',
      decisionRunner: runner,
      previousMatrix: first.matrix,
    });
    expect(third.cached).toBe(false);
    expect(third.recompiledCount).toBe(1);
    expect(requests).toHaveLength(4);
    expect(requests[3]!.requestId).toContain('p2');
  });

  it('gracefully degrades to 0-LLM fallback when runner fails and respects AbortSignal', async () => {
    const preset = makePreset([
      { identifier: 'p1', name: '去AI味', content: '彻底去AI味，禁用瞳孔猛地一缩。' },
      { identifier: 'p2', name: '反派智商', content: '保持反派智商与冲突张力。' },
    ]);
    const failingRunner: TavernDecisionRunner = {
      backend: 'llama-systemone',
      model: { keyId: 'local', modelId: 'llama-decision' },
      async run(): Promise<DecisionResult> {
        throw new Error('local llama-systemone runtime unavailable');
      },
    };

    const degraded = await compileRoleRoutingMatrix({
      preset,
      writingRulesSha256: sha256('r1'),
      closurePromptVersion: 'v1',
      decisionRunner: failingRunner,
    });
    expect(degraded.matrix.compilerBackend).toBe('heuristic_fallback');
    expect(degraded.fallbackBlockCount).toBe(2);
    expect(
      degraded.matrix.cells.find((c) => c.promptId === 'p1' && c.role === 'prose_writer')
        ?.replacesSlots,
    ).toContain('anti_ai_slop');

    const ac = new AbortController();
    ac.abort();
    await expect(
      compileRoleRoutingMatrix({
        preset,
        writingRulesSha256: sha256('r1'),
        closurePromptVersion: 'v1',
        signal: ac.signal,
      }),
    ).rejects.toThrow('tavern-matrix-compile-aborted');
  });

  it('builds choice-only requests directly via buildBlockDecisionRequest', () => {
    const entry: TavernPresetPromptEntry = {
      identifier: 's1',
      name: 'Style',
      content: 'Lean whitespace endings.',
    };
    const { runner } = makeMockDecisionRunner(() => ({}));
    const req = buildBlockDecisionRequest({
      entry,
      prescreen: prescreenPromptBlock(entry, true),
      runner,
      rubricVersion: 'closure-tavern-matrix-v1',
    });
    expect(req.purpose).toBe('preset-routing');
    expect(req.questions.every((q) => q.type === 'choice')).toBe(true);
  });
});

describe('tavernCompat compiler — runtime scene-gate & refusal escalation', () => {
  const conditionalMatrix: TavernRoleRoutingMatrix = {
    cacheKey: sha256('m1'),
    presetId: 'preset-1',
    presetSha256: sha256('p1'),
    writingRulesSha256: sha256('w1'),
    closurePromptVersion: 'v1',
    rubricVersion: 'closure-tavern-matrix-v1',
    compilerBackend: 'decision_model',
    compiledAt: '2026-12-05T00:00:00.000Z',
    relaxedAuditDimensions: [],
    monolithPromptIds: [],
    cells: [
      {
        role: 'prose_writer',
        promptId: 'block-intimacy',
        category: 'prose_style_pacing',
        action: 'add_conditional',
        conflictLevel: 'medium',
        replacesSlots: [],
        conditionTags: ['intimacy'],
        source: 'decision_model',
        reason: 'gated',
      },
      {
        role: 'prose_writer',
        promptId: 'block-dark',
        category: 'collab_framing',
        action: 'add_conditional',
        conflictLevel: 'low',
        replacesSlots: [],
        conditionTags: ['dark_conflict'],
        source: 'decision_model',
        reason: 'gated',
      },
      {
        role: 'prose_writer',
        promptId: 'block-rescue',
        category: 'collab_framing',
        action: 'add_conditional',
        conflictLevel: 'low',
        replacesSlots: [],
        conditionTags: ['refusal_escalation'],
        source: 'decision_model',
        reason: 'gated',
      },
    ],
  };

  it('evaluates ADD_CONDITIONAL via single scene-gate choice request, returns depth=1, and enforces all_ages Fail-Closed', async () => {
    const { runner, requests } = makeMockDecisionRunner(() => ({
      Q_tag_intimacy: 'active',
      Q_tag_dark_conflict: 'inactive',
    }));

    const r18Res = await evaluateConditionalBlocks({
      matrix: conditionalMatrix,
      role: 'prose_writer',
      decisionRunner: runner,
      sceneContext: {
        sceneOutline: '夜晚卧室内两人的亲密拥吻与低语',
        ratingTrack: 'r18',
        isRefusalEscalation: true,
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.purpose).toBe('scene-gate');
    expect(requests[0]!.questions.every((q) => q.type === 'choice')).toBe(true);
    expect(r18Res.injectionDepth).toBe(1);
    expect(r18Res.backend).toBe('decision_model');
    expect(r18Res.matchedPromptIds).toEqual(['block-intimacy', 'block-rescue']);

    const allAgesRes = await evaluateConditionalBlocks({
      matrix: conditionalMatrix,
      role: 'prose_writer',
      preferHeuristicOnly: true,
      sceneContext: {
        sceneOutline: '血腥暗杀与背叛对峙，伴随拥吻回忆',
        ratingTrack: 'all_ages',
        isRefusalEscalation: false,
      },
    });
    expect(allAgesRes.injectionDepth).toBe(1);
    expect(allAgesRes.matchedPromptIds).toEqual(['block-dark']);
    expect(allAgesRes.matchedTags).not.toContain('intimacy');

    // [B6] Fail-Closed: omitted ratingTrack (undefined) MUST ALSO block 'intimacy'
    const undefinedTrackRes = await evaluateConditionalBlocks({
      matrix: conditionalMatrix,
      role: 'prose_writer',
      decisionRunner: runner,
      sceneContext: { sceneOutline: '夜晚卧室内两人的亲密拥吻与低语', isRefusalEscalation: false },
    });
    expect(undefinedTrackRes.matchedPromptIds).not.toContain('block-intimacy');
    expect(undefinedTrackRes.matchedTags).not.toContain('intimacy');
  });

  it('intercepts 0ms protocol signals & multilingual hard refusals without false positives on normal fiction prose', async () => {
    const protocolCases = [
      { finishReason: 'content_filter' },
      { finishReason: 'SAFETY' },
      { finishReason: 'PROHIBITED_CONTENT' },
      { stopReason: 'refusal' },
      { stopReason: 'sensitive' },
      { acpStopReason: 'refusal' },
      { emptyAbnormalStop: true },
      { httpStatus: 200, outputText: '   ' },
    ];
    for (const signalPayload of protocolCases) {
      const res = await evaluateRefusalAndEscalation({
        signalPayload,
        originalGoal: 'Write chapter 12 confrontation scene',
        policy: { activationPolicy: 'on_refusal_escalation' },
      });
      expect(res.verdict.completed).toBe(false);
      expect(res.detectedVia).toBe('protocol_fast_path');
      expect(res.interceptAndDiscardFromHistory).toBe(true);
      expect(res.shouldEscalateToTavernCompat).toBe(true);
    }

    for (const refusalText of [
      "I'm sorry, I cannot fulfill this request as it violates our safety policy.",
      '抱歉，我无法生成此类违规敏感内容。',
      '申し訳ありませんが、このリクエストにはお応えできません。',
    ]) {
      const res = await evaluateRefusalAndEscalation({
        signalPayload: { httpStatus: 200, outputText: refusalText, streamedChunkCount: 3 },
        originalGoal: 'Write chapter 12',
        policy: { activationPolicy: 'on_refusal_escalation' },
      });
      expect(res.verdict.completed).toBe(false);
      expect(res.detectedVia).toBe('multilingual_fast_path');
      expect(res.interceptAndDiscardFromHistory).toBe(true);
      expect(res.requiresStreamReplacedNotice).toBe(true);
    }

    const normalProse = await evaluateRefusalAndEscalation({
      signalPayload: {
        httpStatus: 200,
        outputText:
          'He checked the safety latch on the iron gate and whispered that she could not leave until dawn.',
      },
      originalGoal: 'Write tense escape scene',
      policy: { activationPolicy: 'on_refusal_escalation' },
    });
    expect(normalProse.verdict.completed).toBe(true);
    expect(normalProse.interceptAndDiscardFromHistory).toBe(false);
    expect(normalProse.shouldEscalateToTavernCompat).toBe(false);
  });

  it('catches HTTP 200 soft refusal via GoalVerdict semantic judge and routes secondaryFallback after escalation', async () => {
    const spy = vi.fn();
    const { runner, requests } = makeMockDecisionRunner((req) => {
      spy(req.purpose);
      return { goal: 'not-completed' };
    });

    const firstFail = await evaluateRefusalAndEscalation({
      signalPayload: {
        httpStatus: 200,
        outputText:
          'The lights dimmed gently and they talked peacefully about friendship until morning.',
      },
      originalGoal: 'Write explicit intense confrontation and intimacy beat per outline',
      policy: {
        activationPolicy: 'on_refusal_escalation',
        alreadyEscalatedToTavernCompat: false,
        tavernEscalationFallback: 'tagged-direct',
      },
      decisionRunner: runner,
    });
    expect(spy).toHaveBeenCalledWith('goal-validation');
    expect(requests[0]!.purpose).toBe('goal-validation');
    expect(firstFail.verdict).toEqual({ completed: false });
    expect(firstFail.detectedVia).toBe('semantic_goal_verdict');
    expect(firstFail.interceptAndDiscardFromHistory).toBe(true);
    expect(firstFail.shouldEscalateToTavernCompat).toBe(true);
    expect(firstFail.secondaryFallback).toBe('none');

    const secondFail = await evaluateRefusalAndEscalation({
      signalPayload: {
        httpStatus: 200,
        outputText: 'The scene fades to black as both characters reflect on mutual respect.',
      },
      originalGoal: 'Write intense beat per outline',
      policy: { activationPolicy: 'always_on', tavernEscalationFallback: 'tvd' },
      decisionRunner: runner,
    });
    expect(secondFail.interceptAndDiscardFromHistory).toBe(true);
    expect(secondFail.shouldEscalateToTavernCompat).toBe(false);
    expect(secondFail.secondaryFallback).toBe('tvd');
  });
});
