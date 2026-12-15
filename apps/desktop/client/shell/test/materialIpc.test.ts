/**
 * Story 10.1 Wave D：materialIpc（材料库管理面六通道）测试。
 *
 *   - materials:list 双 scope 车道过滤 + MaterialSummary 投影形状；坏参 throw（模式 B）。
 *   - materials:get 全行 + 派生/原件绝对路径；未知 id → null。
 *   - materials:delete **D8 四清**：原件 + 派生 .md + 登记行 + 双车道 chunk 行全清，
 *     .orison/history 快照兜底（项目车道落 <project>/.orison/history；全局车道落
 *     materials 根下 .orison/history），**二进制原件原字节快照**（CR-024——docx 走
 *     REAL mammoth 全链登记后删除，快照字节与原件全等），material:changed 广播埋点。
 *   - materials:import 拒收分类六档（格式 / 超 50MB / 超 250 批量 / **stem 冲突**
 *     〔CR-001——同批 + 磁盘既有两路〕/ **敏感源**〔CR-023——symlink/junction 经
 *     realpath 解析后命中〕/ **源缺失**〔CR-011〕）+ 部分成功语义 + uniquePath 重名避让 +
 *     逐份 imported 广播；AC7 批量规模（250 实拷 + 1 溢出）。
 *   - materials:update-provenance 五字段 patch（缺省不动 / null 清空 / 坏 medium 拒）+
 *     **COALESCE 不清既有值**（patch 后重摄取 registerMaterial 保用户策展——F-05 闭环）。
 *   - E10.2a：description 后补（patch 往返 / 空串归 null / 重摄取防清闭环 F-03）+
 *     materials:update-name 标题编辑（校验态 / UPDATE 落库 / name-updated 广播 /
 *     materialId 路径身份不变）。
 *   - materials:reingest 内容变更重摄取幂等回执。
 *   - **S7/ACS6 删除补偿**（task2，2026-10-21）：unlink 失败（目录冒充锁文件——rmSync 真抛）
 *     → 行保留置 delete-pending + 零广播 + chunk 行不清；挂起行重摄取诚实拒绝不复活；
 *     解除占用后重摄取触发补偿完成（orphaned + 行清 + 单次 deleted 广播）。
 *
 * mock 形态 mirror materialIndexer.test.ts：electron app.getPath → TEST_HOME、
 * modelGatewayIpc resolveEmbeddingModel → null（FTS-only，零网络）、REAL
 * parseDocumentToMarkdown（txt 直读 / docx mammoth）。fixtures 全自制样文（AC11 版权红线）。
 */
import {
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
  utimesSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = vi.hoisted(() => {
  const fs = require('node:fs');
  const root =
    process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT ||
    fs.realpathSync.native(
      fs.mkdtempSync(
        require('node:path').join(require('node:os').tmpdir(), 'closure-test-tmp-material-ipc-'),
      ),
    );
  return root + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-material-ipc';
});
const afterOwnedParse = vi.hoisted(() => ({
  run: undefined as undefined | ((projectDir: string, relativePath: string) => void),
}));

// Active only in the R7/R9 causal cases. The original parser/DB/IPC stay real;
// all filesystem calls delegate to the admitted actual implementation.
const inputValidationTrace = vi.hoisted(() => ({
  directoryReadError: undefined as undefined | { path: string; code: 'EACCES' | 'EPERM' | 'EIO' },
  active: false,
  postParse: false,
  sourceRoot: '',
  nativeResolutions: [] as string[],
  reads: [] as string[],
  parseEpoch: 0,
  lastReadEpochs: new Map<string, number>(),
  opened: [] as string[],
  closed: [] as string[],
  descriptors: new Map<number, string>(),
  openedIdentities: new Map<string, Set<string>>(),
  allReadIdentities: [] as string[],
  afterRead: undefined as undefined | ((file: string) => void),
  afterDescriptorRead: undefined as undefined | ((file: string) => void),
  entryNames: undefined as
    | undefined
    | { directory: string; names: Readonly<Record<string, string>> },
  beforeOpen: undefined as undefined | ((file: string) => void),
  afterEntries: undefined as undefined | ((directory: string) => void),
  beforeRegister: undefined as undefined | ((relativePath: string) => void),
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  const tracePath = (value: unknown): value is string =>
    inputValidationTrace.active &&
    typeof value === 'string' &&
    path.resolve(value).startsWith(path.resolve(inputValidationTrace.sourceRoot) + path.sep);
  const traceReadIdentity = (value: unknown) => {
    if (!inputValidationTrace.active) return;
    if (typeof value !== 'number' && typeof value !== 'string') return;
    const info =
      typeof value === 'number'
        ? actual.fstatSync(value, { bigint: true })
        : actual.statSync(value, { bigint: true });
    inputValidationTrace.allReadIdentities.push(
      JSON.stringify([String(info.dev), String(info.ino), String(info.birthtimeNs)]),
    );
  };
  const resolve = Object.assign(
    (...args: Parameters<typeof actual.realpathSync>) => actual.realpathSync(...args),
    {
      native: (...args: Parameters<typeof actual.realpathSync.native>) => {
        if (
          inputValidationTrace.active &&
          inputValidationTrace.postParse &&
          typeof args[0] === 'string'
        ) {
          const file = path.resolve(args[0]),
            root = path.resolve(inputValidationTrace.sourceRoot);
          if (file === root || file.startsWith(root + path.sep))
            inputValidationTrace.nativeResolutions.push(file);
        }
        return actual.realpathSync.native(...args);
      },
    },
  );
  const read = (...args: Parameters<typeof actual.readFileSync>) => {
    traceReadIdentity(args[0]);
    const bytes = actual.readFileSync(...args);
    if (tracePath(args[0]) && inputValidationTrace.postParse) {
      inputValidationTrace.reads.push(path.resolve(args[0]));
      inputValidationTrace.lastReadEpochs.set(
        path.resolve(args[0]).toLowerCase(),
        inputValidationTrace.parseEpoch,
      );
      inputValidationTrace.afterRead?.(args[0]);
    }
    return bytes;
  };
  const open = (...args: Parameters<typeof actual.openSync>) => {
    if (inputValidationTrace.active && typeof args[0] === 'string')
      inputValidationTrace.beforeOpen?.(args[0]);
    const fd = actual.openSync(...args);
    if (tracePath(args[0])) {
      const file = path.resolve(args[0]);
      inputValidationTrace.opened.push(file);
      inputValidationTrace.descriptors.set(fd, file);
      const info = actual.fstatSync(fd, { bigint: true }),
        identities = inputValidationTrace.openedIdentities.get(file) ?? new Set<string>();
      identities.add(
        JSON.stringify([String(info.dev), String(info.ino), String(info.birthtimeNs)]),
      );
      inputValidationTrace.openedIdentities.set(file, identities);
    }
    return fd;
  };
  const readBytes = (...args: Parameters<typeof actual.readSync>) => {
    if (!inputValidationTrace.active) return actual.readSync(...args);
    traceReadIdentity(args[0]);
    const length = actual.readSync(...args),
      file = inputValidationTrace.descriptors.get(args[0]);
    if (file && length > 0 && inputValidationTrace.postParse) {
      inputValidationTrace.reads.push(file);
      inputValidationTrace.lastReadEpochs.set(file.toLowerCase(), inputValidationTrace.parseEpoch);
      inputValidationTrace.afterDescriptorRead?.(file);
      inputValidationTrace.afterRead?.(file);
    }
    return length;
  };
  const close = (fd: number) => {
    actual.closeSync(fd);
    const file = inputValidationTrace.descriptors.get(fd);
    if (file) {
      inputValidationTrace.closed.push(file);
      inputValidationTrace.descriptors.delete(fd);
    }
  };
  const entries = (...args: Parameters<typeof actual.readdirSync>) => {
    if (
      inputValidationTrace.directoryReadError &&
      typeof args[0] === 'string' &&
      path.resolve(args[0]).toLowerCase() ===
        path.resolve(inputValidationTrace.directoryReadError.path).toLowerCase()
    ) {
      throw Object.assign(new Error('owned readdir-only permission fault'), {
        code: inputValidationTrace.directoryReadError.code,
      });
    }
    const result = actual.readdirSync(...args);
    const naming = inputValidationTrace.entryNames;
    if (
      naming &&
      inputValidationTrace.active &&
      inputValidationTrace.postParse &&
      typeof args[0] === 'string' &&
      path.resolve(args[0]) === path.resolve(naming.directory)
    ) {
      // Only spellings/order are emulated. Every kind/method is from an actual
      // native Dirent in this owned directory; all file reads/stats stay real.
      for (const value of result) {
        const entry: unknown = value;
        if (
          entry !== null &&
          typeof entry === 'object' &&
          'name' in entry &&
          typeof entry.name === 'string'
        ) {
          const replacement = naming.names[entry.name];
          if (replacement !== undefined) entry.name = replacement;
        }
      }
      const nameOf = (entry: unknown): string =>
        entry !== null && typeof entry === 'object' && 'name' in entry
          ? String(entry.name)
          : String(entry);
      result.sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : 0));
    }
    if (inputValidationTrace.active && typeof args[0] === 'string')
      inputValidationTrace.afterEntries?.(args[0]);
    return result;
  };
  const traced = {
    realpathSync: resolve,
    readFileSync: read,
    openSync: open,
    readSync: readBytes,
    closeSync: close,
    readdirSync: entries,
  };
  return { ...actual, ...traced, default: { ...actual, ...traced } };
});

interface MaterialStageTiming {
  started: number;
  finished: number;
  failures: number;
  totalMs: number;
  maxMs: number;
}
interface MaterialRegistrationDiagnostic {
  testSeq: number;
  registrationSeq: number;
  relativePath: string;
  pending: boolean;
  elapsedMs?: number;
  outcome?: string;
  materialId?: string;
  errorName?: string;
}
interface MaterialCaseDiagnostic {
  testSeq: number;
  testName: string;
  register: MaterialStageTiming;
  parse: MaterialStageTiming;
  sourceCurrent: MaterialStageTiming;
  notifications: number;
  materials: Map<string, MaterialRegistrationDiagnostic>;
}

// Test-local async context preserves the originating handler across actual lane-queue awaits.
// These labels only describe observations; they never enter product DTOs or source guards.
const materialDiagnostics = await vi.hoisted(async () => {
  const [{ AsyncLocalStorage }, { performance }] = await Promise.all([
    import('node:async_hooks'),
    import('node:perf_hooks'),
  ]);
  const slowStages: Array<{
    testSeq: number;
    stage: string;
    relativePath: string;
    elapsedMs: number;
    failed: boolean;
  }> = [];
  return {
    context: new AsyncLocalStorage<MaterialCaseDiagnostic>(),
    current: undefined as MaterialCaseDiagnostic | undefined,
    cases: [] as MaterialCaseDiagnostic[],
    registrations: [] as MaterialRegistrationDiagnostic[],
    notifications: [] as Array<{
      ownerTestSeq: number;
      observedTestSeq?: number;
      scope: string;
      projectId?: string | null;
      reason: string;
      materialId?: string;
      registration?: { registrationSeq: number; relativePath: string; outcome?: string };
    }>,
    slowStages,
    nextTest: 0,
    nextRegistration: 0,
    now: () => performance.now(),
    finish(
      owner: MaterialCaseDiagnostic | undefined,
      stage: 'register' | 'parse' | 'sourceCurrent',
      started: number,
      relativePath: string,
      failed: boolean,
    ): void {
      if (!owner) return;
      const elapsedMs = performance.now() - started;
      const timing = owner[stage];
      timing.finished += 1;
      timing.failures += Number(failed);
      timing.totalMs += elapsedMs;
      timing.maxMs = Math.max(timing.maxMs, elapsedMs);
      if (elapsedMs >= 25) {
        slowStages.push({
          testSeq: owner.testSeq,
          stage,
          relativePath: relativePath.slice(0, 160),
          elapsedMs,
          failed,
        });
        if (slowStages.length > 8) slowStages.shift();
      }
    },
  };
});

const wrapParse = vi.hoisted(() => {
  const wrapped = new WeakSet<(...args: any[]) => Promise<any>>();
  return <F extends (...args: any[]) => Promise<any>>(parse: F): F => {
    if (wrapped.has(parse)) return parse;
    const fn = (async (...args: Parameters<F>) => {
      const afterParse = afterOwnedParse.run;
      const owner = materialDiagnostics.context.getStore() ?? materialDiagnostics.current;
      const started = materialDiagnostics.now();
      if (owner) owner.parse.started += 1;
      let failed = true;
      let result: Awaited<ReturnType<F>>;
      try {
        result = await parse(...args);
        failed = false;
      } finally {
        // Measure only the actual parser; the captured fixture fault runs afterwards.
        materialDiagnostics.finish(owner, 'parse', started, String(args[1] ?? ''), failed);
      }
      afterParse?.(String(args[0] ?? ''), String(args[1] ?? ''));
      return result;
    }) as F;
    wrapped.add(fn);
    return fn;
  };
});

vi.mock('../main/ipc/toolHandlers/parseDocumentHandlers', async (original) => {
  const actual = await original<typeof import('../main/ipc/toolHandlers/parseDocumentHandlers')>();
  return {
    ...actual,
    parseDocumentToMarkdown: wrapParse(actual.parseDocumentToMarkdown),
    parseLocalMaterialToMarkdown: wrapParse(actual.parseLocalMaterialToMarkdown),
  };
});

