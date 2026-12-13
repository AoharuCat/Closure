import { describe, expect, it } from 'vitest';
import {
  extractEscalateFindingsFromMetadata,
  extractPlanEscalateFromSummary,
  projectEscalateFindingItems,
  projectPlanEscalateFindingItems,
  projectPlanReviewHistory,
} from '../src/shared/store/chainTimeline';
import type { AgentMessage } from '../src/shared/store/agentSlice';

const finding = {
  dimension: 'info-gap-control',
  severity: 'hard' as const,
  grounding:
    'chapterBrief.manipulationDirectives[0].forbiddenMoves[0] / chapterBrief.recompileHints[0]',
  note: '禁令未绑定场次，与 sc-0102 的既定揭露冲突。限定 sc-0101，保留 sc-0102。',
};
const metadata = {
  chainRunId: 'run-plan',
  summary: { runId: 'run-plan', status: 'paused' },
  findings: { source: 'plan-review', route: 'escalate', chapterId: '第01章', items: [finding] },
};
const message: AgentMessage = {
  id: 'tool-2347',
  nativeEntryId: 'native-2347',
  role: 'tool',
  content: '',
  createdAt: 100,
  toolResults: [{ toolName: 'write_chapter', output: '', metadata }],
};
const run = { runId: 'run-plan', status: 'paused', updatedAt: 99 };

describe('source-specific planning findings', () => {
  it('preserves the real native plan shape without fake reader fields', () => {
    const entry = extractEscalateFindingsFromMetadata(metadata);
    expect(entry).toMatchObject({
      source: 'plan-review',
      route: 'escalate',
      runId: 'run-plan',
      chapterId: '第01章',
      items: [finding],
    });
    expect(entry?.items[0]).not.toHaveProperty('quote');
    expect(entry?.items[0]).not.toHaveProperty('location');
    expect(entry?.items[0]).not.toHaveProperty('explanation');
  });

  it('validates hard/soft and all task-card fields per item, preserving exact valid strings', () => {
    const soft = { ...finding, severity: 'soft', dimension: '  writability  ' };
    expect(
      projectPlanEscalateFindingItems([
        finding,
        soft,
        null,
        'text',
        { ...finding, severity: 'warn' },
        { ...finding, dimension: ' ' },
        { ...finding, grounding: '' },
        { ...finding, note: '' },
        {
          severity: 'hard',
          quote: 'not a task-card reference',
          location: 'p1',
          explanation: 'reader',
        },
      ]),
    ).toEqual([finding, soft]);
  });

  it('does not relax the reader audit projector or infer source from item shape', () => {
    const reader = { severity: 'block', quote: '原文', location: '第2段', explanation: '信息矛盾' };
    expect(projectEscalateFindingItems([finding, reader, { ...reader, quote: '' }])).toEqual([
      reader,
    ]);
    expect(
      extractEscalateFindingsFromMetadata({
        findings: { source: 'reader-audit', items: [finding] },
      })?.items,
    ).toEqual([]);
    expect(
      extractEscalateFindingsFromMetadata({ findings: { source: 'other', items: [finding] } }),
    ).toBeNull();
  });

  it('resume consumes actual planEscalate.findings without requiring reader escalateFindings', () => {
    expect(
      extractPlanEscalateFromSummary({
        runId: 'run-plan',
        planEscalate: { verdict: 'escalate', loopLabel: 'plan', findings: [finding] },
      }),
    ).toMatchObject({ source: 'plan-review', runId: 'run-plan', items: [finding] });
    expect(
      extractPlanEscalateFromSummary({
        planEscalate: { verdict: 'pass', loopLabel: 'plan', findings: [finding] },
      }),
    ).toBeNull();
    expect(
      extractPlanEscalateFromSummary({
        planEscalate: { verdict: 'escalate', loopLabel: 'audit', findings: [finding] },
      }),
    ).toBeNull();
    expect(extractPlanEscalateFromSummary({ escalateFindings: [finding] })).toBeNull();
  });

  it('cold projection uses the exact committed same-run pause and original observation time', () => {
    expect(projectPlanReviewHistory([message], run)).toEqual({
      source: 'plan-review',
      route: 'escalate',
      chapterId: '第01章',
      runId: 'run-plan',
      items: [finding],
      at: 100,
    });
  });

  it.each(['running', 'completed', 'error', 'aborted'])('does not restore a %s run', (status) => {
    expect(projectPlanReviewHistory([message], { ...run, status })).toBeNull();
  });

  it('rejects foreign runs, child/uncommitted records and newer consumption observations', () => {
    expect(projectPlanReviewHistory([message], { ...run, runId: 'other' })).toBeNull();
    expect(projectPlanReviewHistory([{ ...message, nativeEntryId: undefined }], run)).toBeNull();
    expect(
      projectPlanReviewHistory(
        [{ ...message, childSource: { sessionId: 'child' } } as AgentMessage],
        run,
      ),
    ).toBeNull();
    expect(projectPlanReviewHistory([message], { ...run, updatedAt: 101 })).toBeNull();
    const mismatched = { ...metadata, summary: { runId: 'other', status: 'paused' } };
    expect(
      projectPlanReviewHistory(
        [
          {
            ...message,
            toolResults: [{ toolName: 'write_chapter', output: '', metadata: mismatched }],
          },
        ],
        run,
      ),
    ).toBeNull();
  });

  it('a later result without findings consumes the old pause instead of reviving an earlier card', () => {
    const later: AgentMessage = {
      ...message,
      id: 'later',
      nativeEntryId: 'native-later',
      createdAt: 102,
      toolResults: [
        { toolName: 'write_chapter', output: '', metadata: { ...metadata, findings: undefined } },
      ],
    };
    expect(projectPlanReviewHistory([message, later], run)).toBeNull();
  });
});
