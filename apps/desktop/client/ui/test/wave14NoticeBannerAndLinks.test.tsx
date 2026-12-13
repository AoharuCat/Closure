// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentTurnScrubber } from '../src/features/agent-panel/AgentTurnScrubber';
import { deriveSuppressedDeepInquiryProposalMessageIds } from '../src/features/agent-panel/DeepInquiryProposalCard';
import { parseSafeAgentMarkdownHref } from '../src/features/agent-panel/agentMarkdownLinks';
import { groupTurns } from '../src/features/agent-panel/messageGrouping';
import { deriveTurnNarrativeReadSummaries } from '../src/features/agent-panel/narrativeReadUsage';
import { toolSummary } from '../src/features/agent-panel/toolMeta';
import {
  fetchAgentSession,
  hydrateHistoryUserMessage,
  isAuthorUserMessage,
  isHiddenSystemUserMessage,
  lastRetryableUserMessage,
  type AgentMessage,
} from '../src/shared/api/agent';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { renderNativeOutcomeErrorMessage } from '../src/shared/utils/agentErrorDisplay';
import { renderAgentMessageMarkdown } from '../src/shared/utils/markdown';
import { extractBakedUserAttachmentPrefix } from '../src/shared/utils/userAttachmentPrefix';

const AGENT_PANEL_CSS = readFileSync(
  resolve(__dirname, '../src/features/agent-panel/agent-panel.css'),
  'utf8',
);

const initialAppState = useAppStore.getState();

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial };
}

beforeEach(() => {
  cleanup();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() {
      return false;
    },
  }));
  useAppStore.setState(initialAppState, true);
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.setState(initialAppState, true);
  useToastStore.setState({ toasts: [] });
});

