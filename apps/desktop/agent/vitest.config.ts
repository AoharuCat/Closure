import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// Derive workspace path aliases from tsconfig.base.json so integration tests can import
// sibling workspace sources without introducing circular package.json dependencies
// (e.g. @closure/pi-runtime-host depends on @closure/desktop-agent).
function loadWorkspaceAliases(): Array<{ find: string | RegExp; replacement: string }> {
  const raw = readFileSync(path.join(REPO_ROOT, 'tsconfig.base.json'), 'utf8');
  const parsed = JSON.parse(raw) as { compilerOptions?: { paths?: Record<string, string[]> } };
  const paths = parsed.compilerOptions?.paths ?? {};
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapeReplacement = (s: string) => s.replace(/\\/g, '/').replace(/\$/g, '$$$$');
  return Object.entries(paths)
    .filter(([, targets]) => Array.isArray(targets) && typeof targets[0] === 'string')
    .sort(([a], [b]) => {
      const aWild = a.endsWith('/*');
      const bWild = b.endsWith('/*');
      if (aWild !== bWild) return aWild ? 1 : -1;
      return b.length - a.length;
    })
    .flatMap(([key, targets]) => {
      const target = targets[0]!;
      if (key.endsWith('/*')) {
        if (!target.endsWith('/*')) return [];
        const prefix = key.slice(0, -1);
        const dir = escapeReplacement(path.resolve(REPO_ROOT, target.slice(0, -1)));
        return [
          {
            find: new RegExp(`^${escapeRe(prefix)}(.+)$`),
            replacement: `${dir}/$1`,
          },
        ];
      }
      return [
        {
          find: new RegExp(`^${escapeRe(key)}$`),
          replacement: escapeReplacement(path.resolve(REPO_ROOT, target)),
        },
      ];
    });
}

const WORKSPACE_ALIASES = loadWorkspaceAliases();

// Pure in-memory unit suites (91 files):
// zero fs/tmpdir writes, zero better-sqlite3/persistence/workflow/jieba/child_process.
// Run in per-file isolated `vmThreads` (`isolate: true`) without `./test/setup.ts`
// (avoiding per-file `persistence` + `better-sqlite3` load and double GC).
const UNIT_TESTS = [
  'test/active-skill-state.test.ts',
  'test/appHelpRegistration.behavior.test.ts',
  'test/arc-emergence.test.ts',
  'test/batch-planning.test.ts',
  'test/batch-signals.test.ts',
  'test/bridgeUsageMetering.test.ts',
  'test/brief-as-of-audit.test.ts',
  'test/brief-compiler-compile-report.test.ts',
  'test/brief-compiler-node.test.ts',
  'test/brief-compiler-stateAtT.test.ts',
  'test/brief-reviewer-node.test.ts',
  'test/browserResearchTools.test.ts',
  'test/builtin-analyze-image.test.ts',
  'test/builtin-arc-pipeline.test.ts',
  'test/builtin-catalog.test.ts',
  'test/builtin-cognition.test.ts',
  'test/builtin-cold-start.test.ts',
  'test/builtin-curation.test.ts',
  'test/builtin-fetch.test.ts',
  'test/builtin-parse-document.test.ts',
  'test/builtin-promise.test.ts',
  'test/builtin-scene-plan-tools.test.ts',
  'test/builtin-web-search.test.ts',
  'test/builtin-wiki.test.ts',
  'test/chain-observability-mirror.test.ts',
  'test/chainRunnerCancelCheckpoint.test.ts',
  'test/chapter-incomplete-presentation.test.ts',
  'test/chapter-summary-node.test.ts',
  'test/compactPromptKv.test.ts',
  'test/context.compaction-authority.test.ts',
  'test/context.compaction.test.ts',
  'test/context.contextManager.test.ts',
  'test/context.summarizer.test.ts',
  'test/context.threeTriggers.test.ts',
  'test/context.tokenEstimator.test.ts',
  'test/contextBuilder.test.ts',
  'test/contradictionTaxonomyVerifier.test.ts',
  'test/council-dispatch.test.ts',
  'test/dispatch-researcher.test.ts',
  'test/emotion-verify-node.test.ts',
  'test/feedback-ledger-effects.test.ts',
  'test/feedback-ledger-node.test.ts',
  'test/feedback-ledger-result-truth.test.ts',
  'test/gateway-native-mr1-separation.test.ts',
  'test/gateway.dispatch.test.ts',
  'test/gateway.manifests.test.ts',
  'test/ipc-provider.dangling-toolcall.test.ts',
  'test/ipc-provider.reasoning-roundtrip.test.ts',
  'test/ipc-provider.sessionId.test.ts',
  'test/lint-node.test.ts',
  'test/lintEngine.test.ts',
  'test/lintL2Signal.test.ts',
  'test/llm-node.test.ts',
  'test/mention-ledger-node.test.ts',
  'test/mention-query.test.ts',
  'test/methodology-nudge.test.ts',
  'test/narrativeExtraction.test.ts',
  'test/native-tool-reference.test.ts',
  'test/nativeChapterOperation.test.ts',
  'test/nativeChapterSourceGateway.test.ts',
  'test/outline-quality-gates.test.ts',
  'test/promise-emergence.test.ts',
  'test/promiseLifecycleManifest.test.ts',
  'test/questionChannel.test.ts',
  'test/readContextChainTransport.test.ts',
  'test/renderTemplate.test.ts',
  'test/research-recommendation.test.ts',
  'test/research-verifier.test.ts',
  'test/researchArchivePhaseCapture.test.ts',
  'test/researchArchivePortBoundary.test.ts',
  'test/revision-guard-node.test.ts',
  'test/runtime.taskModelRouting.test.ts',
  'test/scene-graph-dangling-gates.test.ts',
  'test/searchBoostParallel.test.ts',
  'test/skill.toolConfirmation.test.ts',
  'test/skill.workflowExecutor.test.ts',
  'test/storySyncAgent.test.ts',
  'test/storySyncDispatcher.test.ts',
  'test/storytime-drift.test.ts',
  'test/toolRegistryLocalMarking.test.ts',
  'test/visualMultimodalEvidence.test.ts',
  'test/wave8-p0-agent-tools.test.ts',
  'test/workbenchContentDecision.test.ts',
  'test/world-amender.test.ts',
  'test/world-extraction-prompt.test.ts',
  'test/world-extractor.test.ts',
  'test/world-state-backfill.test.ts',
  'test/world-state-query-equivalence.test.ts',
  'test/worldSimV2Hooks.test.ts',
  'test/worldStateQualifiedPatches.test.ts',
  'test/writing-memory.test.ts',
];

