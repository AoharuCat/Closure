// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useToastStore } from '../src/shared/store/toastStore';
import { useAppStore } from '../src/shared/store/appStore';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import {
  GenreContractSection,
  type CommitmentItem,
} from '../src/features/overview/GenreContractSection';
import {
  formatRuleIndex,
  humanizeCommitmentType,
  parseWorldRuleText,
} from '../src/features/overview/genreContractHelpers';

function renderSection(
  overrides: Partial<{
    worldConstitution: string[];
    commitments: CommitmentItem[];
    projectPath: string;
    isReadOnly: boolean;
    resolvedLocale: string;
    onUpdateWorldConstitution: (next: string[]) => void;
    onUpdateCommitments: (next: CommitmentItem[]) => void;
  }> = {},
) {
  const onUpdateWorldConstitution = overrides.onUpdateWorldConstitution ?? vi.fn();
  const onUpdateCommitments = overrides.onUpdateCommitments ?? vi.fn();
  const props = {
    worldConstitution: overrides.worldConstitution ?? [
      '【时间法则】严禁无代价时间倒流',
      '普通无前缀铁律内容',
    ],
    commitments: overrides.commitments ?? [
      { type: 'tone_pacing_contract', content: '前三章必见核心反转，节奏冷冽紧凑' },
      { type: '自定义类别', content: '主角绝不背叛同行伙伴' },
    ],
    projectPath: overrides.projectPath ?? 'C:/proj/alpha',
    isReadOnly: overrides.isReadOnly ?? false,
    resolvedLocale: overrides.resolvedLocale ?? 'zh-CN',
    onUpdateWorldConstitution,
    onUpdateCommitments,
  };
  const view = render(
    <ClosureFluentProvider>
      <GenreContractSection {...props} />
    </ClosureFluentProvider>,
  );
  return { ...view, onUpdateWorldConstitution, onUpdateCommitments, props };
}

describe('genreContractHelpers', () => {
  beforeEach(async () => {
    await loadLocale('zh-CN');
    await loadLocale('en-US');
  });

  it('splits leading 【title】body and [title] body rules cleanly', () => {
    expect(parseWorldRuleText('【时间法则】严禁无代价时间倒流')).toEqual({
      title: '时间法则',
      body: '严禁无代价时间倒流',
    });
    expect(parseWorldRuleText('[Hard Magic] No free resurrection')).toEqual({
      title: 'Hard Magic',
      body: 'No free resurrection',
    });
    expect(parseWorldRuleText('【仅标题无正文】')).toEqual({ body: '【仅标题无正文】' });
    expect(parseWorldRuleText('无括号普通规则')).toEqual({ body: '无括号普通规则' });
    expect(formatRuleIndex(0)).toBe('01');
    expect(formatRuleIndex(9)).toBe('10');
  });

  it('humanizes English contract keys without mutating custom labels', () => {
    const tZh = (key: string) => translate('zh-CN', key);
    const tEn = (key: string) => translate('en-US', key);

    expect(humanizeCommitmentType('tone_pacing_contract', tZh)).toBe('基调与节奏');
    expect(humanizeCommitmentType('canon_timeline_contract', tZh)).toBe('正史与时间线');
    expect(humanizeCommitmentType('ending_constitution_contract', tZh)).toBe('终局底线');
    expect(humanizeCommitmentType('structure_fairness_contract', tZh)).toBe('结构与公平反转');
    expect(humanizeCommitmentType('pacing', tEn)).toBe('Pacing');
    expect(humanizeCommitmentType('payoff_floor', tEn)).toBe('Payoff Floor');
    expect(humanizeCommitmentType('ending_contract', tZh)).toBe('结局');
    expect(humanizeCommitmentType('magic_system_contract', tEn)).toBe('Magic system');
    expect(humanizeCommitmentType('慢热群像', tZh)).toBe('慢热群像');
  });
});

