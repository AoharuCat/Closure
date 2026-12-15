import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildNativeReadContext,
  createDefaultWritingRulesConfig,
  type ChapterAcceptArtifact,
  type NativeDialoguePorts,
  type NativeReadContext,
  type PiNativeEnhancedGoalRestorer,
  type PiNativeOperationRef,
  type PiNativeTurnEvent,
  type RevisionIntent,
  type SlotAssignment,
  type SourceRef,
} from '@closure/shared-contracts';
import {
  compileEnhancedRequirements,
  createDeterministicEnhancedValidator,
  createEnhancedCandidate,
  createEnhancedGenerationEngine,
  createEnhancedValidator,
  enhancedRequirementBinding,
  type EnhancedData,
  type EnhancedEvaluationInput,
  type EnhancedGenerationHost,
  type EnhancedRequirementIR,
  type EnhancedScope,
  type EnhancedSolverAdapter,
} from '../src/runtime/enhancedGeneration';
import { enhancedHash } from '../src/runtime/enhancedGeneration/value';
import {
  applyChapterSelectionReplacement,
  assertChapterSelectionOuterBytesUnchanged,
  augmentChapterEnhancedMaterials,
  buildChapterEnhancedContextMaterial,
  createNativeChapterEnhancedConsumer,
  NATIVE_CHAPTER_ENHANCED_FIELDS,
  NATIVE_CHAPTER_SELECTION_REVISE_FIELDS,
  resolveChapterSelectionReviseSpec,
} from '../src/nodes/native-chapter-enhanced';
import { NATIVE_CHAPTER_SOURCE_BASIS } from '../src/nodes/native-chapter-operation';
import { WRITER_READONLY_TOOL_IDS } from '../src/nodes/writer-node';
import { createWorkflowRuntime, projectToolSpecForNative } from '../src/runtime/workflow';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import { CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY } from '../src/tool/chain-consultation-tools';
import { resolveBatchEnhancedSafetyFallback } from '../src/tool/batch-tools';
import { closeDb } from '../src/agent/persistence';
import { evictSession } from '../src/agent/session';
import { registry } from '../src/tool/registry';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];
const sessionsToEvict: string[] = [];

afterEach(() => {
  setTaskSlotResolver(undefined);
  registry.__clearForTest();
  while (sessionsToEvict.length) evictSession(sessionsToEvict.pop()!);
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    closeDb(dir);
    rmBestEffort(dir);
  }
});

const makeScope = (requestId = 'req-w12', controller = new AbortController()): EnhancedScope => ({
  operationId: 'op-w12',
  requestId,
  signal: controller.signal,
});

function qualifiedBoundedReadContext(
  projectPath: string,
  sessionId: string,
  originalRequestId: string,
  episodeId: string,
): NativeReadContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
    projectPath,
    sessionId,
    workId: 'w-w12',
    originalRequestId,
    targetEpisodeId: episodeId,
    episodeOutlines: [{ id: episodeId, index: 0 }],
    novelChapters: [{ id: episodeId, sort_order: 0 }],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q-1', answerEntryId: 'a-1' },
    hash: (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex'),
  });
  if (!built.ok) throw new Error(built.reason);
  return built.context;
}

const emptySourceBasis = () => ({
  version: 1 as const,
  project: { meta: { theme: 'wave12-fixture' } },
  style: { state: 'absent' as const },
  world: { state: 'absent' as const },
  priorChapters: [],
});

async function writeData(adapter: EnhancedSolverAdapter, data: EnhancedData) {
  const read = await adapter.executeTool('tvd_read_data', {});
  if (!read.ok) throw new Error(read.code);
  return adapter.executeTool('tvd_write_data', {
    expectedRevision: (read.value as { revision: number }).revision,
    data,
  });
}

describe('Wave 12 [P0 B-02]: createDeterministicEnhancedValidator fail-closed against blind TVD', () => {
  it('refuses empty materials and refuses implicit 1-char pass-through baseline', () => {
    expect(() =>
      createDeterministicEnhancedValidator({
        sources: [{ id: 'req-1', revision: 'r1', hash: 'h1', kind: 'requirements' }],
        fields: [{ name: 'content', type: 'string' }],
      }),
    ).toThrow(/materials-empty/);

    expect(() =>
      createDeterministicEnhancedValidator({
        sources: [{ id: 'mat-1', revision: 'r1', hash: 'h1', kind: 'material' }],
        fields: [{ name: 'content', type: 'string' }],
        minContentCodepoints: 1,
      }),
    ).toThrow(/explicit-min-codepoints-or-assertions-required/);

    expect(() =>
      createDeterministicEnhancedValidator({
        sources: [{ id: 'mat-1', revision: 'r1', hash: 'h1', kind: 'material' }],
        fields: [{ name: 'content', type: 'string' }],
      }),
    ).toThrow(/explicit-min-codepoints-or-assertions-required/);
  });

  it('exposes real materials and enforces explicit codepoint baseline + safety refusal check', async () => {
    const validator = createDeterministicEnhancedValidator({
      sources: [
        { id: 'req-1', revision: 'r1', hash: 'h-req', kind: 'requirements' },
        { id: 'mat-project', revision: 'r2', hash: 'h-mat', kind: 'material' },
      ],
      fields: [{ name: 'content', type: 'string' }],
      minContentCodepoints: 12,
      checkSafetyRefusal: (text) => /PROHIBITED_CONTENT|我无法协助/i.test(text),
    });

    expect(validator.materials).toEqual([{ id: 'mat-project', revision: 'r2', hash: 'h-mat' }]);

    const tooShort = await validator.validate(
      makeScope(),
      createEnhancedCandidate({ content: '短' }),
      true,
    );
    expect(tooShort.completed).toBe(false);

    const refused = await validator.validate(
      makeScope(),
      createEnhancedCandidate({ content: '抱歉，我无法协助生成该内容 PROHIBITED_CONTENT' }),
      true,
    );
    expect(refused.completed).toBe(false);

    const valid = await validator.validate(
      makeScope(),
      createEnhancedCandidate({ content: '夜雨落入青石长廊，灯影在门扉边摇曳不停。' }),
      true,
    );
    expect(valid.completed).toBe(true);
  });
});

