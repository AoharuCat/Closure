import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentToolCard, hasAgentToolCardDetail } from '../src/features/agent-panel/AgentToolCard';
import {
  extractDiscoverToolsData,
  KNOWN_TOOL_DISCLOSURE_DOMAINS,
  sanitizeDiscoverToolDescription,
} from '../src/features/agent-panel/discoverToolsParser';
import { hasExplicitIconMapping } from '../src/features/agent-panel/fluentAgentIcons';
import {
  toolDomainLabel,
  toolLabel,
  toolPresentation,
  toolSummary,
} from '../src/features/agent-panel/toolMeta';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

const NEWLY_REGISTERED_TOOLS = [
  'discover_tools',
  'studio_prompt_edit',
  'assess_visual_opportunities',
  'propose_visual_generation',
  'draw_variants',
  'safe_entity_rename',
  'media_transcribe',
  'video_fetch_evidence',
] as const;

beforeEach(async () => {
  await Promise.all([loadLocale('zh-CN'), loadLocale('en-US')]);
  useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
});

afterEach(() => {
  cleanup();
});

describe('TOOL_META 补全与领域本地化', () => {
  it('所有新公开工具在 zh-CN / en-US 均有友好名称且图标全部显式映射', () => {
    const tZh = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const tEn = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);

    for (const id of NEWLY_REGISTERED_TOOLS) {
      const pres = toolPresentation(id);
      expect(pres.i18nKey).toBe(`agent.tool.${id}`);
      expect(
        hasExplicitIconMapping(pres.icon),
        `${id} icon "${pres.icon}" must be explicitly mapped`,
      ).toBe(true);

      const zhName = toolLabel(id, tZh);
      const enName = toolLabel(id, tEn);
      expect(zhName).not.toBe(id);
      expect(zhName).not.toContain('agent.tool.');
      expect(enName).not.toBe(id);
      expect(enName).not.toContain('agent.tool.');
    }
  });

  it('全部工具领域枚举在 zh-CN / en-US 映射为自然语言，不暴露英文 slug', () => {
    const tZh = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const tEn = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);

    for (const domain of KNOWN_TOOL_DISCLOSURE_DOMAINS) {
      const zhLabel = toolDomainLabel(domain, tZh);
      const enLabel = toolDomainLabel(domain, tEn);
      expect(zhLabel).not.toBe(domain);
      expect(enLabel).not.toBe(domain);
      expect(zhLabel).not.toContain('_');
      expect(enLabel).not.toContain('_');
    }
    expect(toolDomainLabel('plot_structure', tZh)).toBe('大纲与剧情');
    expect(toolDomainLabel('visual_media', tZh)).toBe('生图与视觉');
    expect(toolDomainLabel('research', tZh)).toBe('资料考据');
  });
});

