import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  episodeOutlinesSchema,
  nativeReadContextSchema,
  type NativeReadContext,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { ModelRef, NativeDialoguePorts } from '@closure/shared-contracts';
import type { NativeTurnReference } from '@closure/desktop-agent';

// r4 P1b（occurrence-identity）+ P3 Site B + chapter-id nit：wrapper 层单元叶。本文件的
// 唯一 mock 面是 currentNativeToolOccurrence（nativeOperationTool 的 AsyncLocalStorage
// 读值——真实值只在 occurrence 车道内存活，无法在 wrapper 直调下出现）与惯常的环境
// 模块（dialogueHostRegistry 路由代理 / electron / configIpc / modelGatewayIpc /
// settingMdIndexer / gitIpc，mirror rawReadScopeComposition.test.ts 的非 mock 纪律声明：
// nativeSourceHash 保持真体——occurrence 身份比较用与原生车道同一比较器）。
const controls = vi.hoisted(() => ({
  occurrence: undefined as
    | undefined
    | {
        toolId: string;
        paramsHash: string;
        operation: PiNativeOperationRef;
        assertCurrent(): Promise<void>;
      },
}));
const route = vi.hoisted(() => ({ ports: {} as NativeDialoguePorts }));
vi.mock('../../main/runtime/piDurable/nativeOperationTool', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../main/runtime/piDurable/nativeOperationTool')>();
  return { ...actual, currentNativeToolOccurrence: () => controls.occurrence };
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
vi.mock('../../main/ipc/modelGatewayIpc', async (original) => ({
  ...(await original<typeof import('../../main/ipc/modelGatewayIpc')>()),
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible' as const,
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text' as const,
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
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import { narrativeReadUsageSchema } from '@closure/shared-contracts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) revokePath(root);
  controls.occurrence = undefined;
  route.ports = {} as NativeDialoguePorts;
  closeDb();
});

const TARGET_BODY = 'TARGET_BODY_4B55';
const FUTURE_SECRET = 'FUTURE_SECRET_9D3F';

function writeProject(root: string): void {
  const doc = createEmptyProjectDocument('Occurrence identity');
  doc.episode_outlines = episodeOutlinesSchema.parse([
    { id: 'ep-target', index: 1, title: 'Target', chapterId: 'target' },
    { id: 'ep-future', index: 2, title: 'Future', chapterId: 'future' },
  ]);
  doc.novel = {
    chapters: ['target', 'future'].map((id, index) => ({
      id,
      title: id,
      sort_order: index,
      sections: [{ id: `section-${id}`, sort_order: 0, content_file: `chapters/${id}.md` }],
    })),
  };
  saveProject(root, doc);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(root, 'chapters/target.md'),
    `---\norder: 0\ntitle: target\n---\n\n目标章正文 ${TARGET_BODY}\n`,
  );
  writeFileSync(
    path.join(root, 'chapters/future.md'),
    `---\norder: 1\ntitle: future\n---\n\n未来章正文 ${FUTURE_SECRET}\n`,
  );
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
}

const run = (
  root: string,
  params: Record<string, unknown>,
  nativeTurnReference?: NativeTurnReference,
) =>
  handleToolExecute({
    toolId: 'chapter_read',
    params,
    projectDir: root,
    sessionId: 'occ-identity',
    abort: new AbortController().signal,
    ...(nativeTurnReference ? { nativeTurnReference } : {}),
  });
const ownOccurrence = (root: string) => ({
  toolId: 'chapter_read',
  paramsHash: nativeSourceHash({ chapterId: 'target' }),
  assertCurrent: async () => undefined,
  operation: {
    projectPath: path.resolve(root),
    sessionId: 'occ-session',
    originalRequestId: 'req-occ',
  },
});
// The wrapper never adopts a transported context as authority (toolExecution: a transported
// readContext supplies an expected hash only); scope authority is resolved live through the
// readNativeReadContext port. This unit leaf fabricates that seam exactly like the occurrence
// seam above — the branches under test are the wrapper's own pre-execute gates.
const qualifyViaPort = (context: NativeReadContext) => {
  route.ports.readNativeReadContext = async () => ({ status: 'qualified', context });
};

it.each([
  ['query_story', 'story'],
  ['query_relations', 'relations'],
  ['query_world_state', 'world'],
  ['query_world_slice', 'world'],
  ['query_cognition', 'cognition'],
  ['query_cognition_graph', 'cognition'],
  ['query_promise', 'promise'],
  ['build_world_snapshot', 'world'],
] as const)(
  'reports a genuine native gate refusal for %s without claiming a scope or leaking exception text',
  async (toolId, kind) => {
    const root = mkdtempSync(path.join(tmpdir(), 'native-read-usage-'));
    roots.push(root);
    allowPath(root);
    writeProject(root);
    route.ports.readNativeReadContext = async () => {
      throw new Error('private-connection:TEST_SECRET');
    };
    const result = await handleToolExecute({
      toolId,
      params: {},
      projectDir: root,
      sessionId: 'usage-refusal',
      abort: new AbortController().signal,
      nativeTurnReference: {
        sessionId: 'usage-refusal',
        originalRequestId: 'original',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'not-a-grant',
          callId: 'refused',
          callIndex: 0,
          toolName: toolId,
        },
      },
    });
    expect(result.metadata?.reason).toBe('private-connection:TEST_SECRET'); // existing error contract
    const usage = narrativeReadUsageSchema.parse(result.metadata?.narrativeReadUsage);
    expect(usage).toEqual({
      version: 1,
      kind,
      status: 'unavailable',
      actualTime: 'unverified',
      gaps: ['read-context-unavailable'],
    });
    expect(JSON.stringify(usage)).not.toContain('TEST_SECRET');
    expect(result.output).not.toContain(TARGET_BODY);
  },
);

