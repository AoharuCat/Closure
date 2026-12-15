/**
 * 09-29 UI 美化 W5：设置卡片族（SettingsCard / SettingsExpander / SettingsGroup /
 * SettingsPageHeader）、对话框动效开关 useDialogMotion、关于页立绘与退路。
 *
 * - 卡片是纯展示：控件原样放进 action / children，可访问名称由控件自己承担；卡片本身不设
 *   role（避免与控件 group 名称重名）。
 * - 展开卡片：原生 button（aria-expanded / aria-controls，以标题命名），头部空白处可点，
 *   头部控件不触发展开；收起即卸载，keepMounted 时保留并 hidden。
 * - useDialogMotion：用户「动画效果」关闭（html[data-motion=reduced]）时把 Fluent Dialog 的
 *   两个 motion slot 置 null；取值在每次打开时锁定——开着时切开关不改 slot（否则 Fluent
 *   重挂表面子树，丢焦点与页面状态）。
 *
 * Run: `cd apps/desktop/client/ui && npx vitest run test/settingsCards.test.tsx`
 */
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SettingsCard,
  SettingsExpander,
  SettingsGroup,
  SettingsPageHeader,
} from '../src/shared/components/settings/SettingsCard';
import { useDialogMotion } from '../src/shared/components/settings/useDialogMotion';
import { AboutSettingsPage } from '../src/shared/components/settings/AboutSettingsPage';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';

const t = (key: string) => key;

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

describe('SettingsCard', () => {
  it('渲染图标（aria-hidden）+ 标题 + 说明 + 右侧控件；卡片本身不设 role', () => {
    const { container } = render(
      <SettingsCard
        icon={<svg data-testid="icon" />}
        header="Theme"
        description="Light or dark"
        action={<button type="button">Pick</button>}
      />,
    );
    const card = container.firstElementChild as HTMLElement;
    expect(card.classList.contains('closure-settings-card')).toBe(true);
    expect(card.getAttribute('role')).toBeNull();
    expect(screen.getByTestId('icon').parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('Theme')).toHaveClass('closure-settings-card__header');
    expect(screen.getByText('Light or dark')).toHaveClass('closure-settings-card__description');
    expect(
      screen.getByRole('button', { name: 'Pick' }).closest('.closure-settings-card__action'),
    ).not.toBeNull();
  });

  it('stacked / 纯内容 / 禁用 三种形态映射到类名；children 进整宽内容区', () => {
    const { container, rerender } = render(
      <SettingsCard header="Font" layout="stacked" action={<span>picker</span>}>
        <p>preview</p>
      </SettingsCard>,
    );
    let card = container.firstElementChild as HTMLElement;
    expect(card.classList.contains('closure-settings-card--stacked')).toBe(true);
    expect(screen.getByText('preview').closest('.closure-settings-card__content')).not.toBeNull();

    rerender(
      <SettingsCard>
        <p>tiles</p>
      </SettingsCard>,
    );
    card = container.firstElementChild as HTMLElement;
    expect(card.classList.contains('closure-settings-card--content')).toBe(true);
    expect(card.querySelector('.closure-settings-card__main')).toBeNull();

    rerender(<SettingsCard header="Interval" disabled />);
    card = container.firstElementChild as HTMLElement;
    expect(card.classList.contains('is-disabled')).toBe(true);
    expect(card.dataset.disabled).toBe('true');
  });

  it('labelFor 把标题渲染成 label，单一控件以卡片标题为可访问名称', () => {
    render(
      <SettingsCard header="Word goal" labelFor="goal-input" action={<input id="goal-input" />} />,
    );
    expect(screen.getByLabelText('Word goal')).toHaveAttribute('id', 'goal-input');
  });
});

describe('SettingsGroup / SettingsPageHeader', () => {
  it('分组以标题命名（region），说明与动作在标题行；无标题时不出标题行', () => {
    const { container, rerender } = render(
      <SettingsGroup
        title="Reading"
        description="Editor text only"
        actions={<button type="button">Reset</button>}
      >
        <SettingsCard header="Size" />
      </SettingsGroup>,
    );
    const region = screen.getByRole('region', { name: 'Reading' });
    expect(region).toHaveTextContent('Editor text only');
    expect(
      screen.getByRole('button', { name: 'Reset' }).closest('.closure-settings-group__actions'),
    ).not.toBeNull();
    expect(
      region.querySelector('.closure-settings-group__items .closure-settings-card'),
    ).not.toBeNull();

    rerender(
      <SettingsGroup>
        <SettingsCard header="Size" />
      </SettingsGroup>,
    );
    expect(container.querySelector('.closure-settings-group__header')).toBeNull();
  });

  it('显式 aria-label 优先于标题命名（既有 section[aria-label] 定位不受影响）', () => {
    render(
      <SettingsGroup title="Search" aria-label="Search engines">
        <span />
      </SettingsGroup>,
    );
    const region = screen.getByRole('region', { name: 'Search engines' });
    expect(region).not.toHaveAttribute('aria-labelledby');
  });

  it('页首：保留旧类名，28px 大标题 + 说明 + 页级动作', () => {
    const { container } = render(
      <SettingsPageHeader
        title="Model"
        description="Providers"
        actions={<button type="button">Add</button>}
      />,
    );
    const header = container.querySelector('header') as HTMLElement;
    expect(header.classList.contains('settings-page-header')).toBe(true);
    expect(header.classList.contains('closure-settings-page-header')).toBe(true);
    expect(screen.getByText('Model')).toHaveClass('settings-page-title');
    expect(screen.getByText('Providers')).toHaveClass('settings-page-subtitle');
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
  });
});

