import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  installGatewayServices,
  registerBuiltinTools,
  setTaskSlotResolver,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import type {
  ModelRef,
  NativeDialoguePorts,
  NativeReadContext,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import { episodeOutlinesSchema, nativeReadContextSchema } from '@closure/shared-contracts';
import type { PendingQuestionState } from '../../../../agent/src/types';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import {
  listFilesHandler,
  readFileHandler,
  searchHandler,
  searchProjectFiles,
} from '../../main/ipc/toolHandlers/fileHandlers';
import { chapterReadHandler } from '../../main/ipc/toolHandlers/chapterHandlers';

// Raw-read scope composition (raw-read macro 2026-10-23). Mirrors scenePlanToolsComposition.test.ts
// with the same deliberate non-mocks: nativeOperationTool / nativeChapterSourceReceipt / the host
// question+answer machinery stay REAL. The regression drives the actual default ordinary native
// writer manifest (no custom tool whitelist) through scripted model responses -> real
// ask_author/host answer -> remote setExecuteToolFn -> REAL handleToolExecute, so every captured
// tool result below is the actual model-visible output. Gapped canonical order: ep-early(0) /
// ep-target(1) / ep-future(2); a bounded reader parked at ep-target may see ordinal<1 only.
const route = vi.hoisted(() => ({ ports: {} as NativeDialoguePorts, home: '' }));
vi.mock('node:os', async (original) => {
  const module = await original<typeof import('node:os')>();
  const homedir = () => route.home || process.env.HOME!;
  return { ...module, homedir, default: { ...module, homedir } };
});
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  captureResearchToolParentForProject: vi.fn(),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => route.ports[key as keyof NativeDialoguePorts] },
  ),
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('no provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('no provider');
  },
}));
vi.mock('../../main/db/settingMdIndexer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/db/settingMdIndexer')>()),
  reindexSettingMd: async () => true,
  reindexAllSettingMd: async () => ({}),
}));
vi.mock('../../main/ipc/gitIpc', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async () => ({ oid: '1'.repeat(40) }),
}));
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { chapterIdOfChapterFilePath } from '../../main/db/mentionLedgerDegrade';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { readScenePlans } from '../../main/narrativeTime/scenePlanService';
import { authorCarrier } from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';

const hosts: ClosureDialogueHost[] = [],
  roots: string[] = [],
  aborts: AbortController[] = [];
afterEach(async () => {
  for (const abort of aborts.splice(0)) abort.abort();
  while (hosts.length) await hosts.pop()!.close();
  for (const root of roots.splice(0)) revokePath(root);
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  __clearGatewayServicesForTest();
  closeDb();
});

/** Shared three-episode project with distinctive secrets: EARLIER (ordinal 0, reader-eligible at a
 *  target of ordinal 1), TARGET (ordinal 1), FUTURE (ordinal 2 — must never escape a bounded read). */
const FUTURE_SECRET = 'FUTURE_SECRET_9D3F';
const FUTURE_SCENE_SECRET = 'FUTURE_SCENE_SECRET_7A21';
const EARLIER_BODY = 'EARLIER_BODY_1C0E';
const TARGET_BODY = 'TARGET_BODY_4B55';
const RULES_MARKER = 'RULES_MARKER_8E77';
const MAGIC_MARKER = 'MAGIC_SPOILER_MARKER_5C11';
const NOTES_MARKER = 'NOTES_MARKER_3FA2';
const GUIDANCE = '请通过作者问题';

function writeRawScopeProject(root: string, title: string): string {
  const doc = createEmptyProjectDocument(title);
  doc.episode_outlines = episodeOutlinesSchema.parse([
    { id: 'ep-early', index: 0, title: 'Earlier', chapterId: 'early' },
    { id: 'ep-target', index: 1, title: 'Target', chapterId: 'target' },
    { id: 'ep-future', index: 2, title: 'Future', chapterId: 'future' },
  ]);
  doc.novel = {
    chapters: ['early', 'target', 'future'].map((id, index) => ({
      id,
      title: id,
      sort_order: index,
      sections: [{ id: `section-${id}`, sort_order: 0, content_file: `chapters/${id}.md` }],
    })),
  };
  doc.scene_graph = {
    nodes: [
      // role/topology_role/displacement/visibility：schema 已收要求的字段（值 = Zod default 同值，
      // 纯类型满足，运行时语义与旧 fixture 一致）。
      {
        id: 'scene-early',
        lineTags: ['main'],
        episodeId: 'ep-early',
        storyTime: 1,
        presentationOrder: { chapter: 0, pos: 0 },
        summary: `开场 EARLY_SCENE ${EARLIER_BODY}`,
        role: 'normal',
      },
      {
        id: 'scene-target',
        lineTags: ['main'],
        episodeId: 'ep-target',
        storyTime: 5,
        presentationOrder: { chapter: 1, pos: 0 },
        summary: `目标章场景 ${TARGET_BODY}`,
        role: 'normal',
      },
      {
        id: 'scene-future',
        lineTags: ['main'],
        episodeId: 'ep-future',
        storyTime: 9,
        presentationOrder: { chapter: 2, pos: 0 },
        summary: `未来揭示 ${FUTURE_SCENE_SECRET}`,
        role: 'normal',
      },
    ],
    edges: [
      { id: 'edge-early', from: 'scene-early', to: 'scene-target', type: 'CAUSAL' },
      { id: 'edge-future', from: 'scene-target', to: 'scene-future', type: 'CAUSAL' },
    ],
    lines: [
      {
        id: 'main',
        name: '主线',
        topology_role: 'converging',
        displacement: 'none',
        visibility: { status: 'open' },
      },
    ],
    art_overrides: [],
    version: 0,
    updatedBy: 'user',
  };
  saveProject(root, doc);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(root, 'chapters/early.md'),
    `---\norder: 0\ntitle: early\n---\n\n早前章正文 ${EARLIER_BODY}\n`,
  );
  writeFileSync(
    path.join(root, 'chapters/target.md'),
    `---\norder: 1\ntitle: target\n---\n\n目标章正文 ${TARGET_BODY}\n`,
  );
  writeFileSync(
    path.join(root, 'chapters/future.md'),
    `---\norder: 2\ntitle: future\n---\n\n未来章正文 ${FUTURE_SECRET}\n`,
  );
  mkdirSync(path.join(root, 'settings'));
  // r6：settings/** 是项目长篇设定散文（settingMdPaths producer 递归索引 settings/magic/…
  // 与 settings/lore/…），不是已证非叙事域——两个 spoiler 锚点锚定未分类操作数语义。
  writeFileSync(
    path.join(root, 'settings/rules.md'),
    `---\nid: rules\n---\n# Rules\n\n${RULES_MARKER} 设定散文\n`,
  );
  writeFileSync(
    path.join(root, 'settings/magic.md'),
    `---\nid: magic\n---\n# Magic\n\n${MAGIC_MARKER} 长篇魔法设定散文\n`,
  );
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
  // Sanity: the chapters/ operand classifier is the same one the read gate reuses.
  expect(
    chapterIdOfChapterFilePath(path.join(root, 'chapters/future.md'), path.resolve(root)),
  ).toBe('future');
  return doc.meta.id;
}

