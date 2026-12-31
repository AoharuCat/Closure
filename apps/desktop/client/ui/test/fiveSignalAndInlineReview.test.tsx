import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { projectFiveSignalAuditSummary } from '../../../../../packages/shared-contracts/src/contracts/chapter-chain-artifacts';
import {
  __clearChainTimelineState,
  applyTimelineArtifact,
  applyTimelineNodeDone,
  type ChainTimelineState,
  type ChainTimelineStateFace,
  type FiveSignalAuditSummary,
  type NeedsVerificationItemSummary,
  type SceneCraftFindingSummary,
} from '../src/shared/store/chainTimeline';
import {
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainNodeArtifactSummary,
} from '../src/shared/store/chainStreamBuffer';
import {
  countQuoteMatches,
  getSceneCraftAnnotationId,
  normalizeInlineReviewAnnotations,
  toReviewHighlightQuotes,
} from '../src/features/writing/inlineReviewAnnotations';
import { applyInlineReviewReplacement } from '../src/features/writing/writingDirectorTypes';
import { FiveSignalAuditPanel } from '../src/features/writing/FiveSignalAuditPanel';
import { InlineManuscriptReviewTray } from '../src/features/writing/InlineManuscriptReviewTray';
import { LiveDirectorRunTab } from '../src/features/writing/LiveDirectorRunTab';
import { PostWriteVerificationTab } from '../src/features/writing/PostWriteVerificationTab';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';

afterEach(() => {
  cleanup();
});

// Real PlanVsDraftAuditVerdict shape projected via @closure/shared-contracts.
const REAL_VERDICT_PAYLOAD = {
  verdict: {
    classification: 'aligned',
    recommendedAction: 'accept_and_sync_plan',
    fiveSignals: {
      goalAndObstacleHonor: 'pass',
      polarityTurnDelivered: 'pass',
      infoGapAndIronyIntact: 'elevated',
      stagingAndBlockingGrounded: 'pass',
      voiceAndProseCalibrationMatch: 'drifted',
    },
    organicElevationHighlights: ['沈砚在雨停前收回了怀表，克制情绪处理比大纲更耐读。'],
    executionDriftBlockers: ['林晚的口吻提前泄露了下一卷的真相。'],
    sceneCraftFindings: [
      {
        sceneId: 'sc-2',
        dimension: 'character_bone',
        severity: 'block',
        summary: '此处对白过于现代，偏离角色一贯克制语域。',
        quote: '这事根本没得商量，我直接摊牌。',
        suggestion: '此事既已落定，不必再兜圈子。',
      },
      {
        sceneId: 'sc-3',
        dimension: 'info_gap',
        severity: 'warn',
        summary: '配角提前反应了尚未揭示的信件内容。',
        quote: '他盯着那封未拆的火漆信笑了一声。',
        suggestion: '他只扫了一眼火漆印记，便移开了目光。',
      },
      {
        sceneId: 'sc-4',
        dimension: 'goal_obstacle',
        severity: 'warn',
        summary: '本场阻力交代偏快，缺少一次试探。',
      },
      {
        sceneId: 'sc-5',
        dimension: 'staging',
        severity: 'info',
        classification: 'organic_elevation',
        summary: '收怀表的无声动作比大纲直述更有克制张力。',
        quote: '沈砚指腹在表壳上一顿，将怀表收回袖口。',
      },
    ],
  },
};

const SAMPLE_AUDIT: FiveSignalAuditSummary = projectFiveSignalAuditSummary(REAL_VERDICT_PAYLOAD)!;

const SAMPLE_NEEDS_VERIFY: NeedsVerificationItemSummary[] = [
  {
    id: 'nv-1',
    claim: '民国时期海关火漆封缄流程',
    reason: '涉及时代细节，建议核实档案记载。',
    severity: 'warn',
    quote: '他盯着那封未拆的火漆信笑了一声。',
  },
];

