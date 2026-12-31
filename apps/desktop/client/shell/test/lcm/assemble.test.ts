import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import type { AssistantMessage, FauxContentBlock } from '@earendil-works/pi-ai';
import type { EntryId } from '@earendil-works/pi-durable';
import {
  DEFAULT_HOST_MAX_VIEW_TOKENS,
  LcmViewOverflowError,
  entryRefKey,
  estimateLcmTokens,
  partRefKey,
  summarySuppressionState,
} from '@closure/pi-runtime-host/runtime/lcm';
import type { LcmAssembleResult } from '@closure/pi-runtime-host/runtime/lcm';
import { workbenchLcmMessages } from '@closure/pi-runtime-host/runtime/piDurable/workbenchLcm';
import {
  SUMMARY_PREFIX,
  SUMMARY_SUFFIX,
  compactOnce,
  dbPathIn,
  entryRows,
  lcmEdges,
  lcmSummaryNodes,
  makeLcmLayer,
  makeTempDir,
  openLcmFixture,
  rmBestEffort,
  runTurn,
} from './lcmFixture';
import type { EntryRecord, LcmFixture } from './lcmFixture';

// ── MR-4 LCM assemble/view 叶轮（L02 / L09-assemble / L11-view / L12-view / L01-view）──
//
// 纪律：摘要生产者永远是真实 native stock compaction（`compactOnce` =
// `conv.compact()` → 物理 summarize 请求 → placement write submission → 同事务
// provenance）；本文件只做**消费面**断言（`ClosureLcmLayer.assembleView`）。edits
// 叠改、tool 配对等 entries 均经真实 durable 路径产生（`conv.submit` 的 input /
// write submission——上游 admitSubmission 追加不可变 entry，原生 ContextView 与
// assemble.ts 同消费 `record.edits`），绝不手写 INSERT entries/provenance。
//
// 覆盖（任务 expected-cases）：
// - L02（AC-01/AC-05）：真实 compact 后视图 = 剥 envelope 的 summary 正文 + 保尾
//   entries（≥ firstKept，minus summary entry 自身）；required reasoning（带
//   signature 的 thinking）叠改 omit 不丢（requiredPreserved 留痕）；tool 配对
//   闭包（孤儿 toolResult 剔除 + pairingAdjusted 留痕）；pinned 前缀计量；溢出
//   显式 LcmViewOverflowError（绝不静默删 required 内容）。
// - L09-assemble-half（AC-01/AC-04/AC-05）：视图 token 窗被宿主 pinned 预算钳制；
//   UTF-8 中文 turns/summary 逐字节存活。
// - L11-view-half（AC-05，简式）：任何 compaction 之前 assembleView 返回
//   summary === null 的全量视图（无假摘要）。
// - L12-view-half（AC-06）：entry/conversation 撤销剔除 + revokedOmitted 留痕；
//   源 entry 撤销 → summary **正文**压制（suppressedReason）；被撤销正文不在
//   视图结果任何位置泄露。
// - L01-view：相同正文、不同 entry id 的两个 assistant entry——coverage 认 id
//   不认 body（身份 = (conversation, entry, part)）。

const dir = makeTempDir('lcm-assemble-view-');
afterAll(() => rmBestEffort(dir));

async function openFixture(dbName: string): Promise<LcmFixture> {
  return openLcmFixture({ dbPath: dbPathIn(dir, dbName), projectPath: path.join(dir, 'project') });
}

// ── 形状提取小工具（视图 message 为 unknown；按结构收窄，不依赖上游具体类型）──

interface ShapedMessage {
  readonly role?: unknown;
  readonly content?: unknown;
}

function messageShape(message: unknown): ShapedMessage {
  return message as ShapedMessage;
}

function roleOf(message: unknown): string {
  return typeof messageShape(message).role === 'string'
    ? (messageShape(message).role as string)
    : '';
}

function textPartsOf(message: unknown): string[] {
  const content = messageShape(message).content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (part): part is { type: 'text'; text: string } =>
        part !== null &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text);
}

function firstTextOf(message: unknown): string {
  return textPartsOf(message)[0] ?? '';
}

// ── token 计量镜像（assemble.ts estimateTokensOfMessage 的同式启发式；对账用）──

function estimateMessageTokensMirror(message: unknown): number {
  const content = messageShape(message).content;
  if (typeof content === 'string') return estimateLcmTokens(content) + 4;
  if (!Array.isArray(content)) return 4;
  let total = 4;
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue;
    const shaped = part as { text?: unknown; thinking?: unknown; data?: unknown };
    const text =
      typeof shaped.text === 'string'
        ? shaped.text
        : typeof shaped.thinking === 'string'
          ? shaped.thinking
          : typeof shaped.data === 'string'
            ? shaped.data
            : '';
    total += estimateLcmTokens(text);
  }
  return total;
}

function estimateTailTokensMirror(view: LcmAssembleResult): number {
  let total = 0;
  for (const item of view.tail) {
    for (const wrapped of item.messages) total += estimateMessageTokensMirror(wrapped.message);
  }
  return total;
}

// ── 真实路径辅助：entry 定位 / 手动脚本轮 / 叠改 write submission ──

function kindOfRecord(recordJson: string): string {
  const parsed = JSON.parse(recordJson) as { kind?: unknown };
  return typeof parsed.kind === 'string' ? parsed.kind : '';
}

function findEntryId(rows: readonly EntryRecord[], kind: string, occurrence = 0): string {
  const hits = rows.filter((row) => kindOfRecord(row.record) === kind);
  const hit = hits[occurrence];
  expect(hit, `entry of kind ${kind} occurrence ${occurrence}`).toBeDefined();
  return String(hit.id);
}

function recordJsonOf(rows: readonly EntryRecord[], entryId: string): string {
  const row = rows.find((item) => String(item.id) === entryId);
  expect(row, `entry ${entryId}`).toBeDefined();
  return row!.record;
}

