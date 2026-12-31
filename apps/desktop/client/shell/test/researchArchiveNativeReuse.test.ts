import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  arcRegistrySchema,
  estimateTextTokens,
  type ModelRef,
  type NativeReadContext,
  type PiNativeChildInput,
  type PiNativeOperationRef,
  type PiNativeToolCall,
  type ResearchBrief,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import { researchArchiveDependencySchema } from '@closure/shared-contracts/server';

const physicalTarget = vi.hoisted(() => ({
  protocol: 'openai-compatible' as 'openai-compatible' | 'anthropic-compatible',
  baseUrl: 'https://physical.invalid/v1',
  defaultTemperature: undefined as number | undefined,
  extraBody: undefined as Record<string, unknown> | undefined,
}));
const fixtureHome = vi.hoisted(() => ({ owned: undefined as string | undefined }));
const productionFixture = vi.hoisted(() => ({ active: false }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const fs = await import('node:fs'),
    paths = await import('node:path');
  const home =
    process.env.ACQ5_NATIVE_FIXTURE_MODE === undefined
      ? (fixtureHome.owned = fs.mkdtempSync(
          paths.join(fs.realpathSync.native(actual.tmpdir()), 'acq5-home-'),
        ))
      : process.env.ACQ5_NATIVE_FIXTURE_HOME;
  if (!home) throw new Error('explicit retained fixture home required');
  const owned = { ...actual, homedir: () => home };
  return { ...owned, default: owned };
});
// External inputs select only explicit retained producers/consumers. Ordinary A
// always uses the file-owned disposable home and a newly allocated project.
// A retained file invocation runs only its single explicitly selected scenario.
const retainedScenarioSchema = z.enum([
  'full-writer',
  'domain-parse-retry',
  'domain-verdict-retry',
  'domain-followup',
  'production-initial',
  'production-parse-retry',
  'production-verdict-retry',
  'production-followup',
  'production-narrative-query',
  'untracked',
  'legacy-scan',
  'default-ammo',
  'prepared-input',
  'selective-mention',
  'projected-scan',
  'domain-source-parse-retry',
  'domain-source-followup',
]);
type RetainedScenario = z.infer<typeof retainedScenarioSchema>;
const retainedFixture =
  process.env.ACQ5_NATIVE_FIXTURE_MODE === undefined
    ? undefined
    : z
        .object({
          mode: z.enum(['produce', 'consume']),
          kind: z.enum(['projected', 'legacy']),
          scenario: retainedScenarioSchema,
          home: z.string().min(1),
          project: z.string().min(1),
        })
        .parse({
          mode: process.env.ACQ5_NATIVE_FIXTURE_MODE,
          kind: process.env.ACQ5_NATIVE_FIXTURE_KIND,
          scenario: process.env.ACQ5_NATIVE_FIXTURE_SCENARIO,
          home: process.env.ACQ5_NATIVE_FIXTURE_HOME,
          project: process.env.ACQ5_NATIVE_FIXTURE_PROJECT,
        });
const retainedCase = (
  mode: 'produce' | 'consume',
  kind: 'projected' | 'legacy',
  scenario: RetainedScenario,
) =>
  it.skipIf(
    retainedFixture?.mode !== mode ||
      retainedFixture.kind !== kind ||
      retainedFixture.scenario !== scenario,
  );
const ordinaryCase = it.skipIf(retainedFixture !== undefined);
const legacyCase = retainedCase('consume', 'legacy', 'legacy-scan');
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA || fixtureHome.owned || tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  shell: {},
  dialog: {},
  nativeImage: {},
}));
vi.mock('../main/ipc/gitIpc', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async () => ({ oid: '1'.repeat(40) }),
}));
vi.mock('../main/db/chapterChunkIndexer', async (original) => ({
  ...(await original<typeof import('../main/db/chapterChunkIndexer')>()),
  rebuildChapterChunks: async () => ({}),
}));
// Same accepted-source predecessor as the existing native mention integration fixture.
// The actual native generation, acceptance writer, occurrence and mention producer remain real.
vi.mock('../../../agent/src/nodes/chapter-chain', async (original) => {
  const module = await original<typeof import('../../../agent/src/nodes/chapter-chain')>();
  const mockLoops = [{ from: 'draft-writer-agent', through: 'route-agent', cap: 0 }] as const;
  const mockCreateChapterChainNodes = (
    ...args: Parameters<typeof module.createChapterChainNodes>
  ): import('../../../agent/src/contracts/run').ChainNodeDef[] => {
    if (productionFixture.active) {
      const writer = module
        .createChapterChainNodes(...args)
        .find((node) => node.id === 'draft-writer-agent');
      if (!writer) throw new Error('installed writer missing');
      return [
        { id: writer.id, node: writer.node, checkpointStage: writer.checkpointStage },
        {
          id: 'route-agent',
          checkpointStage: 'final',
          node: {
            contract: null,
            run: async () => ({
              stateKey: 'route_decision',
              artifact: {
                decision: 'accept_as_truth',
                reason: 'Bounded production writer fixture',
              },
            }),
          },
        },
      ];
    }
    return [
      {
        id: 'draft-writer-agent',
        checkpointStage: 'draft',
        node: {
          contract: null,
          run: async () => {
            const result = await args[0](
              [
                {
                  id: 'accepted-source',
                  role: 'user',
                  content: 'Produce actual accepted source',
                  createdAt: Date.now(),
                },
              ],
              'Accepted-source fixture',
              [],
              new AbortController().signal,
              {
                taskType: 'writer-draft',
                invocation: {
                  key: 'node:draft-writer-agent:draft-writer-agent:revision:0',
                  attempt: 1,
                },
              },
            );
            return {
              stateKey: 'draft.initial',
              artifact: { text: result.content, wordCount: result.content.length },
            };
          },
        },
      },
      {
        id: 'route-agent',
        checkpointStage: 'final',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'route_decision',
            artifact: { decision: 'accept_as_truth', reason: 'Actual accepted-source fixture' },
          }),
        },
      },
      {
        id: 'scene-fixture',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'scene_graph',
            artifact: {
              nodes: [{ id: 'source-scene', episodeId: 'target', assetRefs: ['hero'] }],
              edges: [],
              lines: [],
            },
          }),
        },
      },
      {
        id: 'world-merge-node',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'world_state.events',
            artifact: { writes: [], totalPatches: 0, totalSubjects: 0, writeErrors: [] },
          }),
        },
      },
      ...module
        .createChapterChainNodes(...args)
        .filter((node) => node.id === 'mention-ledger-node'),
    ];
  };
  return {
    ...module,
    CHAPTER_CHAIN_LOOPS: mockLoops,
    createChapterChainNodes: mockCreateChapterChainNodes,
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof module.createStandardChapterChainNodes>
    ) => {
      const base = module.createStandardChapterChainNodes(...args);
      return {
        ...base,
        chain: mockCreateChapterChainNodes(...args),
        loops: mockLoops,
      };
    },
  };
});
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./piDurable/fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      ...physicalTarget,
      apiKey: 'offline',
      capability: 'text',
      limits: { contextWindow: 32768, maxOutputTokens: 4096 },
    }),
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    handleGenerateText: () => Promise.reject(new Error('unexpected provider')),
    handleGenerateTextStream: () => Promise.reject(new Error('unexpected provider')),
  })),
);

