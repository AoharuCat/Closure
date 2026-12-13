import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { create } from 'zustand';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CloseBehavior,
  ResolveCloseRequestInput,
  ResolveCloseRequestResult,
  WindowCloseRequestedPayload,
} from '@closure/shared-contracts';
import {
  CloseBehaviorDialog,
  TraySystemBridge,
  selectHasActiveTrayWork,
} from '../src/shared/components/CloseBehaviorDialog';
import { GeneralSettingsPage } from '../src/shared/components/settings/GeneralSettingsPage';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { createSettingsSlice, type SettingsSlice } from '../src/shared/store/settingsSlice';
import { useModalStackStore } from '../src/shared/store/modalStackStore';

const tFake = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

describe('CloseBehaviorDialog & TraySystemBridge', () => {
  let closeRequestedListener: ((payload: WindowCloseRequestedPayload) => void) | null = null;
  let trayOpenSettingsListener: (() => void) | null = null;
  let resolveCloseRequest: ReturnType<
    typeof vi.fn<(input: ResolveCloseRequestInput) => Promise<ResolveCloseRequestResult>>
  >;
  let setTrayActivity: ReturnType<typeof vi.fn>;
  let saveUserPreferences: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    closeRequestedListener = null;
    trayOpenSettingsListener = null;
    resolveCloseRequest = vi.fn(
      async (input: ResolveCloseRequestInput): Promise<ResolveCloseRequestResult> => ({
        ok: true,
        action: input.action,
        ...(input.remember && (input.action === 'minimize-to-tray' || input.action === 'quit')
          ? { persistedCloseBehavior: input.action }
          : {}),
      }),
    );
    setTrayActivity = vi.fn();
    saveUserPreferences = vi.fn().mockResolvedValue(undefined);

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      system: {
        getLocale: vi.fn(() => 'zh-CN'),
        onCloseRequested: vi.fn((cb: (payload: WindowCloseRequestedPayload) => void) => {
          closeRequestedListener = cb;
          return () => {
            if (closeRequestedListener === cb) closeRequestedListener = null;
          };
        }),
        resolveCloseRequest,
        onTrayOpenSettings: vi.fn((cb: () => void) => {
          trayOpenSettingsListener = cb;
          return () => {
            if (trayOpenSettingsListener === cb) trayOpenSettingsListener = null;
          };
        }),
        setTrayActivity,
      },
      settings: {
        saveUserPreferences,
        loadUserPreferences: vi.fn(),
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };

    useModalStackStore.setState({ entries: [] });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      theme: 'light',
      closeBehavior: 'ask',
      showTrayIcon: true,
      settingsDialogOpen: false,
      activeSessionRunning: false,
      agentRunStates: {},
      bgTasksByChildSession: {},
      chainRunBySession: {},
      diRuns: [],
      diCurrentDetail: null,
      dcActivities: [],
      dcCurrentRecord: null,
    });
  });

  afterEach(() => {
    cleanup();
    useModalStackStore.setState({ entries: [] });
  });

  it('immediately sends ack on close-requested, shows active-work warning, and syncs persistedCloseBehavior', async () => {
    render(
      <ClosureFluentProvider>
        <CloseBehaviorDialog />
      </ClosureFluentProvider>,
    );

    expect(closeRequestedListener).toBeTypeOf('function');
    act(() => {
      closeRequestedListener!({ hasActiveBackgroundWork: true, trayAvailable: true });
    });

    // Disarm backend 1500ms watchdog immediately with `{ action: 'ack' }`.
    expect(resolveCloseRequest).toHaveBeenCalledWith({ action: 'ack' });

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('关闭 Closure？')).toBeInTheDocument();
    expect(within(dialog).getByText(/正在进行的 AI 创作或深度推演/)).toBeInTheDocument();

    // Remember checkbox defaults to unchecked.
    const checkbox = within(dialog).getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    fireEvent.click(within(dialog).getByRole('button', { name: '最小化到托盘' }));

    await waitFor(() => {
      expect(resolveCloseRequest).toHaveBeenCalledWith({
        action: 'minimize-to-tray',
        remember: true,
      });
    });

    await waitFor(() => {
      expect(useAppStore.getState().closeBehavior).toBe('minimize-to-tray');
    });
    // Main already persisted `closeBehavior`; renderer must not fire a redundant save IPC.
    expect(saveUserPreferences).not.toHaveBeenCalled();

    // Re-opening resets remember checkbox back to false and shows idle copy when no active work.
    act(() => {
      closeRequestedListener!({ hasActiveBackgroundWork: false, trayAvailable: true });
    });
    const reopened = await screen.findByRole('dialog');
    expect(within(reopened).getByText(/随时从托盘图标快速唤回窗口/)).toBeInTheDocument();
    expect((within(reopened).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
  });

  it('resolves quit without remember and cancels cleanly on Escape respecting modalStackStore priority', async () => {
    render(
      <ClosureFluentProvider>
        <CloseBehaviorDialog />
      </ClosureFluentProvider>,
    );

    act(() => {
      closeRequestedListener!({ hasActiveBackgroundWork: false, trayAvailable: true });
    });
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '完全退出' }));

    await waitFor(() => {
      expect(resolveCloseRequest).toHaveBeenLastCalledWith({
        action: 'quit',
        remember: false,
      });
    });

    // Open again, tick remember, then test Escape blocked by higher-priority confirm modal.
    act(() => {
      closeRequestedListener!({ hasActiveBackgroundWork: false, trayAvailable: true });
    });
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('checkbox'));

    act(() => {
      useModalStackStore.getState().pushModal({ id: 'higher-confirm', priority: 'confirm' });
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    act(() => {
      useModalStackStore.getState().removeModal('higher-confirm');
    });
    fireEvent.keyDown(window, { key: 'Escape' });

    await waitFor(() => {
      expect(resolveCloseRequest).toHaveBeenLastCalledWith({
        action: 'cancel',
        remember: false,
      });
    });
  });

  it('opens SettingsDialog on tray-open-settings and deduplicates tray activity transitions', () => {
    render(<TraySystemBridge />);

    expect(setTrayActivity).toHaveBeenCalledTimes(1);
    expect(setTrayActivity).toHaveBeenLastCalledWith({ running: false });

    // Unrelated store change must not re-emit IPC.
    act(() => {
      useAppStore.setState({ showWordCount: false });
    });
    expect(setTrayActivity).toHaveBeenCalledTimes(1);

    // Active primary agent stream -> running: true
    act(() => {
      useAppStore.setState({ activeSessionRunning: true });
    });
    expect(setTrayActivity).toHaveBeenCalledTimes(2);
    expect(setTrayActivity).toHaveBeenLastCalledWith({ running: true });

    // Adding a concurrent chapter chain stays true -> deduplicated
    act(() => {
      useAppStore.setState({
        chainRunBySession: {
          s1: {
            sessionId: 's1',
            status: 'running',
            completedNodes: [],
            currentNodeId: null,
            errorNodeId: null,
            streamNodeId: null,
            streamRole: null,
            streamPhase: null,
            streamText: '',
            streaming: true,
            updatedAt: Date.now(),
          },
        },
      });
    });
    expect(setTrayActivity).toHaveBeenCalledTimes(2);

    // Stopping agent while chain is still running stays true
    act(() => {
      useAppStore.setState({ activeSessionRunning: false });
    });
    expect(setTrayActivity).toHaveBeenCalledTimes(2);

    // Completing chain returns to idle -> running: false
    act(() => {
      useAppStore.setState({
        chainRunBySession: {
          s1: {
            sessionId: 's1',
            status: 'completed',
            completedNodes: [],
            currentNodeId: null,
            errorNodeId: null,
            streamNodeId: null,
            streamRole: null,
            streamPhase: null,
            streamText: '',
            streaming: false,
            updatedAt: Date.now(),
          },
        },
      });
    });
    expect(setTrayActivity).toHaveBeenCalledTimes(3);
    expect(setTrayActivity).toHaveBeenLastCalledWith({ running: false });

    // Deep inquiry running -> running: true
    act(() => {
      useAppStore.setState({
        diRuns: [{ status: 'running' } as never],
      });
    });
    expect(setTrayActivity).toHaveBeenCalledTimes(4);
    expect(setTrayActivity).toHaveBeenLastCalledWith({ running: true });

    // Tray menu "Open Settings" -> opens SettingsDialog
    expect(useAppStore.getState().settingsDialogOpen).toBe(false);
    act(() => {
      trayOpenSettingsListener?.();
    });
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
  });

  it('selectHasActiveTrayWork covers agent, bg tasks, chapter chain, and deep inquiry', () => {
    expect(selectHasActiveTrayWork({})).toBe(false);
    expect(selectHasActiveTrayWork({ agentRunStates: { a: { phase: 'running' } } })).toBe(true);
    expect(selectHasActiveTrayWork({ bgTasksByChildSession: { b: { status: 'running' } } })).toBe(
      true,
    );
    expect(selectHasActiveTrayWork({ chainRunBySession: { c: { status: 'running' } } })).toBe(true);
    expect(selectHasActiveTrayWork({ diRuns: [{ status: 'running' }] })).toBe(true);
    expect(selectHasActiveTrayWork({ diCurrentDetail: { run: { status: 'running' } } })).toBe(true);
    expect(
      selectHasActiveTrayWork({
        agentRunStates: { a: { phase: 'idle' } },
        chainRunBySession: { c: { status: 'paused' } },
        diRuns: [{ status: 'awaiting-author' }],
      }),
    ).toBe(false);
  });
});

