import { describe, expect, it } from 'vitest';
import {
  renderAgentMessageMarkdown,
  renderMarkdown,
  sanitizeAgentDisplayContent,
} from '../src/shared/utils/markdown';

// ─────────────────────────────────────────────────────────────────────────────
// R5-D D2（task 09-27-r5-d-dialogue-presentation / U-505）：agent 对话消息专用
// breaks:true 渲染。成对契约：段内单换行 → <br>（配合 .agent-msg-md 关 pre-wrap）；
// renderMarkdown 原入口行为零变化（拆书/派发卡回归锚——复审必改③的边界钉子）。
// ─────────────────────────────────────────────────────────────────────────────

describe('renderAgentMessageMarkdown — breaks:true（U-505 成对修复的渲染侧）', () => {
  it('段内单换行转 <br>（今天靠 pre-wrap 渲染的断行显式化）', () => {
    const html = renderAgentMessageMarkdown('第一行\n第二行');
    expect(html).toContain('<br>');
    expect(html).toContain('第一行');
    expect(html).toContain('第二行');
  });

  it('段落/标题/列表等块级结构照常渲染', () => {
    const html = renderAgentMessageMarkdown('## 标题\n\n- 甲\n- 乙\n\n正文段。');
    expect(html).toContain('<h2>标题</h2>');
    expect(html).toContain('<li>甲</li>');
    expect(html).toContain('<p>正文段。</p>');
  });

  it('sanitize 链保持（原始 HTML 不执行）', () => {
    const html = renderAgentMessageMarkdown('正文 <img src=x onerror=alert(1)>\n续行');
    expect(html).not.toContain('onerror');
    expect(html).toContain('<br>');
  });

  it('代码块内容不受 breaks 影响（字面量换行保留在 <pre> 内）', () => {
    const html = renderAgentMessageMarkdown('```\nline1\nline2\n```');
    expect(html).toContain('line1\nline2');
  });
});

describe('renderMarkdown — 原入口零变化回归锚（拆书/派发卡面）', () => {
  it('段内单换行仍为软断行（无 <br>——这些容器无 pre-wrap，行为不变）', () => {
    const html = renderMarkdown('第一行\n第二行');
    expect(html).not.toContain('<br>');
  });
});

describe('BUG-P2-01：sanitizeAgentDisplayContent / renderAgentMessageMarkdown 剥离历史泄漏协议占位符', () => {
  it('剥离裸 <tool_call_placeholder>、自闭合/成对标签及 <call:mcp_...> 协议尾巴', () => {
    const raw =
      '我已向你发出了提问卡：<call:mcp_novel-writing_ask_author>（如宿主工具界面弹出卡片，请直接点选即可）\n\n<tool_call_placeholder>\n<tool_call_placeholder/>\n<tool_call_placeholder>hidden</tool_call_placeholder>';
    const cleaned = sanitizeAgentDisplayContent(raw);
    expect(cleaned).not.toContain('tool_call_placeholder');
    expect(cleaned).not.toContain('<call:mcp_');
    expect(cleaned).toContain('我已向你发出了提问卡：');
    expect(cleaned).toContain('（如宿主工具界面弹出卡片，请直接点选即可）');

    const html = renderAgentMessageMarkdown(raw);
    expect(html).not.toContain('tool_call_placeholder');
    expect(html).not.toContain('call:mcp_');
  });

  it('保留正文中的正常尖括号内容以及代码块/行内代码内的示例', () => {
    const raw = [
      '剧情里弹出了 `<tool_call_placeholder>` 示例。',
      '',
      '<系统提示：宿主的魔力回路已开启>',
      '',
      '```txt',
      '<tool_call_placeholder>',
      '<call:mcp_example>',
      '```',
      '',
      '结尾泄漏 <tool_call_placeholder>',
    ].join('\n');
    const cleaned = sanitizeAgentDisplayContent(raw);
    expect(cleaned).toContain('`<tool_call_placeholder>`');
    expect(cleaned).toContain('<系统提示：宿主的魔力回路已开启>');
    expect(cleaned).toContain('```txt\n<tool_call_placeholder>\n<call:mcp_example>\n```');
    expect(cleaned.endsWith('结尾泄漏')).toBe(true);
  });

  it('剥离成对 </call:mcp_...> 闭合标签，且压缩空白绝不篡改围栏代码块内部空行与尾随空格', () => {
    const raw = [
      '前文 <call:mcp_closure_recall_story></call:mcp_closure_recall_story> 正常段落。',
      '',
      '```txt',
      'line1   ',
      '',
      '',
      'line2',
      '```',
    ].join('\n');
    const cleaned = sanitizeAgentDisplayContent(raw);
    expect(cleaned).not.toContain('call:mcp_');
    expect(cleaned).toContain('```txt\nline1   \n\n\nline2\n```');
  });
});
