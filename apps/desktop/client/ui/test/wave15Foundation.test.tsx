import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { createDefaultLeaderPersonaConfig } from '@closure/shared-contracts';
import type { AgentMessage } from '../src/shared/api/agent';
import {
  closeIncompleteMarkdownForStream,
  renderAgentMessageMarkdown,
  splitStreamingMarkdownBlocks,
} from '../src/shared/utils/markdown';
import {
  __clearAgentStreamBuffers,
  bufferChildStreamDelta,
  bufferStreamDelta,
  setStreamFlushIntervalMs,
  type StreamBufferState,
} from '../src/shared/store/agentStreamBuffer';
import '../src/shared/store/appStore';
import {
  createAgentSettingsSlice,
  readPersistedGlobalLeaderPersona,
  resolveLeaderPersonaDisplayName,
  type AgentSettingsSlice,
} from '../src/shared/store/agentSettingsSlice';
import { storage } from '../src/shared/store/storage';
import { groupChildTags, groupTurns } from '../src/features/agent-panel/messageGrouping';

describe('Wave 15 · splitStreamingMarkdownBlocks & closeIncompleteMarkdownForStream', () => {
  it('returns empty split for empty or whitespace-only input', () => {
    expect(splitStreamingMarkdownBlocks('')).toEqual({ settledBlocks: [], activeBlock: '' });
    expect(splitStreamingMarkdownBlocks('   \n\n  ')).toEqual({
      settledBlocks: [],
      activeBlock: '',
    });
  });

  it('keeps single trailing block in activeBlock and freezes prior blocks byte-stably across ticks', () => {
    const tick1 = '# 第一章\n\n前情提要段落。\n\n正在流式输出的';
    const tick2 = '# 第一章\n\n前情提要段落。\n\n正在流式输出的新内容';

    const split1 = splitStreamingMarkdownBlocks(tick1);
    const split2 = splitStreamingMarkdownBlocks(tick2);

    expect(split1.settledBlocks).toEqual(['# 第一章', '前情提要段落。']);
    expect(split1.activeBlock).toBe('正在流式输出的');
    expect(split2.settledBlocks).toEqual(split1.settledBlocks);
    expect(split2.activeBlock).toBe('正在流式输出的新内容');
  });

  it('preserves multi-line lists, blockquotes, fenced code blocks, and GFM tables as intact blocks', () => {
    const md = [
      '- 要点一',
      '- 要点二',
      '',
      '> 引用第一行',
      '> 引用第二行',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '| 角色 | 状态 |',
      '| --- | --- |',
      '| 林渊 | 在线 |',
      '',
      '尾段流式中',
    ].join('\n');

    const { settledBlocks, activeBlock } = splitStreamingMarkdownBlocks(md);
    expect(settledBlocks).toHaveLength(4);
    expect(settledBlocks[0]).toContain('- 要点一\n- 要点二');
    expect(settledBlocks[1]).toContain('> 引用第一行\n> 引用第二行');
    expect(settledBlocks[2]).toContain('```ts\nconst x = 1;\n```');
    expect(settledBlocks[3]).toContain('| 林渊 | 在线 |');
    expect(activeBlock).toBe('尾段流式中');
  });

  it('propagates reference-style link definitions to settled blocks that reference links', () => {
    const md = [
      '第一段无链接。',
      '',
      '查看[参考文档][doc-ref]。',
      '',
      '[doc-ref]: https://example.com/guide',
      '',
      '尾段流式中',
    ].join('\n');

    const { settledBlocks, activeBlock } = splitStreamingMarkdownBlocks(md);
    expect(settledBlocks).toHaveLength(2);
    expect(settledBlocks[0]).toBe('第一段无链接。');
    expect(settledBlocks[1]).toContain('[doc-ref]: https://example.com/guide');
    expect(activeBlock).toBe('尾段流式中');
  });

  it('closes unclosed fenced code blocks (``` and ~~~) including partial closing fences without touching inner syntax', () => {
    expect(closeIncompleteMarkdownForStream("```ts\nconst s = '**not bold';")).toBe(
      "```ts\nconst s = '**not bold';\n```",
    );
    expect(closeIncompleteMarkdownForStream('~~~json\n{"a": 1')).toBe('~~~json\n{"a": 1\n~~~');
    expect(closeIncompleteMarkdownForStream('```ts\nconst a = 1;\n``')).toBe(
      '```ts\nconst a = 1;\n```',
    );
    // Already-closed fence stays untouched.
    const closedFence = '```ts\nconst a = 1;\n```';
    expect(closeIncompleteMarkdownForStream(closedFence)).toBe(closedFence);
  });

  it('closes unclosed inline code, bold (** / ***), partial closing *, and strikethrough (~~)', () => {
    expect(closeIncompleteMarkdownForStream('运行 `npm run build')).toBe('运行 `npm run build`');
    expect(closeIncompleteMarkdownForStream('运行 `')).toBe('运行 `');
    expect(closeIncompleteMarkdownForStream('这是 **正在流式的重点')).toBe(
      '这是 **正在流式的重点**',
    );
    expect(closeIncompleteMarkdownForStream('这是 **正在流式的重点*')).toBe(
      '这是 **正在流式的重点**',
    );
    expect(closeIncompleteMarkdownForStream('这是 **带尾随空格 ')).toBe('这是 **带尾随空格**');
    expect(closeIncompleteMarkdownForStream('这是 ***斜粗体流式')).toBe('这是 ***斜粗体流式***');
    expect(closeIncompleteMarkdownForStream('这是 ~~删除线流式')).toBe('这是 ~~删除线流式~~');
    expect(closeIncompleteMarkdownForStream('裸开符号 **')).toBe('裸开符号 **');
  });

  it('never corrupts already-closed markdown, GFM tables, closure-ref links, math, or angle-bracket prose', () => {
    const cases = [
      '立下了**「反讨好」**的硬骨头',
      '已闭合 `code` 与 **bold** 文本',
      '[第3章](closure-ref://doc/ch-3)',
      '[半截链接](closure-ref://doc/ch-3',
      '| 角色 | 状态 |\n| --- | --- |',
      '<系统提示：主线任务已触发>',
      '3 * 4 = 12',
    ];
    for (const sample of cases) {
      expect(closeIncompleteMarkdownForStream(sample)).toBe(sample);
    }
    // Unclosed bold inside the active trailing table cell closes strictly inside that cell.
    expect(
      closeIncompleteMarkdownForStream('| 角色 | 状态 |\n| --- | --- |\n| 林渊 | **在线'),
    ).toBe('| 角色 | 状态 |\n| --- | --- |\n| 林渊 | **在线**');
  });

  it('preserves existing renderAgentMessageMarkdown closure-ref security when rendering split blocks', () => {
    if (typeof document === 'undefined') return;
    const { settledBlocks, activeBlock } = splitStreamingMarkdownBlocks(
      '[安全章节](closure-ref://doc/ch-1)\n\n[越界](../secret) **流式尾段',
    );
    const settledHtml = renderAgentMessageMarkdown(settledBlocks[0]);
    const activeHtml = renderAgentMessageMarkdown(closeIncompleteMarkdownForStream(activeBlock));
    expect(settledHtml).toContain('closure-ref://doc/ch-1');
    expect(activeHtml).toContain('<strong>流式尾段</strong>');
    expect(activeHtml).not.toContain('href="../secret"');
  });
});

