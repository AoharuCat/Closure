import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectFiveSignalAuditSummary } from '../../../../../packages/shared-contracts/src/contracts/chapter-chain-artifacts';
import {
  countQuoteMatches,
  findQuoteMatches,
  type InlineReviewAnnotation,
} from '../src/features/writing/inlineReviewAnnotations';
import { InlineManuscriptReviewTray } from '../src/features/writing/InlineManuscriptReviewTray';
import {
  applyInlineReviewReplacement,
  isPausedInPlanningStage,
  resolvePausedInPlanningFromTimeline,
  resolveWritingStageBarState,
} from '../src/features/writing/writingDirectorTypes';
import type { TimelineNodeEntry } from '../src/shared/store/chainTimeline';

afterEach(() => {
  cleanup();
});

function makeAnnotation(
  id: string,
  overrides?: Partial<InlineReviewAnnotation>,
): InlineReviewAnnotation {
  return {
    id,
    source: 'scene-craft',
    severity: 'warn',
    dimension: 'staging',
    quote: '雨点敲在窗棂上。',
    explanation: '[P2] 重复意象，建议收束。',
    suggestion: '冷雨叩响窗棂。',
    ...overrides,
  };
}

function makeTimelineEntry(nodeId: string, seq: number): TimelineNodeEntry {
  return {
    nodeId,
    seq,
    at: seq * 1000,
    status: 'done',
  } as TimelineNodeEntry;
}

describe('R25-3B: projectFiveSignalAuditSummary quote extraction from evidence', () => {
  const baseVerdict = {
    fiveSignals: {
      goalAndObstacleHonor: 'pass',
      polarityTurnDelivered: 'pass',
      infoGapAndIronyIntact: 'pass',
      stagingAndBlockingGrounded: 'drifted',
      voiceAndProseCalibrationMatch: 'pass',
    },
  };

  it('extracts >=4-char verbatim quotes from 「」, 『』, “”, "" and strips leading [P#]', () => {
    const summary = projectFiveSignalAuditSummary({
      ...baseVerdict,
      sceneCraftFindings: [
        {
          dimension: 'staging',
          severity: 'warning',
          evidence: '[P53] 「他把怀表重重扣在桌面」动作略显刻意。',
        },
        {
          dimension: 'cadence',
          severity: 'warning',
          evidence: '[P12] 『[P12] 走廊尽头响起脚步』节奏过快。',
        },
        { dimension: 'voice', severity: 'error', evidence: '[P4] “这事没得商量”语域偏现代。' },
        {
          dimension: 'polarity',
          severity: 'warning',
          evidence: '前句太短 "啊" 忽略，"窗外灯火忽然熄灭" 转折生硬。',
        },
        { dimension: 'info_gap', severity: 'warning', evidence: '[P8] 「短句」无足够原文引号。' },
        {
          dimension: 'staging',
          severity: 'warning',
          quote: '显式引用优先。',
          evidence: '[P9] 「不应覆盖显式引用」',
        },
      ],
    });
    expect(summary?.sceneCraftFindings.map((f) => f.quote)).toEqual([
      '他把怀表重重扣在桌面',
      '走廊尽头响起脚步',
      '这事没得商量',
      '窗外灯火忽然熄灭',
      undefined,
      '显式引用优先。',
    ]);

    const preserved = projectFiveSignalAuditSummary({
      ...baseVerdict,
      sceneCraftFindings: [
        {
          dimension: 'staging',
          severity: 'warning',
          summary: '动作重复',
          evidence: '[P53] 「他把怀表重重扣在桌面」动作略显刻意。',
        },
      ],
    });
    expect(preserved?.sceneCraftFindings[0]?.summary).toBe('[P53] 动作重复');
  });
});