describe('Wave 14 Issue 1: 系统通知全链路静默隐藏与消费面排除', () => {
  const realUser = msg({ id: 'u-real', role: 'user', content: '帮我做一轮政治路线推演' });
  const bgWakeup = msg({
    id: 'u-bg',
    role: 'user',
    kind: 'bg_completed_event',
    content:
      '[系统通知：DeepInquiry v2 深度推演已完成 · runId=inq-1dd00584-968]\n请调用 deep_inquiry_read(runId="inq-1dd00584-968")',
  });
  const chainWakeup = msg({
    id: 'u-chain',
    role: 'user',
    kind: 'chain_completed_event',
    content: '[链完成事件 · 系统回注] 写章链已结束',
  });
  const legacyNoKindNotice = msg({
    id: 'u-legacy-notice',
    role: 'user',
    content: '[系统通知：历史版本未写 kind 的回调事件]',
  });
  const legacyNoKindBg = msg({
    id: 'u-legacy-bg',
    role: 'user',
    content: '[后台任务完成事件 · 系统回注] taskId=bg-1',
  });
  const legacyNoKindChain = msg({
    id: 'u-legacy-chain',
    role: 'user',
    content: '[链完成事件 · 系统回注] runId=ch-1',
  });
  const syntheticCorrection = msg({
    id: 'u-correction',
    role: 'user',
    content: '你在上一条消息中尚未完成本回合动作，请先完成工具调用。',
  });
  const assistantInitial = msg({
    id: 'a-1',
    role: 'assistant',
    content: '已为你启动深度推演，完成后我会第一时间整理结论。',
    settledHistory: true,
  });
  const assistantReport = msg({
    id: 'a-2',
    role: 'assistant',
    content: '深度推演已完成，三条政治路线已整理好供你审阅。',
    settledHistory: true,
  });

  it('单源谓词与 lastRetryableUserMessage 严密排除所有系统回注与合成消息', () => {
    expect(isAuthorUserMessage(realUser)).toBe(true);
    expect(isHiddenSystemUserMessage(realUser)).toBe(false);

    for (const hidden of [
      bgWakeup,
      chainWakeup,
      legacyNoKindNotice,
      legacyNoKindBg,
      legacyNoKindChain,
      syntheticCorrection,
      msg({ id: 'u-ssn', role: 'user', kind: 'session_state_note', content: '<session_state/>' }),
      msg({ id: 'u-nudge', role: 'user', kind: 'methodology_nudge', content: 'nudge' }),
    ]) {
      expect(isHiddenSystemUserMessage(hidden)).toBe(true);
      expect(isAuthorUserMessage(hidden)).toBe(false);
    }

    expect(isHiddenSystemUserMessage(assistantReport)).toBe(false);
    expect(isAuthorUserMessage(assistantReport)).toBe(false);

    const stream = [
      realUser,
      assistantInitial,
      bgWakeup,
      chainWakeup,
      legacyNoKindNotice,
      syntheticCorrection,
      assistantReport,
    ];
    expect(lastRetryableUserMessage(stream)?.id).toBe('u-real');
  });

  it('AgentMessages 与 groupTurns 完全隐藏系统唤醒消息，不渲染粉色气泡且不触发强制滚底', () => {
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    const initialMessages = [realUser, assistantInitial];
    const { container, rerender } = render(
      <AgentMessages messages={initialMessages} loading={false} error={null} />,
    );
    scrollIntoViewSpy.mockClear();

    const withSystemEvents = [
      realUser,
      assistantInitial,
      bgWakeup,
      chainWakeup,
      legacyNoKindNotice,
      assistantReport,
    ];
    rerender(<AgentMessages messages={withSystemEvents} loading={false} error={null} />);

    const userBubbles = container.querySelectorAll('.agent-msg-user');
    expect(userBubbles.length).toBe(1);
    expect(userBubbles[0]?.textContent).toContain('帮我做一轮政治路线推演');
    expect(container.textContent).not.toContain('DeepInquiry v2 深度推演已完成');
    expect(container.textContent).not.toContain('链完成事件');
    expect(container.textContent).toContain('深度推演已完成，三条政治路线已整理好供你审阅。');
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    const blocks = groupTurns(withSystemEvents);
    expect(blocks.filter((b) => b.type === 'user')).toHaveLength(1);
    expect(blocks.filter((b) => b.type === 'turn')).toHaveLength(2);
  });

  it('AgentTurnScrubber、DeepInquiryProposalCard 与 narrativeReadUsage 均排除系统唤醒消息', () => {
    const scrollRef = { current: document.createElement('div') };
    const { container } = render(
      <AgentTurnScrubber
        messages={[realUser, assistantInitial, bgWakeup, chainWakeup, assistantReport]}
        scrollContainerRef={scrollRef}
        locale="zh-CN"
      />,
    );
    const turnButtons = container.querySelectorAll('button');
    expect(turnButtons.length).toBe(1);

    const proposalTag = `<DEEP_INQUIRY_PROPOSAL>{"proposalId":"p-1","title":"推演标题","reasonSummary":"理由","rootQuestion":"问题","genrePreset":"worldbuilding-progressive","estimatedMinutes":5,"suggestedSisters":3,"relatedDocsCount":1}</DEEP_INQUIRY_PROPOSAL>`;
    const proposalTag2 = `<DEEP_INQUIRY_PROPOSAL>{"proposalId":"p-2","title":"更新推演","reasonSummary":"理由2","rootQuestion":"问题2","genrePreset":"worldbuilding-progressive","estimatedMinutes":5,"suggestedSisters":3,"relatedDocsCount":1}</DEEP_INQUIRY_PROPOSAL>`;
    const suppressed = deriveSuppressedDeepInquiryProposalMessageIds([
      realUser,
      msg({ id: 'a-prop-1', role: 'assistant', content: proposalTag }),
      bgWakeup,
      msg({ id: 'a-prop-2', role: 'assistant', content: proposalTag2 }),
    ]);
    // Because bgWakeup is NOT an author turn boundary, a-prop-1 stays in the same logical turn and is suppressed by a-prop-2.
    expect(suppressed.has('a-prop-1')).toBe(true);
    expect(suppressed.has('a-prop-2')).toBe(false);

    const summaries = deriveTurnNarrativeReadSummaries(
      [
        realUser,
        msg({
          id: 't-read',
          role: 'tool',
          toolResults: [
            {
              toolCallId: 'tc-1',
              toolName: 'recall_story',
              output: 'ok',
              metadata: {
                narrativeReadUsage: {
                  version: 1,
                  kind: 'story',
                  status: 'ok',
                  actualTime: 'verified',
                  gaps: [],
                },
              },
            },
          ],
        }),
        bgWakeup,
        assistantReport,
      ],
      new Set(['tc-1']),
      false,
    );
    expect(summaries.has('a-2')).toBe(true);
  });
});

