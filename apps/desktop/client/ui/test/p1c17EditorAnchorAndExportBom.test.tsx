// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { locateSelection } from '@closure/shared-contracts';
import {
  MarkdownEditor,
  resolveMarkdownSelectionAnchor,
} from '../src/features/editor/file-editor/MarkdownEditor';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import type { FileTab } from '../src/shared/store/fileTabsSlice';
import type { SelectionAttachment } from '../src/shared/types/attachment';
import {
  buildDocxPackage,
  buildMarkdownManuscript,
  buildPdfHtmlManuscript,
  buildPlainTextManuscript,
  markdownToSafeXhtml,
  prepareChapterBodyForExport,
  resolveChapterEntries,
  sanitizeManuscriptBodyForExport,
  type ChapterManuscript,
} from '../src/shared/export/exportBuilder';
import {
  FRONTMATTER_BLOCK_RE,
  inspectSnapshotChapter,
} from '../src/shared/export/exportTrackFilter';

const LONG_FRONTMATTER = [
  '---',
  'order: 12',
  'title: 第十二章 绝密元信息头',
  'summary: 这是一段非常长的YAML前置元信息摘要，用于模拟真实章节头部字段，绝不能在选区锚点prefix或suffix中泄漏。',
  'distribution_mode: public_platform',
  'pov_character: 林澈',
  'tags:',
  '  - 悬疑',
  '  - 都市',
  '  - 雨夜',
  '---',
  '',
].join('\n');

const MARKER_1 = '<!-- mat-chapter index=1 title="雨夜来客" method=regex confidence=high -->';
const MARKER_2 = '<!-- mat-chapter index=2 title="钟楼回声" method=regex confidence=high -->';

function makeFileTab(content: string, path = '/demo/chapters/ch12.md'): FileTab {
  return {
    id: 'tab-ch12',
    path,
    name: 'ch12.md',
    content,
    savedContent: content,
    kind: 'text',
  };
}

async function selectParagraphText(paragraph: Element, startOffset: number, endOffset: number) {
  const pm = paragraph.closest('.ProseMirror') as HTMLElement | null;
  expect(pm).toBeTruthy();
  const textNode = paragraph.firstChild;
  expect(textNode).toBeTruthy();
  await act(async () => {
    pm!.focus();
    const domSel = window.getSelection()!;
    domSel.removeAllRanges();
    const range = document.createRange();
    range.setStart(textNode!, startOffset);
    range.setEnd(textNode!, endOffset);
    domSel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise((r) => setTimeout(r, 40));
  });
}

