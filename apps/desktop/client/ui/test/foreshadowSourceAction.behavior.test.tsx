// Typed renderer-boundary fixtures only; these are not native acceptance or source-proof tests.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { promiseRegistrySchema } from '@closure/shared-contracts';
import { ForeshadowWorkspace } from '../src/features/foreshadow/ForeshadowWorkspace';
import { createPromiseDraftController } from '../src/features/foreshadow/promiseDraftState';
import { locatePromiseOccurrence } from '../src/shared/api/promiseWorkspace';
import { authorRead, inputFixture, occurrence } from './foreshadow.fixtures';

vi.mock('../src/shared/api/promiseWorkspace', () => ({ locatePromiseOccurrence: vi.fn() }));
const locate = vi.mocked(locatePromiseOccurrence);
const A = 'C:/synthetic/promise-source/A',
  B = 'C:/synthetic/promise-source/B';
function fixture() {
  const input = inputFixture(),
    accepted = occurrence(input, 'accepted-occurrence', 'plant', 1);
  occurrence(input, 'historical-occurrence', 'payoff', 10);
  if (input.registry.status !== 'available') throw new Error('fixture registry');
  const registry = promiseRegistrySchema.parse(input.registry.value);
  return {
    ...authorRead(input),
    authorSource: input.registry.source.ref,
    authorProgress: {
      status: 'partial' as const,
      basisRefs: [input.registry.source.ref],
      gaps: ['actual-coverage-incomplete'],
      entries: registry.promises.map((subject) => ({
        subject,
        disposition: 'active' as const,
        arrangements: [],
        occurrences: subject.id === 'p' ? [accepted] : [],
        arrangementLinks: [],
        progress: {
          stage: 'unknown' as const,
          fulfillment: 'unknown' as const,
          coverage: 'unknown' as const,
          extent: 'unknown' as const,
          supportOccurrenceIds: [],
        },
      })),
    },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function openEvidence() {
  fireEvent.click(
    within(screen.getByRole('grid', { name: 'Foreshadowing' }))
      .getByText('旧钥匙')
      .closest('[data-promise-id]')!,
  );
  fireEvent.click(screen.getByRole('tab', { name: 'Textual evidence' }));
}
afterEach(() => {
  cleanup();
  locate.mockReset();
});

describe('accepted author occurrence source actions', () => {
  it('maps only accepted occurrence IDs to the exact API input and shows the actual opening state', async () => {
    const read = fixture(),
      controller = createPromiseDraftController(),
      pending = deferred<Awaited<ReturnType<typeof locatePromiseOccurrence>>>();
    locate.mockImplementationOnce(() => pending.promise);
    render(
      <FluentProvider theme={webLightTheme}>
        <ForeshadowWorkspace projectKey={A} read={read} controller={controller} locale="en-US" />
      </FluentProvider>,
    );
    openEvidence();
    expect(document.querySelectorAll('[data-occurrence-id]')).toHaveLength(1);
    expect(document.querySelector('[data-occurrence-id="accepted-occurrence"]')).toBeTruthy();
    expect(document.querySelector('[data-occurrence-id="historical-occurrence"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View source' }));
    expect(locate).toHaveBeenCalledExactlyOnceWith({
      projectDir: A,
      expectedSource: read.authorSource,
      promiseId: 'p',
      occurrenceId: 'accepted-occurrence',
    });
    expect(screen.getByRole('button', { name: 'Opening source' })).toBeDisabled();
    await act(async () => pending.resolve({ ok: true, status: 'opened' }));
    expect(screen.getByRole('button', { name: 'View source' })).toBeEnabled();
    expect(screen.queryByText(/Could not open the source/)).toBeNull();
  });

  it('shows explicit source refusal and keeps a late failure out of the next project view', async () => {
    const read = fixture(),
      controller = createPromiseDraftController(),
      pending = deferred<Awaited<ReturnType<typeof locatePromiseOccurrence>>>();
    locate.mockResolvedValueOnce({
      ok: false,
      code: 'source-stale',
      message: 'Source revision changed',
      effect: 'none',
    });
    const tree = (key: string, value = read) => (
      <FluentProvider theme={webLightTheme}>
        <ForeshadowWorkspace projectKey={key} read={value} controller={controller} locale="en-US" />
      </FluentProvider>
    );
    const view = render(tree(A));
    openEvidence();
    fireEvent.click(screen.getByRole('button', { name: 'View source' }));
    await screen.findByText(/Could not open the source.*Source revision changed/);
    expect(screen.getByRole('button', { name: 'View source' })).toBeEnabled();
    locate.mockImplementationOnce(() => pending.promise);
    fireEvent.click(screen.getByRole('button', { name: 'View source' }));
    const next = {
      ...read,
      sourceLabel: 'B current source',
      authorSource: {
        ...read.authorSource,
        work: { ...read.authorSource.work, workId: 'fixture-B' },
      },
    };
    view.rerender(tree(B, next));
    openEvidence();
    await act(async () =>
      pending.resolve({
        ok: false,
        code: 'project-changed',
        message: 'Late failure from A',
        effect: 'none',
      }),
    );
    expect(screen.queryByText(/Late failure from A|Could not open the source/)).toBeNull();
    expect(screen.getByRole('button', { name: 'View source' })).toBeEnabled();
    expect(locate).toHaveBeenCalledTimes(2);
  });

  it('disables navigation without the admitted author source and never maps legacy history or plans', () => {
    const read = fixture(),
      controller = createPromiseDraftController();
    const tree = (value: typeof read | Omit<typeof read, 'authorSource' | 'authorProgress'>) => (
      <FluentProvider theme={webLightTheme}>
        <ForeshadowWorkspace projectKey={A} read={value} controller={controller} locale="en-US" />
      </FluentProvider>
    );
    const { authorSource: _source, ...missingSource } = read;
    const view = render(tree(missingSource));
    openEvidence();
    expect(screen.getByRole('button', { name: 'View source' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'View source' })).toHaveAttribute(
      'title',
      'Source navigation unavailable',
    );
    const { authorProgress: _progress, ...historyOnly } = missingSource;
    view.rerender(tree(historyOnly));
    fireEvent.click(screen.getByRole('tab', { name: 'Textual evidence' }));
    expect(screen.queryByRole('button', { name: 'View source' })).toBeNull();
    expect(document.querySelectorAll('[data-occurrence-id]')).toHaveLength(0);
    expect(locate).not.toHaveBeenCalled();
  });
});
