import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllDbs } from '../main/db/index';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
} from '../main/core/showcaseExecutionPolicy';
import { allowWritableProjectRoot, revokeWritableProjectRoot } from '../main/core/pathGuard';
import { subscribeToolEventsInternal, type ToolEvent } from '../main/core/toolNotify';
import { SecurityMiddlewareError } from '../main/security/securityAndScopeMiddleware';
import {
  HindsightDualTrackViolationError,
  HindsightLockedConflictError,
  resolveProjectHindsightDbPath,
} from '../main/runtime/hindsight';
import {
  autoRetainAuthorFeedbackTurn,
  detectAuthorCraftOpinionSignals,
  recordVerifiedChapterSelfEvolution,
  tryAutoRetainAuthorFeedbackForTurn,
} from '../main/runtime/hindsight/authorFeedbackAutoRetain';
import {
  handleRecordAuthorOpinionTool,
  queryHindsightSummaryForReadFacade,
} from '../main/ipc/toolHandlers/hindsightToolHandlers';
import {
  HINDSIGHT_IPC_CHANNELS,
  createHindsightMemoryIpcHandlers,
} from '../main/ipc/hindsightMemoryIpc';

function writeProjectTrackProfile(
  projectDir: string,
  profile: 'public_serialized' | 'adult_native_r18' | 'dual_track_hybrid',
): void {
  const closureDir = path.join(projectDir, '.closure');
  mkdirSync(closureDir, { recursive: true });
  writeFileSync(
    path.join(closureDir, 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }, null, 2),
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'project.yaml'),
    `meta:\n  name: TestBook\n  type: novel\n  version: 1\n`,
    'utf8',
  );
}

function makeMainFrameEvent(senderId = 101) {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as Electron.IpcMainInvokeEvent;
}

function makeSubframeEvent(senderId = 101) {
  const mainFrame = { isDestroyed: () => false };
  const childFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: childFrame,
  } as unknown as Electron.IpcMainInvokeEvent;
}