import {
  setTaskSlotResolver,
  registerBuiltinTools,
  createWorkflowRuntime,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { projectToolSpecForNative } from '../../../agent/src/runtime/workflow';
import { __clearGatewayServicesForTest } from '../../../agent/src/gateway/seam';
import { setExecuteToolFn } from '../../../agent/src/tool/remote';
import { executeChainToolCall } from '../../../agent/src/gateway';
import { closeDb as closeAgentDb } from '../../../agent/src/agent/persistence';
import { flushSessionTranscript } from '../../../agent/src/agent/session';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { registry } from '../../../agent/src/tool/registry';
import { toolInputJsonSchema } from '../../../agent/src/tool/jsonSchema';
import {
  buildAmmoText,
  fetchAmmoViaTools,
  createResearchVerifier,
  VERIFIER_TOOL_IDS,
} from '../../../agent/src/nodes/research-verifier';
import {
  createWriterNode,
  WRITER_READONLY_TOOL_IDS,
  archiveDirName,
  type ArchivedResearchBrief,
} from '../../../agent/src/nodes/writer-node';
import type { CreateNativeAgentLoopSession } from '../../../agent/src/nodes/native-agent-loop';
import type { RunSnapshot } from '../../../agent/src/contracts/run';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { queryArcHandler } from '../main/ipc/toolHandlers/arcLedgerHandlers';
import {
  captureNativeAuthorOperation,
  captureNativeOperation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  captureNativeManualChapterAction,
  manualChapterOperation,
} from '../main/runtime/piDurable/nativeManualChapterAction';
import * as dialoguePorts from '@closure/shell-core/core/nativeDialoguePorts';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../main/fs/sourceObserver';
import {
  qualifyMentionEpisode,
  assertMentionSnapshotCurrent,
} from '../main/db/mentionSourceQualification';
import { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import { NativeResearchManifestCapture } from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';
import { readMentionBasisJson } from '@closure/storage-engine/db/mentionLedgerRepository';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import {
  readNativeChapterProjectDocument,
  readNativeChapterWorldSource,
  createNativeChapterSourceValidator,
} from '../main/runtime/nativeChapterSourceReceipt';
import {
  createNativeChapterOperation,
  runWithNativeChapterOperation,
} from '../../../agent/src/nodes/native-chapter-operation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';

// Reuse the released real local-writer/SQLite fixture. No accepted rows or grants are inserted.
type Native = ReturnType<typeof createNativeChapterOperation>;
type Source = NonNullable<Awaited<ReturnType<Native['captureResearchArchiveSource']>>>;
const verifyInput = {
  episodeId: 'target',
  chapterBrief: {},
  sceneGraph: { nodes: [], edges: [] },
  episodeOutlines: [],
};
const hosts: ClosureDialogueHost[] = [],
  roots: { path: string; owned: boolean }[] = [],
  transcripts: string[] = [];
let restoreRegistry: import('@closure/shared-contracts').NativeDialoguePorts | undefined;
let restoreBookendPort: (() => void) | undefined;
const removeOwnedTemp = (target: string, prefix: string, label: string) => {
  const owned = path.resolve(target);
  const tempRoot = path.resolve(realpathSync.native(tmpdir()));
  if (path.dirname(owned) !== tempRoot || !path.basename(owned).startsWith(prefix))
    throw new Error(`fixture ${label} outside owned temp`);
  rmSync(owned, { recursive: true, force: true });
};
afterEach(async () => {
  physicalTarget.protocol = 'openai-compatible';
  physicalTarget.baseUrl = 'https://physical.invalid/v1';
  physicalTarget.defaultTemperature = undefined;
  physicalTarget.extraBody = undefined;
  setExecuteToolFn(undefined);
  __clearGatewayServicesForTest();
  setTaskSlotResolver(undefined);
  registry.__clearForTest();
  while (transcripts.length) await flushSessionTranscript(transcripts.pop()!);
  while (hosts.length) await hosts.pop()!.close();
  restoreBookendPort?.();
  restoreBookendPort = undefined;
  if (restoreRegistry) {
    Object.assign(nativeDialoguePorts, restoreRegistry);
    restoreRegistry = undefined;
  }
  vi.restoreAllMocks();
  closeDb();
  while (roots.length) {
    const root = roots.pop()!;
    closeAgentDb(root.path);
    revokePath(root.path);
    if (root.owned) removeOwnedTemp(root.path, 'manifest-host-', 'project');
  }
});
afterAll(() => {
  closeDb();
  if (fixtureHome.owned) removeOwnedTemp(fixtureHome.owned, 'acq5-home-', 'home');
});
const model = { keyId: 'owned', modelId: 'bounded' };
const brief: ResearchBrief = {
  plan: 'Actual native host research',
  entries: [],
  issues: [],
  execution_plan: [],
  deviations: [],
};
const verdict: VerificationVerdict = {
  checklist: {
    entities_checked: true,
    sources_grounded: true,
    gaps_cleared: true,
    contradictions_zero: true,
  },
  pass: true,
  gaps: [],
  suggestions: [],
  archive_issues: [],
};
const occurrence = (call: PiNativeToolCall) => ({
  kind: 'live-tool' as const,
  sourceMessageId: call.sourceMessageId,
  callIndex: call.callIndex,
  callId: call.callId,
  toolName: call.toolName,
});
const describe = (error: unknown): string =>
  error instanceof Error
    ? error.message + (error.cause === undefined ? '' : ' <- ' + describe(error.cause))
    : String(error);
const queryParameters = z.object({});
const researchInput = {
  systemPrompt: 'Actual manifest phase',
  userContent: 'Produce actual brief',
  tools: [
    {
      id: 'query_arc',
      description: 'Actual qualified arc read',
      parameters: queryParameters,
      execute: async () => ({ title: 'query_arc', output: '' }),
    },
  ],
};

async function fixture(
  physical = true,
  fullWriter = false,
  acceptedSource = false,
  reopen = false,
  retain?: RetainedScenario,
  graphRead = false,
) {
  const graphDeliveryErrors: string[] = [],
    graphChildResults: string[] = [];
  const graphResults: Record<string, import('../main/ipc/toolHandlers/types').ToolExecuteResponse> =
    {};
  let productionScenario:
    | 'initial'
    | 'parse-retry'
    | 'verdict-retry'
    | 'followup'
    | 'untracked'
    | 'narrative-query'
    | 'derived-graph'
    | undefined;
  let productionReuse = false,
    productionIndex = 0;
  let nativeScenario: typeof productionScenario | 'budget';
  let nativeIndex = 0;
  let nativeQueryParams: Record<string, unknown> = { view: 'ledger' };
  const actualQueryResults: import('../main/ipc/toolHandlers/types').ToolExecuteResponse[] = [];
  let productionSnapshot: RunSnapshot | undefined;
  const selected = reopen || retain ? retainedFixture : undefined;
  if (reopen && selected?.mode !== 'consume')
    throw new Error('explicit retained consumer required');
  if (
    retain &&
    (selected?.mode !== 'produce' || selected.kind !== 'projected' || selected.scenario !== retain)
  )
    throw new Error('explicit typed retained producer required');
  if (selected?.mode === 'produce' && (existsSync(selected.project) || existsSync(selected.home)))
    throw new Error(
      'retained producer requires absent project and home; existing input is never overwritten',
    );
  const retainedPath = selected?.project;
  const projectPath =
    retainedPath ?? mkdtempSync(path.join(realpathSync.native(tmpdir()), 'manifest-host-'));
  if (retainedPath && !reopen) mkdirSync(projectPath, { recursive: true });
  roots.push({ path: projectPath, owned: selected === undefined });
  allowPath(projectPath);
  const doc = reopen
    ? loadProject(projectPath)
    : createEmptyProjectDocument('Actual manifest host', 'novel');
  if (!doc) throw new Error('actual retained project missing');
  if (!reopen)
    doc.episode_outlines = [
      { id: 'target', index: 0, title: 'Target' },
    ] as typeof doc.episode_outlines;
  if (acceptedSource && !reopen)
    Object.assign(doc, {
      creative_brief: {
        rawRequirement: 'Hero returns home to face the town watch',
        genre: 'fantasy',
        tone: 'tense',
        theme: 'return',
      },
      outline_v2: {
        central_conflict: 'Hero confronts the town watch on return',
        main_goal: 'Survive the night and reach the harbor',
        phases: [{ id: 'phase-1', title: 'Act 1', goal: 'Cross the bridge into town', order: 0 }],
      },
      asset_cards: [{ id: 'hero', type: 'character', name: 'Hero', tier: 'core' }],
      scene_graph: {
        nodes: [
          {
            id: 's1',
            episodeId: 'target',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
          },
        ],
        edges: [],
        lines: [],
      },
      episode_outlines: [
        {
          id: 'target',
          index: 0,
          title: 'Target',
          chapterId: 'one',
          core_event: 'Hero walks home and greets the town',
          summary: 'Hero arrives at dusk and meets the town watch.',
          phase_ref: 'phase-1',
        },
      ],
      novel: {
        chapters: [
          {
            id: 'one',
            title: 'Before',
            sort_order: 0,
            status: 'draft',
            sections: [{ id: 'part', sort_order: 0, content_file: 'chapters/one.md' }],
          },
        ],
      },
    });
  if (!reopen) {
    saveProject(projectPath, doc);
    mkdirSync(path.join(projectPath, 'chapters'));
  }
  if (acceptedSource && !reopen) {
    writeFileSync(path.join(projectPath, 'chapters/one.md'), 'Old source');
    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'settings/writing-rules.json'),
      JSON.stringify({ version: 1, rules: [], styleConfirmed: true }),
    );
    writeFileSync(
      path.join(projectPath, 'settings/writing-style.md'),
      '# Writing Style\n\nConcise grounded fantasy prose.\n',
    );
  }
  const existing = reopen ? getProject(path.resolve(projectPath)) : undefined;
  if (reopen && !existing) throw new Error('actual retained registration missing');
  const registered = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
    ...(existing ? { projectId: existing.projectId } : {}),
  });
  setTaskSlotResolver(() => ({ ...model, thinking: 'off' }));
  registry.__clearForTest();
  if (acceptedSource) registerBuiltinTools();
  const tools = ['ask_author', 'write_chapter'].map((id) => ({
    id,
    description: id,
    parametersJson: { type: 'object' },
  }));
  const queryTool = {
    id: 'query_arc',
    description: 'Actual qualified arc read',
    parametersJson: toolInputJsonSchema(queryParameters),
  };
  const fullReadonlyIds = Array.from(new Set([...WRITER_READONLY_TOOL_IDS, ...VERIFIER_TOOL_IDS]));
  const readonlySpecs = fullWriter
    ? fullReadonlyIds.map((id) => {
        const tool = acceptedSource ? registry.get(id) : undefined;
        return projectToolSpecForNative(
          tool ?? {
            id,
            description: id,
            parameters: queryParameters,
            execute: async () => ({ title: id, output: '' }),
          },
        );
      })
    : [queryTool];
  const choices = [
    {
      episodeId: 'target',
      selection: graphRead
        ? {
            version: 1 as const,
            hBoundary: 'target-chapter' as const,
            pov: 'reader' as const,
            storyTime: 0,
          }
        : {
            version: 1 as const,
            hBoundary: 'whole-book-author-plan' as const,
            pov: 'author' as const,
            ...(acceptedSource ? { storyTime: 0 } : {}),
          },
    },
  ];
  const question = { question: 'Choose exact research scope', readContextChoices: choices };
  let phase:
      | 'parent'
      | 'local'
      | 'research'
      | 'verify'
      | 'draft'
      | 'declaration'
      | 'accepted-source' = 'parent',
    parentStep = 0,
    childStep = 0,
    query = false,
    sequence = 0;
  const deliveries = { research: 0, verify: 0, draft: 0, declaration: 0 };
  let afterModelPreparation: (() => void) | undefined,
    archiveSourceCheck: (() => Promise<void>) | undefined;
  let wireCount = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      if (phase === 'accepted-source') {
        const systemText = call.payload.request.messages
          .filter((m) => m.role === 'system')
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join('\n');
        const promptText = call.payload.request.messages
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join('\n');
        if (
          systemText.includes('VERIFICATION_VERDICT_READY') ||
          systemText.includes('entities_checked') ||
          promptText.includes('VERIFICATION_VERDICT_READY')
        ) {
          return {
            model: model.modelId,
            text: JSON.stringify(verdict) + '\n<VERIFICATION_VERDICT_READY>',
            finishReason: 'stop',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          };
        }
        if (
          systemText.includes('CAST_DECLARATION_READY') ||
          promptText.includes('CAST_DECLARATION_READY')
        ) {
          return {
            model: model.modelId,
            text:
              JSON.stringify({
                synopsis: 'Hero walks home and greets the town.',
                present: [],
                mentioned: [],
              }) + '\n<CAST_DECLARATION_READY>',
            finishReason: 'stop',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          };
        }
        if (systemText.includes('DRAFT_READY') || promptText.includes('DRAFT_READY')) {
          return {
            model: model.modelId,
            text:
              JSON.stringify({
                title: 'Target',
                text: 'Hero walks home. Hero greets the town.',
                wordCount: 7,
                chapterId: 'one',
              }) + '\n<DRAFT_READY>',
            finishReason: 'stop',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          };
        }
        if (
          systemText.includes('RESEARCH_BRIEF_READY') ||
          promptText.includes('RESEARCH_BRIEF_READY')
        ) {
          return {
            model: model.modelId,
            text: JSON.stringify(brief) + '\n<RESEARCH_BRIEF_READY>',
            finishReason: 'stop',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          };
        }
        if (systemText.includes('路由判决') || promptText.includes('accept_as_truth')) {
          return {
            model: model.modelId,
            text: JSON.stringify({ decision: 'accept_as_truth', reason: 'Draft matches brief' }),
            finishReason: 'stop',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          };
        }
        if (
          systemText.includes('brief-reviewer') ||
          systemText.includes('规划审核') ||
          promptText.includes('brief-reviewer') ||
          promptText.includes('规划审核') ||
          promptText.includes('"verdict"')
        ) {
          return {
            model: model.modelId,
            text: JSON.stringify({ verdict: 'pass', summary: 'Brief verified', findings: [] }),
            finishReason: 'stop',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          };
        }
        if (systemText.includes('你是导演')) {
          return {
            model: model.modelId,
            text: JSON.stringify({ infoRelease: [], emotion: { points: [] }, atomicEdits: null }),
            finishReason: 'stop',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          };
        }
        return {
          model: model.modelId,
          text: 'Hero walks home. Hero greets the town.',
          finishReason: 'stop',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        };
      }
      const tool = phase === 'parent' && parentStep++ < 2;
      const childQuery = phase === 'research' && query && childStep++ === 0;
      if (phase in deliveries) deliveries[phase as keyof typeof deliveries]++;
      const scenario = productionScenario ?? nativeScenario,
        index = productionScenario ? productionIndex - 1 : nativeIndex;
      const retryInvalid =
        (scenario === 'parse-retry' && index === 1) ||
        (scenario === 'verdict-retry' && index === 2);
      const gaps = scenario === 'followup' && index === 2;
      const childToolCalls = graphRead
        ? [
            {
              id: 'actual-query',
              name: 'inspect_world',
              arguments: JSON.stringify({ mode: 'cognition_graph', at: 0 }),
            },
            {
              id: 'actual-graph',
              name: 'recall_story',
              arguments: JSON.stringify({
                mode: 'relations',
                entryId: 'hero',
                depth: 2,
                budget: 8,
                totalTokens: 16384,
                outputReserve: 128,
              }),
            },
          ]
        : scenario
          ? [
              scenario === 'untracked'
                ? {
                    id: 'actual-query',
                    name: 'read_chapters',
                    arguments: JSON.stringify({ mode: 'full_text', chapterId: 'one' }),
                  }
                : scenario === 'budget'
                  ? {
                      id: 'actual-query',
                      name: 'recall_story',
                      arguments: JSON.stringify({
                        mode: 'search',
                        query: String(nativeQueryParams.query ?? 'No matching source'),
                        ...(typeof nativeQueryParams.total_tokens === 'number'
                          ? { totalTokens: nativeQueryParams.total_tokens }
                          : {}),
                        ...(typeof nativeQueryParams.output_reserve === 'number'
                          ? { outputReserve: nativeQueryParams.output_reserve }
                          : {}),
                      }),
                    }
                  : productionScenario && scenario !== 'narrative-query'
                    ? {
                        id: 'actual-query',
                        name: 'search_craft',
                        arguments: JSON.stringify({ mode: 'craft', query: 'No matching craft' }),
                      }
                    : {
                        id: 'actual-query',
                        name: 'recall_story',
                        arguments: JSON.stringify({
                          mode: 'mentions',
                          mentionsView: String(nativeQueryParams.view ?? 'ledger'),
                        }),
                      },
            ]
          : [{ id: 'actual-query', name: 'query_arc', arguments: '{}' }];
      const response: import('@closure/shared-contracts').TextGenerationResponse = {
        model: model.modelId,
        text:
          tool || childQuery
            ? ''
            : retryInvalid
              ? 'not JSON'
              : phase === 'research'
                ? JSON.stringify(
                    scenario === 'followup' && index >= 3
                      ? { ...brief, plan: 'Actual follow-up after the native verifier gap' }
                      : brief,
                  ) + '\n<RESEARCH_BRIEF_READY>'
                : phase === 'verify'
                  ? JSON.stringify(
                      gaps
                        ? {
                            ...verdict,
                            pass: false,
                            checklist: { ...verdict.checklist, gaps_cleared: false },
                            gaps: [
                              {
                                desc: 'Check the actual source again',
                                source_hint: 'Actual ledger',
                              },
                            ],
                          }
                        : verdict,
                    ) + '\n<VERIFICATION_VERDICT_READY>'
                  : phase === 'draft'
                    ? JSON.stringify({
                        title: 'Actual draft',
                        text: 'Actual current draft.',
                        wordCount: 4,
                        chapterId: 'target',
                      }) + '\n<DRAFT_READY>'
                    : phase === 'declaration'
                      ? JSON.stringify({
                          synopsis: 'Current declaration',
                          present: [],
                          mentioned: [],
                        }) + '\n<CAST_DECLARATION_READY>'
                      : 'Actual writer completed',
        finishReason: tool || childQuery ? 'tool_use' : 'stop',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        ...(tool
          ? {
              toolCalls: [
                {
                  id: parentStep === 1 ? 'ask' : 'write',
                  name: parentStep === 1 ? 'ask_author' : 'write_chapter',
                  arguments: JSON.stringify(parentStep === 1 ? question : { episodeId: 'target' }),
                },
              ],
            }
          : childQuery
            ? { toolCalls: childToolCalls }
            : {}),
      };
      if (!physical || phase === 'parent' || phase === 'local') return response;
      return generatePiTextAttempt(
        {
          ...call.payload.ref,
          ...physicalTarget,
          apiKey: 'offline',
          capability: 'text',
          limits: { contextWindow: 32768, maxOutputTokens: 4096 },
        },
        call.payload.request,
        {
          native: call.native,
          signal: call.signal,
          responseMode: call.responseMode,
          fetch: async (_input, init) => {
            wireCount++;
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            const message = {
              role: 'assistant',
              content: response.text,
              ...(response.toolCalls
                ? {
                    tool_calls: response.toolCalls.map((c) => ({
                      id: c.id,
                      type: 'function',
                      function: { name: c.name, arguments: c.arguments },
                    })),
                  }
                : {}),
            };
            const finish = response.toolCalls ? 'tool_calls' : 'stop';
            const usage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 };
            if (body.stream) {
              const chunks = [
                {
                  id: 'offline',
                  object: 'chat.completion.chunk',
                  model: call.payload.ref.modelId,
                  choices: [{ index: 0, delta: message, finish_reason: null }],
                },
                {
                  id: 'offline',
                  object: 'chat.completion.chunk',
                  model: call.payload.ref.modelId,
                  choices: [{ index: 0, delta: {}, finish_reason: finish }],
                  usage,
                },
              ];
              return new Response(
                chunks.map((c) => 'data: ' + JSON.stringify(c) + '\n\n').join('') +
                  'data: [DONE]\n\n',
                { headers: { 'content-type': 'text/event-stream' } },
              );
            }
            return Response.json({
              id: 'offline',
              object: 'chat.completion',
              model: call.payload.ref.modelId,
              choices: [{ index: 0, message, finish_reason: finish }],
              usage,
            });
          },
        },
        call.onDelta,
      );
    },
  });
  for (const selected of [model, { keyId: 'default', modelId: 'default' }])
    gateway.setModelHardLimits(selected.keyId, selected.modelId, {
      version: 1,
      provenance: 'manifest-host-native-fixture',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
  const identity = () => {
    const value = resolveProjectWorkIdentity(projectPath);
    if (!value.ok) throw new Error(value.errorKind);
    return value.identity;
  };
  let activeReadOriginal: PiNativeOperationRef | undefined,
    activeChildOriginal: PiNativeOperationRef | undefined;
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    ...(acceptedSource
      ? {
          workbenchSources: sourceLifecycleReadPort,
          resolveWorkIdentity: identity,
          resolveWorkbenchIdentity: identity,
        }
      : {}),
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  hosts.push(host);
  const actualRegistry = await import('../main/runtime/piDurable/dialogueHostRegistry');
  const captureBookend = async (
    input: Parameters<typeof actualRegistry.captureNativeOriginalRequestBookendForProject>[0],
  ) => {
    if (input.projectPath !== projectPath) throw new Error('owned host work mismatch');
    return host.captureOriginalRequestBookend(input);
  };
  vi.spyOn(actualRegistry, 'captureNativeOriginalRequestBookendForProject').mockImplementation(
    captureBookend,
  );
  const key = 'captureNativeOriginalRequestBookendForProject' as const;
  const prev = dialoguePorts.getNativeDialoguePorts()[key];
  restoreBookendPort ??= () => {
    dialoguePorts.registerNativeDialoguePorts({ [key]: prev });
  };
  dialoguePorts.registerNativeDialoguePorts({ [key]: captureBookend as never });
  if (acceptedSource) {
    restoreRegistry = { ...nativeDialoguePorts };
    const ports = {
      ...host.ports,
      createNativeChapterSourceValidator: (
        input: Parameters<NonNullable<typeof host.ports.createNativeChapterSourceValidator>>[0],
      ) =>
        createNativeChapterSourceValidator({
          ...input,
          readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
          readReceipts: host.ports.readNativeOperationSourceReceipts!,
        }),
    };
    Object.assign(nativeDialoguePorts, ports);
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    setExecuteToolFn(async (toolId, params, ctx) => {
      if (
        activeReadOriginal &&
        [
          'query_craft',
          'query_mentions',
          'query_chapter_summary',
          'query_world_slice',
          'query_arc',
          'query_relations',
          'query_cognition_graph',
        ].includes(toolId)
      ) {
        const occTool = ctx.nativeTurnReference?.toolOccurrence?.toolName;
        const isChildTool =
          occTool === toolId ||
          (occTool !== undefined &&
            [
              'inspect_world',
              'recall_story',
              'read_chapters',
              'search_craft',
              'inspect_plot',
              'inspect_atlas',
            ].includes(occTool));
        const expected = isChildTool ? activeChildOriginal : activeReadOriginal;
        if (!expected) throw new Error('actual read producer original missing');
        expect(ctx.projectDir).toBe(expected.projectPath);
        expect(ctx.nativeTurnReference).toMatchObject({
          sessionId: expected.sessionId,
          originalRequestId: expected.originalRequestId,
        });
      }
      const result = await handleToolExecute({
        toolId,
        params: z.record(z.string(), z.unknown()).parse(params),
        ...ctx,
      });
      if (graphRead && ['query_cognition_graph', 'query_relations'].includes(toolId)) {
        actualQueryResults.push(result);
        graphResults[toolId] = result;
        const ref = ctx.nativeTurnReference;
        if (!ref?.toolOccurrence || !activeChildOriginal)
          throw new Error('actual graph child reference missing');
        expect(ref).toMatchObject({
          sessionId: activeChildOriginal.sessionId,
          originalRequestId: activeChildOriginal.originalRequestId,
        });
      }
      return result;
    });
    if (!reopen) {
      const runtime = createWorkflowRuntime({
        nativeDialogue: ports,
        generate: async () => {
          throw new Error('unexpected direct generation');
        },
      });
      const candidates = runtime.captureChapterRoleToolCandidates('discussion', 'manual-chapter');
      const roles: Record<string, import('@closure/shared-contracts').PiNativeOperationRoleConfig> =
        {};
      for (const slot of [
        'writer-draft',
        'writer-selfcheck',
        'review-judge',
        'plan-review',
        'multi-review',
        'route-judge',
        'revision-guard',
        'extraction',
        'dispatch',
      ] as const)
        roles[slot] = {
          slot,
          toolCandidates: candidates[slot] ?? [],
          permissionMode: 'discussion',
          maxRounds: 30,
        };
      roles.director = {
        slot: 'dispatch',
        toolCandidates: candidates.director ?? [],
        permissionMode: 'discussion',
        maxRounds: 30,
      };
      roles['chain-mutation'] = {
        slot: 'writer-draft',
        toolCandidates: candidates['chain-mutation'] ?? [],
        permissionMode: 'discussion',
        maxRounds: 1,
      };
      const capture = captureNativeOperation(
        { projectPath, roles, runPlan: { planId: 'accepted-source' } },
        () => ({ ceilingTokens: 1000000 }),
      );
      const request = {
        projectPath,
        actionId: 'accepted-source',
        episodeId: 'target',
        chapterId: 'one',
        chapterBrief: { goal: 'Arrive', tone: 'tense' },
      };
      await captureNativeManualChapterAction(request, capture);
      const view = await host.ports.prepareNativeManualChapter!({ request, capture });
      const operation = manualChapterOperation(projectPath, request.actionId);
      transcripts.push(operation.sessionId);
      runtime.createSession({
        id: operation.sessionId,
        agentName: 'manual-chapter-author',
        projectPath,
        mode: 'discussion',
      });
      const taskId = operation.originalRequestId,
        questionId = 'actual-accepted-source';
      const prior = await host.ports.readNativeWorkbench!({
        projectPath,
        sessionId: operation.sessionId,
      });
      await host.ports.requestNativeWorkbenchExecution!({
        projectPath,
        sessionId: operation.sessionId,
        id: questionId,
        text: 'Generate and save this exact chapter',
        expectedRevision: prior?.revision ?? 0,
        scope: {
          taskId,
          goal: 'Produce accepted source for target',
          targets: [
            { domain: 'chapter', id: 'one' },
            { domain: 'derived', id: 'target' },
            { domain: 'field', id: 'story_decisions' },
          ],
          toolIds: ['accept_chapter_candidate', 'record_episode_mentions'],
          termination: { kind: 'task', taskId },
        },
      });
      const state = await host.ports.readNativeWorkbench!({
        projectPath,
        sessionId: operation.sessionId,
      });
      await host.ports.answerNativeWorkbenchExecution!({
        projectPath,
        sessionId: operation.sessionId,
        id: 'source-author-answer',
        questionId,
        allow: true,
        text: 'allow',
        scope: state!.question!.proposedScope,
        expectedRevision: state!.revision,
      });
      phase = 'accepted-source';
      const abort = new AbortController();
      const landed = await runtime.runManualChapter(view, abort.signal, () => {
        abort.signal.throwIfAborted();
        identity();
      });
      expect(landed.metadata).toMatchObject({ type: 'workbench-chapter-landed', applied: true });
      await host.ports.finishNativeManualChapter!({
        author: view.author,
        result: JSON.parse(JSON.stringify(landed)),
      });
      expect(
        await qualifyMentionEpisode(registered.projectId, projectPath, 'target', abort.signal),
      ).toMatchObject({ byteAssembly: 'current', nativeCompletion: 'confirmed' });
      phase = 'parent';
    }
  }
  const run = async (
    requestId: string,
    execute: (
      native: Native,
      context: NativeReadContext,
      child: (kind: 'research' | 'verify', reads?: boolean, prefix?: string) => Promise<void>,
      operation: PiNativeOperationRef,
      abort: AbortController,
      read: (
        params: Record<string, unknown>,
      ) => Promise<Awaited<ReturnType<typeof queryArcHandler>>>,
    ) => Promise<void>,
    expectedStatus: 'completed' | 'aborted' | 'error' = 'completed',
  ) => {
    phase = 'parent';
    parentStep = 0;
    const operation = { projectPath, sessionId: 'original', originalRequestId: requestId },
      abort = new AbortController();
    activeReadOriginal = operation;
    const captured = captureNativeAuthorOperation(
      {
        projectPath,
        permissionMode: 'discussion',
        tools,
        roleToolCandidates: { 'writer-selfcheck': readonlySpecs, 'writer-draft': readonlySpecs },
      },
      { planId: 'owned-' + requestId },
      () => ({ ceilingTokens: 1000000 }),
    );
    if (!captured) throw new Error('Actual original capture missing');
    captureNativeOrdinarySource(captured, projectPath);
    const errors: string[] = [];
    let executed = 0;
    const result = await host.ports.runNativeTurn(
      {
        ...operation,
        requestId,
        userContent: 'Perform actual writer research',
        permissionMode: 'discussion',
        modelRef: model,
        tools,
        operationCapture: captured,
        runPlan: { planId: 'owned-' + requestId },
        maxRounds: 4,
        abort: abort.signal,
        onEvent: () => {},
      },
      async (call) => {
        try {
          if (call.toolName === 'ask_author') {
            const published = await host.ports.publishNativeReadContextQuestion!({
              operation,
              toolOccurrence: occurrence(call),
              params: call.args,
              questionId: 'manifest-scope-' + requestId,
              choices,
            });
            const answer = {
              kind: 'candidate' as const,
              index: 0,
              text: published.candidates[0].headline,
            };
            await host.ports.answerNativeReadContextQuestion!({
              projectPath,
              sessionId: operation.sessionId,
              ref: published.ref,
              answer,
            });
            return { output: 'Exact author research scope', metadata: { authorAnswer: answer } };
          }
          const resolve = () =>
            host.ports.readNativeReadContext!({
              ...operation,
              source: 'ordinary',
              toolOccurrence: occurrence(call),
            });
          const selected = await resolve();
          if (selected.status !== 'qualified')
            throw new Error('genuine-context-' + selected.reason);
          const context = selected.context;
          if (productionScenario) {
            const sequence = productionReuse
              ? ['local', 'draft', 'declaration']
              : productionScenario === 'parse-retry'
                ? ['local', 'research', 'research', 'verify', 'draft', 'declaration']
                : productionScenario === 'verdict-retry'
                  ? ['local', 'research', 'verify', 'verify', 'draft', 'declaration']
                  : productionScenario === 'followup'
                    ? ['local', 'research', 'verify', 'research', 'verify', 'draft', 'declaration']
                    : ['local', 'research', 'verify', 'draft', 'declaration'];
            const ports = {
              ...host.ports,
              runNativeChild: async (
                input: PiNativeChildInput,
                execute: Parameters<typeof host.ports.runNativeChild>[1],
              ) => {
                phase = sequence[productionIndex++] as typeof phase;
                query = phase === 'research' && productionIndex === 2;
                childStep = 0;
                activeChildOriginal = {
                  projectPath: input.projectPath,
                  sessionId: input.childSessionId,
                  originalRequestId: input.requestId,
                };
                try {
                  const result = await host.ports.runNativeChild(input, execute);
                  if (graphRead && input.operation?.role === 'writer-selfcheck')
                    graphChildResults.push(result.status);
                  return result;
                } catch (error) {
                  if (graphRead) graphDeliveryErrors.push(describe(error));
                  throw error;
                } finally {
                  activeChildOriginal = undefined;
                }
              },
              createNativeChapterSourceValidator: (
                input: Parameters<
                  NonNullable<typeof host.ports.createNativeChapterSourceValidator>
                >[0],
              ) =>
                createNativeChapterSourceValidator({
                  ...input,
                  readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
                  readReceipts: host.ports.readNativeOperationSourceReceipts!,
                }),
            };
            const runtime = createWorkflowRuntime({
              nativeDialogue: ports,
              generate: async () => {
                throw new Error('production native fixture direct generation forbidden');
              },
            });
            runtime.createSession({
              id: operation.sessionId,
              agentName: 'leader',
              projectPath,
              mode: 'discussion',
            });
            transcripts.push(operation.sessionId);
            const current = loadProject(projectPath);
            if (!current) throw new Error('actual current input missing');
            const artifacts = {
              chapter_brief: { goal: 'Current target' },
              chapter_brief_input: { episodeId: 'target' },
              settings_context: 'Current settings',
              scene_graph: current.scene_graph,
              episode_outlines: current.episode_outlines,
            };
            const control = {
              original: { ...operation, toolOccurrence: occurrence(call) },
              abort: abort.signal,
              readContext: context,
              basis: {
                version: 1 as const,
                project: readNativeChapterProjectDocument(projectPath),
                style: { state: 'absent' as const },
                world: {
                  state: 'present' as const,
                  projectId: registered.projectId,
                  ...readNativeChapterWorldSource(registered.projectId),
                },
                priorChapters: [],
              },
            };
            // The ordinary write_chapter entry prepares and dispatches its real Director
            // before the chain; that completed child binds the local operation in artifacts.
            await runtime.prepareChapterOperation(operation.sessionId, artifacts, control);
            await runtime.runAgentWithExplicitSystem(
              operation.sessionId,
              'director-agent',
              {},
              { abort: abort.signal, allowedTools: [], maxRounds: 2 },
            );
            productionFixture.active = true;
            try {
              executed++;
              const summary = await runtime.runChapterChain(operation.sessionId, artifacts, {
                abort: abort.signal,
                nativeOperation: control,
                onAccept: (snap) => {
                  const draft = snap.artifacts['draft.initial'] as
                    | { title?: string; text?: string; wordCount?: number }
                    | undefined;
                  return draft?.text
                    ? {
                        chapterId: 'one',
                        runId: snap.runId,
                        candidate: {
                          title: draft.title ?? 'Actual draft',
                          content: draft.text,
                          wordCount: draft.wordCount ?? 4,
                        },
                      }
                    : undefined;
                },
              });
              productionSnapshot = runtime.getChainSnapshot(operation.sessionId) ?? undefined;
              expect(
                summary.status,
                JSON.stringify({ status: summary.status, errors: summary.errors }),
              ).toBe('completed');
              return { output: 'Actual installed writer completed' };
            } finally {
              productionFixture.active = false;
              phase = 'parent';
            }
          }
          const ports = {
            ...host.ports,
            ...(afterModelPreparation
              ? {
                  captureNativeResearchManifest: async (
                    input: Parameters<
                      NonNullable<typeof host.ports.captureNativeResearchManifest>
                    >[0],
                  ) => {
                    const actual = await host.ports.captureNativeResearchManifest!(input);
                    return {
                      ...actual,
                      prepareModelOperands: async (
                        tools: Parameters<typeof actual.prepareModelOperands>[0],
                      ) => {
                        const prepared = await actual.prepareModelOperands(tools);
                        afterModelPreparation?.();
                        return prepared;
                      },
                    };
                  },
                }
              : {}),
            createNativeChapterSourceValidator: (
              input: Parameters<
                NonNullable<typeof host.ports.createNativeChapterSourceValidator>
              >[0],
            ) =>
              createNativeChapterSourceValidator({
                ...input,
                readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
                readReceipts: host.ports.readNativeOperationSourceReceipts!,
              }),
          };
          const native = createNativeChapterOperation({
            ports,
            projectPath,
            parentSessionId: operation.sessionId,
            artifacts: {},
            resuming: false,
            control: {
              original: { ...operation, toolOccurrence: occurrence(call) },
              abort: abort.signal,
              readContext: context,
              ...(archiveSourceCheck ? { validateSource: archiveSourceCheck } : {}),
              basis: {
                version: 1,
                project: readNativeChapterProjectDocument(projectPath),
                style: { state: 'absent' },
                world: {
                  state: 'present',
                  projectId: registered.projectId,
                  ...readNativeChapterWorldSource(registered.projectId),
                },
                priorChapters: [],
              },
            },
          });
          phase = 'local';
          const director = await host.ports.runNativeChild(
            {
              projectPath,
              parentSessionId: operation.sessionId,
              childSessionId: 'local-' + requestId,
              requestId: 'local-request-' + requestId,
              role: 'director',
              systemPrompt: 'Actual chapter director',
              taskPrompt: 'Bind actual local chapter operation',
              tools: [],
              permissionMode: 'discussion',
              maxRounds: 2,
              abort: abort.signal,
              operation: await native.dispatchedChild('director', 'bind-' + requestId),
            },
            async () => {
              throw new Error('director must not execute a tool');
            },
          );
          phase = 'parent';
          expect(director, JSON.stringify(director)).toMatchObject({ status: 'completed' });
          const local = native.operation;
          if (!local) throw new Error('actual local binding missing');
          const validateReadContext = async () => {
            const current = await resolve();
            if (
              current.status !== 'qualified' ||
              current.context.contextSha256 !== context.contextSha256
            )
              throw new Error('actual-read-context-changed');
          };
          const actualRead = async (params: Record<string, unknown>) => {
            const actual = await queryArcHandler({
              projectDir: projectPath,
              sessionId: operation.sessionId,
              params,
              abort: abort.signal,
              readContext: context,
              validateReadContext,
            });
            if (!actual.metadata?.researchArchiveRead)
              throw new Error('actual-qualified-producer-missing:' + JSON.stringify(actual));
            return actual;
          };
          if (!acceptedSource) {
            registry.register({
              id: 'query_arc',
              description: queryTool.description,
              parameters: queryParameters,
              execute: (params) => actualRead(params),
            });
            for (const spec of fullWriter ? readonlySpecs : [])
              if (spec.id !== 'query_arc')
                registry.register({
                  id: spec.id,
                  description: spec.description,
                  parameters: queryParameters,
                  execute: async () => {
                    throw new Error('unexercised fixture tool: ' + spec.id);
                  },
                });
          }
          const child = async (kind: 'research' | 'verify', reads = false, prefix = '') => {
            phase = kind;
            query = reads;
            childStep = 0;
            sequence++;
            const input: PiNativeChildInput = {
              projectPath,
              parentSessionId: operation.sessionId,
              childSessionId: 'manifest-child-' + sequence,
              requestId: 'phase-' + sequence,
              role: 'writer-selfcheck',
              systemPrompt: 'Actual manifest phase',
              taskPrompt:
                kind === 'research' ? 'Produce actual brief' : prefix + 'Verify actual research',
              tools: [queryTool],
              permissionMode: 'discussion',
              maxRounds: 3,
              abort: abort.signal,
              operation: await native.dispatchedChild(
                'writer-selfcheck',
                'manifest-phase-' + sequence,
              ),
            };
            const result = await host.ports.runNativeChild(input, (childCall) =>
              actualRead(childCall.args as Record<string, unknown>),
            );
            phase = 'parent';
            expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
          };
          native.beginResearchArchiveCapture();
          executed++;
          await runWithNativeChapterOperation(native, () =>
            execute(native, context, child, local, abort, actualRead),
          );
          return { output: 'Actual research phase sealed' };
        } catch (error) {
          errors.push(describe(error));
          phase = 'parent';
          return { output: errors.at(-1)!, isError: true };
        }
      },
    );
    expect(errors, JSON.stringify({ errors, result })).toEqual([]);
    expect(result, JSON.stringify(result)).toMatchObject({ status: expectedStatus });
    expect(executed).toBe(1);
    return operation;
  };
  const loopFor =
    (native: Native, abort: AbortController): CreateNativeAgentLoopSession =>
    async ({ lane }) => {
      let seeded = false;
      let predecessor: { sessionId: string; requestId: string; role: string } | undefined;
      return {
        loop: (args) => async (input) => {
          phase =
            lane === 'verify'
              ? 'verify'
              : args.stopMarker === '<RESEARCH_BRIEF_READY>'
                ? 'research'
                : args.stopMarker === '<DRAFT_READY>'
                  ? 'draft'
                  : 'declaration';
          query = !!nativeScenario && phase === 'research' && nativeIndex === 0;
          childStep = 0;
          sequence++;
          if (nativeScenario) nativeIndex++;
          const userContent = seeded
            ? input.userPrompt
            : args.stablePrefix.map((m) => m.content).join('\n\n') + '\n\n' + input.userPrompt;
          seeded = true;
          const original = native.operation?.originalRequestId;
          if (!original) throw new Error('actual writer original missing');
          const currentRole = args.role ?? 'writer-selfcheck';
          const dispatched = await native.dispatchedChild(currentRole, 'writer-phase-' + sequence);
          const childSessionId = original + ':writer-child-' + sequence;
          const childRequestId = original + ':writer-phase-' + sequence;
          const continuation =
            predecessor && predecessor.role === currentRole
              ? { sessionId: predecessor.sessionId, requestId: predecessor.requestId }
              : undefined;
          const childTools = args.tools.map((tool) => projectToolSpecForNative(tool));
          const result = await host.ports.runNativeChild(
            {
              projectPath,
              parentSessionId: 'original',
              childSessionId,
              requestId: childRequestId,
              ...(continuation ? { contextContinuation: continuation } : {}),
              role: currentRole,
              systemPrompt: args.systemPrompt,
              taskPrompt: userContent,
              toolCandidates: readonlySpecs,
              tools: childTools,
              resolveTools: async () => childTools,
              permissionMode: 'discussion',
              maxRounds: args.budget,
              abort: abort.signal,
              operation: dispatched,
            },
            async (call) => {
              const ctx = native.readToolContext();
              const toolDef = registry.get(call.toolName);
              const parsedParams = z.record(z.string(), z.unknown()).parse(call.args);
              const response = toolDef
                ? await executeChainToolCall({
                    tool: toolDef,
                    toolId: call.toolName,
                    params: parsedParams,
                    ctx: { ...ctx, projectPath, sessionId: 'original' },
                  })
                : await handleToolExecute({
                    toolId: call.toolName,
                    params: parsedParams,
                    projectDir: projectPath,
                    ...ctx,
                  });
              actualQueryResults.push(response);
              return response;
            },
          );
          predecessor = { sessionId: childSessionId, requestId: childRequestId, role: currentRole };
          phase = 'parent';
          expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
          if (result.status !== 'completed') throw new Error('actual writer child failed');
          return {
            status: 'stopped',
            content: result.content,
            messages: [
              {
                id: 'native-result-' + sequence,
                role: 'assistant',
                content: result.content,
                createdAt: Date.now(),
              },
            ],
            rounds: 1,
          };
        },
      };
    };
  return {
    host,
    projectPath,
    run,
    loopFor,
    deliveries,
    get wireCount() {
      return wireCount;
    },
    get productionSnapshot() {
      return productionSnapshot;
    },
    runProduction: async (
      request: string,
      scenario: NonNullable<typeof productionScenario>,
      reuse = false,
    ) => {
      productionScenario = scenario;
      productionReuse = reuse;
      productionIndex = 0;
      try {
        return await run(request, async () => {});
      } finally {
        productionScenario = undefined;
      }
    },
    setNativeScenario(
      scenario: NonNullable<typeof nativeScenario>,
      params?: Record<string, unknown>,
    ) {
      nativeScenario = scenario;
      nativeIndex = 0;
      if (params) nativeQueryParams = params;
    },
    actualQueryResults,
    graphResults,
    graphDeliveryErrors,
    graphChildResults,
    onPrepared(fn: () => void) {
      afterModelPreparation = fn;
    },
    onSourceCheck(fn: () => Promise<void>) {
      archiveSourceCheck = fn;
    },
  };
}

async function sealResearch(
  native: Native,
  child: (kind: 'research' | 'verify', reads?: boolean, prefix?: string) => Promise<void>,
  reads: boolean,
): Promise<Source> {
  native.beginResearchArchiveResearch(verifyInput);
  await native.runResearchArchive(() => child('research', reads));
  await native.completeResearchArchiveResearch(brief);
  const source = await native.captureResearchArchiveSource(verifyInput);
  if (!source) throw new Error('real sealed source missing');
  return source;
}
ordinaryCase(
  'ACQ5 native archive read: completed A requalifies in distinct B; stripped descriptors and legacy locator refuse',
  async () => {
    const f = await fixture();
    let source!: Source;
    await f.run('A', async (native, _context, child) => {
      source = await sealResearch(native, child, true);
    });
    expect(source.dependencies).toHaveLength(1);
    // Actual unqueried author source; it is absent from the native model/query inputs.
    writeFileSync(path.join(f.projectPath, 'notes.md'), 'Unrelated author note');
    await f.run('B', async (native, context, _child, operation, _abort, read) => {
      expect(operation.originalRequestId).not.toBe(source.operation.originalRequestId);
      const proof = await native.qualifyResearchArchiveSource(
        source,
        (_tool, params) => read(z.record(z.string(), z.unknown()).parse(params)),
        verifyInput,
        researchInput,
      );
      expect(proof.brief).toEqual(brief);
      expect(proof.disposition).toEqual({ coverage: 'research-only' });
      expect(proof.context.contextSha256).not.toBe(context.contextSha256);
      proof.assertCurrent();
      native.beginResearchArchiveCapture();
      const stripped = structuredClone(source);
      stripped.dependencies = [];
      await expect(
        native.qualifyResearchArchiveSource(
          stripped,
          (_tool, params) => read(z.record(z.string(), z.unknown()).parse(params)),
          verifyInput,
          researchInput,
        ),
      ).rejects.toThrow('research-archive-native-dependencies-mismatch');
      native.beginResearchArchiveCapture();
      const legacy = { ...source, manifest: undefined };
      await expect(
        native.qualifyResearchArchiveSource(
          legacy,
          (_tool, params) => read(z.record(z.string(), z.unknown()).parse(params)),
          verifyInput,
          researchInput,
        ),
      ).rejects.toThrow('research-archive-native-manifest-unavailable');
    });
  },
  30000,
);
ordinaryCase(
  'ACQ5 native archive read: genuine zero research resumes in B; actual incomplete default ammo cannot grant verification',
  async () => {
    const f = await fixture();
    let source!: Source;
    await f.run('A', async (native, _context, child) => {
      source = await sealResearch(native, child, false);
    });
    expect(source.dependencies).toEqual([]);
    expect(source.disposition).toEqual({ coverage: 'research-only' });
    await f.run('B', async (native, _context, child, operation, _abort, read) => {
      const proof = await native.qualifyResearchArchiveSource(
        source,
        (_tool, params) => read(z.record(z.string(), z.unknown()).parse(params)),
        verifyInput,
        researchInput,
      );
      expect(proof.disposition).toEqual({ coverage: 'research-only' });
      await native.resumeResearchArchive(proof);
      const input = { ...verifyInput, brief: proof.brief };
      native.beginResearchArchiveVerification(input);
      await native.runResearchArchive(async () => {
        const ammo = await fetchAmmoViaTools(f.projectPath, input);
        expect(ammo.degradedReasons.length).toBeGreaterThan(0);
        const prefix = [{ content: buildAmmoText(ammo) }];
        native.bindResearchArchivePreparedPrefix(ammo, prefix);
        await child('verify', false, prefix[0].content + '\n\n');
        await native.completeResearchArchiveVerification({ kind: 'pass', verdict });
      });
      const next = await native.captureResearchArchiveSource(verifyInput);
      expect(native.operation).toEqual(operation);
      expect(next?.operation).toEqual(source.operation);
      expect(next?.disposition).toEqual({ coverage: 'research-only' });
      expect(next?.dependencies).toEqual([]);
    });
  },
  30000,
);

ordinaryCase(
  'ACQ5 native archive negative: new matching author arc record invalidates the actual empty query selection',
  async () => {
    const f = await fixture();
    let source!: Source;
    await f.run('A', async (native, _context, child) => {
      source = await sealResearch(native, child, true);
    });
    const doc = loadProject(f.projectPath);
    if (!doc) throw new Error('actual project missing');
    doc.arc_registry = arcRegistrySchema.parse({
      version: 1,
      updatedBy: 'user',
      beats: [
        {
          id: 'new-author-beat',
          episodeId: 'target',
          episodeIndex: 0,
          arcRef: 'actual-author-line',
          arcKind: 'line',
          action: 'advance',
          note: 'Explicit new author plan',
        },
      ],
    });
    saveProject(f.projectPath, doc);
    await f.run('B', async (native, _context, _child, operation, _abort, read) => {
      expect(operation.originalRequestId).not.toBe(source.operation.originalRequestId);
      await expect(
        native.qualifyResearchArchiveSource(
          source,
          (_tool, params) => read(z.record(z.string(), z.unknown()).parse(params)),
          verifyInput,
          researchInput,
        ),
      ).rejects.toThrow('research-archive-dependency-changed');
    });
  },
  30000,
);
ordinaryCase(
  'ACQ5 native archive negative: current B Stop vetoes reuse while completed A remains readonly evidence',
  async () => {
    const f = await fixture();
    let source!: Source;
    await f.run('A', async (native, _context, child) => {
      source = await sealResearch(native, child, false);
    });
    const historical = await f.host.ports.readNativeResearchManifest!(source.manifest);
    await f.run(
      'B',
      async (native, _context, _child, operation, abort, read) => {
        expect(operation.originalRequestId).not.toBe(source.operation.originalRequestId);
        abort.abort(new Error('Actual B Stop'));
        await expect(
          native.qualifyResearchArchiveSource(
            source,
            (_tool, params) => read(z.record(z.string(), z.unknown()).parse(params)),
            verifyInput,
            researchInput,
          ),
        ).rejects.toThrow('Actual B Stop');
      },
      'aborted',
    );
    historical.assertCurrent();
    expect(historical.disposition).toEqual({ coverage: 'research-only' });
  },
  30000,
);

ordinaryCase(
  'ACQ5 native archive read: unrelated project metadata changes preserve actual author arc selection',
  async () => {
    const f = await fixture();
    let source!: Source;
    await f.run('A', async (native, _context, child) => {
      source = await sealResearch(native, child, true);
    });
    const doc = loadProject(f.projectPath);
    if (!doc) throw new Error('actual project missing');
    doc.meta.logline = 'Unrelated author metadata';
    saveProject(f.projectPath, doc);
    await f.run('B', async (native, _context, _child, _operation, _abort, read) => {
      const proof = await native.qualifyResearchArchiveSource(
        source,
        (_tool, params) => read(z.record(z.string(), z.unknown()).parse(params)),
        verifyInput,
        researchInput,
      );
      expect(proof.brief).toEqual(brief);
      expect(proof.dependencies[0].proof.recipe).toBe('qualified-author-arc-query:v2');
      proof.assertCurrent();
    });
  },
  30000,
);

ordinaryCase(
  'ACQ5 physical archive negative: unavailable original physical facts never become known zero',
  async () => {
    const f = await fixture(false);
    let source!: Source;
    await f.run('A', async (native, _context, child) => {
      source = await sealResearch(native, child, false);
    });
    const original = await f.host.ports.readNativeResearchManifest!(source.manifest);
    expect(original.modelInputs[0].physicalOperands).toBeNull();
    await f.run('B', async (native, _context, _child, _operation, _abort, read) => {
      await expect(
        native.qualifyResearchArchiveSource(
          source,
          (_tool, params) => read(z.record(z.string(), z.unknown()).parse(params)),
          verifyInput,
          researchInput,
        ),
      ).rejects.toThrow('research-archive-model-operands-unavailable');
    });
  },
  30000,
);

ordinaryCase(
  'ACQ5 physical archive negative: actual current generation controls and changed system input invalidate',
  async () => {
    const f = await fixture();
    let source!: Source;
    await f.run('A', async (native, _context, child) => {
      source = await sealResearch(native, child, false);
    });
    physicalTarget.defaultTemperature = 0.25;
    await f.run('B', async (native, _context, _child, _operation, _abort, read) => {
      const execute = (_tool: string, params: unknown) =>
        read(z.record(z.string(), z.unknown()).parse(params));
      await expect(
        native.qualifyResearchArchiveSource(source, execute, verifyInput, researchInput),
      ).rejects.toThrow('research-archive-model-operands-changed');
      native.beginResearchArchiveCapture();
      physicalTarget.defaultTemperature = undefined;
      await expect(
        native.qualifyResearchArchiveSource(source, execute, verifyInput, {
          ...researchInput,
          systemPrompt: 'Changed current style',
        }),
      ).rejects.toThrow('research-archive-model-input-changed');
    });
  },
  30000,
);

ordinaryCase(
  'ACQ5 actual writer persists genuine phase1 proof and distinct B resumes brief without a verification grant',
  async () => {
    const f = await fixture(true, true);
    let saved: ArchivedResearchBrief | undefined;
    const archiveIo = {
      read: async () => saved ?? null,
      write: async (_path: string, entry: ArchivedResearchBrief) => {
        saved = structuredClone(entry);
      },
    };
    const runWriter = async (request: string) =>
      f.run(request, async (native, _context, _child, _operation, abort) => {
        const createNativeLoop = f.loopFor(native, abort);
        const verifier = createResearchVerifier({
          projectPath: f.projectPath,
          signal: abort.signal,
          generate: async () => {
            throw new Error('unexpected direct generation');
          },
          createNativeLoop,
          modelRef: model,
        });
        const writer = createWriterNode({
          archiveIo,
          verifier,
          signal: abort.signal,
          modelRef: model,
          selfcheckModelRef: model,
          createNativeLoop,
          generate: async () => {
            throw new Error('unexpected direct generation');
          },
        });
        const artifacts = {
          chapter_brief: { goal: 'Current target' },
          chapter_brief_input: { episodeId: 'target' },
          settings_context: 'Current settings',
          scene_graph: { nodes: [], edges: [] },
          episode_outlines: [],
        };
        const run: RunSnapshot = {
          runId: 'writer-' + request,
          projectPath: f.projectPath,
          status: 'running',
          currentNodeId: null,
          completedNodes: [],
          pendingNodes: [],
          artifacts,
          review: null,
          archive: null,
          delivery: null,
          feedback: null,
        };
        const result = await writer.run({ run, requirement: '' });
        expect(result.artifact, JSON.stringify(result.artifact)).not.toHaveProperty('error');
        expect(run.artifacts.research_brief).toMatchObject({ verifyDegraded: true });
        expect(run.artifacts.research_brief).not.toHaveProperty('verified', true);
      });
    await runWriter('A');
    expect(saved?.source?.disposition).toEqual({ coverage: 'research-only' });
    expect(saved?.verified).toBe(false);
    const original = saved!.source!.operation;
    const researchCalls = f.deliveries.research,
      verifyCalls = f.deliveries.verify;
    // The editable bit cannot turn research-only/degraded native evidence into pass.
    saved!.verified = true;
    writeFileSync(path.join(f.projectPath, 'unrelated.md'), 'Outside actual inputs');
    await runWriter('B');
    expect(f.deliveries.research).toBe(researchCalls);
    expect(f.deliveries.verify).toBe(verifyCalls + 1);
    expect(saved?.source?.operation).toEqual(original);
    expect(saved?.verified).toBe(false);
  },
  60000,
);

retainedCase('consume', 'projected', 'default-ammo')(
  'ACQ5 cold actual default-ammo producer qualification',
  async () => {
    if (!process.env.ACQ5_NATIVE_FIXTURE_PROJECT)
      throw new Error('Use full-p on the actual A fixture');
    const f = await fixture(true, true, true, true);
    await f.run('producer-current', async (native) => {
      const tool = registry.get('query_mentions');
      if (!tool) throw new Error('actual mention tool missing');
      const result = await executeChainToolCall({
        tool,
        toolId: tool.id,
        params: { view: 'ledger' },
        ctx: native.readToolContext(),
      });
      const qualifications = Array.isArray(result.metadata?.mentionSourceQualifications)
        ? result.metadata.mentionSourceQualifications.map((value) => ({
            byteAssembly: value.byteAssembly,
            reason: value.reason,
            nativeCompletion: value.nativeCompletion,
          }))
        : [];
      expect(qualifications, JSON.stringify(qualifications)).toEqual([
        { byteAssembly: 'current', reason: undefined, nativeCompletion: 'confirmed' },
      ]);
      expect(result.metadata?.researchArchiveRead).toMatchObject({
        recipe: 'native-mention-ledger-selection:v1',
      });
    });
  },
  30000,
);

ordinaryCase(
  'ACQ5 current physical operand drift after the final source await refuses reuse',
  async () => {
    const f = await fixture();
    let source!: Source;
    await f.run('A', async (native, _context, child) => {
      source = await sealResearch(native, child, false);
    });
    let prepared = false,
      fault = false,
      drifted = false;
    f.onPrepared(() => {
      prepared = true;
    });
    f.onSourceCheck(async () => {
      await Promise.resolve();
      if (fault && prepared && !drifted) {
        drifted = true;
        physicalTarget.defaultTemperature = 0.75;
      }
    });
    await f.run('B', async (native, _context, _child, _operation, _abort, read) => {
      const execute = (_tool: string, params: unknown) =>
        read(z.record(z.string(), z.unknown()).parse(params));
      expect(
        (await native.qualifyResearchArchiveSource(source, execute, verifyInput, researchInput))
          .disposition,
      ).toEqual({ coverage: 'research-only' });
      native.beginResearchArchiveCapture();
      prepared = false;
      fault = true;
      await expect(
        native.qualifyResearchArchiveSource(source, execute, verifyInput, researchInput),
      ).rejects.toThrow('native-research-current-model-operands-changed');
      expect(drifted).toBe(true);
    });
  },
  30000,
);

retainedCase('consume', 'projected', 'prepared-input')(
  'ACQ5 actual prepared input compatibility checks the used target index and anchor',
  async () => {
    if (!process.env.ACQ5_NATIVE_FIXTURE_PROJECT)
      throw new Error('Use full-p on the actual A fixture');
    const f = await fixture(true, true, true, true);
    await f.run('compat-' + process.env.ACQ5_NATIVE_REQUEST_SUFFIX, async () => {
      const operationSchema = z.object({
        projectPath: z.string(),
        sessionId: z.string(),
        originalRequestId: z.string(),
      });
      const saved = z
        .object({
          source: z.object({
            manifest: z.object({ operation: operationSchema, phaseOperation: operationSchema }),
          }),
        })
        .parse(
          JSON.parse(
            readFileSync(
              path.join(
                f.projectPath,
                '.closure/chapter-archive',
                archiveDirName('target'),
                'research-brief.json',
              ),
              'utf8',
            ),
          ),
        );
      const proof = await f.host.ports.readNativeResearchManifest!(saved.source.manifest),
        current = loadProject(f.projectPath);
      if (!current?.scene_graph) throw new Error('actual prepared source missing');
      const verifier = createResearchVerifier({
        projectPath: f.projectPath,
        generate: async () => {
          throw new Error('no model dispatch in preparation compatibility');
        },
      });
      const prepare = verifier.prepareArchiveReuse;
      if (!prepare) throw new Error('actual default preparation missing');
      const input = {
        episodeId: 'target',
        brief: proof.brief,
        chapterBrief: { goal: 'Current target' },
        sceneGraph: current.scene_graph,
        episodeOutlines: current.episode_outlines,
      };
      const stop = async () => {
        throw new Error('actual preparation boundary reached');
      };
      await expect(prepare(input, stop, proof.prepared[0].input)).rejects.toThrow(
        'actual preparation boundary reached',
      );
      await expect(
        prepare(
          { ...input, episodeOutlines: [{ id: 'target', index: 7 }] },
          stop,
          proof.prepared[0].input,
        ),
      ).rejects.toThrow('research-archive-prepared-input-changed');
      const sceneGraph = structuredClone(current.scene_graph);
      sceneGraph.nodes[0].storyTime = 7;
      await expect(
        prepare({ ...input, sceneGraph }, stop, proof.prepared[0].input),
      ).rejects.toThrow('research-archive-prepared-input-changed');
    });
  },
  30000,
);

retainedCase('consume', 'projected', 'selective-mention')(
  'ACQ5 required selective mention producer: unrelated metadata preserves actual scan inputs',
  async () => {
    if (!process.env.ACQ5_NATIVE_FIXTURE_PROJECT)
      throw new Error('Use full-p on the actual A fixture');
    const f = await fixture(true, true, true, true),
      before = loadProject(f.projectPath);
    if (!before) throw new Error('actual source document missing');
    const prose = readFileSync(path.join(f.projectPath, 'chapters/one.md'));
    before.meta.logline = 'Unrelated author metadata, outside the mention scanner inputs';
    saveProject(f.projectPath, before);
    const current = loadProject(f.projectPath);
    expect(current?.asset_cards).toEqual(before.asset_cards);
    expect(current?.episode_outlines).toEqual(before.episode_outlines);
    expect(readFileSync(path.join(f.projectPath, 'chapters/one.md'))).toEqual(prose);
    await f.run('unrelated-meta-' + process.env.ACQ5_NATIVE_REQUEST_SUFFIX, async (native) => {
      const tool = registry.get('query_mentions');
      if (!tool) throw new Error('actual mention tool missing');
      const result = await executeChainToolCall({
        tool,
        toolId: tool.id,
        params: { view: 'ledger' },
        ctx: native.readToolContext(),
      });
      const qualifications = Array.isArray(result.metadata?.mentionSourceQualifications)
        ? result.metadata.mentionSourceQualifications.map((value) => ({
            byteAssembly: value.byteAssembly,
            reason: value.reason,
            nativeCompletion: value.nativeCompletion,
          }))
        : [];
      expect(result.metadata?.researchArchiveRead, JSON.stringify(qualifications)).toMatchObject({
        recipe: 'native-mention-ledger-selection:v1',
      });
    });
  },
  30000,
);

async function fullNativeWriterCase(request: 'A' | 'B') {
  if (!process.env.ACQ5_NATIVE_FIXTURE_PROJECT || !process.env.ACQ5_NATIVE_FIXTURE_HOME)
    throw new Error('Use explicit produce/consume entries for the same typed retained fixture');
  const f = await fixture(
    true,
    true,
    true,
    request === 'B',
    request === 'A' ? 'full-writer' : undefined,
  );
  const operationSchema = z.object({
    projectPath: z.string(),
    sessionId: z.string(),
    originalRequestId: z.string(),
  });
  const stored = () =>
    z
      .object({
        verified: z.boolean(),
        source: z.object({
          manifest: z.object({ operation: operationSchema, phaseOperation: operationSchema }),
          dependencies: z.array(researchArchiveDependencySchema),
          disposition: z.object({ coverage: z.literal('verified'), outcome: z.literal('pass') }),
        }),
      })
      .parse(
        JSON.parse(
          readFileSync(
            path.join(
              f.projectPath,
              '.closure/chapter-archive',
              archiveDirName('target'),
              'research-brief.json',
            ),
            'utf8',
          ),
        ),
      );
  if (request === 'B') {
    const source = stored().source;
    expect(source.disposition).toMatchObject({ coverage: 'verified', outcome: 'pass' });
    // The live B original opens its own owner before the node reopens A's proof.
    // A metadata locator alone must not lazily construct a native owner.
    writeFileSync(path.join(f.projectPath, 'unrelated.md'), 'Outside actual source closure');
    const current = loadProject(f.projectPath);
    if (!current) throw new Error('actual source document missing');
    current.meta.logline = 'Unrelated metadata after the original completed scan and full writer';
    saveProject(f.projectPath, current);
    if (process.env.CHECK_REPORT)
      writeFileSync(
        path.join(path.dirname(process.env.CHECK_REPORT), 'archive-before.json'),
        readFileSync(
          path.join(
            f.projectPath,
            '.closure/chapter-archive',
            archiveDirName('target'),
            'research-brief.json',
          ),
        ),
      );
  }
  const runWriter = async (request: string) =>
    f.run(request, async (native, _context, _child, _operation, abort) => {
      const createNativeLoop = f.loopFor(native, abort);
      const verifier = createResearchVerifier({
        projectPath: f.projectPath,
        signal: abort.signal,
        generate: async () => {
          throw new Error('unexpected direct generation');
        },
        createNativeLoop,
        modelRef: model,
      });
      const writer = createWriterNode({
        verifier,
        signal: abort.signal,
        modelRef: model,
        selfcheckModelRef: model,
        createNativeLoop,
        generate: async () => {
          throw new Error('unexpected direct generation');
        },
      });
      const current = loadProject(f.projectPath);
      if (!current) throw new Error('actual source document missing');
      const artifacts = {
        chapter_brief: { goal: 'Current target' },
        chapter_brief_input: { episodeId: 'target' },
        settings_context: 'Current settings',
        scene_graph: current.scene_graph,
        episode_outlines: current.episode_outlines,
      };
      const run: RunSnapshot = {
        runId: 'writer-' + request,
        projectPath: f.projectPath,
        status: 'running',
        currentNodeId: null,
        completedNodes: [],
        pendingNodes: [],
        artifacts,
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
      };
      const result = await writer.run({ run, requirement: '' });
      expect(result.artifact, JSON.stringify(result.artifact)).not.toHaveProperty('error');
      expect(run.artifacts.research_brief).toMatchObject({ verified: true });
    });
  await runWriter(request === 'A' ? 'A' : 'B-' + process.env.ACQ5_NATIVE_REQUEST_SUFFIX);
  const saved = stored();
  expect(saved.verified).toBe(true);
  const source = saved.source,
    proof = await f.host.ports.readNativeResearchManifest!(source.manifest);
  expect(proof.prepared).toHaveLength(1);
  expect(proof.prepared[0].directReads).toHaveLength(4);
  expect(proof.dependencies.map((d) => d.toolId)).toEqual(
    expect.arrayContaining([
      'query_mentions',
      'query_chapter_summary',
      'query_world_slice',
      'query_arc',
    ]),
  );
  expect(proof.brief.entries).toEqual([]);
  expect(proof.locator.operation.originalRequestId).toBe('local-request-A');
  expect(f.deliveries.research).toBe(request === 'A' ? 1 : 0);
  expect(f.deliveries.verify).toBe(request === 'A' ? 1 : 0);
  expect(f.wireCount).toBe(request === 'A' ? 4 : 2);
}
retainedCase('produce', 'projected', 'full-writer')(
  'ACQ5 retained full native writer A: real default ammo persists',
  async () => fullNativeWriterCase('A'),
  120000,
);
retainedCase('consume', 'projected', 'full-writer')(
  'ACQ5 full native writer B: real default ammo persists, then cold selective reuse',
  async () => fullNativeWriterCase('B'),
  120000,
);

retainedCase('consume', 'projected', 'projected-scan')(
  'ACQ5 projected original scan: card, mapping, projection and receipt changes refuse; current final guards remain',
  async () => {
    if (!process.env.ACQ5_NATIVE_FIXTURE_PROJECT)
      throw new Error('Use an explicit projected-scan consumer with a fresh retained A fixture');
    const f = await fixture(true, true, true, true),
      project = getProject(path.resolve(f.projectPath));
    if (!project) throw new Error('actual registration missing');
    const raw = readMentionBasisJson(project.projectId, 'target');
    if (!raw) throw new Error('actual original basis missing');
    const basis = z.record(z.string(), z.unknown()).parse(JSON.parse(raw));
    expect(basis.scanInputs).toEqual({
      cards: [{ entryId: 'hero', name: 'Hero' }],
      episodeOutlines: [{ id: 'target', index: 0 }],
      novelChapters: [{ id: 'one', sort_order: 0 }],
    });
    const original = loadProject(f.projectPath);
    if (!original) throw new Error('actual document missing');
    const current = () =>
      qualifyMentionEpisode(
        project.projectId,
        f.projectPath,
        'target',
        new AbortController().signal,
      );
    expect(await current()).toMatchObject({
      byteAssembly: 'current',
      nativeCompletion: 'confirmed',
      sourceRefs: [{ domain: 'chapter-file' }],
    });
    for (const [name, edit] of [
      [
        'name',
        (doc: typeof original) => {
          doc.asset_cards![0].name = 'Renamed';
        },
      ],
      [
        'aliases',
        (doc: typeof original) => {
          doc.asset_cards![0].basics = { ...doc.asset_cards![0].basics, aliases: ['Another name'] };
        },
      ],
      [
        'ID',
        (doc: typeof original) => {
          doc.asset_cards![0].id = 'another-card';
        },
      ],
      [
        'new card',
        (doc: typeof original) => {
          doc.asset_cards!.push({
            ...structuredClone(doc.asset_cards![0]),
            id: 'unmatched-new',
            name: 'Never Appears',
          });
        },
      ],
      [
        'mapping',
        (doc: typeof original) => {
          doc.episode_outlines![0].index = 7;
        },
      ],
    ] as const) {
      const changed = structuredClone(original);
      edit(changed);
      saveProject(f.projectPath, changed);
      expect(await current(), name).toMatchObject({
        byteAssembly: 'stale',
        reason: 'mention-scan-inputs-changed',
        nativeCompletion: 'unverified',
      });
      saveProject(f.projectPath, original);
    }
    for (const [changed, reason] of [
      [{ ...basis, scanInputs: undefined }, 'mention-original-receipt-mismatch'],
      [
        { ...basis, scanInputs: { cards: [], episodeOutlines: [], novelChapters: [] } },
        'mention-original-receipt-mismatch',
      ],
      [{ ...basis, scanInputs: { cards: null } }, expect.stringContaining('invalid_type')],
      [
        {
          ...basis,
          native: {
            ...z.record(z.string(), z.unknown()).parse(basis.native),
            occurrenceKey: 'missing-native-occurrence',
          },
        },
        'mention-original-receipt-missing',
      ],
    ] as const) {
      const serialized = JSON.stringify(changed);
      try {
        getDb()
          .prepare(
            'UPDATE closure_mention_signals SET basis_json=? WHERE project_id=? AND episode_id=?',
          )
          .run(serialized, project.projectId, 'target');
        expect(await current()).toMatchObject({
          byteAssembly: 'stale',
          reason,
          nativeCompletion: 'unverified',
        });
      } finally {
        getDb()
          .prepare(
            'UPDATE closure_mention_signals SET basis_json=? WHERE project_id=? AND episode_id=?',
          )
          .run(raw, project.projectId, 'target');
      }
    }
    const qualified = await current();
    expect(qualified).toMatchObject({ byteAssembly: 'current', nativeCompletion: 'confirmed' });
    const abort = new AbortController();
    abort.abort(new Error('Current mention read Stop'));
    await expect(
      qualifyMentionEpisode(project.projectId, f.projectPath, 'target', abort.signal),
    ).rejects.toThrow('Current mention read Stop');
    const changed = structuredClone(original);
    changed.asset_cards![0].name = 'Late source change';
    saveProject(f.projectPath, changed);
    expect(() =>
      assertMentionSnapshotCurrent(
        project.projectId,
        f.projectPath,
        'target',
        raw,
        new AbortController().signal,
        qualified.nativeReceipt,
      ),
    ).toThrow('mention-scan-inputs-changed');
    saveProject(f.projectPath, original);
    // Last: rewriting bytes never restores the accepted physical landing witness.
    writeFileSync(path.join(f.projectPath, 'chapters/one.md'), 'Changed accepted prose');
    expect(await current()).toMatchObject({
      byteAssembly: 'stale',
      reason: 'mention-accepted-source-changed',
      nativeCompletion: 'unverified',
    });
  },
  60000,
);

legacyCase(
  'ACQ5 actual legacy scan: absent original projection keeps whole-document checks',
  async () => {
    if (!process.env.ACQ5_NATIVE_FIXTURE_PROJECT)
      throw new Error(
        'Use an explicit legacy-scan consumer with a genuine before-image producer fixture',
      );
    const f = await fixture(true, true, true, true),
      project = getProject(path.resolve(f.projectPath));
    if (!project) throw new Error('actual registration missing');
    const raw = readMentionBasisJson(project.projectId, 'target');
    if (!raw) throw new Error('actual original basis missing');
    expect(z.record(z.string(), z.unknown()).parse(JSON.parse(raw))).not.toHaveProperty(
      'scanInputs',
    );
    expect(
      await qualifyMentionEpisode(
        project.projectId,
        f.projectPath,
        'target',
        new AbortController().signal,
      ),
    ).toMatchObject({ byteAssembly: 'current', nativeCompletion: 'confirmed' });
    const doc = loadProject(f.projectPath);
    if (!doc) throw new Error('actual document missing');
    doc.meta.logline = 'Legacy original projection was never retained';
    saveProject(f.projectPath, doc);
    expect(
      await qualifyMentionEpisode(
        project.projectId,
        f.projectPath,
        'target',
        new AbortController().signal,
      ),
    ).toMatchObject({
      byteAssembly: 'stale',
      reason: 'mention-source-stale',
      nativeCompletion: 'unverified',
    });
  },
  30000,
);

ordinaryCase(
  'ACQ5 normal native cognition and graph keep live delivery separate from retained sources',
  async () => {
    let nativeDelivery = false;
    const deliveredSources = new Set<string>();
    const deliver = NativeResearchManifestCapture.prototype.delivery;
    vi.spyOn(NativeResearchManifestCapture.prototype, 'delivery').mockImplementation(function (
      this: NativeResearchManifestCapture,
      input,
      result,
    ) {
      nativeDelivery =
        input.operation?.role === 'writer-selfcheck' && result.status === 'completed';
      try {
        return deliver.call(this, input, result);
      } finally {
        nativeDelivery = false;
      }
    });
    const assertArchive = NarrativeReadScope.prototype.assertArchiveSourcesCurrent;
    vi.spyOn(NarrativeReadScope.prototype, 'assertArchiveSourcesCurrent').mockImplementation(
      function (this: NarrativeReadScope) {
        assertArchive.call(this);
        const tool = this.host.nativeTurnReference?.toolOccurrence?.toolName;
        if (nativeDelivery && tool) deliveredSources.add(tool);
      },
    );
    const scopes = new Set<NarrativeReadScope>();
    const assertLive = NarrativeReadScope.prototype.assertSourcesCurrent;
    vi.spyOn(NarrativeReadScope.prototype, 'assertSourcesCurrent').mockImplementation(function (
      this: NarrativeReadScope,
    ) {
      scopes.add(this);
      assertLive.call(this);
    });
    const f = await fixture(true, true, true, false, undefined, true);
    await f.runProduction('A', 'derived-graph');
    expect(f.graphDeliveryErrors).toEqual([]);
    expect(f.graphChildResults).toEqual(['completed', 'completed']);
    expect([...deliveredSources]).toEqual(
      expect.arrayContaining(['inspect_world', 'recall_story']),
    );
    expect(f.actualQueryResults).toHaveLength(2);
    expect(
      f.graphResults.query_cognition_graph.metadata,
      JSON.stringify(f.graphResults.query_cognition_graph),
    ).toMatchObject({ ok: true, completeness: 'qualified-sources' });
    expect(f.graphResults.query_cognition_graph.metadata?.researchArchiveRead).toBeDefined();
    expect(
      f.graphResults.query_relations.metadata,
      JSON.stringify(f.graphResults.query_relations),
    ).toMatchObject({ ok: true, sourceCompleteness: 'qualified-sources' });
    expect(f.graphResults.query_relations.metadata?.researchArchiveRead).toBeDefined();
    const graphScopes = [...scopes].filter(
      (scope) =>
        ['query_cognition_graph', 'query_relations', 'inspect_world', 'recall_story'].includes(
          scope.host.nativeTurnReference?.toolOccurrence?.toolName ?? '',
        ) && scope.host.assertSourceOccurrenceDelivery,
    );
    expect(graphScopes.length).toBeGreaterThan(0);
    for (const scope of graphScopes) {
      scope.assertArchiveSourcesCurrent();
      expect(() => scope.assertSourcesCurrent()).toThrow(
        'native-original-request-live-owner-unavailable',
      );
      expect(() => scope.host.assertSourceOccurrenceDelivery!()).toThrow(
        'native-original-request-live-owner-unavailable',
      );
    }
  },
  240000,
);

const productionScenarios = ['initial', 'parse-retry', 'verdict-retry', 'followup'] as const;
async function productionACase(
  scenario: (typeof productionScenarios)[number] | 'narrative-query',
  retain = false,
) {
  const scopes = new Set<NarrativeReadScope>();
  if (scenario === 'narrative-query' && !retain) {
    const actual = NarrativeReadScope.prototype.assertSourcesCurrent;
    vi.spyOn(NarrativeReadScope.prototype, 'assertSourcesCurrent').mockImplementation(function (
      this: NarrativeReadScope,
    ) {
      scopes.add(this);
      actual.call(this);
    });
  }
  const f = await fixture(true, true, true, false, retain ? `production-${scenario}` : undefined);
  await f.runProduction('A', scenario);
  expect(f.productionSnapshot?.artifacts.research_brief).toMatchObject({ verified: true });
  const raw = JSON.parse(
    readFileSync(
      path.join(
        f.projectPath,
        '.closure/chapter-archive',
        archiveDirName('target'),
        'research-brief.json',
      ),
      'utf8',
    ),
  );
  expect(
    raw.verified,
    JSON.stringify(f.productionSnapshot?.artifacts.research_archive_qualification),
  ).toBe(true);
  const saved = z
    .object({
      verified: z.literal(true),
      source: z.object({
        manifest: z.object({
          operation: z.object({
            projectPath: z.string(),
            sessionId: z.string(),
            originalRequestId: z.string(),
          }),
          phaseOperation: z.object({
            projectPath: z.string(),
            sessionId: z.string(),
            originalRequestId: z.string(),
          }),
        }),
      }),
    })
    .parse(
      JSON.parse(
        readFileSync(
          path.join(
            f.projectPath,
            '.closure/chapter-archive',
            archiveDirName('target'),
            'research-brief.json',
          ),
          'utf8',
        ),
      ),
    );
  const proof = await f.host.ports.readNativeResearchManifest!(saved.source.manifest);
  expect(f.productionSnapshot?.artifacts.research_brief).toMatchObject({ verified: true });
  expect(proof.disposition).toEqual({ coverage: 'verified', outcome: 'pass', verdict });
  expect(
    proof.dependencies.some(
      (read) => read.toolId === (scenario === 'narrative-query' ? 'query_mentions' : 'query_craft'),
    ),
  ).toBe(true);
  expect(proof.prepared[0].directReads).toHaveLength(4);
  expect(proof.dependencies.map((read) => read.toolId)).toEqual(
    expect.arrayContaining([
      'query_mentions',
      'query_chapter_summary',
      'query_world_slice',
      'query_arc',
    ]),
  );
  expect(
    proof.modelInputs.every(
      (input) =>
        input.physicalOperands?.length &&
        input.answerText !== undefined &&
        input.inputEntryId !== undefined,
    ),
  ).toBe(true);
  if (scenario === 'parse-retry')
    expect(
      proof.modelInputs.some(
        (input) => input.attempt?.purpose === 'research' && input.attempt.parseAttempt === 2,
      ),
    ).toBe(true);
  if (scenario === 'verdict-retry')
    expect(
      proof.modelInputs.some(
        (input) => input.attempt?.purpose === 'verification' && input.attempt.parseAttempt === 2,
      ),
    ).toBe(true);
  if (scenario === 'followup') {
    expect(proof.modelInputs.some((input) => input.attempt?.kind === 'followup')).toBe(true);
    expect(proof.prepared).toHaveLength(2);
  }
  if (scenario === 'narrative-query' && !retain) {
    // These are the real scopes used by the installed model-issued child tool.
    // Its completed native query set qualified above; its delivery guard stays live.
    const delivered = [...scopes].filter((scope) =>
      ['query_mentions', 'recall_story'].includes(
        scope.host.nativeTurnReference?.toolOccurrence?.toolName ?? '',
      ),
    );
    expect(delivered.length).toBeGreaterThan(0);
    for (const scope of delivered) {
      scope.assertArchiveSourcesCurrent();
      expect(() => scope.host.assertSourceOccurrenceDelivery!()).toThrow(
        'native-original-request-live-owner-unavailable',
      );
    }
    await f.run(
      'late-stop-B',
      async (native, _context, _child, _operation, abort) => {
        const result = await handleToolExecute({
          toolId: 'query_mentions',
          params: { view: 'ledger' },
          projectDir: f.projectPath,
          ...native.readToolContext(),
        });
        expect(result.metadata?.ok).toBe(true);
        expect(result.metadata?.researchArchiveRead).toBeDefined();
        const current = [...scopes].filter(
          (scope) => scope.host.nativeTurnReference?.originalRequestId === 'late-stop-B',
        );
        expect(current.length).toBeGreaterThan(0);
        for (const scope of current) {
          scope.host.assertSourceOccurrenceDelivery!();
          scope.assertArchiveSourcesCurrent();
        }
        abort.abort(new Error('Late actual B source delivery Stop'));
        for (const scope of current) {
          expect(() => scope.host.assertSourceOccurrenceDelivery!()).toThrow(
            'Late actual B source delivery Stop',
          );
          expect(() => scope.assertArchiveSourcesCurrent(abort.signal)).toThrow(
            'Late actual B source delivery Stop',
          );
        }
      },
      'aborted',
    );
    for (const scope of delivered) scope.assertArchiveSourcesCurrent();
    const changed = loadProject(f.projectPath);
    if (!changed?.asset_cards?.[0]) throw new Error('actual consumed card missing');
    changed.asset_cards[0].name = 'Changed actual mention card after child completion';
    saveProject(f.projectPath, changed);
    for (const scope of delivered)
      expect(() => scope.assertArchiveSourcesCurrent()).toThrow(
        'read-source-changed:project-document:project.yaml',
      );
  }
}
ordinaryCase.each([...productionScenarios, 'narrative-query'] as const)(
  'ACQ5 installed production A %s captures actual model-issued query and each native attempt',
  async (scenario) => productionACase(scenario),
  240000,
);
for (const scenario of [...productionScenarios, 'narrative-query'] as const)
  retainedCase('produce', 'projected', `production-${scenario}`)(
    `ACQ5 retained installed production producer A ${scenario}`,
    async () => productionACase(scenario, true),
    240000,
  );

for (const scenario of [...productionScenarios, 'narrative-query'] as const)
  retainedCase('consume', 'projected', `production-${scenario}`)(
    `ACQ5 installed production cold B ${scenario} reuses completed sourced A`,
    async () => {
      const f = await fixture(true, true, true, true),
        filename = path.join(
          f.projectPath,
          '.closure/chapter-archive',
          archiveDirName('target'),
          'research-brief.json',
        );
      const before = z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(readFileSync(filename, 'utf8')));
      if (scenario === 'narrative-query') {
        const current = loadProject(f.projectPath);
        if (!current) throw new Error('actual document missing');
        current.meta.logline = 'Unrelated metadata outside the actual mention and phase inputs';
        saveProject(f.projectPath, current);
      }
      await f.runProduction('B', scenario, true);
      const after = z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(readFileSync(filename, 'utf8')));
      expect(after.source).toEqual(before.source);
      expect(after.verified).toBe(true);
      expect(f.productionSnapshot?.artifacts.research_brief).toMatchObject({
        reused: true,
        verified: true,
      });
      expect(f.deliveries.research).toBe(0);
      expect(f.deliveries.verify).toBe(0);
    },
    240000,
  );