describe('Wave 15 · resolveLeaderPersonaDisplayName & cold-start hydration', () => {
  const zhMap: Record<string, string> = {
    'agent.title': '可露希尔',
    'overviewSetup.personaPreset_closure_engineer_short': '可露希尔',
    'overviewSetup.personaPreset_neko_liuli_short': '琉璃幻梦',
    'overviewSetup.personaPreset_professional_editor_short': '沉稳责编',
    'overviewSetup.personaPreset_gentle_partner_short': '温柔搭档',
  };
  const enMap: Record<string, string> = {
    'agent.title': 'Closure',
    'overviewSetup.personaPreset_closure_engineer_short': 'Closure',
    'overviewSetup.personaPreset_neko_liuli_short': 'Liuli Huanmeng',
    'overviewSetup.personaPreset_professional_editor_short': 'Chief Editor',
  };
  const tZh = (key: string) => zhMap[key] ?? key;
  const tEn = (key: string) => enMap[key] ?? key;

  afterEach(() => {
    storage.remove('leaderPersonaGlobal');
  });

  it('applies dual-name rule and avoids brand duplication across locales and presets', () => {
    expect(resolveLeaderPersonaDisplayName(null, tZh)).toBe('可露希尔');
    expect(resolveLeaderPersonaDisplayName(undefined, tEn)).toBe('Closure');
    expect(resolveLeaderPersonaDisplayName({ enabled: false, presetId: 'neko_liuli' }, tZh)).toBe(
      '可露希尔',
    );
    expect(
      resolveLeaderPersonaDisplayName({ enabled: true, presetId: 'closure_engineer' }, tZh),
    ).toBe('可露希尔');
    expect(
      resolveLeaderPersonaDisplayName({ enabled: true, presetId: 'closure_engineer' }, tEn),
    ).toBe('Closure');
    expect(resolveLeaderPersonaDisplayName({ enabled: true, presetId: 'neko_liuli' }, tZh)).toBe(
      '可露希尔 · 琉璃幻梦',
    );
    expect(
      resolveLeaderPersonaDisplayName({ enabled: true, presetId: 'professional_editor' }, tZh),
    ).toBe('可露希尔 · 沉稳责编');
    expect(resolveLeaderPersonaDisplayName({ enabled: true, presetId: 'neko_liuli' }, tEn)).toBe(
      'Closure · Liuli Huanmeng',
    );
  });

  it('resolves custom personas and deduplicates brand name case-insensitively', () => {
    expect(
      resolveLeaderPersonaDisplayName(
        {
          enabled: true,
          presetId: 'custom',
          activeCustomPersonaId: 'c2',
          customPersonas: [
            {
              id: 'c1',
              name: '旧名',
              prompt: '',
              authorTitle: '老师',
              quirkLevel: 'moderate',
              updatedAt: '2026-01-01T00:00:00Z',
            },
            {
              id: 'c2',
              name: '星野爱',
              prompt: '',
              authorTitle: '老师',
              quirkLevel: 'moderate',
              updatedAt: '2026-01-01T00:00:00Z',
            },
          ],
        },
        tZh,
      ),
    ).toBe('可露希尔 · 星野爱');

    expect(
      resolveLeaderPersonaDisplayName(
        { enabled: true, presetId: 'custom', customName: '  closure  ', customPersonas: [] },
        tEn,
      ),
    ).toBe('Closure');

    expect(
      resolveLeaderPersonaDisplayName(
        { enabled: true, presetId: 'custom', customName: '   ', customPersonas: [] },
        tZh,
      ),
    ).toBe('可露希尔');
  });

  it('hydrates persisted globalLeaderPersona immediately on slice cold start and falls back safely on corruption', () => {
    const persisted = createDefaultLeaderPersonaConfig({
      presetId: 'neko_liuli',
      authorTitle: '铲屎官',
    });
    storage.set('leaderPersonaGlobal', persisted);

    const store = create<
      AgentSettingsSlice & { currentProject: { path?: string } | null; projectOpenEpoch?: number }
    >()((...args) => ({
      currentProject: null,
      projectOpenEpoch: 0,
      ...createAgentSettingsSlice(...args),
    }));

    expect(store.getState().globalLeaderPersona.presetId).toBe('neko_liuli');
    expect(store.getState().globalLeaderPersona.authorTitle).toBe('铲屎官');

    storage.set('leaderPersonaGlobal', { invalid: true, presetId: 12345 });
    expect(readPersistedGlobalLeaderPersona().presetId).toBe('closure_engineer');
  });
});