describe('R25-3B: [P#] paragraph anchor disambiguation', () => {
  const crlfDraft = [
    '第一段：雨点敲在窗棂上。',
    '',
    '第二段：雨点敲在窗棂上。',
    '   ',
    '第三段：门轴发出一声轻响。',
    '第四段：雨点敲在窗棂上。雨点敲在窗棂上。',
  ].join('\r\n');

  it('strips leading [P#] and wrapping quotes before scanning', () => {
    const hits = findQuoteMatches(crlfDraft, '[P2] 「雨点敲在窗棂上。」');
    expect(hits.indices).toHaveLength(1);
    expect(crlfDraft.slice(hits.indices[0]!, hits.indices[0]! + hits.matchedLength)).toBe(
      '雨点敲在窗棂上。',
    );
    expect(crlfDraft.slice(0, hits.indices[0]!)).toContain('第二段：');
  });

  it('disambiguates multi-hit quotes via [P#], P#, and 第N段 using non-empty paragraph indexing', () => {
    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。')).toBe(4);
    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', '[P2] 重复')).toBe(1);
    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', 'P2')).toBe(1);
    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', '第2段')).toBe(1);

    const applied = applyInlineReviewReplacement(
      crlfDraft,
      '雨点敲在窗棂上。',
      '冷雨叩响窗棂。',
      '[P2] 重复',
    );
    expect(applied.status).toBe('applied');
    if (applied.status === 'applied') {
      expect(applied.content).toContain('第一段：雨点敲在窗棂上。');
      expect(applied.content).toContain('第二段：冷雨叩响窗棂。');
      expect(applied.content).toContain('\r\n');
    }
  });

  it('stays Fail-Closed when target paragraph has 0 hits, >1 hits, or invalid index', () => {
    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', '[P3] 门轴段落')).toBe(0);
    expect(
      applyInlineReviewReplacement(crlfDraft, '雨点敲在窗棂上。', '替换', '[P3] 门轴段落'),
    ).toEqual({ status: 'not-found' });

    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', '[P4] 同段重复')).toBe(2);
    expect(
      applyInlineReviewReplacement(crlfDraft, '雨点敲在窗棂上。', '替换', '[P4] 同段重复'),
    ).toEqual({ status: 'ambiguous' });

    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', '[P99] 越界')).toBe(4);
  });

  it('preserves verbatim dialogue corner brackets on replace (zero 「「) and disambiguates priority-prefixed [P#] hints', () => {
    const dialogueDraft =
      '他冷笑：「你真的不打算回头了吗？」\n\n「你真的不打算回头了吗？」她追问。';
    const replaced = applyInlineReviewReplacement(
      dialogueDraft,
      '「你真的不打算回头了吗？」',
      '「你当真不肯回头？」',
      'P0红线：[P2] 台词重复',
    );
    expect(replaced.status).toBe('applied');
    if (replaced.status === 'applied') {
      expect(replaced.content).toBe(
        '他冷笑：「你真的不打算回头了吗？」\n\n「你当真不肯回头？」她追问。',
      );
      expect(replaced.content).not.toContain('「「');
      expect(replaced.content).not.toContain('」」');
    }

    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', 'P0红线：[P2] 动作重复')).toBe(1);
    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', 'P1问题：[P2] 动作重复')).toBe(1);
    // Priority tokens without an explicit paragraph tag must NOT falsely match Paragraph 1 or 2.
    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', 'P1问题：动作重复')).toBe(4);
    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', 'P1/P2 建议优化')).toBe(4);
    expect(countQuoteMatches(crlfDraft, '雨点敲在窗棂上。', 'P2建议：动作重复')).toBe(4);
    // Multi-dialogue quote with inner closing bracket does not fall back to stripping outer 「」.
    expect(countQuoteMatches('你好」他说，「再见', '「你好」他说，「再见」')).toBe(0);
  });
});