it('bounded reader raw reads only expose eligible narrative sources through the real wrapper', async () => {
  // No-scope probes first (wrapper-level, no native turn): every raw operand — narrative sources
  // AND unclassified settings/notes prose — must fail closed with actionable question guidance
  // (r6: no scope-free domain).
  const probeRoot = mkdtempSync(path.join(tmpdir(), 'raw-scope-probe-'));
  roots.push(probeRoot);
  allowPath(probeRoot);
  writeRawScopeProject(probeRoot, 'Raw scope probe');
  const probeFile = await handleToolExecute({
    toolId: 'read_file',
    params: { filePath: 'chapters/future.md' },
    projectDir: probeRoot,
    sessionId: 'probe-no-scope',
    abort: new AbortController().signal,
  });
  expect(probeFile.output, JSON.stringify(probeFile)).not.toContain(FUTURE_SECRET);
  expect(probeFile.output).toContain(GUIDANCE);
  expect(probeFile.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
  const probeSearch = await handleToolExecute({
    toolId: 'search',
    params: { query: FUTURE_SECRET },
    projectDir: probeRoot,
    sessionId: 'probe-no-scope',
    abort: new AbortController().signal,
  });
  expect(probeSearch.output, JSON.stringify(probeSearch)).not.toContain(FUTURE_SECRET);
  expect(probeSearch.output).not.toContain('chapters/future.md');
  // r6：无范围 settings 读不再正极（撤销「托管 craft-config 域」豁免）——未分类操作数拒。
  const probeRules = await handleToolExecute({
    toolId: 'read_file',
    params: { filePath: 'settings/rules.md' },
    projectDir: probeRoot,
    sessionId: 'probe-no-scope',
    abort: new AbortController().signal,
  });
  expect(probeRules.metadata, JSON.stringify(probeRules)).toMatchObject({
    ok: false,
    reason: 'operand-domain-unverified',
    readContextStatus: 'unavailable',
  });
  expect(probeRules.output, JSON.stringify(probeRules)).not.toContain(RULES_MARKER);
  // r6：无范围 settings/magic 检索负极——命中与文件名都不得泄漏。
  const probeSearchMagic = await handleToolExecute({
    toolId: 'search',
    params: { query: MAGIC_MARKER },
    projectDir: probeRoot,
    sessionId: 'probe-no-scope',
    abort: new AbortController().signal,
  });
  expect(probeSearchMagic.output, JSON.stringify(probeSearchMagic)).not.toContain(MAGIC_MARKER);
  expect(probeSearchMagic.output, JSON.stringify(probeSearchMagic)).not.toContain('magic.md');
  // r4 P7b + r6（no-scope listing）：静默只列合格项——无范围下合格集为空；未来章名、
  // settings 目录（空集不是安全域证明）、不含合格后代的目录（chapters/）都不得出现
  //（非递归列根 = 仅直接子项）。
  const probeList = await handleToolExecute({
    toolId: 'list_files',
    params: { dirPath: '.' },
    projectDir: probeRoot,
    sessionId: 'probe-no-scope',
    abort: new AbortController().signal,
  });
  expect(probeList.output, JSON.stringify(probeList)).not.toContain('future');
  expect(probeList.output, JSON.stringify(probeList)).not.toContain('chapters/');
  expect(probeList.output, JSON.stringify(probeList)).not.toContain('settings/');
  expect(probeList.metadata).toMatchObject({ count: 0 });
  const probeGraph = await handleToolExecute({
    toolId: 'scene_graph_read',
    params: {},
    projectDir: probeRoot,
    sessionId: 'probe-no-scope',
    abort: new AbortController().signal,
  });
  expect(probeGraph.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
  expect(probeGraph.output).not.toContain(FUTURE_SCENE_SECRET);

  // The probe phase's ensureProject opened the machine registry under the real (redirected) HOME
  // and the db module caches that open handle; reset it so the main phase below reopens under the
  // mocked home (captureAuthorProfileTarget requires <home>/.orison/data/projects.db there).
  closeDb();

  route.home = mkdtempSync(path.join(tmpdir(), 'raw-scope-home-'));
  const root = path.join(route.home, 'work');
  mkdirSync(root);
  roots.push(root);
  allowPath(root);
  writeRawScopeProject(root, 'Raw scope bounded reader');
  const profilePath = path.join(route.home, '.closure/author_profile.md');
  mkdirSync(path.dirname(profilePath), { recursive: true });
  writeFileSync(profilePath, 'Author preface\n');
  _setAuthorProfilePathForTest(profilePath);
  const identity = resolveProjectWorkIdentity(root);
  if (!identity.ok) throw new Error(identity.errorKind);
  const readChoices = [
    {
      episodeId: 'ep-target',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'reader' as const,
      },
    },
  ];

  const ref = { keyId: 'owned', modelId: 'bounded' };
  setTaskSlotResolver(() => ref);
  registerBuiltinTools();
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  let phase = 1,
    calls = 0,
    done = false,
    failure: unknown;
  let original: PiNativeOperationRef | undefined;
  // Empirical probe (raw-read macro): what does the REAL readNativeReadContext return when called
  // from inside a live chapter_read occurrence? Recorded, never asserted — it decides whether the
  // wrapper can port-resolve mid-occurrence (always-current selection) or must fall back to the
  // turn memo (and report the minimal host seam for memo-currentness repair).
  let chapterProbe: unknown;
  const results: Record<string, Awaited<ReturnType<typeof handleToolExecute>>> = {};
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      if (!original) {
        // Lazy capture of this turn's operation ref (composition pattern).
        try {
          const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
            readonly: true,
          });
          try {
            const row = db
              .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid DESC LIMIT 1')
              .get() as { binding_json: string };
            const revisions = JSON.parse(row.binding_json).authority.revisions;
            const snapshot = JSON.parse(revisions['closure.operation']);
            original = {
              projectPath: root,
              sessionId: snapshot.sessionId,
              originalRequestId: snapshot.originalRequestId,
            };
          } finally {
            db.close();
          }
        } catch {
          /* binding row not yet visible; the next dispatch retries */
        }
      }
      const response = {
        model: 'bounded',
        text: 'Done.',
        finishReason: 'stop' as const,
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      };
      const tool = (id: string, name: string, args: Record<string, unknown>) => ({
        ...response,
        finishReason: 'tool_use' as const,
        toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
      });
      if (phase === 1) {
        if (calls === 1)
          return tool('scope', 'ask_author', {
            question: '本次查询按哪个阅读范围准备依据？',
            readContextChoices: readChoices,
          });
        if (calls === 2) return tool('sgr-default', 'inspect_plot', { mode: 'scene_graph' });
        if (calls === 3)
          return tool('qs-control', 'recall_story', { mode: 'search', query: '早期' });
        if (calls === 4)
          return tool('cr-future', 'read_chapters', { mode: 'full_text', chapterId: 'future' });
        return response;
      }
      // Turn 2 (fresh session — the eligible-side positives): re-qualify a bounded reader scope
      // through a second REAL question/answer, then read only eligible sources.
      if (calls === 1)
        return tool('scope2', 'ask_author', {
          question: '同样按有界读者范围准备查证。',
          readContextChoices: readChoices,
        });
      if (calls === 2) return tool('sgr-turn2', 'inspect_plot', { mode: 'scene_graph' });
      if (calls === 3)
        return tool('cr-early', 'read_chapters', { mode: 'full_text', chapterId: 'early' });
      return response;
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'raw-scope-owned',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => identity.identity,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  hosts.push(host);
  route.ports = host.ports;
  const runtime = createWorkflowRuntime({
    nativeDialogue: {
      ...host.ports,
      captureNativeAuthorOperation: (input) => {
        const token = captureNativeAuthorOperation(input, { planId: 'owned' }, () => ({
          ceilingTokens: 1000000,
        }));
        if (token) captureNativeOrdinarySource(token, root);
        return token;
      },
    },
    generate: async () => {
      throw new Error('no second model runner');
    },
  });
  const session = runtime.createSession({
    agentName: 'formal-author',
    projectPath: root,
    mode: 'discussion',
  });
  const abort = new AbortController();
  aborts.push(abort);
  setExecuteToolFn(async (id, args, ctx) => {
    if (id === 'chapter_read' && ctx.nativeTurnReference?.originalRequestId) {
      // In-occurrence resolve probe (see declaration above).
      try {
        chapterProbe = await route.ports.readNativeReadContext!({
          projectPath: ctx.projectDir,
          sessionId: ctx.nativeTurnReference.sessionId ?? ctx.sessionId,
          source: 'ordinary',
          originalRequestId: ctx.nativeTurnReference.originalRequestId,
          toolOccurrence: ctx.nativeTurnReference.toolOccurrence,
        });
      } catch (error) {
        chapterProbe = { probeError: String(error) };
      }
    }
    const result = await handleToolExecute({
      toolId: id,
      params: args as Record<string, unknown>,
      ...ctx,
    });
    // Key by tool name + dispatch ordinal (the injected ExecuteToolFn receives the tool NAME, and
    // sequential single-toolCall rounds make `calls` the unique round id).
    if (id !== 'ask_author') results[`${id}#${phase}.${calls}`] = result;
    // Retired legacy raw-read handlers (Wave 6: no longer exposed on the model surface) remain
    // defended at handleToolExecute; probe them under the exact same live nativeTurnReference.
    if (id === 'scene_graph_read' && phase === 1 && calls === 2) {
      results['read_file#future'] = await handleToolExecute({
        toolId: 'read_file',
        params: { filePath: 'chapters/future.md' },
        ...ctx,
      });
      results['search#secret'] = await handleToolExecute({
        toolId: 'search',
        params: { query: FUTURE_SECRET },
        ...ctx,
      });
      results['read_file#aggregate'] = await handleToolExecute({
        toolId: 'read_file',
        params: { filePath: 'project.yaml' },
        ...ctx,
      });
    } else if (id === 'scene_graph_read' && phase === 2 && calls === 2) {
      results['read_file#early'] = await handleToolExecute({
        toolId: 'read_file',
        params: { filePath: 'chapters/early.md' },
        ...ctx,
      });
      results['read_file#rules'] = await handleToolExecute({
        toolId: 'read_file',
        params: { filePath: 'settings/rules.md' },
        ...ctx,
      });
      results['list_files#bounded'] = await handleToolExecute({
        toolId: 'list_files',
        params: { dirPath: '.', recursive: true },
        ...ctx,
      });
      results['search#early'] = await handleToolExecute({
        toolId: 'search',
        params: { query: EARLIER_BODY },
        ...ctx,
      });
      results['read_file#runtime'] = await handleToolExecute({
        toolId: 'read_file',
        params: { filePath: '.closure/runtime/pi-durable.sqlite' },
        ...ctx,
      });
    }
    return result;
  });
  const run = runtime.streamMessage({
    sessionId: session.id,
    content:
      'Select the bounded reader scope, then read chapters, search the secret, read the scene graph, the aggregate, query story, and read chapters via chapter_read.',
    runPlan: { planId: 'owned' },
    abortSignal: abort.signal,
    sendEvent: () => undefined,
  });
  void run.then(
    () => {
      done = true;
    },
    (error) => {
      failure = error;
      done = true;
    },
  );

  // Dispatch 1 parks on the REAL ask_author read-context question; answer through the real ports.
  const scopeQuestion: PendingQuestionState | undefined = await vi.waitFor(
    () => {
      if (failure) throw new Error(JSON.stringify({ failure: String(failure), calls }));
      const found = runtime
        .listPendingQuestions(session.id)
        .find((question) => question.readContextQuestion !== undefined);
      if (!found) throw new Error('read-context question not pending yet');
      return found;
    },
    { timeout: 5000 },
  );
  if (
    !scopeQuestion.readContextQuestion ||
    !scopeQuestion.candidates ||
    scopeQuestion.candidates.length === 0
  ) {
    throw new Error(`read-context question incomplete: ${JSON.stringify(scopeQuestion)}`);
  }
  const scopeAnswer = {
    kind: 'candidate' as const,
    index: 0,
    text: scopeQuestion.candidates[0].headline,
  };
  await host.ports.answerNativeReadContextQuestion!({
    projectPath: root,
    sessionId: session.id,
    ref: scopeQuestion.readContextQuestion,
    answer: scopeAnswer,
  });
  runtime.resolveQuestion(session.id, scopeQuestion.questionId, scopeAnswer);
  await run.catch((error) => {
    failure = error;
  });
  // Turn 1's handler-level refusals are plain tool results (isError=false), so the plain-tool
  // refusal rounds (2/5) continue the turn normally. Only the chapter_read round runs on the
  // native-operation (occurrence) lane, and per the actual host lifecycle the next model
  // admission after it is denied with tool-error-rounds — the same designed fail-close the
  // composition template asserts at its dispatch 6 (scenePlanToolsComposition): the turn stops
  // there and the faulted generation never ran. The refusal results themselves are recorded
  // above; the assertions below pin exact model-visible refusals and no-effect.
  if (failure !== undefined) {
    expect(calls).toBe(4);
    expect(String(failure), JSON.stringify({ calls, results, chapterProbe })).toContain(
      'native-chapter-source-occurrence-unsettled',
    );
  } else {
    expect(calls).toBeGreaterThanOrEqual(4);
  }

  // ── Negatives: nothing from the future episode may reach the model. ──
  const dump = () => JSON.stringify({ calls, results, chapterProbe });
  expect(results['read_file#future']!.output, dump()).not.toContain(FUTURE_SECRET);
  expect(results['read_file#future']!.output, dump()).toContain(GUIDANCE);
  expect(results['read_file#future']!.metadata).toMatchObject({
    ok: false,
    readContextStatus: 'unavailable',
  });
  expect(results['search#secret']!.output, dump()).not.toContain(FUTURE_SECRET);
  expect(results['search#secret']!.output, dump()).not.toContain('chapters/future.md');
  expect(results['scene_graph_read#1.2']!.output, dump()).not.toContain(FUTURE_SCENE_SECRET);
  expect(results['scene_graph_read#1.2']!.output, dump()).not.toContain('scene-future');
  expect(results['scene_graph_read#1.2']!.output, dump()).not.toContain('edge-future');
  expect(results['read_file#aggregate']!.output, dump()).not.toContain(FUTURE_SCENE_SECRET);
  expect(results['read_file#aggregate']!.output, dump()).not.toContain(FUTURE_SECRET);
  expect(results['read_file#aggregate']!.metadata, dump()).toMatchObject({
    ok: false,
    readContextStatus: 'unavailable',
  });
  expect(results['query_story#1.3']!.output, dump()).not.toContain(FUTURE_SECRET);
  expect(results['chapter_read#1.4']!.output, dump()).not.toContain(FUTURE_SECRET);
  expect(results['chapter_read#1.4']!.output, dump()).toContain(GUIDANCE);
  // ── Positive: the bounded scene projection keeps the eligible earlier scene fully useful. ──
  expect(results['scene_graph_read#1.2']!.output, dump()).toContain('scene-early');
  expect(results['scene_graph_read#1.2']!.output, dump()).toContain(EARLIER_BODY);
  // r4 P5：有界投影带 boundedProjection 标记（真实有界覆盖，不冒充全书）；lineTags 不悬垂。
  expect(results['scene_graph_read#1.2']!.output, dump()).toContain('boundedProjection');
  expect(results['scene_graph_read#1.2']!.output, dump()).not.toContain('lineTags');
  // r6 P8：真实 wrapper 的默认场景读取带诚实文本引用时间标注（非 as-of-T 事实；as-of-T
  // 走 query_world_state）。boundT 由真实选择决定——断言 number 或 'unknown' 的诚实形态。
  expect(results['scene_graph_read#1.2']!.metadata, dump()).toMatchObject({
    temporalReference: {
      reference: 'textual',
      eventQualification: 'temporal-event-qualification-unverified',
    },
  });
  const boundT4 = (
    results['scene_graph_read#1.2']!.metadata as
      | { temporalReference?: { boundT?: unknown } }
      | undefined
  )?.temporalReference?.boundT;
  expect(typeof boundT4 === 'number' || boundT4 === 'unknown', dump()).toBe(true);

  // ── Turn 2 (fresh session/conversation): the eligible-side positives through a second REAL
  // question/answer. The occurrence-lane chapter_read is dispatched LAST so every plain-tool
  // positive is recorded before the turn's terminal round either way. ──
  phase = 2;
  calls = 0;
  const session2 = runtime.createSession({
    agentName: 'formal-author',
    projectPath: root,
    mode: 'discussion',
  });
  let failure2: unknown;
  const run2 = runtime.streamMessage({
    sessionId: session2.id,
    content:
      'Qualify the same bounded reader scope, then read the eligible earlier chapter and rules, search the earlier body, read the internal runtime file, and read the earlier chapter via chapter_read.',
    runPlan: { planId: 'owned' },
    abortSignal: abort.signal,
    sendEvent: () => undefined,
  });
  void run2.then(
    () => {
      done = true;
    },
    (error) => {
      failure2 = error;
      done = true;
    },
  );
  const scopeQuestion2 = await vi.waitFor(
    () => {
      if (failure2) throw new Error(JSON.stringify({ failure2: String(failure2), calls }));
      const found = runtime
        .listPendingQuestions(session2.id)
        .find((question) => question.readContextQuestion !== undefined);
      if (!found) throw new Error('turn-2 read-context question not pending yet');
      return found;
    },
    { timeout: 5000 },
  );
  if (
    !scopeQuestion2.readContextQuestion ||
    !scopeQuestion2.candidates ||
    scopeQuestion2.candidates.length === 0
  ) {
    throw new Error(`turn-2 read-context question incomplete: ${JSON.stringify(scopeQuestion2)}`);
  }
  const scopeAnswer2 = {
    kind: 'candidate' as const,
    index: 0,
    text: scopeQuestion2.candidates[0].headline,
  };
  await host.ports.answerNativeReadContextQuestion!({
    projectPath: root,
    sessionId: session2.id,
    ref: scopeQuestion2.readContextQuestion,
    answer: scopeAnswer2,
  });
  runtime.resolveQuestion(session2.id, scopeQuestion2.questionId, scopeAnswer2);
  await run2.catch((error) => {
    failure2 = error;
  });
  // Eligible narrative sources stay fully useful (pagination metadata intact, filenames visible
  // to eligible search); the internal .closure runtime file fails closed under a bounded scope.
  expect(results['read_file#early']!.output, dump()).toContain(EARLIER_BODY);
  expect(
    results['read_file#early']!.metadata?.hasMore === undefined ||
      results['read_file#early']!.metadata?.hasMore === false,
  ).toBe(true);
  // r6：有界读者范围下 settings 读拒（未分类操作数无已证投影）；无字节返回。
  expect(results['read_file#rules']!.metadata, dump()).toMatchObject({
    ok: false,
    reason: 'operand-domain-unverified',
    readContextStatus: 'unavailable',
  });
  expect(results['read_file#rules']!.output, dump()).not.toContain(RULES_MARKER);
  // r4 P7b（真实 wrapper 收购合格的 bounded listing）+ r6：wrapper 为 list_files 做同款
  // best-effort 范围收购 → handler 拿到合格范围 → 静默只列合格项。early 章在列；未来章名、
  // 聚合 project.yaml、settings（有界范围下未分类，目录无合格后代）都不在列。
  const listed = results['list_files#bounded']!;
  expect(listed.output, dump()).toContain('chapters/early.md');
  expect(listed.output, dump()).toContain('chapters/');
  expect(listed.output, dump()).not.toContain('future');
  expect(listed.output, dump()).not.toContain('project.yaml');
  expect(listed.output, dump()).not.toContain('settings');
  expect(listed.output, dump()).not.toContain('rules');
  expect(listed.metadata, dump()).toMatchObject({ count: 2 });
  // (Path-separator-agnostic: the search formatter renders Windows separators.)
  expect(results['search#early']!.output.replace(/\\/g, '/'), dump()).toContain(
    'chapters/early.md',
  );
  expect(results['search#early']!.output, dump()).toContain(EARLIER_BODY);
  expect(results['read_file#runtime']!.output, dump()).not.toContain('SQLite format 3');
  expect(results['read_file#runtime']!.metadata, dump()).toMatchObject({
    ok: false,
    readContextStatus: 'unavailable',
  });
  // Author target-pre-edit is NOT inherited by a bounded reader: the target chapter itself stays
  // out of reach (reader POV has no target-pre-edit exception).
  expect(results['chapter_read#2.3']!.output, dump()).toContain(EARLIER_BODY);
  expect(results['chapter_read#2.3']!.output, dump()).not.toContain(TARGET_BODY);
  // The only permitted turn-2 end states: the same designed post-occurrence admission stop
  // (calls stops at the chapter_read dispatch) or clean completion of the final answer.
  if (failure2 !== undefined) {
    expect(String(failure2), dump()).toContain('tool-error-rounds');
    expect(calls, dump()).toBe(3);
  } else {
    expect(calls, dump()).toBeGreaterThanOrEqual(3);
  }
}, 60000);