describe('Wave 14 Issue 2: 窄栏红框 MessageBar 双行 Grid 契约与同类横幅加固', () => {
  it('agent-panel.css 解除旧 flex 冲突并锁定双类原生 Grid + flex-shrink: 0 兜底', () => {
    expect(AGENT_PANEL_CSS).toContain('.agent-message-error:not(.fui-MessageBar)');
    expect(AGENT_PANEL_CSS).toMatch(
      /\.agent-message-error\.fui-MessageBar\s*\{[^}]*flex-shrink:\s*0;[^}]*min-height:\s*0;[^}]*display:\s*grid;/s,
    );
    expect(AGENT_PANEL_CSS).toMatch(
      /\.agent-message-error\.fui-MessageBar\s*\{[^}]*grid-template-areas:\s*"icon body"\s*"secondaryActions secondaryActions";/s,
    );
    expect(AGENT_PANEL_CSS).toMatch(
      /\.agent-message-error\.fui-MessageBar\s+\.fui-MessageBarBody\s*\{[^}]*grid-area:\s*body;[^}]*overflow-wrap:\s*anywhere;/s,
    );
    expect(AGENT_PANEL_CSS).toMatch(
      /\.agent-message-error\.fui-MessageBar\s+\.fui-MessageBarActions\s*\{[^}]*grid-area:\s*secondaryActions;[^}]*flex-wrap:\s*wrap;/s,
    );
    expect(AGENT_PANEL_CSS).toMatch(
      /\.agent-message-error\.fui-MessageBar\s+\.fui-MessageBar__bottomReflowSpacer\s*\{\s*display:\s*none;\s*\}/,
    );
    expect(AGENT_PANEL_CSS).toContain('.agent-messages > .fui-MessageBar');
    expect(AGENT_PANEL_CSS).toContain('.agent-panel-main > .fui-MessageBar');
    expect(AGENT_PANEL_CSS).toMatch(/\.agent-model-retry-bar\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(AGENT_PANEL_CSS).toMatch(
      /\.agent-bridge-notice\s*>\s*span\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/s,
    );
  });

  it('AgentMessages 报错条/警示条与 AgentMessageItem nativeOutcome 条均渲染 multiline MessageBar 结构', () => {
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-1',
        path: 'C:/Projects/Flame',
        name: 'Flame',
      } as any,
      agentSessionId: 'sess-1',
      agentViewReadonly: false,
    });

    const { container } = render(
      <AgentMessages
        messages={[
          msg({ id: 'u-1', role: 'user', content: '继续写下一幕' }),
          msg({
            id: 'a-1',
            role: 'assistant',
            reasoning: '思考过程',
            content: '',
            settledHistory: true,
          }),
        ]}
        loading={false}
        error="acp_pending_tool_interrupted: 上一轮调用连接意外中断，请从断点继续或重试。"
      />,
    );

    const errorBar = container.querySelector('.agent-message-error.fui-MessageBar');
    expect(errorBar).not.toBeNull();
    expect(errorBar?.querySelector('.fui-MessageBarBody')).not.toBeNull();
    expect(errorBar?.querySelector('.fui-MessageBarActions')).not.toBeNull();
    expect(errorBar?.querySelector('.fui-MessageBar__bottomReflowSpacer')).not.toBeNull();

    const { container: warningContainer } = render(
      <AgentMessages
        messages={[
          msg({ id: 'u-1', role: 'user', content: '继续写下一幕' }),
          msg({
            id: 'a-1',
            role: 'assistant',
            reasoning: '只有思考没有正文',
            content: '',
            settledHistory: true,
          }),
        ]}
        loading={false}
        error={null}
      />,
    );
    const warningBar = warningContainer.querySelector(
      '.agent-message-error--warning.fui-MessageBar',
    );
    expect(warningBar).not.toBeNull();
    expect(warningBar?.querySelector('.fui-MessageBar__bottomReflowSpacer')).not.toBeNull();

    const { container: outcomeContainer } = render(
      <AgentMessageItem
        message={msg({
          id: 'a-outcome',
          role: 'assistant',
          content: '',
          settledHistory: true,
          nativeOutcome: {
            status: 'failed',
            errorMessage: 'upstream connection reset while streaming a long response',
          } as any,
        })}
      />,
    );
    const outcomeBar = outcomeContainer.querySelector('.fui-MessageBar');
    expect(outcomeBar).not.toBeNull();
    expect(outcomeBar?.querySelector('.fui-MessageBar__bottomReflowSpacer')).not.toBeNull();
  });
});

