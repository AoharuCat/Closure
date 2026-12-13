import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { enforceToolPairIntegrity, extractExemptMessages } from '../src/context/exemption';
import { compactWithSummarization } from '../src/context/summarizer';
import { compactConversationHardCut } from '../src/context/contextManager';
import { registerBuiltinTools } from '../src/tool/builtin';
import { defineTool } from '../src/tool/define';
import {
  __clearAllReadCachesForTest,
  bumpCompactionEpoch,
  getActiveReadReceipts,
  wrapFacadeWithRangeAndCache,
} from '../src/tool/readCacheAndRange';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import type { SessionMessage } from '../src/types';

/**
 * Protocol-level strict tool_use <-> tool_result pairing validator (Anthropic / OpenAI / Gemini):
 * - Every assistant `toolCall` must be matched 1:1 within its immediately following contiguous `tool` run;
 * - Every `tool` `toolResult` must belong to the immediately preceding assistant `toolCalls` with zero duplicates or orphans.
 */
function assertStrictToolPairClosed(messages: readonly SessionMessage[]): void {
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      const expected = new Map<string, number>();
      for (const tc of msg.toolCalls) {
        const id = tc.id.trim();
        expect(id.length, `assistant ${msg.id} has blank toolCall.id`).toBeGreaterThan(0);
        expected.set(id, (expected.get(id) ?? 0) + 1);
      }

      let j = i + 1;
      while (j < messages.length && messages[j]!.role === 'tool') {
        const toolMsg = messages[j]!;
        for (const tr of toolMsg.toolResults ?? []) {
          const id = tr.toolCallId.trim();
          expect(id.length, `tool ${toolMsg.id} has blank toolCallId`).toBeGreaterThan(0);
          const left = expected.get(id) ?? 0;
          expect(left, `orphan or duplicate tool_result "${id}" on ${toolMsg.id}`).toBeGreaterThan(
            0,
          );
          expected.set(id, left - 1);
        }
        j += 1;
      }

      for (const [id, remaining] of expected) {
        expect(remaining, `orphan tool_use "${id}" on assistant ${msg.id}`).toBe(0);
      }
      i = j;
      continue;
    }

    if (msg.role === 'tool' && msg.toolResults?.length) {
      throw new Error(
        `orphan tool_result message "${msg.id}" without immediately preceding assistant toolCalls`,
      );
    }
    i += 1;
  }
}

function makeRecentTail(count = 6, startAt = 100): SessionMessage[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `tail-${idx}`,
    role: (idx % 2 === 0 ? 'user' : 'assistant') as SessionMessage['role'],
    content: `最近对话 ${idx}`,
    createdAt: startAt + idx,
  }));
}