/** 手动脚本轮（runTurn 的多响应/定 timestamp 形态——同一真实 input submission 路径）。 */
async function runScriptedTurn(
  fixture: LcmFixture,
  responses: readonly AssistantMessage[],
  requestId: string,
  content: string,
): Promise<void> {
  fixture.faux.setResponses([...responses]);
  const submission = await fixture.conv.submit(
    { type: 'input', content, requestId },
    BACKGROUND_CONTEXT,
  );
  const settled = await submission.wait(BACKGROUND_CONTEXT);
  expect(settled.status).toBe('done');
}

/**
 * 叠改 omit：真实 durable write submission 追加一条携带 `edits` 的不可变 entry
 * （上游 admitSubmission 的 write 分支；原生 ContextView 与 assemble 同消费）。
 * EntryId 是 erased brand——测试边界处按数值收窄（上游 idFromNumber 未导出）。
 */
async function omitViaContextEdit(
  fixture: LcmFixture,
  targetEntryId: string,
  requestId: string,
): Promise<void> {
  const target = Number(targetEntryId) as EntryId;
  const submission = await fixture.conv.submit(
    {
      type: 'write',
      requestId,
      entry: { kind: 'lcm-test.context-edit', edits: [{ target, action: 'omit' }] },
    },
    BACKGROUND_CONTEXT,
  );
  const settled = await submission.wait(BACKGROUND_CONTEXT);
  expect(settled.status).toBe('done');
}