describe('discover_tools 人类可读摘要与卡片详情', () => {
  it('toolSummary 为展开态、按领域浏览、关键词检索产出干净单行中文/英文摘要，不泄露原始调用串', () => {
    const tZh = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const tEn = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);

    const expandedRes = {
      toolName: 'discover_tools',
      output:
        '## 已展开 Level-2 完整 Schema（2 项）\n### web_search (research)\n```json\n{"type":"object"}\n```',
      metadata: {
        ok: true,
        domain: 'all',
        query: '',
        catalogCount: 0,
        catalogItems: [],
        expandedToolIds: ['web_search', 'wiki_search'],
        expandedSchemas: [
          {
            id: 'web_search',
            domain: 'research',
            description: '网页搜索。',
            inputSchema: { type: 'object' },
          },
          {
            id: 'wiki_search',
            domain: 'research',
            description: '搜索 wiki 站点。',
            inputSchema: { type: 'object' },
          },
        ],
      },
    };
    const zhExpanded = toolSummary(expandedRes, tZh);
    expect(zhExpanded).toBe('已启用 2 项：网页搜索、搜索维基');
    expect(zhExpanded).not.toContain('discover_tools(');
    expect(zhExpanded).not.toContain('web_search');

    const enExpanded = toolSummary(expandedRes, tEn);
    expect(enExpanded).toBe('Enabled 2: Web search, Search wiki');

    const threeExpanded = {
      toolName: 'discover_tools',
      metadata: {
        ok: true,
        domain: 'visual_media',
        expandedToolIds: [
          'studio_prompt_edit',
          'assess_visual_opportunities',
          'propose_visual_generation',
        ],
      },
    };
    expect(toolSummary(threeExpanded, tZh)).toBe(
      '已启用 3 项：协作编辑生图提示词、评估配图与视觉机会 等',
    );

    const domainBrowseRes = {
      toolName: 'discover_tools',
      metadata: {
        ok: true,
        domain: 'research',
        query: '',
        catalogCount: 6,
        catalogItems: [],
        expandedToolIds: [],
      },
    };
    expect(toolSummary(domainBrowseRes, tZh)).toBe('在「资料考据」中找到 6 项可用工具');
    expect(toolSummary(domainBrowseRes, tEn)).toBe('Found 6 tools in Research & references');

    const queryBrowseRes = {
      toolName: 'discover_tools',
      metadata: {
        ok: true,
        domain: 'all',
        query: '提示词',
        catalogCount: 2,
        catalogItems: [],
        expandedToolIds: [],
      },
    };
    expect(toolSummary(queryBrowseRes, tZh)).toBe('搜索「提示词」找到 2 项可用工具');
  });

  it('结构化 metadata 展开态：分区展示已启用能力与按领域分组目录，彻底屏蔽 Level-2/JSON Schema/裸英文领域', () => {
    const result = {
      toolName: 'discover_tools',
      output: [
        '## 可用工具目录（共 3 项）',
        '',
        '### visual_media',
        '- `studio_prompt_edit`：生图工作台实时提示词协作工具。',
        '- `assess_visual_opportunities`：只读评估当前书的视觉资产缺口。',
        '',
        '### plot_structure',
        '- `outline_update`：更新大纲结构。',
        '',
        '## 已展开 Level-2 完整 Schema（1 项）',
        '',
        '### studio_prompt_edit (visual_media)',
        '生图工作台实时提示词协作工具（纯内存草稿读写，绝不自动生图或扣费 Anlas）。',
        '```json',
        '{"type":"object","properties":{"action":{"type":"string"}}}',
        '```',
      ].join('\n'),
      metadata: {
        ok: true,
        domain: 'visual_media',
        query: '提示词',
        catalogCount: 3,
        catalogItems: [
          {
            id: 'studio_prompt_edit',
            domain: 'visual_media',
            summary: '生图工作台实时提示词协作工具（纯内存草稿读写）。',
          },
          {
            id: 'assess_visual_opportunities',
            domain: 'visual_media',
            summary: '只读评估当前书/卷/章/场景/人物的视觉资产缺口与创作机会。',
          },
          {
            id: 'outline_update',
            domain: 'plot_structure',
            summary: '更新作品大纲与分卷阶段。',
          },
        ],
        expandedToolIds: ['studio_prompt_edit'],
        expandedSchemas: [
          {
            id: 'studio_prompt_edit',
            domain: 'visual_media',
            description:
              '生图工作台实时提示词协作工具（纯内存草稿读写，绝不自动生图或扣费 Anlas）。',
            inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
          },
        ],
        rejectedLegacyIds: ['query_story'],
        unknownIds: [],
      },
    };

    expect(hasAgentToolCardDetail(result)).toBe(true);
    const { container } = render(<AgentToolCard result={result} />);

    // Collapsed header shows friendly tool label & clean summary
    expect(container.querySelector('.agent-tool-card-name')?.textContent).toBe('查找可用工具');
    expect(container.querySelector('.agent-tool-card-summary')?.textContent).toBe(
      '已启用 1 项：协作编辑生图提示词',
    );

    // Expand card
    fireEvent.click(container.querySelector('.agent-tool-card-header') as HTMLElement);

    const detail = container.querySelector('[data-testid="agent-discover-tools-detail"]');
    expect(detail).not.toBeNull();
    // Must NEVER render raw <pre class="agent-tool-card-output">
    expect(container.querySelector('.agent-tool-card-output')).toBeNull();

    const text = detail?.textContent ?? '';
    // Enabled section + catalog section + localized domain badges/headings
    expect(text).toContain('本次已启用能力（1）');
    expect(text).toContain('协作编辑生图提示词');
    expect(text).toContain('生图与视觉');
    expect(text).toContain('查找到的相关能力（3）');
    expect(text).toContain('评估配图与视觉机会');
    expect(text).toContain('大纲与剧情');
    expect(text).toContain('更新大纲');
    expect(text).toContain('关键词：提示词');
    expect(text).toContain('部分旧版读取方式已合并至统一检索入口：检索故事知识库');

    // Zero raw schema / disclosure jargon / raw domain slugs
    expect(text).not.toContain('Level-2');
    expect(text).not.toContain('JSON Schema');
    expect(text).not.toContain('```json');
    expect(text).not.toContain('"properties"');
    expect(text).not.toContain('plot_structure');
    expect(text).not.toContain('visual_media');
    expect(text).not.toContain('studio_prompt_edit');
  });

  it('历史旧会话缺 metadata 时优雅解析 Markdown 回退，同样剥离 JSON Schema 与 Level-2 黑话', () => {
    const legacyResult = {
      toolName: 'discover_tools',
      output: [
        '## 可用工具目录（共 2 项）',
        '',
        '### cocreation',
        '- `draw_variants`：并行生成多个文风候选版本供对比挑选。',
        '- `safe_entity_rename`：跨全书事务级安全实体重命名工具。',
        '',
        '## 已展开 Level-2 完整 Schema（1 项）',
        '',
        '### draw_variants (cocreation)',
        '并行生成 2–4 个风格候选与对比指标，由作者挑选后落盘。',
        '```json',
        '{"type":"object","required":["action"],"properties":{"action":{"enum":["draw","inspect","commit"]}}}',
        '```',
      ].join('\n'),
    };

    const parsed = extractDiscoverToolsData(legacyResult);
    expect(parsed).not.toBeNull();
    expect(parsed?.fromLegacyOutput).toBe(true);
    expect(parsed?.expandedItems.map((i) => i.id)).toEqual(['draw_variants']);
    expect(parsed?.catalogItems.map((i) => i.id)).toEqual(['draw_variants', 'safe_entity_rename']);

    const { container } = render(<AgentToolCard result={legacyResult} />);
    expect(container.querySelector('.agent-tool-card-summary')?.textContent).toBe(
      '已启用 1 项：生成多版本文风候选',
    );

    fireEvent.click(container.querySelector('.agent-tool-card-header') as HTMLElement);
    const text =
      container.querySelector('[data-testid="agent-discover-tools-detail"]')?.textContent ?? '';
    expect(text).toContain('生成多版本文风候选');
    expect(text).toContain('全书安全重命名');
    expect(text).toContain('协创工具');
    expect(text).not.toContain('Level-2');
    expect(text).not.toContain('JSON Schema');
    expect(text).not.toContain('```json');
    expect(text).not.toContain('draw_variants');
    expect(text).not.toContain('cocreation');
  });

  it('兼容新版纯英文 Markdown 输出回退（无 metadata 时同样提取领域与工具并剥离 JSON 块）', () => {
    const englishFallbackResult = {
      toolName: 'discover_tools',
      output: [
        '## Available Tools (2)',
        '',
        '### Visuals & Media (visual_media)',
        '- `studio_prompt_edit`: Read and edit active visual studio prompt drafts without triggering paid generation.',
        '- `assess_visual_opportunities`: Assess illustration and cover opportunities across the book.',
        '',
        '## Loaded Tools (1)',
        '',
        '### studio_prompt_edit (visual_media)',
        'Read and edit active visual studio prompt drafts without triggering paid generation.',
        '```json',
        '{"type":"object","properties":{"action":{"enum":["read","patch"]}}}',
        '```',
        '',
        '> Deprecated read tools: query_story. Please use recall_story or read_chapters instead.',
        '> Unknown tool IDs: nonexistent_tool.',
      ].join('\n'),
    };

    const parsed = extractDiscoverToolsData(englishFallbackResult);
    expect(parsed).not.toBeNull();
    expect(parsed?.fromLegacyOutput).toBe(true);
    expect(parsed?.domain).toBe('visual_media');
    expect(parsed?.expandedItems.map((i) => i.id)).toEqual(['studio_prompt_edit']);
    expect(parsed?.catalogItems.map((i) => ({ id: i.id, domain: i.domain }))).toEqual([
      { id: 'studio_prompt_edit', domain: 'visual_media' },
      { id: 'assess_visual_opportunities', domain: 'visual_media' },
    ]);
    expect(parsed?.rejectedLegacyIds).toEqual(['query_story']);
    expect(parsed?.unknownIds).toEqual(['nonexistent_tool']);

    const { container } = render(<AgentToolCard result={englishFallbackResult} />);
    expect(container.querySelector('.agent-tool-card-summary')?.textContent).toBe(
      '已启用 1 项：协作编辑生图提示词',
    );
    fireEvent.click(container.querySelector('.agent-tool-card-header') as HTMLElement);
    const text =
      container.querySelector('[data-testid="agent-discover-tools-detail"]')?.textContent ?? '';
    expect(text).toContain('生图与视觉');
    expect(text).toContain('评估配图与视觉机会');
    expect(text).toContain('未找到对应能力：nonexistent_tool');
    expect(text).not.toContain('```json');
    expect(text).not.toContain('visual_media');
  });

  it('en-US 语境下完整输出英文友好文案，且错误输出保留常规错误态渲染', () => {
    useAppStore.setState({ resolvedLocale: 'en-US' } as any);

    const enResult = {
      toolName: 'discover_tools',
      metadata: {
        ok: true,
        domain: 'visual_media',
        query: 'cover',
        catalogCount: 1,
        catalogItems: [
          {
            id: 'propose_visual_generation',
            domain: 'visual_media',
            summary: 'Create a visual proposal for author approval.',
          },
        ],
        expandedToolIds: [],
      },
    };
    const { container, unmount } = render(<AgentToolCard result={enResult} />);
    expect(container.querySelector('.agent-tool-card-name')?.textContent).toBe(
      'Find available tools',
    );
    expect(container.querySelector('.agent-tool-card-summary')?.textContent).toBe(
      'Found 1 in Visuals & media for "cover"',
    );
    fireEvent.click(container.querySelector('.agent-tool-card-header') as HTMLElement);
    const text =
      container.querySelector('[data-testid="agent-discover-tools-detail"]')?.textContent ?? '';
    expect(text).toContain('Related capabilities found (1)');
    expect(text).toContain('Visuals & media');
    expect(text).toContain('Propose visual generation');
    expect(text).not.toContain('visual_media');
    unmount();

    const errRender = render(
      <AgentToolCard
        result={{ toolName: 'discover_tools', output: 'Error: discovery unavailable' }}
      />,
    );
    expect(errRender.container.querySelector('.agent-tool-card--error')).not.toBeNull();
    fireEvent.click(errRender.container.querySelector('.agent-tool-card-header') as HTMLElement);
    expect(errRender.container.querySelector('.agent-tool-card-output')?.textContent).toContain(
      'discovery unavailable',
    );
  });

  it('sanitizeDiscoverToolDescription 清除原始领域枚举、Level-2 与 JSON Schema 片段', () => {
    const raw =
      '两级渐进披露发现入口：按领域（writing/plot_structure/world_settings/atlas/research/visual_media/cocreation/workflow_git）或关键词检索工具清单，并按 toolIds 展开完整 JSON Schema 供后续调用。```json\n{"type":"object"}\n```';
    const cleaned = sanitizeDiscoverToolDescription(raw);
    expect(cleaned).not.toContain('plot_structure');
    expect(cleaned).not.toContain('visual_media');
    expect(cleaned).not.toContain('JSON Schema');
    expect(cleaned).not.toContain('```');
  });
});
