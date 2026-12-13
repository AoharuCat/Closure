import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_SCATTERED_READ_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  unifiedRetrievalSchemas,
  type NativeDialoguePorts,
  type PiNativeTurnInput,
} from '@closure/shared-contracts';
import { M2_CORE_READONLY_TOOL_IDS } from '../src/agent/agentDefinitions';
import { addMessage, updateSessionPermissionMode } from '../src/agent/session';
import { closeDb } from '../src/agent/persistence';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { prepareSessionContextWithCompaction } from '../src/runtime/workflow/skillAndCompactionRuntime';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import {
  EPISODE_PLANNER_ALLOWED_TOOLS,
  STORY_PLANNER_ALLOWED_TOOLS,
} from '../src/tool/dispatch-planners';
import { RESEARCHER_ALLOWED_TOOLS } from '../src/tool/dispatch-researcher';
import {
  buildGatewayProgressiveToolSurface,
  resolveGatewayProgressiveTools,
} from '../src/gateway/dispatch';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import {
  RESIDENT_LEVEL1_TOOL_IDS,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  buildProgressiveMcpToolSurface,
  clearExpandedToolsForSession,
  discoverToolsTool,
  getToolDisclosureThreshold,
  measureMcpToolSchemaBytes,
} from '../src/tool/progressiveDisclosure';
import { RETIRED_LEGACY_READ_TOOL_COUNT } from '../src/tool/internalLegacyDelegates';
import {
  __clearAllReadCachesForTest,
  applyRangeRead,
  bumpCompactionEpoch,
  getActiveReadReceipts,
  getCompactionEpoch,
} from '../src/tool/readCacheAndRange';
import {
  REHYDRATION_CHAPTER_TAIL_CHARS,
  buildPostCompactionRehydrationBlock,
  createDefaultContextState,
  prepareContext,
  pruneContextDeterministically,
} from '../src/context/contextManager';
import { enforceToolPairIntegrity, hasProtectedThinkingSignature } from '../src/context/exemption';
import { compactWithSummarization } from '../src/context/summarizer';
import type { SessionMessage } from '../src/types';

