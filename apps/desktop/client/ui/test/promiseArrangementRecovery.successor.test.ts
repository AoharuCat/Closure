// Additional cases requested by the independent UI check; product UI images stay frozen.
import { describe, expect, it } from 'vitest';
import {
  createPromiseDraftController,
  ownDraft,
} from '../src/features/foreshadow/promiseDraftState';
import { authorRead } from './foreshadow.fixtures';

function setup() {
  const read = authorRead(),
    controller = createPromiseDraftController();
  controller.enterProject('A', read.registry, 'v7');
  controller.select('p');
  controller.editArrangement('plan-a', 'p');
  return controller;
}

describe('removed arrangement recovery against the frozen UI implementation', () => {
  it('retains unapplied input until explicit latest choice acknowledges the remote deletion', () => {
    const controller = setup();
    controller.changeArrangement('plan-a', { note: 'Unsent local direction' });
    const latest = structuredClone(controller.getSnapshot().project!.canonical);
    latest.arrangements = latest.arrangements.filter((row) => row.id !== 'plan-a');
    controller.enterProject('A', latest, 'v8');
    controller.reconcileSource();
    const pending = controller.getSnapshot().project!;
    expect(pending.sourceChanged).toBe(true);
    expect(ownDraft(pending.arrangements, 'plan-a')!.value.note).toBe('Unsent local direction');
    const conflict = pending.sourceConflicts.find(
      (row) => row.target === 'arrangementInput' && row.id === 'plan-a',
    )!;
    expect(conflict.field).toBe('record');
    controller.resolveSourceConflict(conflict.key, 'latest');
    expect(controller.getSnapshot().project!.sourceChanged).toBe(false);
    expect(ownDraft(controller.getSnapshot().project!.arrangements, 'plan-a')).toBeUndefined();
    expect(controller.getSnapshot().project!.preview).toEqual(latest);
  });

  it('restores the same local arrangement identity and undo returns to fresh deletion without reverting a sibling', () => {
    const controller = setup();
    controller.changeArrangement('plan-a', { note: 'Retained local preview' });
    controller.previewArrangement('plan-a');
    const latest = structuredClone(controller.getSnapshot().project!.canonical);
    latest.arrangements = latest.arrangements.filter((row) => row.id !== 'plan-a');
    latest.arrangements[0].note = 'Fresh sibling direction';
    controller.enterProject('A', latest, 'v8');
    controller.reconcileSource();
    for (let round = 0; round < 3 && controller.getSnapshot().project!.sourceChanged; round++) {
      const conflict = controller.getSnapshot().project!.sourceConflicts[0];
      expect(conflict.id).toBe('plan-a');
      controller.resolveSourceConflict(conflict.key, 'local');
    }
    const recovered = controller.getSnapshot().project!;
    expect(recovered.sourceChanged).toBe(false);
    expect(recovered.preview.arrangements.filter((row) => row.id === 'plan-a')).toHaveLength(1);
    expect(recovered.preview.arrangements.find((row) => row.id === 'plan-a')!.note).toBe(
      'Retained local preview',
    );
    controller.undoPreview();
    expect(controller.getSnapshot().project!.preview).toEqual(latest);
    expect(controller.getSnapshot().project!.canonical).toEqual(latest);
  });
});