vi.mock('../main/db/materialIndexer', async (original) => {
  const actual = await original<typeof import('../main/db/materialIndexer')>();
  const parsers = await import('../main/ipc/toolHandlers/parseDocumentHandlers');
  return {
    ...actual,
    registerMaterial: async (...args: Parameters<typeof actual.registerMaterial>) => {
      const owner = materialDiagnostics.context.getStore() ?? materialDiagnostics.current;
      const started = materialDiagnostics.now();
      if (owner) owner.register.started += 1;
      const registration: MaterialRegistrationDiagnostic = {
        testSeq: owner?.testSeq ?? 0,
        registrationSeq: ++materialDiagnostics.nextRegistration,
        relativePath: args[1],
        pending: true,
      };
      materialDiagnostics.registrations.push(registration);
      if (materialDiagnostics.registrations.length > 8) materialDiagnostics.registrations.shift();
      const assertSourceCurrent = args[2]?.assertSourceCurrent;
      const defaultParse =
        args[0].scope === 'global'
          ? parsers.parseLocalMaterialToMarkdown
          : parsers.parseDocumentToMarkdown;
      const callArgs: Parameters<typeof actual.registerMaterial> = [
        args[0],
        args[1],
        {
          ...args[2],
          parse: wrapParse(args[2]?.parse ?? defaultParse),
          ...(assertSourceCurrent === undefined
            ? {}
            : {
                assertSourceCurrent: () => {
                  const sourceStarted = materialDiagnostics.now();
                  if (owner) owner.sourceCurrent.started += 1;
                  let failed = true;
                  try {
                    const result = assertSourceCurrent();
                    failed = false;
                    return result;
                  } finally {
                    materialDiagnostics.finish(
                      owner,
                      'sourceCurrent',
                      sourceStarted,
                      args[1],
                      failed,
                    );
                  }
                },
              }),
        },
      ];
      let failed = true;
      try {
        inputValidationTrace.beforeRegister?.(args[1]);
        const result = await actual.registerMaterial(...callArgs);
        registration.outcome = result.outcome;
        registration.materialId = result.materialId;
        if (owner && result.materialId !== undefined) {
          owner.materials.set(result.materialId, registration);
        }
        failed = false;
        return result;
      } catch (error) {
        registration.errorName = error instanceof Error ? error.name : typeof error;
        throw error;
      } finally {
        registration.pending = false;
        registration.elapsedMs = materialDiagnostics.now() - started;
        materialDiagnostics.finish(owner, 'register', started, args[1], failed);
      }
    },
  };
});
const PROJECT_DIR = path.join(TEST_HOME, 'my-project');
const SOURCES_DIR = path.join(TEST_HOME, 'sources');

// home 单源 = os.homedir()：与 electron getPath mock 同一 TEST_HOME——真 ~/.orison 零触碰。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => TEST_HOME,
    isPackaged: false,
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));
// E10.4 W2：在线拉取/搜索核心 partial mock（纯函数面保真；网络半由用例注入 stub 结果）。
const fetchOnlinePageAsMarkdownMock = vi.hoisted(() => vi.fn());
const searchOnlineSourcesCoreMock = vi.hoisted(() => vi.fn());
vi.mock('../main/ipc/toolHandlers/onlineMaterial', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/toolHandlers/onlineMaterial')>();
  return {
    ...actual,
    fetchOnlinePageAsMarkdown: fetchOnlinePageAsMarkdownMock,
    searchOnlineSourcesCore: searchOnlineSourcesCoreMock,
  };
});

import { createMaterialIpcHandlers, registerMaterialIpc } from '../main/ipc/materialIpc';
import { sendMaterialChanged } from '../main/ipc/materialNotify';
import {
  getMaterialRow,
  registerMaterial as registerMaterialActual,
} from '../main/db/materialIndexer';
import { onlineStemForUrl, onlineTruncationNote } from '../main/ipc/toolHandlers/onlineMaterial';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { allowPath, issueTransientFileGrant } from '../main/ipc/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/ipc/showcaseExecutionPolicy';
import {
  __clearMaterialLLMCoreForTest,
  materialIdFor,
} from '../main/ipc/toolHandlers/materialIngest';
import { buildDocxFixture } from './fixtures/documentFixtures';
import { MATERIAL_DESCRIPTION_MAX_CHARS, MATERIAL_NAME_MAX_CHARS } from '@closure/shared-contracts';
import type { MaterialChangedEvent } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';
import { boot, mainFrame, readDb } from './piDurable/globalMaterialOwnerFixture';
import { bindGlobalMaterialOwner } from '../main/db/materialIndexer';

// better-sqlite3 ABI gate（mirror materialIndexer.test.ts）：plain-Node vitest 下 skip。
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const GLOBAL_MATERIALS = path.join(TEST_HOME, '.closure', 'materials');

let fixtureOwner: Awaited<ReturnType<typeof boot>> | undefined;
async function closeFixtureOwner(): Promise<void> {
  const owner = fixtureOwner;
  fixtureOwner = undefined;
  if (owner) await owner.closeForMaintenance();
}
async function openFixtureOwner(): Promise<void> {
  const nativeDirectory = path.resolve(TEST_HOME, '.closure', 'data', 'native', 'global-materials');
  if (
    !path.isAbsolute(TEST_HOME) ||
    !nativeDirectory.startsWith(path.resolve(TEST_HOME) + path.sep)
  )
    throw new Error('private owner fixture path escaped');
  // The prior real owner was closed before this fixture-only native store is reset.
  rmBestEffort(nativeDirectory);
  fixtureOwner = await boot({
    registryStateRoot: path.join(TEST_HOME, '.closure', 'data'),
    materialsRoot: GLOBAL_MATERIALS,
  });
  bindGlobalMaterialOwner(fixtureOwner);
}
function registerMaterial(...args: Parameters<typeof registerMaterialActual>) {
  if (args[0].scope !== 'global') return registerMaterialActual(...args);
  if (!fixtureOwner) throw new Error('real native material fixture owner absent');
  return registerMaterialActual(args[0], args[1], {
    ...args[2],
    globalCapture:
      args[2]?.globalCapture ?? fixtureOwner.captureAuthorizationForMainFrame(mainFrame().event),
  });
}

async function clean() {
  await closeFixtureOwner();
  closeDb();
  rmBestEffort(TEST_HOME);
}

/** 4 章等长样文（正则 high 置信形态；mirror materialIndexer.test）。 */
function chapteredNovel(chapters = 4, bodyLen = 120): string {
  const numerals = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  return Array.from({ length: chapters }, (_, i) => {
    const heading = `第${numerals[i]}章 风起之${i}`;
    const body = `${'墨'.repeat(bodyLen)}。\n\n${'雨'.repeat(bodyLen)}。`;
    return `${heading}\n\n${body}`;
  }).join('\n\n');
}

