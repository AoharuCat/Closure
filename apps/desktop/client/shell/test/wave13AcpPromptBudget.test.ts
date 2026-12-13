import type { Message, ToolCall } from '@earendil-works/pi-ai';
import type { CliGenerationMessage } from '@closure/shared-contracts';
import { describe, expect, it } from 'vitest';
import {
  AGY_FOLD_TOOL_MIN_BYTES,
  AGY_SINGLE_PROMPT_SAFE_BYTES,
  foldAgyToolOutputText,
  nativeAgySegments,
} from '../../../../../packages/model-protocols/src/antigravityCli/nativeProtocol';
import {
  ACP_HISTORY_TOOL_METADATA_MAX_BYTES,
  ACP_MAX_TEXT_BLOCK_BYTES,
  ACP_SINGLE_PROMPT_SAFE_BYTES,
  AntigravityAcpInputTransferError,
  assertQualifiedAcpInputTransfer,
  buildAcpPromptBlocks,
  compactAcpToolMetadataForHistory,
  finalizeAcpPromptBlocks,
  prepareAcpPromptPayload,
  QUALIFIED_INPUT_TRANSFER_BYTES,
} from '../main/runtime/cliBridge/antigravityAcpPromptBuilder';
import { mapTranscriptToWire } from '../main/runtime/piDurable/modelsGateway';

const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64');

function makeAssistantMessage(
  text: string,
  toolCall?: { id: string; name: string; arguments: ToolCall['arguments'] },
  timestamp = 1,
): Extract<Message, { role: 'assistant' }> {
  return {
    role: 'assistant',
    api: 'closure-gateway',
    provider: 'antigravity-cli',
    model: 'gemini-4-hydrogen-high',
    stopReason: toolCall ? 'toolUse' : 'stop',
    timestamp,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    content: [
      ...(text ? [{ type: 'text' as const, text }] : []),
      ...(toolCall ? [{ type: 'toolCall' as const, ...toolCall }] : []),
    ],
  };
}