// Fast (<2s) VM-compatible fs / lightweight-runtime suites (90 files):
// no direct better-sqlite3 / @node-rs/jieba / child_process / .realrun.
// Run in per-file isolated `vmThreads` with `./test/setup.ts` DB cleanup (~1.66x faster than forks).
const VM_FAST_TESTS = [
  'test/agentPrompt.test.ts',
  'test/antiCollapseCompilerAndReviews.test.ts',
  'test/ask-author-tool.test.ts',
  'test/batch-state.test.ts',
  'test/batchToolsTimestamp.test.ts',
  'test/cardBoardTools.test.ts',
  'test/chain-e2e.test.ts',
  'test/chain-integration-cr-findings.test.ts',
  'test/chainModelHistory.test.ts',
  'test/chainRunner.test.ts',
  'test/chapter-chain.test.ts',
  'test/chapter-input-problem-loop.test.ts',
  'test/council-member-runtime.test.ts',
  'test/d2LiveAncestorGate.test.ts',
  'test/desire-emotion-seed.test.ts',
  'test/diagnose-impacts.test.ts',
  'test/dispatch-planners.test.ts',
  'test/dispatch-style-analyzer.test.ts',
  'test/dualTrackIsolationWaveA1.test.ts',
  'test/enhanced-generation-cold-state.test.ts',
  'test/enhanced-generation-solver-rounds.test.ts',
  'test/enhanced-generation-validator.test.ts',
  'test/enhanced-generation.test.ts',
  'test/env.test.ts',
  'test/episode-batch-reviewer-v3.test.ts',
  'test/extract-json.test.ts',
  'test/four-causes-seed.test.ts',
  'test/gateway.lanes.test.ts',
  'test/gateway.pipeline.test.ts',
  'test/information-gap-seed.test.ts',
  'test/ipc-provider.streaming.test.ts',
  'test/leaderPersona.test.ts',
  'test/lintLedger.test.ts',
  'test/lintVendorInvariants.test.ts',
  'test/loop.auto-apply-gate.test.ts',
  'test/loop.kaogu-curation-invalidate.test.ts',
  'test/loop.terminal.test.ts',
  'test/methodology-catalog-presence.test.ts',
  'test/methodology-end-whitelist.test.ts',
  'test/methodology-recommendation.test.ts',
  'test/methodology-write-gate.test.ts',
  'test/native-current-consumers.test.ts',
  'test/nativeChapterFreshCheckpointFixture.test.ts',
  'test/nativeSkillCheckpoint.test.ts',
  'test/nativeWorkflowFixture.boundary.test.ts',
  'test/persistence.jsonl-line-tolerance.test.ts',
  'test/projectPersistenceRestore.test.ts',
  'test/promptYamlContract.test.ts',
  'test/readContextCompileReport.test.ts',
  'test/recommendation-deadline.test.ts',
  'test/reviewFixBackendAgent.test.ts',
  'test/revision-optimizer-node.test.ts',
  'test/runState.test.ts',
  'test/runtime.config.test.ts',
  'test/runtime.fallbackChain.wiring.test.ts',
  'test/runtime.subagent.test.ts',
  'test/searchBoostAssets.test.ts',
  'test/session-meta-model-tolerance.test.ts',
  'test/sessionTranscriptFaults.test.ts',
  'test/sessionTranscriptOutbox.test.ts',
  'test/skill.directoryAdapter.test.ts',
  'test/skill.discovery.test.ts',
  'test/skill.loadSkillFromDir.test.ts',
  'test/skill.manifestAdapter.test.ts',
  'test/skill.methodology.test.ts',
  'test/skill.referenceResolver.test.ts',
  'test/skill.resourceTool.test.ts',
  'test/skill.workflowVm.test.ts',
  'test/stage4Wave1AgentFixes.test.ts',
  'test/style-card.test.ts',
  'test/taskTypeWiring.test.ts',
  'test/tool-json-schema.test.ts',
  'test/wave10AgentPresetInjection.test.ts',
  'test/wave2AiRulesR18Fixes.test.ts',
  'test/wave6-council-and-research.test.ts',
  'test/wave6-facade-and-plot.test.ts',
  'test/wave8-p0-agent-nodes.test.ts',
  'test/wave8a-director-completeness.test.ts',
  'test/wave8b-atlas-ecosystem.test.ts',
  'test/workflow.attachmentPointer.test.ts',
  'test/workflow.manualCompactSession.test.ts',
  'test/world-sim-precheck.test.ts',
  'test/worldClockEngine.test.ts',
  'test/write-chapter-compile-report.test.ts',
  'test/write-chapter-git-commit.test.ts',
  'test/write-chapter-preflight.test.ts',
  'test/write-chapter-retrieval.test.ts',
  'test/write-chapter-style-context.test.ts',
  'test/writing-memory-pinned-promises.test.ts',
  'test/writingRulesAndRescue.test.ts',
];

