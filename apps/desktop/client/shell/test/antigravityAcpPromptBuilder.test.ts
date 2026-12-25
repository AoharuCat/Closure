import type { CliGenerationMessage } from '@closure/shared-contracts';
import { buildNativeAgySegments } from '@closure/model-protocols/antigravityCli/nativeProtocol';
import { describe, expect, it } from 'vitest';
import {
  ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES,
  ACP_CHUNKED_REPLAY_MAX_BYTES,
  ACP_MAX_TEXT_BLOCK_BYTES,
  ACP_SINGLE_PROMPT_SAFE_BYTES,
  AGY_TEXT_ONLY_NO_TOOLS_DIRECTIVE,
  AntigravityAcpInputTransferError,
  buildAcpPromptBlocks,
  finalizeAcpPromptBlocks,
  finalizeAcpSeedRoundBlocks,
  preflightAcpTurnPayload,
  prepareAcpPromptPayload,
  QUALIFIED_INPUT_TRANSFER_BYTES,
  splitUtf8TextBlocks,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpPromptBuilder';
import { tryPlanAcpChunkedSeedReplay } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpSeedReplay';
import { SLASH_DEFUSE_MARKER } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpOutputFilter';

const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64');

const VALID_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]).toString('base64');

describe('antigravityAcpPromptBuilder', () => {
  it('splits multi-byte CJK, Emoji surrogate pairs, and rare Extension-B hanzi losslessly within UTF-8 limits', () => {
    // Mix ASCII, 3-byte CJK, 4-byte emoji surrogate pairs, and 4-byte CJK Extension B (𠀀 = U+20000)
    const unit = 'a中🚀𠀀🎉汉';
    const text = unit.repeat(200);
    for (const limit of [4, 5, 7, 11, 17, 64]) {
      const blocks = splitUtf8TextBlocks(text, limit);
      expect(blocks.length).toBeGreaterThan(1);
      for (const block of blocks) {
        expect(block.type).toBe('text');
        expect(block.text.length).toBeGreaterThan(0);
        expect(Buffer.byteLength(block.text, 'utf8')).toBeLessThanOrEqual(limit);
        // Must never leave an unpaired leading/trailing UTF-16 surrogate
        const firstCode = block.text.charCodeAt(0);
        const lastCode = block.text.charCodeAt(block.text.length - 1);
        expect(firstCode >= 0xdc00 && firstCode <= 0xdfff).toBe(false);
        expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
        // Round-trip through UTF-8 must be lossless (no U+FFFD corruption)
        expect(Buffer.from(block.text, 'utf8').toString('utf8')).toBe(block.text);
      }
      expect(blocks.map((b) => b.text).join('')).toBe(text);
    }
  });

  it('prefers breaking near newlines and enforces the default 120 KiB single-block ceiling', () => {
    const line = `${'这是一段包含换行符的长中文小说正文段落，用于验证分块优先在换行符附近切分。'.repeat(2)}\n`;
    const repeatCount = Math.ceil(
      (ACP_MAX_TEXT_BLOCK_BYTES * 2.4) / Buffer.byteLength(line, 'utf8'),
    );
    const longText = line.repeat(repeatCount);
    expect(Buffer.byteLength(longText, 'utf8')).toBeGreaterThan(ACP_MAX_TEXT_BLOCK_BYTES * 2);

    const blocks = splitUtf8TextBlocks(longText);
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;
      expect(Buffer.byteLength(block.text, 'utf8')).toBeLessThanOrEqual(ACP_MAX_TEXT_BLOCK_BYTES);
      if (i < blocks.length - 1) {
        expect(block.text.endsWith('\n')).toBe(true);
      }
    }
    expect(blocks.map((b) => b.text).join('')).toBe(longText);
  });

  it('enforces text transfer byte ceiling fail-closed (both 512 KiB and QUALIFIED_INPUT_TRANSFER_BYTES)', () => {
    const ceiling512KiB = 512 * 1024;
    const oversizedFor512 = 'x'.repeat(ceiling512KiB + 1024);
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system: 'sys',
        messages: [{ role: 'user', content: oversizedFor512 }],
        structured: false,
        maxTransferBytes: ceiling512KiB,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);

    const oversizedForDefault = 'y'.repeat(QUALIFIED_INPUT_TRANSFER_BYTES + 1);
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system: 'sys',
        messages: [{ role: 'user', content: oversizedForDefault }],
        structured: false,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);
  });

  it('builds full mode vs incremental continuation mode with slash command defusal', () => {
    const history: CliGenerationMessage[] = [
      { role: 'user', content: 'First turn /plan now' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Follow-up turn /grill-me and /custom-cmd now' },
    ];

    const full = buildAcpPromptBlocks({
      mode: 'full',
      system: 'System rules /plan',
      messages: history,
      structured: false,
      slashCommands: ['plan', 'grill-me', 'custom-cmd'],
    });
    const fullTexts = full.blocks.map((b) => (b.type === 'text' ? b.text : ''));
    expect(fullTexts).toHaveLength(3);
    expect(fullTexts[0]).toContain(`System rules /${SLASH_DEFUSE_MARKER}plan`);
    expect(fullTexts[1]).toContain('Closure committed native history (JSON):');
    expect(fullTexts[1]).toContain('First answer');
    expect(fullTexts[2]).toContain(`/${SLASH_DEFUSE_MARKER}grill-me`);
    expect(fullTexts[2]).toContain(`/${SLASH_DEFUSE_MARKER}custom-cmd`);

    // Continuation mode sends ONLY suffixMessages, without repeating system or earlier history
    const continuation = buildAcpPromptBlocks({
      mode: 'continuation',
      system: 'System rules /plan',
      messages: [history[2]!],
      structured: false,
      slashCommands: ['plan', 'grill-me', 'custom-cmd'],
    });
    expect(continuation.blocks).toHaveLength(1);
    const contText = continuation.blocks[0]!.type === 'text' ? continuation.blocks[0]!.text : '';
    expect(contText.startsWith('Closure continuation messages (JSON):\n')).toBe(true);
    expect(contText).not.toContain('System rules');
    expect(contText).not.toContain('First answer');
    expect(contText).toContain(`/${SLASH_DEFUSE_MARKER}grill-me`);
    expect(contText).toContain(`/${SLASH_DEFUSE_MARKER}custom-cmd`);
  });

  it('extracts original image ContentBlocks with lightweight text placeholders and excludes image bytes from text transfer budget', () => {
    // 600 KiB valid PNG base64 (> 512 KiB text ceiling, well within 8 MiB image limit)
    const largeImageBase64 = Buffer.alloc(460 * 1024, 0x42).toString('base64');
    expect(Buffer.byteLength(largeImageBase64, 'utf8')).toBeGreaterThan(512 * 1024);

    const messages: CliGenerationMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect both images' },
          { type: 'image', image: { b64Json: VALID_PNG_BASE64, mimeType: 'image/png' } },
        ],
        parts: [{ type: 'image', data: largeImageBase64, mimeType: 'image/png' }],
      },
      {
        role: 'user',
        content: 'Second image',
        parts: [{ type: 'image', data: VALID_JPEG_BASE64, mimeType: 'image/jpeg' }],
      },
    ];

    const { payload, blocks } = buildAcpPromptBlocks({
      mode: 'full',
      system: 'Visual system prompt',
      messages,
      structured: false,
      maxTransferBytes: 512 * 1024,
    });

    expect(payload.hasImages).toBe(true);
    expect(payload.images).toHaveLength(3);
    // Raw base64 must NEVER be embedded in the text JSON envelope
    expect(payload.totalTextBytes).toBeLessThan(8 * 1024);
    const textBlocks = blocks.filter(
      (b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text',
    );
    const imageBlocks = blocks.filter(
      (b): b is Extract<typeof b, { type: 'image' }> => b.type === 'image',
    );
    const joinedText = textBlocks.map((b) => b.text).join('\n');
    expect(joinedText).not.toContain(largeImageBase64);
    expect(joinedText).not.toContain(VALID_PNG_BASE64);
    expect(joinedText).toContain('inputImageId');
    expect(imageBlocks).toEqual([
      { type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' },
      { type: 'image', data: largeImageBase64, mimeType: 'image/png' },
      { type: 'image', data: VALID_JPEG_BASE64, mimeType: 'image/jpeg' },
    ]);
    // Image blocks come after all text blocks
    const firstImageIdx = blocks.findIndex((b) => b.type === 'image');
    expect(firstImageIdx).toBe(textBlocks.length);
  });

  it('fails closed on unsupported image MIME, non-canonical base64, >8 images, or >8 MiB image payload', () => {
    // Unsupported MIME (e.g. SVG)
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system: 'sys',
        messages: [
          {
            role: 'user',
            content: 'bad',
            parts: [{ type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/svg+xml' }],
          },
        ],
        structured: false,
      }),
    ).toThrow('cli-native-image-payload-invalid');

    // Non-canonical base64 (whitespace / invalid chars / non-roundtrip)
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system: 'sys',
        messages: [
          {
            role: 'user',
            content: 'bad',
            parts: [{ type: 'image', data: 'not valid base64!', mimeType: 'image/png' }],
          },
        ],
        structured: false,
      }),
    ).toThrow('cli-native-image-payload-invalid');

    // More than 8 images
    const nineParts = Array.from({ length: 9 }, () => ({
      type: 'image' as const,
      data: VALID_PNG_BASE64,
      mimeType: 'image/png',
    }));
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system: 'sys',
        messages: [{ role: 'user', content: 'too many', parts: nineParts }],
        structured: false,
      }),
    ).toThrow('cli-native-image-input-limit');

    // Over 8 MiB aggregate decoded bytes
    const hugeBase64 = Buffer.alloc(8 * 1024 * 1024 + 16, 0x11).toString('base64');
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system: 'sys',
        messages: [
          {
            role: 'user',
            content: 'too large',
            parts: [{ type: 'image', data: hugeBase64, mimeType: 'image/png' }],
          },
        ],
        structured: false,
      }),
    ).toThrow('cli-native-image-payload-invalid');
  });

  it('injects strict host-tool isolation directive only in closureTools mode (both text-only and image payloads)', () => {
    const textOnly = buildAcpPromptBlocks({
      mode: 'full',
      system: 'Base system',
      messages: [{ role: 'user', content: 'Look up the wiki' }],
      structured: false,
    });
    const textOnlyHead = textOnly.blocks[0]!.type === 'text' ? textOnly.blocks[0]!.text : '';
    expect(textOnlyHead).not.toContain('STRICT TOOL ISOLATION:');

    const withTools = buildAcpPromptBlocks({
      mode: 'full',
      system: 'Base system',
      messages: [{ role: 'user', content: 'Look up the wiki' }],
      structured: false,
      closureTools: true,
    });
    const withToolsHead = withTools.blocks[0]!.type === 'text' ? withTools.blocks[0]!.text : '';
    expect(withToolsHead).toContain('STRICT TOOL ISOLATION:');
    expect(withToolsHead).toContain('search_web');
    expect(withToolsHead).toContain('wiki_search');
    expect(withToolsHead).toContain('web_fetch');

    const withToolsAndImage = buildAcpPromptBlocks({
      mode: 'full',
      system: 'Base system',
      messages: [
        {
          role: 'user',
          content: 'Inspect image and look up wiki',
          parts: [{ type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' }],
        },
      ],
      structured: false,
      closureTools: true,
    });
    const withToolsImageHead =
      withToolsAndImage.blocks[0]!.type === 'text' ? withToolsAndImage.blocks[0]!.text : '';
    expect(withToolsImageHead).toContain('STRICT TOOL ISOLATION:');
    expect(withToolsImageHead).toContain('dispatch_researcher');

    const explicitTextOnly = buildAcpPromptBlocks({
      mode: 'full',
      system: 'Base system',
      messages: [{ role: 'user', content: 'Analyze chapter pacing only' }],
      structured: false,
      closureTools: false,
    });
    const explicitTextOnlyHead =
      explicitTextOnly.blocks[0]!.type === 'text' ? explicitTextOnly.blocks[0]!.text : '';
    expect(explicitTextOnlyHead).toContain(AGY_TEXT_ONLY_NO_TOOLS_DIRECTIVE);
    expect(explicitTextOnlyHead).toContain('search_web');
    expect(explicitTextOnlyHead).toContain('read_url_content');
    expect(explicitTextOnlyHead).toContain('view_file');
    expect(explicitTextOnlyHead).toContain('run_command');
    expect(explicitTextOnlyHead).not.toContain('STRICT TOOL ISOLATION:');

    const explicitTextOnlyImage = buildAcpPromptBlocks({
      mode: 'full',
      system: 'Base system',
      messages: [
        {
          role: 'user',
          content: 'Describe this image directly',
          parts: [{ type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' }],
        },
      ],
      structured: false,
      closureTools: false,
    });
    const explicitTextOnlyImageHead =
      explicitTextOnlyImage.blocks[0]!.type === 'text' ? explicitTextOnlyImage.blocks[0]!.text : '';
    expect(explicitTextOnlyImageHead).toContain(AGY_TEXT_ONLY_NO_TOOLS_DIRECTIVE);
  });

  it('Wave C Chunked Seed Replay splits 180 KB–540 KB cold full rebuilds into 1–3 <=160 KB seed rounds + final round without splitting toolCall/toolResult pairs', () => {
    const system = '系统写作基线指令。'.repeat(2_000); // ~54 KB
    // 4 recent turns (protected from Tier 5) with 60 KB each -> ~295 KB total (> 180 KB, <= 540 KB).
    // Include an atomic assistant(toolCalls) + tool reply pair right across a chunk boundary!
    const messages: CliGenerationMessage[] = [
      { role: 'user', content: `U1_${'一'.repeat(16_000)}` }, // ~48 KB
      {
        role: 'assistant',
        content: `A1_${'甲'.repeat(10_000)}`, // ~30 KB
        toolCalls: [{ id: 'atomic-pair-1', name: 'inspect_world', arguments: '{"q":"1"}' }],
      },
      { role: 'tool', toolCallId: 'atomic-pair-1', content: 'SMALL_TOOL_REPLY_1', isError: false },
      { role: 'user', content: `U2_${'二'.repeat(16_000)}` }, // ~48 KB
      { role: 'assistant', content: `A2_${'乙'.repeat(16_000)}` }, // ~48 KB
      { role: 'user', content: `U3_${'三'.repeat(16_000)}` }, // ~48 KB
      { role: 'assistant', content: `A3_${'丙'.repeat(8_000)}` }, // ~24 KB
      {
        role: 'user',
        content: 'CURRENT_FINAL_ROUND_REQUEST',
        parts: [{ type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' }],
      },
    ];

    // Disabled by default -> fail-closed AntigravityAcpInputTransferError
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system,
        messages,
        structured: false,
        closureTools: true,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);

    // Enabled on cold full rebuild -> deterministic 1–3 seed rounds + final active round
    const payload = prepareAcpPromptPayload({
      mode: 'full',
      system,
      messages,
      structured: false,
      closureTools: true,
      allowChunkedSeedReplay: true,
    });
    expect(payload.seedRounds).toBeDefined();
    expect(payload.seedRounds!.length).toBeGreaterThanOrEqual(1);
    expect(payload.seedRounds!.length).toBeLessThanOrEqual(3);
    expect(payload.maxSeedChunkBytes).toBe(ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES);
    expect(payload.hasImages).toBe(true);

    // Every seed round and the final active round must be strictly <= 160 KB post-defusal
    const roundTexts: string[] = [];
    for (let i = 0; i < payload.seedRounds!.length; i++) {
      const seedBlocks = finalizeAcpSeedRoundBlocks(
        payload.seedRounds![i]!,
        undefined,
        payload.maxSeedChunkBytes,
      );
      const seedBytes = seedBlocks.reduce(
        (sum, b) => sum + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0),
        0,
      );
      expect(seedBytes).toBeLessThanOrEqual(ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES);
      const joined = seedBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
      expect(joined).toContain(`[Context Seed ${i + 1}/${payload.seedRounds!.length}]`);
      expect(joined).toContain('Reply ONLY with: OK');
      roundTexts.push(joined);
    }
    const finalBlocks = finalizeAcpPromptBlocks(payload);
    const finalTextBlocks = finalBlocks.filter(
      (b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text',
    );
    const finalBytes = finalTextBlocks.reduce(
      (sum, b) => sum + Buffer.byteLength(b.text, 'utf8'),
      0,
    );
    expect(finalBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
    const finalJoined = finalTextBlocks.map((b) => b.text).join('');
    expect(finalJoined).toContain('[Context Seed Complete');
    expect(finalJoined).toContain('CURRENT_FINAL_ROUND_REQUEST');
    expect(finalBlocks.some((b) => b.type === 'image')).toBe(true);
    roundTexts.push(finalJoined);

    // Atomic pair (`atomic-pair-1` assistant toolCall + its tool reply) MUST land in the SAME round!
    const callRoundIdx = roundTexts.findIndex((t) => t.includes('A1_甲甲'));
    const replyRoundIdx = roundTexts.findIndex((t) => t.includes('SMALL_TOOL_REPLY_1'));
    expect(callRoundIdx).toBeGreaterThanOrEqual(0);
    expect(replyRoundIdx).toBe(callRoundIdx);

    // Over 540 KB -> strictly fail-closed AntigravityAcpInputTransferError
    const over540Messages: CliGenerationMessage[] = [
      { role: 'user', content: `H1_${'X'.repeat(150_000)}` },
      { role: 'assistant', content: `H2_${'Y'.repeat(150_000)}` },
      { role: 'user', content: `H3_${'Z'.repeat(150_000)}` },
      { role: 'assistant', content: `H4_${'W'.repeat(150_000)}` },
      { role: 'user', content: 'current' },
    ];
    expect(Buffer.byteLength(JSON.stringify(over540Messages), 'utf8')).toBeGreaterThan(
      ACP_CHUNKED_REPLAY_MAX_BYTES,
    );
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system: 'sys',
        messages: over540Messages,
        structured: false,
        allowChunkedSeedReplay: true,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);
  });

  it('losslessly splits a single oversized plain-text user message (conv=2477 220 KB Markdown + emoji) into 1–3 <=160 KB seed rounds + <=180 KB final round and fails closed on >540 KB or non-text payloads', () => {
    const system = '你是深度推演专家，请基于以下完整材料做出严格推演。'.repeat(70); // ~5 KB UTF-8
    expect(Buffer.byteLength(system, 'utf8')).toBeGreaterThan(4_500);

    // Build a realistic ~220 KB Chinese Markdown + emoji user message with `## ` sections & `\n\n` paragraphs
    const sections: string[] = [];
    for (let s = 1; s <= 12; s++) {
      const heading = `## 第${s}节 势力博弈与证据考据 🧙‍♂️🔥`;
      const paras = Array.from(
        { length: 6 },
        (_, p) =>
          `段落${s}-${p + 1}：林澈在边境要塞查证旧案，记录各方势力动向🚀𠀀🎉。` +
          '卷宗证据显示主线矛盾与资源分配存在结构性冲突，需要逐条核验。'.repeat(34),
      ).join('\n\n');
      sections.push(`${heading}\n\n${paras}`);
    }
    const markdown220Kb = `# 根问题与完整推演上下文\n\n${sections.join('\n')}\n\n## 最终任务\n请综合以上全部十二节给出结构化结论。`;
    const rawUserBytes = Buffer.byteLength(markdown220Kb, 'utf8');
    expect(rawUserBytes).toBeGreaterThan(210_000);
    expect(rawUserBytes).toBeLessThan(260_000);

    // 1. Oneshot single 220 KB Markdown user -> 1–2 seed rounds (<=160 KB) + final round (<=180 KB)
    const payload = prepareAcpPromptPayload({
      mode: 'full',
      system,
      messages: [{ role: 'user', content: markdown220Kb }],
      structured: false,
      closureTools: false,
      allowChunkedSeedReplay: true,
    });
    expect(payload.seedRounds).toBeDefined();
    expect(payload.seedRounds!.length).toBeGreaterThanOrEqual(1);
    expect(payload.seedRounds!.length).toBeLessThanOrEqual(2);

    const extractedParts: string[] = [];
    const partHeaderRe = /^Closure current user request \(Part \d+\/\d+ — [^)]+\):\n/;
    for (let i = 0; i < payload.seedRounds!.length; i++) {
      const seedBlocks = finalizeAcpSeedRoundBlocks(
        payload.seedRounds![i]!,
        undefined,
        payload.maxSeedChunkBytes,
      );
      const seedBytes = seedBlocks.reduce(
        (sum, b) => sum + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0),
        0,
      );
      expect(seedBytes).toBeLessThanOrEqual(ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES);
      const userSeg = payload.seedRounds![i]!.find((seg) => partHeaderRe.test(seg));
      expect(userSeg).toBeDefined();
      const slice = userSeg!.replace(partHeaderRe, '');
      expect(slice).not.toContain('\uFFFD');
      extractedParts.push(slice);
    }
    const finalBlocks = finalizeAcpPromptBlocks(payload);
    const finalBytes = finalBlocks.reduce(
      (sum, b) => sum + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0),
      0,
    );
    expect(finalBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);
    const finalUserSeg = payload.textSegments.find((seg) => partHeaderRe.test(seg));
    expect(finalUserSeg).toBeDefined();
    const finalSlice = finalUserSeg!.replace(partHeaderRe, '');
    expect(finalSlice).not.toContain('\uFFFD');
    extractedParts.push(finalSlice);

    // 100% character-for-character & byte-for-byte lossless reconstruction, split cleanly at `## ` boundary!
    expect(extractedParts.join('')).toBe(markdown220Kb);
    expect(extractedParts[1]!.startsWith('## ')).toBe(true);

    // 2. Dense newline-free 220 KB multi-byte CJK + emoji surrogate pair string -> safe UTF-8/UTF-16 split, 0 broken chars
    const denseUnit = '龙🚀𠀀火🔥汉';
    const dense220Kb = denseUnit.repeat(12_000); // ~240 KB, 0 newlines
    expect(Buffer.byteLength(dense220Kb, 'utf8')).toBeGreaterThan(210_000);
    const densePayload = prepareAcpPromptPayload({
      mode: 'full',
      system: 'sys',
      messages: [{ role: 'user', content: dense220Kb }],
      structured: false,
      closureTools: false,
      allowChunkedSeedReplay: true,
    });
    const denseParts = [
      ...densePayload.seedRounds!.map((r) =>
        r.find((seg) => partHeaderRe.test(seg))!.replace(partHeaderRe, ''),
      ),
      densePayload.textSegments.find((seg) => partHeaderRe.test(seg))!.replace(partHeaderRe, ''),
    ];
    for (const part of denseParts) {
      expect(Buffer.from(part, 'utf8').toString('utf8')).toBe(part);
      expect(part).not.toContain('\uFFFD');
    }
    expect(denseParts.join('')).toBe(dense220Kb);

    // 3. > 540 KB single plain-text user -> Fail-Closed: `tryPlanAcpChunkedSeedReplay` returns `null` & `prepareAcpPromptPayload` throws
    const over540Text = '超载正文内容。'.repeat(30_000); // ~630 KB
    expect(Buffer.byteLength(over540Text, 'utf8')).toBeGreaterThan(ACP_CHUNKED_REPLAY_MAX_BYTES);
    const overRendered = buildNativeAgySegments(
      system,
      [{ role: 'user', content: over540Text }],
      false,
      undefined,
      { closureTools: false, budgetBytes: ACP_SINGLE_PROMPT_SAFE_BYTES },
    );
    const overBytes = overRendered.segments.reduce(
      (s, seg) => s + Buffer.byteLength(seg, 'utf8'),
      0,
    );
    expect(
      tryPlanAcpChunkedSeedReplay(
        overRendered,
        overBytes,
        {
          mode: 'full',
          system,
          messages: [{ role: 'user', content: over540Text }],
          structured: false,
          closureTools: false,
          allowChunkedSeedReplay: true,
        },
        [],
        [],
      ),
    ).toBeNull();
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system,
        messages: [{ role: 'user', content: over540Text }],
        structured: false,
        closureTools: false,
        allowChunkedSeedReplay: true,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);

    // 4. Image-text separated chunking: oversized user text + PNG image splits text into text-only seed rounds and attaches image descriptors + binary image ONLY on the final round!
    const imageTextPayload = prepareAcpPromptPayload({
      mode: 'full',
      system,
      messages: [
        {
          role: 'user',
          content: markdown220Kb,
          parts: [{ type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' }],
        },
      ],
      structured: false,
      closureTools: false,
      allowChunkedSeedReplay: true,
    });
    expect(imageTextPayload.seedRounds?.length).toBeGreaterThanOrEqual(1);
    expect(imageTextPayload.hasImages).toBe(true);
    expect(imageTextPayload.images).toHaveLength(1);
    const imgSplitParts: string[] = [];
    for (const round of imageTextPayload.seedRounds!) {
      const seedBlocks = finalizeAcpSeedRoundBlocks(
        round,
        undefined,
        imageTextPayload.maxSeedChunkBytes,
      );
      expect(seedBlocks.some((b) => b.type === 'image')).toBe(false);
      const joined = round.join('\n');
      expect(joined).not.toContain('Attached image descriptors');
      const seg = round.find((s) => partHeaderRe.test(s));
      expect(seg).toBeDefined();
      imgSplitParts.push(seg!.replace(partHeaderRe, ''));
    }
    const imgFinalBlocks = finalizeAcpPromptBlocks(imageTextPayload);
    expect(imgFinalBlocks.filter((b) => b.type === 'image')).toHaveLength(1);
    const imgFinalUserSeg = imageTextPayload.textSegments.find((s) => partHeaderRe.test(s));
    expect(imgFinalUserSeg).toBeDefined();
    expect(imgFinalUserSeg).toContain('Attached image descriptors (JSON):');
    const [finalPartText] = imgFinalUserSeg!
      .replace(partHeaderRe, '')
      .split('\nAttached image descriptors (JSON):\n');
    imgSplitParts.push(finalPartText!);
    expect(imgSplitParts.join('')).toBe(markdown220Kb);

    // 5. Oversized atomic assistant(toolCalls)+tool group (> 180 KB, protected recent turn) -> Fail-Closed (never split)!
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system,
        messages: [
          {
            role: 'assistant',
            content: '巨型助手正文'.repeat(11_000), // ~198 KB UTF-8
            toolCalls: [{ id: 'giant-tc', name: 'inspect_world', arguments: '{"q":"1"}' }],
          },
          { role: 'tool', toolCallId: 'giant-tc', content: 'ok', isError: false },
          { role: 'user', content: '继续' },
        ],
        structured: false,
        closureTools: true,
        allowChunkedSeedReplay: true,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);

    // 6. Plain-text user exceeding maxSeedChunks capacity (e.g. 420 KB with maxSeedChunks=1) -> Fail-Closed!
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system,
        messages: [{ role: 'user', content: '长段内容测试。'.repeat(20_000) }],
        structured: false,
        closureTools: false,
        allowChunkedSeedReplay: true,
        maxSeedChunks: 1,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);
  });

  it('uses full 180 KB finalLimit on early seed exit (170 KB tail fits without 160 KB failure) and downgrades >180 KB continuation to full chunked replay', () => {
    const system = '系统指令。'.repeat(200);
    const earlyHistory: CliGenerationMessage = {
      role: 'user',
      content: `EARLY_HISTORY_${'史'.repeat(30_000)}`,
    };
    const atomicTail168Kb: CliGenerationMessage = {
      role: 'assistant',
      content: `TAIL_168KB_${'尾'.repeat(55_000)}`,
      toolCalls: [{ id: 'tc-tail', name: 'read_chapters', arguments: '{"chapter":1}' }],
    };
    const tailReply: CliGenerationMessage = {
      role: 'tool',
      toolCallId: 'tc-tail',
      content: 'TAIL_REPLY_OK',
      isError: false,
    };
    const currentReq: CliGenerationMessage = { role: 'user', content: '请基于上述尾段继续写作。' };

    const tailPayload = prepareAcpPromptPayload({
      mode: 'full',
      system,
      messages: [earlyHistory, atomicTail168Kb, tailReply, currentReq],
      structured: false,
      closureTools: true,
      allowChunkedSeedReplay: true,
    });
    expect(tailPayload.seedRounds).toHaveLength(1);
    const tailFinalBlocks = finalizeAcpPromptBlocks(tailPayload);
    const tailFinalBytes = tailFinalBlocks.reduce(
      (sum, b) => sum + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0),
      0,
    );
    expect(tailFinalBytes).toBeGreaterThan(ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES);
    expect(tailFinalBytes).toBeLessThanOrEqual(ACP_SINGLE_PROMPT_SAFE_BYTES);

    const bigSuffix: CliGenerationMessage[] = [
      { role: 'user', content: `SUFFIX_1_${'增'.repeat(35_000)}` },
      { role: 'assistant', content: `SUFFIX_2_${'量'.repeat(35_000)}` },
      { role: 'user', content: 'CONTINUE_REQ' },
    ];
    const fullMessages: CliGenerationMessage[] = [
      { role: 'user', content: 'PREFIX_ANCHOR_1' },
      { role: 'assistant', content: 'PREFIX_ANCHOR_2' },
      ...bigSuffix,
    ];
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'continuation',
        system,
        messages: bigSuffix,
        fullMessages,
        structured: false,
        allowChunkedSeedReplay: false,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);

    const downgraded = prepareAcpPromptPayload({
      mode: 'continuation',
      system,
      messages: bigSuffix,
      fullMessages,
      structured: false,
      allowChunkedSeedReplay: true,
    });
    expect(downgraded.mode).toBe('full');
    expect(downgraded.seedRounds?.length).toBeGreaterThanOrEqual(1);
    const allText = [...downgraded.seedRounds!.flat(), ...downgraded.textSegments].join('\n');
    expect(allText).toContain('PREFIX_ANCHOR_1');
    expect(allText).toContain('CONTINUE_REQ');
  });

  it('fails closed on continuation overflow without fullMessages, does not skip preflight for system messages, preserves name/timestamp on split history, rejects conflicting parts text, and caps chunk/final budgets by maxTransferBytes', () => {
    const bigSuffix: CliGenerationMessage[] = [
      { role: 'user', content: `S1_${'甲'.repeat(35_000)}` },
      { role: 'assistant', content: `S2_${'乙'.repeat(35_000)}` },
      { role: 'user', content: 'NEXT' },
    ];
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'continuation',
        system: 'sys',
        messages: bigSuffix,
        structured: false,
        allowChunkedSeedReplay: true,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);

    expect(() =>
      preflightAcpTurnPayload({ system: 'sys', structured: false, closureTools: false }, [
        { role: 'system', content: 'inline system note' },
        { role: 'user', content: 'A'.repeat(200_000) },
        { role: 'assistant', content: 'B'.repeat(200_000) },
        { role: 'user', content: 'C'.repeat(200_000) },
      ]),
    ).toThrowError(AntigravityAcpInputTransferError);

    // Preserves name/timestamp metadata when splitting oversized history user message,
    // and enforces chunkSafe/finalSafe <= caller maxTransferBytes.
    const namedPayload = prepareAcpPromptPayload({
      mode: 'full',
      system: 'sys',
      messages: [
        {
          role: 'user',
          name: 'author-main',
          timestamp: 1700000123,
          content: `HISTORICAL_NOTE_${'文'.repeat(28_000)}`,
        } as unknown as CliGenerationMessage,
        { role: 'assistant', content: 'ack' },
        { role: 'user', content: 'follow-up' },
      ],
      structured: false,
      allowChunkedSeedReplay: true,
      maxTransferBytes: 50_000,
    });
    expect(namedPayload.seedRounds?.length).toBeGreaterThanOrEqual(1);
    expect(namedPayload.maxSeedChunkBytes).toBeLessThanOrEqual(50_000);
    expect(namedPayload.maxTransferBytes).toBeLessThanOrEqual(50_000);
    const joinedSeeds = [...namedPayload.seedRounds!.flat(), ...namedPayload.textSegments].join(
      '\n',
    );
    expect(joinedSeeds).toContain('"name":"author-main"');
    expect(joinedSeeds).toContain('"timestamp":1700000123');

    // Conflicting parts text on an array-content user message refuses splitting (fail-closed, zero silent drop).
    expect(() =>
      prepareAcpPromptPayload({
        mode: 'full',
        system: 'sys',
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'A'.repeat(190_000) }],
            parts: [{ type: 'text', text: 'DIFFERENT_PARTS_TEXT' }],
          } as unknown as CliGenerationMessage,
        ],
        structured: false,
        allowChunkedSeedReplay: true,
      }),
    ).toThrowError(AntigravityAcpInputTransferError);
  });
});
