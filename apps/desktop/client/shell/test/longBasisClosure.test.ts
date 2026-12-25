/**
 * task2 gate-v2（2026-10-22，ECH1 长闭包）：>256 消费 episode 的长篇 summary 在重物化后必须
 * 可证 current——producer（worldStateMaterialize）如实全量落引用不截断 + consumer（sourceObserver
 * qualifyDerived）按页回放**全部**依赖，两端共识使长闭包可证。旧 consumer 对 basisRefs > 256
 * 总量拒（'dependency-unverified'）→ 长篇真实闭包永久不可证、重物化不可恢复——本测试对旧实现红。
 *
 * 另证 root 复核点（basis_json IS NOT NULL 锚语义）：消费 episode 的 **MAX published 代**不带
 * basis（legacy 未证明）而旧代带 basis 时，锚不得退回旧带 basis 代（错代认证 + 无限重试环）——
 * MAX 代本身不带 basis → 该 episode 无锚 → summary basis 如实 undefined（显式不可证，恢复路径 =
 * 该章重新提取发布带 basis 的新代）。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import type { ResolvedModel, WorldGenerationWrite } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-long-basis-closure',
);
const PROJECT_A = path.join(TEST_HOME, 'proj-a');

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
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { publishWorldGeneration } from '../main/db/worldStateRepository';
import { materializeChapterSummaryCore } from '../main/db/worldStateMaterialize';
import { qualifyDerived } from '../main/fs/sourceObserver';
import { EMBED_DIM } from '../main/db/closureIndexer';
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

const sha = (content: string): string =>
  createHash('sha256').update(content, 'utf-8').digest('hex');

/** 长篇规模：>256 消费 episode（旧 consumer 总量帽 256 之上的真实闭包）。 */
const EPISODE_COUNT = 260;
const LAST_EP = `ep-${EPISODE_COUNT - 1}`;

