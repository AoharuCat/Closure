import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  isWritingStyleEstablished,
  type StyleExemplarItem,
} from '@closure/shared-contracts';
import {
  clearCachedStyleExemplars,
  setCachedStyleExemplars,
} from '../src/shared/api/styleExemplarsApi';
import { useHasActiveStyleExemplars } from '../src/features/writing-rules/writingRulesTabHelpers';
import { StyleExemplarLibraryPanel } from '../src/features/writing-rules/exemplars/StyleExemplarLibraryPanel';
import { StyleExemplarDeconHost } from '../src/features/writing-rules/exemplars/StyleExemplarDeconHost';
import { MaterialPassagePickerDialog } from '../src/features/writing-rules/exemplars/MaterialPassagePickerDialog';
import { FiveStageStyleSection } from '../src/features/writing-rules/FiveStageStyleSection';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${Object.values(vars).join(',')}` : key;

const sampleText =
  '雨丝斜斜掠过屋檐，走廊尽头的钟摆一下下敲着石板。他按住门把手，听着屋里低低的喘息与纸页翻动的声音。'.repeat(
    6,
  );

const items: StyleExemplarItem[] = [
  {
    id: 'ex-1',
    sceneType: 'opening_hook',
    secondarySceneTypes: [],
    moodTags: ['紧绷'],
    title: '雨夜开篇',
    excerptText: sampleText,
    charCount: sampleText.length,
    score: 90,
    pinned: true,
    excluded: false,
    origin: 'decon_auto',
    chapterLabel: '第 1 章',
    ratingScope: 'general',
  },
  {
    id: 'ex-2',
    sceneType: 'daily_dialogue',
    secondarySceneTypes: [],
    moodTags: ['克制'],
    title: '茶摊试探',
    excerptText: sampleText,
    charCount: sampleText.length,
    score: 78,
    pinned: false,
    excluded: false,
    origin: 'decon_auto',
    chapterLabel: '第 4 章',
    ratingScope: 'general',
  },
  {
    id: 'ex-3',
    sceneType: 'ending_hook',
    secondarySceneTypes: [],
    moodTags: ['悬疑'],
    title: '已剔除旧段',
    excerptText: sampleText,
    charCount: sampleText.length,
    score: 60,
    pinned: false,
    excluded: true,
    origin: 'decon_auto',
    ratingScope: 'general',
  },
];

afterEach(() => {
  cleanup();
  clearCachedStyleExemplars();
  delete (window as { closureDesktop?: unknown }).closureDesktop;
});

describe('StyleExemplarLibraryPanel', () => {
  it('renders project mode with abstract muted notice, filters, pin/exclude/restore actions, and full-text expand', () => {
    const onTogglePin = vi.fn();
    const onExclude = vi.fn();
    const onRestore = vi.fn();
    const onChangeDensityTier = vi.fn();
    render(
      <StyleExemplarLibraryPanel
        mode="project"
        bookTitle="参考名著"
        projectPath="C:/proj"
        enabled
        muteAbstractStyleRules
        densityTier="deep"
        exemplars={items}
        sourceProperNouns={[{ term: '青云宗', type: 'organization', frequency: 12 }]}
        onTogglePin={onTogglePin}
        onExclude={onExclude}
        onRestore={onRestore}
        onChangeDensityTier={onChangeDensityTier}
        t={t}
      />,
    );

    expect(screen.getByTestId('exemplar-abstract-muted-notice')).toBeTruthy();
    expect(screen.getByTestId('exemplar-card-ex-1')).toBeTruthy();
    expect(screen.getByTestId('exemplar-card-ex-2')).toBeTruthy();

    fireEvent.click(screen.getByTestId('exemplar-pin-ex-2'));
    expect(onTogglePin).toHaveBeenCalledWith('ex-2', true);

    fireEvent.click(screen.getByTestId('exemplar-exclude-ex-2'));
    expect(onExclude).toHaveBeenCalledWith('ex-2');

    fireEvent.click(screen.getByTestId('exemplar-expand-ex-1'));
    expect(screen.getByTestId('exemplar-fulltext-ex-1').textContent).toContain('雨丝斜斜掠过屋檐');

    fireEvent.click(
      screen.getByRole('radio', { name: 'writingRulesStudio.exemplars.scene.daily_dialogue' }),
    );
    expect(screen.queryByTestId('exemplar-card-ex-1')).toBeNull();
    expect(screen.getByTestId('exemplar-card-ex-2')).toBeTruthy();

    fireEvent.click(screen.getByText(/excludedSectionTitle/));
    fireEvent.click(screen.getByTestId('exemplar-restore-ex-3'));
    expect(onRestore).toHaveBeenCalledWith('ex-3');
  });

  it('hides titles and body text when hiddenByTrack is true', () => {
    render(
      <StyleExemplarLibraryPanel
        mode="decon"
        bookTitle="秘密成人书名"
        hiddenByTrack
        exemplars={items}
        sourceProperNouns={[]}
        t={t}
      />,
    );
    expect(screen.getByTestId('style-exemplar-hidden-by-track')).toBeTruthy();
    expect(screen.queryByText('雨夜开篇')).toBeNull();
    expect(screen.queryByText('秘密成人书名')).toBeNull();
  });

  it('opens MaterialPassagePickerDialog and loads chapters/paragraphs', async () => {
    const loadSpy = vi.fn(async (req: { mode: string }) => {
      if (req.mode === 'material_chapters') {
        return {
          ok: true,
          chapters: [{ chapterIndex: 0, title: '第一章', charCount: 2000, paragraphCount: 2 }],
        };
      }
      return {
        ok: true,
        paragraphs: [
          { paraIndex: 0, charStart: 0, charEnd: 120, text: '甲'.repeat(120) },
          { paraIndex: 1, charStart: 120, charEnd: 240, text: '乙'.repeat(120) },
        ],
      };
    });
    const mutateSpy = vi.fn(async () => ({ ok: true }));
    const onPicked = vi.fn();
    (window as { closureDesktop?: unknown }).closureDesktop = {
      setting: { loadStyleExemplars: loadSpy, mutateStyleExemplars: mutateSpy },
    };

    render(
      <MaterialPassagePickerDialog
        open
        onClose={vi.fn()}
        target="project"
        projectPath="C:/proj"
        materialRef="global:mat-aaaaaaaaaaaa"
        onPicked={onPicked}
        t={t}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('picker-para-0')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('picker-para-0'));
    await waitFor(() => {
      expect((screen.getByTestId('picker-confirm-btn') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('picker-confirm-btn'));
    await waitFor(() => {
      expect(mutateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'pick_material_passage',
          paraStart: 0,
          paraEnd: 0,
        }),
      );
      expect(onPicked).toHaveBeenCalled();
    });
  });

  it('softens non-chapterTitle cards when abstractStyleMuted is true in FiveStageStyleSection', () => {
    const cfg = createDefaultWritingRulesConfig();
    cfg.styleConfirmed = true;
    render(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished
        abstractStyleMuted
        onChange={vi.fn()}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );
    expect(screen.getByTestId('five-stage-abstract-muted-notice')).toBeTruthy();
    const openingCard = document.querySelector('[data-stage-slot="opening"]');
    const titleCard = document.querySelector('[data-stage-slot="chapterTitle"]');
    expect(openingCard?.getAttribute('data-abstract-muted')).toBe('true');
    expect(titleCard?.getAttribute('data-abstract-muted')).toBeNull();
  });

  it('renders direct decon button in UnestablishedStyleBanner when onOpenDecon is provided', () => {
    const cfg = createDefaultWritingRulesConfig();
    cfg.styleConfirmed = false;
    const onOpenDecon = vi.fn();
    const { rerender } = render(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished={false}
        onOpenDecon={onOpenDecon}
        onChange={vi.fn()}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );

    const deconBtn = screen.getByTestId('unestablished-open-decon-btn');
    expect(deconBtn.textContent).toBe('writingRulesStudio.exemplars.unboundCta');
    fireEvent.click(deconBtn);
    expect(onOpenDecon).toHaveBeenCalledTimes(1);

    rerender(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished={false}
        onChange={vi.fn()}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );
    expect(screen.queryByTestId('unestablished-open-decon-btn')).toBeNull();
  });

  it('tracks active exemplar library reactively so styleEstablished avoids flashing unconfirmed state', () => {
    function Probe({ projectPath }: { projectPath: string }) {
      const hasActive = useHasActiveStyleExemplars(projectPath);
      const cfg = createDefaultWritingRulesConfig();
      cfg.styleConfirmed = false;
      return (
        <span data-testid="probe">
          {String(isWritingStyleEstablished(cfg, undefined, hasActive))}
        </span>
      );
    }
    const { rerender } = render(<Probe projectPath="C:/proj-p2" />);
    expect(screen.getByTestId('probe').textContent).toBe('false');

    act(() => {
      setCachedStyleExemplars('C:/proj-p2', {
        library: {
          schemaVersion: 1,
          enabled: true,
          muteAbstractStyleRules: true,
          densityTier: 'deep',
          ratingScope: 'general',
          exemplars: [items[0]!],
          sourceProperNouns: [],
          updatedAt: '2026-12-20T00:00:00.000Z',
        },
      });
    });
    rerender(<Probe projectPath="C:/proj-p2" />);
    expect(screen.getByTestId('probe').textContent).toBe('true');

    act(() => {
      setCachedStyleExemplars('C:/proj-p2', { library: null, hiddenByTrack: true });
    });
    rerender(<Probe projectPath="C:/proj-p2" />);
    expect(screen.getByTestId('probe').textContent).toBe('false');
  });

  it('MaterialPassagePickerDialog uses VirtualList while keeping listbox/option ARIA and range selection', async () => {
    const chapters = Array.from({ length: 65 }, (_, i) => ({
      chapterIndex: i,
      title: `Chapter ${i + 1}`,
      charCount: 1500,
      paragraphCount: 55,
    }));
    const paragraphs = Array.from({ length: 55 }, (_, i) => ({
      paraIndex: i,
      charStart: i * 120,
      charEnd: (i + 1) * 120,
      text: `Paragraph ${i + 1} `.repeat(10),
    }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      setting: {
        loadStyleExemplars: vi.fn(async (req: { mode: string }) => {
          if (req.mode === 'material_chapters') return { ok: true, chapters };
          if (req.mode === 'material_chapter_paragraphs') return { ok: true, paragraphs };
          return { ok: true };
        }),
        mutateStyleExemplars: vi.fn(async () => ({ ok: true })),
      },
    };
    render(
      <MaterialPassagePickerDialog
        open
        onClose={vi.fn()}
        target="project"
        projectPath="C:/proj"
        materialRef="global:mat-aaaaaaaaaaaa"
        onPicked={vi.fn()}
        t={t}
      />,
    );

    const listbox = await screen.findByRole('listbox');
    expect(listbox.getAttribute('aria-multiselectable')).toBe('true');
    const p1 = await screen.findByTestId('picker-para-1');
    const p3 = await screen.findByTestId('picker-para-3');
    expect(p1.getAttribute('role')).toBe('option');
    expect(p1.getAttribute('aria-selected')).toBe('false');

    fireEvent.click(p1);
    fireEvent.click(p3);
    expect(screen.getByTestId('picker-para-1').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('picker-para-2').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('picker-para-3').getAttribute('aria-selected')).toBe('true');
  });

  it('MaterialPassagePickerDialog localizes technical error codes and never leaks raw English keys', async () => {
    const loadSpy = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'material-not-found' })
      .mockResolvedValueOnce({ ok: false, error: 'unexpected-ipc-failure' });
    (window as { closureDesktop?: unknown }).closureDesktop = {
      setting: {
        loadStyleExemplars: loadSpy,
        mutateStyleExemplars: vi.fn(async () => ({ ok: true })),
      },
    };
    const first = render(
      <MaterialPassagePickerDialog
        open
        onClose={vi.fn()}
        target="project"
        projectPath="C:/proj"
        materialRef="global:mat-aaaaaaaaaaaa"
        onPicked={vi.fn()}
        t={t}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe(
        'writingRulesStudio.exemplars.errors.materialNotFound',
      );
      expect(screen.getByRole('status').textContent).not.toContain('material-not-found');
    });
    first.unmount();

    render(
      <MaterialPassagePickerDialog
        open
        onClose={vi.fn()}
        target="project"
        projectPath="C:/proj"
        materialRef="global:mat-aaaaaaaaaaaa"
        onPicked={vi.fn()}
        t={t}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe(
        'writingRulesStudio.exemplars.loadFailed',
      );
      expect(screen.getByRole('status').textContent).not.toContain('unexpected-ipc-failure');
    });
  });

  it('StyleExemplarDeconHost reloads exemplar pack when jobStatus transitions from running to done', async () => {
    const loadSpy = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, exemplarPack: null, hiddenByTrack: false })
      .mockResolvedValueOnce({
        ok: true,
        hiddenByTrack: false,
        exemplarPack: {
          version: 1,
          jobId: 'decon-1',
          materialRef: 'global:mat-1',
          bookTitle: 'Test Book',
          ratingScope: 'general',
          exemplars: items,
          sourceProperNouns: [],
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
      });
    (window as { closureDesktop?: unknown }).closureDesktop = {
      setting: {
        loadStyleExemplars: loadSpy,
        mutateStyleExemplars: vi.fn(async () => ({ ok: true })),
      },
    };
    const { rerender } = render(
      <StyleExemplarDeconHost
        jobId="decon-1"
        jobStatus="running"
        materialRef="global:mat-1"
        currentProjectName={null}
        isStyleOnly
        hasLegacyReport={false}
        legacyStyleBlock={<div data-testid="legacy-empty">empty</div>}
        t={t}
      />,
    );
    await waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('legacy-empty')).toBeTruthy();

    rerender(
      <StyleExemplarDeconHost
        jobId="decon-1"
        jobStatus="done"
        materialRef="global:mat-1"
        currentProjectName={null}
        isStyleOnly
        hasLegacyReport={false}
        legacyStyleBlock={<div data-testid="legacy-empty">empty</div>}
        t={t}
      />,
    );
    await waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('style-exemplar-library-decon')).toBeTruthy());
    expect(screen.queryByTestId('legacy-empty')).toBeNull();
  });

  it('renders craftNote on cards, collapsible prohibitions list, and updated custom budget limits', () => {
    const onChangeCustomBudget = vi.fn();
    render(
      <StyleExemplarLibraryPanel
        mode="project"
        bookTitle="参考名著"
        projectPath="C:/proj"
        enabled
        muteAbstractStyleRules
        densityTier="custom"
        exemplars={[
          {
            ...items[0]!,
            craftNote: '用短句与环境声响推进紧绷感',
          },
          items[1]!,
        ]}
        prohibitions={['避免连续三句心理直白解释', '避免无动作撑场的纯对白']}
        sourceProperNouns={[{ term: '青云宗', type: 'organization', frequency: 12 }]}
        onChangeCustomBudget={onChangeCustomBudget}
        t={t}
      />,
    );

    expect(screen.getByTestId('exemplar-craft-note-ex-1').textContent).toContain(
      '用短句与环境声响推进紧绷感',
    );
    expect(screen.queryByTestId('exemplar-craft-note-ex-2')).toBeNull();

    fireEvent.click(screen.getByText(/prohibitionsSectionTitle/));
    const list = screen.getByTestId('exemplar-prohibitions-list');
    expect(list.textContent).toContain('避免连续三句心理直白解释');
    expect(list.textContent).toContain('避免无动作撑场的纯对白');

    const totalInput = screen.getByDisplayValue('14500');
    fireEvent.change(totalInput, { target: { value: '20000' } });
    expect(onChangeCustomBudget).toHaveBeenCalledWith(
      expect.objectContaining({ totalCharBudget: 18000 }),
    );
  });
});
