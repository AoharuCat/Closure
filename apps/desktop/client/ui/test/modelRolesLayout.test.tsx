/**
 * 「模型分工」单行网格对齐与单行模型下拉契约测试：
 * 1. CSS 布局契约：桌面端 / 默认回退下 `SettingsExpander` 头部严格单行 CSS Grid（含图标 / 无图标 / 无操作区
 *    变体），杜绝右侧下拉把 `⌄` 展开钮挤到第 2 行左下角；非展开内联 `SettingsCard` 同样保持右侧控件单行对齐；
 *    `max-width: 680px` 容器查询下干净回退为窄屏双行堆叠且 `⌄` 留在第 1 行最右侧。
 * 2. 下拉触发器契约：桌面端宽度 `clamp(260px, 38cqi, 360px)`，闭合态 `.fui-Dropdown__button` 保持单行省去三行
 *    折行挤压（`min-height: 34px` + 省略号），`FluentDropdown` 触发按钮挂载完整 `title` 悬浮提示，展开弹层
 *    `listbox`（`minWidth: max-content`）完整显示未截断的长模型标签，且点击下拉触发器不会误触外层展开卡折叠。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';
import { Select } from '../src/shared/components/fluent/overlays';
import { AgentSettingsPage } from '../src/shared/components/settings/AgentSettingsPage';
import {
  __resetAgyBridgeStoreForTest,
  useAgyBridgeStore,
} from '../src/shared/store/agyBridgeStore';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODEL_ROLES_CSS_PATH = resolve(HERE, '../src/features/model-settings/model-roles.css');

const cliKeyWithLongLabel: ApiKeyEntry = {
  id: 'key_agy_cli',
  name: 'Antigravity CLI (Gemini 内置接入)',
  protocol: 'antigravity-cli',
  baseUrl: '',
  apiKey: '',
  models: [
    {
      id: 'gemini-4-carbon-high',
      alias: 'Gemini 4 Carbon (High)',
      capability: 'text',
      enabled: true,
    },
    {
      id: 'gemini-4-hydrogen-xhigh',
      alias: 'Gemini 4 Hydrogen (XHigh)',
      capability: 'text',
      enabled: true,
    },
  ],
};

function buildConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    keys: overrides.keys ?? [cliKeyWithLongLabel],
    ...overrides,
  };
}

const tZhStub = (key: string): string => {
  const map: Record<string, string> = {
    'settings.taskSlotDialogue': '对话 · 引导',
    'settings.taskSlotDispatch': '规划 · 派发',
    'settings.taskSlotWriterDraft': '写手 · 正文',
    'settings.taskSlotWriterSelfcheck': '写手 · 自查',
    'settings.taskSlotReviewJudge': '审核 · 裁决',
    'settings.taskSlotExtraction': '提取 · 汇编',
    'settings.taskModelAuto': '自动（跟随项目主模型）',
    'settings.cliNoToolsBadge': 'CLI · 不耗 API 额度',
    'settings.cliBridgeToolsBadge': 'CLI · 工具经 MCP 桥',
    'modelRoles.reviewFineTitle': '细分审核档',
  };
  return map[key] ?? key;
};

describe('model-roles desktop single-row grid & single-line select trigger', () => {
  const originalUserAgentDescriptor = Object.getOwnPropertyDescriptor(
    window.navigator,
    'userAgent',
  );
  const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
  const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get');

  function setNavigatorUserAgent(ua: string) {
    Object.defineProperty(window.navigator, 'userAgent', {
      value: ua,
      configurable: true,
    });
  }

  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 800 }));
    offsetParent.mockImplementation(function (this: HTMLElement) {
      return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
    });
    useAppStore.setState({ theme: 'light', resolvedLocale: 'zh-CN' });
    useToastStore.setState({ toasts: [] });
    useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
  });

  afterEach(() => {
    cleanup();
    __resetAgyBridgeStoreForTest();
    vi.unstubAllGlobals();
    if (originalUserAgentDescriptor) {
      Object.defineProperty(window.navigator, 'userAgent', originalUserAgentDescriptor);
    } else {
      Reflect.deleteProperty(window.navigator, 'userAgent');
    }
  });

  it('locks single-row desktop Grid header tracks, widened clamp select width, single-line trigger, and <=680px responsive override in model-roles.css', () => {
    const css = readFileSync(MODEL_ROLES_CSS_PATH, 'utf8');

    // 1. Widened desktop slot & capability selects (`clamp(260px, 38cqi, 360px)`)
    expect(css).toMatch(
      /\.model-roles-slot-select\.model-roles-slot-select,\s*\.model-roles-capability-select\.model-roles-capability-select\s*\{[^}]*width:\s*clamp\(260px,\s*38cqi,\s*360px\)/s,
    );

    // 2. Single-line closed trigger button with min-height: 34px and ellipsis
    expect(css).toMatch(
      /\.model-roles-page\s+\.fui-Select\s+\.fui-Dropdown__button\.fui-Dropdown__button\s*\{[^}]*min-height:\s*34px;[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s,
    );
    expect(css).toMatch(
      /\.model-roles-page\s+\.fui-Select\s+\.closure-select__value\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s,
    );

    // 3. Desktop / default fallback single-row Grid on SettingsExpander header (icon, no-icon, and actionless review-fine)
    expect(css).toMatch(
      /\.model-roles-page\s+\.closure-settings-expander\s*>\s*\.closure-settings-expander__header\s*\{[^}]*display:\s*grid;[^}]*align-items:\s*center;[^}]*grid-template-columns:\s*minmax\(160px,\s*1fr\)\s+auto\s+32px;/s,
    );
    expect(css).toMatch(
      /\.model-roles-page\s+\.closure-settings-expander\s*>\s*\.closure-settings-expander__header:where\(:has\(>\s*\.closure-settings-card__icon\)\)\s*\{[^}]*grid-template-columns:\s*20px\s+minmax\(160px,\s*1fr\)\s+auto\s+32px;/s,
    );
    expect(css).toMatch(
      /\.model-roles-page\s+\.closure-settings-expander\s*>\s*\.closure-settings-expander__header:where\(:not\(:has\(>\s*\.closure-settings-card__action\)\)\)\s*\{[^}]*grid-template-columns:\s*minmax\(160px,\s*1fr\)\s+32px;/s,
    );

    // 4. Non-expander inline SettingsCard rows aligned via Grid on desktop
    expect(css).toMatch(
      /\.model-roles-page\s+\.closure-settings-card:where\(:not\(\.closure-settings-expander\):not\(\.closure-settings-card--stacked\):not\(\.closure-settings-card--content\):not\(\.leader-persona-custom-library-card\)\)\s*>\s*\.closure-settings-card__main:where\(:has\(>\s*\.closure-settings-card__action\)\)\s*\{[^}]*display:\s*grid;[^}]*align-items:\s*center;[^}]*grid-template-columns:\s*minmax\(160px,\s*1fr\)\s+auto;/s,
    );

    // 5. Explicit wide `@container settings-page (min-width: 681px)` followed by `@container settings-page (max-width: 680px)`
    const wideContainerIdx = css.indexOf('@container settings-page (min-width: 681px)');
    const narrowContainerIdx = css.indexOf('@container settings-page (max-width: 680px)');
    expect(wideContainerIdx).toBeGreaterThan(-1);
    expect(narrowContainerIdx).toBeGreaterThan(wideContainerIdx);

    const narrowBlock = css.slice(narrowContainerIdx);
    expect(narrowBlock).toMatch(
      /\.model-roles-slot-select\.model-roles-slot-select,\s*\.model-roles-capability-select\.model-roles-capability-select\s*\{[^}]*width:\s*100%;/s,
    );
    expect(narrowBlock).toMatch(/grid-row:\s*2;/);
  });

  it('renders live FluentDropdown trigger with full hover title, single-line value span, untruncated listbox options, and isolated expander toggle behavior', async () => {
    setNavigatorUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Closure/0.5.0 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36',
    );
    useAgyBridgeStore.setState({
      status: {
        state: 'ok',
        conflicts: [],
        consent: 'allowed',
        homeRoot: 'C:/u/.orison/agy-bridge/home',
        consentFilePath: 'C:/u/.orison/agy-bridge/consent.json',
      },
    });

    const setModelConfigSpy = vi.fn();
    const fullCarbonLabel =
      'Antigravity CLI (Gemini 内置接入) - Gemini 4 Carbon (High) · CLI · 工具经 MCP 桥';
    const fullHydrogenLabel =
      'Antigravity CLI (Gemini 内置接入) - Gemini 4 Hydrogen (XHigh) · CLI · 工具经 MCP 桥';

    function Harness() {
      const [cfg, setCfg] = useState<ModelConfig>(() =>
        buildConfig({
          taskModels: {
            dialogue: { keyId: 'key_agy_cli', modelId: 'gemini-4-carbon-high' },
          },
        }),
      );
      return (
        <ClosureFluentProvider>
          <AgentSettingsPage
            t={tZhStub}
            modelConfig={cfg}
            setModelConfig={async (next) => {
              setModelConfigSpy(next);
              setCfg(next);
            }}
          />
        </ClosureFluentProvider>
      );
    }

    render(<Harness />);

    const dialogueTrigger = screen.getByRole('combobox', { name: '对话 · 引导' });
    expect(dialogueTrigger.tagName).toBe('BUTTON');
    expect(dialogueTrigger).toHaveClass('fui-Dropdown__button');

    // Hovering the closed trigger exposes the full model + capability label via `title`
    expect(dialogueTrigger).toHaveAttribute('title', fullCarbonLabel);

    // Closed trigger wraps text inside `.closure-select__value` for single-line ellipsis in CSS Grid
    const valueSpan = dialogueTrigger.querySelector('.closure-select__value');
    expect(valueSpan).not.toBeNull();
    expect(valueSpan?.textContent).toBe(fullCarbonLabel);

    // Expander starts collapsed; clicking the Select trigger opens the dropdown menu WITHOUT toggling the expander!
    const expanderCard = dialogueTrigger.closest('.closure-settings-expander') as HTMLElement;
    expect(expanderCard).not.toBeNull();
    expect(expanderCard).toHaveAttribute('data-expanded', 'false');

    act(() => dialogueTrigger.focus());
    fireEvent.click(dialogueTrigger);

    expect(expanderCard).toHaveAttribute('data-expanded', 'false');

    // Open listbox still displays full untruncated option labels
    const listbox = await screen.findByRole('listbox');
    expect(listbox).toBeInTheDocument();
    const hydrogenOption = await screen.findByRole('option', { name: fullHydrogenLabel });
    expect(hydrogenOption).toHaveTextContent(fullHydrogenLabel);

    act(() => hydrogenOption.focus());
    fireEvent.click(hydrogenOption);

    // Selecting a portaled Dropdown Option must NOT bubble through React portals and expand SettingsExpander!
    expect(expanderCard).toHaveAttribute('data-expanded', 'false');

    await waitFor(() => expect(setModelConfigSpy).toHaveBeenCalledTimes(1));
    expect(setModelConfigSpy.mock.calls[0][0].taskModels?.dialogue).toEqual({
      keyId: 'key_agy_cli',
      modelId: 'gemini-4-hydrogen-xhigh',
    });
    await waitFor(() => expect(dialogueTrigger).toHaveAttribute('title', fullHydrogenLabel));

    // Clicking the non-interactive header text region still toggles the SettingsExpander normally
    const headerTitle = expanderCard.querySelector('.closure-settings-card__header') as HTMLElement;
    fireEvent.click(headerTitle);
    expect(expanderCard).toHaveAttribute('data-expanded', 'true');
  });

  it('preserves caller-supplied title on live Select and keeps native <select> delegation in default jsdom', () => {
    // Default jsdom delegates to native <select>
    const { unmount } = render(
      <ClosureFluentProvider>
        <Select aria-label="jsdom-select" defaultValue="a">
          <option value="a">Option A</option>
        </Select>
      </ClosureFluentProvider>,
    );
    expect(screen.getByRole('combobox', { name: 'jsdom-select' }).tagName).toBe('SELECT');
    unmount();

    // Non-jsdom runtime respects explicit caller title when provided
    setNavigatorUserAgent('Mozilla/5.0 Chrome/130.0.0.0 Electron/33.0.0');
    render(
      <ClosureFluentProvider>
        <Select
          aria-label="custom-title-select"
          title="Explicit Custom Tooltip"
          value="a"
          onChange={() => {}}
        >
          <option value="a">Short Label</option>
        </Select>
      </ClosureFluentProvider>,
    );
    const liveTrigger = screen.getByRole('combobox', { name: 'custom-title-select' });
    expect(liveTrigger.tagName).toBe('BUTTON');
    expect(liveTrigger).toHaveAttribute('title', 'Explicit Custom Tooltip');
  });
});
