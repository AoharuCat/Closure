import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  ModelConfig,
  ModelRef,
  NativeDialoguePorts,
  PiNativeOneShotInput,
} from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

let activeModelConfigForTest: ModelConfig = { keys: [] };
let cliConsentStateForTest: 'ok' | 'missing' = 'ok';
const registeredProjectsForTest: Array<{ projectId: string; path: string; name: string }> = [];

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => activeModelConfigForTest,
}));

vi.mock('@closure/pi-runtime-host/runtime/cliBridge/consent', () => ({
  readCliBridgeConsent: () => ({ state: cliConsentStateForTest }),
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProject: (p: string) =>
    registeredProjectsForTest.find((item) => path.resolve(item.path) === path.resolve(p)) ?? null,
  listProjects: () => [...registeredProjectsForTest],
}));

vi.mock('../../main/ipc/modelGatewayIpc', async () => {
  const actual = await vi.importActual<typeof import('../../main/ipc/modelGatewayIpc')>(
    '../../main/ipc/modelGatewayIpc',
  );
  return {
    ...actual,
    handleGenerateText: vi.fn(),
    handleGenerateTextStream: vi.fn(),
  };
});

import { handleGenerateText, handleGenerateTextStream } from '../../main/ipc/modelGatewayIpc';
import {
  controlInquiryRun,
  createInquiryRun,
  getInquiryRunDetail,
  promoteConsultationToGraphBranch,
  waitForInquiryRunIdle,
} from '../../main/runtime/deepInquiry/inquiryGraphV20';
import {
  buildWorkspaceArtifactRelDir,
  sealCardDeliveryOnDisk,
} from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import {
  getDeepInquiryModelDriver,
  resolveInquiryRoleAssignment,
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  reconcileAllStaleDeepInquiryWorkOnStartup,
  recoverInterruptedDeepWork,
} from '../../main/runtime/deepInquiry/resumabilityBridge';
import { consultCompletedSisterCard } from '../../main/runtime/deepInquiry/sisterNetwork';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  isDeepInquiryStoreOpen,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-s2-review-'));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  activeModelConfigForTest = { keys: [] };
  cliConsentStateForTest = 'ok';
  registeredProjectsForTest.length = 0;
  setDeepInquiryModelDriverForTests(null);
  __setNativeRoutingPortsForTest(undefined);
  vi.mocked(handleGenerateText).mockReset();
  vi.mocked(handleGenerateTextStream).mockReset();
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