describe('chainTimeline five-signal & needsVerification extraction', () => {
  const useTlStore = create<ChainTimelineStateFace>()(() => ({
    chainTimelineBySession: {},
    escalateFindingsBySession: {},
    reviewResumeErrorBySession: {},
    chainRunBySession: {},
  }));

  beforeEach(() => {
    __clearChainTimelineState();
    useTlStore.setState({
      chainTimelineBySession: {},
      escalateFindingsBySession: {},
      reviewResumeErrorBySession: {},
      chainRunBySession: {},
    });
  });

  it('defensively extracts fiveSignalAudit, needsVerification, and needsVerificationCount and resets cleanly', () => {
    const summary = {
      kind: 'findings',
      verdict: 'escalate',
      summary: 'audit summary',
      findings: [],
      total: 0,
      fiveSignalAudit: SAMPLE_AUDIT,
      needsVerification: SAMPLE_NEEDS_VERIFY,
      needsVerificationCount: 14,
    } as unknown as ChainNodeArtifactSummary;

    applyTimelineArtifact(useTlStore, 's1', {
      nodeId: 'multi-review-agent',
      seq: 1,
      summary,
    });

    const tl = useTlStore.getState().chainTimelineBySession?.s1 as ChainTimelineState;
    expect(tl.fiveSignalAudit?.fiveSignals).toEqual({
      goal: 'pass',
      polarity: 'pass',
      infoGap: 'elevated',
      staging: 'pass',
      voice: 'drifted',
    });
    expect(tl.fiveSignalAudit?.classification).toBe('aligned');
    expect(tl.fiveSignalAudit?.recommendedAction).toBe('accept_and_sync_plan');
    expect(tl.fiveSignalAudit?.sceneCraftFindings.map((f) => f.severity)).toEqual([
      'block',
      'warn',
      'warn',
      'info',
    ]);
    // End-to-end: info/organic_elevation stays 'info' through store -> never leaks into tray,
    // and FiveSignalAuditPanel renders statusElevated without a dead locate button.
    const trayFromTimeline = normalizeInlineReviewAnnotations({
      sceneCraftFindings: tl.fiveSignalAudit?.sceneCraftFindings,
    });
    expect(trayFromTimeline).toHaveLength(3);
    expect(trayFromTimeline.some((a) => a.explanation.includes('收怀表的无声动作'))).toBe(false);
    const { container } = render(
      <FiveSignalAuditPanel audit={tl.fiveSignalAudit} onFocusAnnotation={vi.fn()} />,
    );
    const infoIdx = tl.fiveSignalAudit!.sceneCraftFindings.findIndex((f) => f.severity === 'info');
    const infoId = getSceneCraftAnnotationId(
      tl.fiveSignalAudit!.sceneCraftFindings[infoIdx]!,
      infoIdx,
    );
    const infoCard = container.querySelector(`[data-annotation-id="${infoId}"]`);
    const locale = useAppStore.getState().resolvedLocale;
    expect(infoCard?.getAttribute('data-severity')).toBe('info');
    expect(infoCard?.textContent).toContain(
      translate(locale, 'writingPage.directorReview.statusElevated'),
    );
    expect(infoCard?.textContent).not.toContain(
      translate(locale, 'writingPage.directorReview.severityWarn'),
    );
    expect(screen.queryByTestId(`focus-annotation-${infoId}`)).toBeNull();
    cleanup();
    expect(tl.needsVerification).toEqual(SAMPLE_NEEDS_VERIFY);
    expect(tl.needsVerificationCount).toBe(14);

    // Duplicate item dedupes cleanly while preserving higher declared total.
    applyTimelineArtifact(useTlStore, 's1', {
      nodeId: 'adjudicator-agent',
      seq: 2,
      summary: {
        kind: 'line',
        line: 'done',
        needsVerification: [...SAMPLE_NEEDS_VERIFY, { id: 'nv-2', claim: '夜航船班次时间' }],
      } as unknown as ChainNodeArtifactSummary,
    });
    expect(useTlStore.getState().chainTimelineBySession?.s1?.needsVerification).toHaveLength(2);
    expect(useTlStore.getState().chainTimelineBySession?.s1?.needsVerificationCount).toBe(14);

    applyTimelineNodeDone(useTlStore, 's1', {
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'completed',
    });
    applyTimelineArtifact(useTlStore, 's1', {
      nodeId: 'brief-compiler-node',
      seq: 3,
      summary: { kind: 'line', line: 'new run' },
    });
    const nextTl = useTlStore.getState().chainTimelineBySession?.s1;
    expect(nextTl?.fiveSignalAudit).toBeUndefined();
    expect(nextTl?.needsVerification).toBeUndefined();
    expect(nextTl?.needsVerificationCount).toBeUndefined();
  });

  it('preserves fiveSignalAudit and needsVerificationCount across writer subphase sentinel updates', () => {
    applyTimelineArtifact(useTlStore, 's2', {
      nodeId: 'multi-review-agent',
      seq: 1,
      summary: {
        kind: 'line',
        line: 'audit',
        fiveSignalAudit: SAMPLE_AUDIT,
        needsVerification: SAMPLE_NEEDS_VERIFY,
        needsVerificationCount: 7,
      } as unknown as ChainNodeArtifactSummary,
    });
    applyTimelineNodeDone(useTlStore, 's2', {
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'running',
      phaseLabel: 'writer-phase2-drafting',
    });
    const tl = useTlStore.getState().chainTimelineBySession?.s2;
    expect(tl?.fiveSignalAudit).toBeDefined();
    expect(tl?.needsVerification).toHaveLength(1);
    expect(tl?.needsVerificationCount).toBe(7);
  });
});

