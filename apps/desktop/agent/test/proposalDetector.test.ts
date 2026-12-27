import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeepInquiryProposalPayload } from '@closure/shared-contracts';
import {
  buildDeepInquiryProtocolSegment,
  buildSlashIntentAugmentation,
  extractDeepInquiryProposals,
  formatDeepInquiryProposalBlock,
  parseDeepInquirySlashIntent,
} from '../src/inquiry/proposalDetector';
import {
  RESIDENT_LEVEL1_TOOL_IDS,
  classifyDisclosureDomain,
  inferAutoExpandedDisclosureTools,
} from '../src/tool/progressiveDisclosure';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { sanitizeConsultationChildTools } from '../src/tool/chain-consultation-tools';
import { classifyTool, filterToolsForPolicy } from '../src/runtime/toolPolicy';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { closeDb } from '../src/agent/persistence';

const tempDirs: string[] = [];

function createTempProject(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-proposal-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    closeDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('proposalDetector — /research 与 /read 斜杠意图及 <DEEP_INQUIRY_PROPOSAL> 解析器', () => {
  it('准确识别 /research <topic> 与 /read <doc> [focusPrompt]（含引号路径与非匹配普通文本隔离）', () => {
    expect(parseDeepInquirySlashIntent('/research 北境盐铁专卖与走私暗线推演')).toEqual({
      kind: 'research',
      topic: '北境盐铁专卖与走私暗线推演',
      raw: '/research 北境盐铁专卖与走私暗线推演',
    });

    const upperInput = '  /RESEARCH   第二卷王朝财政崩盘推演  ';
    expect(parseDeepInquirySlashIntent(upperInput)).toEqual({
      kind: 'research',
      topic: '第二卷王朝财政崩盘推演',
      raw: upperInput,
    });

    expect(parseDeepInquirySlashIntent('/read doc-history-01 重点摘录驿站制度与马政')).toEqual({
      kind: 'read',
      targetDoc: 'doc-history-01',
      focusPrompt: '重点摘录驿站制度与马政',
      raw: '/read doc-history-01 重点摘录驿站制度与马政',
    });

    const quotedInput = '/read "参考资料/宋代茶马司考.pdf" 第三章边贸税制';
    expect(parseDeepInquirySlashIntent(quotedInput)).toEqual({
      kind: 'read',
      targetDoc: '参考资料/宋代茶马司考.pdf',
      focusPrompt: '第三章边贸税制',
      raw: quotedInput,
    });

    expect(parseDeepInquirySlashIntent('/read doc-only')).toEqual({
      kind: 'read',
      targetDoc: 'doc-only',
      raw: '/read doc-only',
    });

    // 空参、其它斜杠指令、普通自然语言均不误判
    expect(parseDeepInquirySlashIntent('/research   ')).toBeUndefined();
    expect(parseDeepInquirySlashIntent('/read   ')).toBeUndefined();
    expect(parseDeepInquirySlashIntent('/skill worldbuilding')).toBeUndefined();
    expect(parseDeepInquirySlashIntent('帮我查一下 /research 的用法')).toBeUndefined();
  });

  it('extractDeepInquiryProposals 支持标准块与代码围栏块剥离，且对畸形 JSON / 非法 Schema 零抛错安全忽略', () => {
    const validProposal: DeepInquiryProposalPayload = {
      proposalId: 'prop-salt-01',
      title: '北境盐法与黑市利益链深度推演',
      reasonSummary: '涉及三大世家、边军军饷与私盐暗线三层交叉约束，适合多角色并行考据与推演。',
      rootQuestion: '若朝廷强行改行票盐法，北境边军与三大盐商世家的利益均衡会如何破裂？',
      scenarioId: 'worldbuilding',
      genrePreset: 'worldbuilding-progressive',
      estimatedMinutes: 6,
      suggestedSisters: 4,
      relatedDocsCount: 3,
    };

    const markdown = [
      '我先为你梳理初步脉络（下方将附上 `<DEEP_INQUIRY_PROPOSAL>` 轻量卡片）：目前北境军饷六成仰赖盐引折色。',
      '',
      formatDeepInquiryProposalBlock(validProposal),
      '',
      '<DEEP_INQUIRY_PROPOSAL>',
      '{ "brokenJson": true, ',
      '</DEEP_INQUIRY_PROPOSAL>',
      '',
      '<DEEP_INQUIRY_PROPOSAL>',
      '```json',
      JSON.stringify({ proposalId: 'missing-required-fields' }),
      '```',
      '</DEEP_INQUIRY_PROPOSAL>',
      '',
      '你可以点击上方卡片一键启动深度研究，或直接在对话里继续讨论。',
    ].join('\n');

    const extracted = extractDeepInquiryProposals(markdown);
    expect(extracted.proposals).toHaveLength(1);
    expect(extracted.proposals[0]).toEqual(validProposal);
    expect(extracted.ignoredCount).toBe(2);
    expect(extracted.cleanMarkdown).toContain(
      '我先为你梳理初步脉络（下方将附上 `<DEEP_INQUIRY_PROPOSAL>` 轻量卡片）',
    );
    expect(extracted.cleanMarkdown).not.toContain('</DEEP_INQUIRY_PROPOSAL>');
    expect(extracted.cleanMarkdown).toContain('你可以点击上方卡片一键启动深度研究');

    // 验证斜杠意图辅助模板内嵌的示例提议块自身 100% 符合 deepInquiryProposalPayloadSchema
    const researchAug = buildSlashIntentAugmentation(
      parseDeepInquirySlashIntent('/research 测试课题')!,
    );
    expect(extractDeepInquiryProposals(researchAug).proposals).toHaveLength(1);
    const readAug = buildSlashIntentAugmentation(
      parseDeepInquirySlashIntent('/read doc-1 重点章节')!,
    );
    expect(extractDeepInquiryProposals(readAug).proposals).toHaveLength(1);
  });

  it('buildDeepInquiryProtocolSegment 区分普通模式与创作模式（creationMode）提示词引导，且示例符合 Schema', () => {
    const normalSeg = buildDeepInquiryProtocolSegment({ creationMode: false });
    expect(normalSeg).toContain('card_board_dispatch');
    expect(normalSeg).toContain('card_board_consult');
    expect(normalSeg).toContain('<DEEP_INQUIRY_PROPOSAL>');
    expect(normalSeg).toContain('日常对话默认零打扰');

    const creationSeg = buildDeepInquiryProtocolSegment({ creationMode: true });
    expect(creationSeg).toContain('当前已开启「创作模式」');
    expect(extractDeepInquiryProposals(creationSeg).proposals).toHaveLength(1);
  });

  it('接入 workflow.ts：发送 /research 与 /read 时向当轮模型注入斜杠意图增强，同时保持持久化用户气泡干净无污染', async () => {
    const projectPath = createTempProject();
    const capturedSystems: string[] = [];
    const capturedUserTexts: string[] = [];

    const proposalBlock = formatDeepInquiryProposalBlock({
      proposalId: 'prop-workflow-1',
      title: '宗门灵石通胀机制推演',
      reasonSummary: '跨三卷经济体系联动分析',
      rootQuestion: '下品灵石矿枯竭如何传导至外门弟子晋升体系？',
      scenarioId: 'worldbuilding',
      genrePreset: 'worldbuilding-progressive',
      estimatedMinutes: 5,
      suggestedSisters: 3,
    });

    const runtime = createWorkflowRuntime({
      generate: vi.fn(async (messages, system) => {
        if (typeof system === 'string') capturedSystems.push(system);
        for (const m of messages) {
          if (m.role === 'user' && typeof m.content === 'string') {
            capturedUserTexts.push(m.content);
          }
        }
        return {
          content: `好的，已为你整理研究提议：\n\n${proposalBlock}`,
          finishReason: 'stop' as const,
        };
      }),
    });

    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
    });
    expect(runtime.setSessionCreationMode(session.id, true)).toBe(true);

    const slashInput = '/research 下品灵石矿枯竭如何传导至外门弟子晋升体系？';
    const response = await runtime.sendMessage({
      sessionId: session.id,
      content: slashInput,
    });

    // 1) Leader 系统提示词已装配创作模式提议协议与 CardOwner 看板工具说明
    const fullSystem = capturedSystems.join('\n');
    expect(fullSystem).toContain('<DEEP_INQUIRY_PROPOSAL>');
    expect(fullSystem).toContain('当前已开启「创作模式」');
    expect(fullSystem).toContain('card_board_dispatch');

    // 2) 模型收到的当轮输入已注入斜杠意图增强指令
    const expectedAugmentation = buildSlashIntentAugmentation(
      parseDeepInquirySlashIntent(slashInput)!,
    );
    expect(capturedUserTexts.some((t) => t.includes(expectedAugmentation))).toBe(true);

    // 3) 持久化到会话历史中的用户原始消息保持干净原样，不混入系统增强尾巴
    const loaded = runtime.getSession(session.id);
    const persistedUserMessages =
      loaded?.messages.filter(
        (m) =>
          m.role === 'user' && m.kind !== 'session_state_note' && m.kind !== 'methodology_nudge',
      ) ?? [];
    expect(persistedUserMessages).toHaveLength(1);
    expect(persistedUserMessages[0].content).toBe(slashInput);

    // 4) 助手产出的提议块可被安全提取与剥离
    const assistantMsg = response.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg).toBeDefined();
    const parsed = extractDeepInquiryProposals(assistantMsg!.content);
    expect(parsed.proposals).toHaveLength(1);
    expect(parsed.proposals[0].proposalId).toBe('prop-workflow-1');
  });

  it('Chat-First 深度共读：/read 携带 docIds、L1 工具数恒定 30、L2 自动展开及工具权限门禁全覆盖', () => {
    const readAug = buildSlashIntentAugmentation(
      parseDeepInquirySlashIntent('/read inbox/宋代盐政考.pdf 核对盐引条款')!,
    );
    const extracted = extractDeepInquiryProposals(readAug);
    expect(extracted.proposals).toHaveLength(1);
    expect(extracted.proposals[0].scenarioId).toBe('deep-read');
    expect(extracted.proposals[0].docIds).toEqual(['inbox/宋代盐政考.pdf']);

    const protoSeg = buildDeepInquiryProtocolSegment({ creationMode: false });
    expect(protoSeg).toContain('deep_reading_start');
    expect(protoSeg).toContain('deep_reading_read');
    expect(protoSeg).toContain('docIds');

    // Level-1 resident invariant === 30 and deep_reading_* stays L2 deferred
    expect(RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);
    expect((RESIDENT_LEVEL1_TOOL_IDS as readonly string[]).includes('deep_reading_start')).toBe(
      false,
    );
    expect((RESIDENT_LEVEL1_TOOL_IDS as readonly string[]).includes('deep_reading_read')).toBe(
      false,
    );
    expect(classifyDisclosureDomain('deep_reading_start')).toBe('research');
    expect(classifyDisclosureDomain('deep_reading_read')).toBe('research');

    // Auto-disclosure triggers on deep-reading / attachment prompts
    const autoZh = inferAutoExpandedDisclosureTools({
      userText: '帮我精读 inbox/史料.pdf 里的税制条文',
    });
    expect(autoZh).toContain('deep_reading_start');
    expect(autoZh).toContain('deep_reading_read');
    const autoSlash = inferAutoExpandedDisclosureTools({
      userText: '/read materials/doc.docx',
    });
    expect(autoSlash).toContain('deep_reading_start');
    expect(autoSlash).toContain('deep_reading_read');
    const unrelated = inferAutoExpandedDisclosureTools({
      userText: '把第三章主角对白改得更克制一点',
    });
    expect(unrelated).not.toContain('deep_reading_start');
    expect(unrelated).not.toContain('deep_reading_read');

    // Tool policy & consultation child guard
    registerBuiltinTools();
    expect(classifyTool('deep_reading_start')).toBe('read');
    expect(classifyTool('deep_reading_read')).toBe('read');
    const allTools = registry.all();
    expect(allTools.length).toBeGreaterThan(30);

    const readonlyIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'readonly',
      sessionRole: 'primary',
    }).map((t) => t.id);
    expect(readonlyIds).not.toContain('deep_reading_start');
    expect(readonlyIds).toContain('deep_reading_read');

    const skillReadonlyIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'execution',
      activeSkillPermission: 'readonly',
      sessionRole: 'primary',
    }).map((t) => t.id);
    expect(skillReadonlyIds).not.toContain('deep_reading_start');
    expect(skillReadonlyIds).toContain('deep_reading_read');

    const childIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'execution',
      sessionRole: 'child',
    }).map((t) => t.id);
    expect(childIds).not.toContain('deep_reading_start');
    expect(childIds).not.toContain('deep_reading_read');

    const chapterChainIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'execution',
      sessionRole: 'primary',
      workflowId: 'chapter-chain',
    }).map((t) => t.id);
    expect(chapterChainIds).not.toContain('deep_reading_start');
    expect(chapterChainIds).not.toContain('deep_reading_read');

    expect(
      sanitizeConsultationChildTools(['deep_reading_start', 'deep_reading_read', 'recall_story']),
    ).toEqual(['recall_story']);
  });
});
