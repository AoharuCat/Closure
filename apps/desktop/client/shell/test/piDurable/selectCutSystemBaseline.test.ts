import Database from 'better-sqlite3';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import type {
  AssistantMessage,
  Message,
  ToolResultMessage,
  UserMessage,
} from '@earendil-works/pi-ai';
import type { ContextView, EntryId, EntryRecord } from '@earendil-works/pi-durable';
import { defineExtension, SystemEntry, UserEntry } from '@earendil-works/pi-durable';
import {
  AGY_COMPACTION_BACKGROUND_THRESHOLD_BYTES,
  AGY_COMPACTION_BLOCKING_THRESHOLD_BYTES,
  AGY_COMPACTION_KEEP_RECENT_BYTES,
  AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES,
  createAgyCompactionSettings,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpSessionPolicy';
import {
  canAdmitCompactionSummaryAttempt,
  isAcpSeedUpstreamOverflowError,
  resolveRollingSummaryPassportAction,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHangGuards';
import { wrapModelsForAdmission } from '@closure/pi-runtime-host/runtime/piDurable/models';
import { INVOCATION_CARRIER_KEY } from '@closure/shared-contracts/server';
import {
  extractVerbalConstraintsFromTexts,
  stripSessionStateNotesForConstraints,
} from '@closure/pi-runtime-host/runtime/lcm/summarizerPrompt';
import {
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  openRuntimeFixture,
  rmBestEffort,
} from './piDurableFixture';

type SelectCutFn = (
  view: ContextView,
  keepRecentTokens: number,
  keepRecentBytes?: number,
) => number | undefined;
type SummarizedMessagesFn = (view: ContextView, cut: number) => Message[];
type EstimateContextUtf8BytesFn = (view: ContextView, extra?: readonly Message[]) => number;
type BuildCompactionSummaryPlanFn = (
  messages: readonly Message[],
  instructions: string | undefined,
  maxSummaryPromptBytes?: number,
) => {
  readonly instructionsText: string;
  readonly chunks: readonly string[];
  readonly isRolling: boolean;
};

const require = createRequire(import.meta.url);
const piDurablePkgDir = path.dirname(require.resolve('@earendil-works/pi-durable/package.json'));

async function loadPatchedCompactionHelpers(): Promise<{
  selectCut: SelectCutFn;
  summarizedMessages: SummarizedMessagesFn;
  estimateContextUtf8Bytes: EstimateContextUtf8BytesFn;
  buildCompactionSummaryPlan: BuildCompactionSummaryPlanFn;
}> {
  const mod = (await import(
    pathToFileURL(path.join(piDurablePkgDir, 'dist', 'harness', 'compaction.js')).href
  )) as {
    selectCut: SelectCutFn;
    summarizedMessages: SummarizedMessagesFn;
    estimateContextUtf8Bytes: EstimateContextUtf8BytesFn;
    buildCompactionSummaryPlan: BuildCompactionSummaryPlanFn;
  };
  return {
    selectCut: mod.selectCut,
    summarizedMessages: mod.summarizedMessages,
    estimateContextUtf8Bytes: mod.estimateContextUtf8Bytes,
    buildCompactionSummaryPlan: mod.buildCompactionSummaryPlan,
  };
}

const tempDirs: string[] = [];
function newTempDir(label: string): string {
  const dir = makeTempDir(`pi-select-cut-${label}-`);
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmBestEffort(dir);
});

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeEntry(id: number, kind: string, messages: readonly Message[]): EntryRecord {
  return {
    id: id as EntryId,
    conversationId: 1 as EntryRecord['conversationId'],
    kind,
    model: [...messages],
    commitSeq: id,
    createdAt: id * 1000,
  } as unknown as EntryRecord;
}

function makeSystemMessage(chars: number): Message {
  return {
    role: 'system',
    content: 'S'.repeat(chars),
    timestamp: 1000,
  };
}

function makeUserMessage(text: string, ts: number): UserMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: ts,
  };
}

function makeAssistantMessage(text: string, ts: number, toolCallId?: string): AssistantMessage {
  return {
    role: 'assistant',
    api: 'faux',
    provider: 'faux',
    model: 'faux-model',
    usage: ZERO_USAGE,
    stopReason: toolCallId ? 'toolUse' : 'stop',
    content: toolCallId
      ? [
          { type: 'text', text },
          { type: 'toolCall', id: toolCallId, name: 'read_chapters', arguments: { id: 'ch-1' } },
        ]
      : [{ type: 'text', text }],
    timestamp: ts,
  };
}

function makeToolResultMessage(toolCallId: string, text: string, ts: number): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'read_chapters',
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: ts,
  };
}

function buildView(items: Array<{ id: number; kind: string; messages: Message[] }>): ContextView {
  const entries = items.map((item) => makeEntry(item.id, item.kind, item.messages));
  const contributions = items.map((item) => item.messages);
  return {
    head: undefined,
    entries,
    contributions,
    messages: contributions.flat(),
  };
}

