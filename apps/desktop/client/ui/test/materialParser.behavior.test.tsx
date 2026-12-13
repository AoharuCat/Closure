/** Native parser facts remain separate from author commands and stale source views.
 * First-use owner activation belongs only to a ready, explicit Start click. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DocumentParseJobView,
  DocumentParseState,
  DocumentParseTarget,
} from '@closure/shared-contracts';
import { DOCUMENT_PARSE_STAGES } from '@closure/shared-contracts';
import { MaterialParserPanel } from '../src/features/materials/MaterialParserPanel';
import { translate } from '../src/shared/i18n/useI18n';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}: ${Object.values(vars).join(' ')}` : key;
const target: DocumentParseTarget = { scope: 'global', materialId: 'material-a' };
const read = vi.fn();
const command = vi.fn();
const asset = vi.fn();
const settings = vi.fn();
const revision = `sha256:${'a'.repeat(64)}`;
function job(patch: Partial<DocumentParseJobView> = {}): DocumentParseJobView {
  return {
    jobId: '425e752b-cb65-470b-b751-2a790662a687',
    materialId: target.materialId,
    sourceRevision: 'r1',
    sourceByteHash: 'a'.repeat(64),
    mode: 'online',
    configRevision: revision,
    recipeHash: 'b'.repeat(64),
    status: 'failed',
    stages: {
      execution: 'done',
      fetch: 'failed',
      persist: 'pending',
      import: 'pending',
      index: 'pending',
      notify: 'pending',
    },
    coverage: 'unknown',
    pages: [],
    detailsTruncated: false,
    canRetry: true,
    canStopWaiting: false,
    createdAt: 1,
    updatedAt: 2,
    ...patch,
  };
}
function state(jobs: DocumentParseJobView[] = []): DocumentParseState {
  return { jobs, configuration: { revision, mode: 'online', readiness: 'ready' } };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function panel(locator = target, writesDisabled = false) {
  return (
    <MaterialParserPanel
      target={locator}
      materialName="fixture.pdf"
      writesDisabled={writesDisabled}
      onOpenSettings={settings}
      t={t}
    />
  );
}
beforeEach(() => {
  for (const mock of [read, command, asset, settings]) mock.mockReset();
  read.mockResolvedValue(state());
  command.mockResolvedValue(state());
  Object.assign(window, {
    closureDesktop: {
      research: {
        getDocumentParseState: read,
        runDocumentParseAction: command,
        getDocumentParseAsset: asset,
      },
    },
  });
});
afterEach(cleanup);

describe('material parser author flow', () => {
  it('activates an absent owner only on one ready Start click with the displayed saved revision', async () => {
    const selected: DocumentParseTarget = {
      scope: 'project',
      projectPath: 'fixture-project',
      materialId: target.materialId,
    };
    const initial: DocumentParseState = {
      jobs: [],
      unavailableReason: 'mineru-native-owner-unavailable',
      configuration: { revision, mode: 'local', readiness: 'ready' },
    };
    read.mockResolvedValue(initial);
    render(panel(selected));
    const start = await screen.findByRole('button', { name: 'materials.parser.startLocal' });
    expect(start).toBeEnabled();
    expect(screen.getByText(/mineru-native-owner-unavailable/)).toBeInTheDocument();
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'materials.parser.history' }));
    await screen.findByText(`researchSettings.mineruRevision: ${revision}`);
    fireEvent.click(screen.getByRole('button', { name: 'materials.parser.settings' }));
    expect(settings).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'materials.parser.refresh' }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(start).toBeEnabled());
    expect(command).not.toHaveBeenCalled();
    const pending = deferred<DocumentParseState>();
    command.mockReturnValueOnce(pending.promise);
    fireEvent.click(start);
    fireEvent.click(start);
    expect(command).toHaveBeenCalledExactlyOnceWith({
      target: selected,
      action: 'start',
      expectedConfigRevision: revision,
    });
    expect(start).toBeDisabled();
    await act(async () => {
      pending.resolve({
        configuration: initial.configuration,
        jobs: [
          job({
            mode: 'local',
            status: 'completed',
            coverage: 'complete',
            canRetry: false,
            stages: {
              execution: 'done',
              fetch: 'done',
              persist: 'done',
              import: 'done',
              index: 'done',
              notify: 'done',
            },
          }),
        ],
      });
    });
    await screen.findByText(/materials.parser.status.completed/);
    expect(command).toHaveBeenCalledOnce();
    expect(asset).not.toHaveBeenCalled();
  });

  it.each([
    [
      'unready local configuration',
      'mineru-native-owner-unavailable',
      'local-runtime-not-ready',
      false,
    ],
    ['source qualification refusal', 'mineru-source-unqualified', 'ready', false],
    ['sealed native owner', 'mineru-native-owner-intake-sealed', 'ready', false],
    ['disabled writes', 'mineru-native-owner-unavailable', 'ready', true],
  ] as const)(
    'keeps first-use Start blocked for %s',
    async (_case, unavailableReason, readiness, writesDisabled) => {
      read.mockResolvedValue({
        jobs: [],
        configuration: { revision, mode: 'local', readiness },
        unavailableReason,
      } satisfies DocumentParseState);
      render(panel(target, writesDisabled));
      const start = await screen.findByRole('button', { name: 'materials.parser.startLocal' });
      expect(start).toBeDisabled();
      fireEvent.click(start);
      fireEvent.click(screen.getByRole('button', { name: 'materials.parser.refresh' }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(start).toBeDisabled();
      expect(command).not.toHaveBeenCalled();
    },
  );

  it('does not extend absent-owner Start activation to a saved job suffix retry', async () => {
    read.mockResolvedValue({
      ...state([job()]),
      unavailableReason: 'mineru-native-owner-unavailable',
    });
    render(panel());
    const retry = await screen.findByRole('button', { name: 'materials.parser.retrySuffix' });
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(screen.queryByRole('button', { name: 'materials.parser.startOnline' })).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });

  it('surfaces rejected first-use admission without replaying Start or clearing the refusal', async () => {
    read.mockResolvedValue({
      jobs: [],
      configuration: { revision, mode: 'local', readiness: 'ready' },
      unavailableReason: 'mineru-native-owner-unavailable',
    } satisfies DocumentParseState);
    command.mockRejectedValueOnce(new Error('mineru-project-frame-mismatch'));
    render(panel());
    const start = await screen.findByRole('button', { name: 'materials.parser.startLocal' });
    fireEvent.click(start);
    await screen.findByText(/materials.parser.readFailed: mineru-project-frame-mismatch/);
    expect(
      screen.getByText(/materials.parser.unavailable: mineru-native-owner-unavailable/),
    ).toBeInTheDocument();
    expect(start).toBeDisabled();
    fireEvent.click(start);
    expect(command).toHaveBeenCalledExactlyOnceWith({
      target,
      action: 'start',
      expectedConfigRevision: revision,
    });
  });

  it('keeps the saved revision in the collapsed record and submits that revision once without effects from inspection', async () => {
    render(panel());
    const start = await screen.findByRole('button', { name: 'materials.parser.startOnline' });
    const record = screen.getByRole('button', { name: 'materials.parser.history' });
    expect(record).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(`researchSettings.mineruRevision: ${revision}`)).toBeNull();
    expect(screen.getByText('materials.parser.uploadNotice')).toBeInTheDocument();
    expect(screen.getByText('researchSettings.mineruReadiness_ready')).toBeInTheDocument();
    fireEvent.click(record);
    expect(
      await screen.findByText(`researchSettings.mineruRevision: ${revision}`),
    ).toBeInTheDocument();
    expect(command).not.toHaveBeenCalled();
    expect(asset).not.toHaveBeenCalled();
    fireEvent.click(record);
    await waitFor(() =>
      expect(screen.queryByText(`researchSettings.mineruRevision: ${revision}`)).toBeNull(),
    );
    const pending = deferred<DocumentParseState>();
    command.mockReturnValueOnce(pending.promise);
    fireEvent.click(start);
    fireEvent.click(start);
    expect(command).toHaveBeenCalledExactlyOnceWith({
      target,
      action: 'start',
      expectedConfigRevision: revision,
    });
    await act(async () => {
      pending.resolve(state([job({ status: 'running', canStopWaiting: true })]));
    });
    expect(screen.queryByRole('button', { name: 'materials.parser.startOnline' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'materials.parser.settings' }));
    expect(settings).toHaveBeenCalledOnce();
  });

  it('preserves execution completion after a fetch failure and retries the same job suffix', async () => {
    const retained = job();
    read.mockResolvedValue(state([retained]));
    command.mockResolvedValue(
      state([
        job({
          status: 'completed',
          coverage: 'complete',
          canRetry: false,
          stages: {
            execution: 'done',
            fetch: 'done',
            persist: 'done',
            import: 'done',
            index: 'done',
            notify: 'done',
          },
        }),
      ]),
    );
    render(panel());
    const retry = await screen.findByRole('button', { name: 'materials.parser.retrySuffix' });
    expect(document.querySelector('[data-parser-stage="execution"]')).toHaveAttribute(
      'data-stage-state',
      'done',
    );
    expect(document.querySelector('[data-parser-stage="fetch"]')).toHaveAttribute(
      'data-stage-state',
      'failed',
    );
    expect(screen.queryByRole('button', { name: 'materials.parser.startOnline' })).toBeNull();
    fireEvent.click(retry);
    await screen.findByText(/materials.parser.status.completed/);
    expect(command).toHaveBeenCalledExactlyOnceWith({
      target,
      action: 'retry',
      jobId: retained.jobId,
    });
  });

  it('keeps start gated when an older upstream outcome remains unknown', async () => {
    const completed = job({
      jobId: 'cbb6b6eb-81c8-4472-962d-fde6f41417dc',
      status: 'completed',
      canRetry: false,
      stages: {
        execution: 'done',
        fetch: 'done',
        persist: 'done',
        import: 'done',
        index: 'done',
        notify: 'done',
      },
    });
    const unknown = job({
      status: 'unknown',
      canRetry: false,
      stages: {
        execution: 'unknown',
        fetch: 'pending',
        persist: 'pending',
        import: 'pending',
        index: 'pending',
        notify: 'pending',
      },
    });
    read.mockResolvedValue(state([completed, unknown]));
    render(panel());
    await screen.findByText(/materials.parser.status.completed/);
    expect(screen.queryByRole('button', { name: 'materials.parser.retrySuffix' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'materials.parser.startOnline' })).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });

  it('shows unavailable owners explicitly and never uses an alternate execution route', async () => {
    read.mockResolvedValue({ jobs: [], unavailableReason: 'native owner not connected' });
    render(panel());
    await screen.findByText(/native owner not connected/);
    expect(screen.queryByRole('button', { name: 'materials.parser.startOnline' })).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });

  it('drops an old namespace response after switching project, including equal material IDs', async () => {
    const old = deferred<DocumentParseState>();
    read.mockReturnValueOnce(old.promise).mockResolvedValue(state());
    const page = render(panel());
    const next: DocumentParseTarget = {
      scope: 'project',
      projectPath: 'fixture-project',
      materialId: target.materialId,
    };
    page.rerender(panel(next));
    await screen.findByRole('button', { name: 'materials.parser.startOnline' });
    await act(async () => {
      old.resolve(state([job({ reason: 'old namespace result' })]));
    });
    expect(screen.queryByText('old namespace result')).toBeNull();
    expect(read).toHaveBeenLastCalledWith(next);
  });

  it('shows normalized shared-crop provenance and labels the crop separately from the whole page', async () => {
    const retained = job({
      status: 'partial',
      coverage: 'partial',
      canRetry: false,
      pages: [
        {
          pageIndex: 4,
          displayPage: 5,
          blocks: [
            {
              id: 'figure-1',
              kind: 'image',
              text: 'actual supplied caption',
              assetToken: 'opaque-image',
              bbox: [0.1, 0.2, 0.3, 0.4],
              coordinateSpace: 'normalized',
            },
            { id: 'text-1', kind: 'text', text: 'text without supplied bounds' },
          ],
        },
      ],
    });
    read.mockResolvedValue(state([retained]));
    asset.mockResolvedValue({
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AA==',
      sourceByteHash: retained.sourceByteHash,
    });
    render(panel());
    await screen.findByText('actual supplied caption');
    expect(
      screen.getByText('materials.parser.normalizedRegion: 0.1, 0.2, 0.3, 0.4'),
    ).toBeInTheDocument();
    expect(screen.getByText('materials.parser.pageOnly')).toBeInTheDocument();
    expect(screen.getByText('materials.parser.noPageImage')).toBeInTheDocument();
    expect(screen.getByText('materials.parser.coverage.partial')).toBeInTheDocument();
    expect(screen.queryByText(/materials.parser.status.completed/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'materials.parser.viewFigure' }));
    expect(await screen.findByRole('img')).toHaveAttribute(
      'alt',
      'materials.parser.figureImage: 5',
    );
    expect(asset).toHaveBeenCalledExactlyOnceWith(target, retained.jobId, 'opaque-image');
  });

  it('refuses an image from a different source or page', async () => {
    const retained = job({
      pages: [
        {
          pageIndex: 0,
          displayPage: 1,
          blocks: [{ id: 'b', kind: 'image', assetToken: 'opaque' }],
        },
      ],
    });
    read.mockResolvedValue(state([retained]));
    asset.mockResolvedValue({
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AA==',
      sourceByteHash: 'wrong-source',
      pageIndex: 1,
    });
    render(panel());
    fireEvent.click(await screen.findByRole('button', { name: 'materials.parser.viewFigure' }));
    await screen.findByText('materials.parser.imageFailed');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('polls a pending initial start and can stop without waiting for the start command', async () => {
    const pending = deferred<DocumentParseState>();
    command.mockReturnValueOnce(pending.promise);
    const running = job({ status: 'running', canRetry: false, canStopWaiting: true });
    read.mockResolvedValueOnce(state()).mockResolvedValue(state([running]));
    render(panel());
    fireEvent.click(await screen.findByRole('button', { name: 'materials.parser.startOnline' }));
    await screen.findByText(/materials.parser.status.running/);
    expect(screen.queryByRole('button', { name: 'materials.parser.startOnline' })).toBeNull();
    const stopped = job({ status: 'stopped', canRetry: true, canStopWaiting: false });
    command.mockResolvedValueOnce(state([stopped]));
    fireEvent.click(await screen.findByRole('button', { name: 'materials.parser.stopWaiting' }));
    await screen.findByText('materials.parser.stoppedNotice');
    expect(command).toHaveBeenLastCalledWith({
      target,
      action: 'stop-waiting',
      jobId: running.jobId,
    });
    // The earlier command can return its older running view after stop resolved.
    await act(async () => {
      pending.resolve(state([running]));
    });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'materials.parser.stopWaiting' })).toBeNull(),
    );
    expect(screen.getByText('materials.parser.stoppedNotice')).toBeInTheDocument();
  });

  it('offers a fresh start after a newer success supersedes an older failed parent and settings revision', async () => {
    const failedParent = job({
      configRevision: `sha256:${'d'.repeat(64)}`,
      sourceByteHash: 'd'.repeat(64),
    });
    const current = job({
      jobId: 'c3f766eb-b2e5-44ea-97e3-d8eb4dc5eb7c',
      status: 'completed',
      canRetry: false,
      configRevision: 'new-local-revision',
      sourceByteHash: 'e'.repeat(64),
      stages: {
        execution: 'done',
        fetch: 'done',
        persist: 'done',
        import: 'done',
        index: 'done',
        notify: 'done',
      },
    });
    read.mockResolvedValue({
      jobs: [current, failedParent],
      configuration: { revision: 'new-local-revision', mode: 'local', readiness: 'ready' },
    });
    render(panel());
    await screen.findByText(/materials.parser.status.completed/);
    const start = screen.getByRole('button', { name: 'materials.parser.startLocal' });
    fireEvent.click(start);
    expect(command).toHaveBeenCalledExactlyOnceWith({
      target,
      action: 'start',
      expectedConfigRevision: 'new-local-revision',
    });
  });

  it('keeps a frozen job revision and mode when the saved configuration changes', async () => {
    read.mockResolvedValue({
      jobs: [job()],
      configuration: {
        revision: 'new-local-revision',
        mode: 'local',
        readiness: 'local-runtime-not-ready',
      },
    });
    render(panel());
    await screen.findByText('materials.parser.frozenSettings');
    expect(screen.getByRole('status')).toHaveTextContent('materials.parser.mode.online');
    const record = screen.getByRole('button', { name: 'materials.parser.history' });
    expect(record).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(`materials.parser.taskRevision: ${revision}`)).toBeNull();
    expect(screen.queryByText('researchSettings.mineruRevision: new-local-revision')).toBeNull();
    fireEvent.click(record);
    expect(
      await screen.findByText(`materials.parser.taskRevision: ${revision}`),
    ).toBeInTheDocument();
    expect(
      screen.getByText('researchSettings.mineruRevision: new-local-revision'),
    ).toBeInTheDocument();
    expect(command).not.toHaveBeenCalled();
  });

  it('describes a stopped local job without implying online execution or cancellation', async () => {
    read.mockResolvedValue(state([job({ mode: 'local', status: 'stopped' })]));
    render(panel());
    await screen.findByText('materials.parser.stoppedLocalNotice');
    expect(screen.queryByText('materials.parser.stoppedNotice')).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });

  it('discards a late action response after switching namespace', async () => {
    const pending = deferred<DocumentParseState>();
    command.mockReturnValueOnce(pending.promise);
    const view = render(panel());
    fireEvent.click(await screen.findByRole('button', { name: 'materials.parser.startOnline' }));
    const next: DocumentParseTarget = {
      scope: 'project',
      projectPath: 'fixture-project',
      materialId: target.materialId,
    };
    view.rerender(panel(next));
    await screen.findByRole('button', { name: 'materials.parser.startOnline' });
    await act(async () => {
      pending.resolve(state([job({ reason: 'old namespace action' })]));
    });
    expect(screen.queryByText('old namespace action')).toBeNull();
    expect(command).toHaveBeenCalledExactlyOnceWith({
      target,
      action: 'start',
      expectedConfigRevision: revision,
    });
  });

  it('discards an old-source image after selecting a new source job', async () => {
    const pages = [{ pageIndex: 0, displayPage: 1, previewAssetToken: 'full-page', blocks: [] }];
    read.mockResolvedValue(state([job({ pages })]));
    const image = deferred<{
      mime: 'image/png';
      dataUrl: string;
      sourceByteHash: string;
      pageIndex: number;
    }>();
    asset.mockReturnValueOnce(image.promise);
    render(panel());
    fireEvent.click(await screen.findByRole('button', { name: 'materials.parser.viewPageImage' }));
    read.mockResolvedValue(
      state([
        job({
          jobId: 'a854209e-5593-44c1-ab22-846e544cdf0c',
          pages,
          sourceRevision: 'r2',
          sourceByteHash: 'c'.repeat(64),
        }),
      ]),
    );
    fireEvent.click(screen.getByRole('button', { name: 'materials.parser.refresh' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'materials.parser.viewPageImage' })).toBeEnabled(),
    );
    await act(async () => {
      image.resolve({
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,AA==',
        sourceByteHash: 'a'.repeat(64),
        pageIndex: 0,
      });
    });
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('loads only an explicit full-page token and discards a late image after choosing another page', async () => {
    const pages = [
      { pageIndex: 0, displayPage: 1, previewAssetToken: 'full-page', blocks: [] },
      { pageIndex: 2, displayPage: 3, blocks: [] },
    ];
    read.mockResolvedValue(state([job({ pages })]));
    const image = deferred<{
      mime: 'image/png';
      dataUrl: string;
      sourceByteHash: string;
      pageIndex: number;
    }>();
    asset.mockReturnValueOnce(image.promise);
    render(panel());
    fireEvent.click(await screen.findByRole('button', { name: 'materials.parser.viewPageImage' }));
    expect(asset).toHaveBeenCalledExactlyOnceWith(target, job().jobId, 'full-page');
    fireEvent.change(screen.getByRole('combobox', { name: 'materials.parser.source' }), {
      target: { value: '2' },
    });
    await act(async () => {
      image.resolve({
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,AA==',
        sourceByteHash: 'a'.repeat(64),
        pageIndex: 0,
      });
    });
    expect(screen.queryByRole('img')).toBeNull();
    expect(
      screen.getByRole('heading', { name: 'materials.parser.sourcePage: 3' }),
    ).toBeInTheDocument();
  });

  it('rejects a full-page image response without a concrete page identity', async () => {
    const retained = job({
      pages: [{ pageIndex: 0, displayPage: 1, previewAssetToken: 'full-page', blocks: [] }],
    });
    read.mockResolvedValue(state([retained]));
    asset.mockResolvedValue({
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AA==',
      sourceByteHash: retained.sourceByteHash,
    });
    render(panel());
    fireEvent.click(await screen.findByRole('button', { name: 'materials.parser.viewPageImage' }));
    await screen.findByText('materials.parser.imageFailed');
    expect(screen.queryByRole('img')).toBeNull();
  });
});

it('translates every parser stage, terminal state and source label in both locales', () => {
  const groups = {
    stage: [...DOCUMENT_PARSE_STAGES],
    stageState: ['pending', 'running', 'done', 'failed', 'unknown'],
    status: ['pending', 'running', 'completed', 'failed', 'partial', 'unknown', 'stopped', 'stale'],
    coverage: ['partial', 'unknown'],
    mode: ['local', 'online'],
  };
  const keys = [
    'settings',
    'startLocal',
    'startOnline',
    'stopWaiting',
    'retrySuffix',
    'taskRevision',
    'jobSummary',
    'historyEntry',
    'stoppedLocalNotice',
    'source',
    'sourcePage',
    'sourceImage',
    'figureImage',
    'noPageImage',
    'region',
    'normalizedRegion',
    'pageOnly',
    'detailsTruncated',
    ...Object.entries(groups).flatMap(([group, values]) =>
      values.map((value) => `${group}.${value}`),
    ),
  ];
  for (const locale of ['zh-CN', 'en-US'])
    for (const key of keys) {
      const full = `materials.parser.${key}`;
      expect(translate(locale, full)).not.toBe(full);
    }
});