describe('Wave 14 Issue 3: 假链接去伪装、closure-ref:// 安全跳转与 toolMeta 可读标题', () => {
  it('parseSafeAgentMarkdownHref 严格放行合法白名单并拦截全部越界与恶意协议', () => {
    expect(parseSafeAgentMarkdownHref('https://example.com/guide?x=1')).toEqual({
      type: 'external-https',
      href: 'https://example.com/guide?x=1',
      url: 'https://example.com/guide?x=1',
    });

    expect(parseSafeAgentMarkdownHref('closure-ref://inquiry/inq-1dd00584-968')).toEqual({
      type: 'closure-inquiry',
      href: 'closure-ref://inquiry/inq-1dd00584-968',
      runId: 'inq-1dd00584-968',
    });

    expect(
      parseSafeAgentMarkdownHref(
        'closure-ref://inquiry/inq-1dd00584-968?tab=cards&card=card-ef8aea-1',
      ),
    ).toEqual({
      type: 'closure-inquiry',
      href: 'closure-ref://inquiry/inq-1dd00584-968?tab=cards&card=card-ef8aea-1',
      runId: 'inq-1dd00584-968',
      tab: 'cards',
      cardId: 'card-ef8aea-1',
    });

    expect(
      parseSafeAgentMarkdownHref(
        'closure-ref://doc/research/20261129-flame/%E6%94%BF%E6%B2%BB%E8%B7%AF%E7%BA%BF.md',
      ),
    ).toEqual({
      type: 'closure-doc',
      href: 'closure-ref://doc/research/20261129-flame/%E6%94%BF%E6%B2%BB%E8%B7%AF%E7%BA%BF.md',
      relativePath: 'research/20261129-flame/政治路线.md',
    });

    expect(
      parseSafeAgentMarkdownHref('closure-ref://doc/notes/100%25%E5%AE%8C%E6%88%90.md'),
    ).toEqual({
      type: 'closure-doc',
      href: 'closure-ref://doc/notes/100%25%E5%AE%8C%E6%88%90.md',
      relativePath: 'notes/100%完成.md',
    });

    const blockedHrefs = [
      '',
      '   ',
      'file:///C:/workspace/closure/research/REPORT.md',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://example.com/insecure',
      'https://user:pass@example.com/secret',
      'closure-ref://doc/',
      'closure-ref://doc//etc/passwd',
      'closure-ref://doc/../secret.txt',
      'closure-ref://doc/research/../../secret.txt',
      'closure-ref://doc/%2e%2e/secret.txt',
      'closure-ref://doc/%252e%252e/secret.md',
      'closure-ref://doc/%25252e%25252e/secret.md',
      'closure-ref://doc/a%252fb.md',
      'closure-ref://doc/a%255cb.md',
      'closure-ref://doc/a%2500b.md',
      'closure-ref://doc/C:/Users/secret.md',
      'closure-ref://doc/C%3A/Users/secret.md',
      'closure-ref://doc/C%253a/Users/secret.md',
      'closure-ref://doc/research\\REPORT.md',
      'closure-ref://doc/research%5cREPORT.md',
      'closure-ref://doc/research/file%00.md',
      'closure-ref://doc/.closure/sessions/a.jsonl',
      'closure-ref://doc/.closure./config.json',
      'closure-ref://doc/.CLOSURE./secret.md',
      'closure-ref://doc/.closure%2520/config.json',
      'closure-ref://doc/.orison/settings.json',
      'closure-ref://doc/.orison./settings.json',
      'closure-ref://doc/.git/HEAD',
      'closure-ref://doc/.git%20/HEAD',
      'closure-ref://doc/.git.%20/config',
      'closure-ref://doc/sub/.git/config',
      'closure-ref://doc/..%20/secret.md',
      'closure-ref://doc/..%2520/secret.md',
      'closure-ref://doc/.../secret.md',
      'closure-ref://doc/%20%20/secret.md',
      'closure-ref://doc/research/REPORT.md?x=1',
      'closure-ref://inquiry/bad..run',
      'closure-ref://inquiry/inq-123?tab=unknown',
      'closure-ref://inquiry/inq-123?card=../evil',
      'closure-ref://inquiry/inq-123?extra=1',
      'closure-ref://unknown/foo',
    ];
    for (const href of blockedHrefs) {
      expect(parseSafeAgentMarkdownHref(href), `should reject ${href}`).toBeNull();
    }
  });

  it('renderAgentMessageMarkdown 剥离 file:// 与恶意链接 href，保留合法 closure-ref:// 标记与 CSS 去伪装规则', () => {
    const md = [
      '- 历史死链接：[card-ef8aea-1.md](file:///C:/workspace/closure/cards/card-ef8aea-1.md)',
      '- 恶意穿越：[越权文档](closure-ref://doc/../../secret.md)',
      '- 合法推演：[深度推演报告](closure-ref://inquiry/inq-1dd00584-968?tab=report)',
      '- 合法文档：[时代背景设定](closure-ref://doc/research/world-bible.md)',
      '- 合法外链：[参考资料](https://example.com/wiki)',
    ].join('\n');

    const html = renderAgentMessageMarkdown(md);
    const host = document.createElement('div');
    host.innerHTML = html;
    const anchors = Array.from(host.querySelectorAll('a'));
    expect(anchors).toHaveLength(5);

    // 1. file:// stripped
    expect(anchors[0]?.hasAttribute('href')).toBe(false);
    expect(anchors[0]?.hasAttribute('data-closure-ref-kind')).toBe(false);
    expect(anchors[0]?.textContent).toBe('card-ef8aea-1.md');

    // 2. malicious traversal stripped
    expect(anchors[1]?.hasAttribute('href')).toBe(false);
    expect(anchors[1]?.hasAttribute('data-closure-ref-kind')).toBe(false);

    // 3. valid inquiry link preserved with marker
    expect(anchors[2]?.getAttribute('href')).toBe(
      'closure-ref://inquiry/inq-1dd00584-968?tab=report',
    );
    expect(anchors[2]?.getAttribute('data-closure-ref-kind')).toBe('inquiry');

    // 4. valid doc link preserved with marker
    expect(anchors[3]?.getAttribute('href')).toBe('closure-ref://doc/research/world-bible.md');
    expect(anchors[3]?.getAttribute('data-closure-ref-kind')).toBe('doc');

    // 5. valid https preserved
    expect(anchors[4]?.getAttribute('href')).toBe('https://example.com/wiki');
    expect(anchors[4]?.hasAttribute('data-closure-ref-kind')).toBe(false);

    // CSS guard: only a[href] is styled as link; a:not([href]) inherits plain text
    expect(AGENT_PANEL_CSS).toMatch(
      /\.agent-msg-md\s+a:not\(\[href\]\)\s*\{[^}]*color:\s*inherit;[^}]*text-decoration:\s*none;[^}]*cursor:\s*text;/s,
    );
    expect(AGENT_PANEL_CSS).toContain('.agent-msg-md a[href]');
    expect(AGENT_PANEL_CSS).toContain('.agent-msg-md a[href^="closure-ref://"]');
  });

  it('AgentMessageItem 点击委托准确路由 https、closure-ref://inquiry 与 closure-ref://doc，拒绝死链接', async () => {
    const openExternal = vi.fn();
    const readFileMock = vi.fn(async () => '# 世界设定正文\n内容');
    vi.stubGlobal('closureDesktop', {
      system: { openExternal },
      fs: { readFile: readFileMock },
    });

    const openFileSpy = vi.fn();
    const diOpenRunSpy = vi.fn(async () => {});
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-1',
        path: 'C:\\Projects\\Flame',
        name: 'Flame',
      } as any,
      openFile: openFileSpy,
      diOpenRun: diOpenRunSpy,
    });

    const content = [
      '[旧路径](file:///C:/Projects/Flame/REPORT.md)',
      '[打开推演专家卡](closure-ref://inquiry/inq-1dd00584-968?tab=cards&card=card-ef8aea-1)',
      '[打开研究笔记](closure-ref://doc/research/world-notes.md)',
      '[查看外部词条](https://example.com/article)',
    ].join('\n\n');

    const { container } = render(
      <AgentMessageItem
        message={msg({ id: 'a-links', role: 'assistant', content, settledHistory: true })}
      />,
    );

    const anchors = Array.from(container.querySelectorAll('.agent-msg-md a'));
    expect(anchors).toHaveLength(4);

    // Dead file:// anchor click does nothing
    fireEvent.click(anchors[0]!);
    expect(openExternal).not.toHaveBeenCalled();
    expect(diOpenRunSpy).not.toHaveBeenCalled();
    expect(readFileMock).not.toHaveBeenCalled();

    // Valid closure-ref://inquiry opens workbench, sets pending tab/card, and triggers diOpenRun
    const prevTick = useAppStore.getState().diOpenWorkbenchTick;
    fireEvent.click(anchors[1]!);
    const afterInquiry = useAppStore.getState();
    expect(afterInquiry.diOpenWorkbenchTick).toBe(prevTick + 1);
    expect(afterInquiry.diWorkbenchMode).toBe('inquiry');
    expect(afterInquiry.diCurrentRunId).toBe('inq-1dd00584-968');
    expect(afterInquiry.diPendingDetailTab).toBe('sisters');
    expect(afterInquiry.diPendingFocusCardId).toBe('card-ef8aea-1');
    expect(diOpenRunSpy).toHaveBeenCalledWith('inq-1dd00584-968');

    // Valid closure-ref://doc reads file under current project and opens activated tab
    fireEvent.click(anchors[2]!);
    await waitFor(() => {
      expect(readFileMock).toHaveBeenCalledWith('C:/Projects/Flame/research/world-notes.md');
      expect(openFileSpy).toHaveBeenCalledWith(
        'C:/Projects/Flame/research/world-notes.md',
        '打开研究笔记',
        '# 世界设定正文\n内容',
        { activate: true },
      );
    });

    // Valid https:// routes through openExternalLink
    fireEvent.click(anchors[3]!);
    expect(openExternal).toHaveBeenCalledWith('https://example.com/article');

    // When readFile returns null (e.g. rejected by pathGuard/missing), shows warning toast and does not open empty tab
    openFileSpy.mockClear();
    readFileMock.mockResolvedValueOnce(null);
    fireEvent.click(anchors[2]!);
    await waitFor(() => {
      expect(useToastStore.getState().toasts.some((item) => item.level === 'warning')).toBe(true);
    });
    expect(openFileSpy).not.toHaveBeenCalled();
  });

  it('toolMeta.ts 优先使用 displayTitle，兜底按 reportKind 与旧内部文件名映射多语可读标题', async () => {
    await loadLocale('de-DE');
    const zhT = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const enT = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);
    const deT = (key: string, vars?: Record<string, string | number>) =>
      translate('de-DE', key, vars);

    // Priority 1: displayTitle wins over materialPath and reportKind
    expect(
      toolSummary(
        {
          toolName: 'recall_story',
          metadata: {
            mode: 'materials',
            materialPath: 'research/20261129/cards/card-ef8aea-2.md',
            reportKind: 'card',
            displayTitle: '轻小说基调与真百群像编辑',
          },
        },
        zhT,
      ),
    ).toBe('读取资料 · 轻小说基调与真百群像编辑');

    // Priority 2: reportKind maps cleanly across locales
    expect(
      toolSummary(
        { toolName: 'recall_story', metadata: { mode: 'materials', reportKind: 'audit' } },
        zhT,
      ),
    ).toBe('读取资料 · 红队复核报告');
    expect(
      toolSummary(
        { toolName: 'recall_story', metadata: { mode: 'materials', reportKind: 'report' } },
        enT,
      ),
    ).toBe('Read material · Deep Inquiry Report');
    expect(
      toolSummary(
        { toolName: 'recall_story', metadata: { mode: 'materials', reportKind: 'landing' } },
        deT,
      ),
    ).toBe('Material lesen · Übernahmebericht');

    // Priority 3: legacy records without displayTitle/reportKind never expose REPORT.md / card-*.md
    expect(
      toolSummary(
        {
          toolName: 'recall_story',
          metadata: { mode: 'materials', materialPath: 'research/run-1/REPORT.md' },
        },
        zhT,
      ),
    ).toBe('读取资料 · 深度推演报告');
    expect(
      toolSummary(
        {
          toolName: 'recall_story',
          metadata: { mode: 'materials', materialPath: 'research/run-1/AUDIT_REPORT.md' },
        },
        zhT,
      ),
    ).toBe('读取资料 · 红队复核报告');
    expect(
      toolSummary(
        {
          toolName: 'recall_story',
          metadata: { mode: 'materials', materialPath: 'research/run-1/LANDING_REPORT.md' },
        },
        zhT,
      ),
    ).toBe('读取资料 · 落盘报告');
    expect(
      toolSummary(
        {
          toolName: 'recall_story',
          metadata: { mode: 'materials', materialPath: 'research/run-1/cards/card-ef8aea-2.md' },
        },
        zhT,
      ),
    ).toBe('读取资料 · 推演专家卡');

    // Regular author-named file preserves filename
    expect(
      toolSummary(
        {
          toolName: 'recall_story',
          metadata: { mode: 'materials', materialPath: 'research/主角背景设定.md' },
        },
        zhT,
      ),
    ).toBe('读取资料 · 主角背景设定.md');
  });
});