function chapterIdFor(i: number): string {
  return `ch_${String(i).padStart(4, '0')}`;
}
function chapterBody(i: number): string {
  return `# 第${i}章\n\n第${i}章正文（内容互异）。「对白 ${i}。」`;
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

describe.skipIf(!sqliteUsable)('long basis closure（gate-v2 ECH1：>256 消费 episode 可证）', () => {
  let registryA = '';
  let work: { namespace: 'project'; workId: string; registryId: string };

  beforeAll(() => {
    clean();
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    mkdirSync(path.join(PROJECT_A, 'chapters'), { recursive: true });
    const doc = createEmptyProjectDocument('LongClosure', 'novel');
    (doc as { episode_outlines?: unknown }).episode_outlines = Array.from(
      { length: EPISODE_COUNT },
      (_, i) => ({
        id: `ep-${i}`,
        index: i,
        title: `第${i}章`,
      }),
    );
    (doc as { novel?: unknown }).novel = {
      chapters: Array.from({ length: EPISODE_COUNT }, (_, i) => ({
        id: chapterIdFor(i),
        title: `第${i}章`,
        sort_order: i,
      })),
    };
    saveProject(PROJECT_A, doc);
    for (let i = 0; i < EPISODE_COUNT; i += 1) {
      writeFileSync(
        path.join(PROJECT_A, 'chapters', `${chapterIdFor(i)}.md`),
        chapterBody(i),
        'utf-8',
      );
    }
    ensureProject({
      name: 'LongClosure',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_A),
      path: path.resolve(PROJECT_A),
    });
    registryA = getProject(path.resolve(PROJECT_A))!.projectId;
    work = {
      namespace: 'project',
      workId: (doc as { meta: { id: string } }).meta.id,
      registryId: registryA,
    };
    getDb();
  });
  afterAll(clean);

  beforeEach(() => {
    for (const table of [
      'closure_world_patch',
      'closure_world_slice',
      'closure_world_subject',
      'closure_world_checkpoint',
      'closure_chapter_summary',
      'closure_world_generation',
    ]) {
      getDb().exec(`DELETE FROM ${table}`);
    }
  });

  /** 每个 episode 发布一个带 basis（自身章文件字节）的 published gen + ≥1 patch（= 消费方）。 */
  function publishAllEpisodes(): void {
    for (let i = 0; i < EPISODE_COUNT; i += 1) {
      const episodeId = `ep-${i}`;
      const body = chapterBody(i);
      const write: WorldGenerationWrite = {
        slice: { id: `${episodeId}:${i + 1}`, storyTime: i + 1, title: `t${i + 1}`, episodeId },
        patches: [
          {
            subjectId: 'character:shen-yan',
            path: '/hp',
            op: 'replace',
            value: 100 + i,
            axis: 'physical',
          },
        ],
        subjects: [
          { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: i + 1 },
        ],
      };
      const rec = publishWorldGeneration(registryA, episodeId, [write], succeededAxes(), {
        basis: {
          sourceRefs: [
            {
              work,
              domain: 'chapter-file',
              sourceId: chapterIdFor(i),
              clock: 'chapter-file-sha',
              revision: sha(body),
            },
          ],
          draftSha256: sha(body),
        },
      });
      expect(rec.status).toBe('published');
    }
  }

  function succeededAxes() {
    const axes = {
      physical: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
      cognitive: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
      emotional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
      relational: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
      factional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    } as const;
    return axes;
  }

  async function materializeLast(): Promise<void> {
    const res = await materializeChapterSummaryCore(registryA, PROJECT_A, LAST_EP, {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) =>
        texts.map((_, i) =>
          new Array(EMBED_DIM)
            .fill(0)
            .map(() => 0)
            .map((_, j) => (j === i ? 1 : 0)),
        ),
    });
    expect(res).toBeTruthy();
  }

  function summaryRow(): { basis_json: string | null } | undefined {
    return getDb()
      .prepare(
        'SELECT basis_json FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
      )
      .get(registryA, LAST_EP) as { basis_json: string | null } | undefined;
  }

  it('>256 消费 episode：重物化后全量依赖按页回放 → current（旧 >256 总量拒对本断言红）', async () => {
    publishAllEpisodes();
    await materializeLast();

    // producer 侧：basis 如实全量落引用（260 world-generation + 闭包引用 ≥2 → > 256，不截断）。
    const row = summaryRow();
    expect(row).toBeDefined();
    expect(row!.basis_json).not.toBeNull();
    const refs = (JSON.parse(row!.basis_json!) as { sourceRefs: Array<{ domain: string }> })
      .sourceRefs;
    expect(refs.filter((r) => r.domain === 'world-generation')).toHaveLength(EPISODE_COUNT);
    expect(refs.length).toBeGreaterThan(256);

    // consumer 侧：全量按页回放 → 长闭包可证 current（依赖全过）。
    const fresh = await qualifyDerived({
      projectPath: PROJECT_A,
      product: { work, domain: 'chapter-summary', sourceId: LAST_EP },
    });
    expect(fresh.status).toBe('current');
    expect(fresh.dependencies?.length ?? 0).toBeGreaterThan(256);
    expect(fresh.dependencies?.every((d) => d.qualification.status === 'current')).toBe(true);
  });

  it('底章离线编辑 → 全量依赖仍回放且传递发现漂移（stale，不丢依赖面）', async () => {
    publishAllEpisodes();
    await materializeLast();

    writeFileSync(
      path.join(PROJECT_A, 'chapters', `${chapterIdFor(0)}.md`),
      `${chapterBody(0)}\n\n（离线补写）`,
      'utf-8',
    );
    const stale = await qualifyDerived({
      projectPath: PROJECT_A,
      product: { work, domain: 'chapter-summary', sourceId: LAST_EP },
    });
    expect(stale.status).toBe('stale');
    expect(stale.dependencies?.length ?? 0).toBeGreaterThan(256);
    const failing = stale.dependencies?.filter((d) => d.qualification.status !== 'current') ?? [];
    expect(
      failing.some((d) => d.ref.domain === 'world-generation' && d.ref.sourceId === 'ep-0'),
    ).toBe(true);
  });

  it('MAX published 代不带 basis（legacy 未证明）→ 无锚、basis 如实 undefined（不退回旧带 basis 代错证）', async () => {
    publishAllEpisodes();
    // ep-5：发布**更新的 NULL-basis** published 代，且**带新 write**（新 slice ep-5:506——不是
    // zero-event 撤销；撤销会把 ep-5 的旧 slice membership 一并撤掉，ep-5 不再是消费方，场景
    // 不成立）。此后 ep-5 的 MAX 代 = 2（无 basis）。
    const rec2 = publishWorldGeneration(
      registryA,
      'ep-5',
      [
        {
          slice: { id: 'ep-5:506', storyTime: 506, title: 't506', episodeId: 'ep-5' },
          patches: [
            {
              subjectId: 'character:shen-yan',
              path: '/hp',
              op: 'replace',
              value: 505,
              axis: 'physical',
            },
          ],
          subjects: [
            { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 506 },
          ],
        },
      ],
      succeededAxes(),
    );
    expect(rec2.generation).toBe(2);
    await materializeLast();

    // 旧「最新带 basis 的代」锚会退回 ep-5#1（错代认证 + generationMovedOn 重试环）；
    // 正确语义：ep-5 无锚 → summary basis undefined（显式不可证）。
    const row = summaryRow();
    expect(row).toBeDefined();
    expect(row!.basis_json).toBeNull();

    const res = await qualifyDerived({
      projectPath: PROJECT_A,
      product: { work, domain: 'chapter-summary', sourceId: LAST_EP },
    });
    // 行无证明闭包（basis NULL）→ 顶层 unverified（不 vacuous current；reason 载明依赖不可证）。
    expect(res.status).toBe('unverified');
    expect(res.reason).toBe('dependency-unverified');

    // 重物化不产生错证/无限重试：再次物化仍如实 undefined（稳定，非重试环）。
    await materializeLast();
    expect(summaryRow()!.basis_json).toBeNull();
  });

  it('gate-v3 A2：legacy 弱闭包（仅 project-document/world-projection）章编辑后不再 vacuous current', async () => {
    publishAllEpisodes();
    await materializeLast();

    // 把已物化行的 basis 裁成 legacy 弱形状（只留 project-document + world-projection——旧
    // producer 版本的落行形态；producer 新增的 generation refs 只上新行、不升级已存弱行）。
    const row = summaryRow()!;
    const basis = JSON.parse(row.basis_json!) as { sourceRefs: Array<{ domain: string }> };
    const weak = {
      sourceRefs: basis.sourceRefs.filter(
        (r) => r.domain === 'project-document' || r.domain === 'world-projection',
      ),
    };
    expect(weak.sourceRefs.length).toBeGreaterThan(0);
    expect(
      weak.sourceRefs.some((r) => r.domain === 'chapter-file' || r.domain === 'world-generation'),
    ).toBe(false);
    getDb()
      .prepare(
        'UPDATE closure_chapter_summary SET basis_json=? WHERE project_id=? AND episode_id=?',
      )
      .run(JSON.stringify(weak), registryA, LAST_EP);

    // 章文件编辑（弱闭包对此不可见）。旧实现：两条弱 ref 均可证 current → 整行 vacuous current
    // ——章编辑后永远 current（A2 缺陷）。gate-v3：如实 unverified/dependency-unverified。
    writeFileSync(
      path.join(PROJECT_A, 'chapters', `${chapterIdFor(1)}.md`),
      `${chapterBody(1)}\n\n（弱闭包后的章编辑）`,
      'utf-8',
    );
    const res = await qualifyDerived({
      projectPath: PROJECT_A,
      product: { work, domain: 'chapter-summary', sourceId: LAST_EP },
    });
    expect(res.status).toBe('unverified');
    expect(res.reason).toBe('dependency-unverified');
    expect(res.detail).toContain('legacy weak basis closure');
  });
});
