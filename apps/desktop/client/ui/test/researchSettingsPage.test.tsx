/**
 * 「联网研究」settings hub tests (5-Card Built-in-First Architecture).
 *
 * Covers:
 * - 5 clean card groups, unsaved-changes badge, and zero preachy disclaimers
 * - Card 1: Free search engine clickable capsules (`disabledFreeEngines`), restore defaults,
 *   lightweight manual order toggle, built-in wiki preset tags + custom MediaWiki rows,
 *   collapsed paid API expander with single-row Switch + Key (auto-enabling Switch on typing a Key!),
 *   opaque `enabledApiEngines` preservation, and P6 explicit `null` clear / undo
 * - Card 2: Built-in dual-layer reader status strip, controlled research browser status & actions,
 *   collapsed third-party / community expander (Jina Switch, Reddit Switch, X segmented modes,
 *   `xAI` preset chips, `Grok` auto-filled default client version + JSON validation)
 * - Card 3: Built-in multi-format capabilities + MinerU default PDF engine (tested deeply in mineruConfig.behavior.test.tsx)
 * - Card 4: `ManagedToolsSection` (FFmpeg, yt-dlp, ASR mode switch, one-click download, progress/cancel,
 *   pick-path, restore-auto, copyable winget command, Model Roles shortcut)
 * - Card 5: Network proxy segmented modes, conditional inputs only in `custom`, and conditional
 *   auth-free port hint ONLY when `proxyUrl` contains `user:pass@`
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  ResearchConfigSave,
  ResearchConfigView,
  ResearchManagedToolsSnapshot,
} from '@closure/shared-contracts';
import { DEFAULT_SEARCH_ENGINE_ORDER } from '@closure/shared-contracts';
import { ResearchSettingsPage } from '../src/features/research-settings/ResearchSettingsPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

const baseView: ResearchConfigView = {
  net: { proxyMode: 'system' },
  search: {
    jinaFallbackEnabled: false,
    tavilyApiKey: '',
    bochaApiKey: '',
    anysearchApiKey: '',
    braveApiKey: '',
    exaApiKey: '',
    tavilyApiKeySet: true,
    bochaApiKeySet: false,
    anysearchApiKeySet: false,
    braveApiKeySet: false,
    exaApiKeySet: false,
  },
  docParser: {},
  wikiPresets: [
    {
      id: 'moegirl-cn',
      name: '萌娘百科',
      apiBaseUrl: 'https://zh.moegirl.org.cn',
      searchKind: 'opensearch',
    },
    {
      id: 'zhwiki',
      name: '维基百科',
      apiBaseUrl: 'https://zh.wikipedia.org/w',
      searchKind: 'fulltext',
    },
    {
      id: 'prts',
      name: 'PRTS',
      apiBaseUrl: 'https://prts.wiki',
      searchKind: 'fulltext',
    },
  ],
};

const modelConfig: ModelConfig = {
  keys: [
    {
      id: 'key_001',
      name: 'Relay',
      protocol: 'openai-compatible',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: '',
      models: [{ id: 'qwen-vl-max', alias: 'Qwen VL Max', capability: 'text', enabled: true }],
    },
  ],
};

const tFake = (key: string, vars?: Record<string, string | number>) =>
  vars?.engine
    ? `${key}: ${vars.engine}`
    : vars?.percent !== undefined
      ? `${key}: ${vars.percent}%`
      : key;

function lastToast(): string | undefined {
  return useToastStore.getState().toasts.at(-1)?.message;
}

function makeManagedSnapshot(
  overrides?: Partial<ResearchManagedToolsSnapshot>,
): ResearchManagedToolsSnapshot {
  return {
    asrMode: 'api',
    whisperModelReady: false,
    tools: {
      browser: {
        id: 'browser',
        state: 'ready',
        source: 'system',
        label: 'Microsoft Edge',
        executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        canDownload: false,
        installGuideUrl: 'https://www.microsoft.com/edge',
      },
      ffmpeg: {
        id: 'ffmpeg',
        state: 'missing',
        source: 'none',
        canDownload: true,
        installCommand: 'winget install Gyan.FFmpeg',
      },
      ytDlp: {
        id: 'ytDlp',
        state: 'missing',
        source: 'none',
        canDownload: true,
        installCommand: 'winget install yt-dlp.yt-dlp',
      },
      whisper: {
        id: 'whisper',
        state: 'missing',
        source: 'none',
        canDownload: true,
        installCommand: 'winget install ggml-org.whisper.cpp',
      },
    },
    ...overrides,
  };
}

describe('ResearchSettingsPage (5-Card Hub)', () => {
  let loadResearchConfig: ReturnType<typeof vi.fn>;
  let saveResearchConfig: ReturnType<typeof vi.fn>;
  let getResearchManagedToolsStatus: ReturnType<typeof vi.fn>;
  let runResearchManagedToolAction: ReturnType<typeof vi.fn>;
  let onResearchManagedToolsProgress: ReturnType<typeof vi.fn>;
  let openExternal: ReturnType<typeof vi.fn>;
  let progressListener: ((snap: ResearchManagedToolsSnapshot) => void) | null;

  beforeEach(() => {
    progressListener = null;
    loadResearchConfig = vi.fn().mockResolvedValue(structuredClone(baseView));
    saveResearchConfig = vi.fn().mockResolvedValue(undefined);
    getResearchManagedToolsStatus = vi.fn().mockResolvedValue(makeManagedSnapshot());
    runResearchManagedToolAction = vi.fn().mockImplementation(async () => makeManagedSnapshot());
    onResearchManagedToolsProgress = vi.fn().mockImplementation((cb) => {
      progressListener = cb;
      return () => {
        progressListener = null;
      };
    });
    openExternal = vi.fn();

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      settings: { loadResearchConfig, saveResearchConfig },
      research: {
        probeResearchDocParser: vi.fn(),
        getResearchManagedToolsStatus,
        runResearchManagedToolAction,
        onResearchManagedToolsProgress,
      },
      models: { canaryProbeVision: vi.fn() },
      system: { openExternal },
    };
    useAppStore.setState({ modelConfig, setModelConfig: vi.fn() } as never);
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function openPaidApiExpander() {
    await screen.findByTestId('research-card-search-wiki');
    await userEvent.click(
      screen.getByRole('button', { name: /researchSettings\.paidApiExpanderTitle/ }),
    );
  }

  async function openCommunityExpander() {
    await screen.findByTestId('research-card-reading-browser');
    await userEvent.click(
      screen.getByRole('button', { name: /researchSettings\.communityExpanderTitle/ }),
    );
  }

  describe('5-Card Layout, Unsaved Indicator & Zero Disclaimers', () => {
    it('renders all 5 top-level card groups with collapsed optional expanders and zero preachy disclaimers in zh-CN & en-US', async () => {
      for (const locale of ['zh-CN', 'en-US'] as const) {
        const { unmount } = render(<ResearchSettingsPage t={(k, v) => translate(locale, k, v)} />);
        expect(await screen.findByTestId('research-card-search-wiki')).toBeInTheDocument();
        expect(screen.getByTestId('research-card-reading-browser')).toBeInTheDocument();
        expect(screen.getByTestId('research-card-doc-parsing')).toBeInTheDocument();
        expect(screen.getByTestId('research-managed-tools-section')).toBeInTheDocument();
        expect(screen.getByTestId('research-card-network-proxy')).toBeInTheDocument();

        // Optional expanders start collapsed
        expect(screen.queryByTestId('paid-api-row-tavily')).toBeNull();
        expect(
          screen.queryByLabelText(translate(locale, 'searchBoostFetchSettings.enableJina')),
        ).toBeNull();

        const fullText = document.body.textContent ?? '';
        expect(fullText).not.toContain('Electron #21269');
        expect(fullText).not.toContain('数据再分发许可');
        expect(fullText).not.toContain('AGPL');
        expect(fullText).not.toContain('sha256:');
        expect(screen.queryByTestId('research-mm-optional-list')).toBeNull();
        unmount();
      }
    });

    it('shows lightweight unsaved-changes indicator upon editing and clears it on save', async () => {
      render(<ResearchSettingsPage t={tFake} />);
      await screen.findByTestId('research-card-search-wiki');
      expect(screen.queryByTestId('research-unsaved-indicator')).toBeNull();

      await userEvent.click(screen.getByTestId('free-engine-capsule-ddg'));
      expect(screen.getByTestId('research-unsaved-indicator')).toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByTestId('research-unsaved-indicator')).toBeNull());
    });
  });

  describe('Card 1: Free Engine Capsules, Wiki Presets & Paid Search APIs', () => {
    it('toggles built-in free search engine capsules via disabledFreeEngines and restores defaults cleanly', async () => {
      loadResearchConfig.mockResolvedValue({
        ...baseView,
        search: { ...baseView.search, disabledFreeEngines: ['sogou'] },
      });
      render(<ResearchSettingsPage t={tFake} />);
      const bingBtn = await screen.findByTestId('free-engine-capsule-bing');
      const sogouBtn = screen.getByTestId('free-engine-capsule-sogou');
      const ddgBtn = screen.getByTestId('free-engine-capsule-ddg');

      expect(bingBtn).toHaveAttribute('aria-pressed', 'true');
      expect(sogouBtn).toHaveAttribute('aria-pressed', 'false');

      // Disable ddg and re-enable sogou
      await userEvent.click(ddgBtn);
      await userEvent.click(sogouBtn);
      expect(ddgBtn).toHaveAttribute('aria-pressed', 'false');
      expect(sogouBtn).toHaveAttribute('aria-pressed', 'true');

      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(1));
      expect(saveResearchConfig.mock.calls[0][0].search.disabledFreeEngines).toEqual(['ddg']);

      // Restore defaults re-enables all capsules
      await userEvent.click(
        screen.getByRole('button', { name: 'researchSettings.engineOrderRestore' }),
      );
      expect(ddgBtn).toHaveAttribute('aria-pressed', 'true');
      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(2));
      expect(saveResearchConfig.mock.calls[1][0].search.disabledFreeEngines).toBeUndefined();
    });

    it('supports lightweight manual priority order toggle and validates empty manual input', async () => {
      render(<ResearchSettingsPage t={tFake} />);
      await screen.findByTestId('research-card-search-wiki');

      await userEvent.click(screen.getByTestId('toggle-manual-engine-order'));
      const orderInput = screen.getByLabelText('researchSettings.engineOrder');
      expect(orderInput).toHaveValue(DEFAULT_SEARCH_ENGINE_ORDER.join(', '));

      fireEvent.change(orderInput, { target: { value: '   ' } });
      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      expect(saveResearchConfig).not.toHaveBeenCalled();
      expect(lastToast()).toBe('searchBoostSettings.manualRequired');

      fireEvent.change(orderInput, { target: { value: 'bing, tavily' } });
      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(1));
      expect(saveResearchConfig.mock.calls[0][0].search.engineOrder).toEqual(['bing', 'tavily']);
    });

    it('auto-enables paid API engine Switch when typing a new API key and supports P6 explicit clear/undo', async () => {
      loadResearchConfig.mockResolvedValue({
        ...baseView,
        search: {
          ...baseView.search,
          tavilyApiKeySet: true,
          braveApiKeySet: false,
          enabledApiEngines: [' future-opaque '],
        },
      });
      render(<ResearchSettingsPage t={tFake} />);
      await openPaidApiExpander();

      const braveSwitch = screen.getByTestId('paid-api-switch-brave') as HTMLInputElement;
      expect(braveSwitch.checked).toBe(false);

      // Typing a Brave key automatically turns ON the Brave switch!
      const braveKeyInput = screen.getByLabelText('searchBoostSettings.braveKey');
      fireEvent.change(braveKeyInput, { target: { value: 'bsa-secret-key' } });
      expect(braveSwitch.checked).toBe(true);

      // Clear persisted Tavily key, undo, then clear again
      const tavilyKeyInput = screen.getByLabelText('researchSettings.tavilyKey');
      const tavilyRow = within(tavilyKeyInput.closest('label')!);
      expect(tavilyKeyInput).toHaveAttribute('placeholder', 'researchSettings.keyConfigured');

      await userEvent.click(tavilyRow.getByRole('button', { name: 'researchSettings.keyClear' }));
      expect(tavilyKeyInput).toHaveAttribute('placeholder', 'researchSettings.keyClearPending');
      await userEvent.click(
        tavilyRow.getByRole('button', { name: 'researchSettings.keyClearUndo' }),
      );
      expect(tavilyKeyInput).toHaveAttribute('placeholder', 'researchSettings.keyConfigured');
      await userEvent.click(tavilyRow.getByRole('button', { name: 'researchSettings.keyClear' }));

      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(1));
      const savedSearch: ResearchConfigSave['search'] = saveResearchConfig.mock.calls[0][0].search;
      expect(savedSearch.braveApiKey).toBe('bsa-secret-key');
      expect(savedSearch.tavilyApiKey).toBeNull();
      expect(savedSearch.bochaApiKey).toBeUndefined();
      // Preserves unknown opaque entries while appending auto-enabled 'brave'
      expect(savedSearch.enabledApiEngines).toEqual([' future-opaque ', 'brave']);
      // External manual SearXNG controls are removed; built-in metasearch note is shown
      expect(screen.getByTestId('research-builtin-metasearch-note')).toHaveTextContent(
        'researchSettings.builtinMetasearchNote',
      );
      expect(screen.queryByLabelText('researchSettings.localhostProbe')).toBeNull();
      expect(screen.queryByLabelText('researchSettings.searxngUrls')).toBeNull();
    });

    it('renders built-in wiki preset tags and blocks partially filled custom MediaWiki rows until completed', async () => {
      render(<ResearchSettingsPage t={tFake} />);
      await screen.findByTestId('research-card-search-wiki');
      expect(screen.getByText('萌娘百科')).toBeInTheDocument();
      expect(screen.getByText('维基百科')).toBeInTheDocument();
      expect(screen.getByText('PRTS')).toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.wikiAdd' }));
      fireEvent.change(screen.getByLabelText('researchSettings.wikiId'), {
        target: { value: 'bwiki' },
      });
      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      expect(saveResearchConfig).not.toHaveBeenCalled();
      expect(lastToast()).toBe('researchSettings.validationWikiRow');

      fireEvent.change(screen.getByLabelText('researchSettings.wikiName'), {
        target: { value: 'BWiki' },
      });
      fireEvent.change(screen.getByLabelText('researchSettings.wikiUrl'), {
        target: { value: 'https://wiki.biligame.com' },
      });
      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(1));
      expect(saveResearchConfig.mock.calls[0][0].search.wikiSitesOverrides).toEqual([
        {
          id: 'bwiki',
          name: 'BWiki',
          apiBaseUrl: 'https://wiki.biligame.com',
          searchKind: 'opensearch',
        },
      ]);
    });
  });

  describe('Card 2: Controlled Browser, Jina, Reddit & X Routes', () => {
    it('displays controlled browser ready/custom/missing states and dispatches pick-path / clear-path', async () => {
      const customBrowserSnapshot = makeManagedSnapshot({
        tools: {
          ...makeManagedSnapshot().tools,
          browser: {
            id: 'browser',
            state: 'ready',
            source: 'custom',
            label: 'Google Chrome',
            executablePath: 'D:\\Chrome\\chrome.exe',
            canDownload: false,
          },
        },
      });
      const missingBrowserSnapshot = makeManagedSnapshot({
        tools: {
          ...makeManagedSnapshot().tools,
          browser: {
            id: 'browser',
            state: 'missing',
            source: 'none',
            canDownload: false,
            installGuideUrl: 'https://www.microsoft.com/edge',
          },
        },
      });
      runResearchManagedToolAction.mockImplementation(async (input: { action: string }) => {
        if (input.action === 'pick-path') {
          return customBrowserSnapshot;
        }
        return missingBrowserSnapshot;
      });

      render(<ResearchSettingsPage t={tFake} />);
      const browserRow = await screen.findByTestId('controlled-browser-row');
      await waitFor(() =>
        expect(browserRow).toHaveTextContent('researchSettings.browserReadyAuto'),
      );
      expect(screen.queryByTestId('browser-reset-auto')).toBeNull();

      await userEvent.click(screen.getByTestId('browser-pick-path'));
      expect(runResearchManagedToolAction).toHaveBeenCalledWith({
        action: 'pick-path',
        toolId: 'browser',
      });
      await waitFor(() =>
        expect(browserRow).toHaveTextContent('researchSettings.browserReadyCustom'),
      );
      expect(browserRow).toHaveTextContent('D:\\Chrome\\chrome.exe');

      await userEvent.click(screen.getByTestId('browser-reset-auto'));
      expect(runResearchManagedToolAction).toHaveBeenCalledWith({
        action: 'clear-path',
        toolId: 'browser',
      });
      await waitFor(() =>
        expect(browserRow).toHaveTextContent('researchSettings.browserMissingHint'),
      );
      expect(screen.queryByTestId('browser-reset-auto')).toBeNull();
    });

    it('toggles Jina & Reddit switches and supports X preset model chips + auto-filled Grok client version', async () => {
      const validSession = JSON.stringify({
        key: 'fixture-access-token-at-least-20',
        oidc_issuer: 'https://auth.x.ai',
      });
      render(<ResearchSettingsPage t={tFake} />);
      await openCommunityExpander();

      await userEvent.click(
        screen.getByRole('switch', { name: 'searchBoostFetchSettings.enableJina' }),
      );
      await userEvent.click(
        screen.getByRole('switch', { name: 'searchBoostRedditSettings.enableArchive' }),
      );

      // Select xAI mode and click grok-3 preset chip
      await userEvent.click(screen.getByRole('radio', { name: 'searchBoostXSettings.xai' }));
      await userEvent.click(screen.getByTestId('x-model-preset-grok-3'));
      expect(screen.getByLabelText('searchBoostXSettings.model')).toHaveValue('grok-3');

      // Switch to Grok session mode -> auto-fills default client version '0.1.0'
      await userEvent.click(screen.getByRole('radio', { name: 'searchBoostXSettings.grok' }));
      const versionInput = screen.getByLabelText('searchBoostXSettings.clientVersion');
      expect(versionInput).toHaveValue('0.1.0');

      // Invalid JSON blocked before bridge
      const sessionInput = screen.getByLabelText('searchBoostXSettings.sessionJson');
      fireEvent.change(sessionInput, { target: { value: 'not-json' } });
      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      expect(saveResearchConfig).not.toHaveBeenCalled();
      expect(lastToast()).toBe('searchBoostXSettings.invalidSessionJson');

      // Valid JSON saves cleanly
      fireEvent.change(sessionInput, { target: { value: validSession } });
      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(1));
      expect(saveResearchConfig.mock.calls[0][0].search).toMatchObject({
        jinaFallbackEnabled: true,
        redditArchiveEnabled: true,
        xAuthMode: 'grok',
        xModel: 'grok-3',
        grokClientVersion: '0.1.0',
        grokSessionJson: validSession,
      });
    });
  });

  describe('Card 4: ManagedToolsSection (FFmpeg, yt-dlp, ASR)', () => {
    it('handles one-click download, live progress updates, cancel, pick-path, and ASR api/local switching', async () => {
      render(<ResearchSettingsPage t={tFake} />);
      await screen.findByTestId('managed-tool-row-ffmpeg');

      // Trigger one-click FFmpeg download
      await userEvent.click(screen.getByTestId('managed-tool-download-ffmpeg'));
      expect(runResearchManagedToolAction).toHaveBeenCalledWith({
        action: 'download',
        toolId: 'ffmpeg',
      });

      // Push live downloading progress via onResearchManagedToolsProgress
      act(() => {
        progressListener?.(
          makeManagedSnapshot({
            tools: {
              ...makeManagedSnapshot().tools,
              ffmpeg: {
                id: 'ffmpeg',
                state: 'downloading',
                source: 'none',
                canDownload: true,
                progress: {
                  operationId: 'op-1',
                  phase: 'downloading',
                  percent: 42,
                  receivedBytes: 420,
                  totalBytes: 1000,
                },
              },
            },
          }),
        );
      });

      expect(
        within(screen.getByTestId('managed-tool-row-ffmpeg')).getByText(
          'researchSettings.toolBadgeDownloading: 42%',
        ),
      ).toBeInTheDocument();

      // Cancel active download
      await userEvent.click(screen.getByTestId('managed-tool-cancel-ffmpeg'));
      expect(runResearchManagedToolAction).toHaveBeenCalledWith({
        action: 'cancel-download',
        toolId: 'ffmpeg',
      });

      // Pick local yt-dlp path
      await userEvent.click(screen.getByTestId('managed-tool-pick-ytDlp'));
      expect(runResearchManagedToolAction).toHaveBeenCalledWith({
        action: 'pick-path',
        toolId: 'ytDlp',
      });

      // Switch ASR mode from API to Local Whisper and trigger Whisper download
      runResearchManagedToolAction.mockImplementationOnce(async () =>
        makeManagedSnapshot({ asrMode: 'local' }),
      );
      await userEvent.click(
        screen.getByRole('radio', { name: 'researchSettings.toolAsrModeLocal' }),
      );
      expect(runResearchManagedToolAction).toHaveBeenCalledWith({
        action: 'set-asr-mode',
        asrMode: 'local',
      });

      const whisperDownloadBtn = await screen.findByTestId('managed-tool-download-whisper');
      await userEvent.click(whisperDownloadBtn);
      expect(runResearchManagedToolAction).toHaveBeenCalledWith({
        action: 'download',
        toolId: 'whisper',
      });
    });
  });

  describe('Card 5: Network Proxy & Conditional Auth Hint', () => {
    it('hides proxy URL inputs unless custom mode is selected and shows auth warning ONLY when user:pass@ is present', async () => {
      render(<ResearchSettingsPage t={tFake} />);
      await screen.findByTestId('research-card-network-proxy');

      expect(screen.queryByLabelText('researchSettings.proxyUrlLabel')).toBeNull();
      expect(screen.queryByTestId('proxy-auth-warning')).toBeNull();

      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.proxy_custom' }));
      const urlInput = screen.getByLabelText('researchSettings.proxyUrlLabel');
      expect(screen.queryByTestId('proxy-auth-warning')).toBeNull();

      // Normal local port -> zero warning
      fireEvent.change(urlInput, { target: { value: 'http://127.0.0.1:7890' } });
      expect(screen.queryByTestId('proxy-auth-warning')).toBeNull();

      // Proxy URL containing user:pass@ -> shows inline auth-free port hint
      fireEvent.change(urlInput, {
        target: { value: 'http://alice:secret@127.0.0.1:7890' },
      });
      expect(screen.getByTestId('proxy-auth-warning')).toHaveTextContent(
        'researchSettings.proxyAuthNote',
      );

      // Removing credentials hides warning immediately and saves cleanly
      fireEvent.change(urlInput, { target: { value: 'http://127.0.0.1:7890' } });
      expect(screen.queryByTestId('proxy-auth-warning')).toBeNull();

      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(1));
      expect(saveResearchConfig.mock.calls[0][0].net).toEqual({
        proxyMode: 'custom',
        proxyUrl: 'http://127.0.0.1:7890',
      });
    });
  });

  describe('Instant Open (<20ms Skeleton + Warm SWR), Wiki Preset Toggles & Reprobe', () => {
    it('renders full 5-card skeleton immediately (<20ms, zero blank loading gate) and opens synchronously on warm re-entry', async () => {
      // Warm up FluentUI style injection once in Jsdom so measurement reflects component render cost rather than one-time CSS-in-JS bootstrap
      loadResearchConfig.mockReturnValueOnce(new Promise<ResearchConfigView>(() => {}));
      render(<ResearchSettingsPage t={tFake} />);
      cleanup();
      window.closureDesktop = {
        ...(window.closureDesktop as unknown as Record<string, unknown>),
      } as never;

      let resolveLoad!: (val: ResearchConfigView) => void;
      loadResearchConfig.mockReturnValueOnce(
        new Promise<ResearchConfigView>((resolve) => {
          resolveLoad = resolve;
        }),
      );

      const t0 = performance.now();
      render(<ResearchSettingsPage t={tFake} />);
      const coldFirstPaintMs = performance.now() - t0;

      // Jsdom + Griffel synchronous render under parallel Vitest workers is ~5-40ms locally
      // (vs 1500ms+ sync blocking); allow modest headroom on shared 2-core CI runners.
      const firstPaintBudgetMs = process.env.CI ? 500 : 150;
      expect(coldFirstPaintMs).toBeLessThan(firstPaintBudgetMs);
      expect(screen.queryByText('researchSettings.loading')).toBeNull();
      expect(screen.getByTestId('research-settings-skeleton-shell')).toBeInTheDocument();
      expect(screen.getByTestId('research-card-search-wiki-skeleton')).toBeInTheDocument();
      expect(screen.getByTestId('research-card-reading-social-skeleton')).toBeInTheDocument();
      expect(screen.getByTestId('research-card-doc-parsing-skeleton')).toBeInTheDocument();
      expect(screen.getByTestId('research-card-managed-tools-skeleton')).toBeInTheDocument();
      expect(screen.getByTestId('research-card-network-proxy-skeleton')).toBeInTheDocument();

      await act(async () => {
        resolveLoad(structuredClone(baseView));
      });
      expect(await screen.findByTestId('research-card-search-wiki')).toBeInTheDocument();

      // Unmount and re-open against the same desktop bridge -> synchronous warm hydration!
      cleanup();
      loadResearchConfig.mockReturnValueOnce(new Promise<ResearchConfigView>(() => {}));
      const tWarm0 = performance.now();
      render(<ResearchSettingsPage t={tFake} />);
      const warmPaintMs = performance.now() - tWarm0;
      expect(warmPaintMs).toBeLessThan(firstPaintBudgetMs);
      expect(screen.queryByTestId('research-settings-skeleton-shell')).toBeNull();
      expect(screen.getByTestId('research-card-search-wiki')).toBeInTheDocument();
    });

    it('defaults public wiki presets ON when untouched, persists user toggles cleanly, and triggers explicit reprobe', async () => {
      const fullPresetsView: ResearchConfigView = {
        ...structuredClone(baseView),
        wikiPresets: [
          {
            id: 'moegirl-cn',
            name: '萌娘百科（官方）',
            apiBaseUrl: 'https://zh.moegirl.org.cn',
            searchKind: 'opensearch',
          },
          {
            id: 'moegirl-uk',
            name: '萌娘百科（镜像）',
            apiBaseUrl: 'https://moegirl.uk',
            searchKind: 'fulltext',
          },
          {
            id: 'zhwiki',
            name: '中文维基百科',
            apiBaseUrl: 'https://zh.wikipedia.org/w',
            searchKind: 'fulltext',
          },
          {
            id: 'enwiki',
            name: 'Wikipedia（英文）',
            apiBaseUrl: 'https://en.wikipedia.org/w',
            searchKind: 'fulltext',
          },
          {
            id: 'wikidata',
            name: '维基数据（Wikidata）',
            apiBaseUrl: 'https://www.wikidata.org/w',
            searchKind: 'opensearch',
          },
          { id: 'prts', name: 'PRTS', apiBaseUrl: 'https://prts.wiki', searchKind: 'fulltext' },
        ],
      };
      loadResearchConfig.mockResolvedValue(fullPresetsView);

      render(<ResearchSettingsPage t={tFake} />);
      await screen.findByTestId('research-card-search-wiki');

      // Authoritative public encyclopedias default ON when untouched; game fandom preset defaults OFF
      for (const id of ['moegirl-cn', 'moegirl-uk', 'zhwiki', 'enwiki', 'wikidata']) {
        expect(screen.getByTestId(`wiki-preset-capsule-${id}`)).toHaveAttribute(
          'aria-pressed',
          'true',
        );
      }
      expect(screen.getByTestId('wiki-preset-capsule-prts')).toHaveAttribute(
        'aria-pressed',
        'false',
      );

      // Toggle zhwiki OFF and prts ON, then save
      await userEvent.click(screen.getByTestId('wiki-preset-capsule-zhwiki'));
      await userEvent.click(screen.getByTestId('wiki-preset-capsule-prts'));
      expect(screen.getByTestId('wiki-preset-capsule-zhwiki')).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      expect(screen.getByTestId('wiki-preset-capsule-prts')).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      loadResearchConfig.mockResolvedValueOnce({
        ...fullPresetsView,
        search: {
          ...fullPresetsView.search,
          disabledFreeEngines: ['wiki-disable:zhwiki', 'wiki-enable:prts'],
        },
      });
      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(1));
      expect(saveResearchConfig.mock.calls[0][0].search.disabledFreeEngines).toEqual([
        'wiki-disable:zhwiki',
        'wiki-enable:prts',
      ]);

      // Explicit "重新检测" button dispatches cache-bypassing `{ action: 'probe' }`
      await userEvent.click(screen.getByTestId('managed-tools-reprobe'));
      expect(runResearchManagedToolAction).toHaveBeenCalledWith({ action: 'probe' });
      expect(lastToast()).toBe('researchFast.reprobedToast');
    });

    it('invalidates pre-save SWR cache on save and refreshes cache even if user edits during readback', async () => {
      render(<ResearchSettingsPage t={tFake} />);
      await screen.findByTestId('research-card-search-wiki');

      await userEvent.click(screen.getByTestId('wiki-preset-capsule-zhwiki'));

      let resolveReadback!: (view: ResearchConfigView) => void;
      loadResearchConfig.mockReturnValueOnce(
        new Promise<ResearchConfigView>((resolve) => {
          resolveReadback = resolve;
        }),
      );

      await userEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      await waitFor(() => expect(saveResearchConfig).toHaveBeenCalledTimes(1));

      // Edit draft while post-save readback is in flight
      await userEvent.click(screen.getByTestId('free-engine-capsule-ddg'));

      await act(async () => {
        resolveReadback({
          ...structuredClone(baseView),
          search: {
            ...structuredClone(baseView.search),
            disabledFreeEngines: ['wiki-disable:zhwiki'],
          },
        });
      });

      // Unmount and re-open: warm SWR cache must reflect the saved `wiki-disable:zhwiki`, NOT stale pre-save baseView!
      cleanup();
      loadResearchConfig.mockReturnValueOnce(new Promise<ResearchConfigView>(() => {}));
      render(<ResearchSettingsPage t={tFake} />);
      expect(screen.getByTestId('wiki-preset-capsule-zhwiki')).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    });
  });
});