describe('R25-3A: InlineManuscriptReviewTray collapsible behavior & sanitization', () => {
  it('defaults collapsed when pending > 1, expanded when pending === 1, and toggles cleanly', () => {
    const { rerender } = render(
      <InlineManuscriptReviewTray annotations={[makeAnnotation('a1')]} readOnlySandbox={false} />,
    );
    const toggle = screen.getByTestId('inline-review-tray-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByTestId('inline-review-card')).toHaveLength(1);

    rerender(
      <InlineManuscriptReviewTray
        annotations={[makeAnnotation('b1'), makeAnnotation('b2')]}
        readOnlySandbox={false}
      />,
    );
    expect(screen.getByTestId('inline-review-tray-toggle').getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(screen.queryAllByTestId('inline-review-card')).toHaveLength(0);
    expect(screen.getByTestId('inline-manuscript-review-tray').className).toContain(
      'inline-review-tray--collapsed',
    );

    fireEvent.click(screen.getByTestId('inline-review-tray-toggle'));
    expect(screen.getByTestId('inline-review-tray-toggle').getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(screen.getAllByTestId('inline-review-card')).toHaveLength(2);
  });

  it('auto-expands on activeAnnotationId and resets collapse when annotation set changes', () => {
    const setA = [makeAnnotation('a1'), makeAnnotation('a2')];
    const setB = [makeAnnotation('b1'), makeAnnotation('b2'), makeAnnotation('b3')];
    const { rerender } = render(
      <InlineManuscriptReviewTray
        annotations={setA}
        activeAnnotationId={null}
        readOnlySandbox={false}
      />,
    );
    expect(screen.queryAllByTestId('inline-review-card')).toHaveLength(0);

    rerender(
      <InlineManuscriptReviewTray
        annotations={setA}
        activeAnnotationId="a2"
        readOnlySandbox={false}
      />,
    );
    expect(screen.getAllByTestId('inline-review-card')).toHaveLength(2);

    rerender(
      <InlineManuscriptReviewTray
        annotations={setB}
        activeAnnotationId={null}
        readOnlySandbox={false}
      />,
    );
    expect(screen.queryAllByTestId('inline-review-card')).toHaveLength(0);
  });

  it('sanitizes location/explanation for authors while keeping raw quote and [P#] disambiguation', () => {
    const item = makeAnnotation('ann-1', {
      location: 'sc-2-1',
      explanation: '[P2] 偏离 brief.plotPoints[0] 与（sc-2-1）设定，请核查。',
      quote: '雨点敲在窗棂上。',
      suggestion: '冷雨叩响窗棂。',
    });
    const draft = '第一段：雨点敲在窗棂上。\n\n第二段：雨点敲在窗棂上。';
    const onAccept = vi.fn();
    render(
      <InlineManuscriptReviewTray
        annotations={[item]}
        chapterContent={draft}
        onAccept={onAccept}
        readOnlySandbox={false}
      />,
    );
    const card = screen.getByTestId('inline-review-card');
    expect(card.textContent).not.toContain('sc-2-1');
    expect(card.textContent).not.toContain('brief.plotPoints');
    expect(card.textContent).toContain('雨点敲在窗棂上。');
    expect(screen.queryByTestId('inline-review-match-notice-ann-1')).toBeNull();
    expect((screen.getByTestId('inline-review-accept-ann-1') as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

describe('R25-5c: pre-draft pause keeps Stage 2 waiting and Stage 3 idle', () => {
  const baseInput = {
    hasOpenChapter: true,
    observedRunStatus: 'paused' as const,
    isStaleHistoricalIssue: false,
    observedRunProgress: null,
    hasPausedChapterEnhancedGoal: false,
    openChapterReExtracting: false,
    postWritePendingCount: 0,
    directorTab: 'live' as const,
  };

  it('treats pausedStage=draft and activeSegment=draft without review node as Stage 2 waiting', () => {
    expect(isPausedInPlanningStage({ observedRunStatus: 'paused', pausedStage: 'draft' })).toBe(
      true,
    );
    expect(isPausedInPlanningStage({ observedRunStatus: 'paused', activeSegment: 'draft' })).toBe(
      true,
    );
    expect(
      isPausedInPlanningStage({
        observedRunStatus: 'paused',
        activeSegment: 'draft',
        hasReviewAfterDraft: true,
      }),
    ).toBe(false);

    const draftPause = resolveWritingStageBarState({ ...baseInput, pausedStage: 'draft' });
    expect(draftPause.stages.find((s) => s.id === 'contract')?.state).toBe('done');
    expect(draftPause.stages.find((s) => s.id === 'drafting')?.state).toBe('waiting');
    expect(draftPause.stages.find((s) => s.id === 'review')?.state).toBe('idle');
    expect(draftPause.activeStageId).toBe('drafting');
  });

  it('distinguishes real pre-review draft-writer pause from post-draft review/escalate pause', () => {
    const preReviewEntries = [
      makeTimelineEntry('brief-compiler-node', 1),
      makeTimelineEntry('brief-reviewer-node', 2),
      makeTimelineEntry('draft-writer-agent', 3),
    ];
    expect(
      resolvePausedInPlanningFromTimeline('paused', undefined, undefined, preReviewEntries),
    ).toBe(true);

    const preReviewState = resolveWritingStageBarState({
      ...baseInput,
      timelineEntries: preReviewEntries,
    });
    expect(preReviewState.stages.find((s) => s.id === 'drafting')?.state).toBe('waiting');
    expect(preReviewState.stages.find((s) => s.id === 'review')?.state).toBe('idle');
    expect(preReviewState.activeStageId).toBe('drafting');

    const postReviewEntries = [
      ...preReviewEntries,
      makeTimelineEntry('multi-review-agent', 4),
      makeTimelineEntry('route-agent', 5),
    ];
    const postReviewState = resolveWritingStageBarState({
      ...baseInput,
      timelineEntries: postReviewEntries,
    });
    expect(postReviewState.stages.find((s) => s.id === 'drafting')?.state).toBe('done');
    expect(postReviewState.stages.find((s) => s.id === 'review')?.state).toBe('waiting');
    expect(postReviewState.activeStageId).toBe('review');

    // Round-2 re-entry into draft-writer-agent (or legacy draft-write) returns to Stage 2 waiting.
    const round2Entries = [...postReviewEntries, makeTimelineEntry('draft-writer-agent', 6)];
    expect(resolvePausedInPlanningFromTimeline('paused', undefined, undefined, round2Entries)).toBe(
      true,
    );
    const legacyRound2 = [
      makeTimelineEntry('route-decide', 5),
      makeTimelineEntry('draft-write', 6),
    ];
    expect(resolvePausedInPlanningFromTimeline('paused', undefined, undefined, legacyRound2)).toBe(
      true,
    );

    // Explicit final / reader-audit pause stays on Stage 3 review.
    const finalState = resolveWritingStageBarState({
      ...baseInput,
      pausedStage: 'final',
      timelineEntries: preReviewEntries,
    });
    expect(finalState.stages.find((s) => s.id === 'review')?.state).toBe('waiting');
    expect(finalState.activeStageId).toBe('review');
  });
});
