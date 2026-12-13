import { describe, expect, it, vi } from 'vitest';
import { createPromiseDraftController } from '../src/features/foreshadow/promiseDraftState';
import { authorRead, inputFixture, occurrence } from './foreshadow.fixtures';

function setup() {
  const read = authorRead();
  const controller = createPromiseDraftController();
  controller.enterProject('A', read.registry, read.sourceLabel);
  controller.select('p');
  return { controller, read };
}
describe('local Promise editor invariants', () => {
  it('refuses new preview operations against a changed source while retaining drafts and exact local inverse', () => {
    const { controller, read } = setup();
    controller.editArrangement('plan-a', 'p');
    controller.changeArrangement('plan-a', { note: 'retained' });
    controller.previewArrangement('plan-a');
    controller.editSubject('p');
    controller.changeSubject('p', { title: 'retained subject' });
    controller.enterProject('A', read.registry, 'v8');
    const before = structuredClone(controller.getSnapshot().project!);
    for (const operation of [
      () => controller.previewArrangement('plan-a'),
      () => controller.previewSubject('p'),
      () => controller.previewControl('p', 'pause'),
      () => controller.removeArrangement('plan-a'),
      () => controller.createSubject('new', 'new'),
    ])
      expect(operation).toThrow('promise-draft/source-changed');
    expect(controller.getSnapshot().project).toEqual(before);
    controller.changeArrangement('plan-a', { note: 'still editable input' });
    expect(controller.getSnapshot().project!.arrangements['plan-a'].value.note).toBe(
      'still editable input',
    );
    controller.undoPreview();
    expect(controller.getSnapshot().project!.preview.arrangements[0].note).toBe('保留文字指示');
  });
  it('edits one stable arrangement and preserves its sibling, history and canonical values', () => {
    const input = inputFixture();
    occurrence(input, 'o', 'plant', 1);
    const read = authorRead(input),
      controller = createPromiseDraftController();
    controller.enterProject('A', read.registry, read.sourceLabel);
    const original = structuredClone(controller.getSnapshot().project!);
    controller.editArrangement('plan-a', 'p');
    controller.changeArrangement('plan-a', { note: 'only this instruction' });
    controller.previewArrangement('plan-a');
    const project = controller.getSnapshot().project!;
    expect(project.preview.arrangements[0]).toMatchObject({
      id: 'plan-a',
      note: 'only this instruction',
    });
    expect(project.preview.arrangements[1]).toEqual(original.preview.arrangements[1]);
    expect(project.preview.occurrences).toEqual(original.preview.occurrences);
    expect(project.canonical).toEqual(original.canonical);
    controller.undoPreview();
    expect(controller.getSnapshot().project!.preview).toEqual(original.preview);
  });
  it('allows chapter-only plans and M:N binding; chapter change only clears incompatible scene', () => {
    const { controller, read } = setup();
    controller.editArrangement('plan-a', 'p');
    expect(controller.changeChapter('plan-a', 'e20', read.scenes)).toBe(false);
    expect(controller.getSnapshot().project!.arrangements['plan-a'].value.sceneRef).toBe('shared');
    expect(controller.changeChapter('plan-a', 'e100', read.scenes)).toBe(true);
    expect(controller.getSnapshot().project!.arrangements['plan-a'].value).toMatchObject({
      sceneRef: '',
      note: '保留文字指示',
    });
    controller.previewArrangement('plan-a');
    expect(controller.getSnapshot().project!.preview.arrangements[0]).toMatchObject({
      id: 'plan-a',
      episodeId: 'e100',
      sceneRef: undefined,
    });
  });
  it('retains incomplete input without applying it or manufacturing a scene', () => {
    const { controller } = setup();
    controller.editArrangement('new-plan', 'p');
    controller.changeArrangement('new-plan', { note: '尚未决定章节' });
    expect(() => controller.previewArrangement('new-plan')).toThrow();
    expect(controller.getSnapshot().project!.arrangements['new-plan'].value.note).toBe(
      '尚未决定章节',
    );
    expect(controller.getSnapshot().project!.preview.arrangements).toHaveLength(2);
  });
  it('removes only one arrangement and inversely restores it without deleting occurrences', () => {
    const input = inputFixture();
    occurrence(input, 'o', 'plant', 1);
    const controller = createPromiseDraftController(),
      read = authorRead(input);
    controller.enterProject('A', read.registry, 'v7');
    controller.removeArrangement('plan-a');
    expect(controller.getSnapshot().project!.preview.arrangements.map((row) => row.id)).toEqual([
      'plan-b',
    ]);
    expect(controller.getSnapshot().project!.preview.occurrences[0]).toMatchObject({
      id: 'o',
      arrangementId: 'plan-a',
    });
    controller.undoPreview();
    expect(controller.getSnapshot().project!.preview.arrangements.map((row) => row.id)).toEqual([
      'plan-a',
      'plan-b',
    ]);
    expect(controller.getSnapshot().project!.preview.occurrences).toHaveLength(1);
  });
  it('retains drafts across selection, inspector close/reopen and A-B-A project epochs', () => {
    const { controller, read } = setup();
    controller.editArrangement('plan-a', 'p');
    controller.changeArrangement('plan-a', { note: '未发送' });
    controller.select('q');
    controller.select('p');
    controller.close();
    controller.select('p');
    expect(controller.getSnapshot().project!.arrangements['plan-a'].value.note).toBe('未发送');
    const epoch = controller.getSnapshot().epoch;
    controller.enterProject('B', read.registry, 'v7');
    expect(controller.getSnapshot().project!.arrangements).toEqual({});
    controller.enterProject('A', read.registry, read.sourceLabel);
    expect(controller.getSnapshot().epoch).toBe(epoch + 2);
    expect(controller.getSnapshot().project!.arrangements['plan-a'].value.note).toBe('未发送');
  });
  it('does not acknowledge newer typing, another selection or a late A-B-A outcome', () => {
    const { controller, read } = setup();
    controller.editArrangement('plan-a', 'p');
    controller.changeArrangement('plan-a', { note: 'sent' });
    const sent = controller.captureInput('plan-a', 'p', 'arrangement');
    controller.changeArrangement('plan-a', { note: 'newer' });
    expect(controller.acknowledgeInput(sent, 'arrangement')).toBe(false);
    expect(controller.getSnapshot().project!.arrangements['plan-a'].value.note).toBe('newer');
    const selected = controller.captureInput('plan-a', 'p', 'arrangement');
    controller.select('q');
    controller.select('p');
    expect(controller.acknowledgeInput(selected, 'arrangement')).toBe(false);
    const late = controller.captureInput('plan-a', 'p', 'arrangement');
    controller.enterProject('B', read.registry, 'v7');
    controller.enterProject('A', read.registry, read.sourceLabel);
    expect(controller.acknowledgeInput(late, 'arrangement')).toBe(false);
    const fresh = controller.captureInput('plan-a', 'p', 'arrangement');
    expect(controller.acknowledgeInput(fresh, 'arrangement')).toBe(true);
    expect(fresh.value).toMatchObject({ note: 'newer' });
  });
  it('keeps local changes and source-change diagnostic when a newer canonical read arrives', () => {
    const { controller, read } = setup();
    controller.editArrangement('plan-a', 'p');
    controller.changeArrangement('plan-a', { note: 'local' });
    controller.previewArrangement('plan-a');
    const late = controller.captureInput('plan-a', 'p', 'arrangement');
    controller.enterProject('A', read.registry, 'v8');
    const state = controller.getSnapshot().project!;
    expect(state.sourceChanged).toBe(true);
    expect(state.preview.arrangements[0].note).toBe('local');
    expect(state.canonical.arrangements[0].note).toBe('保留文字指示');
    expect(controller.acknowledgeInput(late, 'arrangement')).toBe(false);
  });
  it('previews controls and exact inverse locally with zero transport calls', () => {
    const transport = vi.fn();
    Object.assign(window, {
      closureDesktop: { invoke: transport, setting: { syncField: transport } },
    });
    const { controller } = setup(),
      before = structuredClone(controller.getSnapshot().project!.preview);
    controller.previewControl('p', 'pause');
    expect(controller.getSnapshot().project!.preview.promises[0]).toMatchObject({
      paused: true,
      statusOrigin: 'author',
    });
    controller.undoPreview();
    expect(controller.getSnapshot().project!.preview).toEqual(before);
    controller.previewControl('p', 'abandon');
    expect(controller.getSnapshot().project!.preview.promises[0].status).toBe('abandoned');
    controller.undoPreview();
    expect(transport).not.toHaveBeenCalled();
  });
  it('creates initial open unpaused local subjects with approved summary fallback', () => {
    const { controller } = setup();
    controller.createSubject('new', '新名字', '');
    expect(controller.getSnapshot().project!.preview.promises.at(-1)).toMatchObject({
      id: 'new',
      title: '新名字',
      summary: '新名字',
      status: 'open',
      statusOrigin: 'initial',
      paused: false,
    });
    controller.undoPreview();
    expect(controller.getSnapshot().project!.preview.promises).toHaveLength(2);
  });
  it('keeps exact author control and other subject fields through local subject edits and inverse', () => {
    const { controller } = setup();
    controller.previewControl('p', 'pause');
    controller.editSubject('p');
    controller.changeSubject('p', { title: '新标题', payoffExpectation: '新效果' });
    controller.previewSubject('p');
    expect(controller.getSnapshot().project!.preview.promises[0]).toMatchObject({
      title: '新标题',
      paused: true,
      payoffExpectation: '新效果',
    });
    controller.undoPreview();
    expect(controller.getSnapshot().project!.preview.promises[0]).toMatchObject({
      title: '旧钥匙',
      paused: true,
    });
  });
});
