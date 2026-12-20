/** MinerU configuration is a revision-bound aggregate edit, never a parser call. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResearchConfigSave, ResearchConfigView } from '@closure/shared-contracts';
import { DEFAULT_DOC_PARSER_V2_SETTINGS } from '@closure/shared-contracts';
import { ResearchSettingsPage } from '../src/features/research-settings/ResearchSettingsPage';
import { fetchResearchConfig, saveResearchConfig } from '../src/shared/api/researchConfig';
import { translate } from '../src/shared/i18n/useI18n';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}: ${Object.values(vars).join(' ')}` : key;
const revision = (c: string) => `sha256:${c.repeat(64)}`;

function view(): ResearchConfigView {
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
      revision: 'absent',
      ...structuredClone(DEFAULT_DOC_PARSER_V2_SETTINGS),
      onlineApiKey: '',
      onlineApiKeySet: false,
      keyProtection: 'available',
      readiness: 'local-runtime-not-ready',
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}

const saveButton = () => screen.getByRole('button', { name: 'researchSettings.save' });
const reload = () => screen.getByRole('button', { name: 'researchSettings.reloadSaved' });
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(`researchSettings.${label}`), { target: { value } });
const switchMode = (mode: 'mineruLocal' | 'mineruOnline') =>
  fireEvent.click(screen.getByRole('radio', { name: `researchSettings.${mode}` }));

let saved: ResearchConfigView;
const load = vi.fn();
const save = vi.fn();
const parser = vi.fn();
const upload = vi.fn();
const download = vi.fn();
const external = vi.fn();

beforeEach(() => {
  saved = view();
  for (const mock of [load, save, parser, upload, download, external]) mock.mockReset();
  load.mockImplementation(async () => structuredClone(saved));
  save.mockImplementation(async (payload: ResearchConfigSave) => {
    const config = payload.docParserV2;
    if (config) {
      saved.docParserV2 = {
        ...saved.docParserV2!,
        revision: revision('a'),
        mode: config.mode,
        local: config.local,
        online: config.online,
        readiness: 'local-runtime-not-ready',
        migration: undefined,
        onlineApiKeySet:
          config.onlineApiKey === null
            ? false
            : !!config.onlineApiKey || saved.docParserV2!.onlineApiKeySet,
      };
    }
  });
  Object.assign(window, {
    closureDesktop: {
      uploadMaterial: upload,
      downloadModel: download,
      settings: { loadResearchConfig: load, saveResearchConfig: save },
      research: { probeResearchDocParser: parser },
      system: { openExternal: external },
    },
  });
});

afterEach(cleanup);

async function open() {
  render(<ResearchSettingsPage t={t} />);
  await screen.findByTestId('research-card-doc-parsing');
}

const markNonParserDirty = () => fireEvent.click(screen.getByTestId('proxy-mode-off'));

async function commit() {
  const before = save.mock.calls.length;
  fireEvent.click(saveButton());
  await waitFor(() => {
    expect(save).toHaveBeenCalledTimes(before + 1);
    expect(screen.queryByTestId('research-unsaved-indicator')).toBeNull();
    expect(saveButton()).toBeDisabled();
  });
}

describe('MinerU aggregate configuration behavior (single-pane mode switching)', () => {
  it('opens the parser group after loading and does not steal focus when a draft changes', async () => {
    const scroll = vi.fn();
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scroll,
    });
    try {
      const page = render(<ResearchSettingsPage t={t} parserFocusRequest={1} />);
      await screen.findByLabelText('researchSettings.mineruTier');
      const group = screen.getByRole('group', { name: 'researchSettings.docTitle' });
      expect(screen.getAllByRole('region', { name: 'researchSettings.docTitle' })).toHaveLength(1);
      expect(group).toHaveFocus();
      switchMode('mineruOnline');
      const language = screen.getByLabelText('researchSettings.mineruLanguage');
      language.focus();
      fireEvent.change(language, { target: { value: 'en' } });
      expect(language).toHaveFocus();
      expect(scroll).toHaveBeenCalledTimes(1);
      page.rerender(<ResearchSettingsPage t={t} parserFocusRequest={2} />);
      expect(group).toHaveFocus();
      expect(scroll).toHaveBeenCalledTimes(2);
      for (const mock of [parser, upload, download]) expect(mock).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });

  it('renders ONLY the active mode pane (never stacking both cards) while retaining both drafts across switches', async () => {
    await open();
    // Local mode active: local controls visible, online controls hidden
    expect(screen.getByTestId('mineru-pane-local')).toBeInTheDocument();
    expect(screen.queryByTestId('mineru-pane-online')).toBeNull();
    expect(screen.queryByLabelText('researchSettings.mineruKey')).toBeNull();

    change('mineruTier', 'advanced');
    change('mineruOcrMode', 'ocr');

    // Switch to online mode: online controls visible, local controls hidden
    switchMode('mineruOnline');
    expect(screen.getByTestId('mineru-pane-online')).toBeInTheDocument();
    expect(screen.queryByTestId('mineru-pane-local')).toBeNull();
    expect(screen.queryByLabelText('researchSettings.mineruTier')).toBeNull();

    change('mineruModel', 'pipeline');
    change('mineruLanguage', 'en');
    fireEvent.click(screen.getByRole('checkbox', { name: 'researchSettings.mineruOnlineOcr' }));

    // Switch back to local: local edits retained
    switchMode('mineruLocal');
    expect(screen.getByLabelText('researchSettings.mineruTier')).toHaveValue('advanced');

    // Switch back to online: online edits retained and saved
    switchMode('mineruOnline');
    expect(screen.getByLabelText('researchSettings.mineruLanguage')).toHaveValue('en');
    await commit();
    expect(save.mock.calls[0][0].docParserV2).toMatchObject({
      expectedRevision: 'absent',
      mode: 'online',
      local: { tier: 'advanced', ocrMode: 'ocr' },
      online: { modelVersion: 'pipeline', language: 'en', isOcr: true },
    });
    cleanup();
    await open();
    expect(screen.getByRole('radio', { name: 'researchSettings.mineruOnline' })).toBeChecked();
    expect(screen.getByTestId('mineru-pane-online')).toBeInTheDocument();
    for (const mock of [parser, upload, download, external]) expect(mock).not.toHaveBeenCalled();
  });

  it('marks uncalibrated local tiers with reason and reflects truthful local readiness', async () => {
    saved.docParserV2!.calibratedTiers = ['basic'];
    saved.docParserV2!.readiness = 'ready';
    await open();
    expect(screen.getByText('researchSettings.mineruReadiness_ready')).toBeInTheDocument();
    const tierSelect = screen.getByLabelText('researchSettings.mineruTier') as HTMLSelectElement;
    const options = Array.from(tierSelect.options);
    const basicOpt = options.find((o) => o.value === 'basic')!;
    const advOpt = options.find((o) => o.value === 'advanced')!;
    expect(basicOpt.disabled).toBe(false);
    expect(advOpt.disabled).toBe(true);
    expect(advOpt.textContent).toContain('researchSettings.mineruTierUncalibratedSuffix');
  });

  it('uses masked key retain/replace/clear/undo in online tab and preserves revision without exposing sha256 hashes', async () => {
    saved.docParserV2!.revision = revision('f');
    saved.docParserV2!.onlineApiKeySet = true;
    await open();
    expect(document.body.textContent).not.toContain('sha256:');

    switchMode('mineruOnline');
    const input = screen.getByLabelText('researchSettings.mineruKey');
    const row = within(input.closest('label')!);
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveAttribute('autocomplete', 'off');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', 'researchSettings.keyConfigured');

    // Switch back to local so mode matches saved baseline -> untouched save omits docParserV2
    switchMode('mineruLocal');
    await commit();
    expect(save.mock.calls[0][0].docParserV2).toBeUndefined();

    switchMode('mineruOnline');
    const input2 = screen.getByLabelText('researchSettings.mineruKey');
    const row2 = within(input2.closest('label')!);
    fireEvent.click(row2.getByRole('button', { name: 'researchSettings.keyClear' }));
    fireEvent.click(row2.getByRole('button', { name: 'researchSettings.keyClearUndo' }));
    expect(input2).toHaveAttribute('placeholder', 'researchSettings.keyConfigured');
    fireEvent.click(row2.getByRole('button', { name: 'researchSettings.keyClear' }));
    change('mineruKey', 'replacement-token');
    expect(
      row2.queryByRole('button', { name: 'researchSettings.keyClearUndo' }),
    ).not.toBeInTheDocument();
    switchMode('mineruLocal');
    await commit();
    expect(save.mock.calls[1][0].docParserV2.onlineApiKey).toBe('replacement-token');

    switchMode('mineruOnline');
    const input3 = screen.getByLabelText('researchSettings.mineruKey');
    const row3 = within(input3.closest('label')!);
    expect(input3).toHaveValue('');
    fireEvent.click(row3.getByRole('button', { name: 'researchSettings.keyClear' }));
    change('mineruKey', '   ');
    switchMode('mineruLocal');
    await commit();
    expect(save.mock.calls[2][0].docParserV2.onlineApiKey).toBeNull();
    expect(screen.getByRole('radio', { name: 'researchSettings.mineruLocal' })).toBeChecked();
    for (const mock of [parser, upload, download]) expect(mock).not.toHaveBeenCalled();
  });

  it.each(['bad\tkey', '非ASCII', 'x'.repeat(8193)])(
    'rejects a non-contract token before any bridge save (%#)',
    async (key) => {
      await open();
      switchMode('mineruOnline');
      change('mineruKey', key);
      fireEvent.click(saveButton());
      expect(await screen.findByRole('alert')).toHaveTextContent('researchSettings.mineruInvalid');
      expect(save).not.toHaveBeenCalled();
    },
  );

  it('requires explicit migration intent, hides raw sha256 fingerprints in DOM, and sends exact revision/fingerprint on save', async () => {
    const parserView = saved.docParserV2!;
    parserView.revision = revision('b');
    parserView.readiness = 'migration-required';
    parserView.migration = {
      state: 'required',
      legacyKind: 'custom',
      legacyEndpointDisplay: 'https://legacy.example',
      legacyFingerprint: revision('c'),
    };
    saved.docParser = {};
    await open();
    expect(
      screen.getByText('researchSettings.mineruMigration: custom https://legacy.example'),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('sha256:');
    change('mineruTier', 'advanced');
    fireEvent.click(saveButton());
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'researchSettings.mineruReplaceLegacy' }));
    await commit();
    expect(save.mock.calls[0][0].docParserV2).toMatchObject({
      expectedRevision: revision('b'),
      migration: { decision: 'replace-with-mineru', expectedLegacyFingerprint: revision('c') },
    });
    expect(save.mock.calls[0][0].docParser).toEqual(saved.docParser);
  });

  it('replaces invalid legacy settings only on explicit intent and exact revision, without inventing a migration fingerprint', async () => {
    saved.docParserV2!.readiness = 'config-invalid';
    saved.docParserV2!.revision = revision('d');
    await open();
    change('mineruTier', 'advanced');
    fireEvent.click(saveButton());
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole('checkbox', { name: 'researchSettings.mineruReplaceInvalid' }),
    );
    fireEvent.click(
      within(screen.getByLabelText('researchSettings.mineruKey').closest('label')!).getByRole(
        'button',
        { name: 'researchSettings.keyClear' },
      ),
    );
    await commit();
    expect(save.mock.calls[0][0].docParserV2.expectedRevision).toBe(revision('d'));
    expect(save.mock.calls[0][0].docParserV2.migration).toBeUndefined();
    expect(screen.queryByText(/legacyEndpointDisplay/)).not.toBeInTheDocument();
  });

  it.each(['unavailable', 'unreadable'] as const)(
    'shows truthful %s key protection without treating a configured key as absent',
    async (keyProtection) => {
      saved.docParserV2!.keyProtection = keyProtection;
      saved.docParserV2!.onlineApiKeySet = true;
      saved.docParserV2!.mode = 'online';
      await open();
      expect(
        screen.getByText(`researchSettings.mineruProtection_${keyProtection}`),
      ).toBeInTheDocument();
      expect(screen.getByLabelText('researchSettings.mineruKey')).toHaveAttribute(
        'placeholder',
        'researchSettings.keyConfigured',
      );
      expect(screen.getByRole('radio', { name: 'researchSettings.mineruOnline' })).toBeEnabled();
    },
  );

  it.each(['conflict', 'unknown'])(
    'retains input and deletion on %s, blocks blind replay, and only reloads after explicit discard',
    async (code) => {
      saved.docParserV2!.onlineApiKeySet = true;
      save.mockRejectedValue({ code });
      await open();
      change('mineruTier', 'advanced');
      switchMode('mineruOnline');
      const input = screen.getByLabelText('researchSettings.mineruKey');
      fireEvent.click(
        within(input.closest('label')!).getByRole('button', { name: 'researchSettings.keyClear' }),
      );
      fireEvent.click(saveButton());
      await screen.findByText('researchSettings.saveUncertain');
      expect(input).toHaveAttribute('placeholder', 'researchSettings.keyClearPending');
      expect(saveButton()).toBeDisabled();
      fireEvent.click(saveButton());
      expect(save).toHaveBeenCalledTimes(1);
      fireEvent.click(reload());
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'researchSettings.reloadSaved' })).toBeNull(),
      );
      expect(screen.getByLabelText('researchSettings.mineruTier')).toHaveValue(
        DEFAULT_DOC_PARSER_V2_SETTINGS.local.tier,
      );
      expect(save).toHaveBeenCalledTimes(1);
    },
  );

  it('distinguishes a confirmed save with failed readback, clears submitted secrets, and retries only the read', async () => {
    await open();
    change('mineruTier', 'advanced');
    switchMode('mineruOnline');
    change('mineruKey', 'submitted-token');
    load.mockResolvedValueOnce(null);
    fireEvent.click(saveButton());
    await screen.findByText('researchSettings.savedReadbackUnavailable');
    expect(screen.getByLabelText('researchSettings.mineruKey')).toHaveValue('');
    switchMode('mineruLocal');
    expect(screen.getByLabelText('researchSettings.mineruTier')).toHaveValue('advanced');
    expect(saveButton()).toBeDisabled();
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.click(reload());
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'researchSettings.reloadSaved' })).toBeNull(),
    );
    expect(save).toHaveBeenCalledTimes(1);
    switchMode('mineruLocal');
    change('mineruOcrMode', 'ocr');
    await commit();
    expect(save.mock.calls[1][0].docParserV2.expectedRevision).toBe(revision('a'));
  });

  it('treats a missing v2 producer after a fulfilled v2 write as unavailable readback, preserving settings and preventing stale resubmit', async () => {
    await open();
    change('mineruTier', 'advanced');
    switchMode('mineruOnline');
    change('mineruKey', 'submitted-token');
    const legacyOnly = view();
    delete legacyOnly.docParserV2;
    load.mockResolvedValueOnce(legacyOnly);
    fireEvent.click(saveButton());
    await screen.findByText('researchSettings.savedReadbackUnavailable');
    expect(screen.getByLabelText('researchSettings.mineruKey')).toHaveValue('');
    switchMode('mineruLocal');
    expect(screen.getByLabelText('researchSettings.mineruTier')).toHaveValue('advanced');
    expect(saveButton()).toBeDisabled();
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.click(reload());
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'researchSettings.reloadSaved' })).toBeNull(),
    );
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('does not let a late explicit reload overwrite newer input or unlock a stale write', async () => {
    await open();
    markNonParserDirty();
    save.mockRejectedValueOnce(new Error('unknown'));
    fireEvent.click(saveButton());
    await screen.findByText('researchSettings.saveUncertain');
    const pending = deferred<ResearchConfigView>();
    load.mockReturnValueOnce(pending.promise);
    fireEvent.click(reload());
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.proxy_custom' }));
    const input = screen.getByLabelText('researchSettings.proxyUrlLabel');
    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: 'http://new-input.example' } });
    await act(async () => {
      pending.resolve(view());
    });
    expect(input).toHaveValue('http://new-input.example');
    expect(saveButton()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('researchSettings.reloadStale');
  });

  it('retains newer input during confirmed-save readback without rebasing it onto the returned revision', async () => {
    await open();
    markNonParserDirty();
    const pending = deferred<ResearchConfigView>();
    load.mockReturnValueOnce(pending.promise);
    fireEvent.click(saveButton());
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.proxy_custom' }));
    const input = screen.getByLabelText('researchSettings.proxyUrlLabel');
    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: 'http://new-input.example' } });
    await act(async () => {
      pending.resolve(structuredClone(saved));
    });
    expect(input).toHaveValue('http://new-input.example');
    expect(saveButton()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('researchSettings.savedNewerDraft');
  });

  it('opens only official documentation through the external-link seam, without saving or calling a parser', async () => {
    saved.docParserV2!.mode = 'online';
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.mineruTokenLink' }));
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.mineruLimitsLink' }));
    expect(external.mock.calls).toEqual([
      ['https://mineru.net/apiManage/token'],
      ['https://mineru.net/apiManage/docs'],
    ]);
    for (const mock of [save, parser, upload, download]) expect(mock).not.toHaveBeenCalled();
  });
});

describe('research aggregate API availability and v2 boundary', () => {
  it('refuses an absent save bridge rather than reporting a fulfilled write', async () => {
    Object.assign(window, { closureDesktop: undefined });
    await expect(
      saveResearchConfig({
        net: { proxyMode: 'system' },
        search: { jinaFallbackEnabled: false },
        docParser: {},
      }),
    ).rejects.toThrow('bridge unavailable');
    expect(await fetchResearchConfig()).toBeNull();
  });

  it('does not synthesize v2 from a legacy view or an invalid masked producer', async () => {
    delete saved.docParserV2;
    expect((await fetchResearchConfig())?.docParserV2).toBeUndefined();
    const invalid = view();
    invalid.docParserV2!.onlineApiKey = 'exposed' as '';
    load.mockResolvedValue(invalid);
    expect(await fetchResearchConfig()).toBeNull();
  });

  it.each(['token\n', 'token\t', '非ASCII'])(
    'validates raw token controls before the bridge (%#)',
    async (onlineApiKey) => {
      const source = view().docParserV2!;
      await expect(
        saveResearchConfig({
          net: saved.net,
          search: { jinaFallbackEnabled: false },
          docParser: {},
          docParserV2: {
            version: 2,
            expectedRevision: source.revision,
            mode: source.mode,
            local: source.local,
            online: source.online,
            onlineApiKey,
          },
        }),
      ).rejects.toThrow();
      expect(save).not.toHaveBeenCalled();
    },
  );

  it.each(['zh-CN', 'en-US'])(
    'has actual translations for all MinerU fields, readiness, errors and protection in %s',
    (locale) => {
      const keys = [
        'mineruSubtitle',
        'mineruUnavailable',
        'mineruMode',
        'mineruLocal',
        'mineruOnline',
        'mineruTier',
        'mineruOcrMode',
        'mineruKey',
        'mineruModel',
        'mineruPipeline',
        'mineruVlm',
        'mineruOnlineOcr',
        'mineruFormula',
        'mineruTable',
        'mineruLanguage',
        'mineruLanguageHint',
        'mineruTokenLink',
        'mineruLimitsLink',
        'mineruMigration',
        'mineruReplaceLegacy',
        'mineruReplaceInvalid',
        'mineruRevision',
        'mineruInvalid',
        'reloadSaved',
        'reloadStale',
        'readUnavailable',
        'saveUncertain',
        'saveUnknownReason',
        'savedReadbackUnavailable',
        'savedNewerDraft',
        ...['flash', 'basic', 'standard', 'advanced'].map((x) => `mineruTier_${x}`),
        ...['auto', 'ocr', 'txt'].map((x) => `mineruOcr_${x}`),
        ...['available', 'unavailable', 'unreadable'].map((x) => `mineruProtection_${x}`),
        ...[
          'ready',
          'local-runtime-not-ready',
          'online-key-missing',
          'online-key-unreadable',
          'migration-required',
          'config-invalid',
        ].map((x) => `mineruReadiness_${x}`),
      ];
      for (const key of keys) {
        expect(
          translate(locale, `researchSettings.${key}`, {
            kind: 'custom',
            origin: 'https://example.test',
            revision: 'absent',
          }),
        ).not.toBe(`researchSettings.${key}`);
      }
    },
  );
});

describe('untouched parser and actual edit epoch integration regressions', () => {
  function legacy(state: 'migration-required' | 'config-invalid') {
    const parserView = saved.docParserV2!;
    parserView.readiness = state;
    parserView.revision = revision('b');
    if (state === 'migration-required') {
      parserView.migration = {
        state: 'required',
        legacyKind: 'custom',
        legacyEndpointDisplay: 'https://legacy.example',
        legacyFingerprint: revision('c'),
      };
    }
    saved.docParser = {};
  }

  for (const state of ['migration-required', 'config-invalid'] as const) {
    it.each(['search', 'proxy', 'wiki'] as const)(
      `saves an unrelated %s edit with untouched ${state} view without requesting parser replacement`,
      async (neighbor) => {
        legacy(state);
        const original = structuredClone(saved.docParserV2);
        const oldPair = structuredClone(saved.docParser);
        await open();
        if (neighbor === 'search') {
          fireEvent.click(screen.getByTestId('free-engine-capsule-ddg'));
        }
        if (neighbor === 'proxy') {
          fireEvent.click(screen.getByRole('button', { name: 'researchSettings.proxy_off' }));
        }
        if (neighbor === 'wiki') {
          fireEvent.click(screen.getByRole('button', { name: 'researchSettings.wikiAdd' }));
          change('wikiId', 'private-wiki');
          change('wikiName', 'Private wiki');
          change('wikiUrl', 'https://wiki.example/api.php');
        }
        await commit();
        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0][0].docParserV2).toBeUndefined();
        expect(save.mock.calls[0][0].docParser).toEqual(oldPair);
        expect(saved.docParserV2).toEqual(original);
        if (neighbor === 'search') {
          expect(save.mock.calls[0][0].search.disabledFreeEngines).toEqual(['ddg']);
        }
        if (neighbor === 'proxy') expect(save.mock.calls[0][0].net.proxyMode).toBe('off');
        if (neighbor === 'wiki') {
          expect(save.mock.calls[0][0].search.wikiSitesOverrides[0].id).toBe('private-wiki');
        }
      },
    );

    it.each(['settings', 'key-clear', 'key-replace'] as const)(
      `refuses an edited unconfirmed ${state} parser (%s) rather than silently omitting its draft`,
      async (edit) => {
        legacy(state);
        saved.docParserV2!.onlineApiKeySet = true;
        await open();
        switchMode('mineruOnline');
        if (edit === 'settings') change('mineruLanguage', 'ja');
        if (edit === 'key-replace') change('mineruKey', 'replacement-draft');
        if (edit === 'key-clear') {
          const input = screen.getByLabelText('researchSettings.mineruKey');
          fireEvent.click(
            within(input.closest('label')!).getByRole('button', {
              name: 'researchSettings.keyClear',
            }),
          );
        }
        fireEvent.click(saveButton());
        expect(save).not.toHaveBeenCalled();
        expect(screen.getByRole('alert')).toHaveTextContent('researchSettings.mineruInvalid');
        if (edit === 'settings') {
          expect(screen.getByLabelText('researchSettings.mineruLanguage')).toHaveValue('ja');
        }
        if (edit === 'key-replace') {
          expect(screen.getByLabelText('researchSettings.mineruKey')).toHaveValue(
            'replacement-draft',
          );
        }
        if (edit === 'key-clear') {
          expect(screen.getByLabelText('researchSettings.mineruKey')).toHaveAttribute(
            'placeholder',
            'researchSettings.keyClearPending',
          );
        }
      },
    );
  }

  it('omits a completely untouched valid parser and permits reverting settings to their actual loaded baseline', async () => {
    await open();
    change('mineruTier', 'advanced');
    change('mineruTier', DEFAULT_DOC_PARSER_V2_SETTINGS.local.tier);
    await commit();
    expect(save.mock.calls[0][0].docParserV2).toBeUndefined();
  });

  it('following official help links during successful readback does not invent a newer draft or barrier', async () => {
    legacy('migration-required');
    saved.docParserV2!.mode = 'online';
    await open();
    markNonParserDirty();
    const pending = deferred<ResearchConfigView>();
    load.mockReturnValueOnce(pending.promise);
    fireEvent.click(saveButton());
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.mineruTokenLink' }));
    await act(async () => {
      pending.resolve(structuredClone(saved));
    });
    expect(screen.queryByRole('button', { name: 'researchSettings.reloadSaved' })).toBeNull();
    expect(screen.queryByTestId('research-unsaved-indicator')).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(save.mock.calls[0][0].docParserV2).toBeUndefined();
    expect(external).toHaveBeenCalledTimes(1);
  });

  it.each(['clear', 'replace', 'undo'] as const)(
    'preserves a real neighboring credential %s action against a late explicit reload',
    async (edit) => {
      saved.search.tavilyApiKeySet = true;
      await open();
      fireEvent.click(
        screen.getByRole('button', { name: /researchSettings\.paidApiExpanderTitle/ }),
      );
      const input = screen.getByLabelText('researchSettings.tavilyKey');
      const row = within(input.closest('label')!);
      if (edit === 'undo') {
        fireEvent.click(row.getByRole('button', { name: 'researchSettings.keyClear' }));
      } else {
        markNonParserDirty();
      }
      save.mockRejectedValueOnce(new Error('unknown'));
      fireEvent.click(saveButton());
      await screen.findByText('researchSettings.saveUncertain');
      const pending = deferred<ResearchConfigView>();
      load.mockReturnValueOnce(pending.promise);
      fireEvent.click(reload());
      expect(input).toBeEnabled();
      if (edit === 'replace') {
        fireEvent.change(input, { target: { value: 'newer-credential-draft' } });
      } else {
        fireEvent.click(
          row.getByRole('button', {
            name: edit === 'undo' ? 'researchSettings.keyClearUndo' : 'researchSettings.keyClear',
          }),
        );
      }
      await act(async () => {
        pending.resolve(structuredClone(saved));
      });
      expect(saveButton()).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('researchSettings.reloadStale');
      if (edit === 'replace') expect(input).toHaveValue('newer-credential-draft');
      else {
        expect(input).toHaveAttribute(
          'placeholder',
          edit === 'clear' ? 'researchSettings.keyClearPending' : 'researchSettings.keyConfigured',
        );
      }
      expect(save).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['restore', 'wiki-add', 'wiki-remove'] as const)(
    'preserves the actual %s button mutation against a late reload',
    async (edit) => {
      saved.search.engineOrder = ['bing'];
      saved.search.wikiSitesOverrides = [
        {
          id: 'private',
          name: 'Private wiki',
          apiBaseUrl: 'https://wiki.example/api.php',
          searchKind: 'fulltext',
        },
      ];
      await open();
      markNonParserDirty();
      save.mockRejectedValueOnce(new Error('unknown'));
      fireEvent.click(saveButton());
      await screen.findByText('researchSettings.saveUncertain');
      const pending = deferred<ResearchConfigView>();
      load.mockReturnValueOnce(pending.promise);
      fireEvent.click(reload());
      if (edit === 'restore') {
        fireEvent.click(
          screen.getByRole('button', { name: 'researchSettings.engineOrderRestore' }),
        );
      }
      if (edit === 'wiki-add') {
        fireEvent.click(screen.getByRole('button', { name: 'researchSettings.wikiAdd' }));
      }
      if (edit === 'wiki-remove') {
        fireEvent.click(screen.getByRole('button', { name: 'researchSettings.wikiDelete' }));
      }
      await act(async () => {
        pending.resolve(structuredClone(saved));
      });
      expect(saveButton()).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('researchSettings.reloadStale');
      if (edit === 'restore') {
        expect(screen.queryByLabelText('researchSettings.engineOrder')).not.toBeInTheDocument();
      }
      if (edit === 'wiki-add')
        expect(screen.getAllByLabelText('researchSettings.wikiId')).toHaveLength(2);
      if (edit === 'wiki-remove') {
        expect(screen.queryByLabelText('researchSettings.wikiId')).not.toBeInTheDocument();
      }
      expect(save).toHaveBeenCalledTimes(1);
    },
  );
});

describe('CR132 unknown credential intent in existing recovery controls', () => {
  it.each([false, true])(
    'CR132 invalid presence=%s does not present known key presence and refuses a blank recovery',
    async (onlineApiKeySet) => {
      saved.docParserV2!.readiness = 'config-invalid';
      saved.docParserV2!.revision = revision('d');
      saved.docParserV2!.onlineApiKeySet = onlineApiKeySet;
      await open();
      const input = screen.getByLabelText('researchSettings.mineruKey');
      expect(input).toHaveAttribute('placeholder', 'researchSettings.keyUnknown');
      expect(
        within(input.closest('label')!).getByRole('button', {
          name: 'researchSettings.keyClear',
        }),
      ).toBeEnabled();
      fireEvent.click(
        screen.getByRole('checkbox', { name: 'researchSettings.mineruReplaceInvalid' }),
      );
      fireEvent.click(saveButton());
      expect(
        screen
          .getAllByRole('alert')
          .some((el) => el.textContent?.includes('researchSettings.mineruInvalid')),
      ).toBe(true);
      expect(save).not.toHaveBeenCalled();
      expect(screen.getByRole('radio', { name: 'researchSettings.mineruLocal' })).toBeChecked();
    },
  );

  it.each(['clear', 'replace'] as const)(
    'CR132 local recovery with unknown key supports explicit %s and undo',
    async (intent) => {
      saved.docParserV2!.readiness = 'config-invalid';
      saved.docParserV2!.revision = revision('d');
      await open();
      const input = screen.getByLabelText('researchSettings.mineruKey');
      const row = within(input.closest('label')!);
      fireEvent.click(row.getByRole('button', { name: 'researchSettings.keyClear' }));
      fireEvent.click(row.getByRole('button', { name: 'researchSettings.keyClearUndo' }));
      expect(input).toHaveAttribute('placeholder', 'researchSettings.keyUnknown');
      fireEvent.click(row.getByRole('button', { name: 'researchSettings.keyClear' }));
      if (intent === 'replace') change('mineruKey', 'replacement-key');
      fireEvent.click(
        screen.getByRole('checkbox', { name: 'researchSettings.mineruReplaceInvalid' }),
      );
      await commit();
      expect(save.mock.calls[0][0].docParserV2).toMatchObject({
        mode: 'local',
        expectedRevision: revision('d'),
        onlineApiKey: intent === 'clear' ? null : 'replacement-key',
      });
      for (const mock of [parser, upload, download]) expect(mock).not.toHaveBeenCalled();
    },
  );

  it('CR132 unknown-state and recovery messages exist in both shipped locales', () => {
    for (const language of ['en-US', 'zh-CN'] as const) {
      for (const key of ['keyUnknown', 'mineruInvalid', 'mineruReadiness_config-invalid']) {
        expect(translate(language, `researchSettings.${key}`)).not.toBe(`researchSettings.${key}`);
      }
    }
  });
});

describe('CR135 renderer-only preflight is distinct from an invoked write', () => {
  it('CR135 malformed complete wiki row is not dispatched, preserves the draft and saves after correction', async () => {
    await open();
    change('mineruTier', 'advanced');
    switchMode('mineruOnline');
    change('mineruKey', 'draft-secret');
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.wikiAdd' }));
    change('wikiId', 'custom');
    change('wikiName', 'Custom');
    change('wikiUrl', 'not-a-url');
    fireEvent.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'researchSettings.saveNotDispatchedInvalid',
    );
    expect(save).not.toHaveBeenCalled();
    expect(saveButton()).toBeEnabled();
    expect(screen.getByLabelText('researchSettings.mineruKey')).toHaveValue('draft-secret');
    change('wikiUrl', 'https://wiki.example/api.php');
    await commit();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].docParserV2).toMatchObject({
      onlineApiKey: 'draft-secret',
      local: { tier: 'advanced' },
    });
  });

  it('CR135 absent save bridge keeps draft and allows a corrected connection without readback/discard', async () => {
    await open();
    change('mineruTier', 'advanced');
    const bridge = window.closureDesktop!;
    const original = bridge.settings.saveResearchConfig;
    ((bridge as any).settings = {
      ...((bridge as any).settings ?? {}),
      ...{ saveResearchConfig: undefined },
    }),
      bridge;
    fireEvent.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'researchSettings.saveNotDispatchedUnavailable',
    );
    expect(saveButton()).toBeEnabled();
    ((bridge as any).settings = {
      ...((bridge as any).settings ?? {}),
      ...{ saveResearchConfig: original },
    }),
      bridge;
    await commit();
    expect(save.mock.calls[0][0].docParserV2.local.tier).toBe('advanced');
  });

  it('CR135 even a same-realm typed rejection after invoke remains an unknown write', async () => {
    const { ResearchConfigNotDispatchedError } = await import('../src/shared/api/researchConfig');
    await open();
    save.mockRejectedValueOnce(new ResearchConfigNotDispatchedError('invalid'));
    change('mineruTier', 'advanced');
    fireEvent.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('researchSettings.saveUncertain');
    expect(saveButton()).toBeDisabled();
    expect(save).toHaveBeenCalledTimes(1);
  });
});
