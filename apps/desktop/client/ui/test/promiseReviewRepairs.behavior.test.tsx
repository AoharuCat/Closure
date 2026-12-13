// Original Phase 2.3 UI repairs: real controller, actual Fluent/detail shell, no native write claims.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import {
  createPromiseDraftController,
  ownDraft,
} from '../src/features/foreshadow/promiseDraftState';
import { buildPromiseUiModel, promiseReadStamp } from '../src/features/foreshadow/promiseUiModel';
import { ForeshadowWorkspace } from '../src/features/foreshadow/ForeshadowWorkspace';
import { authorRead, inputFixture } from './foreshadow.fixtures';

afterEach(cleanup);
function setup() {
  const read = authorRead(),
    controller = createPromiseDraftController();
  controller.enterProject('A', read.registry, promiseReadStamp(read));
  controller.select('p');
  return { read, controller };
}
function paidRead() {
  const read = authorRead(inputFixture(), true),
    projection = read.projection!;
  return {
    ...read,
    projection: {
      ...projection,
      entries: projection.entries.map((entry) =>
        entry.subject.id !== 'p'
          ? entry
          : {
              ...entry,
              disposition: 'automatic-fulfilled' as const,
              progress: {
                stage: 'paid_off' as const,
                fulfillment: 'fulfills' as const,
                supportOccurrenceIds: ['qualified-old-definition'],
                extent: 'complete' as const,
                coverage: 'complete' as const,
              },
            },
      ),
    },
  };
}
describe('Phase 2.3 local Promise safety repairs', () => {
  it.each(['summary', 'payoffExpectation'] as const)(
    'withdraws old fulfillment/support for a locally changed %s',
    (field) => {
      const read = paidRead(),
        canonical = buildPromiseUiModel(read).registry!,
        local = structuredClone(canonical);
      local.promises[0][field] = 'A different expectation';
      const row = buildPromiseUiModel(read, local, canonical).rows[0];
      expect(row.progress).toMatchObject({
        stage: 'unknown',
        fulfillment: 'unknown',
        supportOccurrenceIds: [],
        coverage: 'unknown',
      });
      expect(row.disposition).toBe('active');
      local.promises[0].status = 'fulfilled';
      local.promises[0].statusOrigin = 'author';
      expect(buildPromiseUiModel(read, local, canonical).rows[0].disposition).toBe('manual-closed');
    },
  );
  it('retains qualified progress for a title-only or arrangement-only preview', () => {
    const read = paidRead(),
      baseline = buildPromiseUiModel(read).registry!,
      local = structuredClone(baseline);
    local.promises[0].title = 'A new label';
    local.arrangements[0].note = 'Plan only';
    expect(buildPromiseUiModel(read, local, baseline).rows[0]).toMatchObject({
      disposition: 'automatic-fulfilled',
      progress: { stage: 'paid_off', supportOccurrenceIds: ['qualified-old-definition'] },
    });
  });
  it('hydrates repeated clean reads without a permanent source-change latch', () => {
    const { read, controller } = setup(),
      next = structuredClone(controller.getSnapshot().project!.canonical);
    next.arrangements[0].note = 'Newest';
    controller.enterProject('A', next, 'v8');
    controller.enterProject('A', next, 'v9');
    expect(controller.getSnapshot().project).toMatchObject({
      sourceChanged: false,
      preview: next,
      previewBaseline: next,
    });
    controller.editArrangement('plan-a', 'p');
    expect(ownDraft(controller.getSnapshot().project!.arrangements, 'plan-a')!.value.note).toBe(
      'Newest',
    );
    controller.enterProject('B', read.registry, 'B');
    controller.enterProject('A', next, 'v9');
    expect(controller.getSnapshot().project!.sourceChanged).toBe(false);
  });
  it('reconciles disjoint fresh fields while retaining unapplied input, previews, and a usable rebased inverse', () => {
    const { controller } = setup();
    controller.editArrangement('plan-a', 'p');
    controller.changeArrangement('plan-a', { note: 'Preview note' });
    controller.previewArrangement('plan-a');
    controller.changeArrangement('plan-a', { note: 'Unapplied note' });
    const next = structuredClone(controller.getSnapshot().project!.canonical);
    Object.assign(next.arrangements[0], {
      episodeId: 'e100',
      sceneRef: undefined,
      kind: 'advance',
    });
    controller.enterProject('A', next, 'v8');
    const retained = structuredClone(controller.getSnapshot().project!);
    expect(retained.sourceChanged).toBe(true);
    expect(ownDraft(retained.arrangements, 'plan-a')!.value.note).toBe('Unapplied note');
    controller.reconcileSource();
    const project = controller.getSnapshot().project!;
    expect(project.sourceChanged).toBe(false);
    expect(project.preview.arrangements[0]).toMatchObject({
      episodeId: 'e100',
      kind: 'advance',
      note: 'Preview note',
    });
    expect(ownDraft(project.arrangements, 'plan-a')!.value).toMatchObject({
      episodeId: 'e100',
      sceneRef: '',
      kind: 'advance',
      note: 'Unapplied note',
    });
    expect(project.canonical).toEqual(next);
    controller.undoPreview();
    expect(controller.getSnapshot().project!.preview).toEqual(next);

    // Subject input has the same preview/input split; its own preview is not a source conflict.
    const { controller: subjectController } = setup();
    subjectController.editSubject('p');
    subjectController.changeSubject('p', { title: 'Preview title' });
    subjectController.previewSubject('p');
    subjectController.changeSubject('p', { title: 'Unapplied title' });
    const subjectNext = structuredClone(subjectController.getSnapshot().project!.canonical);
    subjectNext.promises[0].summary = 'Fresh source summary';
    subjectController.enterProject('A', subjectNext, 'subject-v8');
    subjectController.reconcileSource();
    const subjectProject = subjectController.getSnapshot().project!;
    expect(subjectProject.sourceChanged).toBe(false);
    expect(subjectProject.preview.promises[0]).toMatchObject({
      title: 'Preview title',
      summary: 'Fresh source summary',
    });
    expect(ownDraft(subjectProject.subjects, 'p')!.value).toMatchObject({
      title: 'Unapplied title',
      summary: 'Fresh source summary',
    });
    expect(subjectProject.canonical).toEqual(subjectNext);
    subjectController.undoPreview();
    expect(subjectController.getSnapshot().project!.preview).toEqual(subjectNext);
  });
  it('leaves overlapping edits explicit until a choice is made, and rejects acknowledgments from the old read', () => {
    const { controller } = setup();
    controller.editArrangement('plan-a', 'p');
    controller.changeArrangement('plan-a', { note: 'Local' });
    controller.previewArrangement('plan-a');
    const checkpoint = controller.captureInput('plan-a', 'p', 'arrangement'),
      next = structuredClone(controller.getSnapshot().project!.canonical);
    next.arrangements[0].note = 'Latest';
    controller.enterProject('A', next, 'v8');
    controller.reconcileSource();
    const pending = controller.getSnapshot().project!;
    expect(pending.sourceChanged).toBe(true);
    expect(pending.preview.arrangements[0].note).toBe('Local');
    expect(pending.sourceConflicts.some((conflict) => conflict.field === 'note')).toBe(true);
    const previewConflict = pending.sourceConflicts.find(
      (conflict) => conflict.target === 'arrangement',
    )!;
    expect(previewConflict).toMatchObject({
      baseline: '保留文字指示',
      local: 'Local',
      latest: 'Latest',
    });
    controller.resolveSourceConflict(previewConflict.key, 'local');
    expect(controller.getSnapshot().project!.sourceChanged).toBe(false);
    expect(controller.getSnapshot().project!.preview.arrangements[0].note).toBe('Local');
    expect(controller.acknowledgeInput(checkpoint, 'arrangement')).toBe(false);
    controller.undoPreview();
    expect(controller.getSnapshot().project!.preview.arrangements[0].note).toBe('Latest');
  });
  it('allows explicit latest choices without silently dropping conflicting unsent input', () => {
    const { controller } = setup();
    controller.editSubject('p');
    controller.changeSubject('p', { title: 'Local title' });
    controller.previewSubject('p');
    controller.changeSubject('p', { title: 'Unsent title' });
    const next = structuredClone(controller.getSnapshot().project!.canonical);
    next.promises[0].title = 'Latest title';
    controller.enterProject('A', next, 'v8');
    controller.reconcileSource();
    let conflict = controller
      .getSnapshot()
      .project!.sourceConflicts.find((row) => row.target === 'subject')!;
    controller.resolveSourceConflict(conflict.key, 'latest');
    expect(controller.getSnapshot().project!.sourceChanged).toBe(true);
    expect(ownDraft(controller.getSnapshot().project!.subjects, 'p')!.value.title).toBe(
      'Unsent title',
    );
    conflict = controller
      .getSnapshot()
      .project!.sourceConflicts.find((row) => row.target === 'subjectInput')!;
    controller.resolveSourceConflict(conflict.key, 'local');
    expect(controller.getSnapshot().project!.preview.promises[0].title).toBe('Latest title');
    expect(ownDraft(controller.getSnapshot().project!.subjects, 'p')!.value.title).toBe(
      'Unsent title',
    );
    controller.previewSubject('p');
    expect(controller.getSnapshot().project!.preview.promises[0].title).toBe('Unsent title');
  });
  it('requires explicit recovery for a removed edited subject and retains its input until that choice', () => {
    const { controller } = setup();
    controller.editSubject('p');
    controller.changeSubject('p', { title: 'Retained' });
    const next = structuredClone(controller.getSnapshot().project!.canonical);
    next.promises = next.promises.filter((row) => row.id !== 'p');
    next.arrangements = [];
    controller.enterProject('A', next, 'v8');
    controller.reconcileSource();
    const conflict = controller
      .getSnapshot()
      .project!.sourceConflicts.find((row) => row.target === 'subjectInput')!;
    expect(conflict.latest).toBeUndefined();
    expect(ownDraft(controller.getSnapshot().project!.subjects, 'p')!.value.title).toBe('Retained');
    controller.resolveSourceConflict(conflict.key, 'local');
    expect(controller.getSnapshot().project!.sourceChanged).toBe(false);
    expect(ownDraft(controller.getSnapshot().project!.subjects, 'p')!.value.title).toBe('Retained');
    controller.previewSubject('p');
    expect(
      controller.getSnapshot().project!.preview.promises.find((row) => row.id === 'p')!.title,
    ).toBe('Retained');
  });
  it.each(['constructor', 'toString', '__proto__'])(
    'supports imported subject AND arrangement ID %s through editors and checkpoints',
    (id) => {
      const read = authorRead(),
        registry = buildPromiseUiModel(read).registry!;
      registry.promises[0].id = id;
      registry.arrangements.forEach((row) => {
        row.promiseId = id;
      });
      registry.arrangements[0].id = id;
      const controller = createPromiseDraftController();
      controller.enterProject('A', registry, 'v7');
      controller.select(id);
      controller.editSubject(id);
      controller.changeSubject(id, { title: 'Safe own subject' });
      controller.previewSubject(id);
      const subject = controller.captureInput(id, id, 'subject');
      expect(controller.acknowledgeInput(subject, 'subject')).toBe(true);
      controller.editArrangement(id, id);
      controller.changeArrangement(id, { note: 'Safe own arrangement' });
      controller.previewArrangement(id);
      const plan = controller.captureInput(id, id, 'arrangement');
      expect(controller.acknowledgeInput(plan, 'arrangement')).toBe(true);
      expect(ownDraft(controller.getSnapshot().project!.subjects, id)!.value.title).toBe(
        'Safe own subject',
      );
      expect(ownDraft(controller.getSnapshot().project!.arrangements, id)!.value.note).toBe(
        'Safe own arrangement',
      );
      controller.enterProject('A', registry, 'v8');
      controller.reconcileSource();
      expect(controller.getSnapshot().project!.sourceChanged).toBe(false);
      expect(Object.hasOwn(controller.getSnapshot().project!.subjects, id)).toBe(true);
      expect(Object.hasOwn(controller.getSnapshot().project!.arrangements, id)).toBe(true);
    },
  );
  it('overlays only local arrangement fields and keeps a divergent freshest field visible', () => {
    const { read, controller } = setup(),
      baseline = controller.getSnapshot().project!.canonical;
    const local = structuredClone(baseline);
    local.arrangements[0].note = 'Local note';
    const latest = structuredClone(baseline);
    Object.assign(latest.arrangements[0], {
      episodeId: 'e100',
      sceneRef: undefined,
      kind: 'advance',
    });
    expect(
      buildPromiseUiModel({ ...read, registry: latest }, local, baseline).rows[0].arrangements[0]
        .arrangement,
    ).toMatchObject({ episodeId: 'e100', kind: 'advance', note: 'Local note' });
    latest.arrangements[0].note = 'Divergent latest';
    expect(
      buildPromiseUiModel({ ...read, registry: latest }, local, baseline).rows[0].arrangements[0]
        .arrangement.note,
    ).toBe('Divergent latest');
  });
  it('keeps author controls atomic when source and local control intents diverge', () => {
    const { controller } = setup();
    controller.previewControl('p', 'pause');
    const latest = structuredClone(controller.getSnapshot().project!.canonical);
    Object.assign(latest.promises[0], {
      status: 'abandoned',
      statusOrigin: 'author',
      paused: false,
    });
    controller.enterProject('A', latest, 'v8');
    controller.reconcileSource();
    const conflict = controller
      .getSnapshot()
      .project!.sourceConflicts.find((row) => row.field === 'status')!;
    expect(conflict.local).toMatchObject({ status: 'open', paused: true });
    expect(conflict.latest).toMatchObject({ status: 'abandoned', paused: false });
    controller.resolveSourceConflict(conflict.key, 'local');
    expect(controller.getSnapshot().project!.preview.promises[0]).toMatchObject({
      status: 'open',
      paused: true,
      statusOrigin: 'author',
    });
  });
});