describe('inlineReviewAnnotations parity, info exclusion & quote match counting', () => {
  it('excludes severity="info" organic elevation items and keeps strict warn/block parity', () => {
    const infoFinding = {
      sceneId: 'sc-1',
      dimension: 'novel_translation',
      severity: 'info',
      summary: '正面细节亮点，不应进入待修订批注抽屉。',
      quote: '窗外雨丝斜斜挂在檐角。',
    } as unknown as SceneCraftFindingSummary;

    const normalized = normalizeInlineReviewAnnotations({
      sceneCraftFindings: [infoFinding, ...SAMPLE_AUDIT.sceneCraftFindings],
      escalateItems: [
        {
          severity: 'block',
          quote: '这事根本没得商量，我直接摊牌。',
          location: '第 2 场',
          explanation: '此处对白过于现代，偏离角色一贯克制语域。',
          subClass: 'character_bone',
        },
        {
          severity: 'warn',
          quote: '门外雨声骤然停歇。',
          location: '第 1 场',
          explanation: '与上段晴夜描写冲突。',
          subClass: 'polarity',
        },
      ],
    });

    // info item excluded; duplicate block merged preserving suggestion + sceneId.
    expect(normalized).toHaveLength(4);
    expect(normalized.some((a) => a.explanation.includes('正面细节亮点'))).toBe(false);
    expect(normalized[0]?.severity).toBe('block');
    expect(normalized[0]?.suggestion).toBe('此事既已落定，不必再兜圈子。');
    expect(normalized[0]?.id).toBe(
      getSceneCraftAnnotationId(SAMPLE_AUDIT.sceneCraftFindings[0]!, 1),
    );
    expect(countQuoteMatches('abc abc abc', 'abc')).toBe(3);
    expect(countQuoteMatches('aaa', 'aa')).toBe(2);
    expect(applyInlineReviewReplacement('aaa', 'aa', 'b')).toEqual({ status: 'ambiguous' });
    expect(countQuoteMatches('第一行\r\n第二行\r\n第三行', '第一行\n第二行')).toBe(1);

    const quotes = toReviewHighlightQuotes(normalized, normalized[0]!.id, {
      [normalized[1]!.id]: { status: 'dismissed' },
    });
    expect(quotes.some((q) => q.id === normalized[0]!.id && q.active)).toBe(true);
    expect(quotes.some((q) => q.id === normalized[1]!.id)).toBe(false);
  });
});