// Schedule multi-minute / slowest integration files first (even on cold cache)
// so worker 1 starts the critical path at t=0 while remaining workers drain
// `integration`, `vm-fast`, and `unit` in parallel without tail stragglers.
const CRITICAL_PATH_PRIORITY = [
  '/test/workflow-native-continuation.test.ts',
  '/test/runChapterChain.test.ts',
  '/test/methodology-proposal-station.test.ts',
  '/test/cold-start-segment.test.ts',
  '/test/native-output-controls.test.ts',
  '/test/batch-integration.test.ts',
  '/test/chapter-nodes.test.ts',
  '/test/write-chapter-tool.test.ts',
];

class CriticalPathSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    const priorityRank = (spec: TestSpecification): number => {
      const normalized = spec.moduleId.replace(/\\/g, '/');
      const idx = CRITICAL_PATH_PRIORITY.findIndex((suffix) => normalized.endsWith(suffix));
      return idx === -1 ? CRITICAL_PATH_PRIORITY.length : idx;
    };
    return [...sorted].sort((a, b) => priorityRank(a) - priorityRank(b));
  }
}

// 该包测试包含重量级集成形态（runtime 装配 / temp 目录 / 链 e2e / 400 章压测族），
// 并行 worker CPU 争用下会越过 vitest 默认 5s testTimeout，统一放宽到 30s；
// 断言失败不受影响——只消灭负载型超时噪音。
//
// 池划分（100% 保持文件级隔离 `isolate: true`）：
// - `integration`（兜底通配）：含 `loadAgentDefinition`/`AbortError` 跨 realm `instanceof Error`
//   不兼容 vmThreads 的套件、>=2s 重型集成、直接 `better-sqlite3`/`@node-rs/jieba`/`child_process`/`.realrun.`
//   以及所有未来新增测试文件；走 `forks` + `./test/setup.ts` 显式关闭 persistence dbCache。
// - `vm-fast`：实测 <2s 且 100% 兼容 vmThreads 的 fs/轻量套件，走 `vmThreads` (`512MiB`) + `./test/setup.ts`。
// - `unit`：92 份纯内存快单测（`pnpm run test:fast`），走 `vmThreads` (`512MiB`) 且免加载 `./test/setup.ts`。
const HEAVY_TESTS = [
  'test/sessionTranscriptFreshProcess.test.ts',
  'test/sessionTranscriptFreshProcessChild.test.ts',
];

