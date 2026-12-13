/** About keeps two entry points, offline notices and keyboard return semantics in sync. */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AboutSettingsPage } from '../src/shared/components/settings/AboutSettingsPage';
import OpenSourceCreditsPage from '../src/shared/components/settings/OpenSourceCreditsPage';
import {
  CREDITS_INVENTORY_ID,
  resetElectronCreditNoticeCacheForTest,
} from '../src/shared/api/credits';
import { translate } from '../src/shared/i18n/useI18n';
import { CreditLicenseTexts } from '../src/shared/components/settings/CreditLicenseTexts';

vi.mock('../src/shared/data/openSourceElectronCredits.json', () => ({
  default: {
    noticesById: {
      'chromium-test': [{ title: 'LICENSE', text: 'Chromium component copyright and license.' }],
    },
  },
}));

const mockInventory = {
  schemaVersion: 1,
  packages: Array.from({ length: 46 }, (_, i) => ({
    id: `project-${i}`,
    name: i === 45 ? 'Project' : `Project ${String(i).padStart(2, '0')}`,
    version: '1.2.3',
    license: i === 0 ? 'Apache-2.0' : 'MIT',
    sourceUrl: i === 45 ? 'http://example.com/legacy-project' : 'https://example.com/project',
    scope: i % 2 === 0 ? 'runtime' : 'development',
    notices: [
      { title: 'LICENSE', text: `Copyright Project ${i}\nPermission to use this project.` },
    ],
  })),
};
const mockReadElectronCreditNotice = vi.fn(async (id: string) =>
  id === CREDITS_INVENTORY_ID
    ? {
        ok: true as const,
        id,
        notices: [{ title: 'openSourceCredits.json', text: JSON.stringify(mockInventory) }],
      }
    : { ok: false as const, id, code: 'entry-not-found' as const },
);
const t = (key: string) => translate('zh-CN', key);

// These tests do not load the app's flex/grid CSS. jsdom 30 now treats plain
// spans as inline, so layout-derived spaces vary; retain exact label content.
const creditName = (expected: string) => (actual: string) =>
  actual.replace(/\s+/g, '') === expected.replace(/\s+/g, '');

