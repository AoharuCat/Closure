import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DOC_PARSER_V2_SETTINGS,
  MINERU_LOCAL_VERSION,
  type DocParserV2View,
  type MineruResourceActionRequest,
  type MineruResourceProgressEvent,
  type MineruResourceStatus,
  type ResearchConfigSave,
  type ResearchConfigView,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { ResearchSettingsPage } from '../src/features/research-settings/ResearchSettingsPage';
import { DeepReadParserBadge } from '../src/features/deep-creative/v2/DeepReadParserBadge';
import { SUPPORTED_LOCALES } from '../src/shared/i18n/locales';
import { translate } from '../src/shared/i18n/useI18n';
import { useToastStore } from '../src/shared/store/toastStore';

const tKey = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}: ${Object.values(vars).join(' | ')}` : key;
const revision = (c: string) => `sha256:${c.repeat(64)}` as const;
const renderSettingsPage = () =>
  render(
    <ClosureFluentProvider>
      <ResearchSettingsPage t={tKey} />
    </ClosureFluentProvider>,
  );

function makeStatus(overrides: Partial<MineruResourceStatus> = {}): MineruResourceStatus {
  return {
    platform: 'win32',
    arch: 'x64',
    targetVersion: MINERU_LOCAL_VERSION,
    installedVersion: null,
    state: 'not_installed',
    source: 'none',
    calibratedTiers: [],
    runtimeCalibrated: true,
    weightsReady: false,
    runtimeReady: false,
    canDownload: true,
    canImportArchive: true,
    activeOperationId: null,
    errorCode: null,
    errorMessage: null,
    totalBytesExpected: 220 * 1024 * 1024,
    installedPathSummary: null,
    ...overrides,
  };
}

function makeResearchView(docOverrides: Partial<DocParserV2View> = {}): ResearchConfigView {
  return {
    net: { proxyMode: 'system' },
    search: {
      jinaFallbackEnabled: false,
      tavilyApiKey: '',
      bochaApiKey: '',
      anysearchApiKey: '',
      braveApiKey: '',
      exaApiKey: '',
      tavilyApiKeySet: false,
      bochaApiKeySet: false,
      anysearchApiKeySet: false,
      braveApiKeySet: false,
      exaApiKeySet: false,
    },
    docParser: {},
    wikiPresets: [],
    docParserV2: {
      version: 2,
      revision: revision('1'),
      ...structuredClone(DEFAULT_DOC_PARSER_V2_SETTINGS),
      onlineApiKey: '',
      onlineApiKeySet: false,
      keyProtection: 'available',
      readiness: 'local-runtime-not-ready',
      ...docOverrides,
    },
  };
}

describe('MinerU 4.4.6 in-app runtime download/import/remove & online allowAdultCloudUpload', () => {
  let savedView: ResearchConfigView;
  let currentStatus: MineruResourceStatus;
  let progressListener: ((event: MineruResourceProgressEvent) => void) | null;
  let loadConfig: ReturnType<typeof vi.fn>;
  let saveConfig: ReturnType<typeof vi.fn>;
  let getStatus: ReturnType<typeof vi.fn>;
  let runAction: ReturnType<typeof vi.fn>;
  let unsubscribeSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    savedView = makeResearchView();
    currentStatus = makeStatus();
    progressListener = null;
    unsubscribeSpy = vi.fn();

    loadConfig = vi.fn().mockImplementation(async () => structuredClone(savedView));
    saveConfig = vi.fn().mockImplementation(async (payload: ResearchConfigSave) => {
      if (payload.docParserV2) {
        savedView.docParserV2 = {
          ...savedView.docParserV2!,
          revision: revision('2'),
          mode: payload.docParserV2.mode,
          local: payload.docParserV2.local,
          online: payload.docParserV2.online,
        };
      }
    });
    getStatus = vi.fn().mockImplementation(async () => structuredClone(currentStatus));
    runAction = vi.fn().mockImplementation(async (req: MineruResourceActionRequest) => {
      if (req.action === 'download') {
        currentStatus = makeStatus({ state: 'downloading', activeOperationId: 'op-dl-1' });
      } else if (req.action === 'cancel') {
        currentStatus = makeStatus({ state: 'not_installed', activeOperationId: null });
      } else if (req.action === 'pick_and_import_archive') {
        currentStatus = makeStatus({
          state: 'ready',
          source: 'user_installed',
          installedVersion: MINERU_LOCAL_VERSION,
          runtimeReady: true,
          weightsReady: true,
          calibratedTiers: ['flash', 'basic'],
          installedPathSummary: '~/.closure/mineru/installed',
        });
      } else if (req.action === 'remove') {
        currentStatus = makeStatus({ state: 'not_installed', source: 'none' });
      }
      return structuredClone(currentStatus);
    });

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      settings: { loadResearchConfig: loadConfig, saveResearchConfig: saveConfig },
      research: {
        getMineruResourcesStatus: getStatus,
        runMineruResourcesAction: runAction,
        onMineruResourcesProgress: vi.fn((cb: (event: MineruResourceProgressEvent) => void) => {
          progressListener = cb;
          return unsubscribeSpy;
        }),
      },
      system: { platform: 'win32', openExternal: vi.fn() },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useToastStore.setState({ toasts: [] });
  });

  it('handles download -> live progress (bytes/files/speed) -> cancel -> completed hot-activation refresh -> remove', async () => {
    const { unmount } = renderSettingsPage();

    const dlBtn = await screen.findByTestId('mineru-runtime-download-btn');
    expect(screen.getByTestId('mineru-runtime-state-badge')).toHaveAttribute(
      'data-state',
      'not_installed',
    );
    expect(screen.getByTestId('mineru-runtime-import-btn')).toBeEnabled();

    // Start download
    fireEvent.click(dlBtn);
    await waitFor(() => expect(runAction).toHaveBeenCalledWith({ action: 'download' }));
    expect(await screen.findByTestId('mineru-runtime-cancel-btn')).toBeEnabled();

    // Emit live weights progress event -> LocalModelProgressBox renders percent, bytes, files, speed
    act(() => {
      progressListener?.({
        operationId: 'op-dl-1',
        phase: 'weights',
        fileIndex: 3,
        totalFiles: 15,
        fileName: 'layout.onnx',
        receivedBytes: 50 * 1024 * 1024,
        totalBytes: 100 * 1024 * 1024,
        overallReceivedBytes: 250 * 1024 * 1024,
        overallTotalBytes: 500 * 1024 * 1024,
        speedBytesPerSec: 12 * 1024 * 1024,
        message: null,
      });
    });

    expect(screen.getByTestId('mineru-runtime-phase-row')).toHaveTextContent('layout.onnx');
    expect(screen.getByText(/localModelProgress\.percent: 50/)).toBeInTheDocument();
    expect(screen.getByText(/localModelProgress\.verifiedFiles: 3 \| 15/)).toBeInTheDocument();
    expect(screen.getByText('12.0 MB/s')).toBeInTheDocument();

    // Cancel active download
    fireEvent.click(screen.getByTestId('mineru-runtime-cancel-btn'));
    await waitFor(() =>
      expect(runAction).toHaveBeenCalledWith({ action: 'cancel', operationId: 'op-dl-1' }),
    );

    // Emit completed event -> refreshes status & hot-activates ResearchSettingsPage docParserV2
    currentStatus = makeStatus({
      state: 'ready',
      source: 'user_installed',
      installedVersion: MINERU_LOCAL_VERSION,
      runtimeReady: true,
      weightsReady: true,
      calibratedTiers: ['flash', 'basic', 'standard'],
      installedPathSummary: 'C:/Users/demo/AppData/Closure/mineru',
    });
    savedView.docParserV2!.readiness = 'ready';
    savedView.docParserV2!.calibratedTiers = ['flash', 'basic', 'standard'];

    const loadsBefore = loadConfig.mock.calls.length;
    act(() => {
      progressListener?.({
        operationId: 'op-dl-done',
        phase: 'completed',
        fileIndex: 15,
        totalFiles: 15,
        fileName: null,
        receivedBytes: 500 * 1024 * 1024,
        totalBytes: 500 * 1024 * 1024,
        overallReceivedBytes: 500 * 1024 * 1024,
        overallTotalBytes: 500 * 1024 * 1024,
        speedBytesPerSec: null,
        message: null,
      });
    });

    await waitFor(() => expect(loadConfig.mock.calls.length).toBeGreaterThan(loadsBefore));
    await waitFor(() =>
      expect(screen.getByTestId('mineru-runtime-state-badge')).toHaveAttribute(
        'data-state',
        'ready',
      ),
    );
    expect(screen.getByTestId('mineru-runtime-state-badge')).toHaveTextContent(
      'researchSettings.mineruState_ready_installed',
    );
    expect(screen.getByTestId('mineru-runtime-remove-btn')).toBeEnabled();

    // Remove installed runtime
    fireEvent.click(screen.getByTestId('mineru-runtime-remove-btn'));
    await waitFor(() => expect(runAction).toHaveBeenCalledWith({ action: 'remove' }));
    await waitFor(() =>
      expect(screen.getByTestId('mineru-runtime-state-badge')).toHaveAttribute(
        'data-state',
        'not_installed',
      ),
    );

    unmount();
    expect(unsubscribeSpy).toHaveBeenCalledOnce();
  });

  it('hides Remove for bundled runtime and handles uncalibrated / import / error / unsupported states honestly', async () => {
    // 1. Bundled ready -> no Remove button
    currentStatus = makeStatus({
      state: 'ready',
      source: 'bundled',
      installedVersion: '4.1.3',
      runtimeReady: true,
      weightsReady: true,
      calibratedTiers: ['basic'],
    });
    renderSettingsPage();
    await waitFor(() =>
      expect(screen.getByTestId('mineru-runtime-state-badge')).toHaveTextContent(
        'researchSettings.mineruState_ready_bundled',
      ),
    );
    expect(screen.queryByTestId('mineru-runtime-remove-btn')).toBeNull();
    cleanup();

    // 2. Uncalibrated -> import syncs unedited absent draft tier, remove clears stale readiness
    savedView = makeResearchView({
      revision: 'absent',
      readiness: 'local-runtime-not-ready',
      local: { tier: 'basic', ocrMode: 'auto' },
    });
    currentStatus = makeStatus({
      state: 'uncalibrated',
      runtimeCalibrated: false,
      canDownload: false,
      canImportArchive: true,
    });
    renderSettingsPage();
    await screen.findByTestId('mineru-runtime-uncalibrated-notice');
    expect(screen.queryByTestId('mineru-runtime-download-btn')).toBeNull();
    savedView = makeResearchView({
      revision: revision('3'),
      readiness: 'ready',
      local: { tier: 'flash', ocrMode: 'auto' },
      calibratedTiers: ['flash', 'basic', 'standard', 'advanced'],
    });
    fireEvent.click(screen.getByTestId('mineru-runtime-import-btn'));
    await waitFor(() =>
      expect(runAction).toHaveBeenCalledWith({ action: 'pick_and_import_archive' }),
    );
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'researchSettings.mineruTier' })).toHaveValue(
        'flash',
      ),
    );
    expect(screen.queryByText('researchSettings.mineruTierUncalibratedHint')).toBeNull();
    const loadsBeforeRemove = loadConfig.mock.calls.length;
    savedView = makeResearchView({
      revision: revision('3'),
      readiness: 'local-runtime-not-ready',
      local: { tier: 'flash', ocrMode: 'auto' },
      calibratedTiers: [],
    });
    runAction.mockResolvedValueOnce(
      makeStatus({
        state: 'uncalibrated',
        source: 'none',
        runtimeCalibrated: false,
        canDownload: false,
        canImportArchive: true,
      }),
    );
    fireEvent.click(screen.getByTestId('mineru-runtime-remove-btn'));
    await waitFor(() => expect(loadConfig.mock.calls.length).toBeGreaterThan(loadsBeforeRemove));
    await waitFor(() =>
      expect(screen.getByTestId('mineru-runtime-state-badge')).toHaveAttribute(
        'data-state',
        'uncalibrated',
      ),
    );
    expect(screen.getByTestId('mineru-runtime-uncalibrated-notice')).toBeInTheDocument();
    expect(
      await screen.findByText('researchSettings.mineruTierUncalibratedHint'),
    ).toBeInTheDocument();
    cleanup();

    // 3. Error -> shows error banner and Retry button
    currentStatus = makeStatus({
      state: 'error',
      canDownload: true,
      canImportArchive: true,
      errorCode: 'checksum-mismatch',
      errorMessage: 'SHA-256 verification failed',
    });
    renderSettingsPage();
    expect(await screen.findByTestId('mineru-runtime-error-banner')).toHaveTextContent(
      'SHA-256 verification failed',
    );
    expect(screen.getByTestId('mineru-runtime-retry-btn')).toBeEnabled();
    cleanup();

    // 4. Unsupported (darwin) -> quick-switch online/self_hosted, zero disabled download button
    currentStatus = makeStatus({
      platform: 'darwin',
      arch: 'arm64',
      state: 'unsupported',
      canDownload: false,
      canImportArchive: false,
    });
    renderSettingsPage();
    await screen.findByTestId('mineru-macos-guidance');
    expect(screen.queryByTestId('mineru-macos-local-disabled-btn')).toBeNull();
    expect(screen.queryByTestId('mineru-runtime-download-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('mineru-macos-switch-online-btn'));
    expect(screen.getByTestId('mineru-pane-online')).toBeInTheDocument();
  });

  it('round-trips online allowAdultCloudUpload switch (default OFF fail-closed, zero toggle echo)', async () => {
    savedView = makeResearchView({ mode: 'online', readiness: 'ready', onlineApiKeySet: true });
    renderSettingsPage();

    const toggle = await screen.findByTestId('mineru-allow-adult-cloud-upload-switch');
    expect(toggle).not.toBeChecked();

    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(useToastStore.getState().toasts).toHaveLength(0);

    const saveBtn = screen.getByRole('button', { name: 'researchSettings.save' });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
    expect(saveConfig.mock.calls[0][0].docParserV2.online.allowAdultCloudUpload).toBe(true);

    await waitFor(() => {
      expect(screen.queryByTestId('research-unsaved-indicator')).toBeNull();
      expect(saveBtn).toBeDisabled();
    });
    expect(screen.getByTestId('mineru-allow-adult-cloud-upload-switch')).toBeChecked();
  });
});

describe('DeepReadParserBadge honest readiness & 10-locale sweep', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('defaults to built-in PDF badge when MinerU is not ready and upgrades dynamically when ready', async () => {
    const loadConfig = vi
      .fn()
      .mockResolvedValueOnce(
        makeResearchView({ mode: 'local', readiness: 'local-runtime-not-ready' }),
      )
      .mockResolvedValueOnce(makeResearchView({ mode: 'local', readiness: 'ready' }))
      .mockResolvedValueOnce(makeResearchView({ mode: 'self_hosted', readiness: 'ready' }))
      .mockResolvedValueOnce(makeResearchView({ mode: 'online', readiness: 'ready' }));
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      settings: { loadResearchConfig: loadConfig },
    };

    const { unmount: u1 } = render(<DeepReadParserBadge t={tKey} />);
    await waitFor(() => expect(loadConfig).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('di-deep-read-parser-badge')).toHaveAttribute(
      'data-parser-readiness',
      'builtin-pdf',
    );
    expect(screen.getByTestId('di-deep-read-parser-badge')).toHaveTextContent(
      'deepCreative.v2.scenarios.mineruReadyBadge',
    );
    u1();

    const { unmount: u2 } = render(<DeepReadParserBadge t={tKey} />);
    await waitFor(() =>
      expect(screen.getByTestId('di-deep-read-parser-badge')).toHaveAttribute(
        'data-parser-readiness',
        'mineru-local',
      ),
    );
    u2();

    const { unmount: u3 } = render(<DeepReadParserBadge t={tKey} />);
    await waitFor(() =>
      expect(screen.getByTestId('di-deep-read-parser-badge')).toHaveAttribute(
        'data-parser-readiness',
        'mineru-self_hosted',
      ),
    );
    u3();

    render(<DeepReadParserBadge t={tKey} />);
    await waitFor(() =>
      expect(screen.getByTestId('di-deep-read-parser-badge')).toHaveAttribute(
        'data-parser-readiness',
        'mineru-online',
      ),
    );
  });

  it('removes retired docling copy and resolves all new MinerU 4.4.6 keys cleanly across 10 locales', () => {
    const researchKeys = [
      'docSubtitle',
      'mineruReadiness_local-runtime-not-ready',
      'mineruRuntimeCardTitle',
      ...[
        'not_installed',
        'downloading',
        'verifying',
        'extracting',
        'ready',
        'ready_bundled',
        'ready_installed',
        'uncalibrated',
        'unsupported',
        'error',
      ].map((s) => `mineruState_${s}`),
      ...['runtime', 'extracting', 'weights', 'verifying', 'activating'].map(
        (p) => `mineruPhase_${p}`,
      ),
      ...['bundled', 'user_installed', 'none'].map((s) => `mineruSource_${s}`),
      ...(
        'mineruDownloadBtn mineruDownloadBtnWithSize mineruRetryDownloadBtn mineruCancelBtn ' +
        'mineruImportArchiveBtn mineruRemoveBtn mineruNotInstalledDesc mineruReadyMeta ' +
        'mineruUncalibratedDesc mineruUnsupportedTitle mineruUnsupportedBody ' +
        'mineruErrorFallback mineruAllowAdultCloudUpload mineruAllowAdultCloudUploadHint'
      ).split(' '),
    ];
    for (const locale of SUPPORTED_LOCALES) {
      const scanned = translate(locale, 'agent.uploadStateErrorScanned');
      expect(scanned.toLowerCase(), `${locale} scanned`).not.toContain('docling');
      expect(scanned, `${locale} scanned`).toContain('MinerU');

      for (const key of researchKeys) {
        const full = `researchSettings.${key}`;
        const val = translate(locale, full, {
          version: MINERU_LOCAL_VERSION,
          size: '220 MB',
          source: 'Bundled',
          tiers: 'Basic',
        });
        expect(val, `${locale} ${full}`).not.toBe(full);
        expect(val, `${locale} ${full} unexpanded`).not.toMatch(/\{(version|size|source|tiers)\}/);
        if (key === 'mineruReadiness_local-runtime-not-ready') {
          expect(val, `${locale} ${full}`).not.toMatch(/下方|below/i);
        }
      }

      for (const badgeKey of [
        'mineruReadyBadge',
        'mineruLocalReadyBadge',
        'mineruSelfHostedReadyBadge',
        'mineruOnlineReadyBadge',
      ]) {
        const full = `deepCreative.v2.scenarios.${badgeKey}`;
        expect(translate(locale, full), `${locale} ${full}`).not.toBe(full);
      }
    }
  });
});