describe('Wave 19B-1 Lane 3: Guarded Hindsight IPC, Auto-Retain & Tool Handlers', () => {
  let tmpRoot: string;
  let allAgesBook: string;
  let adultBook: string;
  let secondBook: string;
  let sandboxBook: string;
  let globalDbPath: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w19b-hindsight-'));
    allowWritableProjectRoot(tmpRoot);
    allAgesBook = path.join(tmpRoot, 'book-all-ages');
    adultBook = path.join(tmpRoot, 'book-adult-r18');
    secondBook = path.join(tmpRoot, 'book-second');
    sandboxBook = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    mkdirSync(allAgesBook, { recursive: true });
    mkdirSync(adultBook, { recursive: true });
    mkdirSync(secondBook, { recursive: true });
    mkdirSync(sandboxBook, { recursive: true });
    writeProjectTrackProfile(allAgesBook, 'public_serialized');
    writeProjectTrackProfile(adultBook, 'adult_native_r18');
    writeProjectTrackProfile(secondBook, 'public_serialized');
    globalDbPath = path.join(tmpRoot, 'user-data', 'author-hindsight.sqlite');
  });

  afterEach(() => {
    closeAllDbs();
    revokeWritableProjectRoot(tmpRoot);
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows transient cleanup lock.
    }
  });

  it('detects durable author craft opinions while filtering one-off plot edits', () => {
    const psych = detectAuthorCraftOpinionSignals('以后不要写这么多心理剖析');
    expect(psych.length).toBe(1);
    expect(psych[0]!.domain).toBe('prose_style');
    expect(psych[0]!.scope).toBe('project');

    const purple = detectAuthorCraftOpinionSignals('这种紫散文太腻了，给我白描');
    expect(purple.length).toBe(1);
    expect(purple[0]!.domain).toBe('prose_style');
    expect(purple[0]!.positiveReplacement).toContain('白描');

    const voice = detectAuthorCraftOpinionSignals('主角说话要更冷一点，别总解释');
    expect(voice.length).toBe(1);
    expect(voice[0]!.domain).toBe('character_voice');
    expect(voice[0]!.entityRefs).toContain('protagonist');

    const combat = detectAuthorCraftOpinionSignals('以后打斗节奏再快点');
    expect(combat.length).toBe(1);
    expect(combat[0]!.domain).toBe('narrative_craft');
    expect(combat[0]!.craftCategory).toBe('pacing_rhythm');

    const filler = detectAuthorCraftOpinionSignals('不要老用微微/狠狠/顿时');
    expect(filler.length).toBe(1);
    expect(filler[0]!.domain).toBe('prose_style');

    const opening = detectAuthorCraftOpinionSignals('开篇别这么慢热');
    expect(opening.length).toBe(1);
    expect(opening[0]!.domain).toBe('opening_hook');
    expect(opening[0]!.craftCategory).toBe('opening_craft');

    const chapterLocal = detectAuthorCraftOpinionSignals('仅这一章不要写心理剖析', {
      chapterId: 'ch-0002',
    });
    expect(chapterLocal[0]!.scope).toBe('chapter');
    expect(chapterLocal[0]!.chapterId).toBe('ch-0002');

    const globalScope = detectAuthorCraftOpinionSignals('以后所有书都不要老用微微顿时');
    expect(globalScope[0]!.scope).toBe('global');

    // One-off plot instructions & plain questions must be filtered out completely
    expect(detectAuthorCraftOpinionSignals('把第三段张三改成李四')).toEqual([]);
    expect(detectAuthorCraftOpinionSignals('把这句里的苹果换成橘子')).toEqual([]);
    expect(detectAuthorCraftOpinionSignals('主角现在几岁？')).toEqual([]);
  });

  it('auto-retains author feedback into receipt pills, clamps adult_only global to project, and respects 00000 sandbox', () => {
    const emitted: Array<{ type: string; data: unknown }> = [];
    const pill = tryAutoRetainAuthorFeedbackForTurn({
      projectPath: allAgesBook,
      userMessage: '这种紫散文太腻了，给我白描',
      sessionId: 'sess-1',
      emitEvent: (ev) => emitted.push(ev),
    });
    expect(pill).not.toBeNull();
    expect(pill!.retainedCount).toBe(1);
    expect(pill!.retractable).toBe(true);
    expect(pill!.ratingScope).toBe('general');
    expect(pill!.pillLabel).toContain('已记住 1 条偏好');
    expect(emitted.some((e) => e.type === 'opinion_receipt')).toBe(true);

    // One-off plot edit creates NO receipt pill
    const ignored = autoRetainAuthorFeedbackTurn({
      projectPath: allAgesBook,
      userMessage: '把第三段张三改成李四',
      globalDbPath,
    });
    expect(ignored).toBeNull();

    // 00000 showcase sandbox: returns null and creates ZERO hindsight.sqlite
    const sandboxPill = autoRetainAuthorFeedbackTurn({
      projectPath: sandboxBook,
      userMessage: '以后不要写这么多心理剖析',
      globalDbPath,
    });
    expect(sandboxPill).toBeNull();
    expect(existsSync(resolveProjectHindsightDbPath(sandboxBook))).toBe(false);

    // Adult-only project requesting global scope MUST clamp safely to project adult_only (zero global leak!)
    const adultPill = autoRetainAuthorFeedbackTurn({
      projectPath: adultBook,
      userMessage: '以后所有书在亲密描写里都不要写这么多心理剖析，给我白描',
      ratingScopeOverride: 'adult_only',
      globalDbPath,
    });
    expect(adultPill).not.toBeNull();
    expect(adultPill!.ratingScope).toBe('adult_only');
    expect(adultPill!.scope).toBe('project');
    expect(adultPill!.clampedAdultFromGlobal).toBe(true);
    expect(existsSync(globalDbPath)).toBe(false);

    // All-ages project refuses adult_only override Fail-Closed
    const blockedAdultOnAllAges = autoRetainAuthorFeedbackTurn({
      projectPath: allAgesBook,
      userMessage: '以后不要写这么多心理剖析',
      ratingScopeOverride: 'adult_only',
      globalDbPath,
    });
    expect(blockedAdultOnAllAges).toBeNull();
  });

  it('enforces execution|auto permission gate, 00000 sandbox, dual-track, and pure-read facade in hindsightToolHandlers', async () => {
    // Pure-read query on fresh book MUST NOT create hindsight.sqlite
    const emptySummary = await queryHindsightSummaryForReadFacade(secondBook, {
      allowAdult: false,
      query: '白描',
      globalDbPath,
    });
    expect(emptySummary.hasHindsightData).toBe(false);
    expect(existsSync(resolveProjectHindsightDbPath(secondBook))).toBe(false);

    // Blocked in readonly / discussion / suggest
    for (const mode of ['readonly', 'discussion', 'suggest', undefined] as const) {
      expect(() =>
        handleRecordAuthorOpinionTool(
          allAgesBook,
          {
            action: 'retain',
            content: '以后不要写心理剖析',
            domain: 'prose_style',
            scope: 'project',
          },
          { permissionMode: mode, globalDbPath },
        ),
      ).toThrow(SecurityMiddlewareError);
    }

    // Blocked on 00000 sandbox even in execution mode
    expect(() =>
      handleRecordAuthorOpinionTool(
        sandboxBook,
        {
          action: 'retain',
          content: '以后不要写心理剖析',
          domain: 'prose_style',
          scope: 'project',
        },
        { permissionMode: 'execution', globalDbPath },
      ),
    ).toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

    // Allowed identically in `execution` and `auto`
    const execRetained = handleRecordAuthorOpinionTool(
      allAgesBook,
      {
        action: 'retain',
        content: '对话去解释化，多用动作替代心理说明',
        domain: 'character_voice',
        scope: 'project',
        canonicalKey: 'dialogue_no_explain',
      },
      { permissionMode: 'execution', globalDbPath },
    );
    expect(execRetained.ok).toBe(true);
    expect(execRetained.receiptPill.retractable).toBe(true);

    const autoPromoted = handleRecordAuthorOpinionTool(
      allAgesBook,
      { action: 'promote_scope', unitId: execRetained.receiptPill.unitId, targetScope: 'global' },
      { permissionMode: 'auto', globalDbPath },
    );
    expect(autoPromoted.ok).toBe(true);
    expect(autoPromoted.promoteResult?.promotedToGlobal).toBe(true);

    // Read facade sees promoted global rule from secondBook without creating secondBook's DB!
    const facadeSummary = await queryHindsightSummaryForReadFacade(secondBook, {
      allowAdult: false,
      query: '对话去解释化',
      globalDbPath,
    });
    expect(facadeSummary.hasHindsightData).toBe(true);
    expect(facadeSummary.compiledBlock.markdown).toContain('对话去解释化');
    expect(existsSync(resolveProjectHindsightDbPath(secondBook))).toBe(false);

    // Retract via tool handler scrubs rule
    const retracted = handleRecordAuthorOpinionTool(
      allAgesBook,
      { action: 'retract', unitId: execRetained.receiptPill.unitId, reason: 'author changed mind' },
      { permissionMode: 'execution', globalDbPath },
    );
    expect(retracted.ok).toBe(true);
    expect(retracted.retractResult?.retractedUnitIds).toContain(execRetained.receiptPill.unitId);
  });

  it('exercises all 8 guarded IPC handlers: list, retain, retract, promoteScope, toggleLock, restoreSuperseded, reflectNow, effectiveBlock + dual-track & subframe Fail-Closed', async () => {
    const handlers = createHindsightMemoryIpcHandlers({ globalDbPath });
    const mainEv = makeMainFrameEvent();
    const subEv = makeSubframeEvent();

    // Non-main subframe rejected Fail-Closed
    await expect(handlers.list({ projectPath: allAgesBook }, subEv)).rejects.toThrow(
      'native IPC: untrusted-frame',
    );
    await expect(
      handlers.retain({ projectPath: allAgesBook, content: '白描' }, subEv),
    ).rejects.toThrow('native IPC: untrusted-frame');

    // 00000 sandbox write rejected; read short-circuits safely
    await expect(
      handlers.retain({ projectPath: sandboxBook, content: '白描' }, mainEv),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    const sandboxList = await handlers.list({ projectPath: sandboxBook }, mainEv);
    expect(sandboxList.sandboxShortCircuited).toBe(true);
    expect(sandboxList.directives).toEqual([]);

    // Retain v1 then v2 with same canonicalKey -> v1 superseded
    const v1 = await handlers.retain(
      {
        projectPath: allAgesBook,
        content: '动作戏使用短句推进，忌讳堆砌长定语',
        domain: 'prose_style',
        scope: 'project',
        canonicalKey: 'action_sentence_cadence',
      },
      mainEv,
    );
    const v2 = await handlers.retain(
      {
        projectPath: allAgesBook,
        content: '动作戏长短句交错，慢镜定格留给关键一击',
        domain: 'prose_style',
        scope: 'project',
        canonicalKey: 'action_sentence_cadence',
      },
      mainEv,
    );
    expect(v2.result.supersededUnitIds).toContain(v1.result.unit.unitId);

    // toggleLock locks v2 and prevents non-overwrite replacement
    const locked = await handlers.toggleLock(
      { projectPath: allAgesBook, unitId: v2.result.unit.unitId, locked: true },
      mainEv,
    );
    expect(locked.locked).toBe(true);
    expect(locked.unit?.locked).toBe(true);
    await expect(
      handlers.retain(
        {
          projectPath: allAgesBook,
          content: '动作戏全用长句',
          domain: 'prose_style',
          scope: 'project',
          canonicalKey: 'action_sentence_cadence',
        },
        mainEv,
      ),
    ).rejects.toThrow(HindsightLockedConflictError);

    // Unlock then restoreSuperseded rolls timeline back to v1
    await handlers.toggleLock(
      { projectPath: allAgesBook, unitId: v2.result.unit.unitId, locked: false },
      mainEv,
    );
    const restored = await handlers.restoreSuperseded(
      { projectPath: allAgesBook, unitId: v1.result.unit.unitId },
      mainEv,
    );
    expect(restored.result.restoredUnit.unitId).toBe(v1.result.unit.unitId);
    expect(restored.result.restoredUnit.status).toBe('active');
    expect(restored.result.displacedUnitIds).toContain(v2.result.unit.unitId);

    // promoteScope general rule -> global, reflectNow, list, effectiveBlock
    const promoted = await handlers.promoteScope(
      { projectPath: allAgesBook, unitId: v1.result.unit.unitId, targetScope: 'global' },
      mainEv,
    );
    expect(promoted.result.promotedToGlobal).toBe(true);

    const reflected = await handlers.reflectNow(
      { projectPath: allAgesBook, forceRebuild: true },
      mainEv,
    );
    expect(reflected.ok).toBe(true);

    const listed = await handlers.list({ projectPath: allAgesBook }, mainEv);
    expect(listed.activeUnits.some((u) => u.unitId === v1.result.unit.unitId)).toBe(true);
    expect(listed.supersededUnits.some((u) => u.unitId === v2.result.unit.unitId)).toBe(true);
    expect(listed.timeline.length).toBeGreaterThanOrEqual(2);

    const block = await handlers.effectiveBlock(
      { projectPath: allAgesBook, query: '动作戏' },
      mainEv,
    );
    expect(block.markdown).toContain('动作戏使用短句推进');

    // Retract scrubs Mental Models completely (zero ghost clauses!)
    const retracted = await handlers.retract(
      { projectPath: allAgesBook, unitId: v1.result.unit.unitId, reason: 'scrub test' },
      mainEv,
    );
    expect(retracted.result.retractedUnitIds).toContain(v1.result.unit.unitId);
    const afterRetractBlock = await handlers.effectiveBlock(
      { projectPath: allAgesBook, query: '动作戏' },
      mainEv,
    );
    expect(afterRetractBlock.markdown).not.toContain('动作戏使用短句推进');

    // Dual-track isolation: adult_only retained on adultBook CANNOT promote to global
    const adultRetain = await handlers.retain(
      {
        projectPath: adultBook,
        content: 'R18亲密场景重氛围与感官留白，避免机械生理播报',
        domain: 'prose_style',
        scope: 'project',
        ratingScope: 'adult_only',
      },
      mainEv,
    );
    expect(adultRetain.result.unit.ratingScope).toBe('adult_only');
    await expect(
      handlers.promoteScope(
        { projectPath: adultBook, unitId: adultRetain.result.unit.unitId, targetScope: 'global' },
        mainEv,
      ),
    ).rejects.toThrow(HindsightDualTrackViolationError);

    // All-ages project rejects explicit adult_only retain AND hides adult rows if track downgrades to all_ages
    await expect(
      handlers.retain(
        {
          projectPath: allAgesBook,
          content: '仅成人轨偏好',
          domain: 'prose_style',
          ratingScope: 'adult_only',
        },
        mainEv,
      ),
    ).rejects.toThrow(HindsightDualTrackViolationError);

    // Flip adultBook profile to public_serialized -> adult_only memories vanish from list/effectiveBlock & mutations are blocked Fail-Closed!
    writeProjectTrackProfile(adultBook, 'public_serialized');
    const downgradedList = await handlers.list({ projectPath: adultBook }, mainEv);
    expect(downgradedList.effectiveAllowAdult).toBe(false);
    expect(downgradedList.activeUnits.some((u) => u.ratingScope === 'adult_only')).toBe(false);
    expect(downgradedList.mentalModels.some((m) => m.ratingScope === 'adult_only')).toBe(false);
    await expect(
      handlers.toggleLock(
        { projectPath: adultBook, unitId: adultRetain.result.unit.unitId, locked: true },
        mainEv,
      ),
    ).rejects.toThrow(HindsightDualTrackViolationError);
    await expect(
      handlers.retract({ projectPath: adultBook, unitId: adultRetain.result.unit.unitId }, mainEv),
    ).rejects.toThrow(HindsightDualTrackViolationError);

    expect(Object.values(HINDSIGHT_IPC_CHANNELS)).toHaveLength(8);
  });

  it('graduates verified chapter self-evolution 1 -> 2 -> 3 while honoring 00000 sandbox and tombstones', () => {
    const lessonBase = {
      defectKind: 'summary_ending',
      patternSignature: 'prose:summary_ending',
      beforeExcerpt: '他转身离去，心中明白这一战才刚刚开始，命运的齿轮已经悄然转动。',
      afterExcerpt: '他拉开门闩，廊下风把袖口吹得猎猎作响。',
      positiveReplacement: '删去段尾抽象总结，落回具体动作或画面留白',
      counterfactualDelta: {
        l1PenaltyDelta: 6.5,
        pairwiseOutcome: 'improved' as const,
        scoreDelta: 7.2,
        voicePreserved: true,
      },
      verifiedImproved: true,
      rationale: '去段尾升华说教',
    };

    // 00000 sandbox short-circuits with zero DB creation
    const sandboxEvo = recordVerifiedChapterSelfEvolution(sandboxBook, [lessonBase], {
      globalDbPath,
    });
    expect(sandboxEvo.sandboxShortCircuited).toBe(true);
    expect(sandboxEvo.recordedCount).toBe(0);
    expect(existsSync(resolveProjectHindsightDbPath(sandboxBook))).toBe(false);

    // Unverified / voice-regressed lesson is skipped
    const regressed = recordVerifiedChapterSelfEvolution(
      allAgesBook,
      [
        {
          ...lessonBase,
          counterfactualDelta: {
            l1PenaltyDelta: 2,
            pairwiseOutcome: 'regressed',
            scoreDelta: 1,
            voicePreserved: false,
          },
        },
      ],
      { chapterId: 'ch-0001', globalDbPath },
    );
    expect(regressed.skippedCount).toBe(1);
    expect(regressed.recordedCount).toBe(0);

    // Proof 1 -> recorded_experience
    const step1 = recordVerifiedChapterSelfEvolution(
      allAgesBook,
      [{ ...lessonBase, lessonId: 'l1' }],
      {
        chapterId: 'ch-0001',
        globalDbPath,
      },
    );
    expect(step1.outcomes[0]?.outcome).toBe('recorded_experience');
    expect(step1.outcomes[0]?.proofCount).toBe(1);

    // Proof 2 -> promoted_observation
    const step2 = recordVerifiedChapterSelfEvolution(
      allAgesBook,
      [{ ...lessonBase, lessonId: 'l2' }],
      {
        chapterId: 'ch-0002',
        globalDbPath,
      },
    );
    expect(step2.outcomes[0]?.outcome).toBe('promoted_observation');
    expect(step2.promotedObservationCount).toBe(1);
    expect(step2.outcomes[0]?.proofCount).toBe(2);

    // Proof 3 -> promoted_charter + rebuilds craft_evolution_ledger
    const step3 = recordVerifiedChapterSelfEvolution(
      allAgesBook,
      [{ ...lessonBase, lessonId: 'l3' }],
      {
        chapterId: 'ch-0003',
        globalDbPath,
      },
    );
    expect(step3.outcomes[0]?.outcome).toBe('promoted_charter');
    expect(step3.promotedCharterCount).toBe(1);
    expect(step3.rebuiltModels).toContain('craft_evolution_ledger');
  });

  it('broadcasts hindsight:changed via notifyUI on all Hindsight write paths (and never on read/sandbox/skipped)', async () => {
    const events: ToolEvent[] = [];
    const unsub = subscribeToolEventsInternal((ev) => events.push(ev));
    try {
      const handlers = createHindsightMemoryIpcHandlers({ globalDbPath });
      const mainEv = makeMainFrameEvent();
      const hindsightEvents = () => events.filter((e) => e.type === 'hindsight:changed');

      // Reads & sandbox emit ZERO hindsight:changed events
      await handlers.list({ projectPath: allAgesBook }, mainEv);
      await handlers.effectiveBlock({ projectPath: allAgesBook }, mainEv);
      await queryHindsightSummaryForReadFacade(allAgesBook, { allowAdult: false, globalDbPath });
      autoRetainAuthorFeedbackTurn({
        projectPath: sandboxBook,
        userMessage: '以后不要写心理剖析',
        globalDbPath,
      });
      expect(hindsightEvents()).toHaveLength(0);

      // 1. Auto-retain emits hindsight:changed
      autoRetainAuthorFeedbackTurn({
        projectPath: allAgesBook,
        userMessage: '这种紫散文太腻了，给我白描',
        globalDbPath,
      });
      expect(hindsightEvents()).toHaveLength(1);
      expect((hindsightEvents()[0] as { projectPath: string }).projectPath).toBe(allAgesBook);

      // 2. Tool writes (retain / promote_scope / retract) emit 3 events
      const toolRetain = handleRecordAuthorOpinionTool(
        allAgesBook,
        { action: 'retain', content: '对话克制留白', domain: 'character_voice', scope: 'project' },
        { permissionMode: 'execution', globalDbPath },
      );
      handleRecordAuthorOpinionTool(
        allAgesBook,
        { action: 'promote_scope', unitId: toolRetain.receiptPill.unitId, targetScope: 'global' },
        { permissionMode: 'auto', globalDbPath },
      );
      handleRecordAuthorOpinionTool(
        allAgesBook,
        { action: 'retract', unitId: toolRetain.receiptPill.unitId },
        { permissionMode: 'execution', globalDbPath },
      );
      expect(hindsightEvents()).toHaveLength(4);

      // 3. All 6 IPC write paths emit hindsight:changed (retain v1, retain v2, toggleLock, restoreSuperseded, promoteScope, reflectNow, retract)
      const r1 = await handlers.retain(
        { projectPath: allAgesBook, content: '短句打斗节奏', canonicalKey: 'notify_test_key' },
        mainEv,
      );
      const r2 = await handlers.retain(
        { projectPath: allAgesBook, content: '长短句交错打斗', canonicalKey: 'notify_test_key' },
        mainEv,
      );
      await handlers.toggleLock(
        { projectPath: allAgesBook, unitId: r2.result.unit.unitId, locked: false },
        mainEv,
      );
      await handlers.restoreSuperseded(
        { projectPath: allAgesBook, unitId: r1.result.unit.unitId },
        mainEv,
      );
      await handlers.promoteScope(
        { projectPath: allAgesBook, unitId: r1.result.unit.unitId, targetScope: 'global' },
        mainEv,
      );
      await handlers.reflectNow({ projectPath: allAgesBook, forceRebuild: true }, mainEv);
      await handlers.retract({ projectPath: allAgesBook, unitId: r1.result.unit.unitId }, mainEv);
      expect(hindsightEvents()).toHaveLength(11);

      // 4. Verified self-evolution emits hindsight:changed (skipped unverified does NOT)
      recordVerifiedChapterSelfEvolution(
        allAgesBook,
        [
          {
            defectKind: 'ai_cliche',
            patternSignature: 'prose:notify_skip',
            beforeExcerpt: 'a',
            afterExcerpt: 'b',
            counterfactualDelta: 0,
            verifiedImproved: false,
          },
        ],
        { globalDbPath },
      );
      expect(hindsightEvents()).toHaveLength(11);
      recordVerifiedChapterSelfEvolution(
        allAgesBook,
        [
          {
            defectKind: 'ai_cliche',
            patternSignature: 'prose:notify_ok',
            beforeExcerpt: '微微一笑',
            afterExcerpt: '唇角收紧',
            counterfactualDelta: 5,
            verifiedImproved: true,
          },
        ],
        { globalDbPath },
      );
      expect(hindsightEvents()).toHaveLength(12);
    } finally {
      unsub();
    }
  });

  it('enforces verifier Findings #6(a/b/c/d) & #7: dual_track_hybrid readContext clamp, restoreSupersededId guard, Fail-Closed facade, positiveReplacement R18 scan, and readonly auto-retain block', async () => {
    // Set up a dual_track_hybrid book using settings/writing-rules.json + settings/chapter-rule-overrides.json
    const hybridBook = path.join(tmpRoot, 'book-hybrid');
    mkdirSync(path.join(hybridBook, 'settings'), { recursive: true });
    writeFileSync(
      path.join(hybridBook, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
      'utf8',
    );
    writeFileSync(
      path.join(hybridBook, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        overrides: {
          'ch-public': { distributionMode: 'public_only' },
          'ch-r18': { distributionMode: 'internal_unlocked' },
        },
      }),
      'utf8',
    );
    writeFileSync(
      path.join(hybridBook, 'project.yaml'),
      'meta:\n  name: HybridBook\n  type: novel\n  version: 1\n',
      'utf8',
    );

    const publicRc = { target: { chapterId: 'ch-public' } };
    const adultRc = { target: { chapterId: 'ch-r18' } };

    // #6(a) + R1: All-ages session on dual_track_hybrid CANNOT self-escalate via params.chapterId OR context.chapterId='ch-r18'
    expect(() =>
      handleRecordAuthorOpinionTool(
        hybridBook,
        {
          action: 'retain',
          content: '成人私密氛围规则',
          scope: 'chapter',
          chapterId: 'ch-r18',
          ratingScope: 'adult_only',
        },
        { permissionMode: 'execution', readContext: publicRc, globalDbPath },
      ),
    ).toThrow(HindsightDualTrackViolationError);
    expect(() =>
      handleRecordAuthorOpinionTool(
        hybridBook,
        {
          action: 'retain',
          content: '成人私密氛围规则',
          scope: 'chapter',
          chapterId: 'ch-r18',
          ratingScope: 'adult_only',
        },
        { permissionMode: 'execution', readContext: publicRc, chapterId: 'ch-r18', globalDbPath },
      ),
    ).toThrow(HindsightDualTrackViolationError);

    // Adult session on ch-r18 CAN retain an adult_only rule
    const adultRetained = handleRecordAuthorOpinionTool(
      hybridBook,
      {
        action: 'retain',
        content: '成人私密氛围规则',
        scope: 'chapter',
        chapterId: 'ch-r18',
        ratingScope: 'adult_only',
      },
      { permissionMode: 'execution', readContext: adultRc, globalDbPath },
    );
    expect(adultRetained.receiptPill.ratingScope).toBe('adult_only');

    // #6(a) read facade: all-ages session passing chapterId='ch-r18' MUST stay clamped to effectiveAllowAdult=false
    const clampedFacade = await queryHindsightSummaryForReadFacade(hybridBook, {
      allowAdult: true,
      chapterId: 'ch-r18',
      readContext: publicRc,
      globalDbPath,
    });
    expect(clampedFacade.effectiveAllowAdult).toBe(false);
    expect(clampedFacade.compiledBlock.markdown).not.toContain('成人私密氛围规则');

    const adultFacade = await queryHindsightSummaryForReadFacade(hybridBook, {
      allowAdult: true,
      chapterId: 'ch-r18',
      readContext: adultRc,
      globalDbPath,
    });
    expect(adultFacade.effectiveAllowAdult).toBe(true);
    expect(adultFacade.compiledBlock.markdown).toContain('成人私密氛围规则');

    // #6(b): tool retract MUST block adult restoreSupersededId on an all-ages track
    const generalRetained = handleRecordAuthorOpinionTool(
      hybridBook,
      { action: 'retain', content: '全龄白描规则', scope: 'project' },
      { permissionMode: 'execution', readContext: publicRc, globalDbPath },
    );
    expect(() =>
      handleRecordAuthorOpinionTool(
        hybridBook,
        {
          action: 'retract',
          unitId: generalRetained.receiptPill.unitId,
          restoreSupersededId: adultRetained.receiptPill.unitId,
        },
        { permissionMode: 'execution', readContext: publicRc, globalDbPath },
      ),
    ).toThrow(HindsightDualTrackViolationError);

    // #6(c): Unconfigured bare directory MUST Fail-Close allowAdult to false (never Fail-Open)
    const bareDir = path.join(tmpRoot, 'book-bare-no-config');
    mkdirSync(bareDir, { recursive: true });
    const bareSummary = await queryHindsightSummaryForReadFacade(bareDir, {
      allowAdult: true,
      globalDbPath,
    });
    expect(bareSummary.effectiveAllowAdult).toBe(false);
    expect(existsSync(resolveProjectHindsightDbPath(bareDir))).toBe(false);

    // #6(d): R18 text in positiveReplacement MUST be caught on all-ages & global in BOTH IPC & tool handler
    const handlers = createHindsightMemoryIpcHandlers({ globalDbPath });
    const mainEv = makeMainFrameEvent();
    await expect(
      handlers.retain(
        {
          projectPath: allAgesBook,
          content: '保持细腻描写',
          positiveReplacement: '改用 R18 NSFW 露骨描写',
          scope: 'project',
        },
        mainEv,
      ),
    ).rejects.toThrow(HindsightDualTrackViolationError);
    await expect(
      handlers.retain(
        {
          projectPath: adultBook,
          content: '保持细腻描写',
          positiveReplacement: '改用 R18 NSFW 露骨描写',
          scope: 'global',
        },
        mainEv,
      ),
    ).rejects.toThrow(HindsightDualTrackViolationError);
    expect(() =>
      handleRecordAuthorOpinionTool(
        allAgesBook,
        {
          action: 'retain',
          content: '保持细腻描写',
          positiveReplacement: '改用 R18 NSFW 露骨描写',
          scope: 'project',
        },
        { permissionMode: 'execution', globalDbPath },
      ),
    ).toThrow(HindsightDualTrackViolationError);

    // #7: readonly permissionMode MUST skip auto-retain completely (zero DB creation, zero events)
    const readonlyBook = path.join(tmpRoot, 'book-readonly-check');
    mkdirSync(readonlyBook, { recursive: true });
    writeProjectTrackProfile(readonlyBook, 'public_serialized');
    const emitted: Array<{ type: string; data: unknown }> = [];
    const roTurn = tryAutoRetainAuthorFeedbackForTurn({
      projectPath: readonlyBook,
      userMessage: '以后不要写这么多心理剖析，给我白描',
      sessionId: 'sess-ro',
      permissionMode: 'readonly',
      emitEvent: (ev) => emitted.push(ev),
    });
    expect(roTurn).toBeNull();
    expect(emitted).toHaveLength(0);
    expect(existsSync(resolveProjectHindsightDbPath(readonlyBook))).toBe(false);

    const roDirect = autoRetainAuthorFeedbackTurn({
      projectPath: readonlyBook,
      userMessage: '这种紫散文太腻了，给我白描',
      permissionMode: 'readonly',
      globalDbPath,
    });
    expect(roDirect).toBeNull();
    expect(existsSync(resolveProjectHindsightDbPath(readonlyBook))).toBe(false);
  });

  it('blocks session-control commands, short replies, questions, one-off requests, bare topic nouns, and pasted prose without overwriting existing canonicalKey preferences', async () => {
    const noiseInputs = [
      // Session control / continuation / chat-level dialogue
      '继续上一轮对话',
      '继续对话',
      '继续',
      '接着说',
      '接着写',
      '继续上一轮',
      '上一轮对话没说完',
      '新开对话',
      '结束对话',
      '重新生成',
      '重来',
      '跳过',
      '暂停',
      '取消',
      '好的，继续上一轮对话',
      '不要继续上一轮对话了，重新开始',
      '别继续上一轮对话了，直接讲主角的台词',
      '不要继续上一轮对话了，聊聊主角人设',
      '上一轮对话太拖沓了',
      // Short confirmations & option/number replies
      '好的',
      '好',
      '可以',
      '行',
      '同意',
      '没问题',
      '就这么做',
      '3',
      '3 吧',
      'A',
      '选A',
      '方向A',
      '方向 C',
      '方案2',
      '4+2',
      '好的，按方案2来',
      '好的，就按路线 3 起名',
      // Slash commands & @skill invocations
      '/compact',
      '/plan 检查开头节奏',
      '@skill 帮我看看人设',
      // Pure questions (with and without question marks, including 改用/换成)
      '开头是不是太慢',
      '这段对话怎么样',
      '有没有什么事件可以放进去',
      '这里要不要改用白描？',
      '这里要不要换成第一人称',
      '节奏会不会太拖沓呢',
      // One-off analysis / query / local edit requests
      '帮我分析这段对话',
      '看看这段人设',
      '把这段对话删掉',
      '梳理一下伏笔',
      '把这一段对话改成动作描写',
      '这里改用第一人称',
      '这一段对话改得口语一点',
      '把这一句里的微微去掉',
      // Bare craft topic nouns without preference polarity
      '关于对话和人设的设定笔记',
      '这里有一点留白',
      '第三人称视角的说明',
      // Pasted novel prose with 微微/顿时/说话 & quoted character speech (including short <60 char named-character excerpts)
      '他微微一怔，顿时愣在原地，忘了说话。',
      '我微微皱眉，顿时停住了脚步。',
      '林澈微微皱眉：“不要说话。”',
      '林澈微微一怔，顿时沉默了，半晌才说“不要走”。',
      [
        '窗外下着细雨，他微微皱眉，顿时觉得气氛不对。',
        '林澈冷声道：“记住，以后别跟我说话，声音太啰嗦了。”',
        '她没有抬头，只是轻轻放下茶杯，留下一片沉默的留白。',
      ].join('\n'),
    ];

    for (const input of noiseInputs) {
      expect(detectAuthorCraftOpinionSignals(input), `expected [] for: ${input}`).toEqual([]);
    }

    // ReDoS regression guard: repeated confirmation/session tokens must resolve in linear time (<50ms)
    for (const stressInput of [
      `${'好的，'.repeat(40)}写下一章`,
      `${'继续，'.repeat(40)}写下一章`,
    ]) {
      const startMs = performance.now();
      expect(detectAuthorCraftOpinionSignals(stressInput)).toEqual([]);
      expect(performance.now() - startMs).toBeLessThan(50);
    }

    // True craft preferences must still be captured accurately
    const dialoguePref = detectAuthorCraftOpinionSignals('对话太书面了，口语一点');
    expect(dialoguePref).toHaveLength(1);
    expect(dialoguePref[0]!.domain).toBe('character_voice');
    expect(dialoguePref[0]!.canonicalKey).toBe(
      'author_pref:character_voice:character_voice_dialogue',
    );

    const fillerPref = detectAuthorCraftOpinionSignals('以后少用微微和顿时');
    expect(fillerPref).toHaveLength(1);
    expect(fillerPref[0]!.domain).toBe('prose_style');
    expect(fillerPref[0]!.matchedRule).toBe('banned_filler_words');

    const quotedFillerPref = detectAuthorCraftOpinionSignals('不要老用“微微”和“顿时”');
    expect(quotedFillerPref).toHaveLength(1);
    expect(quotedFillerPref[0]!.domain).toBe('prose_style');
    expect(quotedFillerPref[0]!.matchedRule).toBe('banned_filler_words');

    const negatedSessionThenPref = detectAuthorCraftOpinionSignals(
      '别继续上一轮对话了，以后主角说话别太油腻',
    );
    expect(negatedSessionThenPref).toHaveLength(1);
    expect(negatedSessionThenPref[0]!.domain).toBe('character_voice');

    const povKeepPref = detectAuthorCraftOpinionSignals('第一人称更有代入感，保持这种视角');
    expect(povKeepPref).toHaveLength(1);
    expect(povKeepPref[0]!.domain).toBe('narrative_craft');

    const greasyPref = detectAuthorCraftOpinionSignals('人物说话别太油腻');
    expect(greasyPref).toHaveLength(1);
    expect(greasyPref[0]!.domain).toBe('character_voice');

    const pacingPref = detectAuthorCraftOpinionSignals('节奏太慢了，紧凑点');
    expect(pacingPref).toHaveLength(1);
    expect(pacingPref[0]!.domain).toBe('narrative_craft');
    expect(pacingPref[0]!.craftCategory).toBe('pacing_rhythm');

    // Local span clause WITH explicit strong durable signal still captures
    const durableLocal = detectAuthorCraftOpinionSignals('这一段对话太啰嗦，以后都不要这样写');
    expect(durableLocal).toHaveLength(1);
    expect(durableLocal[0]!.domain).toBe('character_voice');

    // Mixed turn: session control clause skipped while real preference clause is retained
    const mixed = detectAuthorCraftOpinionSignals('好的，继续上一轮对话。另外人物说话别太油腻。');
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.domain).toBe('character_voice');
    expect(mixed[0]!.content).toBe('另外人物说话别太油腻');

    // Non-question, non-local style switch still captures
    const povSwitch = detectAuthorCraftOpinionSignals('视角改用第三人称限知');
    expect(povSwitch).toHaveLength(1);
    expect(povSwitch[0]!.domain).toBe('narrative_craft');

    // End-to-end overwrite protection: real author_pref:character_voice:character_voice_dialogue
    // MUST NOT be overwritten or superseded by "继续上一轮对话" or other noise turns
    const initialReceipt = autoRetainAuthorFeedbackTurn({
      projectPath: allAgesBook,
      userMessage: '对话太书面了，口语一点',
      sessionId: 'sess-pref-real',
      globalDbPath,
    });
    expect(initialReceipt).not.toBeNull();
    expect(initialReceipt!.retainedCount).toBe(1);

    const initialFillerReceipt = autoRetainAuthorFeedbackTurn({
      projectPath: allAgesBook,
      userMessage: '以后少用微微和顿时',
      sessionId: 'sess-pref-filler',
      globalDbPath,
    });
    expect(initialFillerReceipt).not.toBeNull();

    for (const noiseTurn of [
      '继续上一轮对话',
      '继续对话',
      '别继续上一轮对话了，直接讲主角的台词',
      '不要继续上一轮对话了，聊聊主角人设',
      '帮我分析这段对话',
      '把这段对话删掉',
      '这段对话怎么样',
      '他微微皱眉，顿时不想说话了。',
      '林澈微微皱眉：“不要说话。”',
      '林澈微微一怔，顿时沉默了，半晌才说“不要走”。',
    ]) {
      const noReceipt = autoRetainAuthorFeedbackTurn({
        projectPath: allAgesBook,
        userMessage: noiseTurn,
        sessionId: 'sess-pref-noise',
        globalDbPath,
      });
      expect(noReceipt, `expected null receipt for: ${noiseTurn}`).toBeNull();
    }

    const handlers = createHindsightMemoryIpcHandlers({ globalDbPath });
    const listed = await handlers.list({ projectPath: allAgesBook }, makeMainFrameEvent());
    const voiceUnits = listed.activeUnits.filter(
      (u) => u.canonicalKey === 'author_pref:character_voice:character_voice_dialogue',
    );
    expect(voiceUnits).toHaveLength(1);
    expect(voiceUnits[0]!.content).toBe('对话太书面了，口语一点');
    const fillerUnits = listed.activeUnits.filter(
      (u) => u.canonicalKey === 'author_pref:prose_style:banned_filler_words',
    );
    expect(fillerUnits).toHaveLength(1);
    expect(fillerUnits[0]!.content).toBe('以后少用微微和顿时');
    expect(listed.supersededUnits).toHaveLength(0);
  });
});
