import { create } from 'zustand';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSettingsSlice, type SettingsSlice } from '../src/shared/store/settingsSlice';

const useStore = create<SettingsSlice>()((...args) => createSettingsSlice(...args));

beforeEach(() => {
  (window as any).closureDesktop = {
    settings: { saveUserPreferences: vi.fn().mockResolvedValue(undefined) },
  };
  document.documentElement.dataset.theme = 'light';
});

describe('settings preference ownership', () => {
  it('leaves resolved theme DOM writes to the Fluent provider', () => {
    useStore.getState().setTheme('dark');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect((window as any).closureDesktop.settings.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ theme: 'dark' }),
    );
  });

  it('resets reading typography in one snapshot without losing unrelated preferences', () => {
    useStore.getState().setContextRedlinePercent(82);
    useStore.getState().setReadingFontFamily('Custom Novel Font');
    useStore.getState().setReadingFontWeight(700);
    useStore.getState().setReadingFontScale(1.3);
    useStore.getState().setEditorLineHeight(2);
    (window as any).closureDesktop.settings.saveUserPreferences.mockClear();

    useStore.getState().resetReadingPreferences();

    expect(useStore.getState()).toMatchObject({
      readingFontFamily: '',
      readingFontWeight: 400,
      readingFontScale: 1,
      editorLineHeight: 1.75,
      contextRedlinePercent: 82,
    });
    expect((window as any).closureDesktop.settings.saveUserPreferences).toHaveBeenCalledTimes(1);
    expect((window as any).closureDesktop.settings.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        readingFontFamily: undefined,
        readingFontWeight: 400,
        readingFontScale: 1,
        editorLineHeight: 1.75,
        contextCompaction: { redlinePercent: 82 },
      }),
    );
  });
});