describe('L02 view assembly (AC-01/AC-05)', () => {
  it('real compact + follow-up turn: view = envelope-stripped summary inner + tail entries at-or-after firstKept (summary entry itself excluded), roles preserved', async () => {
    const fixture = await openFixture('l02-core.sqlite');
    try {
      await runTurn(fixture, 'first scene answer', 'r-gen-1', 'narrate the first scene');
      const SUMMARY_TEXT = 'The first scene established the harbour at dusk.';
      const placed = await compactOnce(fixture, SUMMARY_TEXT, 'r-summary-1');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      const syncResult = await lcm.sync();
      expect(syncResult.nodesWritten).toBe(1);
      expect(syncResult.gaps).toBe(0);
      await runTurn(fixture, 'second scene answer', 'r-gen-2', 'continue into the second scene');

      const view = await lcm.assembleView(fixture.conversationId);

      // summary：剥 envelope 的内层正文（落库原文带 PREFIX/SUFFIX——证明剥离真实发生）。
      expect(view.summary).not.toBeNull();
      expect(view.summary!.text).toBe(SUMMARY_TEXT);
      const rawPlaced = JSON.parse(
        recordJsonOf(await entryRows(fixture.rt, fixture.conv.id), String(placed.summaryEntryId)),
      ) as {
        model: { content: { text?: string }[] }[];
      };
      expect(rawPlaced.model[0]!.content[0]!.text).toBe(
        SUMMARY_PREFIX + SUMMARY_TEXT + SUMMARY_SUFFIX,
      );
      expect(view.summary!.firstKept).toBe(placed.firstKept);
      expect(view.summary!.depth).toBe(0);
      expect(view.summary!.suppressedReason).toBeUndefined();

      // 保尾：≥ firstKept 的全部 entries，minus summary entry 自身；kind/role 保序。
      // （compact 后的后继 generation 会重述 positional system prompt——真实
      // pi.system entry（空 content）落在 user 与 assistant 之间，属保尾段。）
      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const expectedTailIds = rows
        .filter((row) => row.id >= Number(placed.firstKept) && row.id !== placed.summaryEntryId)
        .map((row) => String(row.id));
      expect(expectedTailIds).toHaveLength(4);
      expect(view.tail.map((item) => item.entryId)).toEqual(expectedTailIds);
      expect(view.tail.map((item) => item.kind)).toEqual(
        expectedTailIds.map((id) => kindOfRecord(recordJsonOf(rows, id))),
      );
      expect(view.tail.map((item) => roleOf(item.messages[0]!.message))).toEqual([
        'assistant',
        'user',
        'system',
        'assistant',
      ]);
      expect(firstTextOf(view.tail[0]!.messages[0]!.message)).toBe('first scene answer');
      expect(firstTextOf(view.tail[1]!.messages[0]!.message)).toBe(
        'continue into the second scene',
      );
      expect(firstTextOf(view.tail[3]!.messages[0]!.message)).toBe('second scene answer');

      // 计量：pinned 0；total = summary 内层 tokens + 保尾 tokens（镜像对账）。
      expect(view.pinnedPrefixTokens).toBe(0);
      expect(view.tokenEstimate).toBe(
        estimateLcmTokens(SUMMARY_TEXT) + estimateTailTokensMirror(view),
      );
      expect(view.pairingAdjusted).toEqual([]);
      expect(view.requiredPreserved).toEqual([]);
      expect(view.revokedOmitted).toEqual([]);
    } finally {
      await fixture.rt.close();
    }
  });

  it('required reasoning: signature-bearing thinking survives an omit overlay (requiredPreserved); unsigned thinking entry is dropped by the same overlay', async () => {
    const fixture = await openFixture('l02-reasoning.sqlite');
    try {
      const signedThinking = {
        type: 'thinking',
        thinking: 'chain of thought for the scene',
        thinkingSignature: 'sig-lcm-1',
      } as FauxContentBlock;
      await runTurn(
        fixture,
        [signedThinking, fauxText('assistant answer with required reasoning')],
        'r-gen-1',
        'think hard',
      );
      await runTurn(
        fixture,
        [fauxThinking('unsigned musing'), fauxText('assistant answer without signature')],
        'r-gen-2',
        'think again',
      );

      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const signedId = findEntryId(rows, 'pi.assistant', 0);
      const unsignedId = findEntryId(rows, 'pi.assistant', 1);
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      // 无叠改：带 signature 的 thinking 原样在视图内（requiredPreserved 此时为空——
      // 该留痕只在叠改试图 omit 时产生）。
      let view = await lcm.assembleView(fixture.conversationId);
      expect(view.tail.map((item) => item.entryId)).toContain(signedId);
      const signedItem = view.tail.find((item) => item.entryId === signedId)!;
      const signedContent = messageShape(signedItem.messages[0]!.message).content as {
        type?: string;
        thinkingSignature?: string;
      }[];
      expect(
        signedContent.some(
          (part) => part.type === 'thinking' && part.thinkingSignature === 'sig-lcm-1',
        ),
      ).toBe(true);
      expect(view.requiredPreserved).toEqual([]);

      // 叠改 omit：带 signature 的 entry 视图保底保留并留痕；无 signature 的 entry 被删。
      await omitViaContextEdit(fixture, signedId, 'edit-signed');
      await omitViaContextEdit(fixture, unsignedId, 'edit-unsigned');
      view = await lcm.assembleView(fixture.conversationId);
      const ids = view.tail.map((item) => item.entryId);
      expect(ids).toContain(signedId);
      expect(ids).not.toContain(unsignedId);
      expect(view.requiredPreserved).toEqual([signedId]);
      // 保底保留的是原 entry 的 model messages（omit 不携带替换消息）。
      const preserved = view.tail.find((item) => item.entryId === signedId)!;
      expect(firstTextOf(preserved.messages[0]!.message)).toBe(
        'assistant answer with required reasoning',
      );
      const preservedContent = messageShape(preserved.messages[0]!.message).content as {
        type?: string;
        thinkingSignature?: string;
      }[];
      expect(
        preservedContent.some(
          (part) => part.type === 'thinking' && part.thinkingSignature === 'sig-lcm-1',
        ),
      ).toBe(true);
    } finally {
      await fixture.rt.close();
    }
  });

  it('tool-pair closure: real assistant(toolCall)+toolResult pair survives; omitting the assistant drops the orphan toolResult with pairingAdjusted trace', async () => {
    const fixture = await openFixture('l02-pairing.sqlite');
    try {
      // 真实路径产对：stopReason 'toolUse' → startToolRound 追加 assistant(toolCall)
      // + pi.tool-result（root agent 未注册工具 → tool_unavailable 即刻配对），随后
      // 后继 generation 消耗第二条脚本响应结束本轮。
      await runScriptedTurn(
        fixture,
        [
          fauxAssistantMessage(
            [fauxToolCall('read_notes', { topic: 'anchor' }, { id: 'call-42' })],
            {
              stopReason: 'toolUse',
              responseId: 'r-tool-call',
            },
          ),
          fauxAssistantMessage('tool round is over', { responseId: 'r-tool-after' }),
        ],
        'gen-tool-1',
        'consult the notes',
      );

      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const assistantWithCallId = findEntryId(rows, 'pi.assistant', 0);
      const toolResultId = findEntryId(rows, 'pi.tool-result', 0);
      const assistantRecord = JSON.parse(recordJsonOf(rows, assistantWithCallId)) as {
        model: { content: { type?: string; id?: string }[] }[];
      };
      expect(
        assistantRecord.model[0]!.content.some(
          (part) => part.type === 'toolCall' && part.id === 'call-42',
        ),
      ).toBe(true);
      const toolResultRecord = JSON.parse(recordJsonOf(rows, toolResultId)) as {
        model: { toolCallId?: string; toolName?: string }[];
      };
      expect(toolResultRecord.model[0]!.toolCallId).toBe('call-42');

      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      // 配对闭包保持：双方都在视图内，无调整留痕。
      let view = await lcm.assembleView(fixture.conversationId);
      const idsBefore = view.tail.map((item) => item.entryId);
      expect(idsBefore).toContain(assistantWithCallId);
      expect(idsBefore).toContain(toolResultId);
      expect(view.pairingAdjusted).toEqual([]);

      // omit 配对 assistant → toolResult 成孤儿：显式剔除并留痕（`${entry}:${callId}` +
      // 整 entry 只剩孤儿时的 `${entry}:*`）。
      await omitViaContextEdit(fixture, assistantWithCallId, 'edit-assistant');
      view = await lcm.assembleView(fixture.conversationId);
      const idsAfter = view.tail.map((item) => item.entryId);
      expect(idsAfter).not.toContain(assistantWithCallId);
      expect(idsAfter).not.toContain(toolResultId);
      expect(view.pairingAdjusted).toEqual([`${toolResultId}:call-42`, `${toolResultId}:*`]);
    } finally {
      await fixture.rt.close();
    }
  });

  it('pinned prefix: override contributes pinnedPrefixTokens to the total (unbudgeted call has zero)', async () => {
    const fixture = await openFixture('l02-pinned.sqlite');
    try {
      await runTurn(fixture, 'pinned scene answer', 'r-gen-1', 'narrate');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      const bare = await lcm.assembleView(fixture.conversationId);
      expect(bare.pinnedPrefixTokens).toBe(0);

      const pinnedPrefix = [
        { label: 'CHARACTERS', content: '陈默 — harbour engineer; 林然 — pilot.' },
        { label: 'STYLE', content: 'sparse prose, rain motif' },
      ];
      const withPinned = await lcm.assembleView(fixture.conversationId, { pinnedPrefix });
      const expectedPinnedTokens = pinnedPrefix.reduce(
        (total, item) => total + estimateLcmTokens(`${item.label}\n${item.content}`),
        0,
      );
      expect(withPinned.pinnedPrefixTokens).toBe(expectedPinnedTokens);
      expect(withPinned.tokenEstimate - bare.tokenEstimate).toBe(expectedPinnedTokens);
      // pinned 只计量，不进 messages/tail。
      expect(withPinned.tail).toEqual(bare.tail);
    } finally {
      await fixture.rt.close();
    }
  });

  it('overflow: maxTokens below the required baseline throws LcmViewOverflowError (explicit, required content never silently dropped)', async () => {
    const fixture = await openFixture('l02-overflow.sqlite');
    try {
      await runTurn(
        fixture,
        'overflow probe answer'.repeat(8),
        'r-gen-1',
        'a reasonably long turn body',
      );
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      const baseline = await lcm.assembleView(fixture.conversationId);
      expect(baseline.tokenEstimate).toBeGreaterThan(1);

      let caught: unknown;
      try {
        await lcm.assembleView(fixture.conversationId, { limits: { maxTokens: 1 } });
      } catch (error) {
        caught = error;
      }
      expect(caught, 'tiny maxTokens must overflow').toBeInstanceOf(LcmViewOverflowError);
      const overflow = caught as LcmViewOverflowError;
      expect(overflow.conversationId).toBe(fixture.conversationId);
      expect(overflow.maxTokens).toBe(1);
      expect(overflow.requiredBaselineTokens).toBe(baseline.tokenEstimate);
      expect(overflow.requiredBaselineTokens).toBeGreaterThan(overflow.maxTokens);

      // 溢出是显式失败而非静默裁剪：随后正常窗仍返回全量内容。
      const after = await lcm.assembleView(fixture.conversationId);
      expect(after.tokenEstimate).toBe(baseline.tokenEstimate);
      expect(after.tail).toEqual(baseline.tail);
    } finally {
      await fixture.rt.close();
    }
  });
});

