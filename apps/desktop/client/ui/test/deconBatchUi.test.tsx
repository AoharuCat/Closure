import { useState } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeconPassState, DeconReportMeta, DeconScopeConfig } from '@closure/shared-contracts';
import { DeconScopeSelector } from '../src/features/decon/DeconScopeSelector';
import { DeconReportReaderPane } from '../src/features/decon/DeconReportReaderPane';
import { DeconSkippedUnitsCard } from '../src/features/decon/DeconSkippedUnitsCard';
import {
  extractUnitChapterIndex,
  extractUnitChapterRange,
} from '../src/features/decon/DeconUnitFilterBar';
import {
  deconChapterRangeUnitLabel,
  deconReportUnitLabel,
  deconUnitLabel,
  formatDeconUnitLabel,
} from '../src/features/decon/deconView';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

afterEach(() => {
  cleanup();
});

describe('DeconScopeSelector granularity persistence', () => {
  it('defaults to auto without injecting granularity until chosen, then preserves it across mode/input changes', () => {
    const snapshots: DeconScopeConfig[] = [];
    function Harness() {
      const [scope, setScope] = useState<DeconScopeConfig>({ mode: 'full' });
      const [concurrency, setConcurrency] = useState(3);
      return (
        <DeconScopeSelector
          chapterCount={120}
          charCount={600_000}
          scope={scope}
          onScopeChange={(next) => {
            snapshots.push(next);
            setScope(next);
          }}
          concurrency={concurrency}
          onConcurrencyChange={setConcurrency}
          t={t}
        />
      );
    }

    const { getByTestId, getByText } = render(<Harness />);
    // Expand advanced options collapsible.
    fireEvent.click(getByText('decon.concurrency.advancedTitle'));

    const autoBtn = getByTestId('decon-granularity-auto');
    expect(autoBtn.getAttribute('aria-checked')).toBe('true');

    // Mode change before user picks granularity preserves undefined (legacy payload shape).
    fireEvent.click(getByTestId('decon-scope-head'));
    expect(snapshots.at(-1)).toEqual({ mode: 'head', count: 12 });

    // Pick batched granularity.
    fireEvent.click(getByTestId('decon-granularity-batched'));
    expect(snapshots.at(-1)).toEqual({ mode: 'head', count: 12, granularity: 'batched' });

    // Head preset keeps granularity.
    fireEvent.click(getByTestId('decon-scope-preset-50'));
    expect(snapshots.at(-1)).toEqual({ mode: 'head', count: 50, granularity: 'batched' });

    // Head numeric input keeps granularity.
    fireEvent.change(getByTestId('decon-scope-head-input'), { target: { value: '20' } });
    expect(snapshots.at(-1)).toEqual({ mode: 'head', count: 20, granularity: 'batched' });

    // Switch to range & edit start/end keeps granularity.
    fireEvent.click(getByTestId('decon-scope-range'));
    expect(snapshots.at(-1)).toEqual({
      mode: 'range',
      fromChapter: 0,
      toChapter: 29,
      granularity: 'batched',
    });
    fireEvent.change(getByTestId('decon-scope-range-from'), { target: { value: '5' } });
    expect(snapshots.at(-1)).toEqual({
      mode: 'range',
      fromChapter: 4,
      toChapter: 29,
      granularity: 'batched',
    });

    // Switch to sample & edit strategy keeps granularity.
    fireEvent.click(getByTestId('decon-scope-sample'));
    expect(snapshots.at(-1)).toMatchObject({ mode: 'sample', granularity: 'batched' });

    // Switch back to full keeps granularity.
    fireEvent.click(getByTestId('decon-scope-full'));
    expect(snapshots.at(-1)).toEqual({ mode: 'full', granularity: 'batched' });

    // Switch granularity to chapter.
    fireEvent.click(getByTestId('decon-granularity-chapter'));
    expect(snapshots.at(-1)).toEqual({ mode: 'full', granularity: 'chapter' });
  });
});

