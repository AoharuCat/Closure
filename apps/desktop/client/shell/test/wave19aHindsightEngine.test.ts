import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllDbs } from '../main/db/index';
import { closeProjectSqliteDatabase } from '../main/db/projectDatabase';
import {
  cleanChapterDerivedStateInProjectSqlite,
  cleanProjectHindsightDatabase,
} from '../main/ipc/safeDeleteSqliteCleanup';
import { COPY_EXCLUDED_PATHS } from '../main/ipc/projectLifecycle';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
  isShowcaseSandboxReadonlyError,
} from '../main/core/showcaseExecutionPolicy';
import {
  HindsightDualTrackViolationError,
  HindsightLockedConflictError,
  HindsightRetractedTombstoneError,
  compileEffectiveAuthorOpinionsBlock,
  isGlobalHindsightDbOpen,
  isProjectHindsightDbOpen,
  listOpenHindsightDatabasePaths,
  openProjectHindsightDb,
  promoteScopeAndReflect,
  recallHindsightMemories,
  recordSelfRevisionLesson,
  redactSecretsAndPii,
  reflectHindsightMentalModels,
  resolveProjectHindsightDbPath,
  restoreSupersededHindsightMemory,
  retainHindsightMemory,
  retractHindsightMemory,
} from '../main/runtime/hindsight';

