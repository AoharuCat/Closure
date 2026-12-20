import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DocParserProbeResult,
  DocParserV2View,
  NativeOcrCapability,
  ResearchConfigSave,
  ResearchConfigView,
} from '@closure/shared-contracts';
import { DEFAULT_DOC_PARSER_V2_SETTINGS } from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import {
  MineruConfigSection,
  seedMineruDraft,
} from '../src/features/research-settings/MineruConfigSection';
import { ResearchSettingsPage } from '../src/features/research-settings/ResearchSettingsPage';
import { deriveGuideReadiness, type GuideOwners } from '../src/features/onboarding/readiness';
import { probeDocParserEndpoint } from '../src/shared/api/researchConfig';
import { SUPPORTED_LOCALES } from '../src/shared/i18n/locales';
import { translate } from '../src/shared/i18n/useI18n';
import { useToastStore } from '../src/shared/store/toastStore';

const tKey = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}: ${Object.values(vars).join(' | ')}` : key;
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);
const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const revision = (c: string) => `sha256:${c.repeat(64)}` as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}

function makeDocParserView(overrides: Partial<DocParserV2View> = {}): DocParserV2View {
  return {
    version: 2,
    revision: revision('1'),
    ...structuredClone(DEFAULT_DOC_PARSER_V2_SETTINGS),
    onlineApiKey: '',
    onlineApiKeySet: false,
    keyProtection: 'available',
    readiness: 'local-runtime-not-ready',
    ...overrides,
  };
}

function makeResearchView(docParserOverrides: Partial<DocParserV2View> = {}): ResearchConfigView {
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
    docParserV2: makeDocParserView(docParserOverrides),
  };
}

describe('MinerU honest nativeOcrCapability badge', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useToastStore.setState({ toasts: [] });
  });

  it('removes hardcoded OCR pill from BUILTIN_FORMAT_CAPS and renders ready status dynamically', () => {
    const cap: NativeOcrCapability = {
      status: 'ready',
      backend: 'windows-winrt',
      platform: 'win32',
      availableLanguages: ['zh-Hans-CN', 'en-US'],
    };
    const draft = seedMineruDraft(makeDocParserView({ nativeOcrCapability: cap }))!;
    render(
      <ClosureFluentProvider>
        <MineruConfigSection draft={draft} onChange={vi.fn()} disabled={false} t={tKey} />
      </ClosureFluentProvider>,
    );

    const tagStrip = screen.getByRole('list', { name: 'researchSettings.docBuiltinTitle' });
    expect(tagStrip.textContent).not.toContain('docCap_ocr');
    expect(within(tagStrip).getAllByRole('listitem')).toHaveLength(7);

    const badge = screen.getByTestId('native-ocr-capability-badge');
    expect(badge).toHaveAttribute('data-status', 'ready');
    expect(badge.className).toContain('research-status-badge--ready');
    expect(badge).toHaveTextContent('researchSettings.nativeOcrStatus_ready');
    expect(screen.queryByTestId('native-ocr-install-hint')).toBeNull();
  });

  it('renders warning badge with Linux installHint and Wayland-safe clipboard copy for missing_engine', async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('wayland unfocused'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const cap: NativeOcrCapability = {
      status: 'missing_engine',
      backend: 'linux-tesseract',
      platform: 'linux',
      installHint: 'sudo apt install tesseract-ocr tesseract-ocr-chi-sim',
    };
    const draft = seedMineruDraft(makeDocParserView({ nativeOcrCapability: cap }))!;
    render(
      <ClosureFluentProvider>
        <MineruConfigSection draft={draft} onChange={vi.fn()} disabled={false} t={tKey} />
      </ClosureFluentProvider>,
    );

    const badge = screen.getByTestId('native-ocr-capability-badge');
    expect(badge).toHaveAttribute('data-status', 'missing_engine');
    expect(badge.className).toContain('research-status-badge--warning');
    expect(badge).toHaveTextContent('researchSettings.nativeOcrStatus_missing_engine');

    const hintCode = screen.getByTestId('native-ocr-install-hint');
    expect(hintCode).toHaveTextContent('sudo apt install tesseract-ocr tesseract-ocr-chi-sim');

    // First click succeeds -> shows toast
    fireEvent.click(screen.getByTestId('native-ocr-copy-hint-btn'));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.at(-1)?.message).toBe(
        'researchSettings.nativeOcrCopiedToast',
      ),
    );
    expect(writeText).toHaveBeenCalledWith('sudo apt install tesseract-ocr tesseract-ocr-chi-sim');

    // Second click fails on Wayland -> warns, does NOT throw or show another success toast
    useToastStore.setState({ toasts: [] });
    fireEvent.click(screen.getByTestId('native-ocr-copy-hint-btn'));
    await waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(1));
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('renders warning badge with missing language list and installHint for missing_lang_pack', () => {
    const cap: NativeOcrCapability = {
      status: 'missing_lang_pack',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: ['eng'],
      missingLanguages: ['chi_sim'],
      installHint: 'sudo apt install tesseract-ocr-chi-sim',
    };
    const draft = seedMineruDraft(makeDocParserView({ nativeOcrCapability: cap }))!;
    render(
      <ClosureFluentProvider>
        <MineruConfigSection draft={draft} onChange={vi.fn()} disabled={false} t={tKey} />
      </ClosureFluentProvider>,
    );

    const badge = screen.getByTestId('native-ocr-capability-badge');
    expect(badge).toHaveAttribute('data-status', 'missing_lang_pack');
    expect(badge.className).toContain('research-status-badge--warning');
    expect(screen.getByTestId('native-ocr-capability-row')).toHaveTextContent('chi_sim');
    expect(screen.getByTestId('native-ocr-install-hint')).toHaveTextContent(
      'sudo apt install tesseract-ocr-chi-sim',
    );
  });

  it('renders neutral badge for unsupported and unknown (absent capability) without promising OCR', () => {
    const unsupportedCap: NativeOcrCapability = {
      status: 'unsupported',
      backend: 'none',
      platform: 'freebsd',
    };
    const draftUnsupported = seedMineruDraft(
      makeDocParserView({ nativeOcrCapability: unsupportedCap }),
    )!;
    const { rerender } = render(
      <ClosureFluentProvider>
        <MineruConfigSection
          draft={draftUnsupported}
          onChange={vi.fn()}
          disabled={false}
          t={tKey}
        />
      </ClosureFluentProvider>,
    );

    const badge = screen.getByTestId('native-ocr-capability-badge');
    expect(badge).toHaveAttribute('data-status', 'unsupported');
    expect(badge.className).toContain('research-status-badge--neutral');
    expect(screen.queryByTestId('native-ocr-install-hint')).toBeNull();

    const draftUnknown = seedMineruDraft(makeDocParserView({ nativeOcrCapability: undefined }))!;
    rerender(
      <ClosureFluentProvider>
        <MineruConfigSection draft={draftUnknown} onChange={vi.fn()} disabled={false} t={tKey} />
      </ClosureFluentProvider>,
    );
    const unknownBadge = screen.getByTestId('native-ocr-capability-badge');
    expect(unknownBadge).toHaveAttribute('data-status', 'unknown');
    expect(unknownBadge.className).toContain('research-status-badge--neutral');
  });
});

describe('MinerU self_hosted mode panel, three-state token, and /v1/health probe', () => {
  let saved: ResearchConfigView;
  let load: ReturnType<typeof vi.fn>;
  let save: ReturnType<typeof vi.fn>;
  let probe: ReturnType<typeof vi.fn>;
  let activePlatform: string;

  beforeEach(() => {
    activePlatform = 'win32';
    saved = makeResearchView();
    load = vi.fn().mockImplementation(async () => structuredClone(saved));
    save = vi.fn().mockImplementation(async (payload: ResearchConfigSave) => {
      const cfg = payload.docParserV2;
      if (cfg) {
        const nextBaseUrl = cfg.selfHosted
          ? cfg.selfHosted.baseUrl
          : (saved.docParserV2?.selfHosted?.baseUrl ?? '');
        const prevHasToken = Boolean(saved.docParserV2?.selfHosted?.hasAuthToken);
        const nextHasToken =
          cfg.selfHosted?.authToken === null
            ? false
            : cfg.selfHosted?.authToken
              ? true
              : prevHasToken;
        saved.docParserV2 = {
          ...saved.docParserV2!,
          revision: revision(nextBaseUrl.includes('9000') ? '9' : 'a'),
          mode: cfg.mode,
          local: cfg.local,
          online: cfg.online,
          selfHosted:
            cfg.selfHosted !== undefined || saved.docParserV2?.selfHosted !== undefined
              ? {
                  baseUrl: nextBaseUrl,
                  hasAuthToken: nextHasToken,
                  ...(nextHasToken ? { authTokenMask: '••••••••' as const } : {}),
                }
              : undefined,
          readiness:
            cfg.mode === 'self_hosted'
              ? nextBaseUrl
                ? 'ready'
                : 'self-hosted-url-missing'
              : 'local-runtime-not-ready',
        };
      }
    });
    probe = vi.fn().mockResolvedValue({ ok: true, kind: 'mineru' } satisfies DocParserProbeResult);

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      settings: { loadResearchConfig: load, saveResearchConfig: save },
      research: { probeResearchDocParser: probe },
      system: {
        get platform() {
          return activePlatform;
        },
        openExternal: vi.fn(),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useToastStore.setState({ toasts: [] });
  });

  async function openPage(tFn = tKey) {
    render(
      <ClosureFluentProvider>
        <ResearchSettingsPage t={tFn} />
      </ClosureFluentProvider>,
    );
    await screen.findByTestId('research-card-doc-parsing');
  }

  async function commitSave() {
    const before = save.mock.calls.length;
    const btn = screen.getByRole('button', { name: 'researchSettings.save' });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(before + 1);
      expect(screen.queryByTestId('research-unsaved-indicator')).toBeNull();
      expect(btn).toBeDisabled();
    });
  }

  it('switches to self_hosted mode, validates invalid URLs pre-dispatch, saves baseUrl + three-state Bearer token, and never echoes plaintext', async () => {
    await openPage();

    // Switch to 3rd radio: self_hosted
    fireEvent.click(screen.getByRole('radio', { name: 'researchSettings.mineruSelfHosted' }));
    expect(screen.getByTestId('mineru-pane-self-hosted')).toBeInTheDocument();
    expect(screen.queryByTestId('mineru-pane-local')).toBeNull();
    expect(screen.queryByTestId('mineru-pane-online')).toBeNull();

    // Unsaved self_hosted disables Test Connection and shows save-first guidance
    expect(screen.getByTestId('mineru-self-hosted-test-btn')).toBeDisabled();
    expect(screen.getByTestId('mineru-self-hosted-save-hint')).toBeInTheDocument();

    const urlInput = screen.getByTestId('mineru-self-hosted-url-input');
    const tokenInput = screen.getByLabelText('researchSettings.mineruSelfHostedToken');
    expect(tokenInput).toHaveAttribute('type', 'password');
    expect(tokenInput).toHaveAttribute('autocomplete', 'off');

    // Invalid URLs (userinfo / query / non-http) show inline error and block bridge dispatch
    for (const badUrl of [
      'http://user:pass@127.0.0.1:8000',
      'http://127.0.0.1:8000?foo=bar',
      'ftp://127.0.0.1:8000',
      'not-a-url',
    ]) {
      fireEvent.change(urlInput, { target: { value: badUrl } });
      expect(screen.getByTestId('mineru-self-hosted-url-error')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
      expect(save).not.toHaveBeenCalled();
    }

    // Valid URL + optional Bearer token -> saves cleanly, normalizes trailing slash, wipes secret input
    fireEvent.change(urlInput, { target: { value: 'http://192.168.1.50:8000/' } });
    expect(screen.queryByTestId('mineru-self-hosted-url-error')).toBeNull();
    fireEvent.change(tokenInput, { target: { value: 'lan-bearer-secret' } });
    await commitSave();

    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].docParserV2).toMatchObject({
      mode: 'self_hosted',
      selfHosted: {
        baseUrl: 'http://192.168.1.50:8000',
        authToken: 'lan-bearer-secret',
      },
    });

    // After readback: input is empty, placeholder indicates configured, raw secret never in DOM
    const tokenInputAfter = screen.getByLabelText('researchSettings.mineruSelfHostedToken');
    expect(tokenInputAfter).toHaveValue('');
    expect(tokenInputAfter).toHaveAttribute('placeholder', 'researchSettings.keyConfigured');
    expect(document.body.textContent).not.toContain('lan-bearer-secret');

    // Retain semantics: changing only URL sends authToken: ''
    fireEvent.change(screen.getByTestId('mineru-self-hosted-url-input'), {
      target: { value: 'http://127.0.0.1:9000' },
    });
    await commitSave();
    expect(save.mock.calls[1][0].docParserV2.selfHosted).toEqual({
      baseUrl: 'http://127.0.0.1:9000',
      authToken: '',
    });

    // Clear & undo -> then clear + whitespace sends null
    const tokenRow = within(
      screen.getByLabelText('researchSettings.mineruSelfHostedToken').closest('label')!,
    );
    fireEvent.click(tokenRow.getByRole('button', { name: 'researchSettings.keyClear' }));
    expect(screen.getByLabelText('researchSettings.mineruSelfHostedToken')).toHaveAttribute(
      'placeholder',
      'researchSettings.keyClearPending',
    );
    fireEvent.click(tokenRow.getByRole('button', { name: 'researchSettings.keyClearUndo' }));
    expect(screen.getByLabelText('researchSettings.mineruSelfHostedToken')).toHaveAttribute(
      'placeholder',
      'researchSettings.keyConfigured',
    );
    fireEvent.click(tokenRow.getByRole('button', { name: 'researchSettings.keyClear' }));
    fireEvent.change(screen.getByLabelText('researchSettings.mineruSelfHostedToken'), {
      target: { value: '   ' },
    });
    await commitSave();
    expect(save.mock.calls[2][0].docParserV2.selfHosted).toEqual({
      baseUrl: 'http://127.0.0.1:9000',
      authToken: null,
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it('probes /v1/health in saved self_hosted state, localizes HTTP/network failures, and guards against out-of-order & unmount races', async () => {
    saved = makeResearchView({
      mode: 'self_hosted',
      readiness: 'ready',
      selfHosted: { baseUrl: 'http://192.168.1.50:8000', hasAuthToken: false },
    });

    const { unmount } = render(
      <ClosureFluentProvider>
        <ResearchSettingsPage t={tEn} />
      </ClosureFluentProvider>,
    );
    await screen.findByTestId('mineru-pane-self-hosted');

    // 1. Success diagnostic
    const testBtn = screen.getByTestId('mineru-self-hosted-test-btn');
    expect(testBtn).toBeEnabled();
    fireEvent.click(testBtn);
    const okBar = await screen.findByTestId('mineru-self-hosted-probe-result');
    expect(okBar).toHaveAttribute('data-status', 'ok');
    expect(okBar).toHaveTextContent('http://192.168.1.50:8000/v1/health');
    expect(probe).toHaveBeenCalledTimes(1);

    // 2. HTTP 401 failure localized cleanly into English (zero raw Chinese leak)
    probe.mockResolvedValueOnce({
      ok: false,
      kind: 'mineru',
      detail: '端点健康检查返回 HTTP 401',
    });
    fireEvent.click(testBtn);
    await waitFor(() =>
      expect(screen.getByTestId('mineru-self-hosted-probe-result')).toHaveAttribute(
        'data-status',
        'error',
      ),
    );
    const errText = screen.getByTestId('mineru-self-hosted-probe-result').textContent ?? '';
    expect(errText).toContain('HTTP 401');
    expect(errText).not.toContain('端点健康检查');

    // 3. Out-of-order race guard: slow probe #1 invalidated by editing + saving + probe #2
    const slowProbe = deferred<DocParserProbeResult>();
    probe.mockReturnValueOnce(slowProbe.promise);
    fireEvent.click(testBtn);
    expect(screen.getByTestId('mineru-self-hosted-test-btn')).toBeDisabled();

    // Edit URL while slowProbe is in-flight -> resets probe state and invalidates slowProbe seq
    fireEvent.change(screen.getByTestId('mineru-self-hosted-url-input'), {
      target: { value: 'http://127.0.0.1:9000' },
    });
    expect(screen.queryByTestId('mineru-self-hosted-probe-result')).toBeNull();

    // Save updated URL
    const saveBtn = screen.getByRole('button', { name: tEn('researchSettings.save') });
    fireEvent.click(saveBtn);
    await waitFor(
      () => {
        expect(load).toHaveBeenCalledTimes(2);
        expect(screen.queryByTestId('research-unsaved-indicator')).toBeNull();
        expect(saveBtn).toBeDisabled();
        expect(screen.getByTestId('mineru-self-hosted-test-btn')).toBeEnabled();
      },
      { timeout: 5_000 },
    );

    // Run fast probe #2 -> succeeds
    probe.mockResolvedValueOnce({ ok: true, kind: 'mineru' });
    fireEvent.click(screen.getByTestId('mineru-self-hosted-test-btn'));
    await waitFor(
      () =>
        expect(screen.getByTestId('mineru-self-hosted-probe-result')).toHaveAttribute(
          'data-status',
          'ok',
        ),
      { timeout: 5_000 },
    );

    // Late arrival of stale probe #1 error MUST NOT clobber probe #2 ok result
    await act(async () => {
      slowProbe.resolve({ ok: false, kind: 'mineru', detail: 'STALE_FAILURE' });
    });
    expect(screen.getByTestId('mineru-self-hosted-probe-result')).toHaveAttribute(
      'data-status',
      'ok',
    );
    expect(screen.getByTestId('mineru-self-hosted-probe-result').textContent).not.toContain(
      'STALE_FAILURE',
    );

    // 4. Unmount while a probe is in-flight -> resolves cleanly with zero error
    const unmountProbe = deferred<DocParserProbeResult>();
    probe.mockReturnValueOnce(unmountProbe.promise);
    fireEvent.click(screen.getByTestId('mineru-self-hosted-test-btn'));
    unmount();
    await act(async () => {
      unmountProbe.resolve({ ok: true, kind: 'mineru' });
    });
  });

  it('wipes submitted selfHostedToken from input immediately even if post-save readback fails', async () => {
    await openPage();
    fireEvent.click(screen.getByRole('radio', { name: 'researchSettings.mineruSelfHosted' }));
    fireEvent.change(screen.getByTestId('mineru-self-hosted-url-input'), {
      target: { value: 'http://127.0.0.1:8000' },
    });
    fireEvent.change(screen.getByLabelText('researchSettings.mineruSelfHostedToken'), {
      target: { value: 'ephemeral-secret' },
    });
    load.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
    await screen.findByText('researchSettings.savedReadbackUnavailable');
    expect(screen.getByLabelText('researchSettings.mineruSelfHostedToken')).toHaveValue('');
    expect(document.body.textContent).not.toContain('ephemeral-secret');
  });

  it('shows honest Linux guidance in local mode with quick switch to self_hosted', () => {
    activePlatform = 'linux';
    const onChange = vi.fn();
    const draft = seedMineruDraft(
      makeDocParserView({
        mode: 'local',
        nativeOcrCapability: {
          status: 'missing_engine',
          backend: 'linux-tesseract',
          platform: 'linux',
          installHint: 'sudo apt install tesseract-ocr tesseract-ocr-chi-sim',
        },
      }),
    )!;
    render(
      <ClosureFluentProvider>
        <MineruConfigSection draft={draft} onChange={onChange} disabled={false} t={tZh} />
      </ClosureFluentProvider>,
    );

    expect(screen.getByTestId('mineru-linux-guidance')).toBeInTheDocument();
    expect(screen.queryByTestId('mineru-macos-guidance')).toBeNull();
    expect(
      screen.getByRole('combobox', { name: tZh('researchSettings.mineruTier') }),
    ).toBeDisabled();
    expect(
      screen.getByRole('combobox', { name: tZh('researchSettings.mineruOcrMode') }),
    ).toBeDisabled();
    fireEvent.click(screen.getByTestId('mineru-linux-switch-self-hosted-btn'));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ mode: 'self_hosted' }));
  });

  it('probeDocParserEndpoint supports both probeResearchDocParser and probeDocParser bridge aliases', async () => {
    const aliasProbe = vi.fn().mockResolvedValue({ ok: true, kind: 'mineru' });
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      research: { probeDocParser: aliasProbe },
    };
    await expect(probeDocParserEndpoint()).resolves.toEqual({ ok: true, kind: 'mineru' });
    expect(aliasProbe).toHaveBeenCalledTimes(1);
  });
});

describe('Onboarding readiness & 10-locale parity for self_hosted and nativeOcr', () => {
  function baseOwners(parser: GuideOwners['parser']): GuideOwners {
    return {
      models: { state: 'available', value: { keys: [] } },
      projects: { state: 'available', value: 0 },
      chatGPT: {
        state: 'available',
        value: {
          connections: [],
          planNoticeRequired: false,
          catalog: { status: 'idle', models: [] },
        },
      },
      embedding: { state: 'unavailable' },
      reranker: { state: 'unavailable' },
      localLlama: { state: 'unavailable' },
      parser,
      images: { state: 'available', value: [] },
    };
  }

  it('derives ready, unconfigured, and failed states accurately for self_hosted MinerU', () => {
    const readyRow = deriveGuideReadiness(
      baseOwners({
        state: 'available',
        value: makeDocParserView({
          mode: 'self_hosted',
          readiness: 'ready',
          selfHosted: { baseUrl: 'http://127.0.0.1:8000', hasAuthToken: false },
        }),
      }),
    ).find((r) => r.id === 'mineru');
    expect(readyRow).toMatchObject({ state: 'ready', reason: 'ready', model: 'self_hosted' });

    const missingUrlRow = deriveGuideReadiness(
      baseOwners({
        state: 'available',
        value: makeDocParserView({
          mode: 'self_hosted',
          readiness: 'self-hosted-url-missing',
          selfHosted: { baseUrl: '', hasAuthToken: false },
        }),
      }),
    ).find((r) => r.id === 'mineru');
    expect(missingUrlRow).toMatchObject({
      state: 'unconfigured',
      reason: 'self-hosted-url-missing',
      model: 'self_hosted',
    });

    const badTokenRow = deriveGuideReadiness(
      baseOwners({
        state: 'available',
        value: makeDocParserView({
          mode: 'self_hosted',
          readiness: 'self-hosted-token-unreadable',
          selfHosted: { baseUrl: 'http://127.0.0.1:8000', hasAuthToken: true },
        }),
      }),
    ).find((r) => r.id === 'mineru');
    expect(badTokenRow).toMatchObject({
      state: 'failed',
      reason: 'self-hosted-token-unreadable',
      model: 'self_hosted',
    });
  });

  it('resolves all new nativeOcr and self_hosted researchSettings keys cleanly across all 10 locales', () => {
    const newKeys = [
      'nativeOcrTitle',
      'nativeOcrStatus_ready',
      'nativeOcrStatus_missing_engine',
      'nativeOcrStatus_missing_lang_pack',
      'nativeOcrStatus_unsupported',
      'nativeOcrStatus_unknown',
      'nativeOcrBackend_windows-winrt',
      'nativeOcrBackend_macos-vision',
      'nativeOcrBackend_linux-tesseract',
      'nativeOcrBackend_none',
      'nativeOcrDesc_ready',
      'nativeOcrDesc_missing_engine',
      'nativeOcrDesc_missing_lang_pack',
      'nativeOcrDesc_missing_lang_pack_generic',
      'nativeOcrDesc_unsupported',
      'nativeOcrDesc_unknown',
      'nativeOcrInstallHintLabel',
      'nativeOcrCopyHint',
      'nativeOcrCopiedToast',
      'mineruSelfHosted',
      'mineruSelfHostedDesc',
      'mineruSelfHostedUrl',
      'mineruSelfHostedUrlHint',
      'mineruSelfHostedUrlInvalid',
      'mineruSelfHostedToken',
      'mineruSelfHostedTokenHint',
      'mineruSelfHostedTestBtn',
      'mineruSelfHostedTesting',
      'mineruSelfHostedSaveBeforeTest',
      'mineruSelfHostedUrlRequiredForTest',
      'mineruSelfHostedProbeOkTitle',
      'mineruSelfHostedProbeOk',
      'mineruSelfHostedProbeFailedTitle',
      'mineruSelfHostedProbeHttpError',
      'mineruSelfHostedProbeFailed',
      'mineruSelfHostedProbeFailedGeneric',
      'mineruSelfHostedProbeBridgeUnavailable',
      'mineruReadiness_self-hosted-ready',
      'mineruReadiness_self-hosted-url-missing',
      'mineruReadiness_self-hosted-token-unreadable',
      'mineruMacosSwitchSelfHostedBtn',
      'mineruLinuxNoticeTitle',
      'mineruLinuxNoticeBody',
      'mineruLinuxSwitchSelfHostedBtn',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of newKeys) {
        const fullKey = `researchSettings.${key}`;
        const val = translate(locale, fullKey, {
          backend: 'Linux Tesseract',
          langs: 'chi_sim',
          url: 'http://127.0.0.1:8000/v1/health',
          status: 401,
          detail: 'ECONNREFUSED',
        });
        expect(val, `${locale} ${fullKey}`).not.toBe(fullKey);
        expect(val.trim().length, `${locale} ${fullKey}`).toBeGreaterThan(0);
        expect(val, `${locale} ${fullKey} unexpanded var`).not.toMatch(
          /\{(backend|langs|url|status|detail)\}/,
        );
      }
    }
  });
});
