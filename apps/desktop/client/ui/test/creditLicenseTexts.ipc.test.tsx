import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetElectronCreditNoticeCacheForTest } from '../src/shared/api/credits';
import {
  CreditLicenseTexts,
  type CreditProject,
} from '../src/shared/components/settings/CreditLicenseTexts';
import { translate } from '../src/shared/i18n/useI18n';

vi.mock('../src/shared/data/openSourceElectronCredits.json', () => ({
  default: {
    storage: 'main-ipc',
    ipcChannel: 'credits:read-electron-notice',
    originalFile: 'LICENSES/electron/LICENSES.chromium.html',
    noticesById: {},
  },
}));

const t = (key: string) => translate('zh-CN', key);

const electronProject: CreditProject = {
  id: 'electron-bundled/1',
  name: 'Chromium Component',
  version: '',
  license: 'BSD-3-Clause',
  sourceUrl: null,
  scope: 'runtime',
  notices: [],
  noticeBundle: 'electron',
};

beforeEach(() => {
  resetElectronCreditNoticeCacheForTest();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetElectronCreditNoticeCacheForTest();
});

describe('CreditLicenseTexts main-ipc streaming fetch and cache', () => {
  it('fetches via readElectronCreditNotice on demand, shows loading state, and caches repeat mounts', async () => {
    let resolveNotice!: (value: {
      ok: true;
      id: string;
      notices: Array<{ title: string; text: string }>;
    }) => void;
    const readElectronCreditNotice = vi.fn(
      () =>
        new Promise<{ ok: true; id: string; notices: Array<{ title: string; text: string }> }>(
          (resolve) => {
            resolveNotice = resolve;
          },
        ),
    );
    vi.stubGlobal('closureDesktop', { settings: { readElectronCreditNotice } });

    const { unmount } = render(<CreditLicenseTexts project={electronProject} t={t} />);
    expect(screen.getByText(t('settings.creditsLoading'))).toBeInTheDocument();

    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(readElectronCreditNotice).toHaveBeenCalledExactlyOnceWith('electron-bundled/1');

    await act(async () => {
      resolveNotice({
        ok: true,
        id: 'electron-bundled/1',
        notices: [
          {
            title: 'Electron 44 — LICENSES.chromium.html',
            text: 'BSD-3-Clause Copyright Chromium Authors.',
          },
        ],
      });
    });

    expect(
      await screen.findByRole('region', {
        name: 'Chromium Component · Electron 44 — LICENSES.chromium.html',
      }),
    ).toHaveTextContent('BSD-3-Clause Copyright Chromium Authors.');

    // Unmount and remount: served immediately from local cache with zero extra IPC calls.
    unmount();
    render(<CreditLicenseTexts project={electronProject} t={t} />);
    expect(
      screen.getByRole('region', {
        name: 'Chromium Component · Electron 44 — LICENSES.chromium.html',
      }),
    ).toHaveTextContent('BSD-3-Clause Copyright Chromium Authors.');
    expect(readElectronCreditNotice).toHaveBeenCalledTimes(1);
  });

  it('shows retryable error fallback on IPC failure without caching errors', async () => {
    const readElectronCreditNotice = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        id: 'electron-bundled/2',
        code: 'entry-not-found' as const,
      })
      .mockResolvedValueOnce({
        ok: true,
        id: 'electron-bundled/2',
        notices: [
          { title: 'Electron 44 — LICENSES.chromium.html', text: 'Recovered MIT license text.' },
        ],
      });
    vi.stubGlobal('closureDesktop', { settings: { readElectronCreditNotice } });

    render(<CreditLicenseTexts project={{ ...electronProject, id: 'electron-bundled/2' }} t={t} />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(t('settings.creditsLoadError'));
    const retryButton = screen.getByRole('button', { name: t('settings.creditsRetry') });
    fireEvent.click(retryButton);

    expect(
      await screen.findByRole('region', {
        name: 'Chromium Component · Electron 44 — LICENSES.chromium.html',
      }),
    ).toHaveTextContent('Recovered MIT license text.');
    expect(readElectronCreditNotice).toHaveBeenCalledTimes(2);
  });

  it('degrades gracefully to error alert when desktop preload bridge is absent', async () => {
    render(<CreditLicenseTexts project={{ ...electronProject, id: 'electron-bundled/3' }} t={t} />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(t('settings.creditsLoadError'));
  });
});