describe('FiveSignalAuditPanel real enum & 8-dimension mapping', () => {
  it('maps real PlanVsDraftAuditVerdict enums & 8 dims without leaking raw snake_case', () => {
    const onFocusAnnotation = vi.fn();
    const { container } = render(
      <FiveSignalAuditPanel audit={SAMPLE_AUDIT} onFocusAnnotation={onFocusAnnotation} />,
    );

    const locale = useAppStore.getState().resolvedLocale;
    const text = container.textContent ?? '';
    expect(text).toContain(translate(locale, 'writingPage.directorReview.verdict.aligned'));
    expect(text).toContain(
      translate(locale, 'writingPage.directorReview.action.acceptAndSyncPlan'),
    );
    expect(text).toContain(translate(locale, 'writingPage.directorReview.dim.characterBone'));
    expect(text).toContain(translate(locale, 'writingPage.directorReview.dim.infoGap'));
    expect(text).toContain(translate(locale, 'writingPage.directorReview.dim.goalObstacle'));
    expect(text).not.toContain('accept_and_sync_plan');
    expect(text).not.toContain('character_bone');
    expect(text).not.toContain('goal_obstacle');
    expect(text).not.toContain('writingPage.directorReview.');

    const attention = screen.getByTestId('five-signal-attention-group');
    expect(attention.querySelector('[data-signal-key="voice"]')).not.toBeNull();
    expect(attention.querySelector('[data-signal-key="infoGap"]')).not.toBeNull();
    expect(attention.querySelector('[data-signal-key="goal"]')).toBeNull();

    const passFold = screen.getByTestId('five-signal-pass-summary').closest('[data-open]');
    expect(passFold?.getAttribute('data-open')).toBe('false');

    const expectedId = getSceneCraftAnnotationId(SAMPLE_AUDIT.sceneCraftFindings[0]!, 0);
    fireEvent.click(screen.getByTestId(`focus-annotation-${expectedId}`));
    expect(onFocusAnnotation).toHaveBeenCalledWith(expectedId);

    // Info / organic_elevation finding renders informative statusElevated badge and omits dead locate button.
    const infoIdx = SAMPLE_AUDIT.sceneCraftFindings.findIndex((f) => f.severity === 'info');
    expect(infoIdx).toBeGreaterThanOrEqual(0);
    const infoId = getSceneCraftAnnotationId(SAMPLE_AUDIT.sceneCraftFindings[infoIdx]!, infoIdx);
    const infoCard = container.querySelector(`[data-annotation-id="${infoId}"]`);
    expect(infoCard?.getAttribute('data-severity')).toBe('info');
    expect(infoCard?.textContent).toContain(
      translate(locale, 'writingPage.directorReview.statusElevated'),
    );
    expect(infoCard?.textContent).not.toContain(
      translate(locale, 'writingPage.directorReview.severityWarn'),
    );
    expect(screen.queryByTestId(`focus-annotation-${infoId}`)).toBeNull();
  });
});