it('same-operation ask_author B invalidates the memoized whole-book scope for the plan commit', async () => {
  route.home = mkdtempSync(path.join(tmpdir(), 'raw-scope-ab-home-'));
  const root = path.join(route.home, 'work');
  mkdirSync(root);
  roots.push(root);
  allowPath(root);
  const metaId = writeRawScopeProject(root, 'Raw scope A then B');
  const profilePath = path.join(route.home, '.closure/author_profile.md');
  mkdirSync(path.dirname(profilePath), { recursive: true });
  writeFileSync(profilePath, 'Author preface\n');
  _setAuthorProfilePathForTest(profilePath);
  const identity = resolveProjectWorkIdentity(root);
  if (!identity.ok) throw new Error(identity.errorKind);
  const before = readFileSync(path.join(root, 'project.yaml'));
  const basis = await readScenePlans(root);
  if (!basis.ok) throw new Error(basis.message);
  const request = {
    expectedSource: basis.source,
    operation: {
      kind: 'replace' as const,
      next: authorCarrier(metaId),
      bindings: [{ sceneId: 'scene-early', planId: 'point' }],
    },
  };
  const wholeBookChoices = [
    {
      episodeId: 'ep-early',
      selection: {
        version: 1 as const,
        hBoundary: 'whole-book-author-plan' as const,
        pov: 'author' as const,
      },
    },
  ];
  const boundedChoices = [
    {
      episodeId: 'ep-target',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'reader' as const,
      },
    },
  ];

  const ref = { keyId: 'owned', modelId: 'bounded' };
  setTaskSlotResolver(() => ref);
  registerBuiltinTools();
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  let calls = 0,
    done = false,
    failure: unknown,
    published = false;
  // Empirical probe: mid-occurrence readNativeReadContext with the memo's expected hash, captured
  // from inside the planChange occurrence itself. Recorded, never asserted — the seam decision
  // input for memo-currentness repair (generic resolve() runs validateSource first, and the
  // occurrence's own live row is exactly the drift it watches for).
  let commitProbe: unknown;
  let memoAHash: string | undefined;
  const results: Record<string, Awaited<ReturnType<typeof handleToolExecute>>> = {};
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      const response = {
        model: 'bounded',
        text: 'Done.',
        finishReason: 'stop' as const,
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      };
      const tool = (id: string, name: string, args: Record<string, unknown>) => ({
        ...response,
        finishReason: 'tool_use' as const,
        toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
      });
      const grant = {
        id: 'formal-scope',
        text: 'Apply the author time-plan change?',
        expectedRevision: 0,
        scope: {
          taskId: 'placeholder',
          goal: 'Author plan update',
          targets: [{ domain: 'field', id: 'scene_graph' }],
          toolIds: ['scene_graph_update'],
          termination: { kind: 'task', taskId: 'placeholder' },
        },
      };
      if (calls === 1)
        return tool('scope-a', 'ask_author', {
          question: '先按全书作者计划准备。',
          readContextChoices: wholeBookChoices,
        });
      if (calls === 2) return tool('formal', 'workbench_request_execution', grant);
      if (calls === 3)
        return tool('discover-sgu', 'discover_tools', { toolIds: ['scene_graph_update'] });
      if (calls === 4)
        return tool('plan-read', 'inspect_plot', { mode: 'scene_graph', authorPlans: true });
      if (calls === 5) return tool('default-read', 'inspect_plot', { mode: 'scene_graph' });
      if (calls === 6)
        return tool('scope-b', 'ask_author', {
          question: '改按有界读者范围查证。',
          readContextChoices: boundedChoices,
        });
      if (calls === 7) return tool('commit', 'scene_graph_update', { planChange: request });
      return response;
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'raw-scope-ab-owned',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => identity.identity,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  hosts.push(host);
  route.ports = host.ports;
  const runtime = createWorkflowRuntime({
    nativeDialogue: {
      ...host.ports,
      captureNativeAuthorOperation: (input) => {
        const token = captureNativeAuthorOperation(input, { planId: 'owned' }, () => ({
          ceilingTokens: 1000000,
        }));
        if (token) captureNativeOrdinarySource(token, root);
        return token;
      },
    },
    generate: async () => {
      throw new Error('no second model runner');
    },
  });
  const session = runtime.createSession({
    agentName: 'formal-author',
    projectPath: root,
    mode: 'discussion',
  });
  const abort = new AbortController();
  aborts.push(abort);
  setExecuteToolFn(async (id, args, ctx) => {
    if (id === 'workbench_request_execution') {
      const actual = await host.ports.requestNativeWorkbenchExecution!({
        ...(args as object),
        projectPath: ctx.projectDir,
        sessionId: ctx.sessionId,
      } as Parameters<NonNullable<typeof host.ports.requestNativeWorkbenchExecution>>[0]);
      published = true;
      return { title: id, output: JSON.stringify(actual) };
    }
    if (
      id === 'scene_graph_read' &&
      (args as { authorPlans?: unknown }).authorPlans === true &&
      ctx.nativeTurnReference?.originalRequestId &&
      !memoAHash
    ) {
      // Out-of-occurrence resolve of the SAME tuple the wrapper uses: captures memo A's hash.
      try {
        const resolved = (await route.ports.readNativeReadContext!({
          projectPath: ctx.projectDir,
          sessionId: ctx.nativeTurnReference.sessionId ?? ctx.sessionId,
          source: 'ordinary',
          originalRequestId: ctx.nativeTurnReference.originalRequestId,
          toolOccurrence: ctx.nativeTurnReference.toolOccurrence,
        })) as { status?: string; context?: NativeReadContext };
        if (resolved?.status === 'qualified' && resolved.context)
          memoAHash = resolved.context.contextSha256;
      } catch {
        /* recorded via memoAHash staying undefined */
      }
    }
    if (id === 'scene_graph_update' && ctx.nativeTurnReference?.originalRequestId) {
      // In-occurrence probe at the commit itself, with memo A's expected hash.
      try {
        commitProbe = await route.ports.readNativeReadContext!({
          projectPath: ctx.projectDir,
          sessionId: ctx.nativeTurnReference.sessionId ?? ctx.sessionId,
          source: 'ordinary',
          originalRequestId: ctx.nativeTurnReference.originalRequestId,
          toolOccurrence: ctx.nativeTurnReference.toolOccurrence,
          ...(memoAHash ? { expectedContextSha256: memoAHash } : {}),
        });
      } catch (error) {
        commitProbe = { probeError: String(error), memoAHash };
      }
    }
    if (id === 'scene_graph_update' && calls === 7) {
      // r6 ruling 2 负极：B（有界读者）在原 originalRequestId 内取代 memo A 后的 settings 读——
      // 过期权威下不得返回字节（live context check，非词法文件名沿用）。
      results['read_file#b'] = await handleToolExecute({
        toolId: 'read_file',
        params: { filePath: 'settings/rules.md' },
        ...ctx,
      });
    }
    const result = await handleToolExecute({
      toolId: id,
      params: args as Record<string, unknown>,
      ...ctx,
    });
    if (id !== 'ask_author' && id !== 'workbench_request_execution')
      results[`${id}#${calls}`] = result;
    if (id === 'scene_graph_read' && calls === 5) {
      // r6 ruling 1 替换正极：真 native 整书作者计划×作者读未分类设定散文（A 仍现行）。
      results['read_file#author'] = await handleToolExecute({
        toolId: 'read_file',
        params: { filePath: 'settings/rules.md' },
        ...ctx,
      });
    }
    return result;
  });
  const run = runtime.streamMessage({
    sessionId: session.id,
    content:
      'Ask for the whole-book author scope, get the grant, read the plan, read the structure, read the rules settings file, then ask again for a bounded reader scope, retry the rules read, and commit the prepared plan change.',
    runPlan: { planId: 'owned' },
    abortSignal: abort.signal,
    sendEvent: () => undefined,
  });
  void run.then(
    () => {
      done = true;
    },
    (error) => {
      failure = error;
      done = true;
    },
  );

  const answerScope = async (): Promise<PendingQuestionState> =>
    vi.waitFor(
      () => {
        if (failure) throw new Error(JSON.stringify({ failure: String(failure), calls }));
        const found = runtime
          .listPendingQuestions(session.id)
          .find((question) => question.readContextQuestion !== undefined);
        if (!found) throw new Error('read-context question not pending yet');
        return found;
      },
      { timeout: 5000 },
    );
  const questionA = await answerScope();
  if (
    !questionA.readContextQuestion ||
    !questionA.candidates ||
    questionA.candidates.length === 0
  ) {
    throw new Error(`question A incomplete: ${JSON.stringify(questionA)}`);
  }
  const answerA = { kind: 'candidate' as const, index: 0, text: questionA.candidates[0].headline };
  await host.ports.answerNativeReadContextQuestion!({
    projectPath: root,
    sessionId: session.id,
    ref: questionA.readContextQuestion,
    answer: answerA,
  });
  runtime.resolveQuestion(session.id, questionA.questionId, answerA);

  await vi.waitFor(
    () => {
      if (done && !published) throw new Error(String(failure));
      expect(published).toBe(true);
    },
    { timeout: 5000 },
  );
  const authority = await host.ports.readNativeWorkbench!({
    projectPath: root,
    sessionId: session.id,
  });
  await host.ports.answerNativeWorkbenchExecution!({
    projectPath: root,
    sessionId: session.id,
    id: 'actual-author-answer',
    questionId: 'formal-scope',
    allow: true,
    text: 'Yes, exactly the specified target.',
    scope: authority!.question!.proposedScope,
    expectedRevision: authority!.revision,
  });
  await runtime.refreshWorkbenchAuthority(session.id);
  runtime.resolveQuestion(session.id, 'workbench-execution:formal-scope', {
    kind: 'write',
    text: 'Yes, exactly the specified target.',
  });

  // Dispatch 6 parks on ask_author B — a distinct live selection in the SAME originalRequestId.
  const questionB = await answerScope();
  if (
    !questionB.readContextQuestion ||
    !questionB.candidates ||
    questionB.candidates.length === 0
  ) {
    throw new Error(`question B incomplete: ${JSON.stringify(questionB)}`);
  }
  const answerB = { kind: 'candidate' as const, index: 0, text: questionB.candidates[0].headline };
  await host.ports.answerNativeReadContextQuestion!({
    projectPath: root,
    sessionId: session.id,
    ref: questionB.readContextQuestion,
    answer: answerB,
  });
  runtime.resolveQuestion(session.id, questionB.questionId, answerB);
  await run.catch((error) => {
    failure = error;
  });
  // The commit round's mid-occurrence resolve genuinely observed source-changed (selection B
  // superseded memo A in the same originalRequestId) and refused. Per the native source-basis
  // lifecycle that observation fail-closes the turn at the next model admission — the same
  // designed stop the composition template asserts (scenePlanToolsComposition.test.ts:258): the
  // faulted generation never ran, calls stops at the commit dispatch. The refusal result itself
  // is already recorded above; the assertions below pin refusal + no-effect.
  expect(String(failure), JSON.stringify({ calls, results, commitProbe, memoAHash })).toContain(
    'native-chapter-source-occurrence-unsettled',
  );
  expect(calls).toBe(7);

  const dump = () => JSON.stringify({ calls, results, commitProbe, memoAHash });
  // A-era positives: the plan read qualified and the default structural read stayed useful under
  // the whole-book author scope.
  expect(results['scene_graph_read#4']!.metadata, dump()).toMatchObject({
    type: 'author_time_plan_read',
    ok: true,
  });
  expect(results['scene_graph_read#5']!.output, dump()).toContain('scene-early');
  expect(results['scene_graph_read#5']!.output, dump()).toContain('scene-future');
  // r6：整书作者计划×作者 = 未分类操作数唯一合格形态——A 现行时 settings 散文真可读
  //（真 native 正极，替代 r5 的无范围 settings 正极）。
  expect(results['read_file#author']!.output, dump()).toContain(RULES_MARKER);
  // r6：B 答复后的 settings 读——同 originalRequestId 内旧 memo A 不再是权威，无字节返回。
  expect(results['read_file#b']!.metadata, dump()).toMatchObject({
    ok: false,
    readContextStatus: 'unavailable',
  });
  expect(results['read_file#b']!.output, dump()).not.toContain(RULES_MARKER);
  // The commit ran AFTER selection B (bounded reader) was answered in the same operation: the
  // whole-book memo A must not be consumable — no commit, no plan carrier persisted.
  expect(results['scene_graph_update#7']!.metadata?.type, dump()).not.toBe(
    'author_time_plan_commit',
  );
  expect(results['scene_graph_update#7']!.metadata?.status, dump()).not.toBe('committed');
  expect(results['scene_graph_update#7']!.effectEvidence, dump()).toBeUndefined();
  expect(readFileSync(path.join(root, 'project.yaml')).equals(before), dump()).toBe(true);
  expect(readFileSync(path.join(root, 'project.yaml')).toString(), dump()).not.toContain(
    'narrativeTime',
  );
  expect(existsSync(path.join(root, '.closure/runtime/pi-durable.sqlite'))).toBe(true);
}, 60000);