ordinaryCase(
  'ACQ5 installed production untracked chapter_read stays usable but cannot seal a reusable archive',
  async () => {
    const f = await fixture(true, true, true);
    await f.runProduction('A', 'untracked');
    expect(f.deliveries.research).toBeGreaterThan(0);
    expect(f.deliveries.verify).toBeGreaterThan(0);
    const saved = z
      .record(z.string(), z.unknown())
      .parse(
        JSON.parse(
          readFileSync(
            path.join(
              f.projectPath,
              '.closure/chapter-archive',
              archiveDirName('target'),
              'research-brief.json',
            ),
            'utf8',
          ),
        ),
      );
    expect(saved.verified).toBe(false);
    expect(saved.source).toBeUndefined();
    expect(f.productionSnapshot?.artifacts.research_archive_qualification).toMatchObject({
      status: 'unverified',
    });
  },
  240000,
);

// Actual native children/default preparation; installed-workflow cases separately cover the adapter.
async function nativeDomainCase(
  scenario: 'parse-retry' | 'verdict-retry' | 'followup',
  request: 'A' | 'B' | 'C',
  retain = false,
) {
  const f = await fixture(
    true,
    true,
    true,
    request !== 'A',
    retain ? `domain-${scenario}` : undefined,
  );
  f.setNativeScenario(scenario);
  const archive = path.join(
    f.projectPath,
    '.closure/chapter-archive',
    archiveDirName('target'),
    'research-brief.json',
  );
  if (request === 'B') {
    const unrelated = loadProject(f.projectPath);
    if (!unrelated) throw new Error('actual document missing');
    unrelated.meta.logline = 'Outside actual source and phase inputs';
    saveProject(f.projectPath, unrelated);
  }
  if (request === 'C') {
    const changed = loadProject(f.projectPath);
    if (!changed?.asset_cards?.[0]) throw new Error('actual consumed card missing');
    changed.asset_cards[0].name = 'Changed actual scanner name';
    saveProject(f.projectPath, changed);
  }
  await f.run(request, async (native, _context, _child, _operation, abort) => {
    const createNativeLoop = f.loopFor(native, abort);
    const verifier = createResearchVerifier({
      projectPath: f.projectPath,
      signal: abort.signal,
      generate: async () => {
        throw new Error('unexpected generation');
      },
      createNativeLoop,
      modelRef: model,
    });
    const writer = createWriterNode({
      verifier,
      signal: abort.signal,
      modelRef: model,
      selfcheckModelRef: model,
      createNativeLoop,
      generate: async () => {
        throw new Error('unexpected generation');
      },
    });
    const current = loadProject(f.projectPath);
    if (!current) throw new Error('actual document missing');
    const artifacts = {
      chapter_brief: { goal: 'Current target' },
      chapter_brief_input: { episodeId: 'target' },
      settings_context: 'Current settings',
      scene_graph: current.scene_graph,
      episode_outlines: current.episode_outlines,
    };
    const run: RunSnapshot = {
      runId: 'domain-' + request,
      projectPath: f.projectPath,
      status: 'running',
      currentNodeId: null,
      completedNodes: [],
      pendingNodes: [],
      artifacts,
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    const result = await writer.run({ run, requirement: '' });
    expect(result.artifact, JSON.stringify(result.artifact)).not.toHaveProperty('error');
    if (request === 'C')
      expect(run.artifacts.research_archive_qualification).toMatchObject({ status: 'unverified' });
    else
      expect(
        run.artifacts.research_brief,
        JSON.stringify(run.artifacts.research_archive_qualification),
      ).toMatchObject({ verified: true, ...(request === 'B' ? { reused: true } : {}) });
  });
  if (request === 'C') {
    expect(f.deliveries.research).toBeGreaterThan(0);
    expect(f.deliveries.verify).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(archive, 'utf8'))).not.toHaveProperty('source');
    return;
  }
  const saved = z
    .object({
      source: z.object({
        manifest: z.object({
          operation: z.object({
            projectPath: z.string(),
            sessionId: z.string(),
            originalRequestId: z.string(),
          }),
          phaseOperation: z.object({
            projectPath: z.string(),
            sessionId: z.string(),
            originalRequestId: z.string(),
          }),
        }),
      }),
    })
    .parse(JSON.parse(readFileSync(archive, 'utf8')));
  const proof = await f.host.ports.readNativeResearchManifest!(saved.source.manifest);
  expect(
    proof.modelInputs.every((record) => record.attempt && record.answerText !== undefined),
  ).toBe(true);
  if (scenario === 'followup') {
    expect(proof.prepared).toHaveLength(2);
    expect(proof.brief.plan).toBe('Actual follow-up after the native verifier gap');
  } else expect(proof.modelInputs.some((record) => record.attempt?.parseAttempt === 2)).toBe(true);
  if (request === 'B') {
    expect(f.deliveries.research).toBe(0);
    expect(f.deliveries.verify).toBe(0);
  }
}
ordinaryCase.each(['parse-retry', 'verdict-retry', 'followup'] as const)(
  'ACQ5 native domain A %s captures every actual attempt',
  async (scenario) => nativeDomainCase(scenario, 'A'),
  240000,
);
for (const scenario of ['parse-retry', 'verdict-retry', 'followup'] as const) {
  retainedCase('produce', 'projected', `domain-${scenario}`)(
    `ACQ5 retained native domain producer A ${scenario}`,
    async () => nativeDomainCase(scenario, 'A', true),
    240000,
  );
  retainedCase('consume', 'projected', `domain-${scenario}`)(
    `ACQ5 native domain cold B ${scenario} reuses every actual attempt`,
    async () => nativeDomainCase(scenario, 'B'),
    240000,
  );
}
for (const scenario of ['parse-retry', 'followup'] as const)
  retainedCase('consume', 'projected', `domain-source-${scenario}`)(
    `ACQ5 native domain changed source ${scenario} refuses old proof and researches fresh`,
    async () => nativeDomainCase(scenario, 'C'),
    240000,
  );