describe('Stage 2 Independent Review — Real Model Resolution, Non-API Channels & Concurrency', () => {
  it('resolves empty roleModels across taskModels & enabled HTTP text keys (DeepSeek V4.1 flash + GLM 5.3) while skipping embedding, retired codex-cli, and missing-apiKey keys', async () => {
    const projectRoot = makeTempProject();
    activeModelConfigForTest = {
      keys: [
        {
          id: 'key-embed-only',
          name: 'Embedding Key',
          protocol: 'openai-compatible',
          baseUrl: 'https://embed.example/v1',
          apiKey: 'sk-embed',
          models: [{ id: 'bge-m3', alias: 'BGE M3', capability: 'embedding', enabled: true }],
        },
        {
          id: 'key-retired-codex',
          name: 'Retired Codex CLI',
          protocol: 'codex-cli',
          baseUrl: '',
          apiKey: '',
          models: [{ id: 'gpt-5-codex', alias: 'Codex Legacy', capability: 'text', enabled: true }],
        },
        {
          id: 'key-broken-http',
          name: 'Broken Unconfigured HTTP',
          protocol: 'openai-compatible',
          baseUrl: 'https://broken.example/v1',
          apiKey: '',
          models: [{ id: 'broken-llm', alias: 'Broken LLM', capability: 'text', enabled: true }],
        },
        {
          id: 'key-ds',
          name: 'DeepSeek Channel',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.deepseek.example/v1',
          apiKey: 'sk-deepseek-live',
          models: [
            {
              id: 'auto/deepseek-v4.1-flash',
              alias: 'DeepSeek V4.1 flash',
              capability: 'text',
              enabled: true,
            },
          ],
        },
        {
          id: 'key-glm',
          name: 'GLM Channel',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.glm.example/v1',
          apiKey: 'sk-glm-live',
          models: [{ id: 'auto/glm-5.3', alias: 'GLM 5.3', capability: 'text', enabled: true }],
        },
      ],
    };

    // Empty roleModels (`{}`) MUST skip embedding, codex-cli, and missing-apiKey HTTP keys!
    const coordAssign = resolveInquiryRoleAssignment('coordinator', {});
    expect(coordAssign.ref).toEqual({
      keyId: 'key-ds',
      modelId: 'auto/deepseek-v4.1-flash',
    });
    expect(coordAssign.fallbacks).toEqual([{ ref: { keyId: 'key-glm', modelId: 'auto/glm-5.3' } }]);

    // Review role cross-assigns the second valid HTTP model (`GLM 5.3`) with `DeepSeek` as fallback!
    const reviewAssign = resolveInquiryRoleAssignment('review', {});
    expect(reviewAssign.ref).toEqual({
      keyId: 'key-glm',
      modelId: 'auto/glm-5.3',
    });
    expect(reviewAssign.fallbacks).toEqual([
      { ref: { keyId: 'key-ds', modelId: 'auto/deepseek-v4.1-flash' } },
    ]);

    // UI double-colon format `${keyId}::${modelId}` (`ScenarioLauncherSection.tsx` / `novelModel.ts`)
    const uiDoubleColonAssign = resolveInquiryRoleAssignment('synthesis', {
      synthesisModelKey: 'key-glm::auto/glm-5.3',
    });
    expect(uiDoubleColonAssign.ref).toEqual({
      keyId: 'key-glm',
      modelId: 'auto/glm-5.3',
    });

    // Passing retired `codex-cli` in `allyCliProtocol` or role key gracefully falls back to valid text model
    const retiredFallbackAssign = resolveInquiryRoleAssignment(
      'research',
      {
        allyCliProtocol: 'codex-cli',
        researchModelKey: 'key-retired-codex::gpt-5-codex',
      },
      true,
    );
    expect(retiredFallbackAssign.ref).toEqual({
      keyId: 'key-ds',
      modelId: 'auto/deepseek-v4.1-flash',
    });

    // End-to-end driver.complete() with empty roleModels hits handleGenerateText cleanly
    vi.mocked(handleGenerateText).mockResolvedValueOnce({
      model: 'auto/deepseek-v4.1-flash',
      text: '{"subtasks":[{"title":"矿脉能量平衡","question":"星髓纯度与输出功率曲线"}]}',
      modelRef: { keyId: 'key-ds', modelId: 'auto/deepseek-v4.1-flash' },
      usage: { promptTokens: 120, completionTokens: 64, totalTokens: 184 },
    });

    const res = await getDeepInquiryModelDriver().complete({
      projectPath: projectRoot,
      role: 'coordinator',
      roleModels: {},
      systemPrompt: '你是协调官',
      userPrompt: '拆解核心问题',
      maxOutputTokens: 1200,
    });
    expect(res.totalTokens).toBe(184);
    expect(res.modelLabel).toBe('key-ds:auto/deepseek-v4.1-flash');
    expect(handleGenerateText).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handleGenerateText).mock.calls[0]?.[0].ref).toEqual({
      keyId: 'key-ds',
      modelId: 'auto/deepseek-v4.1-flash',
    });
  });

  it('routes built-in non-API channels (openai-chatgpt / chatgpt-auth and antigravity-cli / claude-code-cli) through runRoutedNativeOneShot without API-key or unsupported-control errors', async () => {
    const projectRoot = makeTempProject();
    activeModelConfigForTest = {
      keys: [
        {
          id: 'key-chatgpt-login',
          name: 'Built-in ChatGPT Login',
          protocol: 'openai-chatgpt',
          baseUrl: '',
          apiKey: '',
          models: [{ id: 'gpt-5.4', alias: 'GPT-5.4', capability: 'text', enabled: true }],
        },
        {
          id: 'key-agy-cli',
          name: 'Built-in Antigravity Gemini ACP',
          protocol: 'antigravity-cli',
          baseUrl: '',
          apiKey: '',
          models: [
            {
              id: 'gemini-4-carbon-high',
              alias: 'Gemini 4 Carbon High',
              capability: 'text',
              enabled: true,
            },
          ],
        },
      ],
      taskModels: {
        dialogue: { keyId: 'key-chatgpt-login', modelId: 'gpt-5.4' },
        'review-judge': { keyId: 'key-agy-cli', modelId: 'gemini-4-carbon-high' },
      },
    };

    const capturedNativeCalls: PiNativeOneShotInput[] = [];
    __setNativeRoutingPortsForTest({
      supportsNativeModel: async (ref: ModelRef) => ref.keyId === 'key-chatgpt-login',
      supportsExternalModel: async (ref: ModelRef) => ref.keyId === 'key-agy-cli',
      runNativeOneShot: async (input: PiNativeOneShotInput) => {
        capturedNativeCalls.push(input);
        input.onDelta?.('流式片段A·');
        input.onDelta?.('流式片段B');
        return {
          requestId: `oneshot:${input.source}:${input.invocationKey}#1`,
          replayed: false,
          content:
            input.modelRef?.keyId === 'key-chatgpt-login'
              ? 'ChatGPT 内置登录通道真实推演回复'
              : 'Antigravity Gemini CLI 通道真实审计回复',
          modelRef: input.modelRef!,
          usage: { promptTokens: 90, completionTokens: 45, totalTokens: 135 },
        };
      },
    } as unknown as NativeDialoguePorts);

    // 1) Empty roleModels on `coordinator` -> picks `taskModels.dialogue` (`openai-chatgpt`, zero apiKey!)
    const deltas: string[] = [];
    const chatgptRes = await getDeepInquiryModelDriver().complete({
      projectPath: projectRoot,
      role: 'coordinator',
      roleModels: {},
      systemPrompt: '系统指令',
      userPrompt: '测试内置 ChatGPT 登录通道',
      maxOutputTokens: 2048,
      temperature: 0.4,
      onDelta: (d) => deltas.push(d),
    });

    expect(chatgptRes.text).toBe('ChatGPT 内置登录通道真实推演回复');
    expect(chatgptRes.modelLabel).toBe('key-chatgpt-login:gpt-5.4');
    expect(chatgptRes.totalTokens).toBe(135);
    expect(deltas).toEqual(['流式片段A·', '流式片段B']);
    expect(handleGenerateText).not.toHaveBeenCalled();
    expect(handleGenerateTextStream).not.toHaveBeenCalled();

    // Critical invariant: `apiDefaultsForProtocol` MUST strip maxOutputTokens, generation, and fallbacks!
    expect(capturedNativeCalls[0]?.modelRef).toEqual({
      keyId: 'key-chatgpt-login',
      modelId: 'gpt-5.4',
    });
    expect(capturedNativeCalls[0]?.maxOutputTokens).toBeUndefined();
    expect(capturedNativeCalls[0]?.generation).toBeUndefined();
    expect(capturedNativeCalls[0]?.fallbacks).toBeUndefined();

    // 2) Protocol alias (`chatgpt-auth`, `acp`) and `allyCliProtocol: 'antigravity-cli'`
    expect(
      resolveInquiryRoleAssignment('research', { researchModelKey: 'chatgpt-auth' }).ref,
    ).toEqual({
      keyId: 'key-chatgpt-login',
      modelId: 'gpt-5.4',
    });
    expect(
      resolveInquiryRoleAssignment('research', { researchModelKey: 'acp::gemini-4-carbon-high' })
        .ref,
    ).toEqual({
      keyId: 'key-agy-cli',
      modelId: 'gemini-4-carbon-high',
    });

    const agyRes = await getDeepInquiryModelDriver().complete({
      projectPath: projectRoot,
      role: 'research',
      roleModels: { allyCliProtocol: 'antigravity-cli' },
      useAllyCliIfConsented: true,
      systemPrompt: '系统指令',
      userPrompt: '测试内置 Antigravity Gemini CLI 通道',
      maxOutputTokens: 2048,
      temperature: 0.2,
    });
    expect(agyRes.text).toBe('Antigravity Gemini CLI 通道真实审计回复');
    expect(agyRes.allyProvider).toBe('antigravity-cli');
    expect(capturedNativeCalls[1]?.modelRef).toEqual({
      keyId: 'key-agy-cli',
      modelId: 'gemini-4-carbon-high',
    });
    expect(capturedNativeCalls[1]?.maxOutputTokens).toBeUndefined();
    expect(capturedNativeCalls[1]?.generation).toBeUndefined();
  });

  it('prevents stop/pause coroutines from overwriting run status, preserves tokensSettled across pause->resume & R40 consult, and recomputes downstream on promoteConsultation', async () => {
    const projectRoot = makeTempProject();

    // Part A: `stop` while model call is in-flight NEVER overwrites `'stopped'` back to `'completed'`
    let releaseStuckCall: (() => void) | undefined;
    let observedAbortSignal: AbortSignal | undefined;
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        observedAbortSignal = input.signal;
        await new Promise<void>((resolve) => {
          releaseStuckCall = resolve;
          input.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        // Simulate a provider returning right as abort fires (classic race window!)
        return {
          text: '{"subtasks":[{"title":"A","question":"Q1"},{"title":"B","question":"Q2"}]}',
          inputTokens: 50,
          outputTokens: 50,
          totalTokens: 100,
          modelLabel: 'mock:race',
          supportsVision: false,
        };
      },
    });

    const stopRun = await createInquiryRun({
      projectPath: projectRoot,
      rootQuestion: '测试并发取消竞态防护',
      scalePreset: 'light',
    });
    const stopRunId = stopRun.run!.runId;

    // Wait a tick for the background runner to enter `driver.complete`
    await new Promise((r) => setTimeout(r, 25));
    const stopCtrl = await controlInquiryRun({
      projectPath: projectRoot,
      runId: stopRunId,
      action: 'stop',
    });
    expect(stopCtrl.ok).toBe(true);
    expect(stopCtrl.run?.status).toBe('stopped');
    expect(observedAbortSignal?.aborted).toBe(true);
    releaseStuckCall?.();

    const stoppedDetail = await waitForInquiryRunIdle(projectRoot, stopRunId);
    expect(stoppedDetail.run?.status).toBe('stopped');

    // Part B: `pause` -> `resume` preserves `tokensSettled`, and `promoteConsultation` recomputes Divergence & Report!
    let divergenceCallCount = 0;
    let shouldPauseDuringCards = true;
    let targetPauseRunId = '';

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator') {
          return {
            text: JSON.stringify({
              subtasks: [
                {
                  title: '线索一',
                  question: '子问题一',
                  sisterId: 's1',
                  sisterPersona: '调查员甲',
                },
                {
                  title: '线索二',
                  question: '子问题二',
                  sisterId: 's2',
                  sisterPersona: '调查员乙',
                },
              ],
            }),
            inputTokens: 100,
            outputTokens: 50,
            totalTokens: 150,
            modelLabel: 'mock:coord',
            supportsVision: false,
          };
        }
        if (input.role === 'research') {
          if (shouldPauseDuringCards && input.userPrompt.includes('子问题二')) {
            shouldPauseDuringCards = false;
            await controlInquiryRun({
              projectPath: projectRoot,
              runId: targetPauseRunId,
              action: 'pause',
            });
            throw new Error('aborted-by-pause');
          }
          return {
            text: `针对请求「${input.userPrompt.slice(0, 40)}」的核实结论。\n\`\`\`json\n{"summary":"核实通过结论"}\n\`\`\``,
            inputTokens: 80,
            outputTokens: 120,
            totalTokens: 200,
            modelLabel: 'mock:research',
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
                  title: '誓言与私心的张力',
                  claimA: { text: '立誓守护孤城' },
                  claimB: { text: '暗中放走旧友' },
                  recommendedDisposition: 'preserve_tension',
                },
              ],
            }),
            inputTokens: 90,
            outputTokens: 60,
            totalTokens: 150,
            modelLabel: 'mock:review',
            supportsVision: false,
          };
        }
        if (input.systemPrompt.includes('创作路线参谋')) {
          divergenceCallCount += 1;
          return {
            text: JSON.stringify({
              options: [
                {
                  title: `第${divergenceCallCount}版路线A`,
                  summary: '渐进揭秘',
                  pros: ['稳健'],
                  cons: ['慢热'],
                  recommended: true,
                },
                {
                  title: `第${divergenceCallCount}版路线B`,
                  summary: '冲突前置',
                  pros: ['高张力'],
                  cons: ['控场难'],
                },
              ],
            }),
            inputTokens: 70,
            outputTokens: 80,
            totalTokens: 150,
            modelLabel: 'mock:div',
            supportsVision: false,
          };
        }
        return {
          text: `# 故事圣经定稿（第${divergenceCallCount}版）\n\n融合全部卡片与分叉结论。`,
          inputTokens: 120,
          outputTokens: 180,
          totalTokens: 300,
          modelLabel: 'mock:report',
          supportsVision: false,
        };
      },
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      rootQuestion: '测试暂停恢复累计计费与 R40 升格下游重算',
      scalePreset: 'light',
      sisterParallel: 1,
    });
    targetPauseRunId = created.run!.runId;

    const pausedDetail = await waitForInquiryRunIdle(projectRoot, targetPauseRunId);
    expect(pausedDetail.run?.status).toBe('paused');
    const tokensAtPause = pausedDetail.run?.tokensSettled ?? 0;
    // Coordinator (150) + Card 1 (200) = 350 settled before pause!
    expect(tokensAtPause).toBeGreaterThanOrEqual(350);

    // Resume and verify previously settled tokens are preserved (never reset to 0!)
    const resumed = await controlInquiryRun({
      projectPath: projectRoot,
      runId: targetPauseRunId,
      action: 'resume',
    });
    expect(resumed.ok).toBe(true);
    const completedDetail = await waitForInquiryRunIdle(projectRoot, targetPauseRunId);
    expect(completedDetail.run?.status).toBe('completed');
    expect(completedDetail.run!.tokensSettled).toBeGreaterThan(tokensAtPause);
    expect(divergenceCallCount).toBe(1);
    expect(completedDetail.divergenceOptions[0]?.title).toBe('第1版路线A');

    // Consult a completed card (R40 read-only) & promote it -> Divergence & Report MUST recompute to v2!
    const firstCard = completedDetail.cards.find((c) => c.status === 'completed')!;
    const consultRes = await consultCompletedSisterCard({
      projectPath: projectRoot,
      runId: targetPauseRunId,
      cardId: firstCard.cardId,
      question: '如果反派提前截获密信会如何改写结局？',
    });
    expect(consultRes.ok).toBe(true);

    const promotedDetail = await promoteConsultationToGraphBranch({
      projectPath: projectRoot,
      runId: targetPauseRunId,
      consultationId: consultRes.consultation!.consultationId,
    });
    expect(promotedDetail.ok).toBe(true);
    expect(promotedDetail.run?.status).toBe('completed');
    expect(divergenceCallCount).toBe(2);
    expect(promotedDetail.divergenceOptions[0]?.title).toBe('第2版路线A');
    expect(promotedDetail.narrativeReportMarkdown).toContain('第2版');
  });

  it('closes transient SQLite handles after startup reconciliation, avoids spurious DB creation, sanitizes traversal slugs, and handles idempotent recovery', async () => {
    const cleanProject = makeTempProject();
    const crashedProject = makeTempProject();
    mkdirSync(path.join(crashedProject, 'materials', '.derived'), { recursive: true });
    writeFileSync(
      path.join(crashedProject, 'materials', '.derived', 'doc1.md'),
      '# 文献\n[印刷 p.1]\n内容段落。',
      'utf8',
    );

    registeredProjectsForTest.push(
      { projectId: 'p-clean', path: cleanProject, name: 'Clean Project' },
      { projectId: 'p-crashed', path: crashedProject, name: 'Crashed Project' },
    );

    // Seed an orphaned `'running'` run + reading session in `crashedProject`, then close its store
    const store = getDeepInquiryStore(crashedProject);
    store.insertRun({
      summary: {
        runId: 'inq-orphan-1',
        projectPath: crashedProject,
        slug: '20261112-orphan-123456',
        mode: 'research',
        title: '孤儿推演',
        rootQuestion: '孤儿问题',
        genrePreset: 'auto',
        scalePreset: 'light',
        status: 'running',
        currentPhase: 'cards',
        dualLoopRound: 0,
        activeSistersCount: 2,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 120,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/20261112-orphan-123456',
        createdAtMs: 1000,
        updatedAtMs: 1000,
      },
      config: {
        depth: 1,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.insertReadingSession({
      sessionId: 'read-orphan-1',
      projectPath: crashedProject,
      slug: '20261112-read-123456',
      title: '孤儿共读',
      docIds: ['doc1'],
      status: 'running',
      currentAction: 'overview',
      turnCount: 1,
      artifactDirRelPath: 'reading/20261112-read-123456',
      createdAtMs: 1000,
      updatedAtMs: 1000,
    });
    closeAllDeepInquiryStores();
    expect(isDeepInquiryStoreOpen(crashedProject)).toBe(false);

    // Startup reconciliation reconciles `crashedProject`, NEVER creates DB in `cleanProject`,
    // and closes `crashedProject`'s handle so Windows can move/delete unopened project dirs!
    const reconciled = reconcileAllStaleDeepInquiryWorkOnStartup();
    expect(reconciled).toEqual({ reconciledRuns: 1, reconciledReadingSessions: 1 });
    expect(
      existsSync(path.join(cleanProject, WORKSPACE_DIRECTORY_NAME, 'inquiry', 'inquiry.sqlite')),
    ).toBe(false);
    expect(isDeepInquiryStoreOpen(crashedProject)).toBe(false);

    // Idempotent repeated `dismiss` & `resume` recovery calls
    const dismiss1 = await recoverInterruptedDeepWork({
      projectPath: crashedProject,
      itemIds: ['inq-orphan-1', 'read-orphan-1'],
      action: 'dismiss',
    });
    const dismiss2 = await recoverInterruptedDeepWork({
      projectPath: crashedProject,
      itemIds: ['inq-orphan-1', 'read-orphan-1'],
      action: 'dismiss',
    });
    expect(dismiss1.ok).toBe(true);
    expect(dismiss2.ok).toBe(true);
    expect(dismiss2.dismissedIds).toEqual(['inq-orphan-1', 'read-orphan-1']);
    expect(
      getInquiryRunDetail({ projectPath: crashedProject, runId: 'inq-orphan-1' }).run?.status,
    ).toBe('stopped');

    // Path traversal sanitization check on `buildWorkspaceArtifactRelDir` & `sealCardDeliveryOnDisk`
    const advRel = buildWorkspaceArtifactRelDir(
      'research',
      '../../../etc/passwd',
      '../..',
      1_700_000_000_000,
    );
    expect(advRel.slug).not.toContain('..');
    expect(advRel.slug).not.toContain('/');
    expect(advRel.slug).not.toContain('\\');

    const sealed = sealCardDeliveryOnDisk({
      projectPath: crashedProject,
      artifactDirRelPath: advRel.artifactDirRelPath,
      cardId: '../../evil-card',
      markdown: '# 安全封存测试',
    });
    expect(sealed.deliveryRelPath).not.toContain('..');
    expect(existsSync(path.join(crashedProject, sealed.deliveryRelPath))).toBe(true);
  });

  it('heals GLM 5.3 HTTP 502 reasoning-length truncation (#S4-24) by enforcing >=16384 floor and escalating maxTokens + concise budget guard on retry', async () => {
    const projectRoot = makeTempProject();
    activeModelConfigForTest = {
      keys: [
        {
          id: 'key_001',
          name: 'GLM Reasoning Channel',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.glm.example/v1',
          apiKey: 'sk-glm-live',
          models: [{ id: 'auto/glm-5.3', alias: 'GLM 5.3', capability: 'text', enabled: true }],
        },
      ],
    };

    vi.mocked(handleGenerateText)
      .mockRejectedValueOnce(
        new Error(
          'HTTP 502: {"error":{"code":null,"message":"Z.ai: an empty reply (the model answered nothing; try again) — cut at its length, the whole output spent on reasoning","param":null,"type":"api_error"}}',
        ),
      )
      .mockResolvedValueOnce({
        model: 'auto/glm-5.3',
        text: '{"contradictions":[{"category":"dramatic_tension","severity":"medium","title":"黑色祝福双刃剑","claimA":{"text":"守护祈愿"},"claimB":{"text":"厄运凝结"},"recommendedDisposition":"preserve_tension"}]}',
        modelRef: { keyId: 'key_001', modelId: 'auto/glm-5.3' },
        usage: { promptTokens: 1800, completionTokens: 6400, totalTokens: 8200 },
      });

    const res = await getDeepInquiryModelDriver().complete({
      projectPath: projectRoot,
      role: 'review',
      roleModels: { reviewModelKey: 'key_001::auto/glm-5.3' },
      systemPrompt: '你是红队审计官',
      userPrompt: '审查两张卡片',
      maxOutputTokens: 4096,
    });

    expect(res.text).toContain('dramatic_tension');
    expect(handleGenerateText).toHaveBeenCalledTimes(2);
    const firstReq = vi.mocked(handleGenerateText).mock.calls[0]![0].request;
    const secondReq = vi.mocked(handleGenerateText).mock.calls[1]![0].request;
    expect(firstReq.maxTokens).toBe(16384);
    expect(secondReq.maxTokens).toBe(24576);
    expect(String(secondReq.messages[0]?.content ?? '')).toContain('输出长度护栏');
  });
});
