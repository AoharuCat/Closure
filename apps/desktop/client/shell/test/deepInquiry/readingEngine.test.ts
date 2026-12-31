import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ReadingActionKind } from '@closure/shared-contracts';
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

import { waitForInquiryRunIdle } from '../../main/runtime/deepInquiry/inquiryGraphV20';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { docList } from '../../main/runtime/deepInquiry/pageIndexTools';
import {
  getDeepReadingDetail,
  listDeepReadingSessions,
  promoteReadingNoteToInquiry,
  runDeepReadingAction,
  startDeepReadingSession,
} from '../../main/runtime/deepInquiry/readingEngine';
import { closeAllDeepInquiryStores } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-reading-engine-'));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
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

describe('Stage 2 `/read` 8-Action Deep Reading Co-Pilot & Inquiry Promotion', () => {
  it('executes all 8 `/read` actions, projects `<project>/reading/<YYYYMMDD-slug>/`, and promotes reading notes with page anchors to InquiryGraph v20', async () => {
    const projectRoot = makeTempProject();
    const derivedDir = path.join(projectRoot, 'materials', '.derived');
    mkdirSync(derivedDir, { recursive: true });

    writeFileSync(
      path.join(derivedDir, 'empire-treatise.md'),
      [
        '# 第一卷 灰霜帝国税制考',
        '[印刷 p.11]',
        '帝国历二百九十年，枢密院颁布《白银折色令》，规定边疆行省一律以标准官铸银币缴纳军粮折色，严禁私铸铜元流通。',
        '\f',
        '# 第二卷 海贸特许状与走私暗网',
        '[印刷 p.12]',
        '表面上特许状垄断了香料航线，但总督府账册缺口显示每年至少有四成关税流入了雾岛私掠船团。',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      path.join(derivedDir, 'merchant-memoir.md'),
      [
        '# 白鲸商会会长回忆录',
        '[印刷 p.5]',
        '我们在银港之所以能生存，靠的从来不是枢密院那纸空文，而是与雾岛船长们私下缔结的血誓平仓契约。',
      ].join('\n'),
      'utf8',
    );

    const docs = docList(projectRoot);
    expect(docs).toHaveLength(2);
    const primaryDoc = docs.find((d) => d.relPath.includes('empire-treatise.md'))!;
    const compareDoc = docs.find((d) => d.relPath.includes('merchant-memoir.md'))!;

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator') {
          return {
            text: JSON.stringify({
              subtasks: [
                {
                  title: '核查白银折色令与走私账本缺口',
                  question: '《白银折色令》如何诱发边疆四成关税流入雾岛私掠船团？',
                  sisterId: 'lore-historian',
                  sisterPersona: '帝国财政考据官',
                },
                {
                  title: '推演白鲸商会与总督府的利益暗线',
                  question: '血誓平仓契约如何成为主角破局的切入点？',
                  sisterId: 'plot-architect',
                  sisterPersona: '权谋冲突架构师',
                },
              ],
            }),
            inputTokens: 320,
            outputTokens: 180,
            totalTokens: 500,
            modelLabel: 'mock:coordinator',
            supportsVision: false,
          };
        }
        if (input.role === 'review') {
          return {
            text: JSON.stringify({
              contradictions: [
                {
                  category: 'dramatic_tension',
                  severity: 'medium',
                  title: '官方法令严禁私铸与总督府默许走私的表里反差',
                  claimA: { text: '枢密院严禁私铸与走私', sourceRef: primaryDoc.docId },
                  claimB: { text: '总督府四成关税流入雾岛', sourceRef: compareDoc.docId },
                  nwmDomainHint: 'author_hidden_truth',
                  recommendedDisposition: 'preserve_tension',
                },
              ],
            }),
            inputTokens: 400,
            outputTokens: 160,
            totalTokens: 560,
            modelLabel: 'mock:review',
            supportsVision: false,
          };
        }
        if (input.role === 'synthesis' && input.systemPrompt.includes('divergence')) {
          return {
            text: JSON.stringify({
              gaps: [],
              possibilities: [],
              options: [
                {
                  title: '路线 A：以四成关税黑账作为筹码迫使海务总督暗中退让',
                  summary: '利用《白银折色令》与白鲸商会血誓契约形成双线掣肘，逼出关键港口通行权。',
                  pros: ['保留表里双线张力', '与前文考据证据完全咬合'],
                  cons: ['中期容易引来雾岛私掠船团反扑'],
                  recommended: true,
                },
              ],
            }),
            inputTokens: 380,
            outputTokens: 200,
            totalTokens: 580,
            modelLabel: 'mock:synthesis-divergence',
            supportsVision: false,
          };
        }
        return {
          text: [
            `### 共读精析笔记`,
            `- 核心论断：白银折色令造成边疆白银通缩，迫使地方总督与白鲸商会合谋。`,
            `- 双页标锚定：见物理 p.1 / 印刷 p.11。`,
            '```json',
            JSON.stringify({
              citations: [
                {
                  quote: '规定边疆行省一律以标准官铸银币缴纳军粮折色',
                  claimedPage: 1,
                },
              ],
            }),
            '```',
          ].join('\n'),
          inputTokens: 500,
          outputTokens: 220,
          totalTokens: 720,
          modelLabel: 'mock:research',
          supportsVision: false,
        };
      },
    });

    // 1. Start session with `overview` (Action #1)
    const started = await startDeepReadingSession({
      projectPath: projectRoot,
      title: '帝国财政与海贸走私共读',
      docIds: [primaryDoc.docId, compareDoc.docId],
      initialAction: 'overview',
      focusPrompt: '白银折色令对走私暗网的催化作用',
    });
    expect(started.ok).toBe(true);
    expect(started.session).toBeDefined();
    const sessionId = started.session!.sessionId;

    // 2. Run the remaining 7 `/read` actions (`reconstruct`, `presuppose`, `transform`, `compare`, `translate`, `reread`, `generate`)
    const remainingActions: ReadingActionKind[] = [
      'reconstruct',
      'presuppose',
      'transform',
      'compare',
      'translate',
      'reread',
      'generate',
    ];
    for (const actionKind of remainingActions) {
      const turnRes = await runDeepReadingAction({
        projectPath: projectRoot,
        sessionId,
        actionKind,
        pageSpec: actionKind === 'reread' ? '2' : '1',
        ...(actionKind === 'compare' ? { compareDocId: compareDoc.docId } : {}),
        focusPrompt: `聚焦动作：${actionKind}`,
      });
      expect(turnRes.ok).toBe(true);
      expect(turnRes.session?.currentAction).toBe(actionKind);
    }

    // Verify all 8 actions recorded in reading turns + projected to `<project>/reading/<YYYYMMDD-slug>/`
    const detail = getDeepReadingDetail({
      projectPath: projectRoot,
      sessionId,
      physicalPage: 2,
    });
    expect(detail.ok).toBe(true);
    expect(detail.turns).toHaveLength(8);
    expect(detail.turns.map((t) => t.actionKind)).toEqual([
      'overview',
      'reconstruct',
      'presuppose',
      'transform',
      'compare',
      'translate',
      'reread',
      'generate',
    ]);
    expect(detail.turns[0]?.citations[0]?.verifyStatus).toBe('on_page');
    expect(detail.currentPhysicalPage).toBe(2);
    expect(detail.currentPrintedPage).toBe('12');

    const artifactAbsDir = path.join(projectRoot, detail.session!.artifactDirRelPath);
    expect(existsSync(path.join(artifactAbsDir, '00-overview.md'))).toBe(true);
    expect(existsSync(path.join(artifactAbsDir, 'HIGHLIGHTS.md'))).toBe(true);
    expect(existsSync(path.join(artifactAbsDir, 'turns', '05-compare.md'))).toBe(true);
    expect(existsSync(path.join(artifactAbsDir, 'turns', '08-generate.md'))).toBe(true);

    const listed = listDeepReadingSessions({ projectPath: projectRoot });
    expect(listed.ok).toBe(true);
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]?.turnCount).toBe(8);

    // 3. One-click `promoteReadingNoteToInquiry` carrying `docIds` + page anchor into `InquiryGraph v20`!
    const generateTurn = detail.turns[7]!;
    const promoted = await promoteReadingNoteToInquiry({
      projectPath: projectRoot,
      sessionId,
      turnId: generateTurn.turnId,
      questionOverride: '请进一步推演主角如何利用四成关税黑账要挟海务总督？',
    });
    expect(promoted.ok).toBe(true);
    expect(promoted.run).toBeDefined();

    const finishedInquiry = await waitForInquiryRunIdle(projectRoot, promoted.run!.runId);
    expect(finishedInquiry.ok).toBe(true);
    expect(finishedInquiry.run?.status).toBe('completed');
    expect(
      existsSync(path.join(projectRoot, finishedInquiry.run!.artifactDirRelPath, 'REPORT.md')),
    ).toBe(true);
    const reportMd = readFileSync(
      path.join(projectRoot, finishedInquiry.run!.artifactDirRelPath, 'REPORT.md'),
      'utf8',
    );
    expect(reportMd.length).toBeGreaterThan(80);
  });
});
