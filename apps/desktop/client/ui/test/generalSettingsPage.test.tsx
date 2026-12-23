/**
 * thinking adapters task（S5，design §3.2）：对话上下文压缩红线设置。
 *
 * 两层：
 * - GeneralSettingsPage 纯 props 渲染——滑杆 50~100、当前值回显、说明文案；
 * - settingsSlice——setter 即存快照（payload 必须携带 contextCompaction，否则他处
 *   保存偏好的整文件覆盖写会把红线静默抹掉）+ 50–100 钳制 + loadUserPreferences 水合。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { create } from 'zustand';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneralSettingsPage } from '../src/shared/components/settings/GeneralSettingsPage';
import { LOCALE_REGISTRY } from '../src/shared/i18n/useI18n';
import { createSettingsSlice, type SettingsSlice } from '../src/shared/store/settingsSlice';
import type { DefaultWorkbenchModePreference, LocaleSetting } from '../src/shared/store/types';

const tFake = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

function renderGeneralPage(
  redline: number,
  setRedline: (v: number) => void,
  options?: {
    locale?: LocaleSetting;
    setLocale?: (locale: LocaleSetting) => void;
    defaultWorkbenchMode?: DefaultWorkbenchModePreference;
    setDefaultWorkbenchMode?: (mode: DefaultWorkbenchModePreference) => void;
  },
) {
  return render(
    <GeneralSettingsPage
      t={tFake}
      locale={options?.locale ?? 'system'}
      setLocale={options?.setLocale ?? vi.fn()}
      autoCheckUpdates
      setAutoCheckUpdates={vi.fn()}
      appVersion="1.0.0"
      onCheckForUpdate={() => {}}
      contextRedlinePercent={redline}
      setContextRedlinePercent={setRedline}
      defaultWorkbenchMode={options?.defaultWorkbenchMode}
      setDefaultWorkbenchMode={options?.setDefaultWorkbenchMode}
    />,
  );
}

afterEach(() => cleanup());

describe('GeneralSettingsPage 上下文压缩红线（thinking adapters task S5）', () => {
  beforeEach(() => {
    (window as any).closureDesktop = {
      settings: {
        saveUserPreferences: vi.fn().mockResolvedValue(undefined),
        loadUserPreferences: vi.fn(),
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };
  });

  it('renders the redline slider (50–100) with the current value and the explanation', () => {
    renderGeneralPage(95, vi.fn());
    const slider = screen.getByLabelText('settings.contextRedline') as HTMLInputElement;
    expect(slider.type).toBe('range');
    expect(slider.getAttribute('min')).toBe('50');
    expect(slider.getAttribute('max')).toBe('100');
    expect(slider.value).toBe('95');
    expect(screen.getByText('95%')).toBeInTheDocument();
    expect(screen.getByText('settings.contextRedlineHint')).toBeInTheDocument();
    expect(screen.getByText('settings.contextTitle')).toBeInTheDocument();
  });

  it('moving the slider calls the setter with the numeric value', () => {
    const setContextRedlinePercent = vi.fn();
    renderGeneralPage(95, setContextRedlinePercent);
    fireEvent.change(screen.getByLabelText('settings.contextRedline'), { target: { value: '80' } });
    expect(setContextRedlinePercent).toHaveBeenCalledWith(80);
  });

  it('renders default workbench mode selector with 3 options and forwards changes', () => {
    const setDefaultWorkbenchMode = vi.fn();
    renderGeneralPage(95, vi.fn(), {
      defaultWorkbenchMode: 'remember',
      setDefaultWorkbenchMode,
    });
    const select = screen.getByLabelText('settings.defaultWorkbenchMode') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      'remember',
      'execution',
      'discussion',
    ]);
    expect(select.value).toBe('remember');
    fireEvent.change(select, { target: { value: 'execution' } });
    expect(setDefaultWorkbenchMode).toHaveBeenCalledWith('execution');
  });
});

describe('GeneralSettingsPage 10 语语言选择器', () => {
  beforeEach(() => {
    (window as any).closureDesktop = {
      system: { getLocale: vi.fn(() => 'zh-CN') },
      settings: {
        saveUserPreferences: vi.fn().mockResolvedValue(undefined),
        loadUserPreferences: vi.fn(),
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };
  });

  it('renders system (with detected native language) plus all 10 locales from LOCALE_REGISTRY', () => {
    renderGeneralPage(95, vi.fn(), { locale: 'system' });
    const select = screen.getByLabelText('settings.language') as HTMLSelectElement;
    const options = Array.from(select.options);

    expect(options).toHaveLength(11);
    expect(options[0].value).toBe('system');
    expect(options[0].textContent).toBe(
      'settings.languageSystemWithDetected:{"language":"简体中文"}',
    );

    const localeValues = options.slice(1).map((opt) => ({
      code: opt.value,
      label: opt.textContent,
    }));
    expect(localeValues).toEqual(
      LOCALE_REGISTRY.map((entry) => ({ code: entry.code, label: entry.nativeName })),
    );
    expect(select.value).toBe('system');
  });

  it('switches to ja-JP, de-DE, and back to system via setLocale and normalizes non-canonical tags', () => {
    const setLocale = vi.fn();
    const { rerender } = renderGeneralPage(95, vi.fn(), { locale: 'zh-Hant-HK', setLocale });
    const select = screen.getByLabelText('settings.language') as HTMLSelectElement;
    expect(select.value).toBe('zh-TW');

    fireEvent.change(select, { target: { value: 'ja-JP' } });
    expect(setLocale).toHaveBeenLastCalledWith('ja-JP');

    fireEvent.change(select, { target: { value: 'de-DE' } });
    expect(setLocale).toHaveBeenLastCalledWith('de-DE');

    rerender(
      <GeneralSettingsPage
        t={tFake}
        locale="de-DE"
        setLocale={setLocale}
        autoCheckUpdates
        setAutoCheckUpdates={vi.fn()}
        appVersion="1.0.0"
        onCheckForUpdate={() => {}}
        contextRedlinePercent={95}
        setContextRedlinePercent={vi.fn()}
      />,
    );
    expect(select.value).toBe('de-DE');

    fireEvent.change(select, { target: { value: 'system' } });
    expect(setLocale).toHaveBeenLastCalledWith('system');
  });
});

describe('settingsSlice 红线持久化（thinking adapters task S5）', () => {
  // 最小组合 store（本包测试纪律）：只装被测 slice。
  const useTestStore = create<SettingsSlice>()((...args) => ({
    ...createSettingsSlice(...args),
  }));

  beforeEach(() => {
    vi.restoreAllMocks();
    (window as any).closureDesktop = {
      settings: {
        saveUserPreferences: vi.fn().mockResolvedValue(undefined),
        loadUserPreferences: vi.fn(),
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };
  });

  it('setter 即存快照，payload 携带 contextCompaction.redlinePercent', () => {
    useTestStore.getState().setContextRedlinePercent(80);
    expect(useTestStore.getState().contextRedlinePercent).toBe(80);
    expect((window as any).closureDesktop.settings.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ contextCompaction: { redlinePercent: 80 } }),
    );
  });

  it('钳制到 50–100 界内（滑杆外的调用方/畸形值）', () => {
    useTestStore.getState().setContextRedlinePercent(300);
    expect(useTestStore.getState().contextRedlinePercent).toBe(100);
    useTestStore.getState().setContextRedlinePercent(10);
    expect(useTestStore.getState().contextRedlinePercent).toBe(50);
    useTestStore.getState().setContextRedlinePercent(Number.NaN);
    expect(useTestStore.getState().contextRedlinePercent).toBe(95); // 回默认
  });

  it('loadUserPreferences 水合红线（盘上越界值防御性钳回）', async () => {
    (window as any).closureDesktop.settings.loadUserPreferences.mockResolvedValue({
      theme: 'system',
      locale: 'system',
      contextCompaction: { redlinePercent: 75 },
    });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().contextRedlinePercent).toBe(75);

    (window as any).closureDesktop.settings.loadUserPreferences.mockResolvedValue({
      theme: 'system',
      locale: 'system',
      contextCompaction: { redlinePercent: 500 },
    });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().contextRedlinePercent).toBe(100);

    // 无 contextCompaction 字段（存量偏好文件）→ 默认 95。
    (window as any).closureDesktop.settings.loadUserPreferences.mockResolvedValue({
      theme: 'system',
      locale: 'system',
    });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().contextRedlinePercent).toBe(95);
  });

  it('他处偏好 setter 的快照同样携带红线（整文件覆盖写不丢字段）', () => {
    useTestStore.getState().setContextRedlinePercent(88);
    (window as any).closureDesktop.settings.saveUserPreferences.mockClear();
    // 任意其它偏好变更（如 showWordCount）触发 buildPrefs 基座快照。
    useTestStore.getState().setShowWordCount(false);
    expect((window as any).closureDesktop.settings.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ contextCompaction: { redlinePercent: 88 } }),
    );
  });
});
