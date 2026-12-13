/** Calendar authoring follows the real renderer port/store CAS flow; the preload seam is synthetic. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAuthorGregorianCalendar,
  previewAuthorCalendarMigration,
  sceneGraphSchema,
  scenePlanChangeResultSchema,
  type SceneGraph,
  type ScenePlanChangeInput,
  type ScenePlanChangeResult,
  type SourceRef,
} from '@closure/shared-contracts';
import { CalendarRulesDialog } from '../src/features/structure/CalendarRulesDialog';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { translate } from '../src/shared/i18n/useI18n';

const source = (version = 1): SourceRef => ({
  work: { namespace: 'project', workId: 'work-A', registryId: '12345' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: String(version),
  contentHash: String(version).repeat(64),
});
const graph = (): SceneGraph => sceneGraphSchema.parse({ nodes: [], lines: [], edges: [] });
const conflict = {
  ok: false,
  status: 'conflict',
  code: 'conflict',
  message: 'Source changed',
  effect: 'none',
} as const;
const wire = {
  setting: {
    readScenePlanDocument: vi.fn(async () => ({
      ok: true as const,
      status: 'read' as const,
      source: source(),
      graph: graph(),
    })),
    previewScenePlanChange:
      vi.fn<(input: ScenePlanChangeInput) => Promise<ScenePlanChangeResult>>(),
    commitScenePlanChange: vi.fn<(input: ScenePlanChangeInput) => Promise<ScenePlanChangeResult>>(),
  },
};
function reply(
  input: ScenePlanChangeInput,
  status: 'preview' | 'committed',
): ScenePlanChangeResult {
  const before = useAppStore.getState().sceneGraphCommitted!.graph ?? graph();
  const op = input.change.operation;
  let after = before;
  if (op.kind === 'replace') after = { ...before, narrativeTime: op.next };
  else if (op.kind === 'migrate-calendar') {
    const result = previewAuthorCalendarMigration(before.narrativeTime, op.migration);
    if (!result.ok) throw new Error(result.message);
    after = { ...before, narrativeTime: result.value.after };
  }
  return scenePlanChangeResultSchema.parse({
    ok: true,
    status,
    source: source(status === 'committed' ? 2 : 1),
    graph: after,
  });
}
beforeEach(async () => {
  cleanup();
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  wire.setting.readScenePlanDocument.mockReset();
  wire.setting.previewScenePlanChange.mockReset();
  wire.setting.commitScenePlanChange.mockReset();
  wire.setting.readScenePlanDocument.mockResolvedValue({
    ok: true,
    status: 'read',
    source: source(),
    graph: graph(),
  });
  wire.setting.previewScenePlanChange.mockImplementation(async (input) => reply(input, 'preview'));
  wire.setting.commitScenePlanChange.mockImplementation(async (input) => reply(input, 'committed'));
  Object.defineProperty(window, 'closureDesktop', { configurable: true, value: wire });
  useAppStore.setState({
    currentProject: { path: 'C:/fixture/A', name: 'Fixture', type: 'novel' },
    resolvedLocale: 'en-US',
  });
  await useAppStore.getState().refreshSceneGraph();
});
afterEach(cleanup);
function open() {
  return render(<CalendarRulesDialog open onOpenChange={vi.fn()} />);
}
function newCalendar() {
  fireEvent.click(screen.getByRole('button', { name: 'New calendar from Gregorian rules' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Calendar name' }), {
    target: { value: 'North' },
  });
}

describe('calendar rules real UI/store entry', () => {
  it('previews without writing, then saves the exact preview through the actual CAS store action and reads it back', async () => {
    open();
    newCalendar();
    expect(screen.getByRole('button', { name: 'Save previewed change' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByText(/Preview: 1 retained calendar versions/);
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
    const previewInput = wire.setting.previewScenePlanChange.mock.calls[0][0];
    expect(previewInput.change.expectedSource).toEqual(source());
    fireEvent.click(screen.getByRole('button', { name: 'Save previewed change' }));
    await screen.findByText('Calendar change saved to the current project.');
    expect(wire.setting.commitScenePlanChange).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitScenePlanChange.mock.calls[0][0]).toEqual(previewInput);
    const saved = useAppStore.getState().sceneGraphCommitted!.graph!;
    expect(saved.narrativeTime!.calendars[0].calendarId).toBe('North');
    wire.setting.readScenePlanDocument.mockResolvedValue({
      ok: true,
      status: 'read',
      source: source(2),
      graph: saved,
    });
    await act(async () => {
      await useAppStore.getState().refreshSceneGraph();
    });
    expect(useAppStore.getState().sceneGraphCommitted!.graph).toEqual(saved);
  });
  it('requires a genuine per-anchor migration choice instead of silently replacing referenced rules', async () => {
    const calendar = createAuthorGregorianCalendar({
      workId: 'work-A',
      domainId: 'story',
      revision: '1',
    });
    const before = sceneGraphSchema.parse({
      ...graph(),
      narrativeTime: {
        workId: 'work-A',
        revision: '1',
        calendars: [calendar],
        plans: [],
        anchors: [
          {
            anchorId: 'a1',
            revision: '1',
            domain: calendar.domain,
            calendar: { calendarId: 'gregorian', revision: '1' },
            original: { text: 'First day', precision: 'day', unit: 'day' },
            value: { kind: 'exact', tick: '0', quantum: '86400' },
          },
        ],
      },
    });
    wire.setting.readScenePlanDocument.mockResolvedValue({
      ok: true,
      status: 'read',
      source: source(),
      graph: before,
    });
    await useAppStore.getState().refreshSceneGraph();
    open();
    fireEvent.change(screen.getByRole('combobox', { name: 'Existing calendar version' }), {
      target: { value: JSON.stringify(['gregorian', '1']) },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(wire.setting.previewScenePlanChange).not.toHaveBeenCalled();
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Choose a migration rule for all affected anchors' }),
      { target: { value: 'keep-old' } },
    );
    expect(
      screen.getByRole('combobox', { name: 'Choose a migration rule for all affected anchors' }),
    ).toHaveValue('keep-old');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByText(/Preview: 2 retained calendar versions/);
    expect(wire.setting.previewScenePlanChange.mock.calls[0][0].change.operation).toMatchObject({
      kind: 'migrate-calendar',
      migration: {
        from: { calendarId: 'gregorian', revision: '1' },
        choices: [{ anchorId: 'a1', mode: 'keep-old', nextRevision: '1' }],
      },
    });
    expect(useAppStore.getState().sceneGraphCommitted!.graph).toEqual(before);
  });
  it('retains the form and the actual store proposal after a failed writer', async () => {
    wire.setting.commitScenePlanChange.mockResolvedValue(conflict);
    open();
    newCalendar();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByText(/Preview: 1 retained calendar versions/);
    fireEvent.click(screen.getByRole('button', { name: 'Save previewed change' }));
    await screen.findByText('Source changed');
    expect(screen.getByRole('textbox', { name: 'Calendar name' })).toHaveValue('North');
    expect(useAppStore.getState().scenePlanDraft).not.toBeNull();
    expect(wire.setting.commitScenePlanChange).toHaveBeenCalledTimes(1);
  });
  it('ignores a late preview after project A to B to A instead of reusing old authority', async () => {
    let resolve!: (value: ScenePlanChangeResult) => void;
    wire.setting.previewScenePlanChange.mockReturnValueOnce(
      new Promise((yes) => {
        resolve = yes;
      }),
    );
    open();
    newCalendar();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const old = wire.setting.previewScenePlanChange.mock.calls[0][0];
    await act(async () => {
      useAppStore.setState({ currentProject: { path: 'C:/fixture/B', name: 'B', type: 'novel' } });
      useAppStore.setState({ currentProject: { path: 'C:/fixture/A', name: 'A', type: 'novel' } });
      await useAppStore.getState().refreshSceneGraph();
      resolve(reply(old, 'preview'));
    });
    expect(screen.getByRole('button', { name: 'Save previewed change' })).toBeDisabled();
    expect(screen.queryByText(/Preview: 1 retained calendar versions/)).not.toBeInTheDocument();
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
  });
  it('ships matching English and Chinese labels for every calendar control', () => {
    const keys = [
      'title',
      'create',
      'existing',
      'name',
      'domain',
      'weekLength',
      'weekStart',
      'months',
      'segmentName',
      'days',
      'segmentKind',
      'month',
      'festival',
      'outsideWeek',
      'leapRules',
      'occurrencePeriod',
      'period',
      'residues',
      'addLeap',
      'removeLeap',
      'addSegment',
      'removeSegment',
      'unitsAndEras',
      'cycleYears',
      'ticksPerDay',
      'unitName',
      'unitSize',
      'addUnit',
      'removeUnit',
      'label',
      'startYear',
      'endYear',
      'firstLabel',
      'direction',
      'forward',
      'backward',
      'addEra',
      'removeEra',
      'affected',
      'applyAll',
      'perAnchor',
      'mode.keep-old',
      'mode.preserve-date',
      'mode.preserve-coordinate',
      'year',
      'day',
      'checkDate',
      'preview',
      'apply',
      'saved',
      'stale',
      'discard',
      'close',
    ];
    for (const locale of ['en-US', 'zh-CN'])
      for (const key of keys)
        expect(translate(locale, `authorCalendar.${key}`)).not.toBe(`authorCalendar.${key}`);
  });
  it('rejects an out-of-contract date at the existing parser before calling the pure date engine', async () => {
    open();
    newCalendar();
    fireEvent.click(
      screen.getByRole('button', { name: 'Check a date against these rules', expanded: false }),
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Year' }), {
      target: { value: '9'.repeat(42) },
    });
    const submitBtn = screen
      .getAllByRole('button', { name: 'Check a date against these rules' })
      .find((btn) => !btn.hasAttribute('aria-expanded'))!;
    fireEvent.click(submitBtn);
    await screen.findByText('This date is not valid under these rules.');
    expect(wire.setting.previewScenePlanChange).not.toHaveBeenCalled();
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
  });
  it('invalidates a checked date answer whenever the checked year or day changes', async () => {
    open();
    newCalendar();
    fireEvent.click(
      screen.getByRole('button', { name: 'Check a date against these rules', expanded: false }),
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Year' }), { target: { value: '0' } });
    const clickCheck = () => {
      const submitBtn = screen
        .getAllByRole('button', { name: 'Check a date against these rules' })
        .find((btn) => !btn.hasAttribute('aria-expanded'))!;
      fireEvent.click(submitBtn);
    };
    clickCheck();
    await screen.findByText('This date is valid under the draft rules.');
    fireEvent.change(screen.getByRole('textbox', { name: 'Day' }), { target: { value: '2' } });
    expect(screen.queryByText('This date is valid under the draft rules.')).not.toBeInTheDocument();
    clickCheck();
    await screen.findByText('This date is valid under the draft rules.');
    fireEvent.change(screen.getByRole('textbox', { name: 'Year' }), { target: { value: '2' } });
    expect(screen.queryByText('This date is valid under the draft rules.')).not.toBeInTheDocument();
  });
});