describe('L09 assemble: host pinned budget clamp + UTF-8 survival (AC-01/AC-04/AC-05)', () => {
  it('requested window above the host pinned budget is clamped (overflow reports the clamped cap); Chinese turns/summary survive byte-exact', async () => {
    const CN_USER =
      '请继续写第二章：雨夜的海港小镇，陈默撑着一把破伞走过码头，远处灯塔的光在暴风雨里忽明忽暗，他想起七年前与林然的约定。';
    const CN_ASSISTANT =
      '第二章开场：雨水顺着陈默的帽檐滑落，他在灯塔基座旁发现了那把生锈的黄铜钥匙，钥匙柄上刻着一个已经模糊的「林」字，海风把远处的汽笛声撕成碎片，而他知道，有些门一旦推开就再也关不上了。';
    const CN_SUMMARY =
      '第一章摘要：陈默抵达海港小镇，在码头的旧仓库里与林然重逢；两人翻出七年前共同修复灯塔时的图纸，决定在暴风雨来临之前连夜让灯塔重新亮起来，而图纸边缘那个反复出现的匿名批注成为了新的悬念。';
    const fixture = await openFixture('l09-clamp-utf8.sqlite');
    try {
      await runTurn(fixture, CN_ASSISTANT, 'r-gen-1', CN_USER);
      await compactOnce(fixture, CN_SUMMARY, 'r-summary-1');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      const view = await lcm.assembleView(fixture.conversationId);
      expect(view.summary!.text).toBe(CN_SUMMARY);
      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const assistantId = findEntryId(rows, 'pi.assistant', 0);
      const assistantItem = view.tail.find((item) => item.entryId === assistantId)!;
      expect(firstTextOf(assistantItem.messages[0]!.message)).toBe(CN_ASSISTANT);
      expect(view.tokenEstimate).toBe(
        estimateLcmTokens(CN_SUMMARY) + estimateTailTokensMirror(view),
      );
      expect(view.tokenEstimate).toBeGreaterThan(40); // 基线高于下方紧预算 → 钳制可观测
      // 宿主默认预算（128K）层上 5M 请求不炸：钳制不放大也不误伤。
      const widened = await lcm.assembleView(fixture.conversationId, {
        limits: { maxTokens: 5_000_000 },
      });
      expect(widened.tokenEstimate).toBe(view.tokenEstimate);
      expect(widened.summary!.text).toBe(CN_SUMMARY);

      // 紧宿主预算（40）：层缺省窗**就是**宿主 pinned 预算——基线 57 > 40 → 显式溢出。
      const tight = makeLcmLayer(fixture.rt, fixture.projectPath, { pinnedTokenBudget: 40 });
      await tight.sync();
      let caughtDefault: unknown;
      try {
        await tight.assembleView(fixture.conversationId);
      } catch (error) {
        caughtDefault = error;
      }
      expect(caughtDefault, 'default window equals the host pinned budget').toBeInstanceOf(
        LcmViewOverflowError,
      );
      expect((caughtDefault as LcmViewOverflowError).maxTokens).toBe(40);

      // 请求 5M 窗绕不开宿主帽：钳到 40 后按钳制上限显式溢出（maxTokens 不是 5M）。
      let caught: unknown;
      try {
        await tight.assembleView(fixture.conversationId, { limits: { maxTokens: 5_000_000 } });
      } catch (error) {
        caught = error;
      }
      expect(
        caught,
        'window above host budget must clamp to the host cap and overflow',
      ).toBeInstanceOf(LcmViewOverflowError);
      const overflow = caught as LcmViewOverflowError;
      expect(overflow.maxTokens).toBe(40);
      expect(overflow.requiredBaselineTokens).toBe(view.tokenEstimate);
    } finally {
      await fixture.rt.close();
    }
  });
});