describe('Round 21 Micro P1-4 — MarkdownEditor + TiptapEditor selection anchor accuracy', () => {
  const initialState = useAppStore.getState();

  beforeEach(() => {
    cleanup();
    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    if (typeof Range !== 'undefined') {
      Range.prototype.getClientRects = () =>
        [
          { top: 10, left: 10, right: 110, bottom: 28, width: 100, height: 18, x: 10, y: 10 },
        ] as unknown as DOMRectList;
      Range.prototype.getBoundingClientRect = () =>
        ({
          top: 10,
          left: 10,
          right: 110,
          bottom: 28,
          width: 100,
          height: 18,
          x: 10,
          y: 10,
          toJSON: () => ({}),
        }) as DOMRect;
    }
    useAppStore.setState(initialState, true);
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      fs: { writeFile: vi.fn(async () => true) },
      models: {},
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      pendingAttachments: [],
      openFiles: [],
      currentProject: {
        path: '/demo',
        name: '测试作品',
        type: 'novel',
        projectId: '00001',
      } as never,
      sendAgentMessage: vi.fn(async () => undefined) as never,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('extracts prose-only prefix/suffix and post-frontmatter rangeHint when selecting at the start of a chapter with long YAML frontmatter and mat-chapter markers', async () => {
    const fullContent = [
      LONG_FRONTMATTER,
      MARKER_1,
      '',
      '雨夜来客站在灯影里，雨水顺着檐角滑落。',
      '',
      '她推开铁门，看见熟悉的身影。',
      '',
      MARKER_2,
      '',
      '钟楼敲响十二下，雾气沿着石阶蔓延。',
      '',
      '她推开铁门，看见熟悉的身影。',
      '',
      '最后一段收束全章余韵。',
    ].join('\n');

    const tab = makeFileTab(fullContent);
    useAppStore.setState({ openFiles: [tab] });

    const { container } = render(<MarkdownEditor file={tab} hideOutline />);
    const paragraphs = container.querySelectorAll('.ProseMirror p');
    expect(paragraphs.length).toBeGreaterThanOrEqual(5);

    // 1. Select the very first prose phrase ("雨夜来客") where old PM offset (1..5) sliced straight into YAML `---`
    const firstP = paragraphs[0]!;
    expect(firstP.textContent).toContain('雨夜来客');
    await selectParagraphText(firstP, 0, 4);

    fireEvent.contextMenu(container.querySelector('.tiptap-wrapper')!, {
      clientX: 20,
      clientY: 20,
    });
    const attachMenu = await screen.findByRole('menuitem', {
      name: translate('zh-CN', 'editor.addToAgent'),
    });
    await act(async () => {
      fireEvent.click(attachMenu);
    });

    const attachments1 = useAppStore.getState().pendingAttachments;
    expect(attachments1).toHaveLength(1);
    const att1 = attachments1[0] as SelectionAttachment;
    expect(att1.type).toBe('selection');
    expect(att1.anchor.quote).toBe('雨夜来客');
    expect(att1.anchor.prefix).toBe('');
    expect(att1.anchor.prefix).not.toContain('---');
    expect(att1.anchor.prefix).not.toContain('order:');
    expect(att1.anchor.prefix).not.toContain('绝密元信息');
    expect(att1.anchor.prefix).not.toContain('mat-chapter');
    expect(att1.anchor.suffix).toContain('站在灯影里');
    expect(att1.anchor.suffix).not.toContain('---');
    expect(att1.anchor.suffix).not.toContain('mat-chapter');
    expect(att1.anchor.rangeHint.from).toBeGreaterThanOrEqual(LONG_FRONTMATTER.length);
    // Must skip MARKER_1 (which also contains "雨夜来客") and land on the real prose!
    expect(fullContent.slice(att1.anchor.rangeHint.from, att1.anchor.rangeHint.to)).toBe(
      '雨夜来客',
    );
    expect(att1.anchor.rangeHint.from).toBeGreaterThan(
      fullContent.indexOf(MARKER_1) + MARKER_1.length,
    );

    // 2. Select the SECOND duplicate sentence ("她推开铁门，看见熟悉的身影。") after MARKER_2
    //    and trigger 'rewrite' without generateText bridge (fallback to onSelectionAction)
    const dupText = '她推开铁门，看见熟悉的身影。';
    const fourthP = paragraphs[3]!;
    expect(fourthP.textContent).toBe(dupText);
    await selectParagraphText(fourthP, 0, dupText.length);

    fireEvent.contextMenu(container.querySelector('.tiptap-wrapper')!, {
      clientX: 24,
      clientY: 24,
    });
    const rewriteMenu = await screen.findByRole('menuitem', {
      name: translate('zh-CN', 'editor.aiRewrite'),
    });
    await act(async () => {
      fireEvent.click(rewriteMenu);
    });

    const attachments2 = useAppStore.getState().pendingAttachments;
    expect(attachments2).toHaveLength(2);
    const att2 = attachments2[1] as SelectionAttachment;
    expect(att2.anchor.quote).toBe(dupText);
    expect(att2.anchor.prefix).toContain('钟楼敲响十二下');
    expect(att2.anchor.prefix).not.toContain('---');
    expect(att2.anchor.prefix).not.toContain('绝密元信息');
    expect(att2.anchor.prefix).not.toContain('mat-chapter');
    expect(att2.anchor.suffix).toContain('最后一段收束全章余韵');
    expect(att2.anchor.suffix).not.toContain('---');
    expect(att2.anchor.suffix).not.toContain('mat-chapter');

    const firstDupOffset = fullContent.indexOf(dupText);
    const secondDupOffset = fullContent.indexOf(dupText, firstDupOffset + 1);
    expect(att2.anchor.rangeHint).toEqual({
      from: secondDupOffset,
      to: secondDupOffset + dupText.length,
    });
    expect(fullContent.slice(att2.anchor.rangeHint.from, att2.anchor.rangeHint.to)).toBe(dupText);

    // Downstream locateSelection must uniquely disambiguate the SECOND occurrence using this anchor
    const located = locateSelection(fullContent, att2.anchor);
    expect(located).toEqual({
      status: 'unique',
      from: secondDupOffset,
      to: secondDupOffset + dupText.length,
    });
  });

  it('passes real prose prefix/suffix/bodyRange on inline-AI error fallback send-to-chat button', async () => {
    (window.closureDesktop as unknown as { models: Record<string, unknown> }).models.generateText =
      vi.fn().mockRejectedValueOnce(new Error('upstream-unavailable'));

    const onSelectionAction = vi.fn();
    const { container } = render(
      <TiptapEditor
        content={'第一段前文背景。\n\n目标改写句子。\n\n第三段后续情节。'}
        editable
        format="markdown"
        bubbleMenu
        onSelectionAction={onSelectionAction}
      />,
    );

    const paragraphs = container.querySelectorAll('.ProseMirror p');
    expect(paragraphs.length).toBe(3);
    await selectParagraphText(paragraphs[1]!, 0, '目标改写句子。'.length);

    fireEvent.contextMenu(container.querySelector('.tiptap-wrapper')!, {
      clientX: 16,
      clientY: 16,
    });
    const polishMenu = await screen.findByRole('menuitem', {
      name: translate('zh-CN', 'editor.aiPolish'),
    });
    await act(async () => {
      fireEvent.click(polishMenu);
    });

    const sendToChatBtn = await screen.findByTestId('inline-ai-send-chat-btn');
    await act(async () => {
      fireEvent.click(sendToChatBtn);
    });

    await waitFor(() => expect(onSelectionAction).toHaveBeenCalledTimes(1));
    const [mode, payload] = onSelectionAction.mock.calls[0]!;
    expect(mode).toBe('polish');
    expect(payload.text).toBe('目标改写句子。');
    expect(payload.prefix).toContain('第一段前文背景。');
    expect(payload.suffix).toContain('第三段后续情节。');
    expect(payload.bodyRange).toEqual({
      from: '第一段前文背景。\n\n'.length,
      to: '第一段前文背景。\n\n'.length + '目标改写句子。'.length,
    });
  });

  it('resolveMarkdownSelectionAnchor handles BOM+CRLF frontmatter, legacy SelectionInfo without prefix/suffix, and formatted prose fallback without touching frontmatter', () => {
    const crlfFm = '\uFEFF---\r\norder: 3\r\nsummary: 很长的CRLF元数据字段\r\n---\r\n';
    const crlfFull = `${crlfFm}\r\n第一段结尾。\r\n\r\n第二段开头，包含**加粗词**与尾句。\r\n`;

    // Multi-paragraph LF selection matched against CRLF disk content
    const multiAnchor = resolveMarkdownSelectionAnchor(crlfFull, {
      text: '第一段结尾。\n\n第二段开头',
      from: 1,
      to: 16,
      prefix: '',
      suffix: '，包含加粗词与尾句。',
      bodyRange: { from: 0, to: 14 },
    });
    expect(multiAnchor.prefix).toBe('');
    expect(multiAnchor.suffix).toBe('，包含加粗词与尾句。');
    expect(multiAnchor.rangeHint.from).toBeGreaterThanOrEqual(crlfFm.length);
    expect(crlfFull.slice(multiAnchor.rangeHint.from, multiAnchor.rangeHint.to)).toBe(
      '第一段结尾。\r\n\r\n第二段开头',
    );

    // Legacy caller passing only { text, from, to } without prefix/suffix/bodyRange
    const legacyAnchor = resolveMarkdownSelectionAnchor(crlfFull, {
      text: '第一段结尾。',
      from: 1,
      to: 7,
    });
    expect(legacyAnchor.prefix).not.toContain('order:');
    expect(legacyAnchor.prefix).not.toContain('---');
    expect(legacyAnchor.suffix).toContain('第二段开头');
    expect(legacyAnchor.rangeHint.from).toBeGreaterThanOrEqual(crlfFm.length);
    expect(crlfFull.slice(legacyAnchor.rangeHint.from, legacyAnchor.rangeHint.to)).toBe(
      '第一段结尾。',
    );

    // Inline markdown stripped by ProseMirror ("包含加粗词与尾句。" vs "包含**加粗词**与尾句。")
    const formattedAnchor = resolveMarkdownSelectionAnchor(crlfFull, {
      text: '包含加粗词与尾句。',
      from: 14,
      to: 23,
      prefix: '第一段结尾。\n\n第二段开头，',
      suffix: '',
      bodyRange: { from: 15, to: 24 },
    });
    expect(formattedAnchor.prefix).toBe('第一段结尾。\n\n第二段开头，');
    expect(formattedAnchor.prefix).not.toContain('---');
    expect(formattedAnchor.rangeHint.from).toBeGreaterThanOrEqual(crlfFm.length);
    expect(formattedAnchor.rangeHint.to).toBeGreaterThanOrEqual(formattedAnchor.rangeHint.from);
  });

  it('R1 P1-5: zero-width caret at leading or mid-document mat-chapter marker boundary never produces inverted rangeHint (from > to)', () => {
    const fm = '---\norder: 1\n---\n';
    const fullWithMarkers = `${fm}${MARKER_1}\n第一段。\n${MARKER_2}\n第二段。`;

    // Collapsed caret at cleanBody offset 0 (right on leading MARKER_1 boundary)
    const leadingCaret = resolveMarkdownSelectionAnchor(fullWithMarkers, {
      text: '',
      from: 1,
      to: 1,
      prefix: '',
      suffix: '第一段。',
      bodyRange: { from: 0, to: 0 },
    });
    expect(leadingCaret.rangeHint.from).toBe(leadingCaret.rangeHint.to);
    expect(leadingCaret.rangeHint.from).toBe(fm.length + MARKER_1.length + 1);
    expect(fullWithMarkers.slice(leadingCaret.rangeHint.from)).toBe(
      `第一段。\n${MARKER_2}\n第二段。`,
    );

    // Collapsed caret right at mid-document MARKER_2 boundary (cleanBody offset = '第一段。\n'.length)
    const midCleanOffset = '第一段。\n'.length;
    const midCaret = resolveMarkdownSelectionAnchor(fullWithMarkers, {
      text: '',
      from: 6,
      to: 6,
      prefix: '第一段。\n',
      suffix: '第二段。',
      bodyRange: { from: midCleanOffset, to: midCleanOffset },
    });
    expect(midCaret.rangeHint.from).toBe(midCaret.rangeHint.to);
    expect(midCaret.rangeHint.from).toBe(fullWithMarkers.indexOf('第二段。'));

    // Non-empty selection ending right before MARKER_2 still excludes MARKER_2 and satisfies from < to
    const beforeMarker = resolveMarkdownSelectionAnchor(fullWithMarkers, {
      text: '第一段。\n',
      from: 1,
      to: 6,
      prefix: '',
      suffix: '第二段。',
      bodyRange: { from: 0, to: midCleanOffset },
    });
    expect(beforeMarker.rangeHint.from).toBeLessThan(beforeMarker.rangeHint.to);
    expect(fullWithMarkers.slice(beforeMarker.rangeHint.from, beforeMarker.rangeHint.to)).toBe(
      '第一段。\n',
    );
  });
});

describe('Round 21 Micro P2-2 — UTF-8 BOM frontmatter stripping & dual-track filtering', () => {
  it('strips UTF-8 BOM + YAML frontmatter cleanly across prepareChapterBodyForExport and all manuscript export formats', () => {
    const bomPublicChapter: ChapterManuscript = {
      id: 'ch-bom-pub',
      title: '雪夜密谈',
      body: [
        '\uFEFF---',
        'order: 5',
        'display_number: "3.5"',
        'chapter_kind: interlude_bonus',
        'distribution_mode: public_platform',
        '---',
        '# 第3.5章 雪夜密谈',
        '',
        '公开正文段落：火炉噼啪作响。',
        '',
        '<!-- ADULT_ONLY -->',
        '受限成人段落：不可出现在公开导出中。',
        '<!-- /ADULT_ONLY -->',
        '',
        '<!-- AUTHOR_ONLY -->',
        '作者内部批注：不可导出。',
        '<!-- /AUTHOR_ONLY -->',
      ].join('\n'),
    };
    const bomInternalChapter: ChapterManuscript = {
      ...bomPublicChapter,
      id: 'ch-bom-1',
      body: bomPublicChapter.body.replace(
        'distribution_mode: public_platform',
        'distribution_mode: internal_unlocked',
      ),
    };

    const entries = resolveChapterEntries([bomInternalChapter]);
    expect(entries[0]?.displayNumber).toBe('3.5');
    expect(entries[0]?.hasExplicitNumberingHint).toBe(true);

    // Public BOM chapter strips BOM/frontmatter + inline restricted blocks in public_only
    const preparedPublic = prepareChapterBodyForExport(
      bomPublicChapter.body,
      bomPublicChapter.title,
      'public_only',
    );
    expect(preparedPublic).toBe('公开正文段落：火炉噼啪作响。');
    expect(preparedPublic).not.toContain('\uFEFF');
    expect(preparedPublic).not.toContain('---');
    expect(preparedPublic).not.toContain('distribution_mode');
    expect(preparedPublic).not.toContain('受限成人段落');
    expect(preparedPublic).not.toContain('作者内部批注');

    // Round 29 Micro P1-3: whole-chapter internal_unlocked frontmatter is suppressed in public_only, preserved in full_archive
    expect(
      prepareChapterBodyForExport(bomInternalChapter.body, bomInternalChapter.title, 'public_only'),
    ).toBe('');
    const preparedFull = prepareChapterBodyForExport(
      bomInternalChapter.body,
      bomInternalChapter.title,
      'full_archive',
    );
    expect(preparedFull).toContain('公开正文段落：火炉噼啪作响。');
    expect(preparedFull).toContain('受限成人段落：不可出现在公开导出中。');
    expect(preparedFull).not.toContain('\uFEFF');
    expect(preparedFull).not.toContain('distribution_mode');
    expect(preparedFull).not.toContain('作者内部批注');

    const md = buildMarkdownManuscript([bomPublicChapter], { exportScope: 'public_only' });
    const txt = buildPlainTextManuscript([bomPublicChapter], { exportScope: 'public_only' });
    const docx = new TextDecoder().decode(
      buildDocxPackage([bomPublicChapter], { exportScope: 'public_only' }),
    );
    const pdf = buildPdfHtmlManuscript({
      title: '测试书',
      chapters: [bomPublicChapter],
      exportScope: 'public_only',
    });
    const xhtml = markdownToSafeXhtml(bomPublicChapter.body, '', { exportScope: 'public_only' });

    for (const out of [md, txt, docx, pdf, xhtml]) {
      expect(out).toContain('公开正文段落：火炉噼啪作响。');
      expect(out).not.toContain('\uFEFF');
      expect(out).not.toContain('order: 5');
      expect(out).not.toContain('distribution_mode');
      expect(out).not.toContain('受限成人段落');
      expect(out).not.toContain('作者内部批注');
    }

    // BOM directly before an [ADULT_ONLY] heading in sanitizeManuscriptBodyForExport must still strip the whole section
    const bomHeadingSanitized = sanitizeManuscriptBodyForExport(
      '\uFEFF## [ADULT_ONLY] 隐藏小节\n\n隐藏R18段落。\n\n## 公开小节\n公开收尾。',
      'public_only',
    );
    expect(bomHeadingSanitized).toBe('## 公开小节\n公开收尾。');

    // BOM without frontmatter still strips BOM and duplicate leading heading
    expect(
      prepareChapterBodyForExport('\uFEFF# 雪夜密谈\n\n纯正文。', '雪夜密谈', 'public_only'),
    ).toBe('纯正文。');
  });

  it('exportTrackFilter matches UTF-8 BOM frontmatter and classifies internal_unlocked and R18 chapters accurately', () => {
    const bomInternalLf =
      '\uFEFF---\norder: 1\ndistribution_mode: internal_unlocked\ndisplay_number: "12.5"\nchapter_kind: interlude_bonus\n---\n\n内部解锁正文。';
    const bomInternalCrlf =
      '\uFEFF---\r\norder: 2\r\ndistributionMode: "internal_unlocked"\r\n---\r\n\r\nCRLF内部解锁正文。';
    const bomRatingAdult = '\uFEFF---\norder: 3\nrating_scope: adult_only\n---\n\n成人作用域正文。';
    const bomAdultFlag = '\uFEFF---\norder: 4\nadult_only: true\n---\n\n成人标记正文。';
    const bomContentR18 = '\uFEFF---\norder: 5\ncontent_rating: r18\n---\n\nR18内容分级正文。';
    const bomPublic =
      '\uFEFF---\norder: 6\ndistribution_mode: public_platform\ndisplay_number: "6"\n---\n\n公开正文。';

    expect(FRONTMATTER_BLOCK_RE.test(bomInternalLf)).toBe(true);
    expect(FRONTMATTER_BLOCK_RE.test(bomInternalCrlf)).toBe(true);
    expect(bomInternalLf.replace(FRONTMATTER_BLOCK_RE, '').trim()).toBe('内部解锁正文。');

    const emptyHints = new Map();
    const resLf = inspectSnapshotChapter(
      { id: 'ch-1', title: '番外', body: bomInternalLf },
      emptyHints,
      {},
    );
    expect(resLf.isInternalUnlocked).toBe(true);
    expect(resLf.displayNumber).toBe('12.5');
    expect(resLf.chapterKind).toBe('interlude_bonus');

    expect(
      inspectSnapshotChapter({ id: 'ch-2', title: '章2', body: bomInternalCrlf }, emptyHints, {})
        .isInternalUnlocked,
    ).toBe(true);
    expect(
      inspectSnapshotChapter({ id: 'ch-3', title: '章3', body: bomRatingAdult }, emptyHints, {})
        .isInternalUnlocked,
    ).toBe(true);
    expect(
      inspectSnapshotChapter({ id: 'ch-4', title: '章4', body: bomAdultFlag }, emptyHints, {})
        .isInternalUnlocked,
    ).toBe(true);
    expect(
      inspectSnapshotChapter({ id: 'ch-5', title: '章5', body: bomContentR18 }, emptyHints, {})
        .isInternalUnlocked,
    ).toBe(true);

    const resPublic = inspectSnapshotChapter(
      { id: 'ch-6', title: '章6', body: bomPublic },
      emptyHints,
      {},
    );
    expect(resPublic.isInternalUnlocked).toBe(false);
    expect(resPublic.displayNumber).toBe('6');

    // R1 NIT-3 + Round 29 Micro P1-3: closing delimiter with trailing spaces/tabs (LF & CRLF + BOM)
    const bomTrailingSpacesPublic =
      '\uFEFF---\norder: 6\ndistribution_mode: public_platform\n---   \t\n\n公开尾随空格正文。';
    const bomTrailingSpacesLf =
      '\uFEFF---\norder: 7\ndistribution_mode: internal_unlocked\ndisplay_number: "7.5"\n---   \t\n\n尾随空格闭合正文。';
    const bomTrailingSpacesCrlf =
      '\uFEFF---\r\norder: 8\r\nrating_scope: adult_only\r\n--- \t \r\n\r\nCRLF尾随空格正文。';
    expect(FRONTMATTER_BLOCK_RE.test(bomTrailingSpacesPublic)).toBe(true);
    expect(FRONTMATTER_BLOCK_RE.test(bomTrailingSpacesLf)).toBe(true);
    expect(FRONTMATTER_BLOCK_RE.test(bomTrailingSpacesCrlf)).toBe(true);
    expect(prepareChapterBodyForExport(bomTrailingSpacesPublic, '章6', 'public_only')).toBe(
      '公开尾随空格正文。',
    );
    expect(prepareChapterBodyForExport(bomTrailingSpacesLf, '章7', 'public_only')).toBe('');
    expect(prepareChapterBodyForExport(bomTrailingSpacesCrlf, '章8', 'public_only')).toBe('');
    expect(prepareChapterBodyForExport(bomTrailingSpacesLf, '章7', 'full_archive')).toBe(
      '尾随空格闭合正文。',
    );
    expect(prepareChapterBodyForExport(bomTrailingSpacesCrlf, '章8', 'full_archive')).toBe(
      'CRLF尾随空格正文。',
    );
    const resTrailLf = inspectSnapshotChapter(
      { id: 'ch-7', title: '章7', body: bomTrailingSpacesLf },
      emptyHints,
      {},
    );
    expect(resTrailLf.isInternalUnlocked).toBe(true);
    expect(resTrailLf.displayNumber).toBe('7.5');
    expect(
      inspectSnapshotChapter(
        { id: 'ch-8', title: '章8', body: bomTrailingSpacesCrlf },
        emptyHints,
        {},
      ).isInternalUnlocked,
    ).toBe(true);
  });
});