describe('InlineManuscriptReviewTray honest match gating & sandbox guard', () => {
  const annotations = normalizeInlineReviewAnnotations({
    sceneCraftFindings: SAMPLE_AUDIT.sceneCraftFindings,
  });

  it('renders null when empty (Silent-by-Default)', () => {
    const { container } = render(<InlineManuscriptReviewTray annotations={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('disables accept/edit when quote is missing, missing from draft, or ambiguous', () => {
    const noQuote = annotations.find((a) => !a.quote)!;
    const withQuote = annotations.find((a) => a.quote.includes('摊牌'))!;

    const { rerender } = render(
      <InlineManuscriptReviewTray
        annotations={annotations}
        chapterContent="这段正文完全没有匹配句。"
        readOnlySandbox={false}
      />,
    );
    // Multi-annotation tray defaults collapsed to preserve editor height.
    expect(screen.queryByTestId(`inline-review-accept-${noQuote.id}`)).toBeNull();
    fireEvent.click(screen.getByTestId('inline-review-tray-toggle'));
    const locale = useAppStore.getState().resolvedLocale;
    expect(
      (screen.getByTestId(`inline-review-accept-${noQuote.id}`) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByTestId(`inline-review-match-notice-${noQuote.id}`).textContent).toContain(
      translate(locale, 'writingPage.directorReview.manualLocateOnly'),
    );
    expect(
      (screen.getByTestId(`inline-review-accept-${withQuote.id}`) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByTestId(`inline-review-match-notice-${withQuote.id}`).textContent).toContain(
      translate(locale, 'writingPage.directorReview.notFoundHint'),
    );

    rerender(
      <InlineManuscriptReviewTray
        annotations={[withQuote]}
        chapterContent={`${withQuote.quote} …… ${withQuote.quote}`}
        readOnlySandbox={false}
      />,
    );
    expect(
      (screen.getByTestId(`inline-review-accept-${withQuote.id}`) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByTestId(`inline-review-match-notice-${withQuote.id}`).textContent).toContain(
      translate(locale, 'writingPage.directorReview.ambiguousMatchHint'),
    );
  });

  it('does not mark accepted when onAccept returns false; accepts when unique match succeeds', async () => {
    const target = annotations.find((a) => a.quote.includes('摊牌'))!;
    const rejectAccept = vi.fn(() => false);
    const { rerender } = render(
      <InlineManuscriptReviewTray
        annotations={[target]}
        chapterContent={`前文。${target.quote} 后文。`}
        onAccept={rejectAccept}
        readOnlySandbox={false}
      />,
    );
    fireEvent.click(screen.getByTestId(`inline-review-accept-${target.id}`));
    await waitFor(() => expect(rejectAccept).toHaveBeenCalledTimes(1));
    // Still pending because callback returned false.
    expect(screen.getByTestId(`inline-review-accept-${target.id}`)).toBeTruthy();

    const okAccept = vi.fn(() => true);
    rerender(
      <InlineManuscriptReviewTray
        annotations={[target]}
        chapterContent={`前文。${target.quote} 后文。`}
        onAccept={okAccept}
        readOnlySandbox={false}
      />,
    );
    fireEvent.click(screen.getByTestId(`inline-review-accept-${target.id}`));
    await waitFor(() => expect(okAccept).toHaveBeenCalledWith(target, target.suggestion));
    await waitFor(() =>
      expect(screen.queryByTestId(`inline-review-accept-${target.id}`)).toBeNull(),
    );
  });

  it('enables accept for Windows CRLF multiline quote and preserves CRLF on replacement', async () => {
    const crlfAnnotations = normalizeInlineReviewAnnotations({
      sceneCraftFindings: [
        {
          sceneId: 'sc-crlf',
          dimension: 'cadence',
          severity: 'warn',
          summary: '两行衔接略显重复，建议收束。',
          quote: '雨点敲在玻璃上。\n他抬手按住了桌角。',
          suggestion: '雨点急促敲窗。\n他指节叩了叩桌沿。',
        },
      ],
    });
    const target = crlfAnnotations[0]!;
    let draft = '前文。\r\n雨点敲在玻璃上。\r\n他抬手按住了桌角。\r\n后文。\r\n';
    const handleAccept = vi.fn((ann, replacement: string) => {
      const res = applyInlineReviewReplacement(draft, ann.quote, replacement);
      if (res.status !== 'applied') return false;
      draft = res.content;
      return true;
    });

    render(
      <InlineManuscriptReviewTray
        annotations={[target]}
        chapterContent={draft}
        onAccept={handleAccept}
        readOnlySandbox={false}
      />,
    );

    expect(screen.queryByTestId(`inline-review-match-notice-${target.id}`)).toBeNull();
    const acceptBtn = screen.getByTestId(`inline-review-accept-${target.id}`) as HTMLButtonElement;
    expect(acceptBtn.disabled).toBe(false);

    fireEvent.click(acceptBtn);
    await waitFor(() => expect(handleAccept).toHaveBeenCalledTimes(1));
    expect(draft).toBe('前文。\r\n雨点急促敲窗。\r\n他指节叩了叩桌沿。\r\n后文。\r\n');
    await waitFor(() =>
      expect(screen.queryByTestId(`inline-review-accept-${target.id}`)).toBeNull(),
    );
  });
});

describe('LiveDirectorRunTab & PostWriteVerificationTab', () => {
  beforeEach(() => {
    useAppStore.setState({
      currentProject: { path: '/proj', projectId: 'p1', name: 'Test' } as never,
    });
  });

  it('renders PostWriteVerificationTab prioritizing needsVerificationCount over items.length', () => {
    const onDispatchResearch = vi.fn();
    render(
      <PostWriteVerificationTab
        sessionId={null}
        needsVerification={SAMPLE_NEEDS_VERIFY}
        needsVerificationCount={12}
        onDispatchResearch={onDispatchResearch}
        chapter={{ id: 'ch-1', title: '第一章', sortOrder: 0 } as never}
        readOnlySandbox={false}
      />,
    );
    expect(screen.getByTestId('post-write-verify-count').textContent).toContain('12');
    fireEvent.click(screen.getByTestId('dispatch-research-0'));
    expect(onDispatchResearch).toHaveBeenCalledWith(SAMPLE_NEEDS_VERIFY[0]);
  });

  it('renders LiveDirectorRunTab with five-signal audit and standalone review action', () => {
    const onStartStandaloneReview = vi.fn();
    render(
      <LiveDirectorRunTab
        sessionId={null}
        fiveSignalAudit={SAMPLE_AUDIT}
        onStartStandaloneReview={onStartStandaloneReview}
        readOnlySandbox={false}
      />,
    );
    expect(screen.getByTestId('director-run-empty-notice')).toBeTruthy();
    expect(screen.getByTestId('five-signal-audit-panel')).toBeTruthy();
    fireEvent.click(screen.getByTestId('director-start-standalone-review-btn'));
    expect(onStartStandaloneReview).toHaveBeenCalledTimes(1);
  });
});

describe('TiptapEditor read-only reviewHighlightQuotes', () => {
  it('renders inline decorations without mutating document content and clears them on empty array', async () => {
    const onChange = vi.fn();
    const quote = '这事根本没得商量';
    const { container, rerender } = render(
      <TiptapEditor
        content="沈砚看着雨幕。这事根本没得商量，他低声说道。"
        format="markdown"
        onChange={onChange}
        reviewHighlightQuotes={[{ id: 'hl-1', quote, severity: 'block', active: true }]}
      />,
    );

    await waitFor(() => {
      const hl = container.querySelector('[data-review-hl-id="hl-1"]');
      expect(hl).not.toBeNull();
      expect(hl?.textContent).toBe(quote);
      expect(hl?.className).toContain('closure-review-hl--block');
      expect(hl?.className).toContain('is-active');
    });
    expect(onChange).not.toHaveBeenCalled();

    rerender(
      <TiptapEditor
        content="沈砚看着雨幕。这事根本没得商量，他低声说道。"
        format="markdown"
        onChange={onChange}
        reviewHighlightQuotes={[]}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector('[data-review-hl-id="hl-1"]')).toBeNull();
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});
