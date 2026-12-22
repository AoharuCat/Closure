import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeconEntityOverrideDrawer } from '../src/features/decon/DeconEntityOverrideDrawer';

const deconQuerySlice = vi.fn();
const deconMutateEntityOverride = vi.fn();

vi.mock('../src/shared/api/decon', () => ({
  deconQuerySlice: (...args: unknown[]) => deconQuerySlice(...args),
  deconMutateEntityOverride: (...args: unknown[]) => deconMutateEntityOverride(...args),
  hasDeconQuerySlice: () => true,
  hasDeconMutateEntityOverride: () => true,
}));

const t = (key: string, values?: Record<string, unknown>) =>
  values ? `${key}:${JSON.stringify(values)}` : key;

describe('DeconEntityOverrideDrawer dictionary preview fallback', () => {
  beforeEach(() => {
    deconQuerySlice.mockReset();
    deconMutateEntityOverride.mockReset();
  });

  afterEach(cleanup);

  it('falls back to read-only P1a dictionary preview when entities are empty and filters client-side', async () => {
    deconQuerySlice.mockImplementation(async (input: { slice: string; offset?: number }) => {
      if (input.slice === 'entities') {
        return {
          ok: true,
          slice: 'entities',
          items: [],
          totalCount: 0,
          hasMore: false,
          overrideCount: 0,
          ignoredCount: 0,
        };
      }
      if (input.slice === 'dictionary' && (input.offset ?? 0) === 0) {
        return {
          ok: true,
          slice: 'dictionary',
          items: [
            { name: '林拾', type: 'person', confidence: 0.9 },
            { name: '青云城', type: 'place', confidence: 0.8 },
          ],
          totalCount: 3,
          hasMore: true,
          fresh: true,
        };
      }
      return {
        ok: true,
        slice: 'dictionary',
        items: [{ name: '玄铁剑', type: 'item', confidence: 0.7 }],
        totalCount: 3,
        hasMore: false,
        fresh: true,
      };
    });

    render(<DeconEntityOverrideDrawer open onClose={vi.fn()} jobId="job-1" t={t} />);

    expect(await screen.findByTestId('decon-entity-dict-preview-notice')).toBeInTheDocument();
    expect(screen.getByText('林拾')).toBeInTheDocument();
    expect(screen.getByText('青云城')).toBeInTheDocument();
    expect(screen.getByText('玄铁剑')).toBeInTheDocument();
    expect(document.querySelector('[data-decon-action="entity-reset-all"]')).toBeNull();
    expect(document.querySelector('.decon-entity-inline-editor')).toBeNull();
    expect(deconQuerySlice).toHaveBeenCalledWith(
      expect.objectContaining({ slice: 'dictionary', offset: 0, limit: 100 }),
    );
    expect(deconQuerySlice).toHaveBeenCalledWith(
      expect.objectContaining({ slice: 'dictionary', offset: 2, limit: 100 }),
    );

    const callsBeforeFilter = deconQuerySlice.mock.calls.length;
    fireEvent.click(screen.getByRole('radio', { name: 'decon.entityType.place' }));
    await waitFor(() => {
      expect(screen.getByText('青云城')).toBeInTheDocument();
      expect(screen.queryByText('林拾')).not.toBeInTheDocument();
    });
    expect(deconQuerySlice).toHaveBeenCalledTimes(callsBeforeFilter);
    expect(screen.getByTestId('decon-entity-dict-preview-notice')).toBeInTheDocument();
  });

  it('does not query dictionary when aggregated entities already exist', async () => {
    deconQuerySlice.mockResolvedValue({
      ok: true,
      slice: 'entities',
      items: [
        {
          canonicalName: '林拾',
          type: 'person',
          aliases: ['拾哥'],
          firstChapter: 0,
          lastChapter: 5,
          mentionsTotal: 12,
          overrideState: { overridden: true, ignored: false, sourceCanonical: '林拾' },
        },
      ],
      totalCount: 1,
      hasMore: false,
      overrideCount: 1,
      ignoredCount: 0,
    });

    render(<DeconEntityOverrideDrawer open onClose={vi.fn()} jobId="job-2" t={t} />);

    expect(await screen.findByText('林拾')).toBeInTheDocument();
    expect(screen.queryByTestId('decon-entity-dict-preview-notice')).toBeNull();
    expect(screen.getByText('decon.entityDrawer.badgeEdited')).toBeInTheDocument();
    expect(document.querySelector('[data-decon-action="entity-reset-all"]')).toBeTruthy();
    expect(
      deconQuerySlice.mock.calls.some(([arg]) => (arg as { slice: string }).slice === 'dictionary'),
    ).toBe(false);
  });
});
