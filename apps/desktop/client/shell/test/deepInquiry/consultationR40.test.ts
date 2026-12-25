import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProject: () => null,
  listProjects: () => [],
}));

import {
  createInquiryRun,
  getInquiryRunDetail,
  promoteConsultationToGraphBranch,
  waitForInquiryRunIdle,
} from '../../main/runtime/deepInquiry/inquiryGraphV20';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  consultCompletedSisterCard,
  dispatchParallelCardBoard,
} from '../../main/runtime/deepInquiry/sisterNetwork';
import { closeAllDeepInquiryStores } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-r40-consult-'));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

afterEach(() => {
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
});

afterAll(() => {
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock race.
    }
  }
});

describe('Stage 2 R40 Read-Only Fork Consultation, Branch Promotion & Parallel Card Board', () => {
  it('answers R40 consultation questions without mutating the sealed card delivery SHA-256, then promotes consultation into a fork_branch node', async () => {
    const projectRoot = makeTempProject();
    const chaptersDir = path.join(projectRoot, 'chapters');
    mkdirSync(chaptersDir, { recursive: true });
    writeFileSync(
      path.join(chaptersDir, 'ep01.md'),
      '# 第一章 灰塔钟声\n沈清漪在钟楼拾到了刻有白鸦纹章的怀表，但她并不知道怀表夹层藏着城防密道图。',
      'utf8',
    );

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator') {
          return {
            text: JSON.stringify({
              subtasks: [
                {
                  title: '沈清漪与顾长渊的信任博弈潜台词',
                  question: '钟楼拾获白鸦怀表后，两人在茶叙试探中的表层对话与潜台词如何错位？',
                  sisterId: 'psych-profiler',
                  sisterPersona: '人物心理与依恋侧写师',
                },
                {
                  title: '白鸦怀表夹层线索的揭示节奏',
                  question: '如何设计怀表夹层密道图在第三章前不提前泄露？',
                  sisterId: 'tension-choreographer',
                  sisterPersona: '信息差编排师',
                },
              ],
            }),
            inputTokens: 280,
            outputTokens: 160,
            totalTokens: 440,
            modelLabel: 'mock:coordinator',
            supportsVision: false,
          };
        }
        if (input.role === 'review') {
          return {
            text: JSON.stringify({
              contradictions: [
                {
                  category: 'subjective_cognition',
                  severity: 'low',
                  title: '沈清漪误以为怀表属于钟楼守夜人',
                  claimA: { text: '沈清漪认为怀表是守夜人遗落之物', sourceRef: 'ep01' },
                  claimB: { text: '怀表实为顾长渊暗桩信物', sourceRef: 'author_outline' },
                  nwmDomainHint: 'character_belief',
                  recommendedDisposition: 'partition_cognition',
                },
              ],
            }),
            inputTokens: 310,
            outputTokens: 140,
            totalTokens: 450,
            modelLabel: 'mock:review',
            supportsVision: false,
          };
        }
        if (input.role === 'synthesis') {
          return {
            text: JSON.stringify({
              options: [],
              gaps: [],
              possibilities: [],
            }),
            inputTokens: 200,
            outputTokens: 60,
            totalTokens: 260,
            modelLabel: 'mock:synthesis',
            supportsVision: false,
          };
        }
        if (input.userPrompt.includes('追问问题') || input.systemPrompt.includes('R40')) {
          return {
            text: '### R40 顾问只读追问解答\n在茶叙第二回合，顾长渊可借「钟楼风大容易停摆」暗敲怀表机芯卡簧，而沈清漪只当他在寒暄天气，既保住信息差又埋下伏笔。',
            inputTokens: 260,
            outputTokens: 120,
            totalTokens: 380,
            modelLabel: 'mock:consultant',
            supportsVision: false,
          };
        }
        return {
          text: `### 调查员专题结论\n针对「${input.userPrompt.slice(0, 36)}」：建议采用双层对话潜台词结构推进人物弧光。`,
          inputTokens: 350,
          outputTokens: 190,
          totalTokens: 540,
          modelLabel: 'mock:sister',
          supportsVision: false,
        };
      },
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      title: '钟楼怀表双轨心理推演',
      rootQuestion: '沈清漪与顾长渊围绕白鸦怀表的试探潜台词与信息差该如何编排？',
      genrePreset: 'romance-psychological',
      scalePreset: 'light',
      asOfEpisodeId: 'ep01',
      povCharacterId: '沈清漪',
    });
    expect(created.ok).toBe(true);

    const detailBefore = await waitForInquiryRunIdle(projectRoot, created.run!.runId);
    expect(detailBefore.run?.status).toBe('completed');
    expect(detailBefore.cards.length).toBeGreaterThanOrEqual(2);

    const targetCard = detailBefore.cards[0]!;
    expect(targetCard.status).toBe('completed');
    expect(targetCard.deliveryRelPath).toBeDefined();
    expect(targetCard.deliverySha256).toBeDefined();

    const sealedCardAbsPath = path.join(projectRoot, targetCard.deliveryRelPath!);
    expect(existsSync(sealedCardAbsPath)).toBe(true);
    const bytesBeforeConsult = readFileSync(sealedCardAbsPath, 'utf8');
    const diskHashBeforeConsult = sha256File(sealedCardAbsPath);
    expect(diskHashBeforeConsult).toBe(targetCard.deliverySha256);

    // 1. R40 Read-Only Fork Consultation: MUST NOT modify sealed card bytes or SHA-256!
    const consultRes = await consultCompletedSisterCard({
      projectPath: projectRoot,
      runId: created.run!.runId,
      cardId: targetCard.cardId,
      question: '顾长渊在茶叙第二回合用什么台词试探怀表机芯最自然？',
    });
    expect(consultRes.ok).toBe(true);
    expect(consultRes.consultation?.answerMarkdown).toContain('钟楼风大容易停摆');
    expect(consultRes.consultation?.promotedNodeId).toBeUndefined();

    const bytesAfterConsult = readFileSync(sealedCardAbsPath, 'utf8');
    const diskHashAfterConsult = sha256File(sealedCardAbsPath);
    expect(bytesAfterConsult).toBe(bytesBeforeConsult);
    expect(diskHashAfterConsult).toBe(targetCard.deliverySha256);

    const afterConsultDetail = getInquiryRunDetail({
      projectPath: projectRoot,
      runId: created.run!.runId,
    });
    const cardReloaded = afterConsultDetail.cards.find((c) => c.cardId === targetCard.cardId)!;
    expect(cardReloaded.deliverySha256).toBe(targetCard.deliverySha256);
    expect(afterConsultDetail.consultations).toHaveLength(1);

    // 2. Promote R40 Consultation into a real `fork_branch` node in `InquiryGraph v20`!
    const promotedDetail = await promoteConsultationToGraphBranch({
      projectPath: projectRoot,
      runId: created.run!.runId,
      consultationId: consultRes.consultation!.consultationId,
    });
    expect(promotedDetail.ok).toBe(true);
    expect(promotedDetail.run?.status).toBe('completed');

    const forkNodes = promotedDetail.nodes.filter((n) => n.kind === 'fork_branch');
    expect(forkNodes.length).toBeGreaterThanOrEqual(1);
    const forkEdges = promotedDetail.edges.filter(
      (e) => e.edgeKind === 'fork' && e.toNodeId === forkNodes[0]!.nodeId,
    );
    expect(forkEdges).toHaveLength(1);
    expect(promotedDetail.consultations[0]?.promotedNodeId).toBe(forkNodes[0]!.nodeId);

    // Original sealed card STILL remains byte-for-byte untouched!
    expect(sha256File(sealedCardAbsPath)).toBe(targetCard.deliverySha256);
  });

  it('dispatches lightweight parallel CardBoard runs (`dispatchParallelCardBoard`) for daily chat tools', async () => {
    const projectRoot = makeTempProject();

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        return {
          text: `### 平行调查结论\n已完成子任务分析：${input.userPrompt.slice(0, 48)}`,
          inputTokens: 180,
          outputTokens: 95,
          totalTokens: 275,
          modelLabel: 'mock:board-sister',
          supportsVision: false,
        };
      },
    });

    const boardRes = await dispatchParallelCardBoard({
      projectPath: projectRoot,
      sessionId: 'chat-session-42',
      boardTitle: '第三章宴会三线视角并行核查',
      tasks: [
        { title: '礼仪官视角', question: '帝国国宴座次规制有何禁忌？', persona: '宫廷礼制官' },
        { title: '刺客视角', question: '钟楼弩手射击死角在哪里？', persona: '战术测绘师' },
        { title: '乐师视角', question: '管风琴换调如何掩盖密谈声？', persona: '声学考据师' },
      ],
    });

    expect(boardRes.ok).toBe(true);
    expect(boardRes.status).toBe('completed');
    expect(boardRes.cards).toHaveLength(3);
    for (const c of boardRes.cards) {
      expect(c.status).toBe('completed');
      expect(c.deliverySha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