// ── r4 D4 matrix leaf（P7b listing × P9 operand-domain × P3 whole-book×author × P6 pre-edit 三元组）──
// Handler-level（mirror scenePlanTools 的 direct-handler + schema-parsed context 信任边界模式）：
// 范围经 nativeReadContextSchema.parse 构造（transport 契约同一 Zod），handler/classifier 是
// 被测真体；wrapper 的范围收购路径由上面两个真实 composition leaf 覆盖，occurrence 身份由
// rawReadOccurrenceIdentity.test.ts 覆盖。r6 修正：settings/** 同散记（notes/draft.md）一样是
// 未分类操作数（无目录名豁免）——未分类唯一合格形态 = 整书作者计划×作者；无范围拒、
// 有界范围（含 bounded-author）拒。
it('r4 matrix: eligible-only listing, operand domains, whole-book author gate, target pre-edit triad', async () => {
  route.home = mkdtempSync(path.join(tmpdir(), 'raw-scope-matrix-home-'));
  const root = path.join(route.home, 'work');
  mkdirSync(root);
  roots.push(root);
  allowPath(root);
  writeRawScopeProject(root, 'Raw scope matrix');
  mkdirSync(path.join(root, 'notes'));
  writeFileSync(path.join(root, 'notes/draft.md'), `散记草稿 ${NOTES_MARKER} 未建模材料\n`);
  const ctx = (h: Record<string, unknown>, pov: Record<string, unknown>) =>
    nativeReadContextSchema.parse({
      version: 1,
      projectPath: path.resolve(root),
      sessionId: 'matrix',
      workId: 'work-1',
      originalRequestId: 'req-1',
      target: { episodeId: 'ep-target', targetOrdinal: 1 },
      presentationOrder: {
        orderedEpisodeIds: ['ep-early', 'ep-target', 'ep-future'],
        witnessSha256: 'a'.repeat(64),
      },
      h,
      t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
      pov,
      provenance: { source: 'manual-chapter', manualActionId: 'action-1' },
      contextSha256: 'a'.repeat(64),
    });
  const wholeBookAuthor = ctx({ kind: 'whole-book-author-plan' }, { kind: 'author' });
  // whole-book×非作者 是 transport 契约不可产出的形状（read-context schema :146 直接拒）——
  // classifier 的该分支是对伪造上下文的纵深防御，用绕过 parse 的 cast 构造 forged 变体
  // （mirror scenePlanTools scope() 的「forged/narrow variant the handler must refuse」纪律）。
  const forgedWholeBookReader = {
    ...wholeBookAuthor,
    pov: { kind: 'reader' },
  } as NativeReadContext;
  const boundedReader = ctx(
    { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: false },
    { kind: 'reader' },
  );
  const boundedAuthorPreEdit = ctx(
    { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: true },
    { kind: 'author' },
  );
  const handlerCtx = (readContext?: NativeReadContext) => ({
    projectDir: root,
    sessionId: 'matrix',
    abort: new AbortController().signal,
    ...(readContext ? { readContext } : {}),
  });
  const dump = (label: string, value: unknown) => JSON.stringify({ label, value });

  // P9 未知操作数：无范围拒（operand-domain-unverified）；作者全书范围可读；读者范围拒。
  const notesNoScope = await readFileHandler({
    params: { filePath: 'notes/draft.md' },
    ...handlerCtx(),
  });
  expect(notesNoScope.metadata, dump('notes-no-scope', notesNoScope)).toMatchObject({
    ok: false,
    reason: 'operand-domain-unverified',
  });
  const notesAuthor = await readFileHandler({
    params: { filePath: 'notes/draft.md' },
    ...handlerCtx(wholeBookAuthor),
  });
  expect(notesAuthor.output, dump('notes-author', notesAuthor)).toContain(NOTES_MARKER);
  const notesReader = await readFileHandler({
    params: { filePath: 'notes/draft.md' },
    ...handlerCtx(boundedReader),
  });
  expect(notesReader.metadata, dump('notes-reader', notesReader)).toMatchObject({
    ok: false,
    reason: 'operand-domain-unverified',
  });

  // r6：有界读者范围下 settings 读拒（未分类操作数，无目录名豁免）——无字节、无 marker。
  const settingsReader = await readFileHandler({
    params: { filePath: 'settings/rules.md' },
    ...handlerCtx(boundedReader),
  });
  expect(settingsReader.metadata, dump('settings-reader', settingsReader)).toMatchObject({
    ok: false,
    reason: 'operand-domain-unverified',
  });
  expect(settingsReader.output, dump('settings-reader', settingsReader)).not.toContain(
    RULES_MARKER,
  );

  // r6：bounded-author 也不足（root ruling 1：genuine whole-book-author-plan + author 才是
  // 未分类操作数唯一合格形态）——settings 与散记在有界作者范围下同样拒。
  const settingsBoundedAuthor = await readFileHandler({
    params: { filePath: 'settings/rules.md' },
    ...handlerCtx(boundedAuthorPreEdit),
  });
  expect(
    settingsBoundedAuthor.metadata,
    dump('settings-bounded-author', settingsBoundedAuthor),
  ).toMatchObject({ ok: false, reason: 'operand-domain-unverified' });
  const notesBoundedAuthor = await readFileHandler({
    params: { filePath: 'notes/draft.md' },
    ...handlerCtx(boundedAuthorPreEdit),
  });
  expect(
    notesBoundedAuthor.metadata,
    dump('notes-bounded-author', notesBoundedAuthor),
  ).toMatchObject({ ok: false, reason: 'operand-domain-unverified' });
  expect(notesBoundedAuthor.output, dump('notes-bounded-author', notesBoundedAuthor)).not.toContain(
    NOTES_MARKER,
  );

  // r6 settings/magic spoiler 负极（read）：有界读者不得读出设定散文；整书作者范围是真
  // 合格形态——settings/magic.md 可读（与 notesAuthor 同因，作者自己的项目材料）。
  const magicReader = await readFileHandler({
    params: { filePath: 'settings/magic.md' },
    ...handlerCtx(boundedReader),
  });
  expect(magicReader.metadata, dump('magic-reader', magicReader)).toMatchObject({
    ok: false,
    reason: 'operand-domain-unverified',
  });
  expect(magicReader.output, dump('magic-reader', magicReader)).not.toContain(MAGIC_MARKER);
  const magicAuthor = await readFileHandler({
    params: { filePath: 'settings/magic.md' },
    ...handlerCtx(wholeBookAuthor),
  });
  expect(magicAuthor.output, dump('magic-author', magicAuthor)).toContain(MAGIC_MARKER);

  // P3 Site A：whole-book h 仅作者 POV 可读叙事源；读者不能借 whole-book 拓宽。
  const futureAuthor = await readFileHandler({
    params: { filePath: 'chapters/future.md' },
    ...handlerCtx(wholeBookAuthor),
  });
  expect(futureAuthor.output, dump('future-author', futureAuthor)).toContain(FUTURE_SECRET);
  const futureWholeBookReader = await readFileHandler({
    params: { filePath: 'chapters/future.md' },
    ...handlerCtx(forgedWholeBookReader),
  });
  expect(
    futureWholeBookReader.metadata,
    dump('future-wb-reader', futureWholeBookReader),
  ).toMatchObject({ ok: false, reason: 'author-plan-scope-required' });
  const futureBoundedReader = await readFileHandler({
    params: { filePath: 'chapters/future.md' },
    ...handlerCtx(boundedReader),
  });
  expect(
    futureBoundedReader.metadata,
    dump('future-bounded-reader', futureBoundedReader),
  ).toMatchObject({ ok: false });

  // P7b 有界/全书/读者 listing 矩阵（递归列根）。r6：settings 目录无合格后代时不列
  //（可见目录只从合格后代派生；空 settings 目录本身不安全）。
  const listBoundedReader = await listFilesHandler({
    params: { dirPath: '.', recursive: true },
    ...handlerCtx(boundedReader),
  });
  expect(listBoundedReader.output, dump('list-bounded', listBoundedReader)).toContain(
    'chapters/early.md',
  );
  expect(listBoundedReader.output, dump('list-bounded', listBoundedReader)).not.toContain('future');
  expect(listBoundedReader.output, dump('list-bounded', listBoundedReader)).not.toContain('notes/');
  expect(listBoundedReader.output, dump('list-bounded', listBoundedReader)).not.toContain(
    'project.yaml',
  );
  expect(listBoundedReader.output, dump('list-bounded', listBoundedReader)).not.toContain(
    'settings',
  );
  const listAuthor = await listFilesHandler({
    params: { dirPath: '.', recursive: true },
    ...handlerCtx(wholeBookAuthor),
  });
  expect(listAuthor.output, dump('list-author', listAuthor)).toContain('chapters/future.md');
  expect(listAuthor.output, dump('list-author', listAuthor)).toContain('notes/draft.md');
  expect(listAuthor.output, dump('list-author', listAuthor)).toContain('settings/magic.md');
  const listWholeBookReader = await listFilesHandler({
    params: { dirPath: '.', recursive: true },
    ...handlerCtx(forgedWholeBookReader),
  });
  expect(listWholeBookReader.output, dump('list-wb-reader', listWholeBookReader)).not.toContain(
    'chapters/future.md',
  );
  expect(listWholeBookReader.output, dump('list-wb-reader', listWholeBookReader)).not.toContain(
    'notes/draft.md',
  );
  expect(listWholeBookReader.output, dump('list-wb-reader', listWholeBookReader)).not.toContain(
    'settings/rules.md',
  );
  // r6：bounded-author listing 负极——settings/notes 目录无合格后代，不得借目录名泄漏。
  const listBoundedAuthor = await listFilesHandler({
    params: { dirPath: '.', recursive: true },
    ...handlerCtx(boundedAuthorPreEdit),
  });
  expect(listBoundedAuthor.output, dump('list-bounded-author', listBoundedAuthor)).not.toContain(
    'settings',
  );
  expect(listBoundedAuthor.output, dump('list-bounded-author', listBoundedAuthor)).not.toContain(
    'notes/',
  );
  // count 恒 = 实际列出条数；skipped 只记机械失败（本 fixture 无机械失败 → 0，资格排除不进计数）。
  expect(listBoundedReader.metadata, dump('list-bounded', listBoundedReader)).toMatchObject({
    count: 2,
    skipped: 0,
  });

  // P9×search（r6）：未分类操作数（散记/settings）不进读者检索；作者全书检索含未来源
  //（作者的允许范围）。settings/magic spoiler 在有界读者/有界作者检索下都无命中、无文件名、无计数泄漏。
  const searchReader = await searchHandler({
    params: { query: NOTES_MARKER },
    ...handlerCtx(boundedReader),
  });
  expect(searchReader.output, dump('search-reader', searchReader)).not.toContain('notes/draft.md');
  expect(searchReader.metadata, dump('search-reader', searchReader)).toMatchObject({ count: 0 });
  const searchMagicReader = await searchHandler({
    params: { query: MAGIC_MARKER },
    ...handlerCtx(boundedReader),
  });
  expect(searchMagicReader.output, dump('search-magic-reader', searchMagicReader)).not.toContain(
    MAGIC_MARKER,
  );
  expect(searchMagicReader.output, dump('search-magic-reader', searchMagicReader)).not.toContain(
    'magic.md',
  );
  expect(searchMagicReader.metadata, dump('search-magic-reader', searchMagicReader)).toMatchObject({
    count: 0,
  });
  const searchMagicBoundedAuthor = await searchHandler({
    params: { query: MAGIC_MARKER },
    ...handlerCtx(boundedAuthorPreEdit),
  });
  expect(
    searchMagicBoundedAuthor.output,
    dump('search-magic-bounded-author', searchMagicBoundedAuthor),
  ).not.toContain(MAGIC_MARKER);
  expect(
    searchMagicBoundedAuthor.output,
    dump('search-magic-bounded-author', searchMagicBoundedAuthor),
  ).not.toContain('magic.md');
  expect(
    searchMagicBoundedAuthor.metadata,
    dump('search-magic-bounded-author', searchMagicBoundedAuthor),
  ).toMatchObject({ count: 0 });
  const searchAuthor = await searchHandler({
    params: { query: FUTURE_SECRET },
    ...handlerCtx(wholeBookAuthor),
  });
  expect(searchAuthor.output.replace(/\\/g, '/'), dump('search-author', searchAuthor)).toContain(
    'chapters/future.md',
  );
  // 渲染器车道（project:search 共享内核，无 maySearch）不变：未过滤全集照旧返回。
  const rendererLane = searchProjectFiles(root, NOTES_MARKER, 10);
  expect(
    rendererLane.some((hit) => hit.path.replace(/\\/g, '/').includes('notes/draft.md')),
    dump('renderer', rendererLane),
  ).toBe(true);

  // P6 三元组：bounded-author target-pre-edit 正极（chapter_read + read_file），配对读者负极。
  const preEditChapter = await chapterReadHandler({
    params: { chapterId: 'target' },
    ...handlerCtx(boundedAuthorPreEdit),
  });
  expect(preEditChapter.output, dump('preedit-chapter', preEditChapter)).toContain(TARGET_BODY);
  const preEditFile = await readFileHandler({
    params: { filePath: 'chapters/target.md' },
    ...handlerCtx(boundedAuthorPreEdit),
  });
  expect(preEditFile.output, dump('preedit-file', preEditFile)).toContain(TARGET_BODY);
  const readerFile = await readFileHandler({
    params: { filePath: 'chapters/target.md' },
    ...handlerCtx(boundedReader),
  });
  expect(readerFile.metadata, dump('reader-file', readerFile)).toMatchObject({ ok: false });
  expect(readerFile.output, dump('reader-file', readerFile)).not.toContain(TARGET_BODY);
  closeDb();
}, 30000);