describe('ch:A-B range unit labels & formatting', () => {
  it('parses ch:A-B ranges cleanly without NaN and normalizes reversed or degenerate bounds', () => {
    const labels: Record<number, string> = { 5: '第五章 · 破局' };

    expect(deconUnitLabel('ch:0-7', labels)).toEqual({
      key: 'decon.unit.chapterRange',
      start: 0,
      end: 7,
    });
    expect(deconUnitLabel('ch:7-2')).toEqual({
      key: 'decon.unit.chapterRange',
      start: 2,
      end: 7,
    });
    expect(deconUnitLabel('ch:5-5', labels)).toEqual({ literal: '第五章 · 破局' });
    expect(deconUnitLabel('ch:5-5')).toEqual({ key: 'decon.unit.materialChapter', index: 5 });
    expect(deconUnitLabel('ch:5', labels)).toEqual({ literal: '第五章 · 破局' });
    expect(deconUnitLabel('ch:abc')).toBeNull();
    expect(deconChapterRangeUnitLabel(9, 3)).toEqual({
      key: 'decon.unit.chapterRange',
      start: 3,
      end: 9,
    });
    expect(deconReportUnitLabel('ch:0-7')).toEqual({
      key: 'decon.unit.chapterRange',
      start: 0,
      end: 7,
    });
  });

  it('formats chapterRange, single chapter, and literal labels consistently', () => {
    expect(formatDeconUnitLabel({ key: 'decon.unit.chapterRange', start: 0, end: 7 }, t)).toBe(
      'decon.unit.chapterRange:{"start":0,"end":7}',
    );
    expect(formatDeconUnitLabel({ key: 'decon.unit.materialChapter', index: 4 }, t)).toBe(
      'decon.unit.materialChapter:{"index":4}',
    );
    expect(formatDeconUnitLabel({ literal: '第一章' }, t)).toBe('第一章');
    expect(formatDeconUnitLabel({ key: 'decon.unit.all' }, t)).toBe('decon.unit.all');
  });
});

describe('extractUnitChapterRange & DeconReportReaderPane arc intersection', () => {
  it('extracts closed chapter intervals and keeps extractUnitChapterIndex backward compatible', () => {
    expect(extractUnitChapterRange('0')).toEqual({ start: 0, end: 0 });
    expect(extractUnitChapterRange('ch:5')).toEqual({ start: 5, end: 5 });
    expect(extractUnitChapterRange('ch:0-7')).toEqual({ start: 0, end: 7 });
    expect(extractUnitChapterRange('ch:9-4')).toEqual({ start: 4, end: 9 });
    expect(extractUnitChapterRange('ch:bad')).toBeNull();
    expect(extractUnitChapterRange('arc:1')).toBeNull();
    expect(extractUnitChapterRange('all')).toBeNull();

    expect(extractUnitChapterIndex('ch:5')).toBe(5);
    expect(extractUnitChapterIndex('ch:3-7')).toBe(3);
    expect(extractUnitChapterIndex('ch:bad')).toBeNull();
  });

  it('filters chapter_review rows by closed-interval intersection with active arc', () => {
    const metas: DeconReportMeta[] = [
      { kind: 'chapter_review', unit: 'ch:0-4' },
      { kind: 'chapter_review', unit: 'ch:0-7' },
      { kind: 'chapter_review', unit: 'ch:4' },
      { kind: 'chapter_review', unit: 'ch:5' },
      { kind: 'chapter_review', unit: 'ch:8-15' },
      { kind: 'chapter_review', unit: 'ch:11-18' },
    ];

    render(
      <DeconReportReaderPane
        metas={metas}
        labelForMeta={(m) => formatDeconUnitLabel(deconReportUnitLabel(m.unit), t)}
        fallbackHintKey="decon.output.selectChapter"
        outputTab="chapters"
        activeTabReport={null}
        reportContentKey={null}
        reportContentLoading={false}
        reportHtml={null}
        unitFilter=""
        onChangeUnitFilter={vi.fn()}
        unitStatusFilter="all"
        onChangeUnitStatusFilter={vi.fn()}
        unitArcFilter="arc:0"
        onChangeUnitArcFilter={vi.fn()}
        arcs={[{ id: 'arc:0', index: 1, chapterStart: 5, chapterEnd: 10 }]}
        onOpenReport={vi.fn()}
        onAnchorJump={vi.fn()}
        chapterText={(i) => String(i)}
        canPromoteScene={false}
        t={t}
      />,
    );

    const renderedUnits = Array.from(document.querySelectorAll('[data-decon-report-row]')).map(
      (el) => el.getAttribute('data-decon-report-row'),
    );
    expect(renderedUnits).toEqual([
      'chapter_review:ch:0-7',
      'chapter_review:ch:5',
      'chapter_review:ch:8-15',
    ]);
  });

  it('formats skipped ch:A-B p5:chapter_review rows via formatDeconUnitLabel in DeconSkippedUnitsCard', () => {
    const passStates: DeconPassState[] = [
      {
        jobId: 'decon-batch-1',
        pass: 'p5:chapter_review',
        unit: 'ch:0-7',
        status: 'skipped_error',
        outputRef: null,
        outputHash: null,
        errorKind: 'content_filter',
        errorNote: 'blocked',
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
    ];
    const { container } = render(
      <DeconSkippedUnitsCard
        passStates={passStates}
        onRetryAll={vi.fn()}
        onRetryUnit={vi.fn()}
        t={t}
      />,
    );
    const toggle =
      container.querySelector('[data-testid="decon-skipped-card-toggle"]') ??
      container.querySelector('.decon-skipped-collapsible-header');
    if (toggle) fireEvent.click(toggle);
    const row = container.querySelector('[data-decon-skipped-unit="p5:chapter_review:ch:0-7"]');
    expect(row?.textContent).toContain('decon.unit.chapterRange:{"start":0,"end":7}');
  });
});