beforeEach(() => {
  resetElectronCreditNoticeCacheForTest();
  mockReadElectronCreditNotice.mockClear();
  document.documentElement.dataset.motion = 'reduced';
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.stubGlobal('closureDesktop', {
    settings: { readElectronCreditNotice: mockReadElectronCreditNotice },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetElectronCreditNoticeCacheForTest();
  delete document.documentElement.dataset.motion;
});

describe('About project credits', () => {
  it('opens from Settings About and restores focus and scroll on return', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <div className="settings-dialog-page">
        <AboutSettingsPage t={t} appVersion="0.5.0" onCheckForUpdate={() => {}} />
      </div>,
    );
    const scroller = container.firstElementChild as HTMLElement;
    scroller.scrollTop = 170;
    await user.click(screen.getByRole('button', { name: /开源项目与授权/ }));
    const back = await screen.findByRole('button', { name: '返回关于' });
    expect(back).toHaveFocus();
    expect(scroller.scrollTop).toBe(0);
    await user.click(back);
    expect(screen.getByRole('button', { name: /开源项目与授权/ })).toHaveFocus();
    expect(scroller.scrollTop).toBe(170);
  });

  it('searches licenses and versions, filters scopes, and reads notices offline', async () => {
    const user = userEvent.setup();
    render(<OpenSourceCreditsPage t={t} onBack={() => {}} />);
    await user.click(await screen.findByRole('button', { name: /Project 00/ }));
    expect(screen.getByRole('region', { name: 'Project 00 · LICENSE' })).toHaveTextContent(
      'Copyright Project 0',
    );
    const search = screen.getByRole('textbox', { name: '搜索项目名称、版本或许可证' });
    fireEvent.change(search, { target: { value: 'Apache-2.0' } });
    expect(screen.getByRole('button', { name: /Project 00/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Project 01/ })).toBeNull();
    await user.click(screen.getByRole('tab', { name: '开发工具' }));
    expect(screen.getByText('没有匹配的项目')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(screen.getByRole('button', { name: /Project 01/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Project 00/ })).toBeNull();
    await user.click(screen.getByRole('tab', { name: '随附资源' }));
    fireEvent.change(search, { target: { value: '14.000' } });
    expect(screen.getByRole('button', { name: 'Google Sans · 14.000' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Noto Sans SC/ })).toBeNull();
  });

  it('keeps the full directory reachable without rendering every notice at once', async () => {
    const user = userEvent.setup();
    render(<OpenSourceCreditsPage t={t} onBack={() => {}} />);
    await screen.findByRole('button', { name: /Project 00/ });
    expect(screen.queryByRole('button', { name: /Project 44/ })).toBeNull();
    expect(screen.queryByText(/Copyright Project/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '显示更多项目' }));
    expect(screen.getByRole('button', { name: /Project 44/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '显示更多项目' })).toBeNull();
  });

  it('credits implementation references separately and retains their pinned source and original license', async () => {
    const openExternal = vi.fn();
    vi.stubGlobal('closureDesktop', {
      system: { openExternal },
      settings: { readElectronCreditNotice: mockReadElectronCreditNotice },
    });
    const user = userEvent.setup();
    render(<OpenSourceCreditsPage t={t} onBack={() => {}} />);
    const misakaName = creditName('Misaka-Agent 0.19.29 Apache-2.0');
    expect(screen.getByRole('button', { name: misakaName })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: '应用依赖' }));
    expect(screen.queryByRole('button', { name: misakaName })).toBeNull();
    await user.click(screen.getByRole('tab', { name: '参考与借鉴' }));
    expect(screen.queryByRole('button', { name: /Project 00/ })).toBeNull();
    const search = screen.getByRole('textbox', { name: '搜索项目名称、版本或许可证' });
    fireEvent.change(search, { target: { value: 'Misaka' } });
    await user.click(screen.getByRole('button', { name: misakaName }));
    expect(screen.getByText(t('settings.creditsReferenceMisaka'))).toBeInTheDocument();
    const original = screen.getByRole('region', { name: 'Misaka-Agent · LICENSE · Apache-2.0' });
    expect(original).toHaveTextContent(
      'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION',
    );
    expect(original.textContent!.length).toBeGreaterThan(10000);
    await user.click(screen.getByRole('button', { name: '项目来源' }));
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      'https://github.com/Luciole-Studio/Misaka-Agent/tree/a147716c',
    );
    fireEvent.change(search, { target: { value: '0.19.29' } });
    expect(screen.getByRole('button', { name: misakaName })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'no-reference-match' } });
    expect(screen.getByText('没有匹配的项目')).toBeInTheDocument();
  });

  it('preserves architectural references, upstream notices, and the missing historical-version boundary', async () => {
    const user = userEvent.setup();
    render(<OpenSourceCreditsPage t={t} onBack={() => {}} />);
    await user.click(screen.getByRole('tab', { name: '参考与借鉴' }));
    expect(
      screen.getByRole('button', { name: creditName('LangGraph MIT'), exact: true }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: creditName('OpenAI Agents SDK MIT'), exact: true }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: creditName('NeuroBook AGPL-3.0-only'), exact: true }),
    );
    expect(screen.getByText(t('settings.creditsReferenceUnpinned'))).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: 'NeuroBook · LICENSE · AGPL-3.0-only' }),
    ).toHaveTextContent('GNU AFFERO GENERAL PUBLIC LICENSE');
    await user.click(
      screen.getByRole('button', { name: creditName('Strands Agents Apache-2.0'), exact: true }),
    );
    expect(screen.getByRole('region', { name: 'Strands Agents · NOTICE' })).toHaveTextContent(
      'Amazon',
    );
    const strandsPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../../../LICENSES/reference-projects/strands-agents-Apache-2.0.txt',
    );
    const strandsOriginal = readFileSync(strandsPath, 'utf8');
    expect(
      screen.getByRole('region', { name: 'Strands Agents · LICENSE · Apache-2.0' }).textContent,
    ).toBe(strandsOriginal);
  });

  it('puts an exact project name ahead of related packages and within the first batch', async () => {
    const { container } = render(<OpenSourceCreditsPage t={t} onBack={() => {}} />);
    await screen.findByRole('button', { name: /Project 00/ });
    fireEvent.change(screen.getByRole('textbox', { name: '搜索项目名称、版本或许可证' }), {
      target: { value: 'Project' },
    });
    expect(container.querySelector('.credits-project-name')?.firstChild?.textContent).toBe(
      'Project',
    );
    expect(
      screen.getByRole('button', { name: creditName('Project 1.2.3 MIT') }),
    ).toBeInTheDocument();
  });

  it('retains legacy HTTP provenance as selectable text without a non-working external button', async () => {
    render(<OpenSourceCreditsPage t={t} onBack={() => {}} />);
    await screen.findByRole('button', { name: /Project 00/ });
    fireEvent.change(screen.getByRole('textbox', { name: '搜索项目名称、版本或许可证' }), {
      target: { value: 'Project' },
    });
    fireEvent.click(screen.getByRole('button', { name: creditName('Project 1.2.3 MIT') }));
    expect(screen.getByText('http://example.com/legacy-project')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '项目来源' })).toBeNull();
  });

  it('opens the supplied QQ invitation rather than copying the group number', async () => {
    const openExternal = vi.fn();
    vi.stubGlobal('closureDesktop', { system: { openExternal } });
    render(<AboutSettingsPage t={t} appVersion="0.5.0" onCheckForUpdate={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /QQ 群\s*1106823246/ }));
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://qm.qq.com/q/KyuKFfXhmO');
  });

  it('loads a bundled Electron notice and offers retry if the requested original is absent', async () => {
    const project = {
      id: 'chromium-test',
      name: 'Chromium component',
      version: '',
      license: 'BSD',
      sourceUrl: null,
      scope: 'runtime',
      notices: [],
      noticeBundle: 'electron',
    };
    const { rerender } = render(<CreditLicenseTexts project={project} t={t} />);
    // Wait for the lazy bundle itself rather than racing the query's 1s window.
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(
      await screen.findByRole('region', { name: 'Chromium component · LICENSE' }),
    ).toHaveTextContent('Chromium component copyright and license.');
    rerender(<CreditLicenseTexts project={{ ...project, id: 'missing' }} t={t} />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('授权原文未能载入');
    expect(screen.getByRole('button', { name: '重新载入' })).toBeEnabled();
  });
});

it('localizes all credits labels in both supported languages', () => {
  for (const suffix of [
    'Title',
    'EntryDescription',
    'Thanks',
    'Back',
    'Loading',
    'LoadError',
    'Retry',
    'Search',
    'Clear',
    'Scope_all',
    'Scope_runtime',
    'Scope_development',
    'Scope_references',
    'Scope_resources',
    'ScopeNote',
    'ReferencesNote',
    'ReferenceMisaka',
    'ReferenceNeuroBook',
    'ReferenceLangGraph',
    'ReferenceStrands',
    'ReferenceOpenAI',
    'ReferenceUnpinned',
    'Packages',
    'AppLicense',
    'Source',
    'UnknownLicense',
    'LicenseInNotice',
    'MissingText',
    'LoadMore',
    'Artwork',
    'ArtworkScope',
    'Empty',
    'EmptyHint',
  ]) {
    for (const locale of ['zh-CN', 'en-US']) {
      const key = `settings.credits${suffix}`;
      expect(translate(locale, key)).not.toBe(key);
    }
  }
});