describe('GeneralSettingsPage & settingsSlice Window & Tray controls', () => {
  const useTestStore = create<SettingsSlice>()((...args) => ({
    ...createSettingsSlice(...args),
  }));

  beforeEach(() => {
    vi.restoreAllMocks();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      system: { getLocale: vi.fn(() => 'zh-CN') },
      settings: {
        saveUserPreferences: vi.fn().mockResolvedValue(undefined),
        loadUserPreferences: vi.fn(),
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };
  });

  afterEach(() => cleanup());

  it('renders showTrayIcon switch and 3-option closeBehavior select, disabling closeBehavior when tray is off', () => {
    const setShowTrayIcon = vi.fn();
    const setCloseBehavior = vi.fn<(v: CloseBehavior) => void>();

    const { rerender } = render(
      <GeneralSettingsPage
        t={tFake}
        locale="zh-CN"
        setLocale={vi.fn()}
        autoCheckUpdates
        setAutoCheckUpdates={vi.fn()}
        appVersion="0.5.0"
        onCheckForUpdate={vi.fn()}
        contextRedlinePercent={95}
        setContextRedlinePercent={vi.fn()}
        showTrayIcon
        setShowTrayIcon={setShowTrayIcon}
        closeBehavior="ask"
        setCloseBehavior={setCloseBehavior}
      />,
    );

    expect(screen.getByText('settings.windowAndTray')).toBeInTheDocument();
    const traySwitch = screen.getByRole('switch', {
      name: 'settings.showTrayIcon',
    }) as HTMLInputElement;
    expect(traySwitch.checked).toBe(true);

    const closeSelect = screen.getByLabelText('settings.closeBehavior') as HTMLSelectElement;
    expect(closeSelect.disabled).toBe(false);
    expect(Array.from(closeSelect.options).map((o) => o.value)).toEqual([
      'ask',
      'minimize-to-tray',
      'quit',
    ]);

    fireEvent.change(closeSelect, { target: { value: 'minimize-to-tray' } });
    expect(setCloseBehavior).toHaveBeenCalledWith('minimize-to-tray');

    fireEvent.click(traySwitch);
    expect(setShowTrayIcon).toHaveBeenCalledWith(false);

    rerender(
      <GeneralSettingsPage
        t={tFake}
        locale="zh-CN"
        setLocale={vi.fn()}
        autoCheckUpdates
        setAutoCheckUpdates={vi.fn()}
        appVersion="0.5.0"
        onCheckForUpdate={vi.fn()}
        contextRedlinePercent={95}
        setContextRedlinePercent={vi.fn()}
        showTrayIcon={false}
        setShowTrayIcon={setShowTrayIcon}
        closeBehavior="minimize-to-tray"
        setCloseBehavior={setCloseBehavior}
      />,
    );

    expect((screen.getByLabelText('settings.closeBehavior') as HTMLSelectElement).disabled).toBe(
      true,
    );
    expect(screen.getByText('settings.closeBehaviorDisabledDesc')).toBeInTheDocument();
  });

  it('hydrates and persists closeBehavior and showTrayIcon without losing fields on unrelated writes', async () => {
    const saveMock = (
      window as unknown as {
        closureDesktop: {
          settings: {
            saveUserPreferences: ReturnType<typeof vi.fn>;
            loadUserPreferences: ReturnType<typeof vi.fn>;
          };
        };
      }
    ).closureDesktop.settings.saveUserPreferences;
    const loadMock = (
      window as unknown as {
        closureDesktop: { settings: { loadUserPreferences: ReturnType<typeof vi.fn> } };
      }
    ).closureDesktop.settings.loadUserPreferences;

    loadMock.mockResolvedValue({
      theme: 'system',
      locale: 'system',
      closeBehavior: 'minimize-to-tray',
      showTrayIcon: false,
    });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().closeBehavior).toBe('minimize-to-tray');
    expect(useTestStore.getState().showTrayIcon).toBe(false);

    // Invalid hand-edited values fall back to safe defaults.
    loadMock.mockResolvedValue({
      theme: 'system',
      locale: 'system',
      closeBehavior: 'invalid-value',
      showTrayIcon: 'yes',
    });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().closeBehavior).toBe('ask');
    expect(useTestStore.getState().showTrayIcon).toBe(true);

    useTestStore.getState().setCloseBehavior('quit');
    expect(saveMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ closeBehavior: 'quit', showTrayIcon: true }),
    );

    useTestStore.getState().setShowTrayIcon(false);
    expect(saveMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ closeBehavior: 'quit', showTrayIcon: false }),
    );

    // Unrelated preference mutation retains both tray preferences.
    saveMock.mockClear();
    useTestStore.getState().setAutoCheckUpdates(false);
    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        closeBehavior: 'quit',
        showTrayIcon: false,
        autoCheckUpdates: false,
      }),
    );
  });

  it('finds General settings via tray / close keywords in SettingsDialog search', async () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      theme: 'light',
      settingsDialogOpen: true,
      settingsSectionTarget: null,
    });

    render(
      <ClosureFluentProvider>
        <SettingsDialog open onClose={vi.fn()} />
      </ClosureFluentProvider>,
    );

    const dialog = await screen.findByRole('dialog');
    const search = within(dialog).getByRole('textbox');
    const nav = within(dialog).getByRole('navigation');

    for (const term of ['托盘', '关闭', 'tray', 'close']) {
      fireEvent.change(search, { target: { value: term } });
      expect(within(nav).getByRole('button', { name: /通用/ })).toBeInTheDocument();
    }

    vi.unstubAllGlobals();
  });
});
