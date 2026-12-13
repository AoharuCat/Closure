// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  htmlToMarkdown,
  isMarkdownRoundTripLossy,
  markdownToHtml,
  normalizeCjkEmphasisForDisplay,
  renderAgentMessageMarkdown,
  renderMarkdown,
} from '../src/shared/utils/markdown';

describe('chat markdown CJK bold fix & beautification', () => {
  describe('real operator screenshot cases — zero raw ** leakage', () => {
    it('renders CJK corner-bracket bold adjacent to Chinese characters (screenshot 1)', () => {
      const md = '咱们这本书既然立下了**「反讨好与有限理性」**的硬骨头';
      const html = renderAgentMessageMarkdown(md);
      expect(html).toContain('<strong>「反讨好与有限理性」</strong>');
      expect(html).not.toContain('**');
    });

    it('renders CJK corner-bracket bold followed by em-dash (screenshot 2)', () => {
      const md = '主角手握**「TFR 玩家先知情报差 + 极限猫科战术生理」**——知道哪家...';
      const html = renderAgentMessageMarkdown(md);
      expect(html).toContain(
        '<strong>「TFR 玩家先知情报差 + 极限猫科战术生理」</strong>——知道哪家...',
      );
      expect(html).not.toContain('**');
    });

    it('trims trailing inner space and renders bold ending with ASCII paren before CJK (screenshot 3)', () => {
      const md = '疫情扩散、**沙特内战 (Saudi Civil War) **砸穿石油市场';
      const html = renderAgentMessageMarkdown(md);
      expect(html).toContain('疫情扩散、<strong>沙特内战 (Saudi Civil War)</strong>砸穿石油市场');
      expect(html).not.toContain('**');
    });

    it('trims trailing inner space and renders bold adjacent to CJK on both sides (screenshot 4)', () => {
      const md = '若北美极端加速派**原子瓦芬师 (Atomwaffen Division) **统一美国';
      const html = renderAgentMessageMarkdown(md);
      expect(html).toContain(
        '若北美极端加速派<strong>原子瓦芬师 (Atomwaffen Division)</strong>统一美国',
      );
      expect(html).not.toContain('**');
    });

    it('handles additional CJK/punctuation pairs, leading spaces, nested inline formatting, and renderMarkdown', () => {
      const md = [
        '《X》** 标题 **与**（说明）**及**【标签】**和**50%**的提升。',
        '融合**「`config.json` 与 *斜体* 路径」**说明，以及**「[参考](https://example.com)」**链接。',
        '保留文字***「三重强调」***效果。',
      ].join('\n');

      const chatHtml = renderAgentMessageMarkdown(md);
      expect(chatHtml).toContain(
        '《X》<strong>标题</strong>与<strong>（说明）</strong>及<strong>【标签】</strong>和<strong>50%</strong>的提升。',
      );
      expect(chatHtml).toContain(
        '<strong>「<code>config.json</code> 与 <em>斜体</em> 路径」</strong>说明',
      );
      expect(chatHtml).toContain('<strong>「<a href="https://example.com">参考</a>」</strong>链接');
      expect(chatHtml).toContain('<em><strong>「三重强调」</strong></em>效果');
      expect(chatHtml).not.toContain('**');

      const genericHtml = renderMarkdown('咱们这本书既然立下了**「反讨好与有限理性」**的硬骨头');
      expect(genericHtml).toContain('<strong>「反讨好与有限理性」</strong>');
      expect(genericHtml).not.toContain('**');
    });
  });

  describe('code protection, streaming safety & XSS sanitization', () => {
    it('preserves **「字面量」** verbatim inside fenced code blocks and inline code spans', () => {
      const md = [
        '行内代码 `**「字面量」**` 和 `** 含空格 **` 原样保留。',
        '',
        '```md',
        '咱们这本书既然立下了**「反讨好与有限理性」**的硬骨头',
        '疫情扩散、**沙特内战 (Saudi Civil War) **砸穿石油市场',
        '```',
        '',
        '~~~text',
        '** 围栏保留 **',
        '~~~',
      ].join('\n');

      const normalized = normalizeCjkEmphasisForDisplay(md);
      expect(normalized).toContain('`**「字面量」**`');
      expect(normalized).toContain('`** 含空格 **`');
      expect(normalized).toContain('疫情扩散、**沙特内战 (Saudi Civil War) **砸穿石油市场');
      expect(normalized).toContain('** 围栏保留 **');

      const html = renderAgentMessageMarkdown(md);
      expect(html).toContain('<code>**「字面量」**</code>');
      expect(html).toContain('<code>** 含空格 **</code>');
      expect(html).toContain('**「反讨好与有限理性」**');
      expect(html).toContain('**沙特内战 (Saudi Civil War) **');
      expect(html).toContain('** 围栏保留 **');
    });

    it('preserves unclosed streaming fenced code blocks and unclosed trailing ** without crashing or losing text', () => {
      const streamingBold = '已完成**「第一段」**，正在输出**未闭合半截文本';
      const boldHtml = renderAgentMessageMarkdown(streamingBold);
      expect(boldHtml).toContain('<strong>「第一段」</strong>');
      expect(boldHtml).toContain('正在输出**未闭合半截文本');

      const streamingFence = '说明文字\n```ts\nconst x = "** 保留 **";';
      const normalizedFence = normalizeCjkEmphasisForDisplay(streamingFence);
      expect(normalizedFence).toBe(streamingFence);
    });

    it('does not corrupt list bullets (* ), thematic breaks (***), escaped asterisks, or multi-bold lines', () => {
      const md = [
        '* **第一项 **：说明',
        '* 普通项',
        '',
        '这是 **甲** 和 **乙 ** 与 \\*\\*字面星号\\*\\*，引用如下：',
        '',
        '> 他想起**「旧誓言」**的重量，以及**沙特内战 (Saudi Civil War) **带来的震荡。',
        '',
        '***',
        '',
        '下段。',
      ].join('\n');
      const html = renderAgentMessageMarkdown(md);
      expect(html).toContain('<li><strong>第一项</strong>：说明</li>');
      expect(html).toContain('这是 <strong>甲</strong> 和 <strong>乙</strong> 与 **字面星号**');
      expect(html).toContain('<blockquote>');
      expect(html).toContain(
        '他想起<strong>「旧誓言」</strong>的重量，以及<strong>沙特内战 (Saudi Civil War)</strong>带来的震荡。',
      );
      expect(html).toContain('<hr>');
    });

    it('preserves novel angle-bracket prose (<系统提示：警告>) while stripping XSS scripts', () => {
      const md = [
        '剧情弹出<系统提示：警告>与**「<系统提示：危急>」**提示。',
        '',
        '<script>alert(1)</script>',
        '<img src="x" onerror="alert(2)">',
      ].join('\n');

      const html = renderAgentMessageMarkdown(md);
      expect(html).toContain('&lt;系统提示：警告&gt;');
      expect(html).toContain('<strong>「&lt;系统提示：危急&gt;」</strong>');
      expect(html).not.toContain('<script');
      expect(html).not.toContain('alert(1)');
      expect(html).not.toContain('onerror');
    });
  });

  describe('table wrapper and language-tagged code block structure', () => {
    it('wraps GFM tables inside .agent-md-table-wrap and parses CJK bold inside cells', () => {
      const md = [
        '| 维度 | 核心内容 |',
        '| --- | --- |',
        '| **「时间锚点」** | 疫情扩散、**沙特内战 (Saudi Civil War) **砸穿市场 |',
      ].join('\n');

      const html = renderAgentMessageMarkdown(md);
      expect(html).toContain('<div class="agent-md-table-wrap"><table>');
      expect(html).toContain('</table></div>');
      expect(html).toContain('<strong>「时间锚点」</strong>');
      expect(html).toContain('<strong>沙特内战 (Saudi Civil War)</strong>');
      expect(html).not.toContain('**');

      const genericHtml = renderMarkdown(md);
      expect(genericHtml).toContain('<div class="agent-md-table-wrap"><table>');
    });

    it('renders language header for tagged fenced code blocks and keeps untagged blocks minimal', () => {
      const tagged = renderAgentMessageMarkdown('```yaml\ntitle: demo\n```');
      expect(tagged).toContain('<div class="agent-md-code-block">');
      expect(tagged).toContain('<div class="agent-md-code-lang">yaml</div>');
      expect(tagged).toContain('title: demo');

      const untagged = renderAgentMessageMarkdown('```\nplain code\n```');
      expect(untagged).not.toContain('agent-md-code-block');
      expect(untagged).toContain('<pre><code>plain code\n</code></pre>');
    });
  });

  describe('editor round-trip path isolation (zero regression)', () => {
    it('leaves markdownToHtml, htmlToMarkdown, and isMarkdownRoundTripLossy untouched', () => {
      const tableMd = '| a | b |\n| --- | --- |\n| 1 | 2 |\n';
      const editorTableHtml = markdownToHtml(tableMd);
      expect(editorTableHtml).not.toContain('agent-md-table-wrap');
      expect(isMarkdownRoundTripLossy(tableMd)).toBe(true);

      const prose = '# Chapter 1\n\nThis is **bold** and `code`.\n\n- one\n- two';
      expect(htmlToMarkdown(markdownToHtml(prose))).toBe(prose);
      expect(isMarkdownRoundTripLossy(prose)).toBe(false);

      const taggedFence = '```ts\nconst n = 1;\n```';
      expect(markdownToHtml(taggedFence)).not.toContain('agent-md-code-block');
    });
  });
});
