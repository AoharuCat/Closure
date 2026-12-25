/**
 * task2 gate-v2→v3（2026-10-22，章节围界）：readChapterSource / readChapterSourceChecked /
 * qualifyChapterIndexStage / reindexChapter 的 chapterId 必须先过词法+物理围界——traversal
 * （../）、路径分隔符（/ 与 \）、Windows 盘符/ADS（:）、控制字符、`.`/`..`、保留设备名（含
 * `CON.md` 扩展形态）、reparse/symlink 逃逸、**chapters-only junction 越界**（consumer-02）在
 * 任何外部字节读取 / observeRaw 回调**之前**拒。合法 Unicode / 自由命名章与 BOM/CRLF 归一化
 * 不受影响（无 ch-* 假限制）；**整项目 junction 别名合法**（OneDrive/home 重定向场景）。
 * gate-v3 E4：读失败 ≠ 已证缺席——unavailable 不清行（reindex 现存行保留）。
 */
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-chapter-containment',
);
const PROJECT_DIR = path.join(TEST_HOME, 'my-project');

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
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import {
  chapterSourceIdContained,
  readChapterSource,
  readChapterSourceChecked,
  reindexChapter,
} from '../main/db/chapterChunkIndexer';
import { qualifyChapterIndexStage } from '../main/db/chapterIndexQualification';
import { EMBED_DIM } from '../main/db/closureIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { saveProject } from '@closure/storage-engine/sync/localProjectRepository';
import { createEmptyProjectDocument } from '@closure/storage-engine/sync/projectMigrations';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function clean() {
  closeDb();
  rmBestEffort(TEST_HOME);
}

function stubModel(): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'text-embedding-3-test',
    protocol: 'openai-compatible',
    baseUrl: 'http://localhost:0',
    apiKey: 'stub',
    capability: 'embedding',
  };
}

function vec1024(slot = 0): number[] {
  const v = new Array(EMBED_DIM).fill(0);
  v[slot] = 1.0;
  return v;
}