describe('L11 view: before any compaction (AC-05)', () => {
  it('assembleView on an uncompacted conversation returns summary === null with the full message tail (no fabricated summary)', async () => {
    const fixture = await openFixture('l11-pre.sqlite');
    try {
      await runTurn(fixture, 'answer one', 'r-gen-1', 'question one');
      await runTurn(fixture, 'answer two', 'r-gen-2', 'question two');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      const syncResult = await lcm.sync(); // 幂等 schema 起步；零 provenance → 零派生
      expect(syncResult.nodesWritten).toBe(0);
      const view = await lcm.assembleView(fixture.conversationId);

      expect(view.summary).toBeNull();
      const rows = await entryRows(fixture.rt, fixture.conv.id);
      expect(view.tail.map((item) => item.entryId)).toEqual(rows.map((row) => String(row.id)));
      expect(view.tail.map((item) => roleOf(item.messages[0]!.message))).toEqual([
        'user',
        'assistant',
        'user',
        'assistant',
      ]);
      expect(firstTextOf(view.tail[3]!.messages[0]!.message)).toBe('answer two');
      expect(view.tokenEstimate).toBe(estimateTailTokensMirror(view));
      expect(view.tokenEstimate).toBeGreaterThan(0);
      expect(view.pairingAdjusted).toEqual([]);
      expect(view.requiredPreserved).toEqual([]);
      expect(view.revokedOmitted).toEqual([]);
    } finally {
      await fixture.rt.close();
    }
  });
});