function writeProjectSource(rel: string, content: string): string {
  const full = path.join(PROJECT_DIR, 'materials', rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
  return full;
}

function writeGlobalSource(rel: string, content: string): string {
  const full = path.join(GLOBAL_MATERIALS, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
  return full;
}

function writeSourceFile(name: string, content: string): string {
  mkdirSync(SOURCES_DIR, { recursive: true });
  const full = path.join(SOURCES_DIR, name);
  writeFileSync(full, content, 'utf-8');
  return full;
}

/** 稀疏超限文件（ftruncate 到 50MB+1——零拷贝代价过大小闸）。 */
function writeSparseOversize(name: string): string {
  mkdirSync(SOURCES_DIR, { recursive: true });
  const full = path.join(SOURCES_DIR, name);
  const fd = openSync(full, 'w');
  ftruncateSync(fd, 50 * 1024 * 1024 + 1);
  closeSync(fd);
  return full;
}

function materialEntryRows(materialId: string): Array<Record<string, unknown>> {
  return getDb()
    .prepare(
      "SELECT * FROM closure_entry WHERE source_kind='material' AND chapter_id LIKE ? ESCAPE '\\'",
    )
    .all(`${materialId}.ch%`) as Array<Record<string, unknown>>;
}

describe.skipIf(!sqliteUsable)('materialIpc handlers (Story 10.1 Wave D)', () => {
  let PID: string;
  const notifySpy = vi.fn<(event: MaterialChangedEvent) => void>();
  let handlers: ReturnType<typeof createMaterialIpcHandlers>;
  let currentDiagnostic: MaterialCaseDiagnostic | undefined;

  function diagnosticSummary(): string {
    const aggregate = (owner: MaterialCaseDiagnostic) => ({
      testSeq: owner.testSeq,
      testName: owner.testName,
      register: owner.register,
      parse: owner.parse,
      sourceCurrent: owner.sourceCurrent,
      notifications: owner.notifications,
    });
    const previousPending = materialDiagnostics.cases.filter(
      (owner) => owner !== currentDiagnostic && owner.register.started > owner.register.finished,
    );
    const core = {
      current: currentDiagnostic ? aggregate(currentDiagnostic) : undefined,
      previousPending: previousPending.slice(-3).map(aggregate),
      omittedPreviousPending: Math.max(0, previousPending.length - 3),
      recentPreviousCases: materialDiagnostics.cases.slice(-4, -1).map(aggregate),
    };
    const summary = JSON.stringify({
      ...core,
      registrations: materialDiagnostics.registrations,
      notifications: materialDiagnostics.notifications,
      slowStages: materialDiagnostics.slowStages,
    });
    return summary.length <= 12_000
      ? summary
      : JSON.stringify({ ...core, detailOmittedAtCharacterCap: true });
  }

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
    inputValidationTrace.directoryReadError = undefined;
    inputValidationTrace.afterDescriptorRead = undefined;
    inputValidationTrace.entryNames = undefined;
    inputValidationTrace.active = false;
    inputValidationTrace.postParse = false;
    inputValidationTrace.afterRead = undefined;
    inputValidationTrace.beforeOpen = undefined;
    inputValidationTrace.afterEntries = undefined;
    inputValidationTrace.beforeRegister = undefined;
    // The serial checker captures stdout in its private evidence log, including timeout failures.
    console.info('[material-fixture-diagnostics]', diagnosticSummary());
  });

  beforeAll(async () => {
    await clean();
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    mkdirSync(PROJECT_DIR, { recursive: true });
    saveProject(PROJECT_DIR, createEmptyProjectDocument('Test', 'novel'));
    ensureProject({
      name: 'Test',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_DIR),
      path: path.resolve(PROJECT_DIR),
    });
    PID = getProject(path.resolve(PROJECT_DIR))!.projectId;
    allowPath(path.resolve(PROJECT_DIR)); // pathGuard 允许根（resolveProjectLane assertSafePath 面）
    getDb();
  });
  afterAll(clean);

  beforeEach(async (testContext) => {
    await closeFixtureOwner();
    const timing = (): MaterialStageTiming => ({
      started: 0,
      finished: 0,
      failures: 0,
      totalMs: 0,
      maxMs: 0,
    });
    const owner: MaterialCaseDiagnostic = {
      testSeq: ++materialDiagnostics.nextTest,
      testName: testContext.task.name.slice(0, 160),
      register: timing(),
      parse: timing(),
      sourceCurrent: timing(),
      notifications: 0,
      materials: new Map(),
    };
    currentDiagnostic = owner;
    materialDiagnostics.current = owner;
    materialDiagnostics.cases.push(owner);
    const frame = mainFrame();
    registerShowcaseSenderProjectResolver((sid) =>
      sid === frame.event.sender.id ? PROJECT_DIR : undefined,
    );
    const actualHandlers = createMaterialIpcHandlers({
      event: frame.event,
      notify: (event) => {
        // Preserve every original event, including events from an older in-flight handler.
        notifySpy(event);
        owner.notifications += 1;
        const registered =
          event.materialId === undefined ? undefined : owner.materials.get(event.materialId);
        materialDiagnostics.notifications.push({
          ownerTestSeq: owner.testSeq,
          observedTestSeq: materialDiagnostics.current?.testSeq,
          scope: event.scope,
          projectId: event.projectId,
          reason: event.reason,
          materialId: event.materialId,
          ...(registered
            ? {
                registration: {
                  registrationSeq: registered.registrationSeq,
                  relativePath: registered.relativePath,
                  outcome: registered.outcome,
                },
              }
            : {}),
        });
        if (materialDiagnostics.notifications.length > 8) materialDiagnostics.notifications.shift();
      },
    });
    const withProjectContext = (raw: unknown) =>
      raw !== null && typeof raw === 'object' && !Array.isArray(raw) && !('projectId' in raw)
        ? { ...(raw as Record<string, unknown>), projectId: PID }
        : raw;
    handlers = {
      ...actualHandlers,
      importMaterials: (raw) => {
        if (
          raw !== null &&
          typeof raw === 'object' &&
          Array.isArray((raw as { absolutePaths?: unknown }).absolutePaths)
        ) {
          for (const candidate of (raw as { absolutePaths: unknown[] }).absolutePaths) {
            if (
              typeof candidate === 'string' &&
              path.isAbsolute(candidate) &&
              !candidate.includes('\0')
            ) {
              try {
                issueTransientFileGrant(candidate, {
                  senderId: frame.event.sender.id,
                  purpose: 'material-import',
                  maxUses: 1,
                });
              } catch {
                /* ignore */
              }
            }
          }
        }
        return materialDiagnostics.context.run(owner, () => actualHandlers.importMaterials(raw));
      },
      importOnlineMaterial: (...args) =>
        materialDiagnostics.context.run(owner, () => actualHandlers.importOnlineMaterial(...args)),
      deleteMaterial: (raw) => actualHandlers.deleteMaterial(withProjectContext(raw)),
      reingestMaterial: (raw) =>
        materialDiagnostics.context.run(owner, () =>
          actualHandlers.reingestMaterial(withProjectContext(raw)),
        ),
      updateProvenance: (raw) => actualHandlers.updateProvenance(withProjectContext(raw)),
      updateName: (raw) => actualHandlers.updateName(withProjectContext(raw)),
    };
    __clearMaterialLLMCoreForTest();
    afterOwnedParse.run = undefined;
    notifySpy.mockClear();
    getDb().exec('DELETE FROM closure_material');
    getDb().exec("DELETE FROM closure_entry WHERE source_kind='material'");
    getDb().exec("DELETE FROM closure_craft_entry WHERE source_kind='material_chunk'");
    // Electron 44：rmSync(recursive) 对 junction 静默跳过（Node 24 删净）——上一轮
    // 敏感链接用例的 source-link 残留会让本轮 symlinkSync EEXIST（2026-10-20 依赖
    // 现代化实测）。夹具准备走 junction-aware rmBestEffort；fault 注入仍裸用 rmSync。
    rmBestEffort(path.join(PROJECT_DIR, 'materials'));
    rmBestEffort(path.join(PROJECT_DIR, '.closure', 'history'));
    rmBestEffort(GLOBAL_MATERIALS);
    rmBestEffort(SOURCES_DIR);
    await openFixtureOwner();
  });

  it('materials:list 双 scope 过滤 + MaterialSummary 投影形状', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    writeGlobalSource('lecture.txt', '写作课讲义正文。');
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const gr = await registerMaterial({ scope: 'global' }, 'lecture.txt');
    expect(pr.outcome).toBe('registered');
    expect(gr.outcome).toBe('registered');

    const projectRows = await handlers.listMaterials({ scope: 'project', projectId: PID });
    expect(projectRows).toHaveLength(1);
    const row = projectRows[0]!;
    expect(row.materialId).toBe(pr.materialId);
    expect(row.scope).toBe('project');
    expect(row.projectId).toBe(PID);
    expect(row.name).toBe('novel');
    expect(row.format).toBe('txt');
    expect(row.medium).toBe('other');
    expect(row.tier).toBe('unspecified');
    expect(row.chapterCount).toBe(4);
    expect(row.chapterMethod).toBe('regex');
    expect(row.chapterConfidence).toBe('high');
    expect(row.status).toBe('ready');
    expect(row.scanned).toBe(false);
    expect(row.charCount).toBeGreaterThan(0);
    expect(row.ingestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // 摘要投影：无 chapters/chunkSpans 大数组键。
    expect('chapters' in row).toBe(false);
    expect('chunkSpans' in row).toBe(false);

    const globalRows = await handlers.listMaterials({ scope: 'global' });
    expect(globalRows).toHaveLength(1);
    expect(globalRows[0]!.materialId).toBe(gr.materialId);
    expect(globalRows[0]!.scope).toBe('global');

    // 坏参 = 模式 B throw（mirror worldIpc Zod-at-boundary 形态）。
    await expect(handlers.listMaterials({ scope: 'project' })).rejects.toThrow(/projectId/);
    await expect(handlers.listMaterials({})).rejects.toThrow(/scope/);
  });

  it('materials:get 全行 + 派生/原件绝对路径；未知 id → null', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const detail = await handlers.getMaterial({ materialId: pr.materialId!, projectId: PID });
    expect(detail).not.toBeNull();
    expect(detail!.material.materialId).toBe(pr.materialId);
    expect(detail!.material.chapters).toHaveLength(4);
    expect(detail!.derivedAbsPath).toBe(
      path.join(PROJECT_DIR, 'materials', '.derived', 'novel.md'),
    );
    expect(detail!.sourceAbsPath).toBe(path.join(PROJECT_DIR, 'materials', 'novel.txt'));
    expect(existsSync(detail!.derivedAbsPath!)).toBe(true);

    expect(await handlers.getMaterial({ materialId: 'mat-000000000000' })).toBeNull();
  });

  it('materials:delete 项目车道 D8 四清 + history 快照 + 广播', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;
    expect(materialEntryRows(materialId).length).toBeGreaterThan(0);

    const res = await handlers.deleteMaterial({ materialId });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.removedSourceFile).toBe(true);
    expect(res.removedDerivedFile).toBe(true);

    // 四清：原件 + 派生 .md + 登记行 + chunk 行。
    expect(existsSync(path.join(PROJECT_DIR, 'materials', 'novel.txt'))).toBe(false);
    expect(existsSync(path.join(PROJECT_DIR, 'materials', '.derived', 'novel.md'))).toBe(false);
    expect(getMaterialRow(materialId)).toBeNull();
    expect(materialEntryRows(materialId)).toHaveLength(0);

    // history 快照兜底（原件 txt 是文本 ext → 快照；<project>/.orison/history/materials/novel.txt/）。
    const histDir = path.join(PROJECT_DIR, '.closure', 'history', 'materials', 'novel.txt');
    expect(existsSync(histDir)).toBe(true);
    const snaps = readdirSync(histDir);
    expect(snaps.length).toBeGreaterThanOrEqual(1);

    // 广播埋点。
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'project', projectId: PID, materialId, reason: 'deleted' }),
    );

    // 再删 → not-found（幂等回报，非静默成功）。
    const again = await handlers.deleteMaterial({ materialId });
    expect(again).toEqual({ ok: false, error: 'not-found' });
  });

  it('materials:delete 全局车道四清（快照落 materials 根下 .closure/history）', async () => {
    writeGlobalSource('lecture.txt', '写作课讲义正文，含足够内容。');
    const gr = await registerMaterial({ scope: 'global' }, 'lecture.txt');
    const materialId = gr.materialId!;

    const res = await handlers.deleteMaterial({ materialId });
    expect(res.ok).toBe(true);
    expect(existsSync(path.join(GLOBAL_MATERIALS, 'lecture.txt'))).toBe(false);
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived', 'lecture.md'))).toBe(false);
    expect(getMaterialRow(materialId)).toBeNull();
    expect(
      getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM closure_craft_entry WHERE source_kind='material_chunk' AND craft_id LIKE ? ESCAPE '\\'",
        )
        .get(`mat:${materialId}.ch%`),
    ).toEqual({ n: 0 });
    // 全局车道快照落根下 .orison/history（同「根下 .orison 安全网」形态）。
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.closure', 'history', 'lecture.txt'))).toBe(
      true,
    );
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'global', materialId, reason: 'deleted' }),
    );
  });

  it('S7 删除补偿：unlink 失败（原件被占）→ delete-pending 挂起不广播；重摄取补完成 + 单次 deleted 广播', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;
    const chunkCount = materialEntryRows(materialId).length;
    expect(chunkCount).toBeGreaterThan(0);

    // 原件换成「被占」形态：同名目录冒充锁文件（rmSync 单文件删法真抛 ERR_FS_EISDIR）。
    const sourceAbs = path.join(PROJECT_DIR, 'materials', 'novel.txt');
    rmSync(sourceAbs);
    mkdirSync(sourceAbs);

    const res = await handlers.deleteMaterial({ materialId });
    // 挂起回报：ok + 诚实 removed 标志（未删掉的文件不谎报成功）。
    expect(res).toEqual({ ok: true, removedSourceFile: false, removedDerivedFile: true });

    // 行保留置 delete-pending（持久删除意图）；chunk 行不清；零广播（完成路径在补偿入口）。
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    expect(materialEntryRows(materialId)).toHaveLength(chunkCount);
    expect(notifySpy).not.toHaveBeenCalled();

    // 挂起行重摄取 → 门内补偿重试（仍被占）→ 诚实拒绝，不复活成 ready。
    const blocked = await handlers.reingestMaterial({ materialId });
    expect(blocked).toMatchObject({ ok: false, error: 'operation-failed' });
    if (!blocked.ok) expect(blocked.message).toContain('删除挂起');
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');

    // 解除占用（目录递归删；派生 .md 已在首轮 delete 中清掉）→ 重摄取触发补偿完成：
    // orphaned 回报 + 行清 + chunk 清 + 单次 deleted 广播（补偿是唯一完成通知点）。
    rmSync(sourceAbs, { recursive: true });
    const done = await handlers.reingestMaterial({ materialId });
    expect(done).toEqual({ ok: true, outcome: 'orphaned', materialId });
    expect(getMaterialRow(materialId)).toBeNull();
    expect(materialEntryRows(materialId)).toHaveLength(0);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'project', projectId: PID, materialId, reason: 'deleted' }),
    );
  });

  it('S7 删除补偿（root 裁决 2026-10-21）：import 撞挂起路径 → preflight 拷入前避让到未占用名；保留地零触碰、行 durable 不复活、完成不误报', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;
    const chunkCount = materialEntryRows(materialId).length;
    expect(chunkCount).toBeGreaterThan(0);

    // 派生换成「被占」目录形态；原件真删（正常可删）→ deleteMaterial 只在派生侧 unlink
    // 失败 → 行挂起 delete-pending（tombstone：删除意图保留 novel.txt 路径）。
    const derivedAbs = path.join(PROJECT_DIR, 'materials', '.derived', 'novel.md');
    rmSync(derivedAbs);
    mkdirSync(derivedAbs);
    const res = await handlers.deleteMaterial({ materialId });
    expect(res).toEqual({ ok: true, removedSourceFile: true, removedDerivedFile: false });
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');

    // import 同名件（不同内容）：preflight 见 novel.txt 是挂起保留路径 → **字节拷入前**改选
    // novel-1.txt——不再「拷入后靠登记门失败」在被保护的意图路径上制造本属删除面的新字节。
    const replacement = chapteredNovel(2);
    const src = writeSourceFile('novel.txt', replacement);
    const imp = await handlers.importMaterials({
      scope: 'project',
      projectId: PID,
      absolutePaths: [src],
    });
    expect(imp.ok).toBe(true);
    if (!imp.ok) return;
    expect(imp.imported).toHaveLength(1);
    expect(imp.imported[0]!.relPath).toBe('novel-1.txt');
    expect(imp.failed).toHaveLength(0);

    // 保留地零触碰：novel.txt 不被复生（无字节落入意图路径）；外部导入源文件原样未动。
    expect(existsSync(path.join(PROJECT_DIR, 'materials', 'novel.txt'))).toBe(false);
    expect(existsSync(src)).toBe(true);
    expect(readFileSync(src, 'utf8')).toBe(replacement);

    // 挂起行 durable：不因 import 复活/完成；原材料 chunk 索引既不复活也未被清。
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    expect(materialEntryRows(materialId)).toHaveLength(chunkCount);
    // 复生件登记在**未占用**新路径（不同 materialId、ready）——非原行复活。
    expect(imp.imported[0]!.materialId).not.toBe(materialId);
    expect(imp.imported[0]!.materialId).not.toBe(null);
    expect(getMaterialRow(imp.imported[0]!.materialId!)?.status).toBe('ready');

    // 解锁派生 → reingest 触发补偿完成：源侧缺席证明（novel.txt 从未被复生）+ 派生消失 →
    // 行清 + 单次 deleted 广播（补偿是唯一完成通知点）；novel-1 登记件不受跨路径删除意图波及。
    rmSync(derivedAbs, { recursive: true });
    const done = await handlers.reingestMaterial({ materialId });
    expect(done).toEqual({ ok: true, outcome: 'orphaned', materialId });
    expect(getMaterialRow(materialId)).toBeNull();
    expect(materialEntryRows(materialId)).toHaveLength(0);
    expect(getMaterialRow(imp.imported[0]!.materialId!)?.status).toBe('ready');
    const deletedCalls = notifySpy.mock.calls.filter(
      (c) => (c[0] as { reason?: string })?.reason === 'deleted',
    );
    expect(deletedCalls).toHaveLength(1);
    expect(deletedCalls[0]![0]).toMatchObject({
      scope: 'project',
      projectId: PID,
      materialId,
      reason: 'deleted',
    });
  });

  it('首删资格（root post-review 2026-10-21）：源路径被外来登记别名占位（./ 归一命中）→ 初始移除即 spared，行挂起、文件存活；占位退场后补偿完成', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;
    // 外来登记行：同 project 车道、`materials/./novel.txt` 变体 source_path——posix 归一后与本行
    // 源路径同一车道位（raw UNIQUE 拦不住的别名占位；全平台确定性，不依赖 win32 大小写）。
    getDb()
      .prepare(
        `INSERT INTO closure_material (material_id, scope, project_id, kind, name, source_path, format,
           provenance_json, quality_json, chapters_json, content_hash, char_count, status)
         VALUES ('mat-foreign-alias', 'project', ?, 'prose', 'foreign', 'materials/./novel.txt', 'md',
           '{}', '{}', '[]', 'sha256:foreign', 0, 'ready')`,
      )
      .run(PID);

    const res = await handlers.deleteMaterial({ materialId });
    // 源侧资格链第 5 步（外来占用，**双侧**查）命中——字节即便与受理证明一致也不删（旧
    // 「只比哈希」的初始移除可删同字节外来占用文件）；派生侧正常落地。
    expect(res).toEqual({ ok: true, removedSourceFile: false, removedDerivedFile: true });
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    expect(readFileSync(path.join(PROJECT_DIR, 'materials', 'novel.txt'), 'utf8')).toBe(
      chapteredNovel(),
    );
    expect(notifySpy).not.toHaveBeenCalled();

    // 占位退场 → 重摄取触发补偿：源指纹与受理证明一致（未被换字节）→ 意图落地完成。
    getDb().prepare("DELETE FROM closure_material WHERE material_id = 'mat-foreign-alias'").run();
    const done = await handlers.reingestMaterial({ materialId });
    expect(done).toEqual({ ok: true, outcome: 'orphaned', materialId });
    expect(getMaterialRow(materialId)).toBeNull();
    expect(existsSync(path.join(PROJECT_DIR, 'materials', 'novel.txt'))).toBe(false);
    const deletedCalls = notifySpy.mock.calls.filter(
      (c) => (c[0] as { reason?: string })?.reason === 'deleted',
    );
    expect(deletedCalls).toHaveLength(1);
  });

  it('首删资格（root post-review 2026-10-21）：.derived 被换成车道外 junction → 祖先链非常规 → 派生侧 spared，链接目标零穿透', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;
    const derivedAbs = path.join(PROJECT_DIR, 'materials', '.derived', 'novel.md');
    const derivedContent = readFileSync(derivedAbs, 'utf-8');
    // 换轴：真 .derived 目录挪出车道外，junction 指回——车道外放**同字节**派生件（实现若只比
    // 哈希会判定可删并穿透链接删掉车道外字节；materialsRoot 本身常规拦不住这一层）。
    const outside = path.join(TEST_HOME, 'outside-derived-real');
    rmSync(outside, { recursive: true, force: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'novel.md'), derivedContent, 'utf-8');
    const derivedDir = path.dirname(derivedAbs);
    rmSync(derivedDir, { recursive: true, force: true });
    symlinkSync(outside, derivedDir, 'junction');
    try {
      const res = await handlers.deleteMaterial({ materialId });
      expect(res).toEqual({ ok: true, removedSourceFile: true, removedDerivedFile: false });
      expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
      // 车道外字节一字未动（判定不穿透链接——不跟随重指目录删车道外文件）。
      expect(readFileSync(path.join(outside, 'novel.md'), 'utf-8')).toBe(derivedContent);
      expect(notifySpy).not.toHaveBeenCalled();
    } finally {
      rmBestEffort(derivedDir);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('首删资格（root post-review 2026-10-21）：源路径位悬挂链接（dangling junction）→ lstat 命中 symlink ≠ 缺席 → spared 不删不误报缺席', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;
    const sourceAbs = path.join(PROJECT_DIR, 'materials', 'novel.txt');
    rmSync(sourceAbs);
    // 悬挂 junction（win32 junction 创建不校验目标在场）：existsSync=false 但 lstat 命中链接。
    // 旧 existsSync 口径会把这一形态误报成「文件已缺席」；合格缺席只认目标位 ENOENT。
    symlinkSync(path.join(TEST_HOME, 'definitely-absent-target'), sourceAbs, 'junction');
    try {
      const res = await handlers.deleteMaterial({ materialId });
      expect(res).toEqual({ ok: true, removedSourceFile: false, removedDerivedFile: true });
      expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
      // 链接原样在场（不是缺席、不是可删文件——重指观察归保护面）。
      expect(lstatSync(sourceAbs).isSymbolicLink()).toBe(true);
      expect(notifySpy).not.toHaveBeenCalled();
    } finally {
      rmBestEffort(sourceAbs);
    }
  });

  it('materials:import 三档拒收分类 + 部分成功 + uniquePath + 逐份广播', async () => {
    const good = writeSourceFile('novel.txt', chapteredNovel(3));
    const bad1 = writeSourceFile('trailer.exe', 'binary-ish');
    const bad2 = writeSparseOversize('huge.txt');

    const res = await handlers.importMaterials({
      scope: 'project',
      projectId: PID,
      absolutePaths: [good, bad1, bad2],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.imported).toHaveLength(1);
    expect(res.imported[0]!.name).toBe('novel.txt');
    expect(res.imported[0]!.relPath).toBe('novel.txt');
    expect(res.imported[0]!.materialId).toMatch(/^mat-[0-9a-f]{12}$/);
    // 三档分类（格式 / 大小）——kind 机器可读，UI 按档分文案。
    expect(res.rejected).toEqual(
      expect.arrayContaining([
        { name: 'trailer.exe', kind: 'unsupported-format' },
        { name: 'huge.txt', kind: 'too-large' },
      ]),
    );
    expect(res.rejected).toHaveLength(2);
    expect(res.failed).toHaveLength(0);
    // 拷入 + 登记落地。
    expect(existsSync(path.join(PROJECT_DIR, 'materials', 'novel.txt'))).toBe(true);
    expect(getMaterialRow(res.imported[0]!.materialId!)).not.toBeNull();
    // 逐份 imported 广播（进度可见）。
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'project', projectId: PID, reason: 'imported' }),
    );

    // 同名再导入 → uniquePath 重名序号（novel-1.txt）。
    const again = await handlers.importMaterials({
      scope: 'project',
      projectId: PID,
      absolutePaths: [good],
    });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.imported[0]!.relPath).toBe('novel-1.txt');
  });

  it.each(['same-size-in-place', 'same-bytes-replacement', 'sensitive-replacement'] as const)(
    'R13 CR187 named and descriptor revision drift during read refuses %s before effects',
    async (fault) => {
      const bytes = chapteredNovel(3),
        source = writeSourceFile('during-read.txt', bytes);
      const secret = path.join(TEST_HOME, '.ssh', 'read-secret.txt');
      mkdirSync(path.dirname(secret), { recursive: true });
      writeFileSync(secret, bytes);
      const secretStat = statSync(secret, { bigint: true }),
        secretIdentity = JSON.stringify([
          String(secretStat.dev),
          String(secretStat.ino),
          String(secretStat.birthtimeNs),
        ]);
      inputValidationTrace.active = true;
      inputValidationTrace.postParse = false;
      inputValidationTrace.sourceRoot = SOURCES_DIR;
      inputValidationTrace.allReadIdentities = [];
      afterOwnedParse.run = () => {
        inputValidationTrace.postParse = true;
      };
      let mutated = false,
        sealsAfterMutation = 0;
      inputValidationTrace.afterEntries = (directory) => {
        if (
          mutated &&
          path.resolve(directory).toLowerCase() === path.resolve(SOURCES_DIR).toLowerCase()
        )
          sealsAfterMutation++;
      };
      inputValidationTrace.afterDescriptorRead = (file) => {
        if (mutated || path.resolve(file).toLowerCase() !== path.resolve(source).toLowerCase())
          return;
        mutated = true;
        if (fault === 'same-size-in-place') {
          writeFileSync(source, bytes.replace('第一', '第二'));
          const info = statSync(source);
          utimesSync(source, info.atime, new Date(info.mtimeMs + 2000));
        } else {
          renameSync(source, source + '.retained');
          if (fault === 'same-bytes-replacement') writeFileSync(source, bytes);
          else symlinkSync(secret, source);
        }
      };
      const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [source] });
      expect(mutated).toBe(true);
      expect(sealsAfterMutation).toBe(0);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.imported).toEqual([]);
      expect(result.failed).toHaveLength(1);
      expect(notifySpy).not.toHaveBeenCalled();
      expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/during-read.md'))).toBe(false);
      expect(
        getDb().prepare("SELECT material_id FROM closure_material WHERE scope='global'").all(),
      ).toEqual([]);
      if (!fixtureOwner) throw new Error('real fixture owner absent');
      expect(
        readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
      ).toEqual([]);
      expect(inputValidationTrace.allReadIdentities).not.toContain(secretIdentity);
      expect(inputValidationTrace.descriptors.size).toBe(0);
    },
  );

  it('R13 CR188 a transient initial descriptor failure cannot later import an unqualified file while a qualified sibling succeeds', async () => {
    const bad = writeSourceFile('initially-unqualified.txt', chapteredNovel(3)),
      good = writeSourceFile('qualified-peer.txt', chapteredNovel(3));
    inputValidationTrace.active = true;
    inputValidationTrace.sourceRoot = SOURCES_DIR;
    let denied = false;
    inputValidationTrace.beforeOpen = (file) => {
      if (!denied && path.resolve(file).toLowerCase() === path.resolve(bad).toLowerCase()) {
        denied = true;
        throw Object.assign(new Error('initial descriptor read denied'), { code: 'EACCES' });
      }
    };
    const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [bad, good] });
    expect(denied).toBe(true);
    expect(readFileSync(bad, 'utf8')).toBe(chapteredNovel(3));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported.map((item) => item.name)).toEqual(['qualified-peer.txt']);
    expect(result.failed.map((item) => item.name)).toEqual(['initially-unqualified.txt']);
    expect(result.rejected).toEqual([]);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(GLOBAL_MATERIALS, 'initially-unqualified.txt'))).toBe(false);
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/initially-unqualified.md'))).toBe(
      false,
    );
    expect(inputValidationTrace.descriptors.size).toBe(0);
  });

  it.each(['EACCES', 'EPERM'] as const)(
    'R13 CR189 a readable known file imports with targeted physical qualification when only readdir is %s',
    async (code) => {
      const source = writeSourceFile('known-readable.txt', chapteredNovel(3));
      inputValidationTrace.active = true;
      inputValidationTrace.sourceRoot = SOURCES_DIR;
      inputValidationTrace.directoryReadError = { path: SOURCES_DIR, code };
      const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [source] });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.imported).toHaveLength(1);
      expect(result.failed).toEqual([]);
      expect(result.rejected).toEqual([]);
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/known-readable.md'))).toBe(true);
      expect(inputValidationTrace.descriptors.size).toBe(0);
    },
  );

  it('R13 CR189 targeted fallback does not swallow unrelated directory I/O failure', async () => {
    const source = writeSourceFile('directory-io.txt', chapteredNovel(3));
    inputValidationTrace.active = true;
    inputValidationTrace.sourceRoot = SOURCES_DIR;
    inputValidationTrace.directoryReadError = { path: SOURCES_DIR, code: 'EIO' };
    const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [source] });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(notifySpy).not.toHaveBeenCalled();
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/directory-io.md'))).toBe(false);
    if (!fixtureOwner) throw new Error('real fixture owner absent');
    expect(
      readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
    ).toEqual([]);
  });

  it('R13 CR189 permission fallback still refuses a sensitive leaf substitution without forbidden reads', async () => {
    const source = writeSourceFile('permission-swap.txt', chapteredNovel(3));
    const secret = path.join(TEST_HOME, '.ssh', 'permission-secret.txt');
    mkdirSync(path.dirname(secret), { recursive: true });
    writeFileSync(secret, chapteredNovel(3));
    const info = statSync(secret, { bigint: true }),
      identity = JSON.stringify([String(info.dev), String(info.ino), String(info.birthtimeNs)]);
    inputValidationTrace.active = true;
    inputValidationTrace.postParse = false;
    inputValidationTrace.sourceRoot = SOURCES_DIR;
    inputValidationTrace.allReadIdentities = [];
    inputValidationTrace.directoryReadError = { path: SOURCES_DIR, code: 'EACCES' };
    afterOwnedParse.run = () => {
      inputValidationTrace.postParse = true;
    };
    let swapped = false;
    inputValidationTrace.afterRead = (file) => {
      if (swapped || path.resolve(file).toLowerCase() !== path.resolve(source).toLowerCase())
        return;
      swapped = true;
      renameSync(source, source + '.retained');
      symlinkSync(secret, source);
    };
    const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [source] });
    expect(swapped).toBe(true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(notifySpy).not.toHaveBeenCalled();
    expect(inputValidationTrace.allReadIdentities).not.toContain(identity);
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/permission-swap.md'))).toBe(false);
    expect(inputValidationTrace.descriptors.size).toBe(0);
  });

  it.each(['later-read', 'final-directory-seal', 'same-bytes-replacement'] as const)(
    'R15 CR197 seals earlier physical revisions after %s without letting that validation succeed',
    async (phase) => {
      const bytes = chapteredNovel(3),
        earlier = writeSourceFile('earlier-source.txt', bytes),
        later = writeSourceFile('later-source.txt', bytes);
      inputValidationTrace.active = true;
      inputValidationTrace.sourceRoot = SOURCES_DIR;
      afterOwnedParse.run = () => {
        inputValidationTrace.postParse = true;
      };
      let mutated = false,
        entriesAfterMutation = 0;
      const mutate = (file: string) => {
        if (mutated || path.resolve(file) !== path.resolve(later)) return;
        mutated = true;
        if (phase === 'same-bytes-replacement') {
          renameSync(earlier, earlier + '.retained');
          writeFileSync(earlier, bytes);
        } else {
          writeFileSync(earlier, bytes.replace('第一', '第二'));
          const info = statSync(earlier);
          utimesSync(earlier, info.atime, new Date(info.mtimeMs + 2000));
        }
      };
      if (phase !== 'final-directory-seal') inputValidationTrace.afterDescriptorRead = mutate;
      let entriesSinceParse = 0;
      inputValidationTrace.afterEntries = (directory) => {
        if (
          path.resolve(directory) !== path.resolve(SOURCES_DIR) ||
          !inputValidationTrace.postParse
        )
          return;
        entriesSinceParse++;
        if (phase === 'final-directory-seal' && entriesSinceParse === 2) mutate(later);
        if (mutated) entriesAfterMutation++;
      };
      const result = await handlers.importMaterials({
        scope: 'global',
        absolutePaths: [earlier, later],
      });
      expect(mutated).toBe(true);
      // The SAME validation must refuse: a later fresh validation cannot repair a
      // successful return from the stale pass. The failure-only latch stops it.
      expect(entriesAfterMutation).toBe(phase === 'final-directory-seal' ? 1 : 0);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.imported).toEqual([]);
      expect(result.failed).toHaveLength(2);
      expect(notifySpy).not.toHaveBeenCalled();
      for (const stem of ['earlier-source', 'later-source'])
        expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived', stem + '.md'))).toBe(false);
      if (!fixtureOwner) throw new Error('real fixture owner absent');
      expect(
        readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
      ).toEqual([]);
      expect(
        getDb().prepare("SELECT material_id FROM closure_material WHERE scope='global'").all(),
      ).toEqual([]);
      expect(inputValidationTrace.descriptors.size).toBe(0);
    },
  );

  it('R15 CR198 exact directory kinds preserve a safe uppercase source beside a differently typed lowercase peer', async () => {
    const source = writeSourceFile('A.txt', chapteredNovel(3));
    mkdirSync(path.join(SOURCES_DIR, 'zz-lower-directory'));
    inputValidationTrace.active = true;
    inputValidationTrace.sourceRoot = SOURCES_DIR;
    afterOwnedParse.run = () => {
      inputValidationTrace.postParse = true;
      inputValidationTrace.entryNames = {
        directory: SOURCES_DIR,
        names: { 'zz-lower-directory': 'a.txt' },
      };
    };
    const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [source] });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported).toHaveLength(1);
    expect(result.failed).toEqual([]);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/A.md'))).toBe(true);
    expect(inputValidationTrace.descriptors.size).toBe(0);
    console.info('[r15-case-entry-seam]', {
      nativeDirentKinds: true,
      syntheticSpellings: ['A.txt', 'a.txt'],
      hostCaseSensitiveModeQualified: false,
    });
  });

  it('R15 CR198 final name-kind seal retains both distinct input records despite a folded spelling collision', async () => {
    const bytes = chapteredNovel(3),
      upper = writeSourceFile('A.txt', bytes),
      lower = writeSourceFile('a.txt', bytes);
    mkdirSync(path.join(SOURCES_DIR, '0-upper-directory'));
    writeSourceFile('zz-lower-file.txt', bytes);
    inputValidationTrace.active = true;
    inputValidationTrace.sourceRoot = SOURCES_DIR;
    afterOwnedParse.run = () => {
      inputValidationTrace.postParse = true;
      inputValidationTrace.entryNames = {
        directory: SOURCES_DIR,
        names: { '0-upper-directory': '__unrelated_directory', 'zz-lower-file.txt': 'a.txt' },
      };
    };
    let changed = false;
    inputValidationTrace.afterDescriptorRead = (file) => {
      if (changed || path.basename(file) !== 'a.txt') return;
      changed = true;
      inputValidationTrace.entryNames = {
        directory: SOURCES_DIR,
        names: {
          '0-upper-directory': 'A.txt',
          'A.txt': '__unrelated_file.txt',
          'zz-lower-file.txt': 'a.txt',
        },
      };
    };
    const result = await handlers.importMaterials({
      scope: 'global',
      absolutePaths: [upper, lower],
    });
    expect(changed).toBe(true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported).toEqual([]);
    expect(result.failed).toHaveLength(2);
    expect(notifySpy).not.toHaveBeenCalled();
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/A.md'))).toBe(false);
    if (!fixtureOwner) throw new Error('real fixture owner absent');
    expect(
      readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
    ).toEqual([]);
    expect(inputValidationTrace.descriptors.size).toBe(0);
    console.info('[r15-case-entry-seam]', {
      nativeDirentKinds: true,
      separateRequestedNames: true,
      hostCaseSensitiveModeQualified: false,
    });
  });

  it('R15 supported physical case alias keeps its real native identity and imports', async () => {
    const source = writeSourceFile('CaseAlias.txt', chapteredNovel(3));
    const alias = process.platform === 'win32' ? path.join(SOURCES_DIR, 'cASEaLIAS.TXT') : source;
    expect(realpathSync.native(alias)).toBe(realpathSync.native(source));
    const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [alias] });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported).toHaveLength(1);
    expect(result.failed).toEqual([]);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    console.info('[r15-physical-alias]', {
      alternateCaseSpelling: alias !== source,
      actualNativeResolution: true,
    });
  });

  it('R16 CR205 distinct symbolic inputs share current qualification after a safe pre-pass replacement', async () => {
    const bytes = chapteredNovel(3),
      target = writeSourceFile('shared-target.txt', bytes);
    const aliases = ['shared-alias-one.txt', 'shared-alias-two.txt'].map((name) =>
      path.join(SOURCES_DIR, name),
    );
    for (const alias of aliases) {
      symlinkSync(target, alias);
      expect(lstatSync(alias).isSymbolicLink()).toBe(true);
      expect(realpathSync.native(alias)).toBe(realpathSync.native(target));
    }
    inputValidationTrace.active = true;
    inputValidationTrace.sourceRoot = SOURCES_DIR;
    let replaced = false;
    afterOwnedParse.run = () => {
      inputValidationTrace.postParse = true;
      if (replaced) return;
      replaced = true;
      renameSync(target, target + '.retired');
      writeFileSync(target, bytes);
    };
    const result = await handlers.importMaterials({ scope: 'global', absolutePaths: aliases });
    expect(replaced).toBe(true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported.map((item) => item.name)).toEqual(
      aliases.map((alias) => path.basename(alias)),
    );
    expect(result.failed).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(notifySpy).toHaveBeenCalledTimes(2);
    for (const alias of aliases) {
      expect(readFileSync(path.join(GLOBAL_MATERIALS, path.basename(alias)), 'utf8')).toBe(bytes);
      expect(
        existsSync(path.join(GLOBAL_MATERIALS, '.derived', path.basename(alias, '.txt') + '.md')),
      ).toBe(true);
    }
    expect(inputValidationTrace.openedIdentities.get(path.resolve(target))?.size).toBe(2);
    expect(
      getDb()
        .prepare("SELECT material_id FROM closure_material WHERE scope='global' AND status='ready'")
        .all(),
    ).toHaveLength(2);
    if (!fixtureOwner) throw new Error('real fixture owner absent');
    expect(
      readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
    ).toHaveLength(4);
    expect(inputValidationTrace.descriptors.size).toBe(0);
  });

  it('R16 CR206 qualifies the captured current replacement before comparing a changed retired digest', async () => {
    const bytes = chapteredNovel(3),
      source = writeSourceFile('current-replacement.txt', bytes),
      retired = source + '.retired';
    inputValidationTrace.active = true;
    inputValidationTrace.sourceRoot = SOURCES_DIR;
    let replaced = false;
    afterOwnedParse.run = () => {
      inputValidationTrace.postParse = true;
      if (replaced) return;
      replaced = true;
      renameSync(source, retired);
      writeFileSync(source, bytes);
      writeFileSync(retired, bytes.replace('第一', '第二'));
    };
    const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [source] });
    expect(replaced).toBe(true);
    expect(readFileSync(retired, 'utf8')).not.toBe(bytes);
    expect(readFileSync(source, 'utf8')).toBe(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported.map((item) => item.name)).toEqual(['current-replacement.txt']);
    expect(result.failed).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(readFileSync(path.join(GLOBAL_MATERIALS, 'current-replacement.txt'), 'utf8')).toBe(
      bytes,
    );
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/current-replacement.md'))).toBe(true);
    expect(inputValidationTrace.openedIdentities.get(path.resolve(source))?.size).toBe(2);
    if (!fixtureOwner) throw new Error('real fixture owner absent');
    expect(
      readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
    ).toHaveLength(2);
    expect(inputValidationTrace.descriptors.size).toBe(0);
  });

  it('materials:import 批量 250 上限（AC7 独立上限）+ 溢出整批回报', async () => {
    // 250 份微型样文实拷（AC7 批量规模真验）+ 1 份溢出。
    const many: string[] = [];
    for (let i = 0; i < 250; i += 1) {
      many.push(
        writeSourceFile(`bulk-${String(i).padStart(3, '0')}.txt`, `第${i}节\n\n样文正文。`),
      );
    }
    const overflow = writeSourceFile('overflow.txt', '溢出件。');
    const res = await handlers.importMaterials({
      scope: 'project',
      projectId: PID,
      absolutePaths: [...many, overflow],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.imported, diagnosticSummary()).toHaveLength(250);
    expect(res.rejected, diagnosticSummary()).toEqual([
      { name: 'overflow.txt', kind: 'batch-overflow' },
    ]);
    expect(res.failed, diagnosticSummary()).toHaveLength(0);
    expect(notifySpy, diagnosticSummary()).toHaveBeenCalledTimes(250);
    // 负载预算（task2 S7 复核，2026-10-21）：250 份真实摄取在本机观察到 ~240ms+/份（FTS
    // trigram/vec 落行 + Defender 扫描随表增长；隔离复跑同超 60s——非逻辑回归，同 delta 单件
    // 登记 30-55ms）。本测试验收的是批量上限/溢出回报/逐份广播的功能语义，不是吞吐基准，
    // 预算按本机实测放宽到 300s（保持有界，挂死仍会红）。
  }, 300_000);

  it.each([
    'same-size-other-member',
    'removed-source',
    'changed-copied-bytes',
    'sensitive-junction-retarget',
  ] as const)('material current-source checks survive async parse: %s', async (fault) => {
    const bytes = 'owned source bytes A';
    const normal = writeSourceFile('recheck.txt', bytes);
    let source = normal;
    if (fault === 'sensitive-junction-retarget') {
      const initial = path.join(SOURCES_DIR, 'initial-target');
      mkdirSync(initial);
      writeFileSync(path.join(initial, 'recheck.txt'), bytes);
      const link = path.join(SOURCES_DIR, 'source-link');
      symlinkSync(initial, link, process.platform === 'win32' ? 'junction' : 'dir');
      source = path.join(link, 'recheck.txt');
    }
    const other =
      fault === 'same-size-other-member' ? writeSourceFile('other-member.txt', bytes) : undefined;
    let fired = false;
    afterOwnedParse.run = (materialsRoot, relative) => {
      if (fired) return;
      fired = true;
      if (fault === 'same-size-other-member') writeFileSync(other!, bytes.replace(' A', ' B'));
      else if (fault === 'removed-source') rmSync(source);
      else if (fault === 'changed-copied-bytes')
        writeFileSync(path.resolve(materialsRoot, relative), bytes.replace(' A', ' B'));
      else {
        const link = path.dirname(source);
        rmSync(link);
        const sensitive = path.join(TEST_HOME, '.ssh');
        mkdirSync(sensitive, { recursive: true });
        writeFileSync(path.join(sensitive, 'recheck.txt'), bytes);
        symlinkSync(sensitive, link, process.platform === 'win32' ? 'junction' : 'dir');
      }
    };
    const result = await handlers.importMaterials({
      scope: 'global',
      absolutePaths: other ? [source, other] : [source],
    });
    expect(fired).toBe(true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported).toEqual([]);
    expect(result.failed.length).toBeGreaterThan(0);
    expect(notifySpy, diagnosticSummary()).not.toHaveBeenCalled();
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived', 'recheck.md'))).toBe(false);
    if (other)
      expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived', 'other-member.md'))).toBe(false);
  });

  it('R7 complete ordinary batch keeps fresh byte checks while sharing only per-pass parent resolution', async () => {
    const sources = Array.from({ length: 8 }, (_, i) =>
      writeSourceFile(`ordinary-${i}.txt`, chapteredNovel(3)),
    );
    inputValidationTrace.active = true;
    inputValidationTrace.postParse = false;
    inputValidationTrace.sourceRoot = SOURCES_DIR;
    inputValidationTrace.nativeResolutions = [];
    inputValidationTrace.reads = [];
    inputValidationTrace.parseEpoch = 0;
    inputValidationTrace.lastReadEpochs = new Map();
    inputValidationTrace.opened = [];
    inputValidationTrace.closed = [];
    afterOwnedParse.run = () => {
      inputValidationTrace.postParse = true;
      inputValidationTrace.parseEpoch++;
    };
    const result = await handlers.importMaterials({ scope: 'global', absolutePaths: sources });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported).toHaveLength(8);
    expect(result.failed).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(notifySpy).toHaveBeenCalledTimes(8);
    // Actual raw source reads after parser awaits, including completed members.
    // No native full-leaf resolution is needed for these ordinary siblings.
    const normalize = (file: string) => path.resolve(file).toLowerCase();
    for (const file of sources) {
      expect(
        inputValidationTrace.reads.filter((read) => normalize(read) === normalize(file)).length,
      ).toBeGreaterThan(1);
      expect(inputValidationTrace.lastReadEpochs.get(normalize(file))).toBe(8); // All earlier completed members rechecked after the final parser await.
      expect(
        inputValidationTrace.nativeResolutions.filter(
          (read) => normalize(read) === normalize(file),
        ),
      ).toEqual([]);
    }
    expect(
      inputValidationTrace.nativeResolutions.filter(
        (file) => normalize(file) === normalize(SOURCES_DIR),
      ).length,
    ).toBeGreaterThan(1);
    // Handles are reused, while fresh bytes are read after every parser await.
    // The separate full-name stat and directory seals are never reused.
    expect(inputValidationTrace.opened.map(normalize).sort()).toEqual(
      sources.map(normalize).sort(),
    );
    expect(inputValidationTrace.closed.map(normalize).sort()).toEqual(
      inputValidationTrace.opened.map(normalize).sort(),
    );
    expect(inputValidationTrace.descriptors.size).toBe(0);
  });

  it.each(['same-bytes', 'changed-bytes'] as const)(
    'R9 replaced physical input reopens the read handle and preserves %s semantics',
    async (variant) => {
      const bytes = chapteredNovel(3),
        first = writeSourceFile('held-a.txt', bytes),
        second = writeSourceFile('held-b.txt', bytes);
      inputValidationTrace.active = true;
      inputValidationTrace.postParse = false;
      inputValidationTrace.sourceRoot = SOURCES_DIR;
      inputValidationTrace.opened = [];
      inputValidationTrace.closed = [];
      inputValidationTrace.openedIdentities = new Map();
      let replaced = false;
      afterOwnedParse.run = () => {
        inputValidationTrace.postParse = true;
        if (replaced) return;
        replaced = true;
        renameSync(second, second + '.retired');
        writeFileSync(second, variant === 'same-bytes' ? bytes : bytes.replace('第一', '第二'));
      };
      const result = await handlers.importMaterials({
        scope: 'global',
        absolutePaths: [first, second],
      });
      expect(replaced).toBe(true);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      const normalize = (file: string) => path.resolve(file).toLowerCase();
      expect(
        inputValidationTrace.opened.filter((file) => normalize(file) === normalize(second)).length,
      ).toBeGreaterThan(1);
      expect(inputValidationTrace.openedIdentities.get(path.resolve(second))?.size).toBe(2);
      expect(inputValidationTrace.closed.length).toBe(inputValidationTrace.opened.length);
      expect(inputValidationTrace.descriptors.size).toBe(0);
      if (variant === 'same-bytes') {
        expect(result.imported).toHaveLength(2);
        expect(result.failed).toEqual([]);
        expect(notifySpy).toHaveBeenCalledTimes(2);
      } else {
        expect(result.imported).toEqual([]);
        expect(result.failed).toHaveLength(2);
        expect(notifySpy).not.toHaveBeenCalled();
        for (const name of ['held-a', 'held-b'])
          expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived', name + '.md'))).toBe(false);
        if (!fixtureOwner) throw new Error('real fixture owner absent');
        expect(
          readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
        ).toEqual([]);
      }
    },
  );

  it.each(['before-open', 'after-directory-listing'] as const)(
    'R9 sensitive leaf substitution reads zero forbidden bytes (%s)',
    async (phase) => {
      const bytes = chapteredNovel(3),
        source = writeSourceFile('leaf-swap.txt', bytes),
        other = writeSourceFile('leaf-peer.txt', bytes);
      const secret = path.join(TEST_HOME, '.ssh', 'leaf-secret.txt');
      mkdirSync(path.dirname(secret), { recursive: true });
      writeFileSync(secret, bytes);
      const info = statSync(secret, { bigint: true }),
        secretIdentity = JSON.stringify([
          String(info.dev),
          String(info.ino),
          String(info.birthtimeNs),
        ]);
      inputValidationTrace.active = true;
      inputValidationTrace.postParse = false;
      inputValidationTrace.sourceRoot = SOURCES_DIR;
      inputValidationTrace.allReadIdentities = [];
      inputValidationTrace.opened = [];
      inputValidationTrace.closed = [];
      let swapped = false;
      afterOwnedParse.run = () => {
        if (inputValidationTrace.postParse) return;
        inputValidationTrace.postParse = true;
        if (phase === 'before-open') {
          renameSync(source, source + '.retained');
          writeFileSync(source, bytes);
        }
      };
      const swap = () => {
        if (swapped || !inputValidationTrace.postParse) return;
        swapped = true;
        rmSync(source);
        symlinkSync(secret, source);
      };
      if (phase === 'before-open')
        inputValidationTrace.beforeOpen = (file) => {
          if (path.resolve(file).toLowerCase() === path.resolve(source).toLowerCase()) swap();
        };
      else
        inputValidationTrace.afterEntries = (directory) => {
          if (path.resolve(directory).toLowerCase() === path.resolve(SOURCES_DIR).toLowerCase())
            swap();
        };
      const result = await handlers.importMaterials({
        scope: 'global',
        absolutePaths: [source, other],
      });
      expect(swapped).toBe(true);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.imported).toEqual([]);
      expect(result.failed).toHaveLength(2);
      expect(notifySpy).not.toHaveBeenCalled();
      // Includes readFileSync(path) and readSync(fd) from ALL directories, keyed
      // by actual physical file, so a sensitive symlink read cannot escape tracing.
      expect(inputValidationTrace.allReadIdentities).not.toContain(secretIdentity);
      expect(inputValidationTrace.closed.length).toBe(inputValidationTrace.opened.length);
      expect(inputValidationTrace.descriptors.size).toBe(0);
      for (const name of ['leaf-swap', 'leaf-peer'])
        expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived', name + '.md'))).toBe(false);
      if (!fixtureOwner) throw new Error('real fixture owner absent');
      expect(
        readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
      ).toEqual([]);
    },
  );

  it('R9 copied revision changed before registration refuses before parser or native admission', async () => {
    const bytes = chapteredNovel(3),
      source = writeSourceFile('copy-capture.txt', bytes);
    let replaced = false;
    inputValidationTrace.beforeRegister = (relative) => {
      if (replaced) return;
      replaced = true;
      writeFileSync(path.join(GLOBAL_MATERIALS, relative), bytes.replace('第一', '第二'));
    };
    const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [source] });
    expect(replaced).toBe(true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(notifySpy).not.toHaveBeenCalled();
    expect(currentDiagnostic?.parse.started).toBe(0);
    expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived', 'copy-capture.md'))).toBe(false);
    expect(
      getDb().prepare("SELECT material_id FROM closure_material WHERE scope='global'").all(),
    ).toEqual([]);
    if (!fixtureOwner) throw new Error('real fixture owner absent');
    expect(
      readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
    ).toEqual([]);
  });

  it('R7 parent retarget during an ordinary validation pass refuses the whole batch without publishing either member', async () => {
    const initial = path.join(SOURCES_DIR, 'ordinary-initial'),
      link = path.join(SOURCES_DIR, 'ordinary-link');
    mkdirSync(initial, { recursive: true });
    const sensitive = path.join(TEST_HOME, '.ssh');
    mkdirSync(sensitive, { recursive: true });
    const names = ['guard-a.txt', 'guard-b.txt'],
      bytes = chapteredNovel(3);
    for (const name of names) {
      writeFileSync(path.join(initial, name), bytes);
      writeFileSync(path.join(sensitive, name), bytes);
    }
    symlinkSync(initial, link, process.platform === 'win32' ? 'junction' : 'dir');
    inputValidationTrace.active = true;
    inputValidationTrace.postParse = false;
    inputValidationTrace.sourceRoot = SOURCES_DIR;
    inputValidationTrace.nativeResolutions = [];
    inputValidationTrace.reads = [];
    let retargeted = false;
    afterOwnedParse.run = () => {
      inputValidationTrace.postParse = true;
    };
    inputValidationTrace.afterRead = () => {
      if (retargeted) return;
      retargeted = true;
      rmBestEffort(link);
      symlinkSync(sensitive, link, process.platform === 'win32' ? 'junction' : 'dir');
    };
    const result = await handlers.importMaterials({
      scope: 'global',
      absolutePaths: names.map((name) => path.join(link, name)),
    });
    expect(retargeted).toBe(true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported).toEqual([]);
    expect(result.failed.length).toBeGreaterThan(0);
    expect(notifySpy).not.toHaveBeenCalled();
    for (const name of names)
      expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived', name.replace('.txt', '.md')))).toBe(
        false,
      );
    expect(
      getDb().prepare("SELECT material_id FROM closure_material WHERE scope='global'").all(),
    ).toEqual([]);
    if (!fixtureOwner) throw new Error('real fixture owner absent');
    expect(
      readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
    ).toEqual([]);
  });

  it.each(['safe-target', 'sensitive-retarget'] as const)(
    'R7 file-link full-resolution fallback preserves %s after parser await',
    async (fault) => {
      const bytes = chapteredNovel(3),
        target = writeSourceFile('leaf-target.txt', bytes),
        source = path.join(SOURCES_DIR, 'leaf-link.txt');
      symlinkSync(target, source);
      inputValidationTrace.active = true;
      inputValidationTrace.postParse = false;
      inputValidationTrace.sourceRoot = SOURCES_DIR;
      inputValidationTrace.nativeResolutions = [];
      inputValidationTrace.reads = [];
      const sensitive = path.join(TEST_HOME, '.ssh');
      mkdirSync(sensitive, { recursive: true });
      const secret = path.join(sensitive, 'same-bytes.txt');
      writeFileSync(secret, bytes);
      let parsed = false;
      afterOwnedParse.run = () => {
        if (parsed) return;
        parsed = true;
        inputValidationTrace.postParse = true;
        if (fault === 'sensitive-retarget') {
          rmSync(source);
          symlinkSync(secret, source);
        }
      };
      const result = await handlers.importMaterials({ scope: 'global', absolutePaths: [source] });
      expect(parsed).toBe(true);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(
        inputValidationTrace.nativeResolutions.some(
          (file) => path.resolve(file).toLowerCase() === path.resolve(source).toLowerCase(),
        ),
      ).toBe(true);
      if (fault === 'safe-target') {
        expect(result.imported).toHaveLength(1);
        expect(result.failed).toEqual([]);
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/leaf-link.md'))).toBe(true);
      } else {
        expect(result.imported).toEqual([]);
        expect(result.failed.length).toBeGreaterThan(0);
        expect(notifySpy).not.toHaveBeenCalled();
        expect(existsSync(path.join(GLOBAL_MATERIALS, '.derived/leaf-link.md'))).toBe(false);
        if (!fixtureOwner) throw new Error('real fixture owner absent');
        expect(
          readDb(fixtureOwner.dbPath, (db) => db.prepare('SELECT record FROM entries').all()),
        ).toEqual([]);
      }
    },
  );

  it('R7 a genuine local parser failure remains isolated while current sibling imports and native failure publication complete', async () => {
    const first = writeSourceFile('partial-a.txt', chapteredNovel(3)),
      bad = writeSourceFile('partial-b.srt', 'malformed subtitle with no cue or timestamp'),
      last = writeSourceFile('partial-c.txt', chapteredNovel(3));
    const result = await handlers.importMaterials({
      scope: 'global',
      absolutePaths: [first, bad, last],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.imported.map((item) => item.name)).toEqual(['partial-a.txt', 'partial-c.txt']);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].name).toBe('partial-b.srt');
    expect(result.rejected).toEqual([]);
    const failedId = materialIdFor('global', 'partial-b.srt');
    expect(getMaterialRow(failedId)?.status).toBe('failed');
    expect(notifySpy).toHaveBeenCalledTimes(3); // R6 also broadcasts the real failed row.
    if (!fixtureOwner) throw new Error('real fixture owner absent');
    const outcomes = fixtureOwner.readLocalFailures('partial-b.srt');
    expect(outcomes).toHaveLength(1);
    expect(fixtureOwner.readLocalFailureReceipt(outcomes[0], 'intent')).toBeDefined();
    expect(fixtureOwner.readLocalFailureReceipt(outcomes[0], 'published')).toBeDefined();
    expect(
      readDb(fixtureOwner.dbPath, (db) =>
        db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get(),
      ),
    ).toEqual({ n: 0 });
  });

  it('materials:import 同 stem 异扩展拒收 stem-conflict（CR-001）——同批 + 磁盘既有 + 同扩展豁免', async () => {
    // 同批：foo.txt + foo.md → 派生 .md 镜像 `.derived/foo.md` 同路径互覆写——后到者拒收。
    const fooTxt = writeSourceFile('foo.txt', chapteredNovel(3));
    const fooMd = writeSourceFile('foo.md', chapteredNovel(3));
    const res = await handlers.importMaterials({
      scope: 'project',
      projectId: PID,
      absolutePaths: [fooTxt, fooMd],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.imported.map((i) => i.name)).toEqual(['foo.txt']);
    expect(res.rejected).toEqual([{ name: 'foo.md', kind: 'stem-conflict' }]);
    expect(existsSync(path.join(PROJECT_DIR, 'materials', 'foo.md'))).toBe(false);

    // 同 stem **同**扩展不受 stem-conflict 拦（走 uniquePath 重名序号——既有语义保持）。
    const sameExt = await handlers.importMaterials({
      scope: 'project',
      projectId: PID,
      absolutePaths: [fooTxt, fooTxt],
    });
    expect(sameExt.ok).toBe(true);
    if (!sameExt.ok) return;
    expect(sameExt.rejected).toEqual([]);
    expect(sameExt.imported.map((i) => i.relPath)).toEqual(['foo-1.txt', 'foo-2.txt']);

    // 磁盘既有（未登记也拦——覆盖「拷入成功登记失败/watcher 待自愈」窗口与手工放入件）：
    // materials/ 根已有 novel.txt，导入 novel.pdf → 拒收。
    writeProjectSource('novel.txt', chapteredNovel(2));
    const novelPdf = writeSourceFile('novel.pdf', 'pdf-bytes（拒收于拷入前，内容不解析）');
    const disk = await handlers.importMaterials({
      scope: 'project',
      projectId: PID,
      absolutePaths: [novelPdf],
    });
    expect(disk.ok).toBe(true);
    if (!disk.ok) return;
    expect(disk.rejected).toEqual([{ name: 'novel.pdf', kind: 'stem-conflict' }]);
    expect(disk.imported).toHaveLength(0);
  });

  it('materials:import 敏感源 symlink/junction 经 realpath 解析后拒收 sensitive（CR-011/023）', async () => {
    // isSensitiveImportSource 的 deny 清单以 os.homedir() 为基——spy 到 TEST_HOME
    //（realpath 归一，防 8.3 短路径/macOS /var 两形态失配）。
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(realpathSync(TEST_HOME));
    try {
      const sshDir = path.join(TEST_HOME, '.ssh');
      mkdirSync(sshDir, { recursive: true });
      writeFileSync(path.join(sshDir, 'secret.txt'), 'top secret', 'utf-8');
      // 链接目录进拖拽源（win32 junction 免管理员；unix symlink）——path.resolve 不解析，
      // 修复前凭「链接自身路径不在清单」绕过敏感门（CR-023 实测锚）。
      mkdirSync(SOURCES_DIR, { recursive: true }); // beforeEach 清过——symlink 需父目录在
      const linkDir = path.join(SOURCES_DIR, 'sec-link');
      symlinkSync(sshDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const viaLink = path.join(linkDir, 'secret.txt');
      expect(existsSync(viaLink)).toBe(true);

      const res = await handlers.importMaterials({
        scope: 'project',
        projectId: PID,
        absolutePaths: [viaLink],
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.rejected).toEqual([{ name: 'secret.txt', kind: 'sensitive' }]);
      expect(res.imported).toHaveLength(0);
      // 未拷入材料库（敏感内容零落盘）。
      expect(existsSync(path.join(PROJECT_DIR, 'materials', 'secret.txt'))).toBe(false);
    } finally {
      homedirSpy.mockRestore();
    }
  });

  it('materials:import 源消失（TOCTOU）拒收 missing（CR-011——不复用 unsupported-format）', async () => {
    const res = await handlers.importMaterials({
      scope: 'project',
      projectId: PID,
      absolutePaths: [path.join(SOURCES_DIR, 'gone.txt')],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.rejected).toEqual([{ name: 'gone.txt', kind: 'missing' }]);
    expect(res.failed).toHaveLength(0);
  });

  it('materials:delete 二进制原件原字节快照兜底（CR-024——docx 全链登记→删除→快照全等）', async () => {
    const docx = buildDocxFixture('二进制删除快照样文');
    const full = path.join(PROJECT_DIR, 'materials', 'sample.docx');
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, docx);
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'sample.docx');
    expect(pr.outcome).toBe('registered');

    const res = await handlers.deleteMaterial({ materialId: pr.materialId! });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(existsSync(full)).toBe(false);

    // localHistory 的 TEXT_EXT_RE 排除 docx——本路径原字节直拷补齐（确认弹窗承诺成立）。
    const histDir = path.join(PROJECT_DIR, '.closure', 'history', 'materials', 'sample.docx');
    expect(existsSync(histDir)).toBe(true);
    const snaps = readdirSync(histDir).sort();
    expect(snaps.length).toBeGreaterThanOrEqual(1);
    expect(readFileSync(path.join(histDir, snaps[snaps.length - 1]!)).equals(docx)).toBe(true);
    // 派生 .md（文本面）仍走既有 localHistory 快照。
    expect(existsSync(path.join(PROJECT_DIR, '.closure', 'history', 'materials', '.derived'))).toBe(
      true,
    );
  });

  it('materials:import 坏参 / 未注册 projectId', async () => {
    expect(
      await handlers.importMaterials({ scope: 'project', absolutePaths: ['C:/x.txt'] }),
    ).toEqual(expect.objectContaining({ ok: false, error: 'unregistered' }));
    expect(await handlers.importMaterials({ scope: 'global', absolutePaths: [] })).toEqual(
      expect.objectContaining({ ok: false, error: 'invalid-input' }),
    );
    expect(
      await handlers.importMaterials({
        scope: 'project',
        projectId: '99999',
        absolutePaths: ['C:/x.txt'],
      }),
    ).toEqual(expect.objectContaining({ ok: false, error: 'unregistered' }));
  });

  it('materials:update-provenance 五字段 patch + COALESCE 重摄取不清既有值（F-05 闭环）', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;

    // patch：缺省字段不动（只给 medium + author）。
    const res = await handlers.updateProvenance({
      materialId,
      patch: { medium: 'novel_text', author: '原作者甲' },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.material.provenance.medium).toBe('novel_text');
    expect(res.material.provenance.author).toBe('原作者甲');
    expect(res.material.provenance.tier).toBe('unspecified'); // 缺省不动
    expect(res.material.provenance.lang).toBeNull();

    // 🔑 COALESCE 闭环：patch 后重摄取（watcher/reingest 同路）不清用户策展值。
    const re = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    expect(re.outcome).toBe('reused');
    const afterReingest = getMaterialRow(materialId)!;
    expect(afterReingest.provenance.medium).toBe('novel_text');
    expect(afterReingest.provenance.author).toBe('原作者甲');

    // null 清空 + tier 改档。
    const res2 = await handlers.updateProvenance({
      materialId,
      patch: { author: null, tier: 'community', lang: 'zh' },
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.material.provenance.author).toBeNull();
    expect(res2.material.provenance.tier).toBe('community');
    expect(res2.material.provenance.lang).toBe('zh');

    // 坏 patch 拒（空 medium）+ 未知材料 not-found。
    expect(await handlers.updateProvenance({ materialId, patch: { medium: '  ' } })).toEqual(
      expect.objectContaining({ ok: false, error: 'invalid-patch' }),
    );
    expect(
      await handlers.updateProvenance({ materialId: 'mat-000000000000', patch: { author: 'x' } }),
    ).toEqual(expect.objectContaining({ ok: false, error: 'not-found' }));
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({ materialId, reason: 'provenance-updated' }),
    );
  });

  it('materials:update-provenance description 后补（E10.2a）：patch 往返 + 空串归 null + 重摄取防清闭环', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;
    expect(getMaterialRow(materialId)!.provenance.description).toBeNull(); // 摄取期缺省 null

    // 后补简介（多行文本——patch 面与 author 三字段同型）。
    const res = await handlers.updateProvenance({
      materialId,
      patch: { description: 'B 站经验视频：如何铺垫情绪与信息差' },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.material.provenance.description).toBe('B 站经验视频：如何铺垫情绪与信息差');
    expect(getMaterialRow(materialId)!.provenance.description).toBe(
      'B 站经验视频：如何铺垫情绪与信息差',
    );

    // 🔑 F-03 防清闭环：后补后重摄取（watcher/reingest 同路）——preserveCuratedProvenance
    // 保留用户简介（description 与 author/medium 同列 COALESCE，F-03）。
    const re = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    expect(re.outcome).toBe('reused');
    expect(getMaterialRow(materialId)!.provenance.description).toBe(
      'B 站经验视频：如何铺垫情绪与信息差',
    );

    // 空串 / 纯空白归 null（表单空输入语义，同 author 三字段）。
    const cleared = await handlers.updateProvenance({ materialId, patch: { description: '   ' } });
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(cleared.material.provenance.description).toBeNull();
    // 显式 null 同效（清空语义）。
    const explicitNull = await handlers.updateProvenance({
      materialId,
      patch: { description: null },
    });
    expect(explicitNull.ok).toBe(true);
    expect(getMaterialRow(materialId)!.provenance.description).toBeNull();

    // 坏类型拒（invalid-patch——rawInput unknown 面的运行时防御）。
    expect(await handlers.updateProvenance({ materialId, patch: { description: 42 } })).toEqual(
      expect.objectContaining({ ok: false, error: 'invalid-patch' }),
    );

    // CR-6：简介长度上限三处齐的 handler 面（单源 MATERIAL_DESCRIPTION_MAX_CHARS）——
    // 恰上限字数合法；+1 字 invalid-input（mirror update-name 超长档；textarea maxLength
    // 是 UX 面，paste/程序调用仍可超，handler 是权威闸）。
    const exactLen = await handlers.updateProvenance({
      materialId,
      patch: { description: '简'.repeat(MATERIAL_DESCRIPTION_MAX_CHARS) },
    });
    expect(exactLen.ok).toBe(true);
    expect(
      await handlers.updateProvenance({
        materialId,
        patch: { description: '简'.repeat(MATERIAL_DESCRIPTION_MAX_CHARS + 1) },
      }),
    ).toEqual(expect.objectContaining({ ok: false, error: 'invalid-input' }));
  });

  it('materials:update-name 标题编辑（E10.2a）：校验态（空/超长/缺字段）+ UPDATE 落库 + name-updated 广播 + materialId 不变', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;

    // 合法改名（trim 生效）：name 列更新，materialId 路径身份不变（design §3.1）。
    const res = await handlers.updateName({ materialId, name: '  我的视频标题  ' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.material.name).toBe('我的视频标题');
    expect(res.material.materialId).toBe(materialId);
    expect(getMaterialRow(materialId)!.name).toBe('我的视频标题');
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'project',
        projectId: PID,
        materialId,
        reason: 'name-updated',
      }),
    );

    // 边界：恰 MATERIAL_NAME_MAX_CHARS 字合法；+1 字 invalid-input（上限单源 shared-contracts）。
    const exact = await handlers.updateName({
      materialId,
      name: '标'.repeat(MATERIAL_NAME_MAX_CHARS),
    });
    expect(exact.ok).toBe(true);
    expect(
      await handlers.updateName({ materialId, name: '标'.repeat(MATERIAL_NAME_MAX_CHARS + 1) }),
    ).toEqual(expect.objectContaining({ ok: false, error: 'invalid-input' }));

    // 空白 / 缺 name / 非字符串（rawInput unknown 面运行时防御）/ 未知材料 not-found。
    expect(await handlers.updateName({ materialId, name: '   ' })).toEqual(
      expect.objectContaining({ ok: false, error: 'invalid-input' }),
    );
    expect(await handlers.updateName({ materialId })).toEqual(
      expect.objectContaining({ ok: false, error: 'invalid-input' }),
    );
    expect(await handlers.updateName({ materialId, name: 42 })).toEqual(
      expect.objectContaining({ ok: false, error: 'invalid-input' }),
    );
    expect(await handlers.updateName({ materialId: 'mat-000000000000', name: 'x' })).toEqual(
      expect.objectContaining({ ok: false, error: 'not-found' }),
    );
    // 校验失败零广播（notifySpy 上面的合法路径已计入——此处只验失败面不新增）。
    const callsBefore = notifySpy.mock.calls.length;
    await handlers.updateName({ materialId, name: '' });
    expect(notifySpy.mock.calls.length).toBe(callsBefore);
  });

  it('materials:reingest 内容变更重摄取 + 未知材料', async () => {
    writeProjectSource('novel.txt', chapteredNovel());
    const pr = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'novel.txt');
    const materialId = pr.materialId!;
    const hashBefore = getMaterialRow(materialId)!.contentHash;

    // 原件未变 → reused（沿用存档章界）。
    const same = await handlers.reingestMaterial({ materialId });
    expect(same).toEqual({ ok: true, outcome: 'reused', materialId });

    // 🔑 标题防清（E10.2a 收口 patch）：用户改题后经最重路径验证——
    expect((await handlers.updateName({ materialId, name: '我的视频标题' })).ok).toBe(true);

    // 内容变更 → 重摄取（outcome registered + hash 变化）。
    writeProjectSource('novel.txt', chapteredNovel(5));
    const changed = await handlers.reingestMaterial({ materialId });
    expect(changed).toEqual({ ok: true, outcome: 'registered', materialId });
    expect(getMaterialRow(materialId)!.contentHash).not.toBe(hashBefore);
    expect(getMaterialRow(materialId)!.chapters).toHaveLength(5);
    // 完整重摄取不清用户标题（既有 name ≠ stem 必为策展值——materialId 路径身份、
    // 同路径 stem 恒定；mirror preserveCuratedProvenance 哲学）。
    expect(getMaterialRow(materialId)!.name).toBe('我的视频标题');
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({ materialId, reason: 'reingested' }),
    );

    expect(await handlers.reingestMaterial({ materialId: 'mat-000000000000' })).toEqual({
      ok: false,
      error: 'not-found',
    });
  });

  it('registerMaterialIpc 注册零抛（ipcMain mock 收七个通道）', () => {
    expect(() => registerMaterialIpc()).not.toThrow();
    expect(typeof sendMaterialChanged).toBe('function');
  });

  // ── E10.4 W2：materials:import-online / materials:search-online ──

  describe('E10.4 在线导入与关键词发现（W2）', () => {
    const WIKI_URL = 'https://zh.moegirl.org.cn/明日方舟';

    /** 在线抽取成功 fixture（onlineMaterial.fetchOnlinePageAsMarkdown 的 partial mock 返回值）。 */
    function extractionFixture(overrides: Record<string, unknown> = {}) {
      return {
        ok: true as const,
        content: chapteredNovel(3),
        truncated: false,
        originalChars: chapteredNovel(3).length,
        title: '明日方舟',
        finalUrl: WIKI_URL,
        author: null,
        originDate: null,
        ...overrides,
      };
    }

    function globalChunkRowCount(materialId: string): number {
      return (
        getDb()
          .prepare(
            "SELECT COUNT(*) AS n FROM closure_craft_entry WHERE source_kind='material_chunk' AND craft_id LIKE ? ESCAPE '\\'",
          )
          .get(`mat:${materialId}.ch%`) as { n: number }
      ).n;
    }

    beforeEach(() => {
      fetchOnlinePageAsMarkdownMock.mockReset();
      searchOnlineSourcesCoreMock.mockReset();
    });

    it('快乐路径（全局车道，community-wiki）：落盘 materials/online/ + provenance 预填 + 双车道 chunk + 广播', async () => {
      fetchOnlinePageAsMarkdownMock.mockResolvedValue(extractionFixture());
      const res = await handlers.importOnlineMaterial({
        url: WIKI_URL,
        scope: 'global',
        category: 'community-wiki',
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const fileName = res.sourcePath; // 全局车道 sourcePath 恒等车道内相对路径
      expect(fileName).toMatch(/^online\/明日方舟-[0-9a-f]{8}\.md$/);
      expect(res.outcome).toBe('registered');
      expect(res.truncated).toBe(false);
      expect(res.name).toBe('明日方舟');

      // 落盘：原件（抽取文本即原件）+ 派生 .md（分章标记）。
      expect(existsSync(path.join(GLOBAL_MATERIALS, res.sourcePath))).toBe(true);
      expect(
        existsSync(
          path.join(GLOBAL_MATERIALS, '.derived', 'online', path.basename(res.sourcePath)),
        ),
      ).toBe(true);

      // 登记行：provenance 预填（P2 seam）+ 页面标题显示名。
      const row = getMaterialRow(res.materialId)!;
      expect(row).not.toBeNull();
      expect(row!.provenance.medium).toBe('wiki');
      expect(row!.provenance.tier).toBe('community');
      expect(row!.provenance.via).toBe('web-fetch');
      expect(row!.provenance.url).toBe(WIKI_URL);
      expect(row!.name).toBe('明日方舟');
      expect(row!.status).toBe('ready');

      // 全局车道 chunk 行（query_craft 检索面——AC1 消费断言）。
      expect(globalChunkRowCount(res.materialId)).toBeGreaterThan(0);

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'global',
          projectId: null,
          materialId: res.materialId,
          reason: 'imported',
        }),
      );
    });

    it('同 URL 重导：内容未变 → reused 幂等（AC4）；内容变更 → reingest 语义且行刷新', async () => {
      fetchOnlinePageAsMarkdownMock.mockResolvedValue(extractionFixture());
      const first = await handlers.importOnlineMaterial({
        url: WIKI_URL,
        scope: 'global',
        category: 'community-wiki',
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const hashBefore = getMaterialRow(first.materialId)!.contentHash;

      // 内容未变 → reused（幂等 skip，不重复烧登记）。
      const again = await handlers.importOnlineMaterial({
        url: WIKI_URL,
        scope: 'global',
        category: 'community-wiki',
      });
      expect(again).toMatchObject({ ok: true, outcome: 'reused', materialId: first.materialId });
      // CR-15：reused 如实广播（'reingested' 对未变内容语义误导；additive enum，UI refresh-only）。
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({ materialId: first.materialId, reason: 'reused' }),
      );
      expect(getMaterialRow(first.materialId)!.contentHash).toBe(hashBefore);

      // 内容变更 → registered（reingest 语义）：派生与 hash 刷新，行仍单条。
      fetchOnlinePageAsMarkdownMock.mockResolvedValue(
        extractionFixture({ content: chapteredNovel(5), title: '明日方舟' }),
      );
      const changed = await handlers.importOnlineMaterial({
        url: WIKI_URL,
        scope: 'global',
        category: 'community-wiki',
      });
      expect(changed).toMatchObject({
        ok: true,
        outcome: 'registered',
        materialId: first.materialId,
      });
      expect(getMaterialRow(first.materialId)!.contentHash).not.toBe(hashBefore);
      expect(getMaterialRow(first.materialId)!.chapters).toHaveLength(5);
      const listed = await handlers.listMaterials({ scope: 'global' });
      expect(listed.filter((m) => m.materialId === first.materialId)).toHaveLength(1);
    });

    it('类别→medium/tier 映射矩阵（R3 四档，各 URL 独立材料行）', async () => {
      const cases: Array<{ category: string; url: string; medium: string; tier: string }> = [
        {
          category: 'community-wiki',
          url: 'https://zh.moegirl.org.cn/阿米娅',
          medium: 'wiki',
          tier: 'community',
        },
        {
          category: 'criticism',
          url: 'https://example.com/review/arknights',
          medium: 'criticism',
          tier: 'criticism',
        },
        {
          category: 'author-interview',
          url: 'https://example.com/interview/writer',
          medium: 'interview',
          tier: 'original',
        },
        {
          category: 'other',
          url: 'https://example.com/misc/page',
          medium: 'other',
          tier: 'unspecified',
        },
      ];
      for (const c of cases) {
        fetchOnlinePageAsMarkdownMock.mockResolvedValue(
          extractionFixture({ finalUrl: c.url, title: '页面标题' }),
        );
        const res = await handlers.importOnlineMaterial({
          url: c.url,
          scope: 'global',
          category: c.category,
        });
        expect(res.ok).toBe(true);
        if (!res.ok) continue;
        const row = getMaterialRow(res.materialId)!;
        expect(row!.provenance.medium).toBe(c.medium);
        expect(row!.provenance.tier).toBe(c.tier);
      }
    });

    it('长页截断如实（W2 接线半）：IPC 行 truncated + quality.parseNotes 截断注记 + author/originDate 预填', async () => {
      // 抽取半（truncated 标记/尾注内容/元数据提取）归 onlineMaterial.test.ts；本用例钉
      // IPC 登记半的 extraParseNotes 与 provenanceOverrides 条件展开接线（author/originDate
      // 取到才写的 spread 分支——快乐路径 author:null 只盖缺席侧）。
      fetchOnlinePageAsMarkdownMock.mockResolvedValue(
        extractionFixture({
          truncated: true,
          originalChars: 450_000,
          author: '考据作者',
          originDate: '2024-05-01',
        }),
      );
      const res = await handlers.importOnlineMaterial({
        url: WIKI_URL,
        scope: 'global',
        category: 'community-wiki',
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.truncated).toBe(true);
      const row = getMaterialRow(res.materialId)!;
      expect(row).not.toBeNull();
      // extraParseNotes 单源注记落 quality.parseNotes（截断 parseNote 持久面之一——后续
      // 重解析按解析面重建会冲掉，best-effort 面已注记于 seam 注释）。
      expect(row!.quality.parseNotes).toContain(onlineTruncationNote(450_000));
      expect(row!.provenance.author).toBe('考据作者');
      expect(row!.provenance.originDate).toBe('2024-05-01');
    });

    it.each([false, true])(
      'Jina retrieval attribution survives material storage and watcher reingest (truncated=%s)',
      async (truncated) => {
        const note =
          '正文经Jina备用读取；入口 https://r.jina.ai/https://example.com/page；原始读取时间 2026-10-19T01:02:03.000Z';
        const source = `${chapteredNovel(3)}\n\n---\n\n> ${note}`;
        fetchOnlinePageAsMarkdownMock.mockResolvedValue(
          extractionFixture({
            content: source,
            retrievalNotes: [note],
            truncated,
            originalChars: truncated ? 450_000 : source.length,
            ...(truncated ? { retainedChars: 399_777 } : {}),
          }),
        );
        const res = await handlers.importOnlineMaterial({
          url: WIKI_URL,
          scope: 'global',
          category: 'community-wiki',
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        const row = getMaterialRow(res.materialId)!;
        expect(row.provenance.url).toBe(WIKI_URL); // relay never replaces the original source
        expect(row.quality.parseNotes).toContain(note);
        if (truncated)
          expect(row.quality.parseNotes).toContain(onlineTruncationNote(450_000, 399_777));
        expect(readFileSync(path.join(GLOBAL_MATERIALS, res.sourcePath), 'utf8')).toBe(source);
        await registerMaterial({ scope: 'global' }, res.sourcePath);
        // Parser facts/quality notes can rebuild, but attribution remains in the source file.
        expect(getMaterialRow(res.materialId)!.provenance.url).toBe(WIKI_URL);
        expect(readFileSync(path.join(GLOBAL_MATERIALS, res.sourcePath), 'utf8')).toContain(note);
      },
    );

    it('P2 竞态 belt：watcher 式默认 provenance 重登记不清预填（COALESCE 半）', async () => {
      fetchOnlinePageAsMarkdownMock.mockResolvedValue(extractionFixture());
      const res = await handlers.importOnlineMaterial({
        url: WIKI_URL,
        scope: 'global',
        category: 'community-wiki',
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      // 模拟 watcher 对落盘事件的晚到 registerMaterial（无 overrides——默认 provenance 产物）。
      // CR-17 据实钉死（判定链 materialIngest :1214-1233）：登记行已在（首登完成）+ 原件未变
      // + 派生 .md 往返稳定 → REUSE 裁决 outcome='reused' 单一确定；'registered' 臂需要内容
      // 变更或派生人工编辑（reingest-skipped-manual 折叠进 registered），本场景两者皆无。
      const watcherLike = await registerMaterial({ scope: 'global' }, res.sourcePath);
      expect(watcherLike.outcome).toBe('reused');
      const row = getMaterialRow(res.materialId)!;
      // 预填保留（tier/medium/url 非 null 既有值 COALESCE 优先；标题名策展防清）。
      expect(row!.provenance.tier).toBe('community');
      expect(row!.provenance.medium).toBe('wiki');
      expect(row!.provenance.url).toBe(WIKI_URL);
      expect(row!.name).toBe('明日方舟');
      // via 是管线事实字段（恒取本轮解析路径）——watcher 重解析按设计落本轮值，非预填流失。
      expect(row!.provenance.via).not.toBe('web-fetch');
    });

    it('sha8 撞库加宽（CR-4）：stem 已占且登记行 provenance.url 异源 → hash 加宽派生异 stem', async () => {
      const collideUrl = 'https://example.com/collide-target';
      fetchOnlinePageAsMarkdownMock.mockResolvedValue(extractionFixture({ finalUrl: collideUrl }));
      // 预置：stem8 已被另一页占（模拟真 sha8 撞库/同 stem 异页）——文件在、登记行 url 异源。
      const stem8 = onlineStemForUrl(collideUrl);
      mkdirSync(path.join(GLOBAL_MATERIALS, 'online'), { recursive: true });
      writeFileSync(
        path.join(GLOBAL_MATERIALS, 'online', `${stem8}.md`),
        chapteredNovel(3),
        'utf-8',
      );
      const prior = await registerMaterial({ scope: 'global' }, `online/${stem8}.md`, {
        provenanceOverrides: { url: 'https://other.example/elsewhere' },
      });
      expect(prior.outcome).toBe('registered');

      const res = await handlers.importOnlineMaterial({
        url: collideUrl,
        scope: 'global',
        category: 'other',
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      // 加宽：stem12（异 stem 异 materialId——不覆写先登页）。
      expect(res.sourcePath).toMatch(/^online\/.+-[0-9a-f]{12}\.md$/);
      expect(res.sourcePath).not.toBe(`online/${stem8}.md`);
      expect(getMaterialRow(res.materialId)!.provenance.url).toBe(collideUrl);
      // 先登页的行与文件原样保留（两条材料并存——按 sourcePath 各认一条）。
      expect(existsSync(path.join(GLOBAL_MATERIALS, 'online', `${stem8}.md`))).toBe(true);
      const listed = await handlers.listMaterials({ scope: 'global' });
      expect(listed.some((m) => m.sourcePath === `online/${stem8}.md`)).toBe(true);
      expect(listed.some((m) => m.materialId === res.materialId)).toBe(true);
      expect(listed).toHaveLength(2);
    });

    it('stem-conflict TOCTOU 复查（CR-5）：拉取窗口内出现的异扩展占位件 → 写盘前拦下', async () => {
      mkdirSync(path.join(GLOBAL_MATERIALS, 'online'), { recursive: true });
      const stem = onlineStemForUrl(WIKI_URL);
      // 拉取 stub 在 fetch 窗口内落占位件（模拟 watcher/手工在窗口内放入同 stem 异扩展件）——
      // 先于拉取的 cheap 检查过门，写盘前复查接住。
      fetchOnlinePageAsMarkdownMock.mockImplementation(async () => {
        writeFileSync(path.join(GLOBAL_MATERIALS, 'online', `${stem}.txt`), '窗口内出现', 'utf-8');
        return extractionFixture();
      });
      const res = await handlers.importOnlineMaterial({
        url: WIKI_URL,
        scope: 'global',
        category: 'community-wiki',
      });
      expect(res).toMatchObject({ ok: false, error: 'stem-conflict' });
    });

    it('失败分类：invalid-input / unregistered / 拉取半透传 / stem-conflict（先于拉取早退）', async () => {
      // invalid-input 三形态。
      expect(
        await handlers.importOnlineMaterial({ scope: 'global', category: 'other' }),
      ).toMatchObject({ ok: false, error: 'invalid-input' });
      expect(
        await handlers.importOnlineMaterial({
          url: WIKI_URL,
          scope: 'global',
          category: 'not-a-category',
        }),
      ).toMatchObject({ ok: false, error: 'invalid-input' });
      expect(
        await handlers.importOnlineMaterial({ url: WIKI_URL, scope: 'project', category: 'other' }),
      ).toMatchObject({ ok: false, error: 'invalid-input' });

      // unregistered：项目车道 projectId 解析不出。
      expect(
        await handlers.importOnlineMaterial({
          url: WIKI_URL,
          scope: 'project',
          projectId: '99999',
          category: 'other',
        }),
      ).toMatchObject({ ok: false, error: 'unregistered' });

      // 拉取半失败分类透传（bad-url/fetch-failed/empty-content/oversize 来自 onlineMaterial）。
      for (const error of ['bad-url', 'fetch-failed', 'empty-content', 'oversize'] as const) {
        fetchOnlinePageAsMarkdownMock.mockResolvedValue({
          ok: false,
          error,
          message: `${error} 说明文案`,
        });
        const res = await handlers.importOnlineMaterial({
          url: WIKI_URL,
          scope: 'global',
          category: 'community-wiki',
        });
        expect(res).toMatchObject({ ok: false, error });
      }

      // stem-conflict：online/ 内同 stem 异扩展既有件（派生 .md 镜像互覆写风险）——先于拉取早退。
      const stem = onlineStemForUrl(WIKI_URL);
      mkdirSync(path.join(GLOBAL_MATERIALS, 'online'), { recursive: true });
      const conflictAbs = path.join(GLOBAL_MATERIALS, 'online', `${stem}.txt`);
      writeFileSync(conflictAbs, '同名异扩展既有件', 'utf-8');
      fetchOnlinePageAsMarkdownMock.mockResolvedValue(extractionFixture());
      fetchOnlinePageAsMarkdownMock.mockClear(); // 早退断言基线（前轮失败分类用例已触达过 mock）
      const conflict = await handlers.importOnlineMaterial({
        url: WIKI_URL,
        scope: 'global',
        category: 'community-wiki',
      });
      expect(conflict).toMatchObject({ ok: false, error: 'stem-conflict' });
      // 早退：拉取核心未被触达（stem 只依赖 URL）。
      expect(fetchOnlinePageAsMarkdownMock).not.toHaveBeenCalled();
    });

    it('materials:search-online：空 query 模式 B throw；有效入参透传合并核心', async () => {
      await expect(handlers.searchOnlineSources({ query: '   ' })).rejects.toThrow(/query/);
      await expect(handlers.searchOnlineSources(null)).rejects.toThrow(/query/);

      const hit = {
        title: '明日方舟',
        url: WIKI_URL,
        snippet: '词条',
        source: 'wiki:moegirl-cn',
        categoryHint: 'community-wiki',
      };
      searchOnlineSourcesCoreMock.mockResolvedValue([hit]);
      const out = await handlers.searchOnlineSources({ query: ' 明日方舟 ', limit: 5 });
      expect(out).toEqual([hit]);
      expect(searchOnlineSourcesCoreMock).toHaveBeenCalledWith({ query: '明日方舟', limit: 5 });
    });

    it('00000 示范书沙盒防写/防计费拦截 materials:import 与 materials:import-online (CR-waves-acd-3)', () => {
      expect(() =>
        handlers.importMaterials({
          scope: 'project',
          projectId: '00000',
          absolutePaths: [path.join(GLOBAL_MATERIALS, 'drop.txt')],
        }),
      ).toThrow('showcase-sandbox-readonly');
      expect(() =>
        handlers.importOnlineMaterial({
          url: WIKI_URL,
          scope: 'project',
          projectId: '00000',
          category: 'community-wiki',
        }),
      ).toThrow('showcase-sandbox-readonly');
      expect(fetchOnlinePageAsMarkdownMock).not.toHaveBeenCalled();
    });
  });
});
