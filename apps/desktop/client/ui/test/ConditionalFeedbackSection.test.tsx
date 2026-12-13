// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  createDefaultWritingRulesConfig,
  type ConditionalFeedbackRule,
  type SceneGraph,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { MotionProvider } from '../src/shared/components/motion';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { ConditionalFeedbackSection } from '../src/features/writing-rules/ConditionalFeedbackSection';
import {
  requestInlineAiGeneration,
  resolveInlineChapterCraftContext,
} from '../src/features/editor/inlineAiEdit';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function renderSection(props: React.ComponentProps<typeof ConditionalFeedbackSection>) {
  return render(
    React.createElement(
      MotionProvider,
      null,
      React.createElement(ConditionalFeedbackSection, props),
    ),
  );
}

function setDesktopBridge(value: unknown) {
  Object.defineProperty(window, 'closureDesktop', {
    value,
    configurable: true,
    writable: true,
  });
}

describe('ConditionalFeedbackSection & inlineAiEdit conditional feedback', () => {
  const originalDesktop = (window as { closureDesktop?: unknown }).closureDesktop;

  beforeEach(async () => {
    await loadLocale('zh-CN');
    setDesktopBridge(undefined);
  });

  afterEach(() => {
    cleanup();
    setDesktopBridge(originalDesktop);
    useAppStore.setState({
      currentProject: null,
      projectWritingRulesByPath: {},
      novelChapters: [],
      writingChapterId: null,
      activeChapterId: null,
    });
    vi.restoreAllMocks();
  });

  it('starts collapsed by default with Silent-by-Default header badges', () => {
    const emptyCfg = createDefaultWritingRulesConfig();
    const { rerender } = renderSection({
      config: emptyCfg,
      allowAdult: false,
      onChange: vi.fn(),
      t: tZh,
    });

    const expanderBtn = screen.getByRole('button', {
      name: tZh('conditionalFeedback.sectionTitle'),
    });
    expect(expanderBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('cf-enabled-count-badge')).toBeNull();
    expect(screen.queryByTestId('cf-ephemeral-active-badge')).toBeNull();

    const populatedCfg: WritingRulesConfig = {
      ...emptyCfg,
      ephemeralRevisionNote: { text: '收紧结尾节奏', createdAtIso: '2026-12-05T10:00:00.000Z' },
      conditionalFeedbackRules: [
        {
          id: 'r1',
          title: '少用抽象情绪词',
          instruction: '全部改用具体动作呈现情绪',
          enabled: true,
          applyTo: ['write', 'revise'],
          condition: { always: true },
          ratingScope: 'general',
        },
        {
          id: 'r2',
          title: '停用规则',
          instruction: '不计入启用数',
          enabled: false,
          applyTo: ['review'],
          condition: { always: true },
          ratingScope: 'general',
        },
      ],
    };

    rerender(
      React.createElement(
        MotionProvider,
        null,
        React.createElement(ConditionalFeedbackSection, {
          config: populatedCfg,
          allowAdult: false,
          onChange: vi.fn(),
          t: tZh,
        }),
      ),
    );
    expect(screen.getByTestId('cf-enabled-count-badge')).toHaveTextContent('已启用 1 条');
    expect(screen.getByTestId('cf-ephemeral-active-badge')).toHaveTextContent('待生效即时意见');
  });

  it('edits and clears one-shot ephemeral note and performs conditional rule CRUD', () => {
    let cfg = createDefaultWritingRulesConfig();
    const onChange = vi.fn((next: WritingRulesConfig) => {
      cfg = next;
    });

    const { rerender } = renderSection({
      config: cfg,
      allowAdult: false,
      onChange,
      t: tZh,
    });
    const rerenderCurrent = () =>
      rerender(
        React.createElement(
          MotionProvider,
          null,
          React.createElement(ConditionalFeedbackSection, {
            config: cfg,
            allowAdult: false,
            onChange,
            t: tZh,
          }),
        ),
      );

    // Expand section
    fireEvent.click(screen.getByRole('button', { name: tZh('conditionalFeedback.sectionTitle') }));

    // Edit & clear ephemeral note
    fireEvent.change(screen.getByTestId('cf-ephemeral-note-input'), {
      target: { value: '下轮把茶馆对白压短三分之一' },
    });
    expect(cfg.ephemeralRevisionNote?.text).toBe('下轮把茶馆对白压短三分之一');
    rerenderCurrent();
    fireEvent.click(screen.getByTestId('cf-ephemeral-clear-btn'));
    expect(cfg.ephemeralRevisionNote).toBeUndefined();
    rerenderCurrent();

    // Add rule with validation error first
    fireEvent.click(screen.getByTestId('cf-add-rule-btn'));
    fireEvent.click(screen.getByTestId('cf-save-rule-btn'));
    expect(screen.getByTestId('cf-form-error')).toBeInTheDocument();

    // Fill filtered rule (character + scene tags + chapterKind + inline_edit scope)
    fireEvent.change(screen.getByTestId('cf-form-title'), { target: { value: '林舟冷峻对话' } });
    fireEvent.change(screen.getByTestId('cf-form-instruction'), {
      target: { value: '林舟开口不超过两句，优先以停顿与手势传意。' },
    });
    fireEvent.click(screen.getByTestId('cf-scope-inline_edit'));
    fireEvent.click(screen.getByTestId('cf-condition-always'));
    fireEvent.change(screen.getByTestId('cf-form-characters'), {
      target: { value: 'char-lin, char-shen' },
    });
    fireEvent.change(screen.getByTestId('cf-form-tags'), { target: { value: '雨夜, 对峙' } });
    fireEvent.click(screen.getByTestId('cf-kind-interlude'));
    fireEvent.click(screen.getByTestId('cf-save-rule-btn'));

    expect(cfg.conditionalFeedbackRules).toHaveLength(1);
    const created = cfg.conditionalFeedbackRules[0]!;
    expect(created.title).toBe('林舟冷峻对话');
    expect(created.applyTo).toContain('inline_edit');
    expect(created.condition).toEqual({
      characterIds: ['char-lin', 'char-shen'],
      sceneTags: ['雨夜', '对峙'],
      chapterKinds: ['interlude'],
    });
    expect(created.ratingScope).toBe('general');

    // Toggle switch, edit, then delete
    rerenderCurrent();
    fireEvent.click(screen.getByTestId(`cf-toggle-${created.id}`));
    expect(cfg.conditionalFeedbackRules[0]!.enabled).toBe(false);
    rerenderCurrent();

    fireEvent.click(screen.getByTestId(`cf-edit-${created.id}`));
    fireEvent.change(screen.getByTestId('cf-form-title'), { target: { value: '林舟极简对话' } });
    fireEvent.click(screen.getByTestId('cf-save-rule-btn'));
    expect(cfg.conditionalFeedbackRules[0]!.title).toBe('林舟极简对话');
    expect(cfg.conditionalFeedbackRules[0]!.id).toBe(created.id);
    rerenderCurrent();

    fireEvent.click(screen.getByTestId(`cf-delete-${created.id}`));
    expect(cfg.conditionalFeedbackRules).toHaveLength(0);
  });

  it('physically hides adult_only rules and selector when allowAdult is false, and enforces readOnly', () => {
    const adultRule: ConditionalFeedbackRule = {
      id: 'adult-1',
      title: '成人轨亲密氛围',
      instruction: '保留克制光影与呼吸节拍',
      enabled: true,
      applyTo: ['write', 'inline_edit'],
      condition: { always: true },
      ratingScope: 'adult_only',
    };
    const cfg: WritingRulesConfig = {
      ...createDefaultWritingRulesConfig(),
      conditionalFeedbackRules: [adultRule],
    };

    const { rerender } = renderSection({
      config: cfg,
      allowAdult: false,
      onChange: vi.fn(),
      t: tZh,
    });
    expect(screen.queryByTestId('cf-enabled-count-badge')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: tZh('conditionalFeedback.sectionTitle') }));
    expect(screen.queryByTestId('cf-rule-card-adult-1')).toBeNull();
    fireEvent.click(screen.getByTestId('cf-add-rule-btn'));
    expect(screen.queryByTestId('cf-form-rating-scope')).toBeNull();

    // Adult track exposes adult_only rule & selector; readOnly disables write controls
    rerender(
      React.createElement(
        MotionProvider,
        null,
        React.createElement(ConditionalFeedbackSection, {
          config: cfg,
          allowAdult: true,
          readOnly: true,
          onChange: vi.fn(),
          t: tZh,
        }),
      ),
    );
    expect(screen.getByTestId('cf-rule-card-adult-1')).toBeInTheDocument();
    expect(screen.getByTestId('cf-form-rating-scope')).toBeInTheDocument();
    expect(screen.getByTestId('cf-ephemeral-note-input')).toBeDisabled();
    expect(screen.getByTestId('cf-add-rule-btn')).toBeDisabled();
  });

  it('injects matching inline_edit conditional feedback rules without ever injecting or consuming ephemeralRevisionNote', async () => {
    const sceneGraph = {
      nodes: [
        {
          id: 'sc-1',
          episodeId: 'ep-1',
          role: 'normal',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
          assetRefs: ['char-lin'],
          lineTags: ['雨夜'],
        },
      ],
      edges: [],
    } as unknown as SceneGraph;

    const rulesConfig: WritingRulesConfig = {
      ...createDefaultWritingRulesConfig(),
      ephemeralRevisionNote: {
        text: '一次性整章备忘绝不可进入行内改写',
        createdAtIso: '2026-12-05T10:00:00.000Z',
      },
      conditionalFeedbackRules: [
        {
          id: 'inline-char',
          title: '林舟雨夜动作',
          instruction: '用伞骨与指节微动作表现克制',
          enabled: true,
          applyTo: ['inline_edit'],
          condition: { characterIds: ['char-lin'], sceneTags: ['雨夜'] },
          ratingScope: 'general',
        },
        {
          id: 'review-only',
          title: '仅审稿规则',
          instruction: '不应进入行内改写',
          enabled: true,
          applyTo: ['review'],
          condition: { always: true },
          ratingScope: 'general',
        },
        {
          id: 'adult-inline',
          title: '成人轨行内规则',
          instruction: '仅解限轨道注入此段张力控制',
          enabled: true,
          applyTo: ['inline_edit'],
          condition: { always: true },
          ratingScope: 'adult_only',
        },
      ],
    };

    const resolvedAllAges = resolveInlineChapterCraftContext({
      projectPath: 'C:/books/demo',
      activePage: 'writing',
      mainView: 'page',
      writingChapterId: 'ch-1',
      allowAdult: false,
      novelChapters: [
        { id: 'ch-1', sortOrder: 0, sections: [{ contentFile: 'chapters/ch01.md' }] },
      ],
      writingRulesByPath: { 'c:/books/demo': rulesConfig },
      sceneGraph,
    });
    expect(resolvedAllAges.conditionalFeedbackBlock).toContain('用伞骨与指节微动作表现克制');
    expect(resolvedAllAges.conditionalFeedbackBlock).not.toContain('不应进入行内改写');
    expect(resolvedAllAges.conditionalFeedbackBlock).not.toContain('仅解限轨道注入此段张力控制');
    expect(resolvedAllAges.conditionalFeedbackBlock).not.toContain('一次性整章备忘');

    useAppStore.setState({
      currentProject: { path: 'C:/books/demo', name: 'Demo', projectId: 'demo' } as never,
    });
    useAppStore.setState({
      activePage: 'writing',
      mainView: 'page',
      writingChapterId: 'ch-1',
      novelChapters: [
        { id: 'ch-1', sortOrder: 0, sections: [{ contentFile: 'chapters/ch01.md' }] },
      ] as never,
      projectWritingRulesByPath: { 'c:/books/demo': rulesConfig },
      creativeFields: { scene_graph: sceneGraph } as never,
    });

    const generateText = vi.fn().mockResolvedValue({ text: '伞骨轻颤，水珠顺指节滑落。' });
    setDesktopBridge({ models: { generateText } });

    const req = {
      mode: 'polish' as const,
      targetText: '他握紧雨伞。',
      from: 0,
      to: 6,
      prefixContext: '大雨倾盆。',
      suffixContext: '',
    };

    // All-ages track: general inline rule injected, adult_only & ephemeral excluded, ephemeral untouched
    await requestInlineAiGeneration(req, { locale: 'zh-CN', track: 'all_ages' });
    const allAgesSystem = generateText.mock.calls[0]?.[0]?.request?.messages?.[0]?.content ?? '';
    expect(allAgesSystem).toContain('用伞骨与指节微动作表现克制');
    expect(allAgesSystem).not.toContain('不应进入行内改写');
    expect(allAgesSystem).not.toContain('仅解限轨道注入此段张力控制');
    expect(allAgesSystem).not.toContain('一次性整章备忘');
    expect(
      useAppStore.getState().projectWritingRulesByPath['c:/books/demo']?.ephemeralRevisionNote
        ?.text,
    ).toBe('一次性整章备忘绝不可进入行内改写');

    // R18 track: adult_only inline rule injected, ephemeral still excluded & untouched
    await requestInlineAiGeneration(req, { locale: 'zh-CN', track: 'r18' });
    const r18System = generateText.mock.calls[1]?.[0]?.request?.messages?.[0]?.content ?? '';
    expect(r18System).toContain('用伞骨与指节微动作表现克制');
    expect(r18System).toContain('仅解限轨道注入此段张力控制');
    expect(r18System).not.toContain('一次性整章备忘');
  });
});