describe('pi-durable 1.8.0 selectCut system-baseline exclusion patch', () => {
  it('ignores 41K+ token pi.system baseline in keepRecentTokens budget, compacts old turns, and preserves ~20K recent non-system turns', async () => {
    const { selectCut, summarizedMessages } = await loadPatchedCompactionHelpers();
    // 165,000 chars -> ~41,250 estimated tokens (matching real pi.system instructions + toolsAdded).
    const giantSystem = makeSystemMessage(165_000);
    expect(estimateMessageTokens(giantSystem)).toBeGreaterThan(41_000);

    // 10 turns, each user (4,000 chars ~1K tok) + assistant (12,000 chars ~3K tok) = ~4K tok/turn (~40K total).
    const items: Array<{ id: number; kind: string; messages: Message[] }> = [
      { id: 1, kind: 'pi.system', messages: [giantSystem] },
    ];
    let nextId = 2;
    for (let turn = 1; turn <= 10; turn++) {
      items.push({
        id: nextId++,
        kind: 'pi.user',
        messages: [makeUserMessage(`turn-${turn}-user ` + 'U'.repeat(4_000), turn * 1000)],
      });
      items.push({
        id: nextId++,
        kind: 'pi.assistant',
        messages: [
          makeAssistantMessage(`turn-${turn}-asst ` + 'A'.repeat(12_000), turn * 1000 + 500),
        ],
      });
      // Inject a refreshed mid-conversation pi.system baseline right before the recent turns.
      if (turn === 7) {
        items.push({ id: nextId++, kind: 'pi.system', messages: [makeSystemMessage(168_000)] });
      }
    }

    const view = buildView(items);
    const cut = selectCut(view, 20_000);
    expect(cut).toBeDefined();

    // Verify kept non-system tokens >= 20_000 and older non-system turns ARE compacted.
    let keptNonSystemTokens = 0;
    for (let i = cut!; i < view.contributions.length; i++) {
      for (const msg of view.contributions[i]) {
        if (msg.role !== 'system') keptNonSystemTokens += estimateMessageTokens(msg);
      }
    }
    expect(keptNonSystemTokens).toBeGreaterThanOrEqual(20_000);
    // Must not keep everything (old turns 1..4 should be before cut).
    expect(cut!).toBeGreaterThan(4);
    expect(cut!).toBeLessThan(view.entries.length - 4);
    // Cut must land on a legal user or assistant message, never system or toolResult.
    const cutFirstRole = view.contributions[cut!][0]?.role;
    expect(cutFirstRole === 'user' || cutFirstRole === 'assistant').toBe(true);
    // Summarized messages before cut must include old user/assistant content.
    const summarized = summarizedMessages(view, cut!);
    expect(summarized.some((m) => m.role === 'user')).toBe(true);
    expect(summarized.some((m) => m.role === 'assistant')).toBe(true);
  });

  it('returns undefined when non-system turns stay below keepRecentTokens even with multiple 41K+ pi.system baselines (prevents chain-compaction wipeout)', async () => {
    const { selectCut } = await loadPatchedCompactionHelpers();
    const view = buildView([
      { id: 1, kind: 'pi.system', messages: [makeSystemMessage(170_000)] },
      { id: 2, kind: 'pi.user', messages: [makeUserMessage('U'.repeat(6_000), 2000)] },
      { id: 3, kind: 'pi.assistant', messages: [makeAssistantMessage('A'.repeat(10_000), 3000)] },
      { id: 4, kind: 'pi.system', messages: [makeSystemMessage(170_000)] },
      { id: 5, kind: 'pi.user', messages: [makeUserMessage('U'.repeat(6_000), 5000)] },
      { id: 6, kind: 'pi.assistant', messages: [makeAssistantMessage('A'.repeat(10_000), 6000)] },
    ]);

    // Total non-system tokens is ~8,000 (< 20,000); before the patch the 42.5K system entry at id=4 halted at cut=5.
    expect(selectCut(view, 20_000)).toBeUndefined();
  });

  it('returns undefined when only pi.system entries precede the cut point (prevents empty-summary compaction loops)', async () => {
    const { selectCut } = await loadPatchedCompactionHelpers();
    const view = buildView([
      { id: 1, kind: 'pi.system', messages: [makeSystemMessage(170_000)] },
      { id: 2, kind: 'pi.user', messages: [makeUserMessage('U'.repeat(100_000), 2000)] },
    ]);

    // index 1 alone exceeds 20_000 tokens, leaving only pi.system at index 0 before cut=1 -> nothing non-system to summarize.
    expect(selectCut(view, 20_000)).toBeUndefined();
  });

  it('never cuts on an orphaned toolResult or splits a toolCall from its following toolResult across a steered user turn', async () => {
    const { selectCut } = await loadPatchedCompactionHelpers();
    const view = buildView([
      { id: 1, kind: 'pi.system', messages: [makeSystemMessage(170_000)] },
      { id: 2, kind: 'pi.user', messages: [makeUserMessage('old-1 ' + 'X'.repeat(20_000), 2000)] },
      {
        id: 3,
        kind: 'pi.assistant',
        messages: [makeAssistantMessage('old-a ' + 'Y'.repeat(20_000), 3000)],
      },
      // Tool call round with a steered user message between assistant toolCall and its toolResult:
      {
        id: 4,
        kind: 'pi.assistant',
        messages: [makeAssistantMessage('calling tool', 4000, 'call-42')],
      },
      {
        id: 5,
        kind: 'pi.user',
        messages: [makeUserMessage('steer mid-tool ' + 'Z'.repeat(8_000), 5000)],
      },
      {
        id: 6,
        kind: 'pi.tool-result',
        messages: [makeToolResultMessage('call-42', 'R'.repeat(60_000), 6000)],
      },
      {
        id: 7,
        kind: 'pi.assistant',
        messages: [makeAssistantMessage('final ' + 'F'.repeat(16_000), 7000)],
      },
    ]);

    const cut = selectCut(view, 20_000);
    expect(cut).toBeDefined();
    // Walking back from id=7 (~4K) + id=6 (toolResult ~15K) + id=5 (steered user ~2K) hits >=20K at index 4 (id=5),
    // which is NOT a legal candidate because toolResult call-42 follows it; cut must advance to id=7 (index 6),
    // keeping call-42 paired with its assistant message on the same side of the cut.
    expect(view.entries[cut!].id).toBe(7);
    expect(view.contributions[cut!][0]?.role).toBe('assistant');
  });

  it('end-to-end Harness conv.compact() ignores 41K+ pi.system entry and keeps recent turns intact', async () => {
    const dir = newTempDir('harness');
    const faux = makeFauxModels();
    const observed: Array<{ firstKept: number; compactedEntryCount: number }> = [];
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir),
      ownerId: 'owner-select-cut',
      models: faux.models,
      settings: {
        compaction: {
          enabled: true,
          reserveTokens: 4_000,
          keepRecentTokens: 20_000,
          backgroundTokens: 0,
        },
      },
    });
    rt.registry.install(
      defineExtension({
        name: 'test.observe-select-cut',
        hooks: [
          {
            task: 'pi.compaction',
            handlers: {
              beforeCompact: (info: {
                readonly firstKept: number | string;
                readonly entries: readonly unknown[];
              }) => {
                observed.push({
                  firstKept: Number(info.firstKept),
                  compactedEntryCount: info.entries.length,
                });
                return { kind: 'decline' as const };
              },
            },
          },
        ],
      }),
    );

    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(faux.faux) },
      });
      await conv.commit(async (tx) => {
        await tx.appendEntry(conv.id, {
          kind: SystemEntry.kind,
          model: [makeSystemMessage(170_000)],
        });
        await tx.appendEntry(conv.id, {
          kind: UserEntry.kind,
          model: [makeUserMessage('small-turn ' + 'U'.repeat(8_000), 2000)],
        });
      }, BACKGROUND_CONTEXT);

      // With only ~2K non-system tokens + 42.5K system tokens, compact() must do nothing.
      const noopTask = await conv.compact(undefined, BACKGROUND_CONTEXT);
      await rt.harness.waitForTask(noopTask, BACKGROUND_CONTEXT);
      expect(observed).toHaveLength(0);

      // Append ~36K more non-system tokens + another 42.5K system baseline -> now compact() must select a real cut.
      await conv.commit(async (tx) => {
        for (let i = 0; i < 6; i++) {
          await tx.appendEntry(conv.id, {
            kind: UserEntry.kind,
            model: [makeUserMessage(`turn-${i} ` + 'M'.repeat(24_000), 3000 + i * 1000)],
          });
          if (i === 3) {
            await tx.appendEntry(conv.id, {
              kind: SystemEntry.kind,
              model: [makeSystemMessage(170_000)],
            });
          }
        }
      }, BACKGROUND_CONTEXT);

      const activeTask = await conv.compact(undefined, BACKGROUND_CONTEXT);
      await rt.harness.waitForTask(activeTask, BACKGROUND_CONTEXT);
      expect(observed).toHaveLength(1);
      expect(observed[0].compactedEntryCount).toBeGreaterThanOrEqual(3);
    } finally {
      await rt.close();
    }
  });

  it('offline replay (10:57:41 CJK chain-compaction): optional keepRecentBytes keeps post-compaction AGY cold rebuild well below 140 KB while non-AGY stays 100% unchanged', async () => {
    const { selectCut } = await loadPatchedCompactionHelpers();
    // 10:57:41 profile: 12 Chinese turns, ~15 KB UTF-8 each (~5,000 CJK chars => ~1,429 est. tokens/turn)
    // Total non-system = ~180 KB UTF-8 (~17,150 est. tokens < 20,000 stock keepRecentTokens!).
    const items: Array<{ id: number; kind: string; messages: Message[] }> = [
      { id: 1, kind: 'pi.system', messages: [makeSystemMessage(55_000)] },
    ];
    let nextId = 2;
    for (let turn = 1; turn <= 12; turn++) {
      items.push({
        id: nextId++,
        kind: 'pi.user',
        messages: [
          makeUserMessage(
            `第${turn}轮剧情推进：` + '中文设定讨论与人物冲突推演。'.repeat(100),
            turn * 1000,
          ),
        ],
      });
      items.push({
        id: nextId++,
        kind: 'pi.assistant',
        messages: [
          makeAssistantMessage(
            `第${turn}轮回复：` + '这里是细腻的中文戏剧张力与人物心理描写。'.repeat(220),
            turn * 1000 + 500,
          ),
        ],
      });
    }
    const view = buildView(items);

    // Non-AGY (keepRecentBytes omitted): total estimated tokens < 20,000 -> untouched stock behavior (`undefined`).
    expect(selectCut(view, 20_000)).toBeUndefined();

    // AGY ACP (`keepRecentBytes = AGY_COMPACTION_KEEP_RECENT_BYTES = 52_000`): cuts cleanly!
    const cut = selectCut(view, 20_000, AGY_COMPACTION_KEEP_RECENT_BYTES);
    expect(cut).toBeDefined();
    expect(cut!).toBeGreaterThan(10);
    const cutFirstRole = view.contributions[cut!][0]?.role;
    expect(cutFirstRole === 'user' || cutFirstRole === 'assistant').toBe(true);

    let keptUtf8Bytes = 0;
    for (let i = cut!; i < view.contributions.length; i++) {
      for (const msg of view.contributions[i]) {
        if (msg.role === 'system') continue;
        keptUtf8Bytes += Buffer.byteLength(JSON.stringify(msg.content), 'utf8');
      }
    }
    // Kept recent history is bounded near 52 KB (~52–72 KB); with ~55 KB system + ~4 KB summary,
    // post-compaction cold rebuild starts well below 140 KB (zero chain-compaction!).
    expect(keptUtf8Bytes).toBeLessThan(72_000);
    const estimatedColdRebuildBytes = 55_000 + 4_000 + keptUtf8Bytes;
    expect(estimatedColdRebuildBytes).toBeLessThan(140_000);
  });

  it('end-to-end Harness honors settings.compaction.resolveKeepRecentBytes per conversation/model without affecting non-AGY providers', async () => {
    const dir = newTempDir('harness-keep-recent-bytes');
    const faux = makeFauxModels();
    const observed: Array<{ firstKept: number; compactedEntryCount: number }> = [];
    let activeByteCap: number | undefined = AGY_COMPACTION_KEEP_RECENT_BYTES;
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir),
      ownerId: 'owner-keep-recent-bytes',
      models: faux.models,
      settings: {
        compaction: {
          enabled: true,
          reserveTokens: 4_000,
          keepRecentTokens: 20_000,
          backgroundTokens: 0,
          resolveKeepRecentBytes: () => activeByteCap,
        },
      },
    });
    rt.registry.install(
      defineExtension({
        name: 'test.observe-byte-cap',
        hooks: [
          {
            task: 'pi.compaction',
            handlers: {
              beforeCompact: (info: {
                readonly firstKept: number | string;
                readonly entries: readonly unknown[];
              }) => {
                observed.push({
                  firstKept: Number(info.firstKept),
                  compactedEntryCount: info.entries.length,
                });
                return { kind: 'decline' as const };
              },
            },
          },
        ],
      }),
    );

    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(faux.faux) },
      });
      await conv.commit(async (tx) => {
        await tx.appendEntry(conv.id, {
          kind: SystemEntry.kind,
          model: [makeSystemMessage(50_000)],
        });
        // 8 CJK user entries × 18 KB UTF-8 = ~144 KB (~13.7K tokens < 20K keepRecentTokens!)
        for (let i = 0; i < 8; i++) {
          await tx.appendEntry(conv.id, {
            kind: UserEntry.kind,
            model: [
              makeUserMessage(
                `中文剧情段落${i}：` + '故事冲突与人物动机描写。'.repeat(500),
                2000 + i * 1000,
              ),
            ],
          });
        }
      }, BACKGROUND_CONTEXT);

      // Non-AGY (`resolveKeepRecentBytes` returns undefined): < 20K tokens -> no compaction!
      activeByteCap = undefined;
      const nonAgyTask = await conv.compact(undefined, BACKGROUND_CONTEXT);
      await rt.harness.waitForTask(nonAgyTask, BACKGROUND_CONTEXT);
      expect(observed).toHaveLength(0);

      // AGY (`resolveKeepRecentBytes` returns 52_000): byte cap kicks in and compacts early turns!
      activeByteCap = AGY_COMPACTION_KEEP_RECENT_BYTES;
      const agyTask = await conv.compact(undefined, BACKGROUND_CONTEXT);
      await rt.harness.waitForTask(agyTask, BACKGROUND_CONTEXT);
      expect(observed).toHaveLength(1);
      expect(observed[0].compactedEntryCount).toBeGreaterThanOrEqual(4);
    } finally {
      await rt.close();
    }
  });

  it('builds <=130 KB rolling compaction summary chunks for 800 KB+ history while stripping <session_state> and tightening old tool payloads', async () => {
    const { buildCompactionSummaryPlan } = await loadPatchedCompactionHelpers();
    const messages: Message[] = [];
    for (let i = 0; i < 20; i++) {
      messages.push(
        makeUserMessage(
          `[session state note: injected]\n<session_state>\n${'不要在状态块里泄露伪禁忌；禁止重复。'.repeat(200)}\n</session_state>\n第${i + 1}章讨论：` +
            '林澈在古镇暗访查明线索并推动主线矛盾升级。'.repeat(550),
          1000 + i * 300,
        ),
      );
      messages.push({
        role: 'assistant',
        api: 'faux',
        provider: 'faux',
        model: 'faux-model',
        usage: ZERO_USAGE,
        stopReason: 'toolUse',
        content: [
          { type: 'text', text: `第${i + 1}轮分析：` + '伏笔回收与节奏推演。'.repeat(220) },
          {
            type: 'toolCall',
            id: `tc-${i}`,
            name: 'inspect_world',
            arguments: { big: 'A'.repeat(12_000) },
          },
        ],
        timestamp: 1000 + i * 300 + 100,
      });
      messages.push(makeToolResultMessage(`tc-${i}`, 'R'.repeat(14_000), 1000 + i * 300 + 200));
    }
    const rawBytes = Buffer.byteLength(JSON.stringify(messages), 'utf8');
    expect(rawBytes).toBeGreaterThan(800_000);

    const plan = buildCompactionSummaryPlan(
      messages,
      '[session state note: stale]\n<session_state>禁止写旧状态</session_state>\n保留作者约束：绝不让反派洗白。',
      AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES,
    );
    expect(plan.isRolling).toBe(true);
    expect(plan.chunks.length).toBeGreaterThanOrEqual(4);
    expect(plan.instructionsText).not.toContain('<session_state>');
    expect(plan.instructionsText).toContain('绝不让反派洗白');
    for (const chunk of plan.chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(115_000);
      expect(chunk).not.toContain('<session_state>');
      expect(chunk).not.toContain('[session state note');
    }
    // Verify summarizerPrompt verbal constraint extraction also strips <session_state> garbage.
    const dirtyTexts = [
      '[session state note: turn 1]\n<session_state>\n禁止使用任何旧草稿；不要改大纲。\n</session_state>\n',
      '请记住：严禁让主角在第三章死亡。',
    ];
    expect(stripSessionStateNotesForConstraints(dirtyTexts[0]!)).toBe('');
    const extracted = extractVerbalConstraintsFromTexts(dirtyTexts);
    expect(extracted).toEqual(['请记住：严禁让主角在第三章死亡。']);
  });

  it('end-to-end Harness compacts 800 KB history via rolling <=130 KB summary chunks in a single compaction task', async () => {
    const dir = newTempDir('harness-rolling-800kb');
    const faux = makeFauxModels();
    const summaryPromptSizes: number[] = [];
    const summaryPrompts: string[] = [];
    faux.models.completeSimple = async (model, context) => {
      const promptText = context.messages
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n');
      const totalBytes =
        Buffer.byteLength(context.systemPrompt ?? '', 'utf8') +
        Buffer.byteLength(promptText, 'utf8');
      summaryPromptSizes.push(totalBytes);
      summaryPrompts.push(promptText);
      const step = summaryPrompts.length;
      return {
        role: 'assistant' as const,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: ZERO_USAGE,
        stopReason: 'stop' as const,
        content: [{ type: 'text' as const, text: `<summary>ROLLING_STEP_${step}</summary>` }],
        timestamp: Date.now(),
      };
    };
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir),
      ownerId: 'owner-rolling-800kb',
      models: faux.models,
      settings: {
        compaction: {
          enabled: true,
          reserveTokens: 4_000,
          keepRecentTokens: 20_000,
          backgroundTokens: 0,
          resolveKeepRecentBytes: () => AGY_COMPACTION_KEEP_RECENT_BYTES,
          resolveMaxSummaryPromptBytes: () => AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES,
        },
      },
    });

    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(faux.faux) },
      });
      await conv.commit(async (tx) => {
        await tx.appendEntry(conv.id, {
          kind: SystemEntry.kind,
          model: [makeSystemMessage(16_000)],
        });
        // 30 turns × ~28 KB UTF-8 ≈ 840 KB total active history
        for (let i = 0; i < 30; i++) {
          await tx.appendEntry(conv.id, {
            kind: UserEntry.kind,
            model: [
              makeUserMessage(
                `[session state note: turn ${i}]\n<session_state>STATE_${'S'.repeat(800)}</session_state>\n第${i}轮正文：` +
                  '长篇小说剧情发展与核心冲突推演细节。'.repeat(500),
                2000 + i * 1000,
              ),
            ],
          });
        }
      }, BACKGROUND_CONTEXT);

      const task = await conv.compact(undefined, BACKGROUND_CONTEXT);
      await rt.harness.waitForTask(task, BACKGROUND_CONTEXT);
      expect(summaryPromptSizes.length).toBeGreaterThanOrEqual(4);
      for (const size of summaryPromptSizes) {
        expect(size).toBeLessThanOrEqual(AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES + 2_048);
      }
      // Every chunk after chunk 0 carries the previous rolling summary forward.
      for (let i = 1; i < summaryPrompts.length; i++) {
        expect(summaryPrompts[i]).toContain(`ROLLING_STEP_${i}`);
      }
      const db = new Database(dbPathIn(dir), { readonly: true });
      try {
        const compactionEntries = (
          db.prepare('SELECT record FROM entries').all() as Array<{ record: string }>
        ).filter((r) => (JSON.parse(r.record) as { kind?: string }).kind === 'pi.compaction');
        expect(compactionEntries).toHaveLength(1);
        expect(compactionEntries[0]!.record).toContain(`ROLLING_STEP_${summaryPrompts.length}`);
      } finally {
        db.close();
      }
    } finally {
      await rt.close();
    }
  });

  it('end-to-end Harness triggers 260 KB background and 440 KB blocking byte-watermark compaction and forwards keepRecentBytes', async () => {
    const dir = newTempDir('harness-byte-watermarks');
    const faux = makeFauxModels();
    const observed: Array<{ reason: string; compactedEntryCount: number }> = [];
    let streamCalls = 0;
    let observedBeforeModelCall = 0;
    const origStreamSimple = faux.models.streamSimple.bind(faux.models);
    faux.models.streamSimple = (model, context, options) => {
      streamCalls += 1;
      observedBeforeModelCall = observed.filter((o) => o.reason === 'threshold').length;
      return origStreamSimple(model, context, options);
    };
    faux.models.completeSimple = async (model) => ({
      role: 'assistant' as const,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: ZERO_USAGE,
      stopReason: 'stop' as const,
      content: [{ type: 'text' as const, text: '<summary>BYTE_WATERMARK_SUMMARY</summary>' }],
      timestamp: Date.now(),
    });
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir),
      ownerId: 'owner-byte-watermarks',
      models: faux.models,
      settings: {
        compaction: {
          enabled: true,
          reserveTokens: 4_000,
          keepRecentTokens: 20_000,
          backgroundTokens: 0,
          resolveKeepRecentBytes: () => AGY_COMPACTION_KEEP_RECENT_BYTES,
          resolveThresholdBytes: () => ({
            backgroundBytes: AGY_COMPACTION_BACKGROUND_THRESHOLD_BYTES,
            blockingBytes: AGY_COMPACTION_BLOCKING_THRESHOLD_BYTES,
          }),
          resolveMaxSummaryPromptBytes: () => AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES,
        },
      },
    });
    rt.registry.install(
      defineExtension({
        name: 'test.observe-watermarks',
        hooks: [
          {
            task: 'pi.compaction',
            handlers: {
              beforeCompact: (info: {
                readonly reason: string;
                readonly entries: readonly unknown[];
              }) => {
                observed.push({
                  reason: info.reason,
                  compactedEntryCount: info.entries.length,
                });
                return undefined;
              },
            },
          },
        ],
      }),
    );

    const readCompactionTasks = (convId: unknown) => {
      const db = new Database(dbPathIn(dir), { readonly: true });
      try {
        return (db.prepare('SELECT record FROM tasks').all() as Array<{ record: string }>)
          .map(
            (r) =>
              JSON.parse(r.record) as {
                kind?: string;
                conversationId?: unknown;
                background?: boolean;
                input?: { reason?: string };
              },
          )
          .filter((t) => t.kind === 'pi.compaction' && t.conversationId === convId);
      } finally {
        db.close();
      }
    };

    try {
      // 1. ~300 KB CJK (> 260 KB backgroundBytes, < 440 KB blockingBytes, << 128K token window!)
      const bgConv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(faux.faux) },
      });
      await bgConv.commit(async (tx) => {
        await tx.appendEntry(bgConv.id, {
          kind: SystemEntry.kind,
          model: [makeSystemMessage(10_000)],
        });
        for (let i = 0; i < 12; i++) {
          await tx.appendEntry(bgConv.id, {
            kind: UserEntry.kind,
            model: [
              makeUserMessage(
                `后台水位测试${i}：` + '中文情节展开与人物内心活动描写。'.repeat(550),
                1000 + i * 1000,
              ),
            ],
          });
        }
      }, BACKGROUND_CONTEXT);
      faux.faux.setResponses([fauxAssistantMessage('BG_TURN_DONE', { responseId: 'bg-wm-1' })]);
      const bgSubmission = await bgConv.submit(
        { type: 'input', content: '触发后台水位检查', requestId: 'req-bg-wm' },
        BACKGROUND_CONTEXT,
      );
      await bgSubmission.wait(BACKGROUND_CONTEXT);
      for (let tick = 0; tick < 50 && observed.length === 0; tick++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(observed.some((o) => o.reason === 'threshold')).toBe(true);
      expect(
        readCompactionTasks(bgConv.id).some(
          (t) => t.background === true && t.input?.reason === 'threshold',
        ),
      ).toBe(true);

      // 2. ~470 KB CJK (> 440 KB blockingBytes) -> blocking threshold compaction runs BEFORE generation!
      observed.length = 0;
      observedBeforeModelCall = 0;
      const blockConv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(faux.faux) },
      });
      await blockConv.commit(async (tx) => {
        await tx.appendEntry(blockConv.id, {
          kind: SystemEntry.kind,
          model: [makeSystemMessage(10_000)],
        });
        for (let i = 0; i < 18; i++) {
          await tx.appendEntry(blockConv.id, {
            kind: UserEntry.kind,
            model: [
              makeUserMessage(
                `阻塞水位测试${i}：` + '中文长对话上下文积累与关键事件记录。'.repeat(500),
                1000 + i * 1000,
              ),
            ],
          });
        }
      }, BACKGROUND_CONTEXT);
      faux.faux.setResponses([
        fauxAssistantMessage('BLOCK_TURN_DONE', { responseId: 'block-wm-1' }),
      ]);
      const blockSubmission = await blockConv.submit(
        { type: 'input', content: '触发阻塞水位检查', requestId: 'req-block-wm' },
        BACKGROUND_CONTEXT,
      );
      await blockSubmission.wait(BACKGROUND_CONTEXT);
      expect(streamCalls).toBeGreaterThanOrEqual(2);
      expect(observedBeforeModelCall).toBeGreaterThanOrEqual(1);
      expect(
        readCompactionTasks(blockConv.id).some(
          (t) => t.background === false && t.input?.reason === 'threshold',
        ),
      ).toBe(true);
      expect(observed.some((o) => o.reason === 'threshold' && o.compactedEntryCount >= 10)).toBe(
        true,
      );
    } finally {
      await rt.close();
    }
  });

  it('guards small-turn non-destructive serialization, non-object tool args, <=96 chunk repacking, HTTP override isolation, passport retention, unclosed session_state stripping, and non-compaction summaryChunk rejection', async () => {
    const { buildCompactionSummaryPlan } = await loadPatchedCompactionHelpers();

    // 1. Small conversation preserves full tool result up to 2000 chars without premature 1200/400/320 clipping,
    //    and non-object/array toolCall.arguments never throw.
    const toolText1600 = 'TOOL_DETAIL_KEEP_'.repeat(95);
    const smallMessages: Message[] = [
      makeUserMessage('Keep full tool context please', 1),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Calling tool with array args' },
          {
            type: 'toolCall',
            id: 'tc-arr',
            name: 'inspect_world',
            arguments: ['raw-arg-item'] as never,
          },
        ],
        api: 'faux',
        provider: 'faux',
        model: 'faux-model',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: 2,
      },
      makeToolResultMessage('tc-arr', toolText1600, 3),
    ];
    const smallPlan = buildCompactionSummaryPlan(smallMessages, undefined, 130_000);
    expect(smallPlan.isRolling).toBe(false);
    expect(smallPlan.chunks).toHaveLength(1);
    expect(smallPlan.chunks[0]).toContain(toolText1600);
    expect(smallPlan.chunks[0]).toContain('raw-arg-item');

    // 2. Extreme multi-megabyte conversation repacks strictly to <= 96 rolling chunks.
    const hugeMessages: Message[] = [];
    for (let i = 0; i < 650; i++) {
      hugeMessages.push(makeUserMessage(`Turn ${i}: ${'中'.repeat(6_000)}`, i * 10 + 1));
    }
    const hugePlan = buildCompactionSummaryPlan(hugeMessages, undefined, 130_000);
    expect(hugePlan.isRolling).toBe(true);
    expect(hugePlan.chunks.length).toBeLessThanOrEqual(96);

    // 3. isAgyCompactionTarget prioritizes info.model over conversation active protocol (HTTP override never inherits AGY caps).
    const activeTurns = new Map([['conv-1', { protocol: 'antigravity-cli' }]]);
    const compSettings = createAgyCompactionSettings(
      activeTurns,
      ({ keyId }) => ({
        protocol: keyId === 'http-key' ? 'openai-compatible' : 'antigravity-cli',
      }),
      (provider) => provider,
    );
    expect(
      compSettings.compaction.resolveMaxSummaryPromptBytes({
        conversationId: 'conv-1',
        model: { provider: 'http-key', modelId: 'gpt-4o' },
      }),
    ).toBeUndefined();
    expect(
      compSettings.compaction.resolveThresholdBytes({
        conversationId: 'conv-1',
        model: { provider: 'http-key', modelId: 'gpt-4o' },
      }),
    ).toBeUndefined();
    expect(
      compSettings.compaction.resolveMaxSummaryPromptBytes({
        conversationId: 'conv-1',
        model: { provider: 'agy-key', modelId: 'gemini-4' },
      }),
    ).toBe(AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES);

    // 4. canAdmitCompactionSummaryAttempt supports 96-chunk rolling with 30 spread retries, but rejects 5 consecutive chunk failures.
    const prior96 = [
      ...Array.from({ length: 95 }, () => ({
        phase: 'compaction-summary',
        failed: false,
        committedSummary: true,
      })),
      ...Array.from({ length: 30 }, () => ({
        phase: 'compaction-summary',
        failed: true,
        committedSummary: false,
      })),
    ];
    // Spread failures (2 per chunk across 15 chunks -> trailingFailures = 2 < 5): admitted at attempt 126!
    const spreadPrior: Array<{ phase: string; failed: boolean; committedSummary: boolean }> = [];
    for (let c = 0; c < 95; c++) {
      if (c < 15) {
        spreadPrior.push({ phase: 'compaction-summary', failed: true, committedSummary: false });
        spreadPrior.push({ phase: 'compaction-summary', failed: true, committedSummary: false });
      }
      spreadPrior.push({ phase: 'compaction-summary', failed: false, committedSummary: true });
    }
    expect(
      canAdmitCompactionSummaryAttempt(spreadPrior.length + 1, spreadPrior, {
        index: 95,
        total: 96,
      }),
    ).toBe(true);
    // 30 consecutive failures at the tail (>= 5 on same chunk): rejected!
    expect(
      canAdmitCompactionSummaryAttempt(prior96.length + 1, prior96, { index: 95, total: 96 }),
    ).toBe(false);

    // 5. Rolling passport lifecycle: keeps on retryable error / non-signal abort / non-external intermediate empty summary; clears on terminal cancel / non-retryable / final success.
    expect(
      resolveRollingSummaryPassportAction({
        hasRollingChunk: true,
        isIntermediateChunk: false,
        hasSummary: false,
        stopReason: 'error',
        retryableError: true,
        signalAborted: false,
        isExternal: true,
      }),
    ).toBe('keep');
    expect(
      resolveRollingSummaryPassportAction({
        hasRollingChunk: true,
        isIntermediateChunk: true,
        hasSummary: false,
        stopReason: 'stop',
        retryableError: false,
        signalAborted: false,
        isExternal: false,
      }),
    ).toBe('keep');
    expect(
      resolveRollingSummaryPassportAction({
        hasRollingChunk: true,
        isIntermediateChunk: true,
        hasSummary: false,
        stopReason: 'aborted',
        retryableError: false,
        signalAborted: true,
        isExternal: true,
      }),
    ).toBe('clear');

    // 6. Unclosed/truncated <session_state> block stripped to EOF without leaking false constraints.
    const unclosed =
      '保持克制，严禁出现现代网络梗。\n[session state note]\n<session_state>\n严禁越权写入，禁止未核实输出（truncated without closing tag';
    expect(stripSessionStateNotesForConstraints(unclosed)).toBe('保持克制，严禁出现现代网络梗。');
    expect(extractVerbalConstraintsFromTexts([unclosed])).toEqual([
      '保持克制，严禁出现现代网络梗。',
    ]);

    // 7. Seed upstream overflow classifier distinguishes real overflow from ordinary RPC errors.
    expect(
      isAcpSeedUpstreamOverflowError(new Error('request_too_large: payload exceeds limit')),
    ).toBe(true);
    expect(isAcpSeedUpstreamOverflowError(new Error('ECONNRESET upstream socket closed'))).toBe(
      false,
    );

    // 8. Non-compaction carrier carrying summaryChunk is rejected fail-closed with invocation-carrier-invalid.
    const faux = makeFauxModels();
    const wrapped = wrapModelsForAdmission(faux.models, {} as never);
    await expect(
      wrapped.completeSimple(
        faux.models.getModel(fauxModelRef(faux.faux).provider, fauxModelRef(faux.faux).modelId)!,
        { messages: [] },
        {
          metadata: {
            [INVOCATION_CARRIER_KEY]: {
              conversationId: '1',
              task: '2',
              phase: 'generation',
              model: { provider: 'faux', modelId: 'faux-model' },
              summaryChunk: { index: 0, total: 2 },
            },
          },
        } as never,
      ),
    ).rejects.toThrow('invocation-carrier-invalid');

    // 9. thresholdCompaction triggers byte watermark even when contextWindow <= 0.
    const dir = newTempDir('zero-window-wm');
    const zeroFaux = makeFauxModels();
    const zeroObserved: string[] = [];
    const zeroRt = await openRuntimeFixture({
      dbPath: dbPathIn(dir),
      ownerId: 'owner-zero-window',
      models: {
        ...zeroFaux.models,
        getModel: (p, m) => {
          const base = zeroFaux.models.getModel(p, m);
          return base ? { ...base, contextWindow: 0 } : undefined;
        },
      },
      settings: {
        compaction: {
          enabled: true,
          reserveTokens: 4_000,
          keepRecentTokens: 20_000,
          backgroundTokens: 0,
          resolveKeepRecentBytes: () => AGY_COMPACTION_KEEP_RECENT_BYTES,
          resolveThresholdBytes: () => ({
            backgroundBytes: 100_000,
            blockingBytes: 150_000,
          }),
          resolveMaxSummaryPromptBytes: () => AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES,
        },
      },
    });
    zeroRt.registry.install(
      defineExtension({
        name: 'test.observe-zero-window',
        hooks: [
          {
            task: 'pi.compaction',
            handlers: {
              beforeCompact: (info: { readonly reason: string }) => {
                zeroObserved.push(info.reason);
                return { kind: 'decline' as const };
              },
            },
          },
        ],
      }),
    );
    try {
      const conv = await zeroRt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(zeroFaux.faux) },
      });
      await conv.commit(async (tx) => {
        for (let i = 0; i < 8; i++) {
          await tx.appendEntry(conv.id, {
            kind: UserEntry.kind,
            model: [makeUserMessage(`零窗测试${i}：` + '中文内容填充。'.repeat(1_200), 1000 + i)],
          });
        }
      }, BACKGROUND_CONTEXT);
      zeroFaux.faux.setResponses([fauxAssistantMessage('ZERO_WIN_DONE', { responseId: 'zw-1' })]);
      const sub = await conv.submit(
        { type: 'input', content: '触发零窗字节水位', requestId: 'req-zw' },
        BACKGROUND_CONTEXT,
      );
      await sub.wait(BACKGROUND_CONTEXT);
      expect(zeroObserved).toContain('threshold');
    } finally {
      await zeroRt.close();
    }
  });
});