describe('SettingsExpander', () => {
  it('默认收起不渲染内容；展开钮以标题命名、键盘可操作、aria-expanded/controls 同步', async () => {
    const user = userEvent.setup();
    render(
      <SettingsExpander header="Advanced" description="More options">
        <SettingsCard header="Timeout" />
      </SettingsExpander>,
    );
    const toggle = screen.getByRole('button', { name: 'Advanced' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveAttribute('aria-controls');
    expect(screen.queryByText('Timeout')).toBeNull();

    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const body = screen.getByRole('group', { name: 'Advanced' });
    expect(toggle).toHaveAttribute('aria-controls', body.id);
    expect(body).toHaveTextContent('Timeout');

    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => expect(screen.queryByText('Timeout')).toBeNull());
  });

  it('点头部空白处展开；点头部控件不展开', () => {
    const onExpandedChange = vi.fn();
    render(
      <SettingsExpander
        header="Sync"
        action={<input type="checkbox" aria-label="Enable sync" />}
        onExpandedChange={onExpandedChange}
      >
        <p>details</p>
      </SettingsExpander>,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'Enable sync' }));
    expect(onExpandedChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Sync'));
    expect(onExpandedChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByText('details')).toBeInTheDocument();
  });

  it('受控：只回调不自改；keepMounted 收起时保留内容但 hidden（lazy 默认延迟首次挂载）', () => {
    const onExpandedChange = vi.fn();
    const { rerender } = render(
      <SettingsExpander
        header="Keys"
        expanded={false}
        keepMounted
        lazy={false}
        onExpandedChange={onExpandedChange}
      >
        <input aria-label="draft" defaultValue="typed" />
      </SettingsExpander>,
    );
    const field = screen.getByLabelText('draft', { selector: 'input' }) as HTMLInputElement;
    expect(field.closest('[hidden]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keys' }));
    expect(onExpandedChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('button', { name: 'Keys' })).toHaveAttribute('aria-expanded', 'false');

    rerender(
      <SettingsExpander
        header="Keys"
        expanded
        keepMounted
        lazy={false}
        onExpandedChange={onExpandedChange}
      >
        <input aria-label="draft" defaultValue="typed" />
      </SettingsExpander>,
    );
    const shown = screen.getByLabelText('draft') as HTMLInputElement;
    expect(shown).toBe(field);
    expect(shown.closest('[hidden]')).toBeNull();
  });
});

describe('useDialogMotion', () => {
  it('动画开启时不覆盖 Fluent 默认动效', () => {
    const { result } = renderHook(() => useDialogMotion());
    expect(result.current.dialog).toEqual({});
    expect(result.current.surface).toEqual({});
  });

  it('打开时「动画效果」关闭 → 表面与遮罩 motion slot 置 null', () => {
    document.documentElement.dataset.motion = 'reduced';
    const { result } = renderHook(() => useDialogMotion());
    expect(result.current.dialog).toEqual({ surfaceMotion: null });
    expect(result.current.surface).toEqual({ backdropMotion: null });
  });

  it('打开期间切换开关不改 slot；关闭后再次打开才重取', () => {
    const { result, rerender } = renderHook(({ open }) => useDialogMotion(open), {
      initialProps: { open: true },
    });
    expect(result.current.dialog).toEqual({});

    document.documentElement.dataset.motion = 'reduced';
    rerender({ open: true });
    expect(result.current.dialog).toEqual({});

    rerender({ open: false });
    expect(result.current.dialog).toEqual({});
    rerender({ open: true });
    expect(result.current.dialog).toEqual({ surfaceMotion: null });
  });
});