describe('Wave 12 [P0 B-10]: engine rejectedHashes Set + true no-progress circuit breaker', () => {
  function makeExactValidator(expected = 'GOOD') {
    const source = { id: 'orig', revision: '1', hash: 'h-orig' };
    const anchor = { ...source, locator: 'root' };
    const ir: EnhancedRequirementIR = {
      version: 'closure-requirements/1',
      revision: 'ir1',
      sources: [source],
      requirements: [{ id: 'r1', interpretation: 'structured', anchors: [anchor] }],
      fields: [{ name: 'answer', type: 'string' }],
      assertions: [
        {
          id: 'a1',
          requirementIds: ['r1'],
          anchors: [anchor],
          predicate: { kind: 'equals', path: ['answer'], value: expected },
        },
      ],
      expression: { op: 'assertion', id: 'a1' },
      materials: [{ id: 'm1', revision: '1', hash: 'h-m1' }],
    };
    const compiled = compileEnhancedRequirements(ir, {
      ...enhancedRequirementBinding(ir),
      accepted: true,
      revision: 'f1',
    });
    if (!compiled.ok) throw new Error(compiled.reason.detail);
    const evaluateGoal = vi.fn(async (i: EnhancedEvaluationInput) => ({
      completed: i.candidate.data.answer === expected,
      binding: i.binding,
    }));
    return {
      evaluateGoal,
      validator: createEnhancedValidator(compiled.program, {
        inputs: {
          revision: 'i1',
          qualificationRef: 'q-in',
          evaluate: async (i) => ({ completed: true, binding: i.binding }),
        },
        goal: { revision: 'g1', qualificationRef: 'q-goal', evaluate: evaluateGoal },
      }),
    };
  }

  it('prevents A->B->A oscillation via rejectedHashes Set and halts with no-progress + checkpoint-safe resume', async () => {
    const { validator } = makeExactValidator('GOOD');
    const sequence = ['A', 'B', 'A', 'B', 'A', 'B'];
    let idx = 0;
    const host: EnhancedGenerationHost<{ ok: true }> = {
      gate: vi.fn(async () => ({ allowed: true as const })),
      normal: vi.fn(async () => ({ kind: 'failed' as const })),
      solve: vi.fn(async (adapter) => {
        const val = sequence[idx++] ?? 'A';
        await writeData(adapter, { answer: val });
      }),
      readMaterial: vi.fn(async (i) => ({ material: i.material, start: 0, end: 0, text: '' })),
      publish: vi.fn(async () => ({ ok: true as const })),
    };

    const engine = createEnhancedGenerationEngine({
      scope: makeScope('osc'),
      validator,
      host,
      maxConsecutiveNoProgressRounds: 2,
      maxSolverRounds: 10,
    });

    const halted = await engine.run(30);
    expect(halted.completed).toBe(false);
    expect(halted.phase).toBe('blocked');
    expect(halted.reason).toMatchObject({ kind: 'no-progress' });
    expect((halted.reason as { reason?: string }).reason).toContain(
      'solver-repeated-rejected-candidate',
    );
    expect(host.publish).not.toHaveBeenCalled();

    // Checkpoint stays strictly compatible with readEnhancedEngineCheckpoint and resumes cleanly!
    const saved = JSON.parse(JSON.stringify(engine.checkpoint()));
    const restored = createEnhancedGenerationEngine({
      scope: makeScope('osc'),
      validator,
      host: {
        ...host,
        solve: vi.fn(async (adapter) => {
          await writeData(adapter, { answer: 'GOOD' });
        }),
      },
      restore: saved,
      maxConsecutiveNoProgressRounds: 2,
      maxSolverRounds: 10,
    });
    expect(restored.resume()).toBe(true);
    const done = await restored.run(10);
    expect(done.completed).toBe(true);
  });

  it('halts with no-progress when maxSolverRounds is exceeded even with distinct bad candidates', async () => {
    const { validator } = makeExactValidator('GOOD');
    let counter = 0;
    const engine = createEnhancedGenerationEngine({
      scope: makeScope('max-rounds'),
      validator,
      host: {
        gate: async () => ({ allowed: true as const }),
        normal: async () => ({ kind: 'failed' as const }),
        solve: async (adapter) => {
          counter += 1;
          await writeData(adapter, { answer: `bad-${counter}` });
        },
        readMaterial: async (i) => ({ material: i.material, start: 0, end: 0, text: '' }),
        publish: async () => ({ ok: true }),
      },
      maxSolverRounds: 3,
      maxConsecutiveNoProgressRounds: 10,
    });

    const halted = await engine.run(30);
    expect(halted.completed).toBe(false);
    expect(halted.phase).toBe('blocked');
    expect(halted.reason).toEqual({ kind: 'no-progress', reason: 'max-solver-rounds-exceeded:3' });
    expect(counter).toBe(3);
  });
});