async function nativeUnqualifiedCase(
  scenario: 'untracked' | 'budget',
  request: 'A' | 'B',
  retain = false,
) {
  const f = await fixture(true, true, true, request === 'B', retain ? 'untracked' : undefined);
  f.setNativeScenario(scenario);
  if (request === 'B')
    writeFileSync(
      path.join(f.projectPath, 'chapters/one.md'),
      'Changed raw chapter source after the original untracked read',
    );
  let budgetEvidence: string | undefined;
  await f.run(request, async (native, _context, _child, _operation, abort) => {
    if (scenario === 'budget') {
      const result = await handleToolExecute({
        toolId: 'query_story',
        projectDir: f.projectPath,
        ...native.readToolContext(),
        params: { query: 'No matching source', total_tokens: 4096, output_reserve: 0 },
      });
      expect(
        result.metadata?.researchArchiveRead,
        JSON.stringify({
          output: result.output,
          diagnostics: result.metadata?.diagnostics,
          reason: result.metadata?.reason,
        }),
      ).toBeDefined();
      budgetEvidence = result.output;
      const { researchArchiveRead: _proof, ...metadata } = result.metadata!;
      const total_tokens = Math.max(
        128,
        estimateTextTokens(JSON.stringify({ ...result, metadata })) + 20,
      );
      f.setNativeScenario(scenario, {
        query: 'No matching source',
        total_tokens,
        output_reserve: 0,
      });
    }
    const createNativeLoop = f.loopFor(native, abort),
      generate = async () => {
        throw new Error('unexpected generation');
      };
    const verifier = createResearchVerifier({
      projectPath: f.projectPath,
      signal: abort.signal,
      generate,
      createNativeLoop,
      modelRef: model,
    });
    const writer = createWriterNode({
      verifier,
      signal: abort.signal,
      modelRef: model,
      selfcheckModelRef: model,
      createNativeLoop,
      generate,
    });
    const current = loadProject(f.projectPath);
    if (!current) throw new Error('actual document missing');
    const run: RunSnapshot = {
      runId: 'unqualified-A',
      projectPath: f.projectPath,
      status: 'running',
      currentNodeId: null,
      completedNodes: [],
      pendingNodes: [],
      artifacts: {
        chapter_brief: { goal: 'Current target' },
        chapter_brief_input: { episodeId: 'target' },
        settings_context: 'Current settings',
        scene_graph: current.scene_graph,
        episode_outlines: current.episode_outlines,
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    const result = await writer.run({ run, requirement: '' });
    expect(result.artifact, JSON.stringify(result.artifact)).not.toHaveProperty('error');
    expect(run.artifacts.research_archive_qualification).toMatchObject({ status: 'unverified' });
  });
  expect(f.actualQueryResults).toHaveLength(1);
  expect(f.actualQueryResults[0].output).not.toMatch(/^Error:/);
  if (request === 'B') {
    expect(f.deliveries.research).toBeGreaterThan(0);
    expect(f.deliveries.verify).toBeGreaterThan(0);
    expect(f.actualQueryResults[0].output).toContain('Changed raw chapter source');
  }
  if (scenario === 'budget') {
    expect(f.actualQueryResults[0].output).toBe(budgetEvidence);
    expect(f.actualQueryResults[0].metadata?.ok).toBe(true);
    expect(f.actualQueryResults[0].metadata?.researchArchiveRead).toBeUndefined();
  }
  const saved = z
    .record(z.string(), z.unknown())
    .parse(
      JSON.parse(
        readFileSync(
          path.join(
            f.projectPath,
            '.closure/chapter-archive',
            archiveDirName('target'),
            'research-brief.json',
          ),
          'utf8',
        ),
      ),
    );
  expect(saved.verified).toBe(false);
  expect(saved.source).toBeUndefined();
}
ordinaryCase.each(['untracked', 'budget'] as const)(
  'ACQ5 actual native %s read remains usable with honest ineligible archive coverage',
  async (scenario) => nativeUnqualifiedCase(scenario, 'A'),
  240000,
);
retainedCase('produce', 'projected', 'untracked')(
  'ACQ5 retained untracked producer A',
  async () => nativeUnqualifiedCase('untracked', 'A', true),
  240000,
);
retainedCase('consume', 'projected', 'untracked')(
  'ACQ5 cold untracked source edit cannot reuse the old brief or verification',
  async () => nativeUnqualifiedCase('untracked', 'B'),
  240000,
);

ordinaryCase.each(['projected', 'legacy'] as const)(
  'ACQ5 ordinary producer isolates configured %s project and home',
  async (kind) => {
    expect(homedir()).toBe(fixtureHome.owned);
    const external = mkdtempSync(
      path.join(realpathSync.native(tmpdir()), 'manifest-host-external-'),
    );
    roots.push({ path: external, owned: true });
    const project = path.join(external, 'project'),
      home = path.join(external, 'home');
    mkdirSync(project);
    mkdirSync(home);
    const doc = createEmptyProjectDocument('Protected external input', 'novel');
    saveProject(project, doc);
    mkdirSync(path.join(project, 'chapters'));
    const body = path.join(project, 'chapters/one.md');
    writeFileSync(body, 'Protected external chapter body');
    const saved = loadProject(project),
      homeMarker = path.join(home, 'retained-input.txt');
    writeFileSync(homeMarker, 'Protected external home');
    const keys = [
      'ACQ5_NATIVE_FIXTURE_MODE',
      'ACQ5_NATIVE_FIXTURE_KIND',
      'ACQ5_NATIVE_FIXTURE_SCENARIO',
      'ACQ5_NATIVE_FIXTURE_PROJECT',
      'ACQ5_NATIVE_FIXTURE_HOME',
    ] as const;
    const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    Object.assign(process.env, {
      ACQ5_NATIVE_FIXTURE_MODE: 'consume',
      ACQ5_NATIVE_FIXTURE_KIND: kind,
      ACQ5_NATIVE_FIXTURE_SCENARIO: kind === 'legacy' ? 'legacy-scan' : 'domain-parse-retry',
      ACQ5_NATIVE_FIXTURE_PROJECT: project,
      ACQ5_NATIVE_FIXTURE_HOME: home,
    });
    try {
      await nativeDomainCase('parse-retry', 'A');
      expect(homedir()).toBe(fixtureHome.owned);
      const ownedDb = path.join(
        resolveClosureDataDir({ homedir: fixtureHome.owned! }),
        'data',
        'projects.db',
      );
      expect(existsSync(ownedDb)).toBe(true);
      expect(loadProject(project)).toEqual(saved);
      expect(readFileSync(body, 'utf8')).toBe('Protected external chapter body');
      expect(readFileSync(homeMarker, 'utf8')).toBe('Protected external home');
      expect(
        existsSync(path.join(resolveClosureDataDir({ homedir: home }), 'data', 'projects.db')),
      ).toBe(false);
    } finally {
      for (const key of keys) {
        if (prior[key] === undefined) delete process.env[key];
        else process.env[key] = prior[key];
      }
    }
  },
  240000,
);
