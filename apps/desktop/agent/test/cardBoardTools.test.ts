import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CardBoardRunView, DeepInquiryConsultResult } from '@closure/shared-contracts';
import {
  CARD_BOARD_CONSULT_TOOL_ID,
  CARD_BOARD_DISPATCH_TOOL_ID,
  cardBoardConsultParametersSchema,
  cardBoardConsultTool,
  cardBoardDispatchParametersSchema,
  cardBoardDispatchTool,
} from '../src/tool/card-board-tools';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { classifyTool, filterToolsForPolicy } from '../src/runtime/toolPolicy';
import { BRIDGE_TOOL_FACE } from '../src/agent/bridgeExecutor';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import type { ToolContext } from '../src/types';

const tempDirs: string[] = [];

function createTempProject(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-cardboard-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CardOwner 日常并行拆卡看板工具（card_board_dispatch / card_board_consult）', () => {
  it('注册进 builtin 工具集与 Bridge 对等面，且在 toolPolicy 中归类为纯只读工具（全模式放行）', () => {
    registerBuiltinTools();
    const dispatchRegistered = registry.get(CARD_BOARD_DISPATCH_TOOL_ID);
    const consultRegistered = registry.get(CARD_BOARD_CONSULT_TOOL_ID);
    expect(dispatchRegistered).toBeDefined();
    expect(consultRegistered).toBeDefined();

    expect(classifyTool(CARD_BOARD_DISPATCH_TOOL_ID)).toBe('read');
    expect(classifyTool(CARD_BOARD_CONSULT_TOOL_ID)).toBe('read');
    expect(BRIDGE_TOOL_FACE).toContain(CARD_BOARD_DISPATCH_TOOL_ID);
    expect(BRIDGE_TOOL_FACE).toContain(CARD_BOARD_CONSULT_TOOL_ID);

    const tools = [cardBoardDispatchTool, cardBoardConsultTool];
    for (const mode of ['discussion', 'readonly', 'suggest', 'execution'] as const) {
      const allowed = filterToolsForPolicy({ tools, sessionMode: mode }).map((t) => t.id);
      expect(allowed).toEqual([CARD_BOARD_DISPATCH_TOOL_ID, CARD_BOARD_CONSULT_TOOL_ID]);
    }
  });

  it('参数 Schema 校验：card_board_dispatch 要求 2..8 个并行子任务，card_board_consult 要求非空三元组', () => {
    expect(
      cardBoardDispatchParametersSchema.safeParse({
        boardTitle: '单任务不拆板',
        tasks: [{ title: '任务1', question: '只有一个问题' }],
      }).success,
    ).toBe(false);

    const validDispatch = cardBoardDispatchParametersSchema.safeParse({
      boardTitle: '三位角色时间线并行核对',
      tasks: [
        { title: '林昭', question: '核对第 1-5 章出场与左臂伤势变化', persona: '时间线考据员' },
        { title: '江白', question: '核对第 1-5 章佩剑名与台词口癖' },
      ],
    });
    expect(validDispatch.success).toBe(true);

    expect(
      cardBoardConsultParametersSchema.safeParse({
        runId: 'run-board-1',
        cardId: 'card-01',
        question: '第 3 章林昭换药时是谁在旁递药？',
      }).success,
    ).toBe(true);
  });

  it('未注入 NativeDialoguePorts 时返回清晰结构化降级提示，绝不抛错崩流', async () => {
    const bareCtx: ToolContext = {
      sessionId: 'sess-bare',
      messageId: 'msg-1',
      projectPath: '/tmp/project',
    };

    const dispatchRes = await cardBoardDispatchTool.execute(
      {
        boardTitle: '双线核查',
        tasks: [
          { title: '北境粮道', question: '查粮道损耗设定' },
          { title: '南疆盐引', question: '查盐引税率设定' },
        ],
      },
      bareCtx,
    );
    expect(dispatchRes.output).toContain('[看板工具降级提示]');
    expect(dispatchRes.output).toContain('【北境粮道】查粮道损耗设定');
    expect(dispatchRes.output).toContain('【南疆盐引】查盐引税率设定');
    expect(dispatchRes.metadata).toMatchObject({
      ok: false,
      degraded: true,
      reason: 'port-unavailable',
      taskCount: 2,
    });

    const consultRes = await cardBoardConsultTool.execute(
      {
        runId: 'run-1',
        cardId: 'card-1',
        question: '粮道押运官叫什么名字？',
      },
      bareCtx,
    );
    expect(consultRes.output).toContain('[卡片追问降级提示]');
    expect(consultRes.metadata).toMatchObject({
      ok: false,
      degraded: true,
      reason: 'port-unavailable',
      runId: 'run-1',
      cardId: 'card-1',
    });
  });

  it('注入 NativeDialoguePorts 时（含 WorkflowRuntime 透传）准确委托并格式化子卡与 R40 追问结果', async () => {
    const projectPath = createTempProject();
    const mockBoardView: CardBoardRunView = {
      ok: true,
      runId: 'board-run-42',
      boardTitle: '配角设定三路核查',
      status: 'completed',
      cards: [
        {
          cardId: 'card-a',
          runId: 'board-run-42',
          nodeId: 'node-a',
          sisterId: 'Misaka-10032',
          sisterPersona: '人物档案核查员',
          question: '核对林昭伤势',
          status: 'completed',
          summaryExcerpt: '第 2 章左臂受箭伤，第 4 章仍缠绷带。',
          deliveryRelPath: 'deliveries/card-a.md',
          updatedAtMs: Date.now(),
        },
        {
          cardId: 'card-b',
          runId: 'board-run-42',
          nodeId: 'node-b',
          sisterId: 'Misaka-10033',
          sisterPersona: '器物考据员',
          question: '核对江白佩剑',
          status: 'completed',
          summaryExcerpt: '佩剑名「霜雪」，长三尺二寸。',
          updatedAtMs: Date.now(),
        },
      ],
    };

    const mockConsultResult: DeepInquiryConsultResult = {
      ok: true,
      consultation: {
        consultationId: 'consult-99',
        cardId: 'card-a',
        runId: 'board-run-42',
        question: '箭伤箭头是否有毒？',
        answerMarkdown: '根据第 2 章第 3 节原文，箭头淬有微弱麻痹散，但已于当夜拔除。',
        createdAtMs: Date.now(),
      },
    };

    const dispatchSpy = vi.fn(async () => mockBoardView);
    const consultSpy = vi.fn(async () => mockConsultResult);

    const runtime = createWorkflowRuntime({
      nativeDialogue: {
        executeDialogueTurn: async () => {
          throw new Error('not used in direct port test');
        },
        dispatchDeepCardBoard: dispatchSpy,
        consultCompletedCard: consultSpy,
      },
    });

    const ctx: ToolContext = {
      sessionId: 'sess-live',
      messageId: 'msg-live',
      projectPath,
      skillExecutor: runtime,
    };

    const dispatchRes = await cardBoardDispatchTool.execute(
      {
        boardTitle: '配角设定三路核查',
        tasks: [
          { title: '林昭伤势', question: '核对林昭伤势' },
          { title: '江白佩剑', question: '核对江白佩剑' },
        ],
      },
      ctx,
    );

    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(dispatchSpy).toHaveBeenCalledWith({
      projectPath,
      sessionId: 'sess-live',
      boardTitle: '配角设定三路核查',
      tasks: [
        { title: '林昭伤势', question: '核对林昭伤势' },
        { title: '江白佩剑', question: '核对江白佩剑' },
      ],
    });
    expect(dispatchRes.output).toContain('【CardOwner 并行看板结果】配角设定三路核查');
    expect(dispatchRes.output).toContain('Misaka-10032（人物档案核查员）');
    expect(dispatchRes.output).toContain('deliveries/card-a.md');
    expect(dispatchRes.metadata).toMatchObject({
      ok: true,
      degraded: false,
      runId: 'board-run-42',
      cardCount: 2,
      board: mockBoardView,
    });

    const consultRes = await cardBoardConsultTool.execute(
      {
        runId: 'board-run-42',
        cardId: 'card-a',
        question: '箭伤箭头是否有毒？',
      },
      ctx,
    );

    expect(consultSpy).toHaveBeenCalledWith({
      projectPath,
      runId: 'board-run-42',
      cardId: 'card-a',
      question: '箭伤箭头是否有毒？',
    });
    expect(consultRes.output).toContain('consult-99');
    expect(consultRes.output).toContain('原卡定稿保持只读未改');
    expect(consultRes.output).toContain('箭头淬有微弱麻痹散');
    expect(consultRes.metadata).toMatchObject({
      ok: true,
      degraded: false,
      consultationId: 'consult-99',
      consultation: mockConsultResult.consultation,
    });
  });
});