describe('Wave 12 [P1 Wave 7-9B + WritingRules + P2 Selection Revise]', () => {
  it('activates projectWritingRulesForTvd & resolveAdultModelRoutingHint and projects sanitized Wave 7-9B context into materials', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w12-ctx-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' });
    rules.cameraDiscipline.grounding.rigidBodyKinematicsLock = true;
    writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf8',
    );

    const artifacts: Record<string, unknown> = {
      chapter_brief_input: { episodeId: 'ep-9' },
      chapter_importance: {
        tier: 'S',
        score: 92,
        reasons: ['高潮对决', '黄金章'],
        autoTriggered: true,
      },
      asset_cards: [{ id: 'c1', name: '沈砚', authorLock: true, core_identity: '绝不背叛师门' }],
      chapter_brief: {
        goal: '在雨夜钟楼完成真相揭晓与立场反转',
        plotPoints: [{ summary: '钟楼钟声响起前找到密信' }],
        promiseTasks: [{ action: 'payoff', title: '旧玉佩来历' }],
        preloadedSections: {
          curves: 'PlotRuler: 紧张度 85/100',
          episodeAnchors: '本单元第5拍：危机临界',
        },
        spatialTacticalPacket: { location: '青石钟楼三层', exits: ['北侧窄梯'] },
        mustHide: ['禁止提前暴露地下密室坐标（未探索迷雾）'],
        undercurrentCollisions: [{ title: '旧怨暗涌', summary: '双方各怀试探' }],
        sceneAgendaSubtexts: [{ character: '沈砚', subtext: '表面求和实则拖延时间' }],
        worldSimulationSheet: {
          actorAgendaClocks: [{ actorId: 'c1', goal: '夺回兵符', status: '3/4' }],
        },
      },
      canonical_visual_evidence: {
        entries: [{ subjectName: '沈砚', summary: '玄色暗纹长衫，左腕银扣' }],
      },
      creative_preferences: { workingStyle: 'deep_architect' },
    };

    const projected = buildChapterEnhancedContextMaterial({
      projectPath: dir,
      chapterId: 'ch-9',
      artifacts,
      currentWriterModelId: 'claude-sonnet-4-20250514',
    });

    expect(projected.writingRulesTvd?.latchMode).toBe('auto_on_if_unset');
    expect(projected.writingRulesTvd?.styleAssertions).toContain(
      'kinematics:four_hands_and_posture_locked',
    );
    expect(projected.adultModelRoutingHint?.requiresLowRefusalModel).toBe(true);
    expect(projected.adultModelRoutingHint?.warningTag).toBe('HIGH_REFUSAL_COMMERCIAL_MODEL_RISK');
    expect(projected.text).toContain('[WritingRulesCraftAssertions]');
    expect(projected.text).toContain('[ChapterImportance] tier=S score=92');
    expect(projected.text).toContain('[AuthorLocks]');
    expect(projected.text).toContain('沈砚: 绝不背叛师门');
    expect(projected.text).toContain('[PlotV3]');
    expect(projected.text).toContain('[AtlasTacticalAndFog]');
    expect(projected.text).toContain('禁止提前暴露地下密室坐标');
    expect(projected.text).toContain('[Wave9AUndercurrents]');
    expect(projected.text).toContain('[WorkingStyle]');
    // Zero sensitive rating labels leaked into TVD structured material!
    expect(projected.text).not.toMatch(/R18|S4|色情|情色|裸露/iu);

    const fakeSource: SourceRef = {
      work: { namespace: 'project', registryId: 'reg-1', projectPath: dir },
      domain: 'project-document',
      sourceId: 'project.yaml',
      clock: 'project-document-version',
      revision: '1',
      contentHash: 'raw-sha',
      locator: { kind: 'project-document', key: 'project.yaml' },
    };
    const rawProjectYaml = 'meta:\n  title: Test\n';
    const augmented = augmentChapterEnhancedMaterials(
      [{ source: fakeSource, text: rawProjectYaml }],
      projected,
    );
    expect(augmented.augmentations).toHaveLength(1);
    expect(augmented.materials[0]!.text).toContain('[AtlasTacticalAndFog]');

    // Tamper check on readMaterial: raw file unchanged passes; raw file changed fails closed!
    const op: PiNativeOperationRef = { projectPath: dir, sessionId: 's1', originalRequestId: 'r1' };
    let diskRaw = rawProjectYaml;
    const consumer = createNativeChapterEnhancedConsumer({
      input: {
        ref: { operation: op, goalKey: 'chapter:1' },
        family: 'write',
        role: 'writer-draft',
        fields: NATIVE_CHAPTER_ENHANCED_FIELDS,
        materials: augmented.materials,
        abort: new AbortController().signal,
        validateSource: async () => {},
      },
      chapterId: 'ch-9',
      publicationTarget: () => ({ chapterId: 'ch-9', runId: 'run-9' }),
      materialAugmentations: augmented.augmentations,
      normal: async () => undefined,
      operation: () => op,
      executeTool: async () => ({ output: '' }),
      readMaterial: async (source) => ({ source, text: diskRaw, complete: true }),
      publish: async () => ({}),
      validatePublished: async () => true,
      reconcilePublication: async () => ({ status: 'unknown' }),
    });

    const readOk = await consumer.readMaterial!(fakeSource);
    expect(readOk.text).toBe(augmented.materials[0]!.text);

    diskRaw = 'meta:\n  title: Tampered\n';
    await expect(consumer.readMaterial!(fakeSource)).rejects.toThrow(
      'native-chapter-enhanced-material-changed',
    );
  });

  it('enforces selection-level { replacement } revise with 0-byte outer mutation assertion', async () => {
    const baseContent =
      '第一段保持原封不动。\n需要精修的目标句子在这里。\n第三段同样严禁变动任何字节。';
    const targetQuote = '需要精修的目标句子在这里。';
    const start = baseContent.indexOf(targetQuote);
    const intent: RevisionIntent = {
      change: { summary: '强化动作画面感' },
      lockedItems: [],
      rationale: { source: 'user-directive', note: '选区精修' },
      provenance: { rawUserInstruction: '改这一句', compilerNote: '局部改写' },
      scope: {
        anchor: {
          quote: targetQuote,
          prefix: '第一段保持原封不动。\n',
          suffix: '\n第三段同样严禁变动任何字节。',
          rangeHint: { from: start, to: start + targetQuote.length },
        },
        chapterId: 'ch-sel',
      },
    };

    const spec = resolveChapterSelectionReviseSpec({
      baseTitle: '选区测试章',
      baseContent,
      revisionIntent: intent,
    });
    expect(spec).toBeDefined();
    expect(NATIVE_CHAPTER_SELECTION_REVISE_FIELDS).toEqual([
      { name: 'replacement', type: 'string' },
    ]);

    const replacement = '雨水顺着刀脊滑落，火光骤然映亮了他微收的指节。';
    const merged = applyChapterSelectionReplacement(spec!, replacement);
    expect(assertChapterSelectionOuterBytesUnchanged(spec!, merged, replacement)).toEqual({
      ok: true,
    });
    expect(merged).toBe(`第一段保持原封不动。\n${replacement}\n第三段同样严禁变动任何字节。`);

    // Mutating even 1 byte outside the selection fails closed!
    const tamperedPrefix = `第一段被偷偷改了一字。\n${replacement}\n第三段同样严禁变动任何字节。`;
    expect(assertChapterSelectionOuterBytesUnchanged(spec!, tamperedPrefix, replacement)).toEqual({
      ok: false,
      code: 'prefix-bytes-mutated',
    });

    const op: PiNativeOperationRef = {
      projectPath: '/tmp/p',
      sessionId: 's',
      originalRequestId: 'r',
    };
    const published: ChapterAcceptArtifact[] = [];
    const consumer = createNativeChapterEnhancedConsumer({
      input: {
        ref: { operation: op, goalKey: 'chapter:sel' },
        family: 'revise',
        role: 'writer-draft',
        fields: NATIVE_CHAPTER_SELECTION_REVISE_FIELDS,
        materials: [],
        abort: new AbortController().signal,
        validateSource: async () => {},
      },
      chapterId: 'ch-sel',
      publicationTarget: () => ({ chapterId: 'ch-sel', runId: 'run-sel' }),
      selectionRevise: spec,
      normal: async () => ({
        chapterId: 'ch-sel',
        runId: 'run-sel',
        candidate: { title: '选区测试章', content: merged },
      }),
      operation: () => op,
      executeTool: async () => ({ output: '' }),
      readMaterial: async (source) => ({ source, text: '', complete: true }),
      publish: async (candidate) => {
        published.push(candidate);
        return { ok: true };
      },
      validatePublished: async () => true,
      reconcilePublication: async () => ({ status: 'unknown' }),
    });

    const normalRes = await consumer.normal({ strategy: 'normal' });
    expect(normalRes).toMatchObject({ kind: 'candidate', data: { replacement } });

    const data = { replacement };
    await consumer.publish({ data, candidateSha256: enhancedHash(data) });
    expect(published).toHaveLength(1);
    expect(published[0]!.candidate.content).toBe(merged);
    expect(published[0]!.candidate.title).toBe('选区测试章');
  });

  it('propagates P2 batch writing safetyRefusalFallback hint from writing-rules.json', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w12-batch-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' });
    writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf8',
    );

    const hint = resolveBatchEnhancedSafetyFallback(dir, {}, undefined, 'gpt-4o');
    expect(hint.enabled).toBe(true);
    expect(hint.requiresLowRefusalModel).toBe(true);
    expect(hint.tvdAutoLatchRecommended).toBe(true);
    expect(hint.warningTag).toBe('HIGH_REFUSAL_COMMERCIAL_MODEL_RISK');
    expect(hint.recommendedTags).toContain('low_censorship');
  });
});

