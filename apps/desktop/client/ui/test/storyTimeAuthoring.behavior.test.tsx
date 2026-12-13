/** Real Structure -> inspector -> typed preload CAS -> qualified reload, including late replies. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  episodeOutlinesSchema,
  readScenePlanDocumentResultSchema,
  sceneGraphSchema,
  scenePlanChangeInputSchema,
  scenePlanChangeResultSchema,
  validateAuthorTimeReplacement,
  queryScenePlanTime,
  type SceneGraph,
  type ScenePlanChangeInput,
  type ScenePlanChangeResult,
  type SourceRef,
} from '@closure/shared-contracts';
import { authorGraph } from '../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { StructurePage } from '../src/features/structure/StructurePage';
import { resetSceneDetailPaneState } from '../src/features/structure/sceneDetailPaneState';
import {
  calendarEngine,
  storyItems,
  timePercent,
  geometryChange,
  planDraft,
  buildPlanChange,
} from '../src/features/structure/storyTimeModel';
import { translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import enStructure from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhStructure from '../src/shared/i18n/zh-CN/outline.yaml?raw';

const project = (path = 'C:/fixture/A') => ({ path, name: 'Fixture', type: 'novel' as const });
const source = (version = 1): SourceRef => ({
  work: { namespace: 'project', workId: 'novel-a', registryId: '12345' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: String(version),
  contentHash: String(version % 10).repeat(64),
});
const episodes = episodeOutlinesSchema.parse([
  { id: 'episode', index: 0, title: 'Harbor chapter' },
  { id: 'later', index: 1, title: 'Later chapter' },
]);
function fixture(): SceneGraph {
  const g = authorGraph();
  g.nodes[0].title = 'Unplanned';
  g.nodes[1].title = 'Harbor';
  g.narrativeTime!.anchors.forEach((a) => {
    a.original.precision =
      a.value.kind === 'approximate'
        ? 'approximate'
        : a.value.kind === 'unknown'
          ? 'unknown'
          : 'day';
  });
  g.narrativeTime!.plans[0].original.precision = 'subday';
  g.narrativeTime!.anchors[0].original.precision = 'subday';
  g.narrativeTime!.anchors[0].original.unit = 'hour';
  g.narrativeTime!.anchors[0].value = { kind: 'exact', tick: '0', quantum: '100' };
  return sceneGraphSchema.parse(g);
}
let disk: SceneGraph;
let version: number;
function accepted(input: ScenePlanChangeInput): ScenePlanChangeResult {
  const { change } = scenePlanChangeInputSchema.parse(input);
  expect(change.expectedSource).toEqual(source(version));
  if (change.operation.kind !== 'replace') throw new Error('Expected author replacement');
  const valid = validateAuthorTimeReplacement(disk.narrativeTime, change.operation.next);
  expect(valid.ok).toBe(true);
  const bindings = new Map(change.operation.bindings.map((b) => [b.sceneId, b.planId]));
  disk = sceneGraphSchema.parse({
    ...disk,
    narrativeTime: change.operation.next,
    nodes: disk.nodes.map((n) => {
      if (!bindings.has(n.id)) return n;
      const { timePlanRef: _before, ...rest } = n;
      const planId = bindings.get(n.id);
      return planId ? { ...rest, timePlanRef: { planId } } : rest;
    }),
  });
  version++;
  return scenePlanChangeResultSchema.parse({
    ok: true,
    status: 'committed',
    graph: disk,
    source: source(version),
  });
}
const wire = {
  setting: {
    readScenePlanDocument: vi.fn(async () =>
      readScenePlanDocumentResultSchema.parse({
        ok: true,
        status: 'read',
        graph: disk,
        source: source(version),
        episodeOutlines: episodes,
      }),
    ),
    commitScenePlanChange: vi.fn<(input: ScenePlanChangeInput) => Promise<ScenePlanChangeResult>>(
      async (input) => accepted(input),
    ),
    commitSceneGraphStructure: vi.fn(),
    syncField: vi.fn(),
  },
};
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const editor = () => within(document.querySelector<HTMLElement>('[data-time-plan-editor]')!);
const t = (key: string) => translate('en-US', `structure.time.${key}`);
function openTime() {
  fireEvent.click(screen.getByRole('tab', { name: t('storyOrder') }));
  fireEvent.click(screen.getByRole('button', { name: 'Select time plan for Harbor' }));
}
function openUnlocatedTime() {
  fireEvent.click(screen.getByRole('tab', { name: t('storyOrder') }));
  fireEvent.click(screen.getByRole('button', { name: 'Harbor' }));
}
const planExpression = () => editor().getByLabelText(t('original')) as HTMLTextAreaElement;
function save() {
  fireEvent.click(editor().getByRole('button', { name: t('save') }));
}
async function settled() {
  await vi.waitFor(() => expect(useAppStore.getState().sceneGraphWritePending).toBe(false));
}
beforeEach(async () => {
  cleanup();
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  resetSceneDetailPaneState();
  disk = fixture();
  version = 1;
  wire.setting.readScenePlanDocument.mockClear();
  wire.setting.commitScenePlanChange.mockReset();
  wire.setting.commitScenePlanChange.mockImplementation(async (input) => accepted(input));
  wire.setting.commitSceneGraphStructure.mockClear();
  wire.setting.syncField.mockClear();
  Object.defineProperty(window, 'closureDesktop', { configurable: true, value: wire });
  useAppStore.setState({
    currentProject: project(),
    resolvedLocale: 'en-US',
    agentSessionId: null,
    selectedNodeId: null,
    structureZonesCollapsed: { causal: false, workbench: false },
    canvasZoom: 1,
  });
  await useAppStore.getState().refreshSceneGraph();
  useAppStore.setState({
    creativeFields: {
      ...useAppStore.getState().creativeFields,
      episode_outlines: episodes,
      asset_cards: [{ id: 'hero', name: 'Captain', type: 'character' }],
    },
  });
});
afterEach(cleanup);

describe('Structure story-time authoring', () => {
  it('opens the calendar manager from the Structure toolbar', () => {
    render(<StructurePage />);
    fireEvent.click(
      screen.getByRole('button', { name: translate('en-US', 'authorCalendar.title') }),
    );
    expect(screen.getByRole('dialog')).toHaveTextContent(
      translate('en-US', 'authorCalendar.title'),
    );
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
  });
  it('shares selection and inspector across orders without advancing reading state or changing chapter placement', () => {
    render(<StructurePage />);
    const before = structuredClone(disk.nodes);
    const reading = useAppStore.getState().nativeAuthorReadBySession;
    openTime();
    expect(useAppStore.getState().selectedNodeId).toBe('scene');
    fireEvent.click(screen.getByRole('tab', { name: t('chapterOrder') }));
    expect(document.querySelector('.scene-card--selected')).not.toBeNull();
    expect(useAppStore.getState().selectedNodeId).toBe('scene');
    expect(useAppStore.getState().nativeAuthorReadBySession).toBe(reading);
    expect(disk.nodes).toEqual(before);
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
  });
  it('edits calendar dates and expressions through the actual save, then reloads the saved plan', async () => {
    const view = render(<StructurePage />);
    openTime();
    const placement = structuredClone(disk.nodes[1].presentationOrder);
    fireEvent.change(planExpression(), { target: { value: 'Second day at the harbor' } });
    fireEvent.change(editor().getByLabelText(t('day')), { target: { value: '2' } });
    save();
    await settled();
    expect(wire.setting.commitScenePlanChange).toHaveBeenCalledTimes(1);
    const resolved = queryScenePlanTime(disk, {
      workId: 'novel-a',
      query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } },
    });
    expect(
      resolved.ok &&
        resolved.value.status === 'resolved' &&
        resolved.value.effective.kind === 'point' &&
        resolved.value.effective.at.value,
    ).toMatchObject({ kind: 'exact', tick: '1000' });
    expect(disk.nodes[1].presentationOrder).toEqual(placement);
    expect(disk.nodes[1].storyTime).toBe(9);
    expect(wire.setting.syncField).not.toHaveBeenCalled();
    view.unmount();
    await act(async () => {
      await useAppStore.getState().refreshSceneGraph();
    });
    render(<StructurePage />);
    expect(planExpression().value).toBe('Second day at the harbor');
    expect(editor().getByLabelText(t('day'))).toHaveValue('2');
  });
  it('preserves focused newer input after a late successful save and saves that next generation', async () => {
    const held = deferred<ScenePlanChangeResult>();
    wire.setting.commitScenePlanChange.mockReturnValueOnce(held.promise);
    render(<StructurePage />);
    openTime();
    fireEvent.change(planExpression(), { target: { value: 'Submitted expression' } });
    save();
    const request = wire.setting.commitScenePlanChange.mock.calls[0][0];
    expect(useAppStore.getState().sceneGraphWritePending).toBe(true);
    planExpression().focus();
    fireEvent.change(planExpression(), { target: { value: 'Still typing after submit' } });
    await act(async () => {
      held.resolve(accepted(request));
      await held.promise;
    });
    await settled();
    expect(planExpression()).toHaveValue('Still typing after submit');
    expect(document.activeElement).toBe(planExpression());
    expect(editor().getByRole('status')).toHaveTextContent(t('savedEarlier'));
    save();
    await settled();
    expect(disk.narrativeTime!.plans.find((p) => p.planId === 'point')!.original.text).toBe(
      'Still typing after submit',
    );
  });
  it('retains focused input on an external source refresh and requires explicit discard before editing from it', async () => {
    render(<StructurePage />);
    openTime();
    planExpression().focus();
    fireEvent.change(planExpression(), { target: { value: 'Local draft' } });
    disk.narrativeTime!.plans[0].original.text = 'External plan';
    version++;
    await act(async () => {
      await useAppStore.getState().refreshSceneGraph();
    });
    expect(planExpression()).toHaveValue('Local draft');
    expect(document.activeElement).toBe(planExpression());
    expect(editor().getByRole('button', { name: t('save') })).toBeDisabled();
    fireEvent.click(editor().getByRole('button', { name: t('useSaved') }));
    expect(planExpression()).toHaveValue('External plan');
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
  });
  it('restores the saved scene binding along with the fields when discarding a stale local form', async () => {
    render(<StructurePage />);
    openTime();
    fireEvent.change(planExpression(), { target: { value: 'Local expression' } });
    fireEvent.change(editor().getByLabelText(t('binding')), { target: { value: '' } });
    disk.nodes[1].timePlanRef = { planId: 'interval' };
    version++;
    await act(async () => {
      await useAppStore.getState().refreshSceneGraph();
    });
    fireEvent.click(editor().getByRole('button', { name: t('useSaved') }));
    expect(editor().getByLabelText(t('binding'))).toHaveValue('interval');
    expect(planExpression()).toHaveValue(disk.narrativeTime!.plans[1].original.text);
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
  });
  it('edits an uncalendared coordinate without assigning the first available calendar or changing its domain', async () => {
    const anchor = disk.narrativeTime!.anchors[0];
    delete anchor.calendar;
    anchor.domain.domainId = 'unmapped';
    anchor.value = { kind: 'exact', tick: '9999999999999999999999999999999999', quantum: '100' };
    disk.narrativeTime!.plans = disk.narrativeTime!.plans.filter((plan) => plan.planId === 'point');
    await useAppStore.getState().refreshSceneGraph();
    render(<StructurePage />);
    openTime();
    expect(editor().getByLabelText(t('calendar'))).toHaveValue('');
    expect(editor().getByLabelText(t('tickCoordinate'))).toHaveValue(anchor.value.tick);
    expect(editor().queryByLabelText(t('year'))).not.toBeInTheDocument();
    fireEvent.change(planExpression(), { target: { value: 'An unmapped instant' } });
    save();
    await settled();
    const item = storyItems(disk).find((i) => i.node.id === 'scene')!;
    expect(item.endpoints[0].basis.anchor).toMatchObject({
      domain: anchor.domain,
      value: anchor.value,
    });
    expect(item.endpoints[0].basis.anchor).not.toHaveProperty('calendar');
    expect(disk.narrativeTime!.calendars).toHaveLength(1);
    // Changing calendar is a separate, explicit action with dates re-entered there.
    const calendar = disk.narrativeTime!.calendars[0];
    fireEvent.change(editor().getByLabelText(t('calendar')), {
      target: { value: JSON.stringify([calendar.calendarId, calendar.revision]) },
    });
    fireEvent.change(editor().getByLabelText(t('year')), { target: { value: '0' } });
    fireEvent.change(editor().getByLabelText(t('day')), { target: { value: '1' } });
    fireEvent.change(editor().getByLabelText(t('timeOfDay')), { target: { value: '0' } });
    save();
    await settled();
    expect(
      storyItems(disk).find((i) => i.node.id === 'scene')!.endpoints[0].basis.anchor,
    ).toMatchObject({
      domain: calendar.domain,
      calendar: { calendarId: calendar.calendarId, revision: calendar.revision },
    });
  });
  it('keeps each interval endpoint in its own saved calendar revision when editing the expression', async () => {
    disk.nodes[1].timePlanRef = { planId: 'interval' };
    const carrier = disk.narrativeTime!,
      calendar = structuredClone(carrier.calendars[0]);
    calendar.revision = 'second';
    carrier.calendars.push(calendar);
    carrier.anchors[1].calendar = { calendarId: calendar.calendarId, revision: calendar.revision };
    const before = structuredClone(carrier.anchors.slice(0, 2));
    await useAppStore.getState().refreshSceneGraph();
    render(<StructurePage />);
    fireEvent.click(screen.getByRole('tab', { name: t('storyOrder') }));
    fireEvent.click(screen.getByRole('button', { name: 'Harbor' }));
    expect(editor().getByLabelText(t('calendar'))).toHaveValue('');
    fireEvent.change(planExpression(), { target: { value: 'Interval with retained calendars' } });
    save();
    await settled();
    const endpoints = storyItems(disk).find((i) => i.node.id === 'scene')!.endpoints;
    for (let i = 0; i < 2; i++)
      expect(endpoints[i].basis.anchor).toMatchObject({
        domain: before[i].domain,
        calendar: before[i].calendar,
        value: before[i].value,
      });
    expect(storyItems(disk).find((i) => i.node.id === 'scene')!.group).toBeUndefined();
  });
  it('retains conflict drafts, reads back without pretending receipt, then explicitly adopts the current plan', async () => {
    wire.setting.commitScenePlanChange.mockResolvedValueOnce({
      ok: false,
      status: 'conflict',
      code: 'conflict',
      message: 'Source changed',
      effect: 'none',
    });
    render(<StructurePage />);
    openTime();
    fireEvent.change(planExpression(), { target: { value: 'Retained conflict draft' } });
    save();
    await settled();
    expect(planExpression()).toHaveValue('Retained conflict draft');
    expect(useAppStore.getState().scenePlanDraft).not.toBeNull();
    expect(editor().getByRole('button', { name: t('save') })).toBeDisabled();
    expect(wire.setting.readScenePlanDocument.mock.calls.length).toBeGreaterThan(1);
    fireEvent.click(
      screen.getByRole('button', { name: translate('en-US', 'structure.save.discard') }),
    );
    expect(useAppStore.getState().scenePlanDraft).toBeNull();
    expect(planExpression()).not.toHaveValue('Retained conflict draft');
    expect(wire.setting.commitScenePlanChange).toHaveBeenCalledTimes(1);
  });
  it('keeps a transport-error draft visible through an inspector remount', async () => {
    wire.setting.commitScenePlanChange.mockRejectedValueOnce(new Error('Transport disconnected'));
    const view = render(<StructurePage />);
    openTime();
    fireEvent.change(planExpression(), { target: { value: 'Unconfirmed author expression' } });
    save();
    await settled();
    view.unmount();
    render(<StructurePage />);
    expect(planExpression()).toHaveValue('Unconfirmed author expression');
    expect(editor().getByRole('button', { name: t('save') })).toBeDisabled();
    expect(disk.narrativeTime!.plans[0].original.text).not.toBe('Unconfirmed author expression');
  });
  it('isolates A to B to A and drops an old save echo even when scene IDs are reused', async () => {
    const held = deferred<ScenePlanChangeResult>();
    wire.setting.commitScenePlanChange.mockReturnValueOnce(held.promise);
    render(<StructurePage />);
    openTime();
    fireEvent.change(planExpression(), { target: { value: 'Old A flight' } });
    save();
    const oldGraph = structuredClone(disk);
    await act(async () => {
      useAppStore.setState({ currentProject: project('C:/fixture/B') });
      useAppStore.setState({ currentProject: project() });
      disk = fixture();
      disk.narrativeTime!.plans[0].original.text = 'New A session';
      version = 4;
      await useAppStore.getState().refreshSceneGraph();
    });
    openTime();
    expect(planExpression()).toHaveValue('New A session');
    await act(async () => {
      held.resolve({ ok: true, status: 'committed', graph: oldGraph, source: source(2) });
      await held.promise;
    });
    expect(planExpression()).toHaveValue('New A session');
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(4));
    expect(useAppStore.getState().lastAuthorTimeEdit).toBeNull();
  });
  it('creates and binds a separate unknown plan, then binds and unbinds an existing plan', async () => {
    render(<StructurePage />);
    openTime();
    fireEvent.click(editor().getByRole('button', { name: t('newPlan') }));
    fireEvent.change(planExpression(), { target: { value: 'Night, date unknown' } });
    fireEvent.change(editor().getByLabelText(t('certainty')), { target: { value: 'unknown' } });
    fireEvent.change(editor().getByLabelText(t('reason')), { target: { value: 'No date given' } });
    save();
    await settled();
    expect(disk.nodes[1].timePlanRef?.planId).not.toBe('point');
    expect(storyItems(disk).find((i) => i.node.id === 'scene')?.group).toBeUndefined();
    fireEvent.change(editor().getByLabelText(t('binding')), { target: { value: 'interval' } });
    fireEvent.click(editor().getByRole('button', { name: t('bind') }));
    await settled();
    expect(disk.nodes[1].timePlanRef?.planId).toBe('interval');
    fireEvent.change(editor().getByLabelText(t('binding')), { target: { value: '' } });
    fireEvent.click(editor().getByRole('button', { name: t('bind') }));
    await settled();
    expect(disk.nodes[1]).not.toHaveProperty('timePlanRef');
  });
  it('uses actual scene associations for filters and keeps the selected inspector', () => {
    render(<StructurePage />);
    openTime();
    fireEvent.change(screen.getByLabelText(t('filterAsset')), { target: { value: 'hero' } });
    expect(document.querySelector('[data-story-time-canvas]')).not.toHaveTextContent('Unplanned');
    expect(useAppStore.getState().selectedNodeId).toBe('scene');
    expect(planExpression()).toBeDefined();
    expect(screen.getByLabelText(t('filterAsset'))).toHaveTextContent('Captain');
  });
  it('saves interval uncertainty and a relative expression without inventing a start time', async () => {
    render(<StructurePage />);
    openTime();
    fireEvent.change(editor().getByLabelText(t('kind')), { target: { value: 'interval' } });
    const ends = editor().getAllByRole('group');
    const start = within(
      ends.find(
        (e) => e.tagName === 'FIELDSET' && e.querySelector('legend')?.textContent === t('start'),
      )!,
    );
    const end = within(
      ends.find(
        (e) => e.tagName === 'FIELDSET' && e.querySelector('legend')?.textContent === t('end'),
      )!,
    );
    fireEvent.change(start.getByLabelText(t('certainty')), { target: { value: 'approximate' } });
    fireEvent.click(start.getByLabelText(t('lower')));
    fireEvent.click(start.getByLabelText(t('upper')));
    fireEvent.change(start.getAllByLabelText(t('year'))[0], { target: { value: '0' } });
    fireEvent.change(start.getAllByLabelText(t('day'))[0], { target: { value: '1' } });
    fireEvent.change(start.getAllByLabelText(t('timeOfDay'))[0], { target: { value: '0' } });
    fireEvent.change(start.getAllByLabelText(t('year'))[1], { target: { value: '0' } });
    fireEvent.change(start.getAllByLabelText(t('day'))[1], { target: { value: '1' } });
    fireEvent.change(start.getAllByLabelText(t('timeOfDay'))[1], { target: { value: '0' } });
    fireEvent.change(end.getByLabelText(t('certainty')), { target: { value: 'unknown' } });
    fireEvent.change(end.getByLabelText(t('reason')), {
      target: { value: 'Journey ends when ready' },
    });
    save();
    await settled();
    let plan = disk.narrativeTime!.plans.find((p) => p.planId === 'point')!;
    expect(plan.kind).toBe('interval');
    expect(storyItems(disk).find((i) => i.node.id === 'scene')?.group).toBeUndefined();
    fireEvent.change(editor().getByLabelText(t('kind')), { target: { value: 'relative' } });
    fireEvent.change(editor().getByLabelText(t('reference')), { target: { value: 'unknown' } });
    fireEvent.change(editor().getByLabelText(t('offset')), { target: { value: '3' } });
    fireEvent.change(planExpression(), {
      target: { value: 'Three days after the uncertain arrival' },
    });
    save();
    await settled();
    plan = disk.narrativeTime!.plans.find((p) => p.planId === 'point')!;
    expect(plan).toMatchObject({
      kind: 'relative',
      relative: { offset: { amount: '3', unit: 'day' } },
    });
    expect(storyItems(disk).find((i) => i.node.id === 'scene')?.group).toBeUndefined();
  });
  it('retains the same draft across detail tabs and adopts a clean refreshed calendar set', async () => {
    render(<StructurePage />);
    openTime();
    fireEvent.change(planExpression(), { target: { value: 'Tab-local draft' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Summary' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Time plan' }));
    expect(planExpression()).toHaveValue('Tab-local draft');
    fireEvent.click(editor().getByRole('button', { name: t('useSaved') }));
    const next = structuredClone(disk.narrativeTime!.calendars[0]);
    next.calendarId = 'Another calendar';
    disk.narrativeTime!.calendars.push(next);
    version++;
    await act(async () => {
      await useAppStore.getState().refreshSceneGraph();
    });
    await vi.waitFor(() =>
      expect(editor().getByLabelText(t('calendar'))).toHaveTextContent('Another calendar'),
    );
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
  });
  it('moves a precise author plan by a real drag/drop and undoes only the last acknowledged edit', async () => {
    render(<StructurePage />);
    openTime();
    const before = structuredClone(disk);
    const reading = useAppStore.getState().nativeAuthorReadBySession;
    const types: string[] = [];
    const dataTransfer = {
      types,
      setData: (type: string) => types.push(type),
      effectAllowed: 'move',
    };
    const bar = screen.getByRole('button', { name: 'Select time plan for Harbor' });
    const track = bar.closest('.closure-story-time__track')!;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 1000 } as DOMRect);
    const dragStart = new MouseEvent('dragstart', { bubbles: true, clientX: 100 });
    Object.defineProperty(dragStart, 'dataTransfer', { value: dataTransfer });
    fireEvent(bar, dragStart);
    const drop = new MouseEvent('drop', { bubbles: true, clientX: 200 });
    Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer });
    fireEvent(track, drop);
    await settled();
    expect(wire.setting.commitScenePlanChange).toHaveBeenCalledTimes(1);
    expect(storyItems(disk).find((i) => i.node.id === 'scene')!.lower).toBeGreaterThan(0n);
    expect(disk.nodes).toEqual(before.nodes);
    expect(useAppStore.getState().nativeAuthorReadBySession).toBe(reading);
    fireEvent.click(screen.getByRole('button', { name: t('undo') }));
    await settled();
    expect(disk.narrativeTime).toEqual(before.narrativeTime);
    expect(screen.getByRole('button', { name: t('undo') })).toBeDisabled();
  });
  it('cleans cancelled drags and rejects a held gesture after the source changes', async () => {
    render(<StructurePage />);
    openTime();
    const bar = screen.getByRole('button', { name: 'Select time plan for Harbor' });
    const track = bar.closest('.closure-story-time__track')!;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 1000 } as DOMRect);
    const types: string[] = [],
      dataTransfer = { types, setData: (type: string) => types.push(type), effectAllowed: 'move' };
    const drag = (target: Element, name: string, clientX: number) => {
      const event = new MouseEvent(name, { bubbles: true, clientX });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      fireEvent(target, event);
    };
    for (const cancel of ['dragend', 'blur']) {
      drag(bar, 'dragstart', 100);
      fireEvent(window, new Event(cancel));
      drag(track, 'drop', 200);
      expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
    }
    drag(bar, 'dragstart', 100);
    version++;
    await act(async () => {
      await useAppStore.getState().refreshSceneGraph();
    });
    drag(track, 'drop', 200);
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
    expect(screen.getByText(t('sourceChanged'))).toBeInTheDocument();
  });
  it('pans by at least one tick after zooming the visible domain to one tick', () => {
    render(<StructurePage />);
    openTime();
    const domain = document.querySelector<HTMLElement>('[data-time-domain]')!;
    const ruler = domain.querySelector<HTMLElement>('.closure-story-time__ruler')!;
    for (let i = 0; i < 20; i++) fireEvent.wheel(domain, { ctrlKey: true, deltaY: -1 });
    const before = ruler.textContent;
    fireEvent.click(within(domain).getByRole('button', { name: t('next') }));
    expect(ruler.textContent).not.toBe(before);
  });
  it('retains a draft per scene across switches and inspector closing, then clears it on project A to B to A', async () => {
    render(<StructurePage />);
    openTime();
    fireEvent.change(planExpression(), { target: { value: 'Harbor draft survives navigation' } });
    await act(async () => {
      useAppStore.getState().setSelectedNodeId('fork');
    });
    await act(async () => {
      useAppStore.getState().setSelectedNodeId('scene');
    });
    expect(planExpression()).toHaveValue('Harbor draft survives navigation');
    await act(async () => {
      useAppStore.getState().setSelectedNodeId(null);
    });
    openTime();
    expect(planExpression()).toHaveValue('Harbor draft survives navigation');
    await act(async () => {
      useAppStore.setState({ currentProject: project('C:/fixture/B') });
      runProjectResets();
      useAppStore.setState({ currentProject: project() });
      await useAppStore.getState().refreshSceneGraph();
    });
    openTime();
    expect(planExpression()).not.toHaveValue('Harbor draft survives navigation');
    expect(planExpression()).toHaveValue(disk.narrativeTime!.plans[0].original.text);
  });
  it('keeps a newer binding selection through a late save echo and a source refresh', async () => {
    const held = deferred<ScenePlanChangeResult>();
    wire.setting.commitScenePlanChange.mockReturnValueOnce(held.promise);
    render(<StructurePage />);
    openTime();
    fireEvent.change(editor().getByLabelText(t('binding')), { target: { value: 'interval' } });
    fireEvent.click(editor().getByRole('button', { name: t('bind') }));
    const request = wire.setting.commitScenePlanChange.mock.calls[0][0];
    fireEvent.change(editor().getByLabelText(t('binding')), { target: { value: '' } });
    await act(async () => {
      held.resolve(accepted(request));
      await held.promise;
    });
    await settled();
    expect(editor().getByLabelText(t('binding'))).toHaveValue('');
    disk.nodes[1].timePlanRef = { planId: 'point' };
    version++;
    await act(async () => {
      await useAppStore.getState().refreshSceneGraph();
    });
    expect(editor().getByLabelText(t('binding'))).toHaveValue('');
    expect(editor().getByRole('button', { name: t('bind') })).toBeEnabled();
    expect(disk.nodes[1].timePlanRef).toEqual({ planId: 'point' });
  });
  it('recovers a retained null binding after a failed unbind instead of showing the committed plan', async () => {
    wire.setting.commitScenePlanChange.mockResolvedValueOnce({
      ok: false,
      status: 'conflict',
      code: 'conflict',
      message: 'Source changed',
      effect: 'none',
    });
    const view = render(<StructurePage />);
    openTime();
    expect(editor().getByLabelText(t('binding'))).toHaveValue('point');
    fireEvent.change(editor().getByLabelText(t('binding')), { target: { value: '' } });
    fireEvent.click(editor().getByRole('button', { name: t('bind') }));
    await settled();
    expect(useAppStore.getState().scenePlanDraft).not.toBeNull();
    view.unmount();
    render(<StructurePage />);
    expect(editor().getByLabelText(t('binding'))).toHaveValue('');
    expect(disk.nodes[1].timePlanRef).toEqual({ planId: 'point' });
  });
  it('leaves new dates blank and preserves approximate metadata when its calendar basis changes', async () => {
    const second = structuredClone(disk.narrativeTime!.calendars[0]);
    second.revision = 'second';
    disk.narrativeTime!.calendars.push(second);
    version++;
    await act(async () => {
      await useAppStore.getState().refreshSceneGraph();
    });
    render(<StructurePage />);
    openTime();
    fireEvent.click(editor().getByRole('button', { name: t('newPlan') }));
    expect(editor().getByLabelText(t('year'))).toHaveValue('');
    expect(editor().getByLabelText(t('day'))).toHaveValue('');
    expect(editor().getByLabelText(t('timeOfDay'))).toHaveValue('');
    fireEvent.change(editor().getByLabelText(t('endpointOriginal')), {
      target: { value: 'Around first light' },
    });
    fireEvent.change(editor().getByLabelText(t('certainty')), { target: { value: 'approximate' } });
    fireEvent.change(editor().getAllByLabelText(t('precision'))[0], {
      target: { value: 'approximate' },
    });
    fireEvent.change(editor().getAllByLabelText(t('precision'))[1], {
      target: { value: 'approximate' },
    });
    fireEvent.click(editor().getByLabelText(t('lower')));
    fireEvent.click(editor().getByLabelText(t('upper')));
    for (const input of editor().getAllByLabelText(t('year')))
      fireEvent.change(input, { target: { value: '0' } });
    for (const input of editor().getAllByLabelText(t('day')))
      fireEvent.change(input, { target: { value: '1' } });
    for (const input of editor().getAllByLabelText(t('timeOfDay')))
      fireEvent.change(input, { target: { value: '0' } });
    fireEvent.change(editor().getByLabelText(t('calendar')), {
      target: { value: JSON.stringify([second.calendarId, second.revision]) },
    });
    expect(editor().getByLabelText(t('certainty'))).toHaveValue('approximate');
    expect(editor().getAllByLabelText(t('precision'))[0]).toHaveValue('approximate');
    expect(editor().getAllByLabelText(t('precision'))[1]).toHaveValue('approximate');
    expect(editor().getByLabelText(t('endpointOriginal'))).toHaveValue('Around first light');
    expect(editor().getByLabelText(t('resolution'))).toHaveValue('day');
    for (const input of editor().getAllByLabelText(t('year'))) expect(input).toHaveValue('');
    for (const input of editor().getAllByLabelText(t('day'))) expect(input).toHaveValue('');
    for (const input of editor().getAllByLabelText(t('timeOfDay'))) expect(input).toHaveValue('');
    for (const input of editor().getAllByLabelText(t('year')))
      fireEvent.change(input, { target: { value: '0' } });
    for (const input of editor().getAllByLabelText(t('day')))
      fireEvent.change(input, { target: { value: '1' } });
    for (const input of editor().getAllByLabelText(t('timeOfDay')))
      fireEvent.change(input, { target: { value: '0' } });
    save();
    await settled();
    const planId = disk.nodes[1].timePlanRef!.planId;
    const plan = disk.narrativeTime!.plans.find((item) => item.planId === planId)!;
    expect(plan.kind).toBe('point');
    const anchor = disk.narrativeTime!.anchors.find(
      (item) => item.anchorId === (plan.kind === 'point' ? plan.at.anchorId : ''),
    )!;
    expect(anchor.domain).toEqual(second.domain);
    expect(anchor.calendar).toEqual({ calendarId: second.calendarId, revision: second.revision });
    expect(anchor.original).toMatchObject({ text: 'Around first light', precision: 'approximate' });
    expect(anchor.value).toMatchObject({ kind: 'approximate', quantum: '1000' });
  });
  it('hides the independent calendar in relative mode and shows the anchor revision, precision, bounds and context', async () => {
    disk.nodes[1].timePlanRef = { planId: 'relative' };
    await useAppStore.getState().refreshSceneGraph();
    render(<StructurePage />);
    openUnlocatedTime();
    expect(editor().queryByLabelText(t('calendar'))).not.toBeInTheDocument();
    expect(editor().getByText(/^Reference detail:/)).toHaveTextContent('unknown (原文未给日期)');
    expect(editor().getByText(/^Reference detail:/)).toHaveTextContent('precision Unknown');
    expect(editor().getByText(/^Reference detail:/)).toHaveTextContent(
      'four-suns · calendar 1 · story (1)',
    );
    const units = editor()
      .getAllByLabelText(t('unit'))
      .find((element) => element.tagName === 'SELECT')!;
    expect([...units.querySelectorAll('option')].map((option) => option.value)).toEqual([
      'day',
      'week',
      'hour',
      'minute',
      'tick',
      'month',
      'year',
    ]);
    expect(
      editor().getByText(/^The inner relative expression keeps its own uncertainty:/),
    ).toHaveTextContent('三天后 (Day, Day)');
  });
  it('preserves an unsupported saved relative expression but blocks a newly incompatible reference', async () => {
    disk.nodes[1].timePlanRef = { planId: 'relative' };
    delete disk.narrativeTime!.anchors.find((anchor) => anchor.anchorId === 'unknown')!.calendar;
    delete disk.narrativeTime!.anchors.find((anchor) => anchor.anchorId === 'approximate')!
      .calendar;
    version++;
    await useAppStore.getState().refreshSceneGraph();
    render(<StructurePage />);
    openUnlocatedTime();
    expect(editor().getByText(/^The saved relative plan is preserved/)).toBeInTheDocument();
    expect(
      editor()
        .getAllByLabelText(t('unit'))
        .find((element) => element.tagName === 'SELECT'),
    ).toHaveTextContent(t('unsupported'));
    expect(editor().getByRole('button', { name: t('save') })).toBeEnabled();
    fireEvent.change(editor().getByLabelText(t('reference')), { target: { value: 'approximate' } });
    expect(editor().getByRole('alert')).toHaveTextContent(t('relativeNeedsCalendar'));
    expect(editor().getByRole('button', { name: t('save') })).toBeDisabled();
  });
});

describe('story-time domain and precision contracts', () => {
  it('keeps huge exact ticks safe, separates domain/calendar revisions and never places ordinals as elapsed time', () => {
    const g = fixture();
    const c = g.narrativeTime!;
    const a = structuredClone(c.anchors[0]);
    delete a.calendar;
    a.anchorId = 'huge';
    a.value = { kind: 'exact', tick: '9999999999999999999999999999999999', quantum: '1' };
    c.anchors.push(a);
    c.plans.push({
      ...c.plans[0],
      planId: 'huge',
      kind: 'point',
      at: { anchorId: a.anchorId, revision: a.revision },
    });
    g.nodes.push({ ...g.nodes[1], id: 'huge', timePlanRef: { planId: 'huge' } });
    const b = structuredClone(a);
    b.anchorId = 'other';
    b.domain.revision = 'other';
    c.anchors.push(b);
    c.plans.push({
      ...c.plans[0],
      planId: 'other',
      kind: 'point',
      at: { anchorId: b.anchorId, revision: b.revision },
    });
    g.nodes.push({ ...g.nodes[1], id: 'other', timePlanRef: { planId: 'other' } });
    const calendar2 = structuredClone(c.calendars[0]);
    calendar2.revision = '2';
    c.calendars.push(calendar2);
    const laterRevision = structuredClone(c.anchors[0]);
    laterRevision.anchorId = 'calendar-2';
    laterRevision.calendar!.revision = '2';
    c.anchors.push(laterRevision);
    c.plans.push({
      ...c.plans[0],
      planId: 'calendar-2',
      kind: 'point',
      at: { anchorId: laterRevision.anchorId, revision: laterRevision.revision },
    });
    g.nodes.push({ ...g.nodes[1], id: 'calendar-2', timePlanRef: { planId: 'calendar-2' } });
    const rows = storyItems(sceneGraphSchema.parse(g));
    expect(rows.find((i) => i.node.id === 'huge')!.group).not.toBe(
      rows.find((i) => i.node.id === 'other')!.group,
    );
    expect(rows.find((i) => i.node.id === 'fork')!.group).toBeUndefined();
    expect(rows.find((i) => i.node.id === 'calendar-2')!.group).not.toBe(
      rows.find((i) => i.node.id === 'scene')!.group,
    );
    const origin = BigInt(a.value.tick);
    expect(timePercent(origin + 1n, origin, origin + 4n)).toBe(25);
    expect(timePercent(origin - 1n, origin, origin + 4n)).toBe(0);
  });
  it('preserves approximate bounds and relative unknowns without granting geometry editing', () => {
    const g = fixture();
    const c = g.narrativeTime!;
    c.plans.push({
      ...c.plans[0],
      planId: 'approx',
      kind: 'point',
      original: { text: 'Around dawn', precision: 'approximate', unit: 'day' },
      at: { anchorId: 'approximate', revision: '1' },
    });
    g.nodes[1].timePlanRef = { planId: 'approx' };
    const item = storyItems(g).find((i) => i.node.id === 'scene')!;
    expect(item).toMatchObject({ lower: 0n, upper: 2000n, editable: false });
    expect(() => geometryChange(g, source(), item, 'move', 100n)).toThrow();
    g.nodes[1].timePlanRef = { planId: 'relative' };
    expect(storyItems(g).find((i) => i.node.id === 'scene')).toMatchObject({
      editable: false,
      group: undefined,
    });
  });
  it('preserves the distinct uncertainty expression on an existing relative plan', () => {
    const g = fixture();
    g.nodes[1].timePlanRef = { planId: 'relative' };
    const plan = g.narrativeTime!.plans[2];
    if (plan.kind !== 'relative') throw new Error('expected relative fixture');
    plan.relative.original = {
      text: 'After the uncertain arrival',
      unit: 'day',
      precision: 'unknown',
    };
    const draft = planDraft(g, 'scene', g.narrativeTime!.calendars[0]);
    draft.amount = '4';
    const change = buildPlanChange(g, source(), g.narrativeTime!, 'scene', draft);
    if (change.operation.kind !== 'replace') throw new Error('expected replacement');
    expect(change.operation.next.plans.find((p) => p.planId === 'relative')).toMatchObject({
      kind: 'relative',
      relative: {
        original: plan.relative.original,
        offset: { amount: '4', unit: 'day' },
      },
    });
  });
  it('uses the calendar engine for interval/date input and refuses invalid dates and reversed endpoints', () => {
    const g = fixture();
    const c = g.narrativeTime!.calendars[0];
    const draft = planDraft(g, 'scene', c);
    draft.kind = 'interval';
    draft.start.exact.year = draft.end.exact.year = '0';
    draft.start.exact.day = '2';
    draft.end.exact.day = '1';
    expect(() => buildPlanChange(g, source(), g.narrativeTime!, 'scene', draft)).toThrow();
    draft.end.exact.day = '90';
    expect(() => buildPlanChange(g, source(), g.narrativeTime!, 'scene', draft)).toThrow();
    expect(
      calendarEngine(c).toTick({ year: '0', segmentId: 'leap', day: 1, subday: '0' }),
    ).toMatchObject({ ok: true });
  });
  it('snaps day plans to days, resizes precise intervals, and keeps original expressions and chapters intact', () => {
    const g = fixture();
    g.nodes[1].timePlanRef = { planId: 'interval' };
    let item = storyItems(g).find((i) => i.node.id === 'scene')!;
    const resized = geometryChange(g, source(), item, 'end', 4000n)!;
    expect(resized.operation.kind).toBe('replace');
    if (resized.operation.kind !== 'replace') return;
    expect(resized.operation.next.plans.find((p) => p.planId === 'interval')!.original).toEqual(
      g.narrativeTime!.plans[1].original,
    );
    expect(resized.operation.bindings).toEqual([]);
    expect(g.nodes[1].presentationOrder).toEqual(disk.nodes[1].presentationOrder);
    g.nodes[1].timePlanRef = { planId: 'point' };
    g.narrativeTime!.plans[0].original.precision = 'day';
    item = storyItems(g).find((i) => i.node.id === 'scene')!;
    expect(geometryChange(g, source(), item, 'move', 100n)).toBeNull();
    const moved = geometryChange(g, source(), item, 'move', 900n)!;
    expect(
      moved.operation.kind === 'replace' && moved.operation.next.anchors.at(-1)?.value,
    ).toMatchObject({ tick: '1000' });
  });
  it('snaps once at the combined geometry step for move and resize coordinates', () => {
    const point = fixture();
    point.narrativeTime!.plans[0].original.precision = 'day';
    const pointItem = storyItems(point).find((item) => item.node.id === 'scene')!;
    expect(geometryChange(point, source(), pointItem, 'move', 450n)).toBeNull();
    const pointMove = geometryChange(point, source(), pointItem, 'move', 900n)!;
    expect(
      pointMove.operation.kind === 'replace' && pointMove.operation.next.anchors.at(-1)?.value,
    ).toMatchObject({ tick: '1000' });
    const interval = fixture();
    interval.nodes[1].timePlanRef = { planId: 'interval' };
    const intervalItem = storyItems(interval).find((item) => item.node.id === 'scene')!;
    expect(
      geometryChange(interval, source(), intervalItem, 'end', intervalItem.upper! + 450n),
    ).toBeNull();
    const resized = geometryChange(
      interval,
      source(),
      intervalItem,
      'end',
      intervalItem.upper! + 900n,
    )!;
    expect(
      resized.operation.kind === 'replace' && resized.operation.next.anchors.at(-1)?.value,
    ).toMatchObject({ tick: '3000' });
  });
  it('keeps variable month/year relative offsets in form editing and refuses geometry before drag', () => {
    const g = fixture();
    g.nodes[1].timePlanRef = { planId: 'relative' };
    const plan = g.narrativeTime!.plans.find((item) => item.planId === 'relative')!;
    if (plan.kind !== 'relative') throw new Error('expected relative fixture');
    plan.relative.relativeTo = { anchorId: 'scene-a:time', revision: '1' };
    plan.relative.offset.unit = 'year';
    const item = storyItems(g).find((row) => row.node.id === 'scene')!;
    expect(item).toMatchObject({ editable: false });
    expect(() => geometryChange(g, source(), item, 'move', 1000n)).toThrow();
    const calendar = g.narrativeTime!.calendars[0];
    expect(calendarEngine(calendar).unitTicks('month')).toMatchObject({ ok: false });
    expect(calendarEngine(calendar).unitTicks('year')).toMatchObject({ ok: false });
  });
  it('rejects a proven non-tick duration contradiction without inventing unknown or incomparable endpoints', () => {
    const intervalDraft = () => {
      const g = fixture();
      g.nodes[1].timePlanRef = { planId: 'interval' };
      return { g, draft: planDraft(g, 'scene', g.narrativeTime!.calendars[0]) };
    };
    const contradicted = intervalDraft();
    contradicted.draft.hasDuration = true;
    contradicted.draft.durationAmount = '3';
    contradicted.draft.durationUnit = 'hour';
    expect(() =>
      buildPlanChange(
        contradicted.g,
        source(),
        contradicted.g.narrativeTime!,
        'scene',
        contradicted.draft,
      ),
    ).toThrow(/contradicts the exact interval endpoints/);
    const unknown = intervalDraft();
    unknown.draft.hasDuration = true;
    unknown.draft.durationAmount = '3';
    unknown.draft.durationUnit = 'hour';
    unknown.draft.end.kind = 'unknown';
    unknown.draft.end.reason = 'The journey has no stated end';
    expect(() =>
      buildPlanChange(unknown.g, source(), unknown.g.narrativeTime!, 'scene', unknown.draft),
    ).not.toThrow();
    const incomparable = intervalDraft();
    incomparable.draft.hasDuration = true;
    incomparable.draft.durationAmount = '3';
    incomparable.draft.durationUnit = 'hour';
    const sourceCalendar = incomparable.g.narrativeTime!.calendars[0];
    const otherCalendar = {
      ...structuredClone(sourceCalendar),
      calendarId: 'other-calendar',
      domain: { ...sourceCalendar.domain, domainId: 'other-domain' },
    };
    incomparable.g.narrativeTime!.calendars.push(otherCalendar);
    incomparable.draft.end.basis = {
      domain: otherCalendar.domain,
      calendar: { calendarId: otherCalendar.calendarId, revision: otherCalendar.revision },
    };
    let incomparableFailure = '';
    try {
      buildPlanChange(
        incomparable.g,
        source(),
        incomparable.g.narrativeTime!,
        'scene',
        incomparable.draft,
      );
    } catch (failure) {
      incomparableFailure = String(failure);
    }
    expect(incomparableFailure).not.toBe('');
    expect(incomparableFailure).not.toContain('Duration 3 hour contradicts');
  });
  it('translates the author surface in both languages, including every precision and common time unit', () => {
    const keys = [
      'order',
      'chapterOrder',
      'storyOrder',
      'newPlan',
      'save',
      'sourceChanged',
      'legend',
      'rangeHint',
      'calendarVersion',
      ...['tick', 'subday', 'day', 'month', 'year', 'approximate', 'unknown', 'ordinal'].map(
        (p) => `precisions.${p}`,
      ),
      ...['tick', 'second', 'minute', 'hour', 'day', 'week', 'month', 'year'].map(
        (u) => `units.${u}`,
      ),
    ];
    for (const locale of ['en-US', 'zh-CN'])
      for (const key of keys)
        expect(translate(locale, `structure.time.${key}`)).not.toBe(`structure.time.${key}`);
    const flatten = (value: unknown, prefix = ''): string[] =>
      typeof value === 'object' && value !== null
        ? Object.entries(value).flatMap(([key, child]) => flatten(child, `${prefix}.${key}`))
        : [prefix];
    const en = loadYamlDocument(enStructure) as { structure: { time: unknown } };
    const zh = loadYamlDocument(zhStructure) as { structure: { time: unknown } };
    expect(flatten(en.structure.time).sort()).toEqual(flatten(zh.structure.time).sort());
  });
});