describe('Wave 14 New Issue A: 用户粉色气泡剥离 8 类烘焙附件前缀并还原芯片', () => {
  it('解析并剥离全部 8 类 renderAttachmentsIntoContent 块与可选 steering 头，且普通含 --- 正文零误伤', () => {
    const bakedAll8 =
      [
        [
          '[选段引用 · 第1章选段]',
          '来源: 章节 ch-001',
          '位置提示: 字符 12-48',
          '正文:',
          '"""',
          '第一段引用。',
          '',
          '---',
          '第二段引用。',
          '"""',
          '(用户正在讨论这段正文。)',
        ].join('\n'),
        '[引用章节: 第一章 焰起] (chapterId: ch-001)',
        '[结构 pattern: 三幕起承转合] (作者选定此结构骨架作起步方向；据此塑造主线，非逐字套用)',
        [
          '[引用参考材料: TFR 原典手册] (materialId: mat-001)',
          '描述: 原典阵营总览',
          '预览: 北美线与欧洲线分叉',
          '(这是参考材料虚拟引用，非磁盘文件路径；请使用 recall_story(mode="materials", query="mat-001") 检索正文与摘录)',
        ].join('\n'),
        [
          '[引用手艺指南: 去AI味五维工坊] (craftKbDocId: scene/anti-dogmatic-deai-five-dim-workshop)',
          '预览: 聚焦信息密度与潜台词',
          '(这是内置手艺指南虚拟引用，非磁盘文件路径；请使用 search_craft(mode="read", docId="scene/anti-dogmatic-deai-five-dim-workshop") 整篇回读指南正文)',
        ].join('\n'),
        [
          '[引用手艺卡: 节奏张力卡] (craftCardId: card-pace-1)',
          '描述: 短句切换节奏',
          '(这是手艺卡片虚拟引用，非磁盘文件路径；请使用 search_craft(mode="craft", query="节奏张力卡") 检索该手艺卡正文与技法要点)',
        ].join('\n'),
        [
          '[引用文件: code_artifact.md] (path: inbox/code_artifact.md)',
          '描述(生成于 2026-11-29 23:49): 设定与角色命名参考',
          '预览: # 设定草稿...',
          '(随消息上传的文件，请先阅读后再依据它回应，勿凭文件名猜测内容)',
        ].join('\n'),
        '[引用文件: world.md] (path: settings/world.md)',
        '[图片引用 · 封面草图.png] (path: inbox/images/cover.png)',
      ].join('\n\n') +
      '\n---\n' +
      '## [Author Mid-Run Steering Directives — Prioritize Immediately]\n- (#1) 先看设定再起名\n\n请基于这份资料给主角设计三个备选名字。';

    const extracted = extractBakedUserAttachmentPrefix(bakedAll8);
    expect(extracted.stripped).toBe(true);
    expect(extracted.content).toBe('请基于这份资料给主角设计三个备选名字。');
    expect(extracted.references).toHaveLength(9);
    expect(extracted.references[0]).toMatchObject({
      type: 'selection',
      label: '第1章选段',
      sourceType: 'chapter',
      chapterId: 'ch-001',
      text: '第一段引用。\n\n---\n第二段引用。',
    });
    expect(extracted.references[1]).toEqual({
      type: 'chapter',
      id: 'ch-001',
      label: '第一章 焰起',
    });
    expect(extracted.references[2]).toEqual({
      type: 'file',
      id: 'pattern:三幕起承转合',
      label: '三幕起承转合',
    });
    expect(extracted.references[3]).toMatchObject({
      type: 'file',
      id: 'material:mat-001',
      label: 'TFR 原典手册',
      description: '原典阵营总览',
    });
    expect(extracted.references[4]).toMatchObject({
      type: 'file',
      id: 'craft-kb:scene/anti-dogmatic-deai-five-dim-workshop',
      label: '去AI味五维工坊',
    });
    expect(extracted.references[5]).toMatchObject({
      type: 'file',
      id: 'craft:card-pace-1',
      label: '节奏张力卡',
    });
    expect(extracted.references[6]).toMatchObject({
      type: 'file',
      id: 'inbox/code_artifact.md',
      label: 'code_artifact.md',
      preview: '# 设定草稿...',
    });
    expect(extracted.references[7]).toEqual({
      type: 'file',
      id: 'settings/world.md',
      label: 'world.md',
    });
    expect(extracted.references[8]).toMatchObject({
      type: 'image',
      path: 'inbox/images/cover.png',
      label: '封面草图.png',
    });

    // Ordinary author text containing brackets and horizontal rules must NEVER be altered
    const ordinaryProse = '[序章]\n这是普通正文\n---\n下一段正文';
    const untouched = extractBakedUserAttachmentPrefix(ordinaryProse);
    expect(untouched.stripped).toBe(false);
    expect(untouched.content).toBe(ordinaryProse);
    expect(untouched.references).toEqual([]);
  });

  it('fetchAgentSession / hydrateHistoryUserMessage 与 AgentMessageItem 均去重还原芯片且不裸露上传前缀', async () => {
    const realWorldBaked =
      [
        '[引用文件: code_artifact.md] (path: inbox/code_artifact.md)',
        '预览: # 角色命名规则',
        '(随消息上传的文件，请先阅读后再依据它回应，勿凭文件名猜测内容)',
        '',
        '[图片引用 · 设定图.png] (path: inbox/images/ref.png)',
      ].join('\n') + '\n---\n帮我按这个附件整理角色名。';

    const hydrated = hydrateHistoryUserMessage({
      id: 'u-hist-1',
      role: 'user',
      content: realWorldBaked,
      createdAt: 1700000001,
      images: [{ path: 'inbox/images/ref.png', b64hash: 'abc123', name: '设定图.png' }],
    });

    expect(hydrated.content).toBe('帮我按这个附件整理角色名。');
    expect(hydrated.references).toHaveLength(2);
    expect(hydrated.references?.[0]).toMatchObject({
      type: 'file',
      id: 'inbox/code_artifact.md',
      label: 'code_artifact.md',
    });
    expect(hydrated.references?.[1]).toMatchObject({
      type: 'image',
      path: 'inbox/images/ref.png',
      b64hash: 'abc123',
      label: '设定图.png',
    });

    // Also verify fetchAgentSession applies hydration end-to-end
    vi.stubGlobal('closureDesktop', {
      agent: {
        getAgentSession: vi.fn(async () => ({
          id: 'sess-hist',
          status: 'idle',
          messages: [
            {
              id: 'u-hist-2',
              role: 'user',
              content: realWorldBaked,
              createdAt: 1700000002,
              images: [{ path: 'inbox/images/ref.png', b64hash: 'abc123', name: '设定图.png' }],
            },
          ],
        })),
      },
      fs: {
        readFileBinary: vi.fn(async () => null),
      },
    });

    const fetched = await fetchAgentSession('sess-hist', 'C:/Projects/Flame');
    expect(fetched?.messages[0]?.content).toBe('帮我按这个附件整理角色名。');
    expect(fetched?.messages[0]?.references).toHaveLength(2);

    // Direct AgentMessageItem render also strips baked prefix and shows clean chip
    const { container } = render(
      <AgentMessageItem message={msg({ id: 'u-direct', role: 'user', content: realWorldBaked })} />,
    );
    expect(container.querySelector('.agent-msg-content')?.textContent).toBe(
      '帮我按这个附件整理角色名。',
    );
    expect(container.querySelector('.agent-msg-content')?.textContent).not.toContain('[引用文件:');
    expect(container.querySelector('.agent-msg-references')?.textContent).toContain(
      'code_artifact.md',
    );
  });
});