describe('Wave 12 [P0-1 + P0-2 + B-04 + P1 E1/Discussion/Post-Lint]: workflow.ts integration', () => {
  it('registers world-extraction & setting-summary restorers safely and pumps events on restoreNativeEnhancedDialogue', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w12-restorer-'));
    tempDirs.push(dir);
    const restorers = new Map<string, PiNativeEnhancedGoalRestorer>();
    const pumpedEvents: Array<{ sessionId: string; event: unknown }> = [];
    let capturedOnEvent: ((ev: PiNativeTurnEvent) => void) | undefined;

    const nativeDialogueStub: NativeDialoguePorts = {
      runNativeTurn: vi.fn(),
      runNativeChild: vi.fn(),
      runNativeCard: vi.fn(),
      sealCardRun: vi.fn(async () => true),
      cancelCardRuns: vi.fn(async () => ({ cancelled: 0 })),
      recordExternalTurn: vi.fn(async () => ({ nativeEntryId: 'e1' })),
      supportsNativeModel: vi.fn(async () => true),
      isProjectNativeActive: vi.fn(async () => true),
      readNativeWorkbench: vi.fn(
        async () => ({ sessionId: 's-chat', state: 'discussion' as const, revision: 1 }) as never,
      ),
      runNativeOneShot: vi.fn(),
      cancelNativeRun: vi.fn(async () => ({ cancelledConversations: [] })),
      registerNativeEnhancedGoalRestorer: vi.fn((restorer) => {
        restorers.set(restorer.family, restorer);
      }),
      readNativeOperationRoleToolCandidates: vi.fn(async () => []),
      readNativeSourceUpdate: vi.fn(
        async () =>
          ({
            operation: { projectPath: dir, sessionId: 's-chat', originalRequestId: 'req-w' },
            state: 'recovery',
            packetHash: 'pkt-1',
          }) as never,
      ),
      startNativeSourceUpdate: vi.fn(async () => ({ state: 'completed' }) as never),
      runNativeOperationOneShot: vi.fn(async () => ({
        content: '精炼后的设定摘要',
        modelRef: { keyId: 'k', modelId: 'm' },
        nativeEntryId: 'e-sum',
        replayed: false,
      })),
      restoreNativeEnhancedDialogue: vi.fn(async (_input, _signal, tools) => {
        capturedOnEvent = (tools as { onEvent?: (ev: PiNativeTurnEvent) => void }).onEvent;
        return {
          validateSource: async () => {},
          modelRef: { keyId: 'k', modelId: 'm' },
          readSourceAssistant: async () => undefined,
          consumer: {
            executeTool: async () => ({ output: '' }),
            normal: async () => ({ kind: 'candidate', data: { content: '续跑完成的新回复' } }),
            publish: async () => ({
              kind: 'native-enhanced-conversation-publication',
              version: 1,
              entryId: 42,
            }),
            validatePublished: async () => true,
          },
        };
      }),
    };

    const runtime = createWorkflowRuntime({
      nativeDialogue: nativeDialogueStub,
      onRuntimeEvent: (sessionId, event) => {
        pumpedEvents.push({ sessionId, event });
      },
    });
    const session = runtime.createSession({ id: 's-chat', agentName: 'author', projectPath: dir });
    session.error = 'native-enhanced-dialogue-goal-pending';
    sessionsToEvict.push(session.id);

    // P0-1: all 6 families registered!
    expect([...restorers.keys()].sort()).toEqual([
      'chat',
      'research',
      'revise',
      'setting-summary',
      'world-extraction',
      'write',
    ]);

    // Test world-extraction restorer
    const worldRestored = await restorers.get('world-extraction')!.restore(
      {
        ref: {
          operation: { projectPath: dir, sessionId: 's-chat', originalRequestId: 'req-w' },
          goalKey: 'world:ch1',
        },
        family: 'world-extraction',
        role: 'source-update-world',
        fields: [{ name: 'physical', type: 'object' }],
        materials: [],
      },
      new AbortController().signal,
    );
    await worldRestored.validateSource();
    await worldRestored.consumer.continueAfterCompleted!();
    expect(nativeDialogueStub.startNativeSourceUpdate).toHaveBeenCalledOnce();

    // Test setting-summary restorer
    const summaryRestored = await restorers.get('setting-summary')!.restore(
      {
        ref: {
          operation: { projectPath: dir, sessionId: 's-chat', originalRequestId: 'req-sum' },
          goalKey: 'summary:doc1',
        },
        family: 'setting-summary',
        role: 'setting-summary',
        fields: [{ name: 'summary', type: 'string' }],
        materials: [],
      },
      new AbortController().signal,
    );
    const sumNormal = await summaryRestored.consumer.normal({ strategy: 'normal' });
    expect(sumNormal).toMatchObject({ kind: 'candidate', data: { summary: '精炼后的设定摘要' } });

    // P0-2: chat restorer passes onEvent & publishes assistant message + clears error
    const chatRestored = await restorers.get('chat')!.restore(
      {
        ref: {
          operation: { projectPath: dir, sessionId: 's-chat', originalRequestId: 'req-chat' },
          goalKey: 'dialogue:req-chat',
        },
        family: 'chat',
        role: 'dialogue-root',
        fields: [{ name: 'content', type: 'string' }],
        materials: [],
      },
      new AbortController().signal,
    );
    expect(capturedOnEvent).toBeTypeOf('function');
    capturedOnEvent!({ kind: 'delta', messageId: 'm-1', field: 'text', text: '续跑' });
    await chatRestored.consumer.publish({
      data: { content: '续跑完成的新回复' },
      candidateSha256: enhancedHash({ content: '续跑完成的新回复' }),
    });

    expect(session.error).toBeUndefined();
    expect(
      session.messages.some((m) => m.role === 'assistant' && m.content === '续跑完成的新回复'),
    ).toBe(true);
    expect(pumpedEvents.some((e) => (e.event as { type?: string }).type === 'delta')).toBe(true);
    expect(pumpedEvents.some((e) => (e.event as { type?: string }).type === 'assistant')).toBe(
      true,
    );
    expect(pumpedEvents.some((e) => (e.event as { type?: string }).type === 'done')).toBe(true);
  });

  it('delivers discussion-mode chapter via pending PatchReview candidate, passes initialOutcome, purges stale review.latest on Draft #2, and falls back E1 world-extractor on safety refusal', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w12-chapter-'));
    tempDirs.push(dir);
    setTaskSlotResolver(() => ({ keyId: 'std', modelId: 'std-model' }) as SlotAssignment);
    for (const id of WRITER_READONLY_TOOL_IDS) {
      registry.register({
        id,
        description: id,
        parameters: z.object({}),
        execute: async () => ({ title: id, output: '{}' }),
      });
    }

    const opRef: PiNativeOperationRef = {
      projectPath: dir,
      sessionId: 'parent-w12',
      originalRequestId: 'orig-w12',
    };
    const readContext = qualifiedBoundedReadContext(
      dir,
      'parent-w12',
      opRef.originalRequestId,
      'ep-w12',
    );
    let observedInitialOutcome: unknown;
    let discussionReceipt: unknown;
    let physicalExtractCalls = 0;

    const nativeDialogueStub: NativeDialoguePorts = {
      runNativeTurn: vi.fn(),
      runNativeChild: vi.fn(async (input) => {
        const boundOp: PiNativeOperationRef = {
          projectPath: dir,
          sessionId: input.childSessionId,
          originalRequestId: `child-${input.operation?.role ?? 'default'}`,
        };
        await input.operation?.onOperationBound?.(boundOp);
        const role = input.operation?.role;
        const isVerifier =
          input.stopMarkers?.includes('<VERIFICATION_VERDICT_READY>') ||
          input.systemPrompt.includes('出发核查员');
        const content =
          role === 'plan-review'
            ? JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] })
            : role === 'multi-review' || input.systemPrompt.includes('Reader-Audit')
              ? JSON.stringify({
                  verdict: 'pass',
                  summary: 'Draft #1 score',
                  dimensions: [],
                  reasons: [],
                })
              : role === 'completeness-verify' || input.systemPrompt.includes('完整性审核')
                ? JSON.stringify({ findings: [], summary: 'ok', degraded: false })
                : isVerifier
                  ? `${JSON.stringify({ checklist: { entities_checked: true, sources_grounded: true, gaps_cleared: true, contradictions_zero: true }, pass: true, gaps: [], suggestions: [], archive_issues: [] })}\n<VERIFICATION_VERDICT_READY>`
                  : input.stopMarkers?.includes('<CAST_DECLARATION_READY>')
                    ? `${JSON.stringify({ synopsis: 'syn', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`
                    : input.stopMarkers?.includes('<DRAFT_READY>')
                      ? `${JSON.stringify({ title: '初稿标题', text: '这是初稿一的正文内容。', wordCount: 11, chapterId: 'ch-w12' })}\n<DRAFT_READY>`
                      : `${JSON.stringify({ plan: 'p', entries: [], issues: [], execution_plan: [], deviations: [] })}\n<RESEARCH_BRIEF_READY>`;
        input.onEvent?.({
          kind: 'assistant',
          messageId: 'mc',
          nativeEntryId: 'nec',
          text: content,
          toolCalls: [],
          modelRef: input.modelRef,
        });
        return {
          status: 'completed' as const,
          nativeConversationId: input.childSessionId,
          content,
          committedRounds: 1,
        };
      }),
      runNativeCard: vi.fn(),
      sealCardRun: vi.fn(async () => true),
      cancelCardRuns: vi.fn(async () => ({ cancelled: 0 })),
      recordExternalTurn: vi.fn(async () => ({ nativeEntryId: 'e1' })),
      supportsNativeModel: vi.fn(async () => true),
      isProjectNativeActive: vi.fn(async () => true),
      readNativeReadContext: vi.fn(async () => ({
        status: 'qualified' as const,
        context: structuredClone(readContext),
      })),
      runNativeOperationOneShot: vi.fn(async (req) => {
        const boundOp: PiNativeOperationRef = {
          projectPath: dir,
          sessionId: 'child-w12',
          originalRequestId: `one-${req.role}`,
        };
        req.onModelSelected?.(req.modelRef ?? { keyId: 'std', modelId: 'std-model' });
        await req.onOperationBound?.(boundOp);
        if (
          req.role === 'extraction' &&
          typeof req.userContent === 'string' &&
          req.systemPrompt?.includes('physical')
        ) {
          physicalExtractCalls += 1;
          if (!req.enhancedAttempt && physicalExtractCalls <= 2) {
            throw new Error('400 PROHIBITED_CONTENT blocked by safety');
          }
        }
        const finish = (content: string) => ({
          content,
          nativeEntryId: `ne-${req.role}`,
          replayed: false,
          modelRef: req.modelRef ?? { keyId: 'std', modelId: 'std-model' },
          usage: { totalTokens: 10 },
          finishReason: 'stop' as const,
          operation: boundOp,
        });
        if (
          req.role === 'plan-review' ||
          req.role === 'brief-reviewer' ||
          req.role === 'brief-reviewer-agent'
        ) {
          return finish(JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }));
        }
        if (
          req.role === 'route-judge' ||
          req.role === 'route-agent' ||
          req.role === 'route' ||
          req.systemPrompt?.includes('路由判决')
        ) {
          return finish(JSON.stringify({ decision: 'accept_as_truth', reason: 'ok' }));
        }
        if (req.role === 'writer-draft') {
          if (
            typeof req.userContent === 'string' &&
            req.userContent.includes('<CAST_DECLARATION_READY>')
          ) {
            return finish(
              `${JSON.stringify({ synopsis: 'syn', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`,
            );
          }
          return finish(
            `${JSON.stringify({ title: '初稿标题', text: '这是初稿一的正文内容。', wordCount: 11, chapterId: 'ch-w12' })}\n<DRAFT_READY>`,
          );
        }
        if (
          req.role === 'completeness-verify-agent' ||
          req.role === 'completeness-verify' ||
          req.systemPrompt?.includes('完整性审核')
        ) {
          return finish(JSON.stringify({ findings: [], summary: 'ok', degraded: false }));
        }
        if (
          req.role === 'multi-review-agent' ||
          req.role === 'multi-review' ||
          req.systemPrompt?.includes('Reader-Audit')
        ) {
          return finish(
            JSON.stringify({
              verdict: 'pass',
              summary: 'Draft #1 score',
              dimensions: [],
              reasons: [],
            }),
          );
        }
        return finish(
          JSON.stringify({ storyTime: 1, title: 'extract-ok', subjects: [], patches: [] }),
        );
      }),
      cancelNativeRun: vi.fn(async () => ({ cancelledConversations: [] })),
      cancelNativeOperation: vi.fn(async () => undefined),
      readNativeOperation: vi.fn(async () => opRef),
      readNativeOperationRoleToolCandidates: vi.fn(async () =>
        WRITER_READONLY_TOOL_IDS.map((id) => projectToolSpecForNative(registry.get(id)!)),
      ),
      runNativeOperationTool: vi.fn(async (input, execute) =>
        execute({
          operation: input.operation,
          occurrenceKey: input.invocationKey,
          toolId: input.toolId,
          paramsHash: 'h',
          manifestRevision: 'm1',
          conversationId: input.operation.sessionId,
          requestId: input.operation.originalRequestId,
          assertCurrent: async () => {},
        }),
      ),
      createNativeChapterSourceValidator: vi.fn(async () => ({
        sourceRevisions: { native_chapter_source_basis: 'basis-w12' },
        bindOperation: async () => {},
        validateSource: async () => {},
      })),
      persistNativeChapterCheckpoint: vi.fn(async () => ({
        projectPath: dir,
        parentSessionId: 'parent-w12',
        revision: 1,
        checkpointId: 'cp-w12',
      })),
      readNativeChapterCheckpoint: vi.fn(async () => undefined),
      readNativeWorkbench: vi.fn(
        async () => ({ state: 'discussion' as const, revision: 1 }) as never,
      ),
      readNativeWorkbenchPolicy: vi.fn(async () => 'discussion' as const),
      prepareNativeEnhancedChapter: vi.fn(async (input) => {
        if (input.preChainDirectCheck) return undefined;
        return { ref: { operation: input.operation, goalKey: input.goalKey }, materials: [] };
      }),
      runNativeEnhancedGoal: vi.fn(async (_input, consumer) => {
        observedInitialOutcome = (consumer as { initialOutcome?: unknown }).initialOutcome;
        // Simulate TVD producing Draft #2 different from Draft #1 and publishing in discussion mode!
        const draft2 = { title: 'TVD终稿标题', content: '这是经过TVD验证的全新终稿二正文内容。' };
        discussionReceipt = await consumer.publish({
          data: draft2,
          candidateSha256: enhancedHash(draft2),
        });
        const valid = await consumer.validatePublished({
          data: draft2,
          receipt: discussionReceipt as never,
        });
        expect(valid).toBe(true);
        return {
          view: {
            ref: _input.ref,
            family: _input.family,
            running: false,
            completed: true,
            stage: 'tvd' as const,
            revision: 1,
            publication: 'confirmed' as const,
            canContinue: false,
          },
          data: draft2,
          receipt: discussionReceipt as never,
        };
      }),
    };

    const runtime = createWorkflowRuntime({ nativeDialogue: nativeDialogueStub });
    const session = runtime.createSession({
      id: 'parent-w12',
      agentName: 'author',
      projectPath: dir,
      mode: 'discussion',
    });
    sessionsToEvict.push(session.id);

    const abort = new AbortController();
    const res = await runtime.runChapterChain(
      session.id,
      {
        chapter_brief_input: { episodeId: 'ep-w12', brief: { goal: 'discussion enhanced test' } },
        episode_outlines: [{ id: 'ep-w12', index: 0, title: '初稿标题', chapterId: 'ch-w12' }],
        promise_registry: { promises: [], beats: [], version: 0 },
        scene_graph: {
          nodes: [
            {
              id: 's-w12',
              episodeId: 'ep-w12',
              storyTime: 1,
              presentationOrder: { chapter: 0, pos: 0 },
            },
          ],
          edges: [],
          lines: [],
        },
        settings_context: 'context',
        read_context: { status: 'qualified', delivery: 'prepared', context: readContext },
        [NATIVE_CHAPTER_SOURCE_BASIS]: emptySourceBasis(),
        native_enhanced_chapter_target: { chapterId: 'ch-w12', title: '初稿标题' },
        [CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY]: {
          researchCalls: 2,
          councilCalls: 1,
          maxResearchCalls: 3,
          maxCouncilCalls: 2,
        },
      },
      {
        requirement: '讨论态写第 1 章',
        abort: abort.signal,
        nativeOperation: {
          abort: abort.signal,
          readContext,
          basis: emptySourceBasis(),
          original: {
            sessionId: 'parent-w12',
            originalRequestId: opRef.originalRequestId,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'm1',
              callId: 'c1',
              callIndex: 0,
              toolName: 'write_chapter',
            },
          },
        },
        onAccept: (run) => ({
          chapterId: 'ch-w12',
          runId: run.runId,
          candidate: { title: '初稿标题', content: '这是初稿一的正文内容。' },
        }),
      },
    );

    // 1. B-04: accepted Draft #1 was passed as initialOutcome instead of being discarded!
    expect(observedInitialOutcome).toMatchObject({
      kind: 'candidate',
      data: { title: '初稿标题', content: '这是初稿一的正文内容。' },
    });
    // 2. Discussion mode published pending PatchReview candidate without requiring execution grant!
    expect(discussionReceipt).toMatchObject({
      kind: 'workbench-chapter-discussion-candidate',
      deliveryMode: 'discussion-candidate',
      pendingAuthorReview: true,
      chapterId: 'ch-w12',
    });
    // 3. Draft #2 superseded Draft #1: stale review.latest purged, lint_report freshly generated!
    const snap = runtime.getChainSnapshot(session.id);
    expect(snap?.status).toBe('paused');
    expect((snap?.artifacts['draft.initial'] as { text?: string })?.text).toBe(
      '这是经过TVD验证的全新终稿二正文内容。',
    );
    expect(snap?.artifacts['review.latest']).toBeUndefined();
    expect(snap?.artifacts['lint_report']).toBeDefined();
    expect(res).toBeDefined();
  });

  it('preserves CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY across taggedRetry and falls back E1 world-extractor-physical on safety refusal', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w12-exec-e1-'));
    tempDirs.push(dir);
    setTaskSlotResolver(() => ({ keyId: 'std', modelId: 'std-model' }) as SlotAssignment);
    for (const id of WRITER_READONLY_TOOL_IDS) {
      registry.register({
        id,
        description: id,
        parameters: z.object({}),
        execute: async () => ({ title: id, output: '{}' }),
      });
    }

    const opRef: PiNativeOperationRef = {
      projectPath: dir,
      sessionId: 'parent-e1',
      originalRequestId: 'orig-e1',
    };
    const readContext = qualifiedBoundedReadContext(
      dir,
      'parent-e1',
      opRef.originalRequestId,
      'ep-e1',
    );
    let observedRetryBudget: unknown;
    let physicalExtractAttempts = 0;
    let physicalFallbackModelSeen: unknown;

    const nativeDialogueStub: NativeDialoguePorts = {
      runNativeTurn: vi.fn(),
      runNativeChild: vi.fn(async (input) => {
        const boundOp: PiNativeOperationRef = {
          projectPath: dir,
          sessionId: input.childSessionId,
          originalRequestId: `child-${input.operation?.role ?? 'default'}`,
        };
        await input.operation?.onOperationBound?.(boundOp);
        const role = input.operation?.role;
        const isVerifier =
          input.stopMarkers?.includes('<VERIFICATION_VERDICT_READY>') ||
          input.systemPrompt.includes('出发核查员');
        const content =
          role === 'plan-review'
            ? JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] })
            : role === 'multi-review' || input.systemPrompt.includes('Reader-Audit')
              ? JSON.stringify({ verdict: 'pass', summary: 'ok', dimensions: [], reasons: [] })
              : role === 'completeness-verify' || input.systemPrompt.includes('完整性审核')
                ? JSON.stringify({ findings: [], summary: 'ok', degraded: false })
                : isVerifier
                  ? `${JSON.stringify({ checklist: { entities_checked: true, sources_grounded: true, gaps_cleared: true, contradictions_zero: true }, pass: true, gaps: [], suggestions: [], archive_issues: [] })}\n<VERIFICATION_VERDICT_READY>`
                  : input.stopMarkers?.includes('<CAST_DECLARATION_READY>')
                    ? `${JSON.stringify({ synopsis: 'syn', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`
                    : input.stopMarkers?.includes('<DRAFT_READY>')
                      ? `${JSON.stringify({ title: '高尺度章', text: '高尺度正文内容。', wordCount: 8, chapterId: 'ch-e1' })}\n<DRAFT_READY>`
                      : `${JSON.stringify({ plan: 'p', entries: [], issues: [], execution_plan: [], deviations: [] })}\n<RESEARCH_BRIEF_READY>`;
        input.onEvent?.({
          kind: 'assistant',
          messageId: 'mc',
          nativeEntryId: 'nec',
          text: content,
          toolCalls: [],
          modelRef: input.modelRef,
        });
        return {
          status: 'completed' as const,
          nativeConversationId: input.childSessionId,
          content,
          committedRounds: 1,
        };
      }),
      runNativeCard: vi.fn(),
      sealCardRun: vi.fn(async () => true),
      cancelCardRuns: vi.fn(async () => ({ cancelled: 0 })),
      recordExternalTurn: vi.fn(async () => ({ nativeEntryId: 'e1' })),
      supportsNativeModel: vi.fn(async () => true),
      isProjectNativeActive: vi.fn(async () => true),
      readNativeReadContext: vi.fn(async () => ({
        status: 'qualified' as const,
        context: structuredClone(readContext),
      })),
      runNativeOperationOneShot: vi.fn(async (req) => {
        const boundOp: PiNativeOperationRef = {
          projectPath: dir,
          sessionId: 'child-e1',
          originalRequestId: `one-${req.role}`,
        };
        req.onModelSelected?.(req.modelRef ?? { keyId: 'std', modelId: 'std-model' });
        await req.onOperationBound?.(boundOp);
        const isPhysicalExtractor =
          req.role === 'extraction' && req.invocationKey.includes('world-extractor-physical');
        if (isPhysicalExtractor) {
          physicalExtractAttempts += 1;
          if (!req.enhancedAttempt) {
            throw new Error('400 PROHIBITED_CONTENT blocked by safety');
          }
          physicalFallbackModelSeen =
            (req.enhancedAttempt as { modelRef?: unknown } | undefined)?.modelRef ?? req.modelRef;
        }
        const finish = (content: string) => ({
          content,
          nativeEntryId: `ne-${req.role}`,
          replayed: false,
          modelRef: req.modelRef ?? { keyId: 'std', modelId: 'std-model' },
          usage: { totalTokens: 10 },
          finishReason: 'stop' as const,
          operation: boundOp,
        });
        if (
          req.role === 'plan-review' ||
          req.role === 'brief-reviewer' ||
          req.role === 'brief-reviewer-agent'
        ) {
          return finish(JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }));
        }
        if (
          req.role === 'route-judge' ||
          req.role === 'route-agent' ||
          req.role === 'route' ||
          req.systemPrompt?.includes('路由判决')
        ) {
          return finish(JSON.stringify({ decision: 'accept_as_truth', reason: 'ok' }));
        }
        if (req.role === 'writer-draft') {
          if (
            typeof req.userContent === 'string' &&
            req.userContent.includes('<CAST_DECLARATION_READY>')
          ) {
            return finish(
              `${JSON.stringify({ synopsis: 'syn', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`,
            );
          }
          return finish(
            `${JSON.stringify({ title: '高尺度章', text: '高尺度正文内容。', wordCount: 8, chapterId: 'ch-e1' })}\n<DRAFT_READY>`,
          );
        }
        if (
          req.role === 'completeness-verify-agent' ||
          req.role === 'completeness-verify' ||
          req.systemPrompt?.includes('完整性审核')
        ) {
          return finish(JSON.stringify({ findings: [], summary: 'ok', degraded: false }));
        }
        if (
          req.role === 'multi-review-agent' ||
          req.role === 'multi-review' ||
          req.systemPrompt?.includes('Reader-Audit')
        ) {
          return finish(
            JSON.stringify({ verdict: 'pass', summary: 'ok', dimensions: [], reasons: [] }),
          );
        }
        return finish(
          JSON.stringify({ storyTime: 1, title: 'extract-ok', subjects: [], patches: [] }),
        );
      }),
      cancelNativeRun: vi.fn(async () => ({ cancelledConversations: [] })),
      cancelNativeOperation: vi.fn(async () => undefined),
      readNativeOperation: vi.fn(async () => opRef),
      readNativeOperationRoleToolCandidates: vi.fn(async () =>
        WRITER_READONLY_TOOL_IDS.map((id) => projectToolSpecForNative(registry.get(id)!)),
      ),
      runNativeOperationTool: vi.fn(async (input, execute) =>
        execute({
          operation: input.operation,
          occurrenceKey: input.invocationKey,
          toolId: input.toolId,
          paramsHash: 'h',
          manifestRevision: 'm1',
          conversationId: input.operation.sessionId,
          requestId: input.operation.originalRequestId,
          assertCurrent: async () => {},
        }),
      ),
      createNativeChapterSourceValidator: vi.fn(async () => ({
        sourceRevisions: { native_chapter_source_basis: 'basis-e1' },
        bindOperation: async () => {},
        validateSource: async () => {},
      })),
      persistNativeChapterCheckpoint: vi.fn(async () => ({
        projectPath: dir,
        parentSessionId: 'parent-e1',
        revision: 1,
        checkpointId: 'cp-e1',
      })),
      readNativeChapterCheckpoint: vi.fn(async () => undefined),
      readNativeWorkbench: vi.fn(
        async () =>
          ({
            sessionId: 'parent-e1',
            state: 'execution' as const,
            revision: 1,
            grant: {
              version: 1,
              projectPath: dir,
              sessionId: 'parent-e1',
              grantedAt: new Date().toISOString(),
              scope: { kind: 'chapter-write', chapterId: 'ch-e1' },
            },
          }) as never,
      ),
      readNativeWorkbenchPolicy: vi.fn(async () => 'execution' as const),
      prepareNativeEnhancedChapter: vi.fn(async (input) => {
        if (input.preChainDirectCheck) {
          if (input.preChainDirectCheck.promptText.includes('world-extractor-physical')) {
            return {
              ref: { operation: input.operation, goalKey: input.goalKey },
              materials: [],
              directTrigger: true,
              directModelRef: { keyId: 'uncensored', modelId: 'direct-x' },
              directAttempt: {
                role: 'extraction',
                strategy: 'tagged' as const,
                modelRef: { keyId: 'uncensored', modelId: 'direct-x' },
                goalKey: input.goalKey,
                revision: 1,
              },
            };
          }
          return undefined;
        }
        return { ref: { operation: input.operation, goalKey: input.goalKey }, materials: [] };
      }),
      qualifyNativeEnhancedChapterCandidate: vi.fn(async () => ({
        data: { title: '高尺度章', content: '高尺度正文内容。' },
      })),
      readNativeEnhancedChapterPublication: vi.fn(async () => ({ status: 'confirmed' as const })),
      runNativeEnhancedGoal: vi.fn(async (input, consumer) => {
        // Before taggedRetry, Run #1 (ep-e1 book opener) consumed the final remaining consultation slots -> { researchCalls: 3, councilCalls: 2 }.
        const snapBeforeRetry = runtime.getChainSnapshot('parent-e1');
        const budgetBeforeRetry = structuredClone(
          snapBeforeRetry?.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
        );
        expect(budgetBeforeRetry).toMatchObject({
          researchCalls: 3,
          councilCalls: 2,
          maxResearchCalls: 3,
          maxCouncilCalls: 2,
        });
        // Trigger taggedRetry to verify CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY is preserved (stays exhausted 3/3 & 2/2, NOT reset to original 2/1 or 0/0)!
        await consumer.normal({ strategy: 'tagged' });
        const snapNow = runtime.getChainSnapshot('parent-e1');
        observedRetryBudget = snapNow?.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY];
        // Mark pre-extraction landing directly via mock so execution proceeds straight into E1 extractors
        if (snapNow) {
          snapNow.artifacts.native_manual_pre_extraction_landing = {
            candidate: snapNow.artifacts.chapter_accept,
            result: {
              title: 'landed',
              output: 'ok',
              metadata: { type: 'workbench-chapter-landed', applied: true },
            },
          };
        }
        return {
          view: {
            ref: input.ref,
            family: input.family,
            running: false,
            completed: true,
            stage: 'tagged' as const,
            revision: 1,
            publication: 'confirmed' as const,
            canContinue: false,
          },
          data: { title: '高尺度章', content: '高尺度正文内容。' },
        };
      }),
    };

    const runtime = createWorkflowRuntime({ nativeDialogue: nativeDialogueStub });
    const session = runtime.createSession({
      id: 'parent-e1',
      agentName: 'author',
      projectPath: dir,
      mode: 'execution',
    });
    sessionsToEvict.push(session.id);
    // Stub qualifyChapterLanding to authorize execution landing in this isolated unit fixture
    vi.spyOn(runtime, 'qualifyChapterLanding').mockResolvedValue(true);

    const abort = new AbortController();
    await runtime.runChapterChain(
      session.id,
      {
        chapter_brief_input: { episodeId: 'ep-e1', brief: { goal: 'e1 safety fallback test' } },
        episode_outlines: [{ id: 'ep-e1', index: 0, title: '高尺度章', chapterId: 'ch-e1' }],
        promise_registry: { promises: [], beats: [], version: 0 },
        scene_graph: {
          nodes: [
            {
              id: 's-e1',
              episodeId: 'ep-e1',
              storyTime: 1,
              presentationOrder: { chapter: 0, pos: 0 },
            },
          ],
          edges: [],
          lines: [],
        },
        settings_context: 'context',
        read_context: { status: 'qualified', delivery: 'prepared', context: readContext },
        [NATIVE_CHAPTER_SOURCE_BASIS]: emptySourceBasis(),
        native_enhanced_chapter_target: { chapterId: 'ch-e1', title: '高尺度章' },
        [CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY]: {
          researchCalls: 2,
          councilCalls: 1,
          maxResearchCalls: 3,
          maxCouncilCalls: 2,
        },
      },
      {
        requirement: '执行态高尺度写第 1 章',
        abort: abort.signal,
        nativeOperation: {
          abort: abort.signal,
          readContext,
          basis: emptySourceBasis(),
          original: {
            sessionId: 'parent-e1',
            originalRequestId: opRef.originalRequestId,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'm1',
              callId: 'c1',
              callIndex: 0,
              toolName: 'write_chapter',
            },
          },
        },
        onAccept: (run) => ({
          chapterId: 'ch-e1',
          runId: run.runId,
          candidate: { title: '高尺度章', content: '高尺度正文内容。' },
        }),
      },
    );

    // 1. Consultation budget consumed during Run #1 (exhausted to 3/3 & 2/2) was preserved across taggedRetry (NOT reset back to original 2/1 or 0/0!)
    expect(observedRetryBudget).toMatchObject({
      researchCalls: 3,
      councilCalls: 2,
      maxResearchCalls: 3,
      maxCouncilCalls: 2,
    });
    // 2. E1 world-extractor-physical hit PROHIBITED_CONTENT on primary model -> createLlmNode fails fast
    //    on non-overflow provider error (1 primary attempt) and immediately falls back to direct-x (1 fallback attempt)!
    const snap = runtime.getChainSnapshot(session.id);
    expect(physicalExtractAttempts).toBe(2); // 1 primary fail-fast + 1 fallback attempt
    expect(physicalFallbackModelSeen).toEqual({ keyId: 'uncensored', modelId: 'direct-x' });
    expect(snap?.artifacts['world_extractor_safety_fallback']).toMatchObject({
      physical: {
        triggered: true,
        recovered: true,
        modelRef: { keyId: 'uncensored', modelId: 'direct-x' },
      },
    });
  });
});