describe('GenreContractSection', () => {
  beforeEach(async () => {
    await loadLocale('zh-CN');
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
    useToastStore.setState({ toasts: [] });
  });

  it('collapses by default with non-zero badges and resets collapse on project switch', () => {
    const { rerender, props } = renderSection();

    expect(screen.getByTestId('overview-contract-rules-badge').textContent).toContain('2');
    expect(screen.getByTestId('overview-contract-commitments-badge').textContent).toContain('2');
    expect(screen.queryByTestId('overview-rules-section')).toBeNull();

    fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));
    expect(screen.getByTestId('overview-rules-section')).toBeTruthy();
    expect(screen.queryByTestId('overview-contract-rules-badge')).toBeNull();
    expect(screen.getByTestId('overview-commitment-type-badge-0').textContent).toBe('基调与节奏');

    rerender(
      <ClosureFluentProvider>
        <GenreContractSection {...props} projectPath="C:/proj/beta" />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('overview-rules-section')).toBeNull();
    expect(screen.getByTestId('overview-contract-rules-badge')).toBeTruthy();
  });

  it('omits zero-count badges when a list is empty', () => {
    renderSection({ worldConstitution: [], commitments: [{ type: '节奏', content: '稳健推进' }] });
    expect(screen.queryByTestId('overview-contract-rules-badge')).toBeNull();
    expect(screen.getByTestId('overview-contract-commitments-badge').textContent).toContain('1');
  });

  it('buffers world-rule edits locally, cancels on Esc, and saves on Ctrl+Enter', () => {
    const onUpdateWorldConstitution = vi.fn();
    renderSection({ onUpdateWorldConstitution });
    fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));

    expect(screen.getByText('时间法则')).toBeTruthy();
    expect(screen.getByText('严禁无代价时间倒流')).toBeTruthy();
    expect(screen.getByText('01')).toBeTruthy();

    fireEvent.click(screen.getByTestId('overview-rule-body-0'));
    const editor = screen.getByTestId('overview-rule-editor-0') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '【时间法则】草稿修改中' } });
    expect(onUpdateWorldConstitution).not.toHaveBeenCalled();

    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(onUpdateWorldConstitution).not.toHaveBeenCalled();
    expect(screen.queryByTestId('overview-rule-editor-0')).toBeNull();

    fireEvent.click(screen.getByTestId('overview-rule-edit-0'));
    const editorAgain = screen.getByTestId('overview-rule-editor-0') as HTMLTextAreaElement;
    fireEvent.change(editorAgain, { target: { value: '【时间法则】修改后规则' } });
    fireEvent.keyDown(editorAgain, { key: 'Enter', ctrlKey: true });

    expect(onUpdateWorldConstitution).toHaveBeenCalledTimes(1);
    expect(onUpdateWorldConstitution).toHaveBeenCalledWith([
      '【时间法则】修改后规则',
      '普通无前缀铁律内容',
    ]);
  });

  it('supports buffered commitment editing with quick type presets', () => {
    const onUpdateCommitments = vi.fn();
    renderSection({ onUpdateCommitments });
    fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));

    fireEvent.click(screen.getByTestId('overview-commitment-body-0'));
    const typeInput = screen.getByTestId('overview-commitment-type-0') as HTMLInputElement;
    const contentInput = screen.getByTestId('overview-commitment-content-0') as HTMLTextAreaElement;

    fireEvent.click(screen.getByTestId('overview-commitment-preset-ending'));
    expect(typeInput.value).toBe('结局');
    fireEvent.change(contentInput, { target: { value: '终局必有完整回收与余韵' } });
    expect(onUpdateCommitments).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('overview-commitment-save-0'));
    expect(onUpdateCommitments).toHaveBeenCalledTimes(1);
    expect(onUpdateCommitments).toHaveBeenCalledWith([
      { type: '结局', content: '终局必有完整回收与余韵' },
      { type: '自定义类别', content: '主角绝不背叛同行伙伴' },
    ]);
  });

  it('deletes with a 5s undo toast that restores at original position once and ignores cross-project undo', () => {
    const worldConstitution = ['【一】规则一', '【二】规则二'];
    const onUpdateWorldConstitution = vi.fn();
    const { rerender, props } = renderSection({
      worldConstitution,
      onUpdateWorldConstitution,
    });
    fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));

    fireEvent.click(screen.getByTestId('overview-rule-remove-0'));
    expect(onUpdateWorldConstitution).toHaveBeenLastCalledWith(['【二】规则二']);

    const toast = useToastStore.getState().toasts[0];
    expect(toast?.duration).toBe(5000);
    expect(toast?.action?.label).toBe('撤销');

    rerender(
      <ClosureFluentProvider>
        <GenreContractSection {...props} worldConstitution={['【二】规则二']} />
      </ClosureFluentProvider>,
    );

    toast!.action!.onClick();
    expect(onUpdateWorldConstitution).toHaveBeenLastCalledWith(['【一】规则一', '【二】规则二']);

    toast!.action!.onClick();
    expect(onUpdateWorldConstitution).toHaveBeenCalledTimes(2);

    // Cross-project undo must be ignored
    fireEvent.click(screen.getByTestId('overview-rule-remove-0'));
    const toast2 = useToastStore.getState().toasts.at(-1);
    rerender(
      <ClosureFluentProvider>
        <GenreContractSection
          {...props}
          projectPath="C:/proj/other"
          worldConstitution={['其他项目规则']}
        />
      </ClosureFluentProvider>,
    );
    const callsBeforeSwitchUndo = onUpdateWorldConstitution.mock.calls.length;
    toast2!.action!.onClick();
    expect(onUpdateWorldConstitution).toHaveBeenCalledTimes(callsBeforeSwitchUndo);
  });

  it('ignores 5s undo toast clicks after unmount for both rules and commitments', () => {
    const onUpdateWorldConstitution = vi.fn();
    const onUpdateCommitments = vi.fn();
    const { unmount } = renderSection({ onUpdateWorldConstitution, onUpdateCommitments });
    fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));

    fireEvent.click(screen.getByTestId('overview-rule-remove-0'));
    fireEvent.click(screen.getByTestId('overview-commitment-remove-0'));
    const [ruleToast, commitToast] = useToastStore.getState().toasts;
    expect(onUpdateWorldConstitution).toHaveBeenCalledTimes(1);
    expect(onUpdateCommitments).toHaveBeenCalledTimes(1);

    unmount();
    ruleToast!.action!.onClick();
    commitToast!.action!.onClick();

    expect(onUpdateWorldConstitution).toHaveBeenCalledTimes(1);
    expect(onUpdateCommitments).toHaveBeenCalledTimes(1);
  });

  it('opens and closes lightweight add cards for rules and commitments', () => {
    const onUpdateWorldConstitution = vi.fn();
    const onUpdateCommitments = vi.fn();
    renderSection({ onUpdateWorldConstitution, onUpdateCommitments });
    fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));

    fireEvent.click(screen.getByTestId('overview-rule-add-open-btn'));
    fireEvent.change(screen.getByTestId('overview-rule-new-input'), {
      target: { value: '【新铁律】不得降智' },
    });
    fireEvent.click(screen.getByTestId('overview-rule-add-submit-btn'));
    expect(onUpdateWorldConstitution).toHaveBeenCalledWith([
      '【时间法则】严禁无代价时间倒流',
      '普通无前缀铁律内容',
      '【新铁律】不得降智',
    ]);
    expect(screen.queryByTestId('overview-rule-new-input')).toBeNull();

    fireEvent.click(screen.getByTestId('overview-commitment-add-open-btn'));
    fireEvent.click(screen.getByTestId('overview-commitment-preset-tone'));
    fireEvent.change(screen.getByTestId('overview-commitment-content-input'), {
      target: { value: '全程克制写实，不强行煽情' },
    });
    fireEvent.click(screen.getByTestId('overview-commitment-add-btn'));
    expect(onUpdateCommitments).toHaveBeenCalledWith([
      { type: 'tone_pacing_contract', content: '前三章必见核心反转，节奏冷冽紧凑' },
      { type: '自定义类别', content: '主角绝不背叛同行伙伴' },
      { type: '基调', content: '全程克制写实，不强行煽情' },
    ]);
    expect(screen.queryByTestId('overview-commitment-content-input')).toBeNull();
  });

  it('hides all add/edit/delete controls in read-only sandbox mode', () => {
    renderSection({ isReadOnly: true });
    fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));

    expect(screen.queryByTestId('overview-rule-add-open-btn')).toBeNull();
    expect(screen.queryByTestId('overview-rule-edit-0')).toBeNull();
    expect(screen.queryByTestId('overview-rule-remove-0')).toBeNull();
    expect(screen.queryByTestId('overview-commitment-add-open-btn')).toBeNull();
    expect(screen.queryByTestId('overview-commitment-edit-0')).toBeNull();
    expect(screen.queryByTestId('overview-commitment-remove-0')).toBeNull();

    fireEvent.click(screen.getByTestId('overview-rule-body-0'));
    expect(screen.queryByTestId('overview-rule-editor-0')).toBeNull();
  });

  it('shows commitment revision history in reverse chronological order and isolates dual-track writes', () => {
    const prevState = useAppStore.getState();
    useAppStore.setState({
      currentProject: {
        path: 'C:/proj/alpha',
        contentRating: { mode: 'public_serialized', r18: false },
      },
      projectWritingRulesByPath: {
        'c:/proj/alpha': { bookDistributionProfile: 'public_serialized' },
      },
    } as never);
    useAppStore.setState({
      novelChapters: [
        {
          id: 'ch-1',
          title: '开篇',
          sortOrder: 0,
          status: 'draft',
          sections: [],
          displayNumber: '1',
        },
        {
          id: 'ch-5',
          title: '变局',
          sortOrder: 4,
          status: 'draft',
          sections: [],
          displayNumber: '5',
        },
      ],
      creativeFields: {
        ...prevState.creativeFields,
        creative_brief: {
          rawRequirement: 'req',
          commitment_revisions: [
            {
              id: 'rev-old',
              content: '旧版修订内容',
              reason: '早期调整',
              createdAtIso: '2026-01-01T00:00:00.000Z',
            },
            {
              id: 'rev-new',
              content: '新版修订内容',
              reason: '节奏收紧',
              effectiveFromChapterId: 'ch-5',
              createdAtIso: '2026-02-01T00:00:00.000Z',
            },
            {
              id: 'rev-adult',
              content: '成人轨修订',
              reason: '仅双轨可见',
              ratingScope: 'adult_only',
              createdAtIso: '2026-03-01T00:00:00.000Z',
            },
          ],
        },
      },
    } as never);

    try {
      renderSection();
      fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));
      expect(screen.getByTestId('overview-commitment-revisions-badge').textContent).toContain('2');
      expect(screen.queryByTestId('overview-commitment-revisions-list')).toBeNull();

      fireEvent.click(screen.getByTestId('overview-commitment-revisions-toggle'));
      const items = screen.getAllByTestId(/^overview-commitment-revision-item-/);
      expect(items.map((el) => el.getAttribute('data-testid'))).toEqual([
        'overview-commitment-revision-item-rev-new',
        'overview-commitment-revision-item-rev-old',
      ]);

      fireEvent.click(screen.getByTestId('overview-commitment-revision-add-open-btn'));
      expect(screen.queryByTestId('overview-commitment-revision-scope-adult_only')).toBeNull();
      fireEvent.change(screen.getByTestId('overview-commitment-revision-supersedes'), {
        target: { value: 'commitment:1' },
      });
      fireEvent.change(screen.getByTestId('overview-commitment-revision-chapter'), {
        target: { value: 'ch-5' },
      });
      fireEvent.change(screen.getByTestId('overview-commitment-revision-content'), {
        target: { value: '改为双线并行推进' },
      });
      fireEvent.change(screen.getByTestId('overview-commitment-revision-reason'), {
        target: { value: '人物弧线需要铺垫' },
      });
      fireEvent.click(screen.getByTestId('overview-commitment-revision-save-btn'));

      const saved = (
        useAppStore.getState().creativeFields.creative_brief as {
          commitment_revisions: Array<{
            id: string;
            content: string;
            reason: string;
            supersedesCommitmentId?: string;
            effectiveFromChapterId?: string;
            ratingScope?: string;
          }>;
        }
      ).commitment_revisions;
      expect(saved).toHaveLength(4);
      expect(saved.some((r) => r.id === 'rev-adult')).toBe(true);
      const added = saved[3]!;
      expect(added.content).toBe('改为双线并行推进');
      expect(added.reason).toBe('人物弧线需要铺垫');
      expect(added.supersedesCommitmentId).toBe('commitment:1');
      expect(added.effectiveFromChapterId).toBe('ch-5');
      expect(added.ratingScope).toBeUndefined();
    } finally {
      useAppStore.setState(prevState, true);
    }
  });
});
