import { describe, expect, it } from 'vitest';
import {
  createAgentPathologyGuards,
  computeBilingualBigramJaccard,
  stableCanonicalJson,
  RuntimeThreePointTrace,
} from '../src/index';

describe('Wave 18A: AgentPathologyGuards (4 pure-memory guards)', () => {
  it('RepeatedToolCallGuard normalizes key order, warns at 3, halts at 6, and resets on different args', () => {
    const { repeatedToolCall } = createAgentPathologyGuards();

    expect(stableCanonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(stableCanonicalJson(circular)).toContain('[Circular]');

    // Same logical args with different key ordering -> same signature
    expect(repeatedToolCall.record('recall_story', { mode: 'search', query: '银港' }).status).toBe(
      'ok',
    );
    expect(repeatedToolCall.record('recall_story', { query: '银港', mode: 'search' }).status).toBe(
      'ok',
    );

    const v3 = repeatedToolCall.record('recall_story', { mode: 'search', query: '银港' });
    expect(v3.status).toBe('warn');
    expect(v3.count).toBe(3);
    expect(v3.message).toContain('repeated-tool-warn');

    expect(repeatedToolCall.record('recall_story', { mode: 'search', query: '银港' }).status).toBe(
      'warn',
    );
    expect(repeatedToolCall.record('recall_story', { mode: 'search', query: '银港' }).status).toBe(
      'warn',
    );

    const v6 = repeatedToolCall.record('recall_story', { mode: 'search', query: '银港' });
    expect(v6.status).toBe('halt_tool');
    expect(v6.count).toBe(6);
    expect(v6.message).toContain('repeated-tool-halt');

    // Different args immediately reset count
    const resetRes = repeatedToolCall.record('recall_story', { mode: 'search', query: '黑塔' });
    expect(resetRes.status).toBe('ok');
    expect(resetRes.count).toBe(1);
  });

  it('TextRepetitionGuard detects Chinese char-bigram and English word-bigram parrot loops without false positives on structured long replies', () => {
    const { textRepetition } = createAgentPathologyGuards();

    // Chinese inter-turn repetition
    const zhA =
      '帝国历三百二十年的银港条约核心争议在于港口税权归属与贵族议会否决权之间的长期拉锯，目前仍需要核查财政部档案以确认具体条款细节。';
    const zhB =
      '帝国历三百二十年的银港条约核心争议在于港口税权归属与贵族议会否决权之间的长期拉锯，目前仍需要核查财政部档案以确认具体条款细则。';
    expect(computeBilingualBigramJaccard(zhA, zhB)).toBeGreaterThan(0.85);
    expect(textRepetition.check(zhA).status).toBe('ok');
    expect(textRepetition.check(zhB).status).toBe('ok'); // streak = 1
    const zhHit = textRepetition.check(zhA); // streak = 2 -> detected
    expect(zhHit.status).toBe('repetition_detected');
    expect(zhHit.reason).toBe('inter_turn');

    textRepetition.reset();

    // English word-bigram inter-turn repetition
    const enA =
      'The diplomatic treaty between the northern harbor guild and the imperial treasury requires further archival verification before we commit to the revised timeline structure in chapter four.';
    const enB =
      'The diplomatic treaty between the northern harbor guild and the imperial treasury requires further archival verification before we commit to the revised timeline structure in chapter five.';
    expect(computeBilingualBigramJaccard(enA, enB)).toBeGreaterThan(0.85);
    expect(textRepetition.check(enA).status).toBe('ok');
    expect(textRepetition.check(enB).status).toBe('ok');
    expect(textRepetition.check(enA).status).toBe('repetition_detected');

    textRepetition.reset();

    // Normal structured long reply with distinct section bodies must NOT false-positive
    const structuredReply = [
      '## 一、世界观与政治格局\n帝国北境依靠银港贸易维持军费供给，总督府与商会联合会通过年度关税法案分享港口管辖权，但边防军团长期对财政分配心存不满。',
      '## 二、核心人物动机与冲突\n女主角林霜在兄长失踪后潜入皇家测绘署，试图利用星图残页追查沉船真相，却发现现任署长正是当年签发封锁令的幕后推手。',
      '## 三、后续章节推进建议\n建议在第五章先借暴雨封港事件制造密室博弈，让两位阵营代表在账簿交接现场正面交锋，再于章尾抛出伪造印鉴的新悬念。',
    ].join('\n\n');
    expect(textRepetition.check(structuredReply).status).toBe('ok');

    // Intra-text degenerate loop (3 consecutive near-identical paragraphs inside a single output)
    const degenerateIntra = [zhA, zhB, zhA].join('\n\n');
    const intraVerdict = textRepetition.check(degenerateIntra);
    expect(intraVerdict.status).toBe('repetition_detected');
    expect(intraVerdict.reason).toBe('intra_text');
  });

  it('FinalizationReserve triggers soft warning at 80% and hard finalize at 92% across steps and tokens', () => {
    const { finalizationReserve } = createAgentPathologyGuards();

    expect(finalizationReserve.evaluate({ usedSteps: 7, maxSteps: 10 }).phase).toBe('normal');

    const soft = finalizationReserve.observe({ usedSteps: 8, maxSteps: 10 });
    expect(soft.phase).toBe('soft_warn');
    expect(soft.newlyEntered).toBe(true);
    expect(soft.shouldForceFinalize).toBe(false);
    expect(soft.instruction).toContain('[finalization:soft]');

    // Repeating at soft phase does not re-spam newlyEntered
    const softAgain = finalizationReserve.observe({ usedSteps: 9, maxSteps: 10 });
    expect(softAgain.phase).toBe('soft_warn');
    expect(softAgain.newlyEntered).toBe(false);

    // Crossing 92% on tokens triggers hard_finalize
    const hard = finalizationReserve.observe({
      usedSteps: 9,
      maxSteps: 10,
      usedTokens: 93_000,
      maxTokens: 100_000,
    });
    expect(hard.phase).toBe('hard_finalize');
    expect(hard.dimension).toBe('tokens');
    expect(hard.shouldForceFinalize).toBe(true);
    expect(hard.newlyEntered).toBe(true);
    expect(hard.instruction).toContain('[finalization:hard]');
  });

  it('NoProgressGuard detects consecutive idle rounds and resets immediately on any real progress', () => {
    const { noProgress } = createAgentPathologyGuards({ noProgress: { maxStallRounds: 3 } });

    expect(noProgress.recordRound({ hasNewToolOutcome: true }).status).toBe('progressing');
    expect(noProgress.recordRound({}).status).toBe('idle');
    expect(
      noProgress.recordRound({ hasNewArtifacts: false, hasStateTransition: false }).status,
    ).toBe('idle');

    // A state fingerprint change counts as progress and resets stall counter
    expect(noProgress.recordRound({ stateFingerprint: 'frontier:2:completed:1' }).status).toBe(
      'progressing',
    );

    // Same fingerprint with no other progress counts as idle -> stalled on 3rd consecutive round
    expect(noProgress.recordRound({ stateFingerprint: 'frontier:2:completed:1' }).status).toBe(
      'idle',
    );
    expect(noProgress.recordRound({ stateFingerprint: 'frontier:2:completed:1' }).status).toBe(
      'idle',
    );
    const stalled = noProgress.recordRound({ stateFingerprint: 'frontier:2:completed:1' });
    expect(stalled.status).toBe('stalled');
    expect(stalled.stallRounds).toBe(3);
    expect(stalled.message).toContain('[pathology:no-progress]');
  });

  it('RuntimeThreePointTrace tracks started -> executor_returned -> receipt_persisted and audits incomplete calls', () => {
    let now = 1_000;
    const trace = new RuntimeThreePointTrace({ now: () => now });

    trace.recordStarted({
      callId: 'call-1',
      toolOrOperation: 'recall_story',
      sessionId: 'sess-1',
      idempotencyKey: 'idem-1',
    });
    expect(trace.listIncompleteCalls({ sessionId: 'sess-1' })).toHaveLength(1);
    expect(trace.hasPersistedIdempotencyKey('idem-1')).toBe(false);

    now = 1_250;
    const ret = trace.recordExecutorReturned('call-1', { outcome: 'ok' });
    expect(ret?.durationMs).toBe(250);
    expect(trace.listIncompleteCalls({ sessionId: 'sess-1' })).toHaveLength(1);

    now = 1_300;
    const persisted = trace.recordReceiptPersisted('call-1', { outcome: 'ok' });
    expect(persisted?.durationMs).toBe(300);
    expect(trace.listIncompleteCalls({ sessionId: 'sess-1' })).toHaveLength(0);
    expect(trace.hasPersistedIdempotencyKey('idem-1')).toBe(true);
    expect(trace.getByIdempotencyKey('idem-1')?.lastStage).toBe('receipt_persisted');

    // Overwriting same callId with a new idempotencyKey MUST clean up the stale key mapping
    trace.recordStarted({
      callId: 'call-1',
      toolOrOperation: 'recall_story',
      sessionId: 'sess-1',
      idempotencyKey: 'idem-2',
    });
    expect(trace.getByIdempotencyKey('idem-1')).toBeUndefined();
    expect(trace.hasPersistedIdempotencyKey('idem-1')).toBe(false);
    expect(trace.getByIdempotencyKey('idem-2')?.callId).toBe('call-1');
  });
});
