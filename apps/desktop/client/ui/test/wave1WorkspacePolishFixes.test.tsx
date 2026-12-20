import fs from 'node:fs';
import path from 'node:path';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { DEFAULT_WRITING_RULES_CONFIG, type WritingRulesConfig } from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import { SettingTablesTabHost } from '../src/features/setting/SettingTablesTabHost';
import {
  FormKvTable,
  FormNumberControl,
  FormSelectControl,
  FormTextControl,
} from '../src/features/setting/formControls';
import { ImageStudioTopBar } from '../src/features/editor/visualAssets/studio/ImageStudioTopBar';
import { ImageStudioBanners } from '../src/features/editor/visualAssets/studio/ImageStudioBanners';
import { IntimacyAndWelfareSection } from '../src/features/writing-rules/IntimacyAndWelfareSection';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const uiRoot = path.resolve(__dirname, '..');
const readUiFile = (rel: string) => fs.readFileSync(path.join(uiRoot, rel), 'utf8');

describe('Wave 1 Slice W1-C workspace polish fixes', () => {
  it('P0-2: SettingTablesTabHost lazy-loads world-state.css and softens create button in sandbox readonly mode', () => {
    const hostSource = readUiFile('src/features/setting/SettingTablesTabHost.tsx');
    expect(hostSource).toContain("import('../world-state/world-state.css')");

    const settingCss = readUiFile('src/features/setting/setting.css');
    expect(settingCss).toMatch(/\.setting-tables-body\s*\{[^}]*overflow-y:\s*auto/);

    const worldStateCss = readUiFile('src/features/world-state/world-state.css');
    expect(worldStateCss).toContain('.setting-tables-body .world-sys-workspace');
    expect(worldStateCss).toMatch(
      /\.world-sys-badge--formula\s*\{[^}]*border-radius:\s*var\(--borderRadiusMedium/,
    );

    render(
      <ClosureFluentProvider>
        <SettingTablesTabHost
          panelId="tables-panel"
          labelledBy="tables-tab"
          isSandboxShowcase
          resolvedLocale="zh-CN"
          t={tZh}
        />
      </ClosureFluentProvider>,
    );

    const createBtn = screen.getByTestId('setting-tables-create-btn');
    expect(createBtn).toHaveAttribute('aria-disabled', 'true');
    expect(createBtn.className).not.toMatch(/primary/i);
  });

  it('P0-10: ImageStudioTopBar renders inline sandbox badge and ImageStudioBanners drops duplicate full-width banner', () => {
    const { container: topBarContainer } = render(
      <ClosureFluentProvider>
        <ImageStudioTopBar
          workspaceTab="create"
          onSelectWorkspaceTab={vi.fn()}
          runningJobCount={0}
          view={null}
          busy={false}
          isSandboxShowcase
          locale="zh-CN"
          detailOpen={false}
          onToggleDetail={vi.fn()}
          contextOpen={false}
          onToggleContext={vi.fn()}
          contextDetails={null}
          fileInputRef={createRef<HTMLInputElement>()}
          onImportFile={vi.fn()}
          onSaveDraft={vi.fn()}
          onLoadLegacy={vi.fn()}
          t={tZh}
        />
      </ClosureFluentProvider>,
    );

    const badge = screen.getByTestId('image-studio-sandbox-readonly-banner');
    expect(topBarContainer.querySelector('.vs-toolbar-actions')).toContainElement(badge);
    expect(badge).toHaveTextContent(tZh('agent.sandboxReadonlyBadge'));
    expect(badge).toHaveAttribute('title', tZh('imageStudio.sandbox.readonlyBanner'));
    expect(badge).toHaveAttribute('aria-label', tZh('imageStudio.sandbox.readonlyBannerCompact'));

    const { container: bannersContainer } = render(
      <ClosureFluentProvider>
        <ImageStudioBanners
          projectPath="sandbox"
          isSandboxShowcase
          atlasLaunchBrief={null}
          onDismissAtlasBrief={vi.fn()}
          error=""
          retained={[]}
          busy={false}
          onRecoverDraft={vi.fn()}
          onDiscardDraft={vi.fn()}
          showLegacy={false}
          legacy={[]}
          t={tZh}
        />
      </ClosureFluentProvider>,
    );

    expect(bannersContainer.querySelector('.vs-sandbox-banner')).toBeNull();
    expect(
      bannersContainer.querySelector('[data-testid="image-studio-sandbox-readonly-banner"]'),
    ).toBeNull();
  });

  it('P0-10: visualStudio.css fixes compose flex height chain, canvas cap, and 24px tag-chip hit targets', () => {
    const vsCss = readUiFile('src/features/editor/visualAssets/studio/visualStudio.css');
    expect(vsCss).toContain('.vs-main-scroll--compose > .closure-content-transition');
    expect(vsCss).toContain(
      '.vs-main-scroll--compose .vs-create-workspace > .closure-content-transition',
    );
    expect(vsCss).toMatch(/\.vs-tag-chip__act\s*\{[^}]*width:\s*24px;[^}]*height:\s*24px;/s);
    expect(vsCss).toMatch(/\.vs-tag-chip__act--danger\s*\{[^}]*margin-left:/s);
    expect(vsCss).toMatch(
      /\.vs-compose-stage-image\s*\{[^}]*max-height:\s*clamp\(240px,\s*42vh,\s*360px\)/s,
    );
    expect(vsCss).not.toMatch(/\.vs-topbar-sandbox-badge[^}]*(?:--radius-pill|999px)/s);
  });

  it('P0-11: setting form controls separate readOnly from disabled and keep edits blocked', () => {
    const onTextCommit = vi.fn();
    const onNumberCommit = vi.fn();
    const onSelectCommit = vi.fn();
    const onKvCommit = vi.fn();

    render(
      <ClosureFluentProvider>
        <FormTextControl label="简介" value="只读文本" onCommit={onTextCommit} readOnly />
        <FormNumberControl label="年龄" value={18} onCommit={onNumberCommit} readOnly />
        <FormSelectControl
          label="阵营"
          value="学院"
          suggestions={[{ value: '公会', gloss: '公会' }]}
          onCommit={onSelectCommit}
          readOnly
          t={tZh}
        />
        <FormKvTable details={{ 编号: '01' }} onCommit={onKvCommit} readOnly t={tZh} />
      </ClosureFluentProvider>,
    );

    const textEl = screen.getByLabelText('简介');
    const numberEl = screen.getByLabelText('年龄');
    const selectEl = screen.getByLabelText('阵营');
    const kvKeyEl = screen.getByLabelText(tZh('settingPage.kvKeyAria', { index: 1 }));
    const kvValEl = screen.getByLabelText(tZh('settingPage.kvValueAria', { index: 1 }));

    for (const el of [textEl, numberEl, selectEl, kvKeyEl, kvValEl]) {
      expect(el).toHaveAttribute('readonly');
      expect(el).not.toBeDisabled();
    }

    fireEvent.change(textEl, { target: { value: '改动' } });
    fireEvent.blur(textEl);
    fireEvent.change(numberEl, { target: { value: '20' } });
    fireEvent.blur(numberEl);
    fireEvent.change(selectEl, { target: { value: '公会' } });
    fireEvent.blur(selectEl);
    fireEvent.change(kvValEl, { target: { value: '99' } });
    fireEvent.blur(kvValEl);

    expect(onTextCommit).not.toHaveBeenCalled();
    expect(onNumberCommit).not.toHaveBeenCalled();
    expect(onSelectCommit).not.toHaveBeenCalled();
    expect(onKvCommit).not.toHaveBeenCalled();
    expect(screen.getByLabelText(tZh('settingPage.kvDeleteAria', { index: 1 }))).toBeDisabled();
    expect(screen.getByRole('button', { name: tZh('settingPage.kvAddRow') })).toBeDisabled();

    const cardFormCss = readUiFile('src/features/setting/formCardForm.css');
    expect(cardFormCss).toContain('.card-form.is-readonly input[readonly]');
    expect(cardFormCss).toContain(
      '.card-form.is-readonly .fui-Select .fui-Select__select:disabled',
    );
  });

  it('P0-11: IntimacyAndWelfareSection renders neutral InlineNotice instead of dark important Badge', () => {
    const adultConfig: WritingRulesConfig = {
      ...DEFAULT_WRITING_RULES_CONFIG,
      bookDistributionProfile: 'adult_native_r18',
    };

    render(
      <ClosureFluentProvider>
        <IntimacyAndWelfareSection config={adultConfig} onChange={vi.fn()} genreTags={[]} t={tZh} />
      </ClosureFluentProvider>,
    );

    const notice = screen.getByTestId('resolved-arousal-gate-badge');
    expect(notice).toHaveClass('closure-inline-notice', 'closure-inline-notice--neutral');
    expect(notice.className).not.toContain('fui-Badge');
  });
});
