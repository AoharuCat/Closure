import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildPromiseUiModel,
  filterPromiseRows,
  promiseSceneAssociations,
} from '../src/features/foreshadow/promiseUiModel';
import { promiseMessageKeys, promiseText } from '../src/features/foreshadow/promiseMessages';
import { loadLocale } from '../src/shared/i18n/useI18n';
import { inputFixture, authorRead, occurrence, coverage } from './foreshadow.fixtures';
import { createPromiseDraftController } from '../src/features/foreshadow/promiseDraftState';

beforeAll(async () => {
  await Promise.all([loadLocale('zh-CN'), loadLocale('en-US'), loadLocale('ja-JP')]);
});

describe('Promise author view consumes actual supplied subjects', () => {
  it('requires an explicit author read when no qualified subject projection is supplied', () => {
    const model = buildPromiseUiModel({ ...authorRead(), authorPlans: false });
    expect(model).toMatchObject({
      status: 'unavailable',
      rows: [],
      authorPlans: false,
      chapters: [],
      scenes: [],
    });
    expect(model.registry).toBeUndefined();
  });
  it('shows subjects and plans while raw payoff claims and legacy closure remain unverified', () => {
    const input = inputFixture();
    occurrence(input, 'claim', 'payoff', 1);
    const model = buildPromiseUiModel(authorRead(input));
    expect(model.rows.map((row) => row.subject.title)).toEqual(['旧钥匙', '口头约定']);
    expect(model.rows[0].arrangements).toHaveLength(2);
    expect(model.rows[0].progress.stage).toBe('unknown');
    expect(model.rows[0].history.map((row) => row.id)).toEqual(['claim']);
    expect(model.rows[0].occurrences).toEqual([]);
    expect(model.rows[1].disposition).toBe('legacy-closure-unverified');
    expect(model.rows[1].legacyCount).toBe(1);
  });
  it('retains multiple occurrences in one scene, including payoff kind without semantic fulfillment', () => {
    const input = inputFixture();
    occurrence(input, 'plant', 'plant', 1);
    occurrence(input, 'echo', 'advance', 10);
    occurrence(input, 'payoff', 'payoff', 20);
    coverage(input, 'partial');
    const model = buildPromiseUiModel(authorRead(input, true));
    expect(model.rows[0].occurrences.map((row) => row.id)).toEqual(['plant', 'echo', 'payoff']);
    expect(model.rows[0].progress).toMatchObject({
      stage: 'echoed',
      fulfillment: 'unknown',
      extent: 'lower-bound',
      coverage: 'incomplete',
    });
    expect(
      promiseSceneAssociations(model.rows, 'shared').filter((link) => link.type === 'actual'),
    ).toHaveLength(3);
  });
  it('distinguishes qualified complete zero from unrun, partial and failed coverage', () => {
    const input = inputFixture();
    const unrun = buildPromiseUiModel(authorRead(input, true));
    expect(unrun.rows[0].progress.stage).toBe('unknown');
    input.latestAttempt = { status: 'failed' };
    expect(buildPromiseUiModel(authorRead(input, true)).latestAttempt).toBe('failed');
    coverage(input);
    expect(buildPromiseUiModel(authorRead(input, true)).rows[0].progress.stage).toBe('unplanted');
  });
  it('withdraws stale current progress without filling the qualified selection from raw records', () => {
    const input = inputFixture();
    occurrence(input, 'o', 'plant', 1);
    coverage(input);
    if (input.registry.status === 'available') input.registry.source.qualification.status = 'stale';
    const model = buildPromiseUiModel(authorRead(input, true));
    expect(model.status).toBe('unavailable');
    expect(model.rows).toEqual([]);
  });
  it('does not disclose future plans or historical claims in a non-author projection', () => {
    const input = inputFixture();
    occurrence(input, 'claim', 'payoff', 1);
    if (input.scope.status === 'qualified')
      input.scope.context.h = {
        kind: 'chapter-bounded',
        targetOrdinal: 1,
        includeTargetPreEdit: false,
      };
    const model = buildPromiseUiModel(authorRead(input, true));
    expect(model.authorPlans).toBe(false);
    expect(model.rows[0].arrangements).toEqual([]);
    expect(model.rows[0].history).toEqual([]);
  });
  it('labels missing targets and preserves stable IDs after chapter reorder', () => {
    const read = authorRead();
    read.chapters = [...read.chapters].reverse();
    read.scenes = [];
    const model = buildPromiseUiModel(read);
    expect(model.rows[0].arrangements[0]).toMatchObject({
      arrangement: { id: 'plan-a', episodeId: 'e120', sceneRef: 'shared' },
      binding: 'unresolved',
    });
    expect(model.rows[0].arrangements[1].binding).toBe('chapter-only');
  });
  it('keeps absent, corrupt, loading, error and successful empty distinct', () => {
    for (const status of ['absent', 'corrupt', 'loading', 'unavailable'] as const)
      expect(buildPromiseUiModel({ status }).status).toBe(status);
    expect(buildPromiseUiModel({ status: 'error', message: 'failed' }).message).toBe('failed');
    expect(buildPromiseUiModel({ ...authorRead(), registry: { promises: null } }).status).toBe(
      'corrupt',
    );
    expect(buildPromiseUiModel({ ...authorRead(), registry: { promises: [] } })).toMatchObject({
      status: 'available',
      rows: [],
    });
  });
  it('filters admitted rows without changing source, plans or evidence', () => {
    const model = buildPromiseUiModel(authorRead()),
      before = structuredClone(model);
    expect(filterPromiseRows(model.rows, '钥匙', 'active').map((row) => row.id)).toEqual(['p']);
    expect(filterPromiseRows(model.rows, '无匹配', 'all')).toEqual([]);
    expect(model).toEqual(before);
  });
  it('has a finite translated label for every feature key in both locales', () => {
    for (const locale of ['zh-CN', 'en-US'])
      for (const key of promiseMessageKeys) {
        expect(promiseText(locale)(key)).toBeTruthy();
        expect(promiseText(locale)(key)).not.toBe(key);
      }
  });
  it('preserves canonical automatic fulfillment through local plan previews; author control previews remain separate', () => {
    const input = inputFixture();
    occurrence(input, 'payoff', 'payoff', 1);
    coverage(input);
    if (input.registry.status !== 'available') throw new Error('fixture missing registry');
    const semanticQualification = {
      ...input.coverage[0].qualification,
      dependencies: [
        ...input.coverage[0].qualification.dependencies,
        { ref: input.registry.source.ref, qualification: input.registry.source.qualification },
      ],
    };
    input.semantics = [
      {
        captureId: input.captureId,
        contextSha256: input.contextSha256,
        promiseId: 'p',
        qualification: semanticQualification,
        conclusion: 'fulfills',
        completeness: 'complete',
        supportOccurrenceIds: ['payoff'],
        unresolvedContradictionIds: [],
      },
    ];
    const read = authorRead(input, true),
      initial = buildPromiseUiModel(read),
      preview = structuredClone(initial.registry!);
    expect(initial.rows[0].disposition).toBe('automatic-fulfilled');
    preview.arrangements[0].note = '只是改计划';
    const changed = buildPromiseUiModel(read, preview);
    expect(changed.rows[0]).toMatchObject({
      localPreview: true,
      disposition: 'automatic-fulfilled',
      progress: { stage: 'paid_off' },
    });
    preview.promises[0].statusOrigin = 'author';
    preview.promises[0].paused = true;
    expect(buildPromiseUiModel(read, preview).rows[0]).toMatchObject({
      disposition: 'paused',
      progress: { stage: 'paid_off' },
    });
  });
  it('retains only local deltas while exposing unrelated newer canonical subject and arrangement values', () => {
    const read = authorRead(),
      controller = createPromiseDraftController();
    controller.enterProject('A', read.registry, 'v7');
    controller.select('p');
    controller.editArrangement('plan-a', 'p');
    controller.changeArrangement('plan-a', { note: '本地安排' });
    controller.previewArrangement('plan-a');
    controller.editSubject('p');
    controller.changeSubject('p', { title: '本地标题' });
    controller.previewSubject('p');
    const next = structuredClone(controller.getSnapshot().project!.canonical);
    next.promises[0].payoffExpectation = '新的正式效果';
    next.promises[1].title = '新的正式约定';
    next.arrangements[1].note = '新的正式兄弟安排';
    controller.enterProject('A', next, 'v8');
    const project = controller.getSnapshot().project!,
      model = buildPromiseUiModel(
        { ...read, registry: next, sourceLabel: 'v8' },
        project.preview,
        project.previewBaseline,
      );
    expect(model.rows[0].subject).toMatchObject({
      title: '本地标题',
      payoffExpectation: '新的正式效果',
    });
    expect(model.rows[1].subject.title).toBe('新的正式约定');
    expect(model.rows[0].arrangements.map((row) => row.arrangement.note)).toEqual([
      '本地安排',
      '新的正式兄弟安排',
    ]);
    expect(model.rows[1].localPreview).toBe(false);
    controller.undoPreview();
    controller.undoPreview();
    const undone = controller.getSnapshot().project!;
    expect(
      buildPromiseUiModel({ ...read, registry: next }, undone.preview, undone.previewBaseline)
        .rows[0].subject.payoffExpectation,
    ).toBe('新的正式效果');
  });
  it('does not resurrect a deleted canonical subject as a newly created local subject on refresh', () => {
    const read = authorRead(),
      controller = createPromiseDraftController();
    controller.enterProject('A', read.registry, 'v7');
    controller.editSubject('p');
    controller.changeSubject('p', { title: '保留未发稿' });
    controller.previewSubject('p');
    controller.createSubject('genuinely-new', '本地新条目');
    const next = structuredClone(controller.getSnapshot().project!.canonical);
    next.promises = next.promises.filter((row) => row.id !== 'p');
    next.arrangements = [];
    controller.enterProject('A', next, 'v8');
    const project = controller.getSnapshot().project!;
    const model = buildPromiseUiModel(
      { ...read, registry: next },
      project.preview,
      project.previewBaseline,
    );
    expect(model.rows.map((row) => row.id)).toEqual(['q', 'genuinely-new']);
    expect(project.subjects.p.value.title).toBe('保留未发稿');
    expect(model.rows.find((row) => row.id === 'genuinely-new')!.localPreview).toBe(true);
  });
});