describe('Round 21 · Micro P1-1: atomic parallel tool-turn exemption & strict tool pair integrity', () => {
  it('extractExemptMessages atomically includes all sibling tool messages belonging to owner regardless of critical position', () => {
    const messages: SessionMessage[] = [
      { id: 'u0', role: 'user', content: '先查章节再载入技能', createdAt: 1 },
      {
        id: 'a-parallel',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'read_chapters', arguments: '{}' },
          { id: 'c2', name: 'skill', arguments: '{}' },
          { id: 'c3', name: 'inspect_plot', arguments: '{}' },
        ],
        createdAt: 2,
      },
      {
        id: 't-normal-first',
        role: 'tool',
        content: 'ch1 body',
        toolResults: [{ toolCallId: 'c1', toolName: 'read_chapters', output: 'ch1 body' }],
        retention: 'normal',
        createdAt: 3,
      },
      {
        id: 't-critical-mid',
        role: 'tool',
        content: 'METHODOLOGY_PAYLOAD',
        toolResults: [{ toolCallId: 'c2', toolName: 'skill', output: 'METHODOLOGY_PAYLOAD' }],
        retention: 'critical',
        createdAt: 4,
      },
      {
        id: 't-compressible-last',
        role: 'tool',
        content: 'plot'.repeat(800),
        toolResults: [{ toolCallId: 'c3', toolName: 'inspect_plot', output: 'plot'.repeat(800) }],
        retention: 'compressible',
        createdAt: 5,
      },
      {
        id: 't-stray-unrelated',
        role: 'tool',
        content: 'stray',
        toolResults: [{ toolCallId: 'c999', toolName: 'other', output: 'stray' }],
        retention: 'normal',
        createdAt: 6,
      },
    ];

    const { exempt, rest } = extractExemptMessages(messages);
    expect(exempt.map((m) => m.id)).toEqual([
      'a-parallel',
      't-normal-first',
      't-critical-mid',
      't-compressible-last',
    ]);
    expect(rest.map((m) => m.id)).toEqual(['u0', 't-stray-unrelated']);
    assertStrictToolPairClosed(exempt);
  });

  it('compactWithSummarization & compactConversationHardCut leave zero orphan tool_use/tool_result for unsigned parallel [A(c1,c2), T1(critical), T2(normal)]', async () => {
    const history: SessionMessage[] = [
      { id: 'u0', role: 'user', content: '开场设定与技能加载', createdAt: 1 },
      {
        id: 'a-unsigned',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'skill', arguments: '{"name":"six-step-method"}' },
          { id: 'c2', name: 'read_chapters', arguments: '{"chapterId":"ch-0001"}' },
        ],
        createdAt: 2,
      },
      {
        id: 't1-critical',
        role: 'tool',
        content: 'SKILL_METHODOLOGY',
        toolResults: [{ toolCallId: 'c1', toolName: 'skill', output: 'SKILL_METHODOLOGY' }],
        retention: 'critical',
        createdAt: 3,
      },
      {
        id: 't2-normal',
        role: 'tool',
        content: 'CH1_SUMMARY',
        toolResults: [{ toolCallId: 'c2', toolName: 'read_chapters', output: 'CH1_SUMMARY' }],
        retention: 'normal',
        createdAt: 4,
      },
      { id: 'a-after', role: 'assistant', content: '已加载完成', createdAt: 5 },
      ...makeRecentTail(6),
    ];

    const summarized = await compactWithSummarization(history, {
      preserveRecent: 6,
      generate: vi.fn(async () => ({ content: '## Summary\n- compact' })),
      abort: new AbortController().signal,
    });
    expect(summarized.retainedMessages.slice(0, 3).map((m) => m.id)).toEqual([
      'a-unsigned',
      't1-critical',
      't2-normal',
    ]);
    assertStrictToolPairClosed(summarized.retainedMessages);

    const hardCut = compactConversationHardCut({
      messages: history,
      contextWindowTokens: 32_000,
      preserveLast: 6,
    });
    expect(hardCut.messages.slice(0, 3).map((m) => m.id)).toEqual([
      'a-unsigned',
      't1-critical',
      't2-normal',
    ]);
    assertStrictToolPairClosed(hardCut.messages);
  });

  it('compactWithSummarization & compactConversationHardCut leave zero orphan tool_use/tool_result for Anthropic reasoningSignature AND Gemini thoughtSignature parallel turns', async () => {
    const buildSignedHistory = (kind: 'anthropic' | 'gemini'): SessionMessage[] => [
      { id: 'u0', role: 'user', content: '同时拉取方法论和设定', createdAt: 1 },
      {
        id: `a-${kind}`,
        role: 'assistant',
        content: '正在调用',
        ...(kind === 'anthropic'
          ? { reasoning: 'chain', reasoningSignature: 'sig_anthropic_abc123' }
          : {}),
        toolCalls: [
          {
            id: 'c1',
            name: 'skill',
            arguments: '{"name":"six-step-method"}',
            ...(kind === 'gemini'
              ? ({ thoughtSignature: 'sig_gemini_xyz789' } as Record<string, unknown>)
              : {}),
          },
          { id: 'c2', name: 'recall_story', arguments: '{"mode":"catalog"}' },
        ],
        createdAt: 2,
      },
      {
        id: 't1-critical',
        role: 'tool',
        content: 'SKILL_PAYLOAD',
        toolResults: [{ toolCallId: 'c1', toolName: 'skill', output: 'SKILL_PAYLOAD' }],
        retention: 'critical',
        createdAt: 3,
      },
      {
        id: 't2-normal',
        role: 'tool',
        content: 'CATALOG_PAYLOAD',
        toolResults: [{ toolCallId: 'c2', toolName: 'recall_story', output: 'CATALOG_PAYLOAD' }],
        retention: 'normal',
        createdAt: 4,
      },
      { id: 'a-reply', role: 'assistant', content: '继续分析', createdAt: 5 },
      ...makeRecentTail(6),
    ];

    for (const kind of ['anthropic', 'gemini'] as const) {
      const history = buildSignedHistory(kind);
      const summarized = await compactWithSummarization(history, {
        preserveRecent: 6,
        generate: vi.fn(async () => ({ content: '## Summary\n- signed turn' })),
        abort: new AbortController().signal,
      });
      expect(summarized.retainedMessages.slice(0, 3).map((m) => m.id)).toEqual([
        `a-${kind}`,
        't1-critical',
        't2-normal',
      ]);
      assertStrictToolPairClosed(summarized.retainedMessages);
      if (kind === 'anthropic') {
        expect(summarized.retainedMessages[0]?.reasoningSignature).toBe('sig_anthropic_abc123');
      } else {
        expect(
          (summarized.retainedMessages[0]?.toolCalls?.[0] as { thoughtSignature?: string })
            ?.thoughtSignature,
        ).toBe('sig_gemini_xyz789');
      }

      const hardCut = compactConversationHardCut({
        messages: history,
        contextWindowTokens: 32_000,
        preserveLast: 6,
      });
      expect(hardCut.messages.slice(0, 3).map((m) => m.id)).toEqual([
        `a-${kind}`,
        't1-critical',
        't2-normal',
      ]);
      assertStrictToolPairClosed(hardCut.messages);
    }
  });

  it('enforceToolPairIntegrity never evicts owner of a matched critical tool and lets critical results win over earlier duplicate normal results', () => {
    // 1. Even if input is already missing sibling c2, owner A must NOT be evicted while critical T1 stays
    const incompleteWithCritical: SessionMessage[] = [
      {
        id: 'a-owner',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'skill', arguments: '{}' },
          { id: 'c2', name: 'read_chapters', arguments: '{}' },
        ],
        createdAt: 1,
      },
      {
        id: 't1-crit',
        role: 'tool',
        content: 'crit',
        toolResults: [{ toolCallId: 'c1', toolName: 'skill', output: 'crit' }],
        retention: 'critical',
        createdAt: 2,
      },
    ];
    const r1 = enforceToolPairIntegrity(incompleteWithCritical);
    expect(r1.retained.map((m) => m.id)).toEqual(['a-owner', 't1-crit']);
    expect(r1.evicted).toEqual([]);

    // 2. Duplicate normal result before critical result for same callId -> critical keeps the slot, normal dup evicted
    const dupBeforeCritical: SessionMessage[] = [
      {
        id: 'a-owner',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'skill', arguments: '{}' },
          { id: 'c2', name: 'read_chapters', arguments: '{}' },
        ],
        createdAt: 1,
      },
      {
        id: 't1-dup-normal',
        role: 'tool',
        content: 'stale dup',
        toolResults: [{ toolCallId: 'c1', toolName: 'skill', output: 'stale dup' }],
        retention: 'normal',
        createdAt: 2,
      },
      {
        id: 't1-crit',
        role: 'tool',
        content: 'real critical',
        toolResults: [{ toolCallId: 'c1', toolName: 'skill', output: 'real critical' }],
        retention: 'critical',
        createdAt: 3,
      },
      {
        id: 't2-normal',
        role: 'tool',
        content: 'ch1',
        toolResults: [{ toolCallId: 'c2', toolName: 'read_chapters', output: 'ch1' }],
        retention: 'normal',
        createdAt: 4,
      },
    ];
    const r2 = enforceToolPairIntegrity(dupBeforeCritical);
    expect(r2.evicted.map((m) => m.id)).toEqual(['t1-dup-normal']);
    expect(r2.retained.map((m) => m.id)).toEqual(['a-owner', 't1-crit', 't2-normal']);
    assertStrictToolPairClosed(r2.retained);
  });
});