describe('L12 revocation in the view (AC-06)', () => {
  it('entry revoke omits the tail entry (revokedOmitted) without leaking its body; conversation revoke yields an empty view', async () => {
    const fixture = await openFixture('l12-entry.sqlite');
    try {
      await runTurn(fixture, 'answer one', 'r-gen-1', 'question one');
      await compactOnce(fixture, 'summary of question one', 'r-summary-1');
      const SECRET = 'SECRET-HARBOUR-NOTE-9f2c';
      // secret 只进被撤销的 user entry 正文（entry 级撤销不重写引用它的其它 entry）。
      await runTurn(
        fixture,
        'the note mentions a hidden slip of paper',
        'r-gen-2',
        `what does the note say (${SECRET})`,
      );
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const secretUserEntryId = findEntryId(rows, 'pi.user', 1); // 第二轮 user entry 在保尾段内
      const revokeResult = await lcm.revoke({
        scope: 'entry',
        targetRef: entryRefKey({
          conversationId: fixture.conversationId,
          entryId: secretUserEntryId,
        }),
        reason: 'l12-entry-erasure',
        actor: 'lcm-assemble-test',
      });
      expect(revokeResult.alreadyRevoked).toBe(false);
      expect(revokeResult.purgedRetrievalItems).toBe(0); // entry 项不在检索索引（仅 summary 项入索引）

      const view = await lcm.assembleView(fixture.conversationId);
      expect(view.revokedOmitted).toEqual([secretUserEntryId]);
      expect(view.tail.map((item) => item.entryId)).not.toContain(secretUserEntryId);
      expect(view.summary!.text).toBe('summary of question one'); // 非摘要源 → 正文不受影响
      expect(JSON.stringify(view)).not.toContain(SECRET); // 被撤销正文不在视图结果任何位置

      // conversation 级撤销 → 空视图（宽 scope 早退），仍无泄露。
      await lcm.revoke({
        scope: 'conversation',
        targetRef: fixture.conversationId,
        reason: 'l12-conversation-erasure',
        actor: 'lcm-assemble-test',
      });
      const emptied = await lcm.assembleView(fixture.conversationId);
      expect(emptied.summary).toBeNull();
      expect(emptied.tail).toEqual([]);
      expect(emptied.tokenEstimate).toBe(0);
      expect(emptied.pinnedPrefixTokens).toBe(0);
      expect(emptied.revokedOmitted).toEqual(['conversation']);
      expect(JSON.stringify(emptied)).not.toContain(SECRET);
    } finally {
      await fixture.rt.close();
    }
  });

  it('revoking a covered source entry suppresses the summary TEXT itself (suppressedReason set; no body leak; retrieval item purged)', async () => {
    const fixture = await openFixture('l12-summary.sqlite');
    try {
      await runTurn(fixture, 'answer one with source detail', 'r-gen-1', 'question one');
      const SUMMARY_TEXT = 'summary that retells the first exchange in detail';
      const placed = await compactOnce(fixture, SUMMARY_TEXT, 'r-summary-1');
      await runTurn(fixture, 'later answer', 'r-gen-2', 'continue');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      const reason = 'l12-right-to-erasure-source';
      const revokeResult = await lcm.revoke({
        scope: 'entry',
        targetRef: entryRefKey({
          conversationId: fixture.conversationId,
          entryId: placed.sourceIds[0]!,
        }),
        reason,
        actor: 'lcm-assemble-test',
      });
      // 压制判定同步作用到检索投影：含被撤销材料的 summary 项出索引。
      expect(revokeResult.purgedRetrievalItems).toBe(1);

      const view = await lcm.assembleView(fixture.conversationId);
      expect(view.summary).not.toBeNull();
      expect(view.summary!.text).toBeUndefined(); // 正文被压制，不只是 provenance id
      expect(view.summary!.suppressedReason).toBe(reason);
      expect(view.summary!.entryId).toBe(String(placed.summaryEntryId));
      expect(view.summary!.firstKept).toBe(placed.firstKept);
      // 源 entry 在 firstKept 之下（非保尾候选）→ revokedOmitted 不记、保尾不受影响。
      expect(view.revokedOmitted).toEqual([]);
      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const expectedTailIds = rows
        .filter((row) => row.id >= Number(placed.firstKept) && row.id !== placed.summaryEntryId)
        .map((row) => String(row.id));
      expect(view.tail.map((item) => item.entryId)).toEqual(expectedTailIds);
      // 摘要正文（含被撤销材料的复述）不在视图结果任何位置泄露。
      expect(JSON.stringify(view)).not.toContain(SUMMARY_TEXT);
      expect(JSON.stringify(view)).not.toContain('retells the first exchange');
    } finally {
      await fixture.rt.close();
    }
  });

  it('project-scope revocation suppresses summary text via summarySuppressionState and purges summary retrieval items + FTS', async () => {
    const fixture = await openFixture('l12-project-revoke.sqlite');
    try {
      await runTurn(fixture, 'project secret answer', 'r-proj-1', 'project secret question');
      const SUMMARY_TEXT = 'PROJECT_REVOKED_SUMMARY_TOKEN 机密项目摘要正文';
      const placed = await compactOnce(fixture, SUMMARY_TEXT, 'r-proj-sum');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      const beforeSearch = await lcm.search('机密项目摘要', {
        scopes: ['conversation-archive'],
        limit: 10,
      });
      expect(beforeSearch.results.length).toBe(1);

      const revokeResult = await lcm.revoke({
        scope: 'project',
        targetRef: fixture.projectPath,
        reason: 'project-erasure',
        actor: 'lcm-assemble-test',
      });
      expect(revokeResult.alreadyRevoked).toBe(false);
      expect(revokeResult.purgedRetrievalItems).toBe(1);

      const suppression = await fixture.rt.adapter.transactionSyncQueued((tx) =>
        summarySuppressionState(
          tx,
          fixture.conversationId,
          String(placed.summaryEntryId),
          fixture.projectPath,
        ),
      );
      expect(suppression.suppressed).toBe(true);
      expect(suppression.match?.scope).toBe('project');

      const ftsCount = await fixture.rt.adapter.transactionSyncQueued(
        (tx) =>
          tx.getSync<{ c: number }>('SELECT COUNT(*) AS c FROM closure_lcm_retrieval_fts')?.c ?? -1,
      );
      expect(ftsCount).toBe(0);

      const afterSearch = await lcm.search('机密项目摘要', {
        scopes: ['conversation-archive'],
        limit: 10,
      });
      expect(afterSearch.results).toEqual([]);

      const view = await lcm.assembleView(fixture.conversationId);
      expect(view.summary).toBeNull();
      expect(view.tail).toEqual([]);
      expect(JSON.stringify(view)).not.toContain('PROJECT_REVOKED_SUMMARY_TOKEN');
    } finally {
      await fixture.rt.close();
    }
  });

  it('part-scope revocation on a covered source entry suppresses summary text and purges summary retrieval item', async () => {
    const fixture = await openFixture('l12-part-summary.sqlite');
    try {
      await runTurn(fixture, 'part secret source detail', 'r-part-1', 'part question');
      const SUMMARY_TEXT = 'PART_REVOKED_SUMMARY_BODY 含敏感部件复述';
      const placed = await compactOnce(fixture, SUMMARY_TEXT, 'r-part-sum');
      await runTurn(fixture, 'later safe reply', 'r-part-2', 'next');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      const revokeResult = await lcm.revoke({
        scope: 'part',
        targetRef: partRefKey({
          conversationId: fixture.conversationId,
          entryId: placed.sourceIds[0]!,
          messageIndex: 0,
          partIndex: 0,
        }),
        reason: 'part-level-erasure',
        actor: 'lcm-assemble-test',
      });
      expect(revokeResult.purgedRetrievalItems).toBe(1);

      const view = await lcm.assembleView(fixture.conversationId);
      expect(view.summary?.text).toBeUndefined();
      expect(view.summary?.suppressedReason).toBe('part-level-erasure');
      expect(JSON.stringify(view)).not.toContain('PART_REVOKED_SUMMARY_BODY');
    } finally {
      await fixture.rt.close();
    }
  });

  it('part-scope revocation in view.tail strips revoked parts, omits emptied entries, preserves tool-pair closure, and suppresses self-part-revoked summaries', async () => {
    const fixture = await openFixture('l12-tail-part-revoke.sqlite');
    try {
      await runTurn(fixture, 'seed answer', 'r-tail-seed', 'seed question');
      const placed = await compactOnce(fixture, 'SELF_PART_SUMMARY_TEXT 摘要正文', 'r-tail-sum');
      await runScriptedTurn(
        fixture,
        [
          fauxAssistantMessage(
            [
              fauxText('VISIBLE_PART_KEEP 保留文本'),
              fauxText('SECRET_TAIL_PART_REDACT 严禁泄露'),
              fauxToolCall('read_notes', { topic: 'secret' }, { id: 'call-part-rev' }),
            ],
            { stopReason: 'toolUse', responseId: 'r-tail-parts-1' },
          ),
          fauxAssistantMessage('follow-up safe reply', { responseId: 'r-tail-parts-2' }),
        ],
        'gen-tail-parts',
        'SINGLE_PART_USER_SECRET 单独部件提问',
      );

      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const userEntryId = findEntryId(rows, 'pi.user', 1);
      const assistantWithPartsId = findEntryId(rows, 'pi.assistant', 1);
      const toolResultId = findEntryId(rows, 'pi.tool-result', 0);

      // 1. Revoke ONLY part 1 (secret text) & part 2 (toolCall) of multi-part assistant entry in tail;
      //    keep part 0 (visible text) intact -> orphan toolResult must also be dropped by pairing closure!
      await lcm.revoke({
        scope: 'part',
        targetRef: partRefKey({
          conversationId: fixture.conversationId,
          entryId: assistantWithPartsId,
          messageIndex: 0,
          partIndex: 1,
        }),
        reason: 'revoke-secret-text-part',
        actor: 'lcm-assemble-test',
      });
      await lcm.revoke({
        scope: 'part',
        targetRef: partRefKey({
          conversationId: fixture.conversationId,
          entryId: assistantWithPartsId,
          messageIndex: 0,
          partIndex: 2,
        }),
        reason: 'revoke-tool-call-part',
        actor: 'lcm-assemble-test',
      });

      // 2. Revoke the ONLY part (0,0) of the tail user entry -> whole entry omitted and recorded in revokedOmitted!
      await lcm.revoke({
        scope: 'part',
        targetRef: partRefKey({
          conversationId: fixture.conversationId,
          entryId: userEntryId,
          messageIndex: 0,
          partIndex: 0,
        }),
        reason: 'revoke-sole-user-part',
        actor: 'lcm-assemble-test',
      });

      // 3. Revoke part (0,0) of the summary entry itself -> summarySuppressionState suppresses summary text!
      await lcm.revoke({
        scope: 'part',
        targetRef: partRefKey({
          conversationId: fixture.conversationId,
          entryId: String(placed.summaryEntryId),
          messageIndex: 0,
          partIndex: 0,
        }),
        reason: 'revoke-summary-self-part',
        actor: 'lcm-assemble-test',
      });

      const view = await lcm.assembleView(fixture.conversationId);
      const serialized = JSON.stringify(view);

      // Summary self-part suppression
      expect(view.summary?.text).toBeUndefined();
      expect(view.summary?.suppressedReason).toBe('revoke-summary-self-part');
      expect(serialized).not.toContain('SELF_PART_SUMMARY_TEXT');

      // Sole-part user entry omitted completely
      expect(view.tail.map((item) => item.entryId)).not.toContain(userEntryId);
      expect(view.revokedOmitted).toContain(userEntryId);
      expect(serialized).not.toContain('SINGLE_PART_USER_SECRET');

      // Multi-part assistant entry keeps ONLY part 0, strips parts 1 & 2, and records part refs in revokedOmitted
      const keptAssistant = view.tail.find((item) => item.entryId === assistantWithPartsId);
      expect(keptAssistant).toBeDefined();
      expect(textPartsOf(keptAssistant!.messages[0]!.message)).toEqual([
        'VISIBLE_PART_KEEP 保留文本',
      ]);
      expect(view.revokedOmitted).toContain(`${assistantWithPartsId}:0:1`);
      expect(view.revokedOmitted).toContain(`${assistantWithPartsId}:0:2`);
      expect(serialized).not.toContain('SECRET_TAIL_PART_REDACT');

      // Downstream tool-pair closure drops now-orphaned toolResult cleanly
      expect(view.tail.map((item) => item.entryId)).not.toContain(toolResultId);
      expect(view.pairingAdjusted).toEqual([`${toolResultId}:call-part-rev`, `${toolResultId}:*`]);
    } finally {
      await fixture.rt.close();
    }
  });
});