describe('Wave 13 Bug A: pi.system deduplication, tool payload slimming, and 180 KB ACP prompt budget', () => {
  describe('1. mapTranscriptToWire pi.system key-level section replacement & deduplication', () => {
    it('folds two ~87 KB pi.system instructions entries into ONE ~87 KB leading system message (174 KB -> ~87 KB) while keeping tool deltas', () => {
      const v1Body = 'OLD_STATIC_BOOK_BONE_V1 '.repeat(3_600); // ~86,400 B
      const v2Body = 'NEW_STATIC_BOOK_BONE_V2 '.repeat(3_620); // ~86,880 B
      expect(Buffer.byteLength(v1Body, 'utf8')).toBeGreaterThan(85_000);
      expect(Buffer.byteLength(v2Body, 'utf8')).toBeGreaterThan(86_000);

      const messages: Message[] = [
        {
          role: 'system',
          content: '',
          sections: { instructions: `<instructions>\n${v1Body}\n</instructions>` },
          toolsAdded: [
            { name: 'recall_story', description: 'v1', parameters: { type: 'object' } as never },
            {
              name: 'legacy_tool',
              description: 'to remove',
              parameters: { type: 'object' } as never,
            },
          ],
          timestamp: 1,
        },
        { role: 'user', content: 'Turn 1 request', timestamp: 2 },
        makeAssistantMessage('Turn 1 reply', undefined, 3),
        {
          role: 'system',
          content: '',
          sections: { instructions: `<instructions>\n${v2Body}\n</instructions>` },
          timestamp: 4,
        },
        {
          role: 'system',
          content: '',
          toolsRemoved: [{ name: 'legacy_tool' }],
          toolsAdded: [
            {
              name: 'workbench_read',
              description: 'discovered',
              parameters: { type: 'object' } as never,
            },
          ],
          timestamp: 5,
        },
        { role: 'user', content: 'Turn 8 bg_completed_event', timestamp: 6 },
      ];

      const { wireMessages, tools, removedTools } = mapTranscriptToWire(messages, {
        preserveToolFacts: true,
      });

      const systemMsgs = wireMessages.filter((m) => m.role === 'system');
      expect(systemMsgs).toHaveLength(1);
      expect(wireMessages[0]?.role).toBe('system');

      const systemContent = String(systemMsgs[0]!.content);
      const systemBytes = Buffer.byteLength(systemContent, 'utf8');
      expect(systemBytes).toBeGreaterThan(86_000);
      expect(systemBytes).toBeLessThan(90_000); // ~87 KB, NOT ~174 KB
      expect(systemContent).toContain('NEW_STATIC_BOOK_BONE_V2');
      expect(systemContent).not.toContain('OLD_STATIC_BOOK_BONE_V1');

      // Tool add/remove deltas across multiple pi.system entries remain intact
      expect(tools.map((t) => t.name)).toEqual(['recall_story', 'workbench_read']);
      expect(removedTools.has('legacy_tool')).toBe(true);
      expect(removedTools.has('workbench_read')).toBe(false);
    });

    it('honors pi-ai SystemMessage.sections null deletion, undefined preservation, re-addition order, and content append', () => {
      const messages: Message[] = [
        {
          role: 'system',
          content: 'Base prompt.',
          sections: { alpha: 'A1', beta: 'B1', gamma: 'G1' },
          timestamp: 1,
        },
        { role: 'user', content: 'u1', timestamp: 2 },
        {
          role: 'system',
          content: [{ type: 'text', text: 'Additional rule.' }],
          sections: {
            alpha: null, // delete
            beta: 'B2', // replace in place
            gamma: undefined as unknown as string, // omitted / keep G1
          },
          timestamp: 3,
        },
        {
          role: 'system',
          content: '',
          sections: {
            alpha: 'A_READDED', // re-adding appends at end per pi-ai replaySections
          },
          timestamp: 4,
        },
      ];

      const { wireMessages } = mapTranscriptToWire(messages);
      const sys = wireMessages.find((m) => m.role === 'system');
      expect(sys).toBeDefined();
      expect(sys!.content).toBe(
        [
          'Base prompt.\n\nAdditional rule.',
          '<section name="beta">\nB2\n</section>',
          '<section name="gamma">\nG1\n</section>',
          '<section name="alpha">\nA_READDED\n</section>',
        ].join('\n'),
      );

      // Removing every section with empty base content produces zero system wire messages
      const cleared = mapTranscriptToWire([
        { role: 'system', content: '', sections: { only: 'X' }, timestamp: 1 },
        { role: 'system', content: '', sections: { only: null }, timestamp: 2 },
        { role: 'user', content: 'hi', timestamp: 3 },
      ]);
      expect(cleared.wireMessages.filter((m) => m.role === 'system')).toHaveLength(0);
      expect(cleared.wireMessages).toEqual([{ role: 'user', content: 'hi' }]);
    });
  });

  describe('2. Pure-text tool parts deduplication & heavy metadata trimming', () => {
    it('omits duplicate parts on pure-text toolResult while preserving parts when non-text/image blocks exist', () => {
      const bigText = '章纲细节与设定考据。'.repeat(2_000); // ~60 KB UTF-8
      const transcript: Message[] = [
        { role: 'user', content: '检查资料', timestamp: 1 },
        makeAssistantMessage(
          '',
          { id: 'tc-text', name: 'recall_story', arguments: { mode: 'materials' } },
          2,
        ),
        {
          role: 'toolResult',
          toolCallId: 'tc-text',
          toolName: 'recall_story',
          isError: false,
          timestamp: 3,
          content: [{ type: 'text', text: bigText }],
          details: { count: 1 },
        },
        makeAssistantMessage('', { id: 'tc-img', name: 'capture_frame', arguments: {} }, 4),
        {
          role: 'toolResult',
          toolCallId: 'tc-img',
          toolName: 'capture_frame',
          isError: false,
          timestamp: 5,
          content: [
            { type: 'text', text: 'Screenshot captured' },
            { type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' },
          ],
          details: { imagePath: 'inbox/shot.png' },
        },
      ];

      const { wireMessages } = mapTranscriptToWire(transcript, { preserveToolFacts: true });
      const textTool = wireMessages.find((m) => m.role === 'tool' && m.toolCallId === 'tc-text')!;
      const imgTool = wireMessages.find((m) => m.role === 'tool' && m.toolCallId === 'tc-img')!;

      expect(textTool.content).toBe(bigText);
      expect(textTool.parts).toBeUndefined();
      expect('parts' in textTool).toBe(false);

      expect(imgTool.content).toBe('Screenshot captured');
      expect(imgTool.parts).toEqual([
        { type: 'text', text: 'Screenshot captured' },
        { type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' },
      ]);
    });

    it('strips redundant text-mirror parts and heavy host-only metadata in ACP prompt preparation while keeping small model-facing metadata', () => {
      const textBody = 'Tool summary body '.repeat(500); // ~9 KB
      const heavyMetadata = {
        hits: Array.from({ length: 120 }, (_, i) => ({
          id: i,
          snippet: '重复命中全文片段'.repeat(40),
        })),
        entries: Array.from({ length: 40 }, (_, i) => ({
          path: `research/doc-${i}.md`,
          body: '原文'.repeat(100),
        })),
        sourceEvidence: { raw: 'evidence'.repeat(1_000) },
        narrativeReadUsage: { totalBytes: 999999, files: ['a', 'b', 'c'] },
        totalCount: 120,
        actionRequired: 'review',
      };
      const mediumHostOnlyMetadata = {
        hits: [{ id: 1, snippet: 'small host blob under 4KB'.repeat(40) }],
        narrativeReadUsage: { readCount: 3 },
      };

      // Direct metadata helper checks
      const compactedHeavy = compactAcpToolMetadataForHistory(heavyMetadata);
      expect(compactedHeavy).toBeDefined();
      expect(compactedHeavy).toMatchObject({
        totalCount: 120,
        actionRequired: 'review',
        _hostPayloadOmitted: true,
      });
      expect(compactedHeavy).not.toHaveProperty('hits');
      expect(compactedHeavy).not.toHaveProperty('entries');
      expect(compactedHeavy).not.toHaveProperty('sourceEvidence');
      expect(compactedHeavy).not.toHaveProperty('narrativeReadUsage');
      expect(Buffer.byteLength(JSON.stringify(compactedHeavy), 'utf8')).toBeLessThanOrEqual(
        ACP_HISTORY_TOOL_METADATA_MAX_BYTES,
      );

      // Host-only metadata under 4 KiB is stripped completely instead of leaking 1-4 KiB per tool call
      expect(compactAcpToolMetadataForHistory(mediumHostOnlyMetadata)).toBeUndefined();

      // Small model-facing metadata stays 100% verbatim
      expect(compactAcpToolMetadataForHistory({ authorDecision: 'reject' })).toEqual({
        authorDecision: 'reject',
      });

      const messages: CliGenerationMessage[] = [
        { role: 'user', content: '查一下资料' },
        {
          role: 'assistant',
          content: '好的',
          toolCalls: [{ id: 'tc-1', name: 'recall_story', arguments: '{}' }],
        },
        {
          role: 'tool',
          toolCallId: 'tc-1',
          content: textBody,
          isError: false,
          // Deliberately pass redundant text-mirror parts + huge host-only metadata
          parts: [{ type: 'text', text: textBody }],
          metadata: heavyMetadata,
        },
        { role: 'assistant', content: '已查完' },
        { role: 'user', content: '继续下一步' },
      ];

      const payload = prepareAcpPromptPayload({
        mode: 'full',
        system: 'System prompt',
        messages,
        structured: false,
        closureTools: true,
      });

      const historyJson = payload.textSegments[1]!.split('\n').slice(1).join('\n');
      const parsedHistory = JSON.parse(historyJson) as Array<Record<string, unknown>>;
      const serializedTool = parsedHistory.find((m) => m.role === 'tool')!;
      expect(serializedTool).not.toHaveProperty('parts');
      expect(serializedTool.metadata).toMatchObject({
        totalCount: 120,
        actionRequired: 'review',
        _hostPayloadOmitted: true,
      });
      expect(serializedTool.metadata).not.toHaveProperty('hits');
      // Dramatic size reduction vs raw >200 KB bloated payload
      expect(payload.totalTextBytes).toBeLessThan(15_000);
    });
  });

  describe('3. 180 KB aggregate ACP prompt budget & deterministic oldest-first tool folding', () => {
    it('locks ACP_SINGLE_PROMPT_SAFE_BYTES and QUALIFIED_INPUT_TRANSFER_BYTES to 180,000 B (safely below AGY 192,000 B cliff)', () => {
      expect(AGY_SINGLE_PROMPT_SAFE_BYTES).toBe(180_000);
      expect(ACP_SINGLE_PROMPT_SAFE_BYTES).toBe(180_000);
      expect(QUALIFIED_INPUT_TRANSFER_BYTES).toBe(180_000);
      expect(ACP_SINGLE_PROMPT_SAFE_BYTES).toBeLessThan(192_000);

      const exact = 'a'.repeat(180_000);
      expect(assertQualifiedAcpInputTransfer([exact])).toBe(180_000);
      expect(() => assertQualifiedAcpInputTransfer([exact, 'b'])).toThrowError(
        AntigravityAcpInputTransferError,
      );
    });

    it('deterministically folds oldest large tool outputs when > 180 KB, stops once within budget, preserves newer turns and 100% of system + current', () => {
      const system = `SYSTEM_ANCHOR_HEAD\n${'规则设定正文'.repeat(4_800)}\nSYSTEM_ANCHOR_TAIL`; // ~86.4 KB
      expect(Buffer.byteLength(system, 'utf8')).toBeGreaterThan(85_000);

      const makeBigTool = (idx: number) =>
        `TOOL_${idx}_HEAD_` + `工具${idx}返回的长篇资料内容。`.repeat(900) + `_TOOL_${idx}_TAIL`; // ~33 KB each

      const messages: CliGenerationMessage[] = [];
      for (let i = 1; i <= 5; i++) {
        messages.push(
          { role: 'user', content: `Turn ${i} user message` },
          {
            role: 'assistant',
            content: `Turn ${i} assistant calls tool`,
            toolCalls: [{ id: `tc-${i}`, name: 'workbench_read_draft', arguments: `{"n":${i}}` }],
          },
          {
            role: 'tool',
            toolCallId: `tc-${i}`,
            content: makeBigTool(i),
            isError: false,
            metadata: { authorDecision: `keep-${i}` },
          },
          { role: 'assistant', content: `Turn ${i} summary` },
        );
      }
      const currentInstruction =
        'CURRENT_DEEP_INQUIRY_DONE_MARKER: 请汇报 DeepInquiry 的 8 项候选与政治路线推演结论！';
      messages.push({ role: 'user', content: currentInstruction });

      // Raw unfolded size is ~86 KB + 5 * 33 KB = ~251 KB (> 180 KB and > 192 KB)
      const unfoldedSegments = nativeAgySegments(system, messages, false, undefined, {
        closureTools: true,
        budgetBytes: null,
      });
      const unfoldedBytes = unfoldedSegments.reduce(
        (sum, seg) => sum + Buffer.byteLength(seg, 'utf8'),
        0,
      );
      expect(unfoldedBytes).toBeGreaterThan(240_000);

      const { payload, blocks } = buildAcpPromptBlocks({
        mode: 'full',
        system,
        messages,
        structured: false,
        closureTools: true,
      });

      // Strict aggregate <= 180,000 B AND every single block <= 120 KiB
      expect(payload.totalTextBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
      expect(payload.foldedToolCount).toBeGreaterThanOrEqual(3);
      expect(payload.foldedToolCount).toBeLessThan(5); // stopped early, newer turn(s) untouched!

      const textBlocks = blocks.filter(
        (b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text',
      );
      const totalBlockBytes = textBlocks.reduce(
        (sum, b) => sum + Buffer.byteLength(b.text, 'utf8'),
        0,
      );
      expect(totalBlockBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
      for (const block of textBlocks) {
        expect(Buffer.byteLength(block.text, 'utf8')).toBeLessThanOrEqual(ACP_MAX_TEXT_BLOCK_BYTES);
      }

      // 100% preservation of system and current user instruction
      expect(payload.textSegments[0]).toContain('SYSTEM_ANCHOR_HEAD');
      expect(payload.textSegments[0]).toContain('SYSTEM_ANCHOR_TAIL');
      expect(payload.textSegments[2]).toContain(currentInstruction);
      expect(JSON.parse(payload.textSegments[2]!.split('\n').slice(1).join('\n'))).toEqual({
        role: 'user',
        content: currentInstruction,
      });

      // Deterministic oldest-first verification: tool 1..k folded with head+tail+counts, tool 5 verbatim
      const parsedHistory = JSON.parse(
        payload.textSegments[1]!.split('\n').slice(1).join('\n'),
      ) as CliGenerationMessage[];
      const toolMsgs = parsedHistory.filter((m) => m.role === 'tool');
      expect(toolMsgs).toHaveLength(5);

      // Oldest tool (tc-1) must be folded, keeping head, tail, and explicit byte/char counts
      const firstToolContent = String(toolMsgs[0]!.content);
      expect(firstToolContent).toContain('TOOL_1_HEAD_');
      expect(firstToolContent).toContain('_TOOL_1_TAIL');
      expect(firstToolContent).toContain('ACP historical tool output folded');
      expect(firstToolContent).toMatch(
        /omitted \d+ bytes \(\d+ chars\) of \d+ bytes \(\d+ chars\)/,
      );
      expect(Buffer.byteLength(firstToolContent, 'utf8')).toBeLessThan(1_200);

      // Newest historical tool (tc-5) must remain 100% verbatim
      expect(toolMsgs[4]!.content).toBe(makeBigTool(5));
    });

    it('protects the latest tool output during mid-turn epoch rebuild (no trailing user message)', () => {
      const system = 'S'.repeat(85_000);
      const makeTool = (label: string, sizeChars: number) =>
        `${label}_START_` + '中'.repeat(sizeChars) + `_${label}_END`;

      const messages: CliGenerationMessage[] = [
        { role: 'user', content: 'Turn 1' },
        {
          role: 'assistant',
          content: 't1',
          toolCalls: [{ id: 't1', name: 'read', arguments: '{}' }],
        },
        {
          role: 'tool',
          toolCallId: 't1',
          content: makeTool('OLD_TURN_TOOL', 15_000),
          isError: false,
        }, // ~45 KB
        { role: 'assistant', content: 'Turn 1 done' },
        { role: 'user', content: 'ACTIVE_TURN_USER_EVENT' },
        {
          role: 'assistant',
          content: 't2',
          toolCalls: [{ id: 't2', name: 'read', arguments: '{}' }],
        },
        {
          role: 'tool',
          toolCallId: 't2',
          content: makeTool('EARLY_IN_TURN', 15_000),
          isError: false,
        }, // ~45 KB
        {
          role: 'assistant',
          content: 't3',
          toolCalls: [{ id: 't3', name: 'discover_tools', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 't3', content: makeTool('LATEST_TOOL', 8_000), isError: false }, // ~24 KB
      ];

      // Total ~85 + 45 + 45 + 24 = ~199 KB -> folds OLD_TURN_TOOL first (now ~155 KB <= 180 KB), keeping EARLY_IN_TURN and LATEST_TOOL verbatim
      const payload = prepareAcpPromptPayload({
        mode: 'full',
        system,
        messages,
        structured: false,
        closureTools: true,
      });

      expect(payload.totalTextBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
      const history = JSON.parse(
        payload.textSegments[1]!.split('\n').slice(1).join('\n'),
      ) as CliGenerationMessage[];
      expect(history.some((m) => m.role === 'user' && m.content === 'ACTIVE_TURN_USER_EVENT')).toBe(
        true,
      );
      const t1 = history.find((m) => m.role === 'tool' && m.toolCallId === 't1')!;
      const t3 = history.find((m) => m.role === 'tool' && m.toolCallId === 't3')!;
      expect(String(t1.content)).toContain('ACP historical tool output folded');
      expect(String(t3.content)).toBe(makeTool('LATEST_TOOL', 8_000));
      expect(String(t3.content)).not.toContain('ACP historical tool output folded');
    });

    it('never splits UTF-8 multi-byte CJK or emoji surrogate pairs when folding tool outputs', () => {
      const unit = '汉🚀𠀀字🎉a';
      const content = unit.repeat(400);
      expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(AGY_FOLD_TOOL_MIN_BYTES);

      const folded = foldAgyToolOutputText(content, 117, 73);
      expect(folded).toContain('ACP historical tool output folded');
      expect(Buffer.from(folded, 'utf8').toString('utf8')).toBe(folded);
      expect(folded).not.toContain('\ufffd');
      // Verify no unpaired UTF-16 surrogates anywhere in folded output
      for (let i = 0; i < folded.length; i++) {
        const c = folded.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = folded.charCodeAt(i + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
          i++;
        } else {
          expect(c >= 0xdc00 && c <= 0xdfff).toBe(false);
        }
      }
    });

    it('throws AntigravityAcpInputTransferError when payload still exceeds 180 KB after folding all older tool outputs', () => {
      const system = 'S'.repeat(85_000);
      // Huge non-tool user/assistant prose (110 KB) + 1 large old tool (50 KB -> ~0.8 KB folded)
      // Even after folding the tool completely, 85 KB + 110 KB + 1 KB = 196 KB > 180 KB -> MUST throw!
      const messages: CliGenerationMessage[] = [
        { role: 'user', content: 'U1: ' + 'P'.repeat(55_000) },
        {
          role: 'assistant',
          content: 'A1',
          toolCalls: [{ id: 'tc-fold', name: 'read', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 'tc-fold', content: 'T'.repeat(50_000), isError: false },
        { role: 'assistant', content: 'A2: ' + 'Q'.repeat(55_000) },
        { role: 'user', content: 'LATEST_MUST_NEVER_BE_SILENTLY_TRUNCATED' },
      ];

      expect(() =>
        prepareAcpPromptPayload({
          mode: 'full',
          system,
          messages,
          structured: false,
          closureTools: true,
        }),
      ).toThrowError(AntigravityAcpInputTransferError);

      // Oversized current user request alone also fails closed
      expect(() =>
        prepareAcpPromptPayload({
          mode: 'full',
          system: 'sys',
          messages: [{ role: 'user', content: 'X'.repeat(ACP_SINGLE_PROMPT_SAFE_BYTES + 1) }],
          structured: false,
        }),
      ).toThrowError(AntigravityAcpInputTransferError);
    });
  });

  describe('4. End-to-end #860 live failure reproduction (pi.system x2 + bloated tools -> <= 180 KB with current intact)', () => {
    it('reduces a 500+ KB #860-like transcript to <= 180 KB while keeping the latest bg_completed_event 100% intact', () => {
      const v1Instructions = `<instructions>\nL0_V1_OLD\n${'世界观与静态书骨旧版。'.repeat(2_600)}\n</instructions>`; // ~86 KB
      const v2Instructions = `<instructions>\nL0_V2_LATEST\n${'世界观与静态书骨新版。'.repeat(2_620)}\n</instructions>`; // ~87 KB
      const bgEventText =
        'DeepInquiry inq-1dd00584-968《全量原典摸排 × 政治路线红队推演》已完成，8 项候选待审阅，请立即向作者汇报。';

      const transcript: Message[] = [
        { role: 'system', content: '', sections: { instructions: v1Instructions }, timestamp: 1 },
        { role: 'user', content: '开始深度考据', timestamp: 2 },
        makeAssistantMessage(
          '',
          { id: 'c1', name: 'recall_story', arguments: { mode: 'materials' } },
          3,
        ),
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'recall_story',
          isError: false,
          timestamp: 4,
          content: [
            { type: 'text', text: 'MAT_1_HEAD ' + '长篇资料文本。'.repeat(3_500) + ' MAT_1_TAIL' },
          ], // ~73 KB
          details: {
            hits: Array.from({ length: 80 }, (_, i) => ({ id: i, raw: '冗余详情'.repeat(80) })),
            totalCount: 80,
          },
        },
        makeAssistantMessage(
          '',
          { id: 'c2', name: 'workbench_read_draft', arguments: { path: 'a.md' } },
          5,
        ),
        {
          role: 'toolResult',
          toolCallId: 'c2',
          toolName: 'workbench_read_draft',
          isError: false,
          timestamp: 6,
          content: [
            {
              type: 'text',
              text: 'DRAFT_2_HEAD ' + '研究草稿正文。'.repeat(3_000) + ' DRAFT_2_TAIL',
            },
          ], // ~63 KB
          details: { entries: ['a'.repeat(40_000)], path: 'research/a.md' },
        },
        makeAssistantMessage('收到，已启动 DeepInquiry。', undefined, 7),
        { role: 'system', content: '', sections: { instructions: v2Instructions }, timestamp: 8 },
        { role: 'user', content: bgEventText, timestamp: 9 },
      ];

      // Step 1: mapTranscriptToWire (system dedup + text-only tool parts dedup)
      const { wireMessages } = mapTranscriptToWire(transcript, { preserveToolFacts: true });
      const systemMsgs = wireMessages.filter((m) => m.role === 'system');
      expect(systemMsgs).toHaveLength(1);
      const systemStr = String(systemMsgs[0]!.content);
      expect(systemStr).toContain('L0_V2_LATEST');
      expect(systemStr).not.toContain('L0_V1_OLD');
      expect(Buffer.byteLength(systemStr, 'utf8')).toBeLessThan(90_000);

      const historyMsgs = wireMessages.filter((m) => m.role !== 'system');
      for (const m of historyMsgs) {
        if (m.role === 'tool') expect(m.parts).toBeUndefined();
      }

      // Step 2: prepareAcpPromptPayload (metadata trim + oldest-first folding + <= 180 KB hard ceiling)
      const { payload, blocks } = buildAcpPromptBlocks({
        mode: 'full',
        system: systemStr,
        messages: historyMsgs,
        structured: false,
        closureTools: true,
      });

      expect(payload.totalTextBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
      expect(payload.textSegments[0]).toContain('L0_V2_LATEST');
      expect(payload.textSegments[0]).not.toContain('L0_V1_OLD');
      expect(payload.textSegments[2]).toContain(bgEventText);

      const totalWireBlockBytes = blocks
        .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
        .reduce((sum, b) => sum + Buffer.byteLength(b.text, 'utf8'), 0);
      expect(totalWireBlockBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
    });
  });

  describe('5. Slash-defusal post-finalize byte ceiling enforcement (#881 Blocker closure)', () => {
    it('deducts default slash-command defusal growth during prepareAcpPromptPayload so critical ~180 KB prompts fold an extra older tool and stay <= 180 KB after finalize', () => {
      // Construct a full-mode prompt whose raw pre-defusal bytes are right below 180,000 B
      // (~179,800 B), while 150 default slash commands (`/plan`, `/goal`, `/compact`) add +450 B
      // upon defusal (would cross 180,250 B without slash-aware budget adjustment).
      const slashTail = ' /plan /goal /compact'.repeat(50); // 150 defused commands = +450 UTF-8 B
      const system = 'S'.repeat(85_000);
      const oldToolBody = `OLD_TOOL_HEAD_${'A'.repeat(20_000)}_OLD_TOOL_TAIL`;
      const messagesBase: CliGenerationMessage[] = [
        { role: 'user', content: 'Turn 1' },
        {
          role: 'assistant',
          content: 'A1',
          toolCalls: [{ id: 'tc-old', name: 'read', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 'tc-old', content: oldToolBody, isError: false },
        { role: 'assistant', content: 'A2' },
        { role: 'user', content: `CURRENT_CRITICAL_SLASH_MARKER ${slashTail} ` },
      ];
      const baseSegments = nativeAgySegments(system, messagesBase, false, undefined, {
        closureTools: false,
        budgetBytes: null,
      });
      const baseRawBytes = baseSegments.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0);
      const padBytes = ACP_SINGLE_PROMPT_SAFE_BYTES - 150 - baseRawBytes;
      expect(padBytes).toBeGreaterThan(0);

      const paddedMessages: CliGenerationMessage[] = [
        ...messagesBase.slice(0, 3),
        { role: 'assistant', content: 'A2 ' + 'P'.repeat(padBytes) },
        messagesBase[4]!,
      ];
      const rawBeforeDefuse = nativeAgySegments(system, paddedMessages, false, undefined, {
        closureTools: false,
        budgetBytes: null,
      }).reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0);
      expect(rawBeforeDefuse).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
      expect(rawBeforeDefuse + 450).toBeGreaterThan(ACP_SINGLE_PROMPT_SAFE_BYTES);

      const payload = prepareAcpPromptPayload({
        mode: 'full',
        system,
        messages: paddedMessages,
        structured: false,
        closureTools: false,
      });
      expect(payload.maxTransferBytes).toBe(ACP_SINGLE_PROMPT_SAFE_BYTES);
      expect(payload.foldedToolCount).toBe(1);
      expect(payload.totalTextBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);

      const blocks = finalizeAcpPromptBlocks(payload);
      const emittedBytes = blocks
        .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
        .reduce((sum, b) => sum + Buffer.byteLength(b.text, 'utf8'), 0);
      expect(emittedBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
      expect(blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')).toContain(
        'CURRENT_CRITICAL_SLASH_MARKER',
      );
    });

    it.each(['full', 'continuation'] as const)(
      'fails closed with AntigravityAcpInputTransferError when dense slash commands inflate %s mode beyond 180 KB',
      (mode) => {
        // 28,000 × "/plan " = 168,000 raw B (< 180 KB), but defusal adds +84,000 B -> ~252,000 B (> 180 KB & > 192 KB cliff)
        const denseSlashInput = '/plan '.repeat(28_000);
        expect(Buffer.byteLength(denseSlashInput, 'utf8')).toBe(168_000);

        expect(() =>
          prepareAcpPromptPayload({
            mode,
            system: 'sys',
            messages: [{ role: 'user', content: denseSlashInput }],
            structured: false,
            closureTools: false,
          }),
        ).toThrowError(AntigravityAcpInputTransferError);

        expect(() =>
          buildAcpPromptBlocks({
            mode,
            system: 'sys',
            messages: [{ role: 'user', content: denseSlashInput }],
            structured: false,
            closureTools: false,
          }),
        ).toThrowError(AntigravityAcpInputTransferError);
      },
    );

    it('enforces payload.maxTransferBytes fail-closed inside finalizeAcpPromptBlocks when dynamic slashCommands push post-defusal bytes over budget', () => {
      // `/guild-custom` is NOT in DEFAULT_SLASH_COMMAND_SET, so prepareAcpPromptPayload
      // sees exact 180,000 B and passes; when newSession advertises `guild-custom`,
      // finalizeAcpPromptBlocks inflates by 20 × 3 B = +60 B -> MUST throw fail-closed!
      const customCmdText = ' /guild-custom'.repeat(20);
      const baseMsg: CliGenerationMessage[] = [{ role: 'user', content: `HDR${customCmdText} ` }];
      const initialBytes = nativeAgySegments('sys', baseMsg, false, undefined, {
        closureTools: false,
        budgetBytes: null,
      }).reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0);
      const exactPadding = ACP_SINGLE_PROMPT_SAFE_BYTES - initialBytes;
      expect(exactPadding).toBeGreaterThan(0);

      const payload = prepareAcpPromptPayload({
        mode: 'full',
        system: 'sys',
        messages: [{ role: 'user', content: `HDR${customCmdText} ${'x'.repeat(exactPadding)}` }],
        structured: false,
        closureTools: false,
      });
      expect(payload.maxTransferBytes).toBe(ACP_SINGLE_PROMPT_SAFE_BYTES);
      expect(payload.totalTextBytes).toBe(ACP_SINGLE_PROMPT_SAFE_BYTES);

      // Default slash commands do not touch `/guild-custom`, so finalize stays at exact 180,000 B
      const defaultBlocks = finalizeAcpPromptBlocks(payload);
      expect(
        defaultBlocks
          .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
          .reduce((sum, b) => sum + Buffer.byteLength(b.text, 'utf8'), 0),
      ).toBe(ACP_SINGLE_PROMPT_SAFE_BYTES);

      // Dynamic session command `guild-custom` adds +60 B -> 180,060 B > 180,000 B -> fail-closed!
      expect(() => finalizeAcpPromptBlocks(payload, ['guild-custom'])).toThrowError(
        AntigravityAcpInputTransferError,
      );

      // Custom maxTransferBytes is also preserved on payload and enforced in finalizeAcpPromptBlocks
      const customCeiling = 2_000;
      const smallPayload = prepareAcpPromptPayload({
        mode: 'continuation',
        system: 'sys',
        messages: [{ role: 'user', content: `${' /custom-dyn'.repeat(10)} ${'z'.repeat(1_800)}` }],
        structured: false,
        maxTransferBytes: customCeiling,
      });
      expect(smallPayload.maxTransferBytes).toBe(customCeiling);
      const padToCustomExact = customCeiling - smallPayload.totalTextBytes;
      const exactCustomPayload = prepareAcpPromptPayload({
        mode: 'continuation',
        system: 'sys',
        messages: [
          {
            role: 'user',
            content: `${' /custom-dyn'.repeat(10)} ${'z'.repeat(1_800 + padToCustomExact)}`,
          },
        ],
        structured: false,
        maxTransferBytes: customCeiling,
      });
      expect(exactCustomPayload.totalTextBytes).toBe(customCeiling);
      expect(() => finalizeAcpPromptBlocks(exactCustomPayload, ['custom-dyn'])).toThrowError(
        AntigravityAcpInputTransferError,
      );
    });
  });

  describe('6. Offline replay of 10:47:39 (~180.2 KB 31-tool cold rebuild -> < 140 KB with compact stubs & reasoning_content stripping)', () => {
    it('keeps a 31-tool + 85 KB system + multi-step reasoning_content session strictly < 140 KB with zero overflow', () => {
      const system = '系统写作基线指令与世界观背景。'.repeat(2_000); // ~84 KB UTF-8
      expect(Buffer.byteLength(system, 'utf8')).toBeGreaterThan(80_000);

      // Simulate 31 historical tool calls across 6 turns + reasoning_content + a 5 KB prose tail.
      // Under old 964 B stubs + leaked reasoning, 84 KB + 31*964 B (~30 KB) + 35 KB reasoning + 32 KB prose = ~181 KB (> 180 KB!).
      const messages: CliGenerationMessage[] = [];
      let toolIdx = 0;
      for (let turn = 1; turn <= 6; turn++) {
        messages.push({ role: 'user', content: `第${turn}轮需求：继续深化角色动机与章节伏笔。` });
        const toolsInTurn = turn === 6 ? 6 : 5; // 5*5 + 6 = 31 tools
        for (let k = 0; k < toolsInTurn; k++) {
          toolIdx++;
          const callId = `tc-104739-${toolIdx}`;
          messages.push({
            role: 'assistant',
            content: `调用工具 ${toolIdx}`,
            reasoning_content: `第${turn}轮第${k + 1}步深度思考推理过程。`.repeat(40), // ~1.4 KB each -> ~43 KB total
            toolCalls: [
              { id: callId, name: 'recall_story', arguments: `{"query":"q-${toolIdx}"}` },
            ],
          });
          messages.push({
            role: 'tool',
            toolCallId: callId,
            content:
              `TOOL_${toolIdx}_HEAD ` +
              '历史原典检索命中片段内容。'.repeat(180) +
              ` TOOL_${toolIdx}_TAIL`,
            isError: false,
          });
        }
        messages.push({
          role: 'assistant',
          content: `第${turn}轮阶段汇报：已完成本轮核查与角色关系对齐。`.repeat(10),
        });
      }
      messages.push({ role: 'user', content: '请综合以上 31 次检索结果给出最终定稿方案。' });

      const rawBytes = nativeAgySegments(system, messages, false, undefined, {
        closureTools: true,
        budgetBytes: null,
      }).reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0);
      expect(rawBytes).toBeGreaterThan(300_000);

      // With budgetBytes = 140_000 (proving compact ~280 B stubs + reasoning_content stripping achieve < 140 KB comfortably!)
      const fitted140 = prepareAcpPromptPayload({
        mode: 'full',
        system,
        messages,
        structured: false,
        closureTools: true,
        maxTransferBytes: 140_000,
      });
      expect(fitted140.totalTextBytes).toBeLessThan(140_000);
      expect(fitted140.textSegments[2]).toContain('请综合以上 31 次检索结果给出最终定稿方案');

      // And under default 180 KB ceiling, zero overflow error is thrown.
      const fittedDefault = prepareAcpPromptPayload({
        mode: 'full',
        system,
        messages,
        structured: false,
        closureTools: true,
      });
      expect(fittedDefault.totalTextBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
    });
  });
});