it('a live occurrence vouches only for its own chapter_read (params/tool/project identity)', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'raw-occ-id-'));
  roots.push(root);
  allowPath(root);
  writeProject(root);

  // 1) 无 occurrence、无范围 → 问题指引拒绝（fail-closed 基线）。
  const noOccurrence = await run(root, { chapterId: 'target' });
  expect(noOccurrence.metadata, JSON.stringify(noOccurrence)).toMatchObject({
    ok: false,
    readContextStatus: 'unavailable',
  });
  expect(noOccurrence.output, JSON.stringify(noOccurrence)).not.toContain(TARGET_BODY);

  // 2) 匹配 occurrence（同 toolId/同项目/同 params——paramsHash 由真 nativeSourceHash 计算）
  //    → 原生车道接管本次读：正文可达（own-target 正极）。
  controls.occurrence = ownOccurrence(root);
  const own = await run(root, { chapterId: 'target' });
  expect(own.output, JSON.stringify(own)).toContain(TARGET_BODY);

  // 3) 同一 occurrence 下读**别的章**（foreign/future operand）→ wrapper 层拒绝（身份不匹配）。
  const foreign = await run(root, { chapterId: 'future' });
  expect(foreign.metadata, JSON.stringify(foreign)).toMatchObject({
    ok: false,
    readContextStatus: 'unavailable',
  });
  expect(foreign.output, JSON.stringify(foreign)).not.toContain(FUTURE_SECRET);

  // 4) 其它工具的 live occurrence 不为 scope-less chapter_read 背书。
  controls.occurrence = {
    ...ownOccurrence(root),
    toolId: 'scene_graph_update',
    paramsHash: nativeSourceHash({}),
  };
  const otherTool = await run(root, { chapterId: 'target' });
  expect(otherTool.metadata, JSON.stringify(otherTool)).toMatchObject({
    ok: false,
    readContextStatus: 'unavailable',
  });
  expect(otherTool.output, JSON.stringify(otherTool)).not.toContain(TARGET_BODY);
  controls.occurrence = undefined;

  // 5) P3 Site B：whole-book h × 非作者 pov 是 transport 契约不可产出的形状（schema :146 拒）
  //    ——wrapper 分支是对伪造上下文的纵深防御；经 port seam 合格解析后仍先于 execute 拒。
  const boundedReader = nativeReadContextSchema.parse({
    version: 1,
    projectPath: path.resolve(root),
    sessionId: 'occ-identity',
    workId: 'work-1',
    originalRequestId: 'req-1',
    target: { episodeId: 'ep-target', targetOrdinal: 0 },
    presentationOrder: {
      orderedEpisodeIds: ['ep-target', 'ep-future'],
      witnessSha256: 'a'.repeat(64),
    },
    h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false },
    t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    pov: { kind: 'reader' },
    provenance: { source: 'manual-chapter', manualActionId: 'action-1' },
    contextSha256: 'a'.repeat(64),
  });
  const forgedWholeBookReader = {
    ...boundedReader,
    h: { kind: 'whole-book-author-plan' },
  } as NativeReadContext;
  qualifyViaPort(forgedWholeBookReader);
  const widened = await run(root, { chapterId: 'future' }, { originalRequestId: 'req-1' });
  expect(widened.metadata, JSON.stringify(widened)).toMatchObject({
    ok: false,
    reason: 'author-plan-scope-required',
  });
  expect(widened.output, JSON.stringify(widened)).not.toContain(FUTURE_SECRET);

  // 6) chapter_read 缺 chapterId → 显式拒绝（不再落进 '' 的 not-eligible fallback 文案）。
  qualifyViaPort(boundedReader);
  const missingId = await run(root, {}, { originalRequestId: 'req-1' });
  expect(missingId.metadata, JSON.stringify(missingId)).toMatchObject({
    ok: false,
    reason: 'chapter-read-chapter-id-required',
  });
}, 30000);
