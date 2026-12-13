/**
 * W11c（design §16.6「撤销 / 重做只作用于大纲相关字段」）：creativeFieldsSlice 字段限定撤销。
 *
 * - scope 缺省 = 旧全局行为（栈顶，TopBar 的全局撤销零变化）；
 * - scope 给出时只取栈里最近一条属于该字段集的记录，其他字段的记录原位保留、不被撤；
 * - 重做同口径；限定撤销后再全局撤销，取到的仍是其他字段的原记录（栈序不乱）；
 * - canUndoField / canRedoField 按 scope 判定。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import {
  createCreativeFieldsSlice,
  type CreativeFieldsSlice,
} from '../src/shared/store/creativeFieldsSlice';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import { OUTLINE_UNDO_SCOPE } from '../src/features/editor/outlinePanelModel';

declare global {
  interface Window {
    closureDesktop: any;
  }
}

type TestState = CreativeFieldsSlice & ProjectSlice & { saveProject: () => Promise<void> };

const useTestStore = create<TestState>()((...a) => ({
  ...createProjectSlice(...a),
  ...createCreativeFieldsSlice(...a),
}));

const s = () => useTestStore.getState();

beforeEach(() => {
  useTestStore.setState({
    creativeFields: {},
    fieldMetadata: {},
    fieldUndoStack: [],
    fieldRedoStack: [],
    currentProject: { path: '/proj', name: 'P' } as any,
  });
  (globalThis as any).window = globalThis as any;
  (window as any).closureDesktop = { setting: { syncField: vi.fn().mockResolvedValue(undefined) } };
});

describe('creativeFieldsSlice scoped undo / redo (W11c)', () => {
  it('scoped undo skips newer writes to other fields and restores only the in-scope field', () => {
    s().updateField('outline', { central_conflict: 'v1' });
    s().updateField('asset_cards', [{ id: 'c1', name: 'Card' }]);
    expect(s().fieldUndoStack.map((e) => e.field)).toEqual(['outline', 'asset_cards']);

    expect(s().canUndoField(OUTLINE_UNDO_SCOPE)).toBe(true);
    s().undoField(OUTLINE_UNDO_SCOPE);
    expect(s().creativeFields.outline).toBeUndefined();
    expect(s().creativeFields.asset_cards).toEqual([{ id: 'c1', name: 'Card' }]); // 别的页不动
    expect(s().fieldUndoStack.map((e) => e.field)).toEqual(['asset_cards']);
    expect(s().fieldRedoStack.map((e) => e.field)).toEqual(['outline']);
    expect(window.closureDesktop.setting.syncField).toHaveBeenLastCalledWith(
      '/proj',
      'outline',
      undefined,
    );

    // 大纲范围内已无可撤；全局撤销仍取到设定卡那条
    expect(s().canUndoField(OUTLINE_UNDO_SCOPE)).toBe(false);
    expect(s().canUndoField()).toBe(true);
    s().undoField();
    expect(s().creativeFields.asset_cards).toBeUndefined();
  });

  it('scoped redo only reapplies in-scope entries', () => {
    s().updateField('episode_outlines', [{ id: 'ep1' }]);
    s().updateField('asset_cards', [{ id: 'c1', name: 'Card' }]);
    s().undoField(); // 全局：撤 asset_cards
    s().undoField(); // 全局：撤 episode_outlines
    expect(s().fieldRedoStack.map((e) => e.field)).toEqual(['asset_cards', 'episode_outlines']);

    // redo 栈顶是 episode_outlines（大纲范围）——限定重做取它
    s().redoField(OUTLINE_UNDO_SCOPE);
    expect(s().creativeFields.episode_outlines).toEqual([{ id: 'ep1' }]);
    expect(s().creativeFields.asset_cards).toBeUndefined();
    expect(s().canRedoField(OUTLINE_UNDO_SCOPE)).toBe(false);
    expect(s().canRedoField()).toBe(true);
    s().redoField(OUTLINE_UNDO_SCOPE); // 范围内无记录 → no-op
    expect(s().creativeFields.asset_cards).toBeUndefined();
    s().redoField();
    expect(s().creativeFields.asset_cards).toEqual([{ id: 'c1', name: 'Card' }]);
  });

  it('without scope the global stack-top behaviour is unchanged', () => {
    s().updateField('outline', { a: 1 });
    s().updateField('asset_cards', []);
    s().undoField();
    expect(s().creativeFields.asset_cards).toBeUndefined();
    expect(s().creativeFields.outline).toEqual({ a: 1 });
    expect(s().canUndoField()).toBe(true);
    expect(s().canRedoField()).toBe(true);
  });

  it('empty scope matches nothing; empty stacks are no-ops', () => {
    s().updateField('outline', { a: 1 });
    expect(s().canUndoField([])).toBe(false);
    s().undoField([]);
    expect(s().creativeFields.outline).toEqual({ a: 1 });
    useTestStore.setState({ fieldUndoStack: [], fieldRedoStack: [] });
    s().undoField(OUTLINE_UNDO_SCOPE);
    s().redoField(OUTLINE_UNDO_SCOPE);
    expect(s().creativeFields.outline).toEqual({ a: 1 });
  });
});