describe('L01 view: identity by (conversation, entry, part) — never body equality', () => {
  it('two turns with byte-identical assistant bodies produce distinct entry ids: view keeps the post-cut one, coverage names the pre-cut one', async () => {
    const fixture = await openFixture('l01-identical.sqlite');
    try {
      const DUP_BODY = 'identical assistant body #4711 — 同样的一段回答';
      // 同 responseId/timestamp/正文 → 两条 assistant entry 的 model 逐字节相同。
      await runScriptedTurn(
        fixture,
        [fauxAssistantMessage(DUP_BODY, { responseId: 'r-dup', timestamp: 41_000 })],
        'gen-dup-1',
        'same question',
      );
      await runScriptedTurn(
        fixture,
        [fauxAssistantMessage(DUP_BODY, { responseId: 'r-dup', timestamp: 41_000 })],
        'gen-dup-2',
        'same question',
      );
      const placed = await compactOnce(fixture, 'summary over duplicated bodies', 'r-summary-1');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const firstAssistantId = findEntryId(rows, 'pi.assistant', 0);
      const secondAssistantId = findEntryId(rows, 'pi.assistant', 1);
      expect(firstAssistantId).not.toBe(secondAssistantId);
      // 同 body：role + content 逐字节相同（usage/timestamp 是逐请求元数据，非 body）。
      const firstAssistant = (
        JSON.parse(recordJsonOf(rows, firstAssistantId)) as {
          model: { role?: string; content?: unknown }[];
        }
      ).model[0]!;
      const secondAssistant = (
        JSON.parse(recordJsonOf(rows, secondAssistantId)) as {
          model: { role?: string; content?: unknown }[];
        }
      ).model[0]!;
      expect(secondAssistant.role).toBe(firstAssistant.role);
      expect(secondAssistant.content).toEqual(firstAssistant.content);
      expect(placed.firstKept).toBe(secondAssistantId); // 4-entry 会话 keepRecentTokens=0 → cut 在最后候选

      // coverage/provenance 认 entry id：被摘要覆盖的是先者，不是「同正文的后者」。
      expect(placed.sourceIds).toContain(firstAssistantId);
      expect(placed.sourceIds).not.toContain(secondAssistantId);
      const nodes = await lcmSummaryNodes(fixture.rt);
      const node = nodes.find((row) => row.summary_entry_id === String(placed.summaryEntryId))!;
      expect(node.part_coverage_json).toContain(`"entryId":"${firstAssistantId}"`);
      expect(node.part_coverage_json).not.toContain(`"entryId":"${secondAssistantId}"`);
      const edges = await lcmEdges(fixture.rt);
      expect(
        edges
          .filter((edge) => edge.child_entry_id === String(placed.summaryEntryId))
          .map((edge) => edge.parent_entry_id),
      ).toEqual(placed.sourceIds);

      // 视图保尾持有后者（与被覆盖先者同 body、不同 id）——身份永不落在 body 相等上。
      const view = await lcm.assembleView(fixture.conversationId);
      expect(view.tail.map((item) => item.entryId)).toEqual([secondAssistantId]);
      expect(firstTextOf(view.tail[0]!.messages[0]!.message)).toBe(DUP_BODY);
    } finally {
      await fixture.rt.close();
    }
  });
});