describe('Phase 2.3 actual renderer recovery and bounded reads', () => {
  function mount(read = authorRead()) {
    const controller = createPromiseDraftController();
    const tree = (next = read) => (
      <FluentProvider theme={webLightTheme}>
        <ForeshadowWorkspace projectKey="A" read={next} controller={controller} />
      </FluentProvider>
    );
    const view = render(tree());
    return { controller, view, tree };
  }
  function select() {
    fireEvent.click(screen.getByText('旧钥匙').closest('[data-promise-id]')!);
  }
  it('provides compact conflict recovery, retains input and never calls a transport', () => {
    const transport = vi.fn();
    Object.assign(window, {
      closureDesktop: { invoke: transport, setting: { syncField: transport } },
    });
    const { controller, view, tree } = mount();
    select();
    fireEvent.click(screen.getByRole('tab', { name: '计划' }));
    const record = document.querySelector('[data-arrangement-id="plan-a"]')! as HTMLElement;
    fireEvent.click(within(record).getByRole('button', { name: '编辑本地安排' }));
    fireEvent.change(screen.getByRole('textbox', { name: '本次指示' }), {
      target: { value: '本地保留' },
    });
    const next = structuredClone(controller.getSnapshot().project!.canonical);
    next.arrangements[0].note = '最新指示';
    view.rerender(tree({ ...authorRead(), registry: next, sourceLabel: 'v8' }));
    fireEvent.click(screen.getByRole('button', { name: '核对并恢复本地编辑' }));
    const conflict = document.querySelector('[data-draft-conflict]')! as HTMLElement;
    expect(conflict.textContent).toContain('本地保留');
    expect(conflict.textContent).toContain('最新指示');
    fireEvent.click(within(conflict).getByRole('button', { name: '保留本地版本' }));
    expect(controller.getSnapshot().project!.sourceChanged).toBe(false);
    fireEvent.click(screen.getByRole('tab', { name: '计划' }));
    fireEvent.click(
      within(document.querySelector('[data-arrangement-id="plan-a"]')! as HTMLElement).getByRole(
        'button',
        { name: '编辑本地安排' },
      ),
    );
    expect(screen.getByRole('textbox', { name: '本次指示' })).toHaveProperty('value', '本地保留');
    expect(transport).not.toHaveBeenCalled();
  });
  it('offers recovery even when there is no selected detail', () => {
    const { controller, view, tree } = mount();
    act(() => {
      controller.editSubject('p');
      controller.changeSubject('p', { title: 'Retained' });
      controller.close();
    });
    view.rerender(tree({ ...authorRead(), sourceLabel: 'v8' }));
    expect(screen.getByRole('button', { name: '核对并恢复本地编辑' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '核对并恢复本地编辑' }));
    expect(controller.getSnapshot().project!.sourceChanged).toBe(false);
  });
  it.each(['capture', 'context', 'selection'] as const)(
    'retires a checkpoint when the supplied qualified %s changes without raw-source changes',
    (change) => {
      const original = authorRead(inputFixture(), true),
        { controller, view, tree } = mount(original);
      select();
      act(() => {
        controller.editSubject('p');
        controller.changeSubject('p', { title: 'Unsent' });
      });
      const checkpoint = controller.captureInput('p', 'p', 'subject'),
        projection = original.projection!;
      const next = {
        ...original,
        projection: {
          ...projection,
          ...(change === 'capture' ? { captureId: 'next-qualified-capture' } : {}),
          ...(change === 'context' && projection.scope
            ? { scope: { ...projection.scope, contextSha256: 'b'.repeat(64) } }
            : {}),
          ...(change === 'selection'
            ? { entries: projection.entries.filter((entry) => entry.subject.id === 'q') }
            : {}),
        },
      };
      view.rerender(tree(next));
      expect(controller.acknowledgeInput(checkpoint, 'subject')).toBe(false);
      expect(ownDraft(controller.getSnapshot().project!.subjects, 'p')!.value.title).toBe('Unsent');
    },
  );
  it('hides future instructions and plan sections after switching the same selected subject to a restricted projection', () => {
    const { controller, view, tree } = mount();
    select();
    fireEvent.click(screen.getByRole('tab', { name: '计划' }));
    const input = inputFixture();
    if (input.scope.status === 'qualified')
      input.scope.context.h = {
        kind: 'chapter-bounded',
        targetOrdinal: 1,
        includeTargetPreEdit: false,
      };
    const restricted = authorRead(input, true),
      projected = restricted.projection!;
    restricted.projection = {
      ...projected,
      entries: projected.entries.map((entry) => {
        const { payoffExpectation: _payoff, notes: _notes, ...subject } = entry.subject;
        return { ...entry, subject };
      }),
    };
    view.rerender(tree(restricted));
    expect(screen.queryByText('重逢改变钥匙的意义')).toBeNull();
    expect(screen.queryByText('保留文字指示')).toBeNull();
    expect(screen.queryByText('预期兑现效果')).toBeNull();
    expect(screen.queryByText('本次安排指示')).toBeNull();
    expect(screen.queryByRole('tab', { name: '计划' })).toBeNull();
    expect(screen.queryByRole('button', { name: '核对并恢复本地编辑' })).toBeNull();
    expect(controller.getSnapshot().project!.selectedId).toBe('p');
    const model = buildPromiseUiModel(
      restricted,
      controller.getSnapshot().project!.preview,
      controller.getSnapshot().project!.previewBaseline,
    );
    expect(model.rows[0].subject.payoffExpectation).toBeUndefined();
    expect(model.rows[0].subject.notes).toBeUndefined();
    expect(model.rows[0].localPreview).toBe(false);
  });
  it('defensively redacts author instructions even from an older unredacted restricted producer', () => {
    const input = inputFixture();
    if (input.scope.status === 'qualified') {
      input.scope.context.pov = { kind: 'reader' };
      input.scope.context.h = {
        kind: 'chapter-bounded',
        targetOrdinal: 1,
        includeTargetPreEdit: false,
      };
    }
    const row = buildPromiseUiModel(authorRead(input, true)).rows[0];
    expect(row.subject.payoffExpectation).toBeUndefined();
    expect(row.subject.notes).toBeUndefined();
    expect(row.arrangements).toEqual([]);
  });
  it.each(['constructor', 'toString', '__proto__'])(
    'opens actual detail and arrangement editors safely for imported ID %s',
    (id) => {
      const read = authorRead(),
        registry = buildPromiseUiModel(read).registry!;
      registry.promises[0].id = id;
      registry.arrangements.forEach((row) => {
        row.promiseId = id;
      });
      registry.arrangements[0].id = id;
      const { controller } = mount({ ...read, registry });
      select();
      fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '编辑主体说明' }));
      fireEvent.change(screen.getByRole('textbox', { name: '名称' }), {
        target: { value: 'Own-key subject' },
      });
      expect(ownDraft(controller.getSnapshot().project!.subjects, id)!.value.title).toBe(
        'Own-key subject',
      );
      fireEvent.click(screen.getByRole('tab', { name: '计划' }));
      fireEvent.click(
        within(document.querySelector(`[data-arrangement-id="${id}"]`)! as HTMLElement).getByRole(
          'button',
          { name: '编辑本地安排' },
        ),
      );
      fireEvent.change(screen.getByRole('textbox', { name: '本次指示' }), {
        target: { value: 'Own-key arrangement' },
      });
      expect(ownDraft(controller.getSnapshot().project!.arrangements, id)!.value.note).toBe(
        'Own-key arrangement',
      );
    },
  );
});