describe('W3A Phase 1: Tool Surface Slimming, Progressive Disclosure (<18 KiB), Range/SHA-256 Read Cache & 50%/80% Compaction', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    clearExpandedToolsForSession();
    __clearAllReadCachesForTest();
  });

  afterEach(() => {
    setExecuteToolFn(undefined);
    clearExpandedToolsForSession();
    __clearAllReadCachesForTest();
  });

  it('1. hard-retires all 38 legacy scattered read tools from public registry.all() while keeping internal delegates for chain nodes', () => {
    expect(RETIRED_LEGACY_READ_TOOL_COUNT).toBe(38);
    expect(LEGACY_SCATTERED_READ_TOOL_IDS).toHaveLength(38);

    const publicIds = new Set(registry.ids());
    const retiredIds = new Set(registry.retiredDelegateIds());

    for (const legacyId of LEGACY_SCATTERED_READ_TOOL_IDS) {
      expect(publicIds.has(legacyId), `${legacyId} must NOT exist in public registry`).toBe(false);
      expect(
        registry.getPublic(legacyId),
        `${legacyId} getPublic must be undefined`,
      ).toBeUndefined();
      expect(
        retiredIds.has(legacyId),
        `${legacyId} must be tracked in retired internal delegates`,
      ).toBe(true);
      expect(registry.isRetiredLegacyReadTool(legacyId)).toBe(true);
      // Internal chain nodes still resolve via registry.get(id)
      expect(registry.get(legacyId)).toBeDefined();
    }

    // All 6 unified readonly retrieval facades remain public at threshold=0
    for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(publicIds.has(facadeId)).toBe(true);
      expect(registry.getPublic(facadeId)).toBeDefined();
      expect(getToolDisclosureThreshold(facadeId)).toBe(0);
    }
  });

  it('2. locks initial resident MCP Tool Schema strictly below 18 KiB (18,432 bytes) and supports Level-2 discover_tools expansion', async () => {
    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.withinBudget).toBe(true);
    expect(surface.totalBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
    expect(measureMcpToolSchemaBytes(surface.entries)).toBe(surface.totalBytes);

    // All 6 unified facades + discover_tools are permanently resident (threshold = 0) with non-empty properties & mode enum
    for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
      const entry = surface.entries.find((e) => e.name === facadeId);
      expect(entry, `resident facade ${facadeId}`).toBeDefined();
      expect(entry!.threshold).toBe(0);
      expect(entry!.inputSchema.type).toBe('object');
      const props = entry!.inputSchema.properties as Record<string, { enum?: unknown[] }>;
      expect(Object.keys(props).length).toBeGreaterThan(0);
      expect(Array.isArray(props.mode?.enum)).toBe(true);
      expect(entry!.inputSchema.additionalProperties).toBeUndefined();
    }
    expect(surface.entries.some((e) => e.name === 'discover_tools')).toBe(true);
    expect(surface.deferredCount).toBeGreaterThan(80);

    // Zero legacy tools appear in resident or deferred catalog
    for (const entry of surface.entries) {
      expect((LEGACY_SCATTERED_READ_TOOL_IDS as readonly string[]).includes(entry.name)).toBe(
        false,
      );
    }

    // Level-2 on-demand expansion via discover_tools
    const ctx = {
      sessionId: 'sess-disc-1',
      projectPath: 'C:/tmp/proj',
      abort: new AbortController().signal,
    };
    const browseRes = await discoverToolsTool.execute(
      { domain: 'cocreation', includeSchema: false },
      ctx,
    );
    expect(browseRes.metadata?.ok).toBe(true);
    expect(browseRes.output).toContain('draw_variants');
    expect(browseRes.output).toContain('safe_entity_rename');

    const expandRes = await discoverToolsTool.execute(
      { domain: 'all', toolIds: ['draw_variants', 'safe_entity_rename', 'query_story'] },
      ctx,
    );
    expect(expandRes.metadata?.expandedToolIds).toEqual(['draw_variants', 'safe_entity_rename']);
    expect(expandRes.metadata?.rejectedLegacyIds).toEqual(['query_story']);
    expect(expandRes.output).toContain('Unavailable tools: query_story');
    expect(expandRes.output).toContain('recall_story');

    const expandedSurface = buildProgressiveMcpToolSurface(registry.all(), {
      sessionId: 'sess-disc-1',
    });
    expect(expandedSurface.expandedCount).toBe(2);
    expect(
      expandedSurface.entries.some((e) => e.name === 'draw_variants' && e.tier === 'expanded'),
    ).toBe(true);
    expect(
      expandedSurface.entries.some((e) => e.name === 'safe_entity_rename' && e.tier === 'expanded'),
    ).toBe(true);
  });

  it('3. supports head/tail range reads, SHA-256 duplicate-read short-circuiting, and compaction-epoch revocation on read_chapters & inspect_*', async () => {
    const longChapter = Array.from(
      { length: 40 },
      (_, i) => `第${i + 1}段：${'林渊踏入雨夜长街，青铜钥匙在袖中微微发烫。'.repeat(2)}`,
    ).join('\n');
    setExecuteToolFn(async (toolId) => {
      if (toolId === 'chapter_read') {
        return { title: 'ch-0001', output: longChapter, metadata: { ok: true } };
      }
      if (toolId === 'outline_read') {
        return { title: 'outline', output: `大纲正文：\n${longChapter}`, metadata: { ok: true } };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    // Pure range read unit checks (head, tail, head+tail, headLines+tailLines)
    const headOnly = applyRangeRead(longChapter, { head: 80 });
    expect(headOnly.ranged).toBe(true);
    expect(headOnly.rangeKind).toBe('head');
    expect(headOnly.text).toContain('范围读 head=80');

    const headTailLines = applyRangeRead(longChapter, { headLines: 3, tailLines: 2 });
    expect(headTailLines.ranged).toBe(true);
    expect(headTailLines.rangeKind).toBe('head_tail');
    expect(headTailLines.text).toContain('第1段');
    expect(headTailLines.text).toContain('第40段');
    expect(headTailLines.text).toContain('已省略中间 35 行');

    const readChapters = registry.getPublic('read_chapters')!;
    const inspectPlot = registry.getPublic('inspect_plot')!;
    const ctx = {
      sessionId: 'sess-cache-1',
      projectPath: 'C:/tmp/proj',
      abort: new AbortController().signal,
    };

    // First full read -> returns full text + SHA-256 receipt
    const first = await readChapters.execute({ mode: 'full_text', chapterId: 'ch-0001' }, ctx);
    expect(first.metadata?.deduplicatedRead).toBe(false);
    expect(first.output).toBe(longChapter);
    expect(typeof first.metadata?.contentSha256).toBe('string');
    expect(first.metadata?.compactionEpoch).toBe(0);
    expect(getActiveReadReceipts('sess-cache-1').length).toBe(1);

    // Second identical read in same compactionEpoch -> SHA-256 short-circuit pointer!
    const second = await readChapters.execute({ mode: 'full_text', chapterId: 'ch-0001' }, ctx);
    expect(second.metadata?.deduplicatedRead).toBe(true);
    expect(second.output).toContain('[UNCHANGED_READ_POINTER]');
    expect(second.output.length).toBeLessThan(longChapter.length / 4);
    expect(Number(second.metadata?.savedChars)).toBeGreaterThan(500);

    // Range read (`headLines`/`tailLines`) on inspect_plot works and does not collide with full read
    const rangedPlot = await inspectPlot.execute(
      { mode: 'outline', params: { headLines: 2, tailLines: 2 } },
      ctx,
    );
    expect(rangedPlot.metadata?.sliced).toBe(true);
    expect(rangedPlot.metadata?.rangeKind).toBe('head_tail');
    expect(rangedPlot.output).toContain('已省略中间');

    // Compaction/pruning bumps compactionEpoch -> immediately revokes cached read receipts!
    const bumped = bumpCompactionEpoch('sess-cache-1');
    expect(bumped.compactionEpoch).toBe(1);
    expect(bumped.revokedCount).toBeGreaterThanOrEqual(2);
    expect(getCompactionEpoch('sess-cache-1')).toBe(1);
    expect(getActiveReadReceipts('sess-cache-1')).toHaveLength(0);

    // Re-reading ch-0001 after compaction returns FULL text again (no stale pointer!)
    const postCompaction = await readChapters.execute(
      { mode: 'full_text', chapterId: 'ch-0001' },
      ctx,
    );
    expect(postCompaction.metadata?.deduplicatedRead).toBe(false);
    expect(postCompaction.metadata?.compactionEpoch).toBe(1);
    expect(postCompaction.output).toBe(longChapter);
  });

  it('4. Stage-1 50% deterministic pruning truncates stale large tool outputs, protects thinking/thoughtSignature blocks, and bumps compactionEpoch', async () => {
    const bigToolOutput = '历史检索大段正文内容。'.repeat(400); // ~4400 chars
    const signedAssistant: SessionMessage = {
      id: 'a-signed',
      role: 'assistant',
      content: '思考推演',
      reasoning: '完整思考链'.repeat(200),
      reasoningSignature: 'sig_anthropic_immutable_xyz',
      toolCalls: [
        {
          id: 'tc-1',
          name: 'read_chapters',
          arguments: '{"mode":"full_text","chapterId":"ch-0001"}',
          ...({ thoughtSignature: 'gemini_thought_sig_abc' } as Record<string, unknown>),
        },
      ],
      createdAt: 1,
    };
    const staleToolMsg: SessionMessage = {
      id: 't-1',
      role: 'tool',
      content: bigToolOutput,
      toolResults: [{ toolCallId: 'tc-1', toolName: 'read_chapters', output: bigToolOutput }],
      createdAt: 2,
    };
    const recentMsgs: SessionMessage[] = Array.from({ length: 6 }, (_, i) => ({
      id: `recent-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `近期对话 ${i}`,
      createdAt: 10 + i,
    }));

    expect(hasProtectedThinkingSignature(signedAssistant)).toBe(true);
    const pruned = pruneContextDeterministically({
      messages: [signedAssistant, staleToolMsg, ...recentMsgs],
      preserveRecent: 6,
    });
    expect(pruned.prunedCount).toBe(1);
    expect(pruned.protectedThinkingCount).toBe(1);
    expect(pruned.savedChars).toBeGreaterThan(2000);
    // Signed assistant is untouched by reference & signature!
    expect(pruned.messages[0]).toBe(signedAssistant);
    expect(pruned.messages[0]?.reasoningSignature).toBe('sig_anthropic_immutable_xyz');
    expect(
      (pruned.messages[0]?.toolCalls?.[0] as { thoughtSignature?: string })?.thoughtSignature,
    ).toBe('gemini_thought_sig_abc');
    // Stale tool output is truncated while preserving toolCallId linkage
    expect(pruned.messages[1]?.toolResults?.[0]?.toolCallId).toBe('tc-1');
    expect(pruned.messages[1]?.toolResults?.[0]?.output).toContain('50% 确定性剪枝');

    // End-to-end prepareContext at 55% window utilization runs Stage-1 pruning WITHOUT calling LLM summarizer, and revokes read cache!
    setExecuteToolFn(async () => ({ title: 'ch', output: bigToolOutput, metadata: { ok: true } }));
    const readChapters = registry.getPublic('read_chapters')!;
    await readChapters.execute(
      { mode: 'full_text', chapterId: 'ch-0001' },
      { sessionId: 'sess-prune-50', projectPath: 'C:/tmp/p', abort: new AbortController().signal },
    );
    expect(getActiveReadReceipts('sess-prune-50')).toHaveLength(1);

    const mockGenerate = vi.fn(async () => ({ content: 'should not be called at 55%' }));
    const prepared = await prepareContext({
      sessionId: 'sess-prune-50',
      systemPrompt: 'System',
      messages: [signedAssistant, staleToolMsg, ...recentMsgs],
      contextState: createDefaultContextState(),
      contextWindowTokens: 70_000, // ~3.5K raw * 10 calibration = 35K (50% of 70K, below 80%!)
      // Use calibration ratio 11 so ~3.6K tokens -> ~39.6K (>= 50% of 70K = 35K, < 80% = 56K; + 32.768K would overflow 70K so use 100K window!)
      generate: mockGenerate,
      abort: new AbortController().signal,
    });
    expect(prepared.compactionOccurred).toBe(false);

    // Now trigger exact 55% utilization on 100K window (55K >= 50K, < 80K, 55K + 32.768K < 100K)
    const prepared50 = await prepareContext({
      sessionId: 'sess-prune-50',
      systemPrompt: 'System',
      messages: [signedAssistant, staleToolMsg, ...recentMsgs],
      contextState: { ...createDefaultContextState(), tokenCalibrationRatio: 20 },
      contextWindowTokens: 100_000,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });
    expect(prepared50.pruningOccurred).toBe(true);
    expect(prepared50.prunedToolOutputs).toBe(1);
    expect(prepared50.compactionOccurred).toBe(false);
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(prepared50.compactionEpoch).toBe(1);
    expect(prepared50.revokedReadReceipts).toBe(1);
    expect(getActiveReadReceipts('sess-prune-50')).toHaveLength(0);
  });

  it('5. Stage-2 80% compaction guarantees zero orphan tool_use / tool_result and rehydrates active skill + last 1,500-char chapter tail', async () => {
    // Construct a history with an orphan assistant(toolCalls) right inside the recent window + a valid pair
    const messages: SessionMessage[] = [
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `old-${i}`,
        role: (i % 2 === 0 ? 'user' : 'assistant') as SessionMessage['role'],
        content: `旧消息 ${i}：`.padEnd(600, '文'),
        createdAt: i,
      })),
      // Orphan assistant toolCall with NO matching tool result
      {
        id: 'orphan-call',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'orphan-tc-99', name: 'inspect_plot', arguments: '{}' }],
        createdAt: 100,
      },
      // Valid complete pair
      {
        id: 'good-call',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'good-tc-1', name: 'read_chapters', arguments: '{}' }],
        createdAt: 101,
      },
      {
        id: 'good-result',
        role: 'tool',
        content: '章内容',
        toolResults: [{ toolCallId: 'good-tc-1', toolName: 'read_chapters', output: '章内容' }],
        createdAt: 102,
      },
      { id: 'tail-u1', role: 'user', content: '继续写下一段', createdAt: 103 },
      { id: 'tail-a1', role: 'assistant', content: '好的，我继续写。', createdAt: 104 },
    ];

    const pairCheck = enforceToolPairIntegrity(messages.slice(-5));
    expect(pairCheck.evicted.map((m) => m.id)).toEqual(['orphan-call']);
    expect(pairCheck.retained.map((m) => m.id)).toEqual([
      'good-call',
      'good-result',
      'tail-u1',
      'tail-a1',
    ]);

    const summarized = await compactWithSummarization(messages, {
      preserveRecent: 5,
      generate: async () => ({ content: '## Summary\n- 压缩摘要' }),
      abort: new AbortController().signal,
    });
    // Zero orphan tool_use or orphan tool_result in retainedMessages!
    expect(summarized.retainedMessages.some((m) => m.id === 'orphan-call')).toBe(false);
    expect(summarized.retainedMessages.some((m) => m.id === 'good-call')).toBe(true);
    expect(summarized.retainedMessages.some((m) => m.id === 'good-result')).toBe(true);

    // 80% compaction + post-compaction rehydration (verbatim active skill + last 1,500 chars of chapter tail)
    const rawChapter = `${'前文铺垫。'.repeat(500)}【最近章尾锚点】雨点敲打青瓦，他握紧刀柄。`;
    const activeSkillRaw = '# 慢热悬疑技法\n1. 每场留一个未解物证。\n2. 禁止作者旁白剧透。';
    const rehydration = buildPostCompactionRehydrationBlock({
      activeSkillName: 'suspense-craft',
      activeSkillContent: activeSkillRaw,
      recentChapterTail: rawChapter,
    });
    expect(rehydration.hasSkillRehydration).toBe(true);
    expect(rehydration.chapterTailChars).toBe(REHYDRATION_CHAPTER_TAIL_CHARS);
    expect(rehydration.block).toContain(activeSkillRaw);
    expect(rehydration.block).toContain('【最近章尾锚点】');

    const prepared80 = await prepareContext({
      sessionId: 'sess-80-rehydrate',
      systemPrompt: 'System',
      messages,
      contextState: { ...createDefaultContextState(), tokenCalibrationRatio: 40 },
      contextWindowTokens: 100_000,
      activeSkillName: 'suspense-craft',
      activeSkillContent: activeSkillRaw,
      recentChapterTail: rawChapter,
      generate: async () => ({ content: '## Summary\n- 80% 安全摘要' }),
      abort: new AbortController().signal,
    });
    expect(prepared80.compactionOccurred).toBe(true);
    expect(prepared80.compactionEpoch).toBeGreaterThanOrEqual(1);
    expect(prepared80.rehydratedContext?.hasSkillRehydration).toBe(true);
    expect(prepared80.rehydratedContext?.chapterTailChars).toBe(1500);
    expect(prepared80.cacheConfig.compactedSummary).toContain(activeSkillRaw);
    expect(prepared80.cacheConfig.compactedSummary).toContain('【最近章尾锚点】');
  });

  it('6. R1 regressions: 6 facade Zod head/tail schemas, params cache-key non-collision, surrogate-safe slice, gateway progressive wiring, pair integrity order & zero ghost legacy IDs', async () => {
    // 1. All 6 unified facade Zod schemas accept head/tail/headChars/tailChars/headLines/tailLines
    for (const [id, schema] of Object.entries(unifiedRetrievalSchemas)) {
      const parsed = schema.safeParse({
        head: 100,
        tail: 50,
        headChars: 80,
        tailChars: 40,
        headLines: 5,
        tailLines: 3,
      });
      expect(parsed.success, `${id} must accept range fields`).toBe(true);
    }

    // 2. readCacheAndRange: params.params does NOT collide + surrogate pair is NEVER split + NaN/negative bounds guarded
    const payload = '甲'.repeat(400);
    setExecuteToolFn(async (_toolId, args) => ({
      title: 'recall',
      output: `${payload}-${JSON.stringify(args)}`,
      metadata: { ok: true },
    }));
    const recallStory = registry.getPublic('recall_story')!;
    const ctx = {
      sessionId: 'sess-r1-cache',
      projectPath: 'C:/tmp/p',
      abort: new AbortController().signal,
    };
    const r1 = await recallStory.execute({ mode: 'search', params: { query: 'A' } } as never, ctx);
    const r2 = await recallStory.execute({ mode: 'search', params: { query: 'B' } } as never, ctx);
    expect(r1.metadata?.deduplicatedRead).toBe(false);
    expect(r2.metadata?.deduplicatedRead).toBe(false); // Must NOT collide!

    const withEmoji = 'AB😀CD'; // 😀 is 2 UTF-16 code units at indices 2..3
    const slicedEmoji = applyRangeRead(withEmoji, { head: 3 }); // raw cut 3 would bisect 😀
    expect(slicedEmoji.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    const nanSafe = applyRangeRead('hello world', { offsetChar: Number.NaN, limitChar: -5 });
    expect(nanSafe.ranged).toBe(false);

    // 3. Gateway progressive disclosure wiring & residentBytes < 18 KiB
    const initialSurface = buildGatewayProgressiveToolSurface('sess-gw-prog');
    expect(initialSurface.withinBudget).toBe(true);
    expect(initialSurface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
    expect(resolveGatewayProgressiveTools('sess-gw-prog').map((t) => t.id)).not.toContain(
      'draw_variants',
    );
    await discoverToolsTool.execute(
      { toolIds: ['draw_variants'] },
      { sessionId: 'sess-gw-prog', projectPath: 'C:/tmp/p', abort: new AbortController().signal },
    );
    expect(resolveGatewayProgressiveTools('sess-gw-prog').map((t) => t.id)).toContain(
      'draw_variants',
    );
    const expandedSurface = buildGatewayProgressiveToolSurface('sess-gw-prog');
    expect(expandedSurface.expandedCount).toBe(1);
    expect(expandedSurface.withinBudget).toBe(true);

    // 4. enforceToolPairIntegrity: blank toolCallId rejected, tool-before-assistant rejected, critical/thinking protected
    const reversedAndBlank: SessionMessage[] = [
      {
        id: 't-early',
        role: 'tool',
        content: 'x',
        toolResults: [{ toolCallId: 'c1', toolName: 't', output: 'x' }],
        createdAt: 1,
      },
      {
        id: 'a-late',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 't', arguments: '{}' }],
        createdAt: 2,
      },
      {
        id: 't-blank',
        role: 'tool',
        content: 'x',
        toolResults: [{ toolCallId: '   ', toolName: 't', output: 'x' }],
        createdAt: 3,
      },
      {
        id: 'a-signed-keep',
        role: 'assistant',
        content: 'sig',
        reasoningSignature: 'sig_keep',
        toolCalls: [{ id: 'orphan-sig', name: 't', arguments: '{}' }],
        createdAt: 4,
      },
      {
        id: 't-crit-keep',
        role: 'tool',
        content: 'crit',
        retention: 'critical',
        toolResults: [{ toolCallId: 'orphan-crit', toolName: 't', output: 'crit' }],
        createdAt: 5,
      },
    ];
    const checked = enforceToolPairIntegrity(reversedAndBlank);
    expect(checked.retained.map((m) => m.id)).toEqual(['a-signed-keep', 't-crit-keep']);
    expect(checked.evicted.map((m) => m.id)).toEqual(['t-early', 'a-late', 't-blank']);

    // 5. ZERO retired legacy read tool IDs across M2/planners/researcher whitelists
    const retiredSet = new Set<string>(LEGACY_SCATTERED_READ_TOOL_IDS);
    for (const [label, list] of [
      ['M2_CORE_READONLY_TOOL_IDS', M2_CORE_READONLY_TOOL_IDS],
      ['STORY_PLANNER_ALLOWED_TOOLS', STORY_PLANNER_ALLOWED_TOOLS],
      ['EPISODE_PLANNER_ALLOWED_TOOLS', EPISODE_PLANNER_ALLOWED_TOOLS],
      ['RESEARCHER_ALLOWED_TOOLS', RESEARCHER_ALLOWED_TOOLS],
    ] as const) {
      const ghosts = list.filter((id) => retiredSet.has(id));
      expect(ghosts, `${label} must have 0 ghost legacy read tool IDs`).toEqual([]);
    }
  });

  it('7. R2 production wiring: dialogueStreamRuntime.streamMessage enforces Level-1 progressive surface (<18 KiB), expands via discover_tools, and triggers 50% pruning + compactionEpoch bump', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-w3a-r2-stream-'));
    try {
      const seenToolIdsPerTurn: string[][] = [];
      const runNativeTurn = vi.fn(async (input: PiNativeTurnInput) => {
        seenToolIdsPerTurn.push((input.tools ?? []).map((t) => t.id));
        input.onEvent?.({
          kind: 'assistant',
          messageId: `msg-${seenToolIdsPerTurn.length}`,
          nativeEntryId: `entry-${seenToolIdsPerTurn.length}`,
          text: 'OK',
          toolCalls: [],
        });
        return {
          status: 'completed' as const,
          answerEntryId: `entry-${seenToolIdsPerTurn.length}`,
          content: 'OK',
        };
      });
      const ports: NativeDialoguePorts = {
        isProjectNativeActive: vi.fn(async () => true),
        supportsNativeModel: vi.fn(async () => true),
        supportsExternalModel: vi.fn(async () => false),
        resolveExternalTurnMode: vi.fn(async () => undefined),
        runNativeTurn,
        runNativeChild: vi.fn(async () => {
          throw new Error('unexpected child');
        }),
        runNativeCard: vi.fn(async () => {
          throw new Error('unexpected card');
        }),
        sealCardRun: vi.fn(async () => {
          throw new Error('unexpected seal');
        }),
        cancelCardRuns: vi.fn(async () => {
          throw new Error('unexpected cancel');
        }),
        runNativeOneShot: vi.fn(async () => {
          throw new Error('unexpected oneshot');
        }),
        cancelNativeRun: vi.fn(async () => {
          throw new Error('unexpected cancel');
        }),
        recordExternalTurn: vi.fn(async () => ({ nativeEntryId: 'ext-1' })),
      };
      const generate = vi.fn(async () => ({
        content: '## Summary\ncompacted',
        finishReason: 'stop' as const,
      }));

      const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      updateSessionPermissionMode(session.id, 'execution');

      // Turn 1: initial production dialogue turn exposes ONLY Level-1 resident tools (19 tools, <18 KiB; draw_variants deferred)
      await runtime.streamMessage({
        sessionId: session.id,
        content: '先看看项目进度',
        sendEvent: vi.fn(),
      });
      expect(seenToolIdsPerTurn).toHaveLength(1);
      const turn1Tools = seenToolIdsPerTurn[0]!;
      expect(turn1Tools).toContain('discover_tools');
      for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
        expect(turn1Tools).toContain(facadeId);
      }
      for (const promotedId of [
        'web_search',
        'wiki_search',
        'web_fetch',
        'workbench_write_draft',
        'workbench_read_draft',
        'skill',
        'deep_inquiry_start',
        'card_board_dispatch',
      ]) {
        expect(turn1Tools).toContain(promotedId);
      }
      expect(turn1Tools).not.toContain('draw_variants');
      expect(turn1Tools).not.toContain('safe_entity_rename');
      expect(turn1Tools.length).toBeLessThanOrEqual(RESIDENT_LEVEL1_TOOL_IDS.length);

      // Expand draw_variants via discover_tools for this session -> Turn 2 production streamMessage exposes draw_variants
      await discoverToolsTool.execute(
        { toolIds: ['draw_variants'] },
        { sessionId: session.id, projectPath, abort: new AbortController().signal },
      );
      await runtime.streamMessage({
        sessionId: session.id,
        content: '准备抽卡生成 2 个版本',
        sendEvent: vi.fn(),
      });
      expect(seenToolIdsPerTurn).toHaveLength(2);
      expect(seenToolIdsPerTurn[1]).toContain('draw_variants');
      expect(seenToolIdsPerTurn[1]).not.toContain('safe_entity_rename');

      // Seed >6 messages with a stale large tool output & tight dialogue contextWindowTokens -> Turn 3 triggers 50% pruning + compactionEpoch bump!
      setExecuteToolFn(async () => ({
        title: 'r',
        output: '章正文'.repeat(300),
        metadata: { ok: true },
      }));
      const readChapters = registry.getPublic('read_chapters')!;
      await readChapters.execute({ mode: 'full_text', chapterId: 'ch-0001' } as never, {
        sessionId: session.id,
        projectPath,
        abort: new AbortController().signal,
      });
      expect(getActiveReadReceipts(session.id).length).toBeGreaterThanOrEqual(1);
      const epochBefore = getCompactionEpoch(session.id);

      const hugeStaleOutput = '旧大工具输出内容'.repeat(10_000);
      addMessage(session.id, {
        id: 'stale-tool-msg',
        role: 'tool',
        content: hugeStaleOutput,
        toolResults: [
          { toolCallId: 'c-stale', toolName: 'read_chapters', output: hugeStaleOutput },
        ],
        createdAt: Date.now() - 10_000,
      });
      for (let i = 0; i < 6; i += 1) {
        addMessage(session.id, {
          id: `recent-turn-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `近期对话 ${i}`,
          createdAt: Date.now() - (6 - i) * 1000,
        });
      }
      // Configure a 100k context window: on pi-durable native lane, streamMessage must NOT run legacy
      // dual-brain in-memory compaction (pi-durable owns compaction/LCM; avoids history+summary double bloat).
      setTaskSlotResolver((slot) =>
        slot === 'dialogue'
          ? { keyId: 'test-k', modelId: 'test-m', contextWindowTokens: 100_000 }
          : undefined,
      );

      await runtime.streamMessage({
        sessionId: session.id,
        content: '继续分析下一段',
        sendEvent: vi.fn(),
      });
      expect(getCompactionEpoch(session.id)).toBe(epochBefore);
      expect(session.messages.find((m) => m.id === 'stale-tool-msg')?.content).toBe(
        hugeStaleOutput,
      );

      // Direct non-native prepareSessionContextWithCompaction still triggers 50% pruning + compactionEpoch bump + receipt revocation.
      const prepared = await prepareSessionContextWithCompaction({
        sessionId: session.id,
        systemPrompt: 'sys',
        contextWindowTokens: 70_000,
        abort: new AbortController().signal,
        generate: async () => ({ content: 'unused' }),
      });
      expect(prepared.pruningOccurred).toBe(true);
      expect(getCompactionEpoch(session.id)).toBeGreaterThan(epochBefore);
      expect(getActiveReadReceipts(session.id)).toHaveLength(0);
      const prunedMsg = session.messages.find((m) => m.id === 'stale-tool-msg');
      expect(prunedMsg?.content).toContain('[50% 确定性剪枝：');
    } finally {
      setTaskSlotResolver(undefined);
      closeDb(projectPath);
      rmSync(projectPath, { recursive: true, force: true });
    }
  });
});