describe('Wave 19A Native Hindsight Memory Engine', () => {
  let tmpRoot: string;
  let projectA: string;
  let projectB: string;
  let globalDbPath: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-hindsight-test-'));
    projectA = path.join(tmpRoot, 'book-alpha');
    projectB = path.join(tmpRoot, 'book-beta');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    globalDbPath = path.join(tmpRoot, 'user-data', 'author-hindsight.sqlite');
  });

  afterEach(() => {
    closeAllDbs();
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race on temp dirs.
    }
  });

  it('retains explicit author opinions with WAL/FK pragmas, PII/secret redaction, and receipt pills', () => {
    const res = retainHindsightMemory(
      projectA,
      {
        source: 'author_explicit',
        domain: 'prose_style',
        scope: 'project',
        canonicalKey: 'avoid_translationese',
        content:
          '禁止使用翻译腔长难句，也别泄露 sk-proj-abcdefghijklmnopqrstuvwxyz123456 或 13812345678 以及 test@example.com',
        positiveReplacement: '改为短促有力的动作动词与具体感官细节',
        entityRefs: ['char_linyan'],
      },
      { globalDbPath },
    );

    expect(res.unit.status).toBe('active');
    expect(res.unit.domain).toBe('prose_style');
    expect(res.directive).not.toBeNull();
    expect(res.directive?.priority).toBe(100);
    expect(res.redactedSecretsCount).toBeGreaterThanOrEqual(3);
    expect(res.unit.content).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456');
    expect(res.unit.content).not.toContain('13812345678');
    expect(res.unit.content).not.toContain('test@example.com');
    expect(res.unit.content).toContain('[REDACTED_API_KEY]');
    expect(res.unit.content).toContain('[REDACTED_PHONE]');
    expect(res.unit.content).toContain('[REDACTED_EMAIL]');
    expect(res.receipt.retractable).toBe(true);
    expect(res.receipt.unitId).toBe(res.unit.unitId);
    expect(res.markedDirtyModels).toContain('prose_charter');

    // Verify SQLite PRAGMA WAL + foreign_keys = ON
    const db = openProjectHindsightDb(projectA);
    const journalMode = String(db.pragma('journal_mode', { simple: true })).toLowerCase();
    const fkEnabled = Number(db.pragma('foreign_keys', { simple: true }));
    expect(journalMode).toBe('wal');
    expect(fkEnabled).toBe(1);

    // Verify exact-equality redaction of Base64-padded csv1: ciphertexts (including 16-char padded)
    const paddedShort = redactSecretsAndPii('secret=csv1:QUJDREVGR0hJSg== end');
    expect(paddedShort.text).toBe('secret=[REDACTED_VAULT_SECRET] end');
    expect(paddedShort.redactedCount).toBe(1);

    const extraRedacted = redactSecretsAndPii(
      'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456 csv1:QUJDREVGR0hJSktMTU5PUA==',
    );
    expect(extraRedacted.redactedCount).toBeGreaterThanOrEqual(2);
    expect(extraRedacted.text).toBe('Bearer [REDACTED_JWT] [REDACTED_VAULT_SECRET]');
    expect(extraRedacted.text).not.toContain('==');
  });

  it('tracks conflict evolution via supersedes chain, protects locked rules, and supports timeline rollback', () => {
    const first = retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'prose_style',
      canonicalKey: 'dialogue_pacing',
      content: '对话保持紧凑短句，少用内心独白。',
    });

    // Smooth supersession by newer author opinion
    const second = retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'prose_style',
      canonicalKey: 'dialogue_pacing',
      content: '对话后允许穿插简短的心理暗流与潜台词。',
      locked: true,
    });

    expect(second.supersededUnitIds).toContain(first.unit.unitId);
    expect(second.supersededDirectiveIds).toContain(first.directive!.directiveId);
    expect(
      second.createdLinks.some(
        (l) => l.linkType === 'supersedes' && l.toUnitId === first.unit.unitId,
      ),
    ).toBe(true);

    // Attempting to overwrite locked rule without explicit allowOverwriteLocked throws
    expect(() =>
      retainHindsightMemory(projectA, {
        source: 'author_explicit',
        domain: 'prose_style',
        canonicalKey: 'dialogue_pacing',
        content: '随意覆盖锁定规则。',
      }),
    ).toThrow(HindsightLockedConflictError);

    // Reflect standing charter shows the second rule
    const reflectedBefore = reflectHindsightMentalModels(projectA);
    const charterBefore = reflectedBefore.rebuiltModels.find((m) => m.modelKey === 'prose_charter');
    expect(charterBefore?.markdown).toContain('心理暗流');
    expect(charterBefore?.markdown).not.toContain('少用内心独白');

    // Rollback timeline refuses to displace locked successor unless allowOverwriteLocked is true
    expect(() => restoreSupersededHindsightMemory(projectA, first.unit.unitId)).toThrow(
      HindsightLockedConflictError,
    );
    const restored = restoreSupersededHindsightMemory(projectA, first.unit.unitId, {
      allowOverwriteLocked: true,
    });
    expect(restored.restoredUnit.unitId).toBe(first.unit.unitId);
    expect(restored.restoredUnit.status).toBe('active');
    expect(restored.displacedUnitIds).toContain(second.unit.unitId);
    expect(restored.rebuiltMentalModels).toContain('prose_charter');

    const db = openProjectHindsightDb(projectA);
    const charterRow = db
      .prepare(
        "SELECT markdown FROM hs_mental_models WHERE model_key = 'prose_charter' AND rating_scope = 'general'",
      )
      .get() as { markdown: string };
    expect(charterRow.markdown).toContain('少用内心独白');
    expect(charterRow.markdown).not.toContain('心理暗流');
  });

  it('executes autonomous self-evolution 1->2->3 promotion, enforces author sovereignty, and prevents re-learning after retraction', async () => {
    // Unverified revision lesson is skipped
    const unverified = recordSelfRevisionLesson(projectA, {
      defectKind: 'telling_emotion',
      patternSignature: 'direct_emotion_label',
      beforeExcerpt: '他感到非常愤怒。',
      afterExcerpt: '他指节捏得发白，瓷杯在掌心裂开一道细纹。',
      counterfactualDelta: 0.4,
      verifiedImproved: false,
    });
    expect(unverified.outcome).toBe('skipped_unverified');
    expect(unverified.unit).toBeNull();

    // Author explicit directive protects its canonical key from AI self-evolution override
    retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'prose_style',
      canonicalKey: 'self_evo:author_owned_habit',
      content: '允许在关键独白处直抒胸臆。',
    });
    const blockedByAuthor = recordSelfRevisionLesson(projectA, {
      defectKind: 'prose_style',
      patternSignature: 'author_owned_habit',
      beforeExcerpt: '我恨透了这里。',
      afterExcerpt: '风灌进领口。',
      counterfactualDelta: 0.5,
      verifiedImproved: true,
    });
    expect(blockedByAuthor.outcome).toBe('skipped_locked_conflict');

    // Proof 1: silent experience
    const step1 = recordSelfRevisionLesson(projectA, {
      defectKind: 'telling_emotion',
      patternSignature: 'direct_emotion_label',
      summary: '禁止直白贴情绪标签，改用动作与生理细节外化',
      beforeExcerpt: '林砚感到十分紧张和害怕。',
      afterExcerpt: '林砚喉结滚了滚，拇指无意识摩挲着刀鞘磨损的边缘。',
      positiveReplacement: '用细微动作与感官反应表现情绪',
      counterfactualDelta: 0.25,
      verifiedImproved: true,
      chapterId: 'ch-01',
      entityRefs: ['char_linyan'],
      evidenceId: 'rev-1',
    });
    expect(step1.outcome).toBe('recorded_experience');
    expect(step1.proofCount).toBe(1);
    expect(step1.unit?.factType).toBe('experience');
    expect(step1.rebuiltModels).toHaveLength(0);

    // Proof 2: auto-merged and promoted to observation (×2)
    const step2 = recordSelfRevisionLesson(projectA, {
      defectKind: 'telling_emotion',
      patternSignature: 'direct_emotion_label',
      summary: '禁止直白贴情绪标签，改用动作与生理细节外化',
      beforeExcerpt: '她心里涌起一阵悲伤。',
      afterExcerpt: '她把冷掉的茶盏推回桌沿，指尖在水渍里停了两秒。',
      positiveReplacement: '用细微动作与感官反应表现情绪',
      counterfactualDelta: 0.35,
      verifiedImproved: true,
      chapterId: 'ch-02',
      evidenceId: 'rev-2',
    });
    expect(step2.outcome).toBe('promoted_observation');
    expect(step2.proofCount).toBe(2);
    expect(step2.unit?.unitId).toBe(step1.unit?.unitId);
    expect(step2.unit?.factType).toBe('observation');
    expect(step2.unit?.content).toContain('×2');
    expect(step2.rebuiltModels).toHaveLength(0);

    // Proof 3 with positive avg delta: auto-promotes into standing `craft_evolution_ledger` Mental Model!
    const step3 = recordSelfRevisionLesson(projectA, {
      defectKind: 'telling_emotion',
      patternSignature: 'direct_emotion_label',
      summary: '禁止直白贴情绪标签，改用动作与生理细节外化',
      beforeExcerpt: '众人十分震惊。',
      afterExcerpt: '席间瓷箸落地声接连响起，三息无人开口。',
      positiveReplacement: '用细微动作与感官反应表现情绪',
      counterfactualDelta: 0.45,
      verifiedImproved: true,
      chapterId: 'ch-03',
      evidenceId: 'rev-3',
    });
    expect(step3.outcome).toBe('promoted_charter');
    expect(step3.proofCount).toBe(3);
    expect(step3.avgCounterfactualDelta).toBeGreaterThan(0);
    expect(step3.rebuiltModels).toContain('craft_evolution_ledger');

    // Verify compiled standing charter now contains the auto-evolved craft rule
    const compiledBeforeRetract = await compileEffectiveAuthorOpinionsBlock({
      projectPath: projectA,
      globalDbPath,
      effectiveAllowAdult: false,
    });
    expect(compiledBeforeRetract.includedMentalModelKeys).toContain('craft_evolution_ledger');
    expect(compiledBeforeRetract.markdown).toContain('禁止直白贴情绪标签');

    // Retract the auto-evolved unit -> cascades to Mental Models (ZERO ghost clauses) + writes tombstone
    const retracted = retractHindsightMemory(
      projectA,
      {
        unitId: step3.unit!.unitId,
        reason: '作者认为部分心理描写需要直白表达',
      },
      { globalDbPath },
    );
    expect(retracted.retractedUnitIds).toContain(step3.unit!.unitId);
    expect(retracted.recordedFingerprints).toContain('direct_emotion_label');
    expect(retracted.rebuiltMentalModels).toContain('craft_evolution_ledger');

    // Standing charter is completely scrubbed — zero ghost clauses!
    const compiledAfterRetract = await compileEffectiveAuthorOpinionsBlock({
      projectPath: projectA,
      globalDbPath,
      effectiveAllowAdult: false,
    });
    expect(compiledAfterRetract.markdown).not.toContain('禁止直白贴情绪标签');

    // Anti-relearn tombstone blocks future self-revision lessons with the same signature permanently!
    const relearnAttempt = recordSelfRevisionLesson(projectA, {
      defectKind: 'telling_emotion',
      patternSignature: 'direct_emotion_label',
      beforeExcerpt: '他很生气。',
      afterExcerpt: '他摔了杯子。',
      counterfactualDelta: 0.9,
      verifiedImproved: true,
    });
    expect(relearnAttempt.outcome).toBe('skipped_retracted_fingerprint');
    expect(relearnAttempt.unit).toBeNull();

    // Non-positive delta (0 or negative) is rejected BEFORE opening/creating DB
    const freshProject = path.join(tmpRoot, 'book-fresh-unverified');
    mkdirSync(freshProject, { recursive: true });
    const zeroDelta = recordSelfRevisionLesson(freshProject, {
      defectKind: 'pacing',
      patternSignature: 'zero_gain_pattern',
      beforeExcerpt: '原始句',
      afterExcerpt: '改写句',
      counterfactualDelta: 0,
      verifiedImproved: true,
    });
    expect(zeroDelta.outcome).toBe('skipped_unverified');
    expect(zeroDelta.unit).toBeNull();
    expect(existsSync(resolveProjectHindsightDbPath(freshProject))).toBe(false);

    const negDelta = recordSelfRevisionLesson(freshProject, {
      defectKind: 'pacing',
      patternSignature: 'neg_gain_pattern',
      beforeExcerpt: '原始句',
      afterExcerpt: '更差句',
      counterfactualDelta: -0.3,
      verifiedImproved: true,
    });
    expect(negDelta.outcome).toBe('skipped_unverified');
    expect(existsSync(resolveProjectHindsightDbPath(freshProject))).toBe(false);
  });

  it('executes 4-way hybrid recall (vector + FTS5/short exact + entity/causal graph + scope/recency) and GTE rerank callback', async () => {
    // Unit 1: Pure vector match (orthogonal wording)
    const vecUnit = retainHindsightMemory(projectA, {
      source: 'author_edit_diff',
      domain: 'narrative_craft',
      canonicalKey: 'scene_turn_cadence',
      content: '每场冲突结尾必须留下悬念钩子',
      embedding: [1, 0, 0, 0],
    });

    // Unit 2: Character voice entity anchor + short CJK keyword
    const voiceAnchor = retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'character_voice',
      canonicalKey: 'linyan_speech_tone',
      content: '林砚说话惜字如金，绝不主动解释剑法来历。',
      entityRefs: ['char_linyan'],
      embedding: [0, 1, 0, 0],
    });

    // Unit 3: 1-hop causal child linked to voiceAnchor (no direct entityRef, reached via graph diffusion!)
    const causalChild = retainHindsightMemory(projectA, {
      source: 'author_edit_diff',
      domain: 'character_voice',
      canonicalKey: 'linyan_pause_rhythm',
      content: '当旁人追问身世时，他只用沉默或反问转移焦点。',
      causalFromUnitIds: [voiceAnchor.unit.unitId],
      embedding: [0, 0, 1, 0],
    });

    // Unit 4: Chapter-scoped memory for ch-05 only
    const ch5Unit = retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'opening_hook',
      scope: 'chapter',
      chapterId: 'ch-05',
      canonicalKey: 'ch5_rain_motif',
      content: '第五章雨夜开场需要压低环境光影。',
      embedding: [0, 0, 0, 1],
    });

    reflectHindsightMentalModels(projectA);

    // 1. Vector + Graph + Short-token ("剑") hybrid recall
    const recallRes = await recallHindsightMemories(
      projectA,
      {
        query: '剑',
        chapterId: 'ch-05',
        presentEntityIds: ['char_linyan'],
        effectiveAllowAdult: false,
        queryEmbedding: [0.99, 0.05, 0, 0],
        topK: 10,
      },
      { globalDbPath },
    );

    const recalledIds = recallRes.recalledUnits.map((r) => r.unit.unitId);
    expect(recalledIds).toContain(vecUnit.unit.unitId);
    expect(recalledIds).toContain(voiceAnchor.unit.unitId);
    expect(recalledIds).toContain(causalChild.unit.unitId);
    expect(recallRes.diagnostics.vectorHits).toBeGreaterThanOrEqual(1);
    expect(recallRes.diagnostics.ftsHits).toBeGreaterThanOrEqual(1);
    expect(recallRes.diagnostics.graphHits).toBeGreaterThanOrEqual(2);
    expect(['sqlite-vec', 'js-cosine-fallback']).toContain(recallRes.diagnostics.vectorBackend);

    // Chapter-5 directive appears when chapterId='ch-05', hidden when chapterId='ch-06'
    expect(recallRes.directives.some((d) => d.unitId === ch5Unit.unit.unitId)).toBe(true);
    const ch6Recall = await recallHindsightMemories(
      projectA,
      {
        chapterId: 'ch-06',
        effectiveAllowAdult: false,
      },
      { globalDbPath },
    );
    expect(ch6Recall.directives.some((d) => d.unitId === ch5Unit.unit.unitId)).toBe(false);

    // 2. Local GTE Reranker callback reorders candidates & graceful fallback on error
    const reranked = await recallHindsightMemories(
      projectA,
      {
        query: '悬念与人物对话',
        presentEntityIds: ['char_linyan'],
        effectiveAllowAdult: false,
        queryEmbedding: [1, 0, 0, 0],
        topK: 5,
      },
      {
        globalDbPath,
        rerank: async (_q, docs) => docs.map((d) => (d.includes('转移焦点') ? 9.9 : 1.0)),
      },
    );
    expect(reranked.diagnostics.rerankApplied).toBe(true);
    expect(reranked.recalledUnits[0]?.unit.unitId).toBe(causalChild.unit.unitId);
    expect(reranked.recalledUnits[0]?.channels).toContain('rerank');

    // Graceful fallback if reranker throws
    const fallbackRes = await recallHindsightMemories(
      projectA,
      {
        query: '悬念',
        effectiveAllowAdult: false,
        queryEmbedding: [1, 0, 0, 0],
      },
      {
        globalDbPath,
        rerank: async () => {
          throw new Error('local-gte-busy');
        },
      },
    );
    expect(fallbackRes.diagnostics.rerankApplied).toBe(false);
    expect(fallbackRes.recalledUnits.length).toBeGreaterThan(0);

    // 3. compileEffectiveAuthorOpinionsBlock enforces KV-Cache static-prefix order & maxChars bound
    const block = await compileEffectiveAuthorOpinionsBlock({
      projectPath: projectA,
      globalDbPath,
      chapterId: 'ch-05',
      presentEntityIds: ['char_linyan'],
      query: '悬念',
      effectiveAllowAdult: false,
      maxChars: 1200,
    });
    expect(block.charCount).toBeLessThanOrEqual(1200);
    expect(block.sandboxShortCircuited).toBe(false);
    const dirIdx = block.markdown.indexOf('作者核心硬指令');
    const dynIdx = block.markdown.indexOf('当前场景与角色定向记忆');
    expect(dirIdx).toBeGreaterThanOrEqual(0);
    if (dynIdx >= 0) {
      expect(dirIdx).toBeLessThan(dynIdx);
    }
  });

  it('enforces R18 dual-track Fail-Closed isolation with zero cross-book leakage into all-ages projects', async () => {
    // 1. Direct global retain of adult_only memory is strictly forbidden
    expect(() =>
      retainHindsightMemory(
        projectA,
        {
          source: 'author_explicit',
          domain: 'prose_style',
          scope: 'global',
          ratingScope: 'adult_only',
          content: '成人轨私密描写偏好（严禁入全局库）。',
        },
        { globalDbPath },
      ),
    ).toThrow(HindsightDualTrackViolationError);

    // 2. Retain general + adult_only memories inside projectA
    const generalMem = retainHindsightMemory(
      projectA,
      {
        source: 'author_explicit',
        domain: 'global_habit',
        scope: 'project',
        ratingScope: 'general',
        canonicalKey: 'clean_action_verbs',
        content: '全龄通用习惯：武打段落多用短动词。',
      },
      { globalDbPath },
    );

    const adultMem = retainHindsightMemory(
      projectA,
      {
        source: 'author_explicit',
        domain: 'prose_style',
        scope: 'project',
        ratingScope: 'adult_only',
        canonicalKey: 'r18_sensory_detail',
        content: 'R18 专属密语描写偏好 TOKEN_SECRET_ADULT_TRACK。',
      },
      { globalDbPath },
    );

    reflectHindsightMentalModels(projectA);

    // 3. Promoting adult_only to global throws Fail-Closed
    expect(() =>
      promoteScopeAndReflect(
        projectA,
        { unitId: adultMem.unit.unitId, targetScope: 'global' },
        { globalDbPath },
      ),
    ).toThrow(HindsightDualTrackViolationError);

    // Promoting general memory to global succeeds
    const promoted = promoteScopeAndReflect(
      projectA,
      { unitId: generalMem.unit.unitId, targetScope: 'global' },
      { globalDbPath },
    );
    expect(promoted.promotedToGlobal).toBe(true);

    // 4. Inside projectA with effectiveAllowAdult=false: ZERO adult_only leakage
    const publicBlockA = await compileEffectiveAuthorOpinionsBlock({
      projectPath: projectA,
      globalDbPath,
      query: '密语',
      effectiveAllowAdult: false,
    });
    expect(publicBlockA.markdown).toContain('全龄通用习惯');
    expect(publicBlockA.markdown).not.toContain('TOKEN_SECRET_ADULT_TRACK');

    // Inside projectA with effectiveAllowAdult=true: adult_only is available
    const adultBlockA = await compileEffectiveAuthorOpinionsBlock({
      projectPath: projectA,
      globalDbPath,
      query: '密语',
      effectiveAllowAdult: true,
    });
    expect(adultBlockA.markdown).toContain('TOKEN_SECRET_ADULT_TRACK');

    // 5. Cross-book all-ages projectB sees promoted general global habit and ZERO adult_only content
    const publicBlockB = await compileEffectiveAuthorOpinionsBlock({
      projectPath: projectB,
      globalDbPath,
      query: '密语',
      effectiveAllowAdult: false,
    });
    expect(publicBlockB.markdown).toContain('全龄通用习惯');
    expect(publicBlockB.markdown).not.toContain('TOKEN_SECRET_ADULT_TRACK');
  });

  it('enforces 00000 showcase sandbox zero-create and zero-write Fail-Closed protection', async () => {
    const sandboxDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    mkdirSync(sandboxDir, { recursive: true });
    const sandboxDbPath = resolveProjectHindsightDbPath(sandboxDir);

    // Read path short-circuits with ZERO DB file creation
    const readBlock = await compileEffectiveAuthorOpinionsBlock({
      projectPath: sandboxDir,
      globalDbPath,
      query: '任何查询',
      effectiveAllowAdult: false,
    });
    expect(readBlock.sandboxShortCircuited).toBe(true);
    expect(readBlock.markdown).toBe('');
    expect(existsSync(sandboxDbPath)).toBe(false);

    // Write paths Fail-Closed with ShowcaseSandboxReadonlyError
    const assertBlocked = (fn: () => unknown) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(isShowcaseSandboxReadonlyError(caught)).toBe(true);
      expect((caught as Error)?.message).toBe(SHOWCASE_SANDBOX_READONLY_ERROR);
    };

    assertBlocked(() =>
      retainHindsightMemory(
        sandboxDir,
        {
          source: 'author_explicit',
          domain: 'prose_style',
          content: '绝不允许写入示范书',
        },
        { globalDbPath },
      ),
    );
    assertBlocked(() =>
      recordSelfRevisionLesson(sandboxDir, {
        defectKind: 'prose_style',
        patternSignature: 'sandbox_test',
        beforeExcerpt: 'a',
        afterExcerpt: 'b',
        counterfactualDelta: 0.5,
        verifiedImproved: true,
      }),
    );
    assertBlocked(() => reflectHindsightMentalModels(sandboxDir));
    assertBlocked(() => retractHindsightMemory(sandboxDir, { unitId: 'hsu_fake' }));
    assertBlocked(() => cleanProjectHindsightDatabase(sandboxDir));

    // Also verify bare '00000' projectId target
    assertBlocked(() =>
      retainHindsightMemory('00000', {
        source: 'author_explicit',
        domain: 'prose_style',
        content: '绝不允许写入 00000',
      }),
    );
    expect(existsSync(sandboxDbPath)).toBe(false);
  });

  it('releases all handles via closeAllDbs() / closeProjectSqliteDatabase() and cleans up safely on delete', () => {
    retainHindsightMemory(
      projectA,
      {
        source: 'author_explicit',
        domain: 'prose_style',
        scope: 'chapter',
        chapterId: 'ch-99',
        content: '第九十九章临时提示',
      },
      { globalDbPath },
    );
    retainHindsightMemory(
      projectA,
      {
        source: 'author_explicit',
        domain: 'global_habit',
        scope: 'global',
        content: '跨书通用文风原则',
      },
      { globalDbPath },
    );

    expect(isProjectHindsightDbOpen(projectA)).toBe(true);
    expect(isGlobalHindsightDbOpen(globalDbPath)).toBe(true);
    expect(listOpenHindsightDatabasePaths().length).toBeGreaterThanOrEqual(2);

    // Chapter cleanup deletes chapter-scoped Hindsight rows without touching project DB on projectB
    const chDeleted = cleanChapterDerivedStateInProjectSqlite(projectA, 'ch-99', []);
    expect(chDeleted).toBeGreaterThanOrEqual(1);
    expect(existsSync(resolveProjectHindsightDbPath(projectB))).toBe(false);
    expect(cleanChapterDerivedStateInProjectSqlite(projectB, 'ch-01', [])).toBe(0);
    expect(existsSync(resolveProjectHindsightDbPath(projectB))).toBe(false);

    // closeProjectSqliteDatabase cascades to close project Hindsight DB via close hook
    closeProjectSqliteDatabase(projectA);
    expect(isProjectHindsightDbOpen(projectA)).toBe(false);
    expect(isGlobalHindsightDbOpen(globalDbPath)).toBe(true);

    // Reopen projectA Hindsight DB then close everything via closeAllDbs()
    openProjectHindsightDb(projectA);
    expect(isProjectHindsightDbOpen(projectA)).toBe(true);
    closeAllDbs();
    expect(isProjectHindsightDbOpen(projectA)).toBe(false);
    expect(isGlobalHindsightDbOpen(globalDbPath)).toBe(false);
    expect(listOpenHindsightDatabasePaths()).toHaveLength(0);

    // Safe delete removes hindsight.sqlite + WAL/SHM cleanly
    openProjectHindsightDb(projectA);
    const cleanup = cleanProjectHindsightDatabase(projectA);
    expect(cleanup.closed).toBe(true);
    expect(cleanup.removedFiles.some((p) => p.endsWith('hindsight.sqlite'))).toBe(true);
    expect(existsSync(resolveProjectHindsightDbPath(projectA))).toBe(false);
  });

  it('enforces verifier P1/P2 hardening: retain tombstone/priority/unbounded-lock, adult/global self-evo guards, scope/demotion/chapter ghost scrubbing, dedup merge, and COPY_EXCLUDED_PATHS', async () => {
    // 1. Finding #2a: retainHindsightMemory enforces anti-relearn tombstones for non-author sources
    const lesson = recordSelfRevisionLesson(projectA, {
      defectKind: 'prose_style',
      patternSignature: 'cliche_ending_phrase',
      beforeExcerpt: '一切才刚刚开始。',
      afterExcerpt: '炉火灭了，门外传来马蹄声。',
      counterfactualDelta: 0.4,
      verifiedImproved: true,
    });
    retractHindsightMemory(projectA, { unitId: lesson.unit!.unitId });
    expect(() =>
      retainHindsightMemory(projectA, {
        source: 'self_revision_lesson',
        domain: 'prose_style',
        canonicalKey: 'self_evo:cliche_ending_phrase',
        patternSignature: 'cliche_ending_phrase',
        content: '试图绕过墓碑写回自检教训',
      }),
    ).toThrow(HindsightRetractedTombstoneError);

    // 2. Finding #2b: spoofed priority=200 on self_revision_lesson CANNOT supersede author_explicit (100)
    retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'prose_style',
      canonicalKey: 'sovereign_author_rule',
      content: '作者明确要求：允许使用短排比增强气势。',
    });
    expect(() =>
      retainHindsightMemory(projectA, {
        source: 'self_revision_lesson',
        domain: 'prose_style',
        canonicalKey: 'sovereign_author_rule',
        priority: 200,
        asDirective: true,
        content: 'AI 试图用高 priority 覆写作者规则。',
      }),
    ).toThrow(HindsightLockedConflictError);

    // Non-author directive priority is capped to source tier
    const cappedDir = retainHindsightMemory(projectA, {
      source: 'self_revision_lesson',
      domain: 'narrative_craft',
      canonicalKey: 'capped_priority_test',
      priority: 500,
      asDirective: true,
      content: '测试非作者指令优先级封顶。',
    });
    expect(cappedDir.directive?.priority).toBe(40);

    // 3. Finding #2c: >65 active units in same domain still catch older locked canonical_key conflict
    retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'world_canon',
      canonicalKey: 'ancient_locked_law',
      content: '世界铁律：灵脉不可逆转。',
      locked: true,
    });
    for (let i = 0; i < 65; i++) {
      retainHindsightMemory(projectA, {
        source: 'author_explicit',
        domain: 'world_canon',
        canonicalKey: `filler_canon_${i}`,
        content: `常规世界观补充条款编号_${i}。`,
      });
    }
    expect(() =>
      retainHindsightMemory(projectA, {
        source: 'author_explicit',
        domain: 'world_canon',
        canonicalKey: 'ancient_locked_law',
        content: '试图覆写 65 条之前的锁定世界铁律。',
      }),
    ).toThrow(HindsightLockedConflictError);

    // 4. Finding #3c: adult_only self-evolution blocked by locked general author rule AND by global locked rule
    retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'prose_style',
      ratingScope: 'general',
      canonicalKey: 'self_evo:general_locked_boundary',
      content: '全龄锁定的通用边界。',
      locked: true,
    });
    const adultBlocked = recordSelfRevisionLesson(projectA, {
      defectKind: 'prose_style',
      patternSignature: 'general_locked_boundary',
      ratingScope: 'adult_only',
      beforeExcerpt: '甲',
      afterExcerpt: '乙',
      counterfactualDelta: 0.4,
      verifiedImproved: true,
    });
    expect(adultBlocked.outcome).toBe('skipped_locked_conflict');

    // Global locked author directive blocks self-evolution in brand-new projectB without creating projectB DB
    retainHindsightMemory(
      projectA,
      {
        source: 'author_explicit',
        domain: 'global_habit',
        scope: 'global',
        canonicalKey: 'self_evo:global_author_lock',
        content: '跨书锁定作者偏好。',
        locked: true,
      },
      { globalDbPath },
    );
    const freshBookC = path.join(tmpRoot, 'book-gamma-global-lock');
    mkdirSync(freshBookC, { recursive: true });
    const blockedByGlobal = recordSelfRevisionLesson(
      freshBookC,
      {
        defectKind: 'prose_style',
        patternSignature: 'global_author_lock',
        beforeExcerpt: '旧',
        afterExcerpt: '新',
        counterfactualDelta: 0.5,
        verifiedImproved: true,
      },
      { globalDbPath },
    );
    expect(blockedByGlobal.outcome).toBe('skipped_locked_conflict');
    expect(existsSync(resolveProjectHindsightDbPath(freshBookC))).toBe(false);

    // 5. Finding #4a: restoreSupersededHindsightMemory respects scope isolation (ch-01 never displaces ch-02/project)
    const ch1First = retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'opening_hook',
      scope: 'chapter',
      chapterId: 'ch-01',
      canonicalKey: 'shared_hook_key',
      content: '第一章初版钩子',
    });
    retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'opening_hook',
      scope: 'chapter',
      chapterId: 'ch-01',
      canonicalKey: 'shared_hook_key',
      content: '第一章二版钩子',
    });
    const ch2Rule = retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'opening_hook',
      scope: 'chapter',
      chapterId: 'ch-02',
      canonicalKey: 'shared_hook_key',
      content: '第二章独立钩子（不可被第一章回滚误伤）',
    });
    restoreSupersededHindsightMemory(projectA, ch1First.unit.unitId);
    const dbA = openProjectHindsightDb(projectA);
    const ch2Status = (
      dbA
        .prepare('SELECT status FROM hs_memory_units WHERE unit_id = ?')
        .get(ch2Rule.unit.unitId) as {
        status: string;
      }
    ).status;
    expect(ch2Status).toBe('active');

    // 6. Finding #4b: retract restoreSupersededId rejects mismatched rating_scope
    const adultFirst = retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'prose_style',
      ratingScope: 'adult_only',
      canonicalKey: 'cross_track_restore_check',
      content: '成人初版',
    });
    retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'prose_style',
      ratingScope: 'adult_only',
      canonicalKey: 'cross_track_restore_check',
      content: '成人二版',
    });
    const generalTarget = retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'prose_style',
      ratingScope: 'general',
      canonicalKey: 'general_only_target',
      content: '全龄规则',
    });
    expect(() =>
      retractHindsightMemory(projectA, {
        unitId: generalTarget.unit.unitId,
        restoreSupersededId: adultFirst.unit.unitId,
      }),
    ).toThrow(/restore-rating-scope-mismatch/);

    // 7. Finding #4c & #11: promoteScopeAndReflect validates global lock BEFORE mutating projectDb,
    //    demotion scrubs global mirror + mental models, and recall deduplicates merged project+global lines
    const lockedGlobalUnit = retainHindsightMemory(
      projectA,
      {
        source: 'author_explicit',
        domain: 'prose_style',
        scope: 'global',
        canonicalKey: 'global_locked_clash',
        content: '全局锁定文风条款',
        locked: true,
      },
      { globalDbPath },
    );
    expect(lockedGlobalUnit.unit.scope).toBe('global');

    const localClash = retainHindsightMemory(
      projectA,
      {
        source: 'author_explicit',
        domain: 'prose_style',
        scope: 'project',
        canonicalKey: 'global_locked_clash',
        content: '本地尝试覆盖全局锁定条款',
      },
      { globalDbPath },
    );
    expect(() =>
      promoteScopeAndReflect(
        projectA,
        { unitId: localClash.unit.unitId, targetScope: 'global' },
        { globalDbPath },
      ),
    ).toThrow(HindsightLockedConflictError);
    // Project DB scope must remain 'project' (not half-mutated to 'global'!)
    const localScopeAfterFail = (
      dbA
        .prepare('SELECT scope FROM hs_memory_units WHERE unit_id = ?')
        .get(localClash.unit.unitId) as {
        scope: string;
      }
    ).scope;
    expect(localScopeAfterFail).toBe('project');

    // Promote clean unit -> verify ZERO duplicate bullet lines on recall merge (Finding #11)
    const promUnit = retainHindsightMemory(
      projectA,
      {
        source: 'author_explicit',
        domain: 'prose_style',
        scope: 'project',
        canonicalKey: 'unique_promoted_clause',
        content: '唯一跨书晋升条款_DEDUP_TOKEN',
      },
      { globalDbPath },
    );
    promoteScopeAndReflect(
      projectA,
      { unitId: promUnit.unit.unitId, targetScope: 'global' },
      { globalDbPath },
    );
    const mergedRecall = await recallHindsightMemories(
      projectA,
      { effectiveAllowAdult: false, includeGlobal: true },
      { globalDbPath },
    );
    const proseCharter = mergedRecall.mentalModels.find(
      (m) => m.modelKey === 'prose_charter' && m.ratingScope === 'general',
    );
    expect(proseCharter).toBeDefined();
    const matches = proseCharter!.markdown.match(/唯一跨书晋升条款_DEDUP_TOKEN/g) ?? [];
    expect(matches).toHaveLength(1);

    // Demote global -> project scrubs global mirror & global mental model (no cross-book ghost in projectB!)
    promoteScopeAndReflect(
      projectA,
      { unitId: promUnit.unit.unitId, targetScope: 'project' },
      { globalDbPath },
    );
    const bookBBlock = await compileEffectiveAuthorOpinionsBlock({
      projectPath: projectB,
      globalDbPath,
      effectiveAllowAdult: false,
    });
    expect(bookBBlock.markdown).not.toContain('唯一跨书晋升条款_DEDUP_TOKEN');

    // 8. Finding #5: chapter cleanup scrubs citing Mental Models (zero ghost clauses)
    retainHindsightMemory(projectA, {
      source: 'author_explicit',
      domain: 'opening_hook',
      scope: 'chapter',
      chapterId: 'ch-77',
      canonicalKey: 'ch77_ghost_check',
      content: '第七十七章专属幽灵检测条款_GHOST_77',
    });
    reflectHindsightMentalModels(projectA, { forceRebuild: true });
    const beforeDel = (
      dbA
        .prepare(
          "SELECT markdown FROM hs_mental_models WHERE model_key = 'narrative_craft_charter' AND rating_scope = 'general'",
        )
        .get() as { markdown: string }
    ).markdown;
    expect(beforeDel).toContain('GHOST_77');

    cleanChapterDerivedStateInProjectSqlite(projectA, 'ch-77', []);
    const afterDel = (
      dbA
        .prepare(
          "SELECT markdown FROM hs_mental_models WHERE model_key = 'narrative_craft_charter' AND rating_scope = 'general'",
        )
        .get() as { markdown: string }
    ).markdown;
    expect(afterDel).not.toContain('GHOST_77');

    // 9. Finding #12: duplicateProject COPY_EXCLUDED_PATHS excludes hindsight.sqlite + WAL/SHM
    expect(COPY_EXCLUDED_PATHS).toContain('.closure/hindsight.sqlite');
    expect(COPY_EXCLUDED_PATHS).toContain('.closure/hindsight.sqlite-wal');
    expect(COPY_EXCLUDED_PATHS).toContain('.closure/hindsight.sqlite-shm');
  });
});