describe('Wave U2 P1-B: long-context model window admission + oversized toolResult overflow folding', () => {
  it('admits >128K conversation views when host maxViewTokens allows 1M-window models (e.g. Gemini 4 Hydrogen)', async () => {
    const fixture = await openFixture('u2-p1b-1m-window.sqlite');
    try {
      // ~132,000 tokens (> old 128,000 pinnedTokenBudget clamp, well within 1,048,576 window)
      const largeBody = 'alpha beta gamma delta epsilon '.repeat(17_000);
      await runTurn(fixture, largeBody, 'r-gen-large', 'summarize the encyclopedia research');

      // Legacy default layer without maxViewTokens still rejects >128K cleanly (preserves L09 clamp semantics).
      const legacyLayer = makeLcmLayer(fixture.rt, fixture.projectPath);
      await legacyLayer.sync();
      await expect(
        legacyLayer.assembleView(fixture.conversationId, { limits: { maxTokens: 1_048_576 } }),
      ).rejects.toThrow(LcmViewOverflowError);

      // Host-configured layer with DEFAULT_HOST_MAX_VIEW_TOKENS honors active model window (1,048,576).
      const hostLayer = makeLcmLayer(fixture.rt, fixture.projectPath, {
        maxViewTokens: DEFAULT_HOST_MAX_VIEW_TOKENS,
      });
      await hostLayer.sync();
      const view = await hostLayer.assembleView(fixture.conversationId, {
        limits: { maxTokens: 1_048_576 },
        overflowStrategy: 'trim-tool-results',
      });
      expect(view.tokenEstimate).toBeGreaterThan(128_000);
      expect(view.tokenEstimate).toBeLessThan(1_048_576);
      expect(view.tail.length).toBeGreaterThanOrEqual(2);
    } finally {
      await fixture.rt.close();
    }
  });

  it('overflowStrategy=trim-tool-results folds oversized historical toolResult in-view, preserves SQLite truth & pairing, projects through workbenchLcmMessages, and still fails closed if required baseline overflows', async () => {
    const fixture = await openFixture('u2-p1b-trim-tools.sqlite');
    try {
      const HUGE_TOOL_BODY = `HEAD_MARKER_TEIO ${'x'.repeat(24_000)} TAIL_MARKER_TEIO`;
      await fixture.conv
        .submit(
          {
            type: 'write',
            requestId: 'w-user-1',
            entry: {
              kind: 'pi.user',
              model: [{ role: 'user', content: '查一下东海帝王的资料', timestamp: 1000 }],
            },
          },
          BACKGROUND_CONTEXT,
        )
        .then((s) => s.wait(BACKGROUND_CONTEXT));
      await fixture.conv
        .submit(
          {
            type: 'write',
            requestId: 'w-assistant-call-1',
            entry: {
              kind: 'pi.assistant',
              model: [
                fauxAssistantMessage(
                  [
                    fauxToolCall(
                      'web_fetch',
                      { url: 'https://example.com/teio' },
                      { id: 'call-teio-1' },
                    ),
                  ],
                  { stopReason: 'toolUse', responseId: 'r-call-1', timestamp: 1001 },
                ),
              ],
            },
          },
          BACKGROUND_CONTEXT,
        )
        .then((s) => s.wait(BACKGROUND_CONTEXT));
      await fixture.conv
        .submit(
          {
            type: 'write',
            requestId: 'w-tool-result-1',
            entry: {
              kind: 'pi.tool-result',
              model: [
                {
                  role: 'toolResult',
                  toolCallId: 'call-teio-1',
                  toolName: 'web_fetch',
                  content: [{ type: 'text', text: HUGE_TOOL_BODY }],
                  isError: false,
                  timestamp: 1002,
                },
              ],
            },
          },
          BACKGROUND_CONTEXT,
        )
        .then((s) => s.wait(BACKGROUND_CONTEXT));
      await fixture.conv
        .submit(
          {
            type: 'write',
            requestId: 'w-assistant-final-1',
            entry: {
              kind: 'pi.assistant',
              model: [
                fauxAssistantMessage('已整理完东海帝王设定。', {
                  responseId: 'r-final-1',
                  timestamp: 1003,
                }),
              ],
            },
          },
          BACKGROUND_CONTEXT,
        )
        .then((s) => s.wait(BACKGROUND_CONTEXT));

      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const toolEntryId = findEntryId(rows, 'pi.tool-result', 0);
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath, {
        maxViewTokens: DEFAULT_HOST_MAX_VIEW_TOKENS,
      });
      await lcm.sync();

      // Default strategy ('throw') still overflows at a tight 2,000-token window.
      await expect(
        lcm.assembleView(fixture.conversationId, { limits: { maxTokens: 2_000 } }),
      ).rejects.toThrow(LcmViewOverflowError);

      // Defensive strategy ('trim-tool-results') folds only the oversized toolResult to fit.
      const foldedView = await lcm.assembleView(fixture.conversationId, {
        limits: { maxTokens: 2_000 },
        overflowStrategy: 'trim-tool-results',
      });
      expect(foldedView.tokenEstimate).toBeLessThanOrEqual(2_000);
      expect(foldedView.toolResultsFolded).toEqual([toolEntryId]);
      expect(foldedView.pairingAdjusted).toEqual([]);
      const toolItem = foldedView.tail.find((item) => item.entryId === toolEntryId)!;
      const foldedText = firstTextOf(toolItem.messages[0]!.message);
      expect(foldedText).toContain('HEAD_MARKER_TEIO');
      expect(foldedText).toContain('TAIL_MARKER_TEIO');
      expect(foldedText).toContain('历史工具输出已自动折叠');
      expect(foldedText.length).toBeLessThan(2_000);

      // workbenchLcmMessages MUST project the folded messages even before any compaction (summary === null).
      const projected = workbenchLcmMessages([], foldedView, Date.now());
      expect(projected.some((msg) => firstTextOf(msg).includes('历史工具输出已自动折叠'))).toBe(
        true,
      );

      // Raw SQLite storage remains untouched (view-only folding).
      const rowsAfter = await entryRows(fixture.rt, fixture.conv.id);
      expect(recordJsonOf(rowsAfter, toolEntryId)).toContain(HUGE_TOOL_BODY);

      // Required non-tool content still fails closed if maxTokens is too small even after folding all tool outputs.
      await expect(
        lcm.assembleView(fixture.conversationId, {
          limits: { maxTokens: 10 },
          overflowStrategy: 'trim-tool-results',
        }),
      ).rejects.toThrow(LcmViewOverflowError);
    } finally {
      await fixture.rt.close();
    }
  });
});