describe('Wave 14 New Issue B UI: AgentMessageItem nativeOutcome 内部错误码统一本地化', () => {
  it('把 ACP 溢出/压缩内部错误码映射为 10 语友好文案，不裸出英文码，同时保留普通错误透传与 cancelled 静音', () => {
    const zhT = (key: string) => translate('zh-CN', key);
    const enT = (key: string) => translate('en-US', key);

    const rawOverflow =
      'request_too_large: cli-acp-input-transfer-unqualified; native compaction required';
    expect(renderNativeOutcomeErrorMessage(rawOverflow, zhT)).toBe(
      zhT('agent.errorAcpInputTooLarge'),
    );
    expect(renderNativeOutcomeErrorMessage(rawOverflow, enT)).toBe(
      enT('agent.errorAcpInputTooLarge'),
    );
    expect(renderNativeOutcomeErrorMessage('cli-acp-native-compaction-required', zhT)).toBe(
      zhT('agent.errorAcpCompactionRequired'),
    );
    expect(renderNativeOutcomeErrorMessage('cancelled', zhT)).toBeNull();
    expect(renderNativeOutcomeErrorMessage('HTTP401 fixture', enT)).toBe('HTTP401 fixture');

    useAppStore.setState({ resolvedLocale: 'zh-CN' });
    const { container } = render(
      <AgentMessageItem
        message={msg({
          id: 'a-acp-overflow',
          role: 'assistant',
          content: '',
          settledHistory: true,
          nativeOutcome: {
            status: 'failed',
            errorMessage: rawOverflow,
          } as any,
        })}
      />,
    );
    expect(container.textContent).toContain(zhT('agent.errorAcpInputTooLarge'));
    expect(container.textContent).not.toContain('cli-acp-input-transfer-unqualified');
    expect(container.textContent).not.toContain('request_too_large');
  });
});