describe('Wave 15 · agentStreamBuffer zero empty-shell race & skill childSource', () => {
  const useStreamStore = create<StreamBufferState>()(() => ({
    agentSessionId: 'sess-1',
    agentMessages: [] as AgentMessage[],
  }));

  beforeEach(() => {
    vi.useFakeTimers();
    __clearAgentStreamBuffers();
    setStreamFlushIntervalMs(250);
    useStreamStore.setState({ agentSessionId: 'sess-1', agentMessages: [] });
  });

  afterEach(() => {
    __clearAgentStreamBuffers();
    vi.useRealTimers();
  });

  it('seeds first reasoning delta directly onto the placeholder so 0-250ms never flashes into prose', () => {
    bufferStreamDelta(useStreamStore, 'sess-1', 'm-reason', 'reasoning', '先检查时间线');
    const first = useStreamStore.getState().agentMessages[0];
    expect(first).toMatchObject({
      id: 'm-reason',
      streaming: true,
      content: '',
      reasoning: '先检查时间线',
    });

    const turns = groupTurns(useStreamStore.getState().agentMessages);
    expect(turns).toHaveLength(1);
    expect(turns[0].type).toBe('turn');
    if (turns[0].type === 'turn') {
      expect(turns[0].steps.some((s) => s.type === 'reasoning')).toBe(true);
      expect(turns[0].prose).toHaveLength(0);
    }

    // Subsequent deltas still batch via the 250ms flush window.
    bufferStreamDelta(useStreamStore, 'sess-1', 'm-reason', 'reasoning', '再核对角色');
    expect(useStreamStore.getState().agentMessages[0].reasoning).toBe('先检查时间线');
    vi.advanceTimersByTime(250);
    expect(useStreamStore.getState().agentMessages[0].reasoning).toBe('先检查时间线再核对角色');
  });

  it('seeds first text and tool deltas directly onto the placeholder without empty-shell delay', () => {
    bufferStreamDelta(useStreamStore, 'sess-1', 'm-text', 'text', '首字');
    expect(useStreamStore.getState().agentMessages[0]).toMatchObject({
      id: 'm-text',
      content: '首字',
      streaming: true,
    });

    bufferStreamDelta(useStreamStore, 'sess-1', 'm-tool', 'tool', '', 'inspect_world');
    expect(useStreamStore.getState().agentMessages[0]).toMatchObject({
      id: 'm-tool',
      content: '',
      streamingToolName: 'inspect_world',
      streaming: true,
    });
  });

  it('sets childSource for isolated skill sessions so single [skill:...] never escapes ChildExecutionGroup, while keeping parent-ID skills unregistered', () => {
    bufferChildStreamDelta(
      useStreamStore,
      'sess-1',
      { childSessionId: 'skill:sess-1:story', source: 'skill', role: 'story', depth: 1 },
      'sk-1',
      'text',
      '技能分析',
    );
    const isolatedMsg = useStreamStore.getState().agentMessages[0];
    expect(isolatedMsg.childSource).toEqual({
      parentSessionId: 'sess-1',
      childSessionId: 'skill:sess-1:story',
      role: 'story',
      depth: 1,
    });
    expect(isolatedMsg.content).toBe('[skill:story] 技能分析');
    expect(groupChildTags([isolatedMsg])[0].type).toBe('child-group');

    useStreamStore.setState({ agentMessages: [] });
    __clearAgentStreamBuffers();
    bufferChildStreamDelta(
      useStreamStore,
      'sess-1',
      { childSessionId: 'sess-1', source: 'skill', role: 'story', depth: 1 },
      'sk-parent',
      'text',
      '父会话内技能',
    );
    expect(useStreamStore.getState().agentMessages[0].childSource).toBeUndefined();
  });
});
