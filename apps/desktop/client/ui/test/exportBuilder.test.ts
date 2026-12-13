import { describe, expect, it, vi } from 'vitest';
import {
  buildDocxPackage,
  buildMarkdownManuscript,
  buildPdfHtmlManuscript,
  buildPlainTextManuscript,
  exportFilename,
  markdownToSafeXhtml,
  sanitizeManuscriptBodyForExport,
  type ChapterManuscript,
} from '../src/shared/export/exportBuilder';

describe('exportBuilder', () => {
  const chapters: ChapterManuscript[] = [
    {
      title: '开篇',
      body: '# 开篇\n\n<p>第一段<strong>钩子</strong></p>\n\n![图](cover.png)\n\n**重点**',
    },
    {
      title: '第2章 转折',
      body: '<p>第二章正文</p>\n<p>无 HTML 残留</p>',
    },
  ];

  it('builds chaptered plain text without markdown or HTML tags', () => {
    const text = buildPlainTextManuscript(chapters);

    expect(text).toBe(
      [
        '第1章 开篇',
        '',
        '第一段钩子',
        '',
        '重点',
        '',
        '第2章 转折',
        '',
        '第二章正文',
        '',
        '无 HTML 残留',
      ].join('\n'),
    );
    expect(text).not.toContain('<p>');
    expect(text).not.toContain('![图]');
  });

  it('keeps markdown export chaptered and separated', () => {
    const markdown = buildMarkdownManuscript(chapters);
    expect(markdown).toContain('# 开篇\n\n<p>第一段');
    expect(markdown).not.toContain('# 开篇\n\n# 开篇');
    expect(buildMarkdownManuscript(chapters)).toContain('\n\n---\n\n# 第2章 转折');
  });

  it('builds a Word-openable docx package', () => {
    const bytes = buildDocxPackage(chapters);
    const raw = new TextDecoder().decode(bytes);

    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(raw).toContain('word/document.xml');
    expect(raw).toContain('第1章 开篇');
    expect(raw).toContain('第二章正文');
  });

  it('uses project name and current date for export filenames', () => {
    vi.setSystemTime(new Date('2026-07-09T12:00:00Z'));
    expect(exportFilename('我的:项目', 'txt')).toBe('我的-项目-2026-07-09.txt');
    // 命名单源（W2 R1/FS#7）：保留名 '-doc' 后缀、结尾点空格剔除、空名回退 'export'。
    expect(exportFilename('CON', 'md')).toBe('CON-doc-2026-07-09.md');
    expect(exportFilename('尾点... ', 'txt')).toBe('尾点-2026-07-09.txt');
    expect(exportFilename(undefined, 'md')).toBe('export-2026-07-09.md');
    vi.useRealTimers();
  });

  it('strips ADULT_ONLY, AUTHOR_ONLY, [ADULT_ONLY] blocks/lines, and HTML comments across MD/TXT/DOCX/EPUB3/PDF in public_only while preserving prose angle brackets', () => {
    const mixedChapter: ChapterManuscript = {
      id: 'ch-1',
      title: '第1章 雨夜来客',
      body: [
        '---',
        'order: 0',
        '---',
        '<!-- AUTHOR_ONLY -->',
        '作者内部提示：本章埋伏笔，绝不可公开导出。',
        '<!-- /AUTHOR_ONLY -->',
        '# 第1章 雨夜来客',
        '',
        '公开正文第一段：她听见<系统提示：觉醒成功>，并确认 a < b 且 c > d。<!-- 作者随手注释：润色节奏 -->',
        '',
        '<!-- ADULT_ONLY -->',
        '绝密成人块：HTML 注释包裹的 R18 描写。',
        '<!-- /ADULT_ONLY -->',
        '',
        '[ADULT_ONLY]',
        '绝密成人块：方括号成对包裹的 R18 段落。',
        '[/ADULT_ONLY]',
        '',
        '[ADULT_ONLY] 单行方括号标记的 R18 限制段落。',
        '',
        '## [ADULT_ONLY] 受限小节标题',
        '绝密成人块：受限标题下的子段落。',
        '',
        '## 公开后续小节',
        '公开正文收尾段。',
        '',
        '<!--',
        '多行普通作者注释：待补环境细节',
        '-->',
      ].join('\n'),
    };

    const md = buildMarkdownManuscript([mixedChapter], { exportScope: 'public_only' });
    const txt = buildPlainTextManuscript([mixedChapter], { exportScope: 'public_only' });
    const docx = new TextDecoder().decode(
      buildDocxPackage([mixedChapter], { exportScope: 'public_only' }),
    );
    const pdf = buildPdfHtmlManuscript({
      title: '测试作品',
      chapters: [mixedChapter],
      exportScope: 'public_only',
    });
    const xhtml = markdownToSafeXhtml(mixedChapter.body, '', { exportScope: 'public_only' });

    const forbidden = [
      '作者内部提示',
      'AUTHOR_ONLY',
      'ADULT_ONLY',
      '绝密成人块',
      '单行方括号标记',
      '受限小节标题',
      '作者随手注释',
      '多行普通作者注释',
      '<!--',
      '-->',
    ];

    for (const output of [md, txt, docx, pdf, xhtml]) {
      expect(output).toContain('公开正文第一段');
      expect(output).toContain('公开后续小节');
      expect(output).toContain('公开正文收尾段');
      for (const leak of forbidden) {
        expect(output).not.toContain(leak);
      }
    }

    // Literal angle-bracket novel prose must survive intact (raw in MD/TXT, XML-escaped in DOCX/PDF/XHTML).
    expect(md).toContain('<系统提示：觉醒成功>');
    expect(md).toContain('a < b 且 c > d');
    expect(txt).toContain('<系统提示：觉醒成功>');
    expect(txt).toContain('a < b 且 c > d');
    expect(docx).toContain('&lt;系统提示：觉醒成功&gt;');
    expect(pdf).toContain('&lt;系统提示：觉醒成功&gt;');
    expect(xhtml).toContain('&lt;系统提示：觉醒成功&gt;');

    // Default scope (omitted) is Fail-Closed (equivalent to public_only).
    expect(buildMarkdownManuscript([mixedChapter])).not.toContain('绝密成人块');
    expect(buildMarkdownManuscript([mixedChapter])).not.toContain('作者随手注释');

    // Unclosed <!-- ADULT_ONLY --> is Fail-Closed to EOF in public_only.
    expect(
      sanitizeManuscriptBodyForExport(
        '公开段。\n\n<!-- ADULT_ONLY -->\n未闭合的 R18 泄露段',
        'public_only',
      ),
    ).toBe('公开段。');

    // full_archive contract: preserves restricted adult blocks while still stripping AUTHOR_ONLY and HTML comments.
    const fullMd = buildMarkdownManuscript([mixedChapter], { exportScope: 'full_archive' });
    const fullTxt = buildPlainTextManuscript([mixedChapter], { exportScope: 'full_archive' });
    const fullPdf = buildPdfHtmlManuscript({
      title: '测试作品',
      chapters: [mixedChapter],
      exportScope: 'full_archive',
    });
    const fullDocx = new TextDecoder().decode(
      buildDocxPackage([mixedChapter], { exportScope: 'full_archive' }),
    );
    for (const output of [fullMd, fullTxt, fullPdf, fullDocx]) {
      expect(output).toContain('公开正文第一段');
      expect(output).toContain('HTML 注释包裹的 R18 描写');
      expect(output).toContain('方括号成对包裹的 R18 段落');
      expect(output).toContain('受限标题下的子段落');
      expect(output).not.toContain('作者内部提示');
      expect(output).not.toContain('AUTHOR_ONLY');
      expect(output).not.toContain('作者随手注释');
      expect(output).not.toContain('多行普通作者注释');
      expect(output).not.toContain('<!--');
    }
  });

  it('Round 24 Micro P1-2: strips inline XML <adult_only>/<author_only> spans (before htmlToPlain) and Fail-Closed truncates unclosed XML & bracket blocks to EOF', () => {
    const xmlChapter: ChapterManuscript = {
      id: 'ch-xml',
      title: '第3章 密室余波',
      body: [
        '公开前文：她听见<系统提示：同步完成>。',
        '',
        '<adult_only>内联XML成人密文-ADULT1</adult_only>',
        '',
        '<adult_only track="r18" data-note="x">带属性XML成人密文-ADULT2</adult_only>',
        '',
        '<author_only note="plot">内联XML作者密文-AUTHOR1</author_only>',
        '',
        '公开中段：风雪未停。',
        '',
        '< author_only >带空白XML作者密文-AUTHOR2</ author_only >',
        '',
        '公开尾段。',
      ].join('\n'),
    };

    const md = buildMarkdownManuscript([xmlChapter], { exportScope: 'public_only' });
    const txt = buildPlainTextManuscript([xmlChapter], { exportScope: 'public_only' });
    const docx = new TextDecoder().decode(
      buildDocxPackage([xmlChapter], { exportScope: 'public_only' }),
    );
    const pdf = buildPdfHtmlManuscript({
      title: '测试书',
      chapters: [xmlChapter],
      exportScope: 'public_only',
    });
    const xhtml = markdownToSafeXhtml(xmlChapter.body, '', { exportScope: 'public_only' });

    for (const out of [md, txt, docx, pdf, xhtml]) {
      expect(out).toContain('公开前文');
      expect(out).toContain('公开中段');
      expect(out).toContain('公开尾段');
      expect(out).not.toContain('ADULT1');
      expect(out).not.toContain('ADULT2');
      expect(out).not.toContain('AUTHOR1');
      expect(out).not.toContain('AUTHOR2');
      expect(out).not.toContain('adult_only');
      expect(out).not.toContain('author_only');
    }

    // full_archive keeps adult prose while still stripping <author_only>
    const fullTxt = buildPlainTextManuscript([xmlChapter], { exportScope: 'full_archive' });
    expect(fullTxt).toContain('ADULT1');
    expect(fullTxt).toContain('ADULT2');
    expect(fullTxt).not.toContain('AUTHOR1');
    expect(fullTxt).not.toContain('AUTHOR2');

    // Unclosed <adult_only> and <author_only> Fail-Closed truncate to EOF
    expect(
      sanitizeManuscriptBodyForExport(
        '公开段。\n\n<adult_only track="r18">\n未闭合XML成人段1\n\n跨空行泄露段2',
        'public_only',
      ),
    ).toBe('公开段。');
    expect(
      sanitizeManuscriptBodyForExport(
        '公开段。\n\n<author_only>\n未闭合XML作者段1\n\n跨空行泄露段2',
        'full_archive',
      ),
    ).toBe('公开段。');

    // Unclosed [ADULT_ONLY] and [AUTHOR_ONLY] bracket blocks (with optional whitespace) Fail-Closed truncate to EOF
    expect(
      sanitizeManuscriptBodyForExport(
        '公开段。\n\n[ADULT_ONLY]\n未闭合方括号成人段1\n\n跨空行泄露段2',
        'public_only',
      ),
    ).toBe('公开段。');
    expect(
      sanitizeManuscriptBodyForExport(
        '公开段。\n\n[ ADULT_ONLY ]\n带空白未闭合方括号成人段1\n\n跨空行泄露段2',
        'public_only',
      ),
    ).toBe('公开段。');
    expect(
      sanitizeManuscriptBodyForExport(
        '公开段。\n\n[AUTHOR_ONLY]\n未闭合方括号作者段1\n\n跨空行泄露段2',
        'full_archive',
      ),
    ).toBe('公开段。');
    expect(
      sanitizeManuscriptBodyForExport(
        '公开段。\n\n[ AUTHOR_ONLY ]\n带空白未闭合方括号作者段1\n\n跨空行泄露段2',
        'public_only',
      ),
    ).toBe('公开段。');
  });
});