describe('AboutSettingsPage 立绘（R12）', () => {
  afterEach(() => useAppStore.setState({ showPortraits: true } as never));

  it('立绘开：精英二 hero 立绘，不出 logo；版权声明一行在场', () => {
    useAppStore.setState({ showPortraits: true } as never);
    const { container } = render(
      <AboutSettingsPage t={t} appVersion="1.2.3" onCheckForUpdate={() => {}} />,
    );
    const art = container.querySelector('.about-hero-art') as HTMLElement;
    const portrait = art.querySelector('img[data-portrait="e2"]');
    expect(portrait).not.toBeNull();
    expect(portrait!.classList.contains('closure-portrait--hero')).toBe(true);
    expect(art.querySelector('.about-logo')).toBeNull();
    expect(art).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('settings.aboutArtworkNotice')).toBeInTheDocument();
    expect(screen.getByText('settings.about')).toHaveClass('settings-page-title');
  });

  it('立绘关：退回 logo，布局类切到 --logo；版权声明仍在', () => {
    useAppStore.setState({ showPortraits: false } as never);
    const { container } = render(
      <AboutSettingsPage t={t} appVersion="1.2.3" onCheckForUpdate={() => {}} />,
    );
    expect(container.querySelector('img[data-portrait]')).toBeNull();
    expect(container.querySelector('.about-hero--logo .about-logo img')).not.toBeNull();
    expect(screen.getByText('settings.aboutArtworkNotice')).toBeInTheDocument();
  });

  it('外链与群号卡片保持按钮语义，并展示官网文档外链与 v0.5.0 实验性提示', () => {
    render(<AboutSettingsPage t={t} appVersion="0.5.0" onCheckForUpdate={() => {}} />);
    expect(screen.getByRole('button', { name: /settings\.aboutHomepage/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /settings\.aboutWebsite/ })).toBeEnabled();
    expect(screen.getByTestId('about-website-link')).toHaveTextContent(
      'aoharucat.github.io/Closure/',
    );
    expect(screen.getByRole('button', { name: /settings\.aboutQQGroup/ })).toBeEnabled();
    expect(screen.getByRole('region', { name: 'settings.aboutLinks' })).toBeInTheDocument();
    const experimental = screen.getByTestId('about-experimental-notice');
    expect(experimental).toHaveTextContent('settings.aboutExperimentalTitle');
    expect(experimental).toHaveTextContent('settings.aboutExperimentalNotice');
  });
});

// Bundled fonts must expose the complete shipped notices through About, even
// offline. A visible heading alone cannot prove the texts are reachable.
describe('AboutSettingsPage bundled font notices', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const readNotice = (filename: string) =>
    readFileSync(resolve(here, '../../../../../LICENSES/fonts', filename), 'utf8');
  const manifest = JSON.parse(
    readFileSync(resolve(here, '../src/shared/assets/fonts/MANIFEST.json'), 'utf8'),
  ) as {
    fonts: Array<{ family: string; version: string; style: string }>;
  };

  it('opens every complete local font notice with the keyboard and can close it again', async () => {
    document.documentElement.dataset.motion = 'reduced';
    const user = userEvent.setup();
    render(<AboutSettingsPage t={t} appVersion="1.2.3" onCheckForUpdate={() => {}} />);
    await user.click(screen.getByRole('button', { name: /settings.creditsTitle/ }));
    expect(
      await screen.findByRole('region', { name: 'settings.aboutFontLicenses' }),
    ).toBeInTheDocument();
    for (const font of manifest.fonts.filter(({ style }) => style === 'normal')) {
      expect(
        screen.getByRole('button', { name: `${font.family} · ${font.version}` }),
      ).toBeInTheDocument();
    }
    const notices = [
      {
        button: 'settings.aboutFontCopyrights',
        region: 'settings.aboutFontCopyrights',
        text: readNotice('FONT-NOTICES.txt'),
      },
      {
        button: 'Google Sans · 14.000',
        region: 'Google Sans · SIL OFL 1.1',
        text: `${readNotice('GoogleSans-OFL.txt')}\n\n${readNotice('GoogleSans-TRADEMARKS.txt')}`,
      },
      {
        button: 'Noto Sans SC · 2.004',
        region: 'Noto Sans SC · SIL OFL 1.1',
        text: readNotice('NotoSansSC-OFL.txt'),
      },
      {
        button: 'Google Sans Code · 7.001',
        region: 'Google Sans Code · SIL OFL 1.1',
        text: readNotice('GoogleSansCode-OFL.txt'),
      },
    ];
    for (const notice of notices) {
      const toggle = screen.getByRole('button', { name: notice.button });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByRole('region', { name: notice.region })).toBeNull();
      toggle.focus();
      await user.keyboard('{Enter}');
      const region = await screen.findByRole('region', { name: notice.region });
      expect(region.textContent?.trim()).toBe(notice.text.trim());
      expect(region).toHaveAttribute('tabindex', '0');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await user.keyboard('{Enter}');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await waitFor(() => expect(screen.queryByRole('region', { name: notice.region })).toBeNull());
    }
  });

  it('localizes the font entry, copyright heading and bundled-default choice in both supported languages', () => {
    for (const key of [
      'settings.aboutFontLicenses',
      'settings.aboutFontCopyrights',
      'settings.fontFamilyDefault',
    ]) {
      const chinese = translate('zh-CN', key);
      const english = translate('en-US', key);
      expect(chinese).not.toBe(key);
      expect(english).not.toBe(key);
      expect(chinese).toMatch(/[\u4e00-\u9fff]/);
      expect(english).not.toMatch(/[\u4e00-\u9fff]/);
    }
    for (const locale of ['zh-CN', 'en-US']) {
      const label = translate(locale, 'settings.fontFamilyDefault');
      expect(label).toContain('Google Sans');
      expect(label).toContain('Noto Sans SC');
    }
  });
});