describe('Round 21 · Micro P2-1: read_chapters & pre-sliced facade pagination cache key isolation', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    __clearAllReadCachesForTest();
  });

  afterEach(() => {
    setExecuteToolFn(undefined);
    __clearAllReadCachesForTest();
  });

  it('preserves offsetChar/limitChar in read_chapters cache keys without double-slicing so Page 1 -> Page 2 -> Page 1 hits cache with zero collision', async () => {
    const page1Marker = '【第一页起】' + '甲'.repeat(440) + '【一尾】';
    const page2Marker = '【第二页起】' + '乙'.repeat(440) + '【二尾】';
    const page3Marker = '【第三页起】' + '丙'.repeat(440) + '【三尾】';
    const fullChapter = `${page1Marker}${page2Marker}${page3Marker}`;
    const pageSize = page1Marker.length;

    setExecuteToolFn(async (toolId) => {
      if (toolId === 'chapter_read') {
        return { title: 'ch-0001', output: fullChapter, metadata: { ok: true } };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    const readChapters = registry.getPublic('read_chapters')!;
    const ctx = {
      sessionId: 'sess-r21-pages',
      projectPath: 'C:/tmp/proj',
      abort: new AbortController().signal,
    };

    // 1. Read Page 1 (offsetChar=0, limitChar=pageSize)
    const p1First = await readChapters.execute(
      { mode: 'full_text', chapterId: 'ch-0001', offsetChar: 0, limitChar: pageSize },
      ctx,
    );
    expect(p1First.metadata?.sliced).toBe(true);
    expect(p1First.metadata?.deduplicatedRead).toBe(false);
    expect(p1First.output).toContain('【第一页起】');
    expect(p1First.output).toContain('【一尾】');
    expect(p1First.output).not.toContain('【第二页起】');

    // 2. Read Page 2 (offsetChar=pageSize, limitChar=pageSize) — must NOT overwrite Page 1 or double-slice!
    const p2First = await readChapters.execute(
      { mode: 'full_text', chapterId: 'ch-0001', offsetChar: pageSize, limitChar: pageSize },
      ctx,
    );
    expect(p2First.metadata?.sliced).toBe(true);
    expect(p2First.metadata?.deduplicatedRead).toBe(false);
    expect(p2First.output).toContain('【第二页起】');
    expect(p2First.output).toContain('【二尾】');
    expect(p2First.output).not.toContain('【第一页起】');

    // 3. Re-read Page 1 -> MUST short-circuit from Page 1's own receipt (zero overwrite by Page 2!)
    const p1Second = await readChapters.execute(
      { mode: 'full_text', chapterId: 'ch-0001', offsetChar: 0, limitChar: pageSize },
      ctx,
    );
    expect(p1Second.metadata?.deduplicatedRead).toBe(true);
    expect(p1Second.output).toContain('[UNCHANGED_READ_POINTER]');

    // 4. Re-read Page 2 -> MUST also short-circuit from Page 2's own receipt!
    const p2Second = await readChapters.execute(
      { mode: 'full_text', chapterId: 'ch-0001', offsetChar: pageSize, limitChar: pageSize },
      ctx,
    );
    expect(p2Second.metadata?.deduplicatedRead).toBe(true);
    expect(p2Second.output).toContain('[UNCHANGED_READ_POINTER]');

    // 5. Full read (no pagination) -> distinct cache entry `full`, zero collision with pages
    const fullFirst = await readChapters.execute({ mode: 'full_text', chapterId: 'ch-0001' }, ctx);
    expect(fullFirst.metadata?.deduplicatedRead).toBe(false);
    expect(fullFirst.output).toBe(fullChapter);

    const receipts = getActiveReadReceipts('sess-r21-pages');
    expect(receipts).toHaveLength(3);
    expect(receipts.map((r) => r.rangeSignature).sort()).toEqual([
      'full',
      `limitChar=${pageSize}&offsetChar=0`,
      `limitChar=${pageSize}&offsetChar=${pageSize}`,
    ]);

    // 6. Compaction epoch bump still revokes all paginated + full receipts cleanly
    const bumped = bumpCompactionEpoch('sess-r21-pages');
    expect(bumped.revokedCount).toBe(3);
    const p1AfterBump = await readChapters.execute(
      { mode: 'full_text', chapterId: 'ch-0001', offsetChar: 0, limitChar: pageSize },
      ctx,
    );
    expect(p1AfterBump.metadata?.deduplicatedRead).toBe(false);
    expect(p1AfterBump.output).toContain('【第一页起】');
  });

  it('distinguishes pre-sliced startLine/endLine pages in wrapFacadeWithRangeAndCache without double-slicing', async () => {
    const lineSliceTool = wrapFacadeWithRangeAndCache(
      defineTool({
        id: 'mock_line_reader',
        description: 'mock line paginated reader',
        parameters: z.object({
          mode: z.string().optional(),
          filePath: z.string(),
          startLine: z.number().int().positive().optional(),
          endLine: z.number().int().positive().optional(),
        }),
        async execute(params) {
          const start = params.startLine ?? 1;
          const end = params.endLine ?? 10;
          const body = `L${start}..L${end}:` + '正'.repeat(400);
          return {
            title: `${params.filePath}:${start}-${end}`,
            output: body,
            metadata: { ok: true, sliced: true, startLine: start, endLine: end },
          };
        },
      }),
    );

    const ctx = {
      sessionId: 'sess-r21-lines',
      projectPath: 'C:/tmp/proj',
      abort: new AbortController().signal,
    };
    const r1 = await lineSliceTool.execute(
      { mode: 'read', filePath: 'notes.md', startLine: 1, endLine: 20 },
      ctx,
    );
    const r2 = await lineSliceTool.execute(
      { mode: 'read', filePath: 'notes.md', startLine: 21, endLine: 40 },
      ctx,
    );
    const r1Again = await lineSliceTool.execute(
      { mode: 'read', filePath: 'notes.md', startLine: 1, endLine: 20 },
      ctx,
    );

    expect(r1.metadata?.deduplicatedRead).toBe(false);
    expect(r1.output).toContain('L1..L20:');
    expect(r2.metadata?.deduplicatedRead).toBe(false);
    expect(r2.output).toContain('L21..L40:');
    expect(r1Again.metadata?.deduplicatedRead).toBe(true);
    expect(r1Again.output).toContain('[UNCHANGED_READ_POINTER]');

    const receipts = getActiveReadReceipts('sess-r21-lines');
    expect(receipts).toHaveLength(2);
    expect(receipts.map((r) => r.rangeSignature).sort()).toEqual([
      'endLine=20&startLine=1',
      'endLine=40&startLine=21',
    ]);
  });
});