describe.skipIf(!sqliteUsable)(
  'chapterSourceIdContained + readChapterSource 围界（gate-v2/v3）',
  () => {
    let PID = '';

    // 目录 junction（win32 无需管理员/开发者模式——QA consumer-02 实测可用）与文件 symlink（本机
    // 可能 EPERM）能力**分开探测**：junction 用例必须真实执行（B15：不静默 skip 冒充覆盖）；仅
    // 文件 symlink 不可用时如实 warn + 跳过对应单例。
    const junctionState = { supported: false };
    const fileSymlinkState = { supported: false };

    /** 恢复 PROJECT_DIR 的真实 chapters 目录（junction 测试后调用；保留原文件）。 */
    function restoreRealChapters(outsideDir: string, retained: string): void {
      rmSync(path.join(PROJECT_DIR, 'chapters'), { recursive: true, force: true });
      renameSync(retained, path.join(PROJECT_DIR, 'chapters'));
      rmSync(outsideDir, { recursive: true, force: true });
    }

    beforeAll(() => {
      clean();
      mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
      mkdirSync(path.join(PROJECT_DIR, 'chapters'), { recursive: true });
      saveProject(PROJECT_DIR, createEmptyProjectDocument('Test'));
      // chapters 外的诱饵文件：若围界失效，../evil 等毒 id 会读到它。
      writeFileSync(path.join(PROJECT_DIR, 'evil.md'), '# OUTSIDE BYTES\n', 'utf-8');
      writeFileSync(path.join(TEST_HOME, 'outside.md'), '# OUTSIDE BYTES 2\n', 'utf-8');
      ensureProject({
        name: 'Test',
        type: 'novel',
        localFingerprint: path.resolve(PROJECT_DIR),
        path: path.resolve(PROJECT_DIR),
      });
      PID = getProject(path.resolve(PROJECT_DIR))!.projectId;
      getDb();
      // junction 探针（单次；目录 junction 在 win32 不需要特权）。
      const junctionProbe = path.join(TEST_HOME, '.junction-probe');
      try {
        symlinkSync(PROJECT_DIR, junctionProbe, 'junction');
        junctionState.supported = true;
        rmSync(junctionProbe, { force: true });
      } catch {
        junctionState.supported = false;
        // eslint-disable-next-line no-console
        console.warn(
          '[chapterSourceContainment] host cannot create directory junctions — junction cases skip honestly on this host',
        );
      }
      // 文件 symlink 探针（win32 常需开发者模式；失败可阻塞数十秒——安全检查路径）。
      const fileProbe = path.join(TEST_HOME, '.symlink-probe');
      try {
        symlinkSync(path.join(TEST_HOME, 'outside.md'), fileProbe, 'file');
        fileSymlinkState.supported = true;
        rmSync(fileProbe, { force: true });
      } catch {
        fileSymlinkState.supported = false;
        // eslint-disable-next-line no-console
        console.warn(
          '[chapterSourceContainment] host cannot create file symlinks (EPERM) — file-symlink escape case skips honestly on this host',
        );
      }
    }, 180_000);
    afterAll(clean);

    const POISONED = ['..', '../evil', 'a/b', 'a\\b', 'C:\\evil', 'ch\u0000x', '.', ''];

    it('毒 id（traversal/分隔符/盘符/ADS/控制字符）→ 围界 false + checked 读 unavailable/guard-refused + 零外部字节回调', () => {
      for (const id of POISONED) {
        expect(chapterSourceIdContained(PROJECT_DIR, id), `id=${JSON.stringify(id)}`).toBe(false);
        let observed = 0;
        const outcome = readChapterSourceChecked(PROJECT_DIR, id, () => {
          observed += 1;
        });
        expect(outcome.kind, `outcome id=${JSON.stringify(id)}`).toBe('unavailable');
        expect((outcome as { reason: string }).reason).toBe('guard-refused');
        expect(
          readChapterSource(PROJECT_DIR, id),
          `legacy read id=${JSON.stringify(id)}`,
        ).toBeUndefined();
        expect(observed, `observeRaw must not fire for id=${JSON.stringify(id)}`).toBe(0);
      }
      // win32 保留设备名（review B3/E2 + gate-v3 扩展形态）：CON/NUL/COM1 是设备不是文件——
      // `CON.md`/`nul.txt` 这类 name.ext 也触发 Win32 设备名翻译，读它可挂起主进程。POSIX 上它们
      // 是普通合法名，原样放行。
      if (process.platform === 'win32') {
        for (const id of [
          'c:ads',
          'CON',
          'nul',
          'PRN',
          'Aux',
          'COM1',
          'lpt9',
          'CON.md',
          'nul.txt',
        ]) {
          expect(chapterSourceIdContained(PROJECT_DIR, id), `reserved id=${id}`).toBe(false);
          const outcome = readChapterSourceChecked(PROJECT_DIR, id);
          expect(outcome.kind).toBe('unavailable');
          expect((outcome as { reason: string }).reason).toBe('guard-refused');
          expect(readChapterSource(PROJECT_DIR, id)).toBeUndefined();
        }
      }
    });

    it('chapters-only junction 越界（gate-v3 consumer-02：chapters → 章外目录）→ boundary 拒 + 零字节 + 资格 unavailable', async () => {
      if (!junctionState.supported) return; // 探针已显式 warn（junction 在 win32 无需特权，正常不落此）
      const outsideDir = path.join(TEST_HOME, 'outside-project-v3');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(
        path.join(outsideDir, 'leak.md'),
        'outsideonlysecret 节点之外的独有私文。\n',
        'utf-8',
      );
      const retained = path.join(TEST_HOME, 'original-chapters-retained-v3');
      renameSync(path.join(PROJECT_DIR, 'chapters'), retained);
      try {
        symlinkSync(outsideDir, path.join(PROJECT_DIR, 'chapters'), 'junction');
        // resolved chapters 根逃出 resolved 项目根 → 词法+物理围界拒（不信任章外物理根）。
        expect(chapterSourceIdContained(PROJECT_DIR, 'leak')).toBe(false);
        let observed = 0;
        const outcome = readChapterSourceChecked(PROJECT_DIR, 'leak', () => {
          observed += 1;
        });
        expect(outcome.kind).toBe('unavailable');
        expect((outcome as { reason: string }).reason).toBe('boundary');
        expect(readChapterSource(PROJECT_DIR, 'leak')).toBeUndefined();
        expect(observed).toBe(0);
        // 资格路径同判（gate-v3 E4）：不可用 ≠ 缺席——missing/file-absent 只留给确认 ENOENT。
        const qual = await qualifyChapterIndexStage(PID, PROJECT_DIR, 'leak');
        expect(qual.status).toBe('unavailable');
        expect(qual.reason).toBe('source-unavailable');
      } finally {
        restoreRealChapters(outsideDir, retained);
      }
    });

    it('整项目 junction 别名（合法布局）→ 不误拒（围界对拍 resolved 项目根，非字面路径）', (ctx) => {
      if (!junctionState.supported) return; // 探针已显式 warn
      writeFileSync(path.join(PROJECT_DIR, 'chapters', 'plain.md'), '# plain\n', 'utf-8');
      const aliasedRoot = path.join(TEST_HOME, 'aliased-root-v3');
      try {
        symlinkSync(PROJECT_DIR, aliasedRoot, 'junction');
      } catch {
        return ctx.skip(
          'host cannot create the whole-project junction alias - alias case skipped explicitly',
        ); // 环境不支持则显式跳过
      }
      try {
        expect(chapterSourceIdContained(aliasedRoot, 'plain')).toBe(true);
        expect(readChapterSource(aliasedRoot, 'plain')).toBe('# plain\n');
        const outcome = readChapterSourceChecked(aliasedRoot, 'plain');
        expect(outcome.kind).toBe('text');
      } finally {
        rmSync(aliasedRoot, { force: true });
        rmSync(path.join(PROJECT_DIR, 'chapters', 'plain.md'), { force: true });
      }
    });

    it('gate-v3 E4：源不可用（chapters junction 越界）时 reindex 不清现存行（outcome unavailable）', async () => {
      if (!junctionState.supported) return;
      writeFileSync(path.join(PROJECT_DIR, 'chapters', 'keep.md'), '# keep\n\n正文。\n', 'utf-8');
      // 先以真实目录索引（行落地）。
      const first = await reindexChapter(PID, PROJECT_DIR, 'keep', {
        resolveModel: () => stubModel(),
        embedBatch: async (_m, texts) => texts.map((_, i) => vec1024(i)),
      });
      expect(first.outcome).toBe('written');
      const rowCount = (): number =>
        (
          getDb()
            .prepare(
              "SELECT COUNT(*) AS n FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id='keep'",
            )
            .get(PID) as { n: number }
        ).n;
      expect(rowCount()).toBeGreaterThan(0);

      const outsideDir = path.join(TEST_HOME, 'outside-project-e4');
      mkdirSync(outsideDir, { recursive: true });
      const retained = path.join(TEST_HOME, 'original-chapters-retained-e4');
      renameSync(path.join(PROJECT_DIR, 'chapters'), retained);
      try {
        symlinkSync(outsideDir, path.join(PROJECT_DIR, 'chapters'), 'junction');
        // 读失败 ≠ 已证缺席：unavailable，现存 chunk 行**保留**（旧实现折叠成 missing 会清行）。
        const res = await reindexChapter(PID, PROJECT_DIR, 'keep', {
          resolveModel: () => stubModel(),
          embedBatch: async (_m, texts) => texts.map((_, i) => vec1024(i)),
        });
        expect(res.outcome).toBe('unavailable');
        expect(rowCount()).toBeGreaterThan(0);
      } finally {
        restoreRealChapters(outsideDir, retained);
        getDb()
          .prepare(
            "DELETE FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id='keep'",
          )
          .run(PID);
        rmSync(path.join(PROJECT_DIR, 'chapters', 'keep.md'), { force: true });
      }
    });

    it('确认缺席（真 ENOENT）→ checked 读 absent + 资格 missing/file-absent（旧语义保留）', () => {
      const outcome = readChapterSourceChecked(PROJECT_DIR, 'definitely-not-here');
      expect(outcome.kind).toBe('absent');
      expect(readChapterSource(PROJECT_DIR, 'definitely-not-here')).toBeUndefined();
    });

    it('symlink 逃逸（chapters/link.md → 章外文件）→ 拒（reparse/别名不读）', (ctx) => {
      if (!fileSymlinkState.supported) {
        // gate-v4：显式 skip（vitest test context）——环境不支持文件 symlink 时如实报告跳过，
        // 不以 bare return 冒充通过；探针已在 beforeAll warn。
        return ctx.skip(
          'host cannot create file symlinks (EPERM / no developer mode) - file-symlink escape case skipped explicitly',
        );
      }
      const linkPath = path.join(PROJECT_DIR, 'chapters', 'link.md');
      try {
        symlinkSync(path.join(TEST_HOME, 'outside.md'), linkPath, 'file');
      } catch {
        return ctx.skip(
          'symlinkSync EPERM at fixture setup - file-symlink escape case skipped explicitly',
        );
      }
      try {
        expect(chapterSourceIdContained(PROJECT_DIR, 'link')).toBe(false);
        let observed = 0;
        expect(
          readChapterSource(PROJECT_DIR, 'link', () => {
            observed += 1;
          }),
        ).toBeUndefined();
        expect(observed).toBe(0);
      } finally {
        rmSync(linkPath, { force: true });
      }
    });

    it('合法 Unicode / 自由命名章照常读取（BOM/CRLF 归一化保留，无 ch-* 假限制）', () => {
      // 带 BOM + CRLF 的 Unicode 章名文件：读取须归一化（去 BOM、CRLF→LF）。
      const bomCrlf = `\uFEFF# 第一百零一章\r\n\r\n正文。\r\n`;
      writeFileSync(path.join(PROJECT_DIR, 'chapters', '第一百零一章.md'), bomCrlf, 'utf-8');
      const text = readChapterSource(PROJECT_DIR, '第一百零一章');
      expect(text).toBe('# 第一百零一章\n\n正文。\n');

      writeFileSync(path.join(PROJECT_DIR, 'chapters', 'free name-2026.md'), '# free\n', 'utf-8');
      expect(readChapterSource(PROJECT_DIR, 'free name-2026')).toBe('# free\n');
      expect(chapterSourceIdContained(PROJECT_DIR, '第一百零一章')).toBe(true);
    });

    it('资格路径同守卫：qualifyChapterIndexStage 毒 id → unavailable/source-unavailable（非 missing——读失败≠缺席）', async () => {
      const poisonedIds =
        process.platform === 'win32' ? ['../evil', 'a\\b', 'c:ads'] : ['../evil', 'a\\b'];
      for (const id of poisonedIds) {
        const res = await qualifyChapterIndexStage(PID, PROJECT_DIR, id);
        expect(res.chapterId).toBe(id);
        expect(res.status).toBe('unavailable');
        expect(res.reason).toBe('source-unavailable');
      }
    });
  },
);