const isHeavyLane = process.env.CLOSURE_TEST_LANE === 'heavy';
const normalizedCliArgs = process.argv.slice(2).map((arg) => arg.replace(/\\/g, '/'));
const explicitHeavyTargets = new Set(
  HEAVY_TESTS.filter((file) =>
    normalizedCliArgs.some(
      (arg) => !arg.startsWith('-') && (arg === file || arg.endsWith(`/${file}`)),
    ),
  ),
);
const defaultHeavyExclude = isHeavyLane
  ? []
  : HEAVY_TESTS.filter((file) => !explicitHeavyTargets.has(file));

// Cap default worker concurrency on CI across all OSes (avoid 7 GiB RAM swap on macOS)
// and on Windows dev hosts to prevent V8 Commit Charge OOM (overridable via VITEST_MAX_WORKERS or CLI --maxWorkers).
const parsedEnvMaxWorkers = Number.parseInt(process.env.VITEST_MAX_WORKERS ?? '', 10);
const defaultMaxWorkers = isHeavyLane
  ? 1
  : Number.isFinite(parsedEnvMaxWorkers) && parsedEnvMaxWorkers > 0
    ? parsedEnvMaxWorkers
    : process.env.CI
      ? 2
      : process.platform === 'win32'
        ? 4
        : undefined;

export default defineConfig({
  resolve: {
    alias: WORKSPACE_ALIASES,
  },
  test: {
    ...(defaultMaxWorkers !== undefined ? { maxWorkers: defaultMaxWorkers } : {}),
    testTimeout: isHeavyLane ? 300_000 : process.env.CI ? 60_000 : 30_000,
    hookTimeout: isHeavyLane ? 120_000 : process.env.CI ? 60_000 : 30_000,
    sequence: {
      sequencer: CriticalPathSequencer,
    },
    projects: isHeavyLane
      ? [
          {
            extends: true,
            test: {
              name: 'heavy',
              environment: 'node',
              pool: 'forks',
              setupFiles: ['./test/setup.ts'],
              include: HEAVY_TESTS,
            },
          },
        ]
      : [
          {
            extends: true,
            test: {
              name: 'integration',
              environment: 'node',
              pool: 'forks',
              // 08-29 vitest 4 迁移专项 S1：每测试文件收尾按需显式关 persistence dbCache 全部句柄
              // ——worker 拆卸期不再析构未 close 的 better-sqlite3 Database（详 test/setup.ts）。
              setupFiles: ['./test/setup.ts'],
              sequence: { groupOrder: 0 },
              include: ['test/**/*.test.ts'],
              exclude: [...UNIT_TESTS, ...VM_FAST_TESTS, ...defaultHeavyExclude],
            },
          },
          {
            extends: true,
            test: {
              name: 'vm-fast',
              environment: 'node',
              pool: 'vmThreads',
              vmMemoryLimit: '512MiB',
              setupFiles: ['./test/setup.ts'],
              sequence: { groupOrder: 1 },
              include: VM_FAST_TESTS,
            },
          },
          {
            extends: true,
            test: {
              name: 'unit',
              environment: 'node',
              pool: 'vmThreads',
              vmMemoryLimit: '512MiB',
              setupFiles: [],
              sequence: { groupOrder: 2 },
              include: UNIT_TESTS,
            },
          },
        ],
  },
});
