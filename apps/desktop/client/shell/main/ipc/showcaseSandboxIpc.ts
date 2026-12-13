import { app } from 'electron';
import git from 'isomorphic-git';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { loadProjectWithQuarantine } from '../sync';
import type {
  ActorAgendaClock,
  CausalRipple,
  CustomTableRow,
  CustomWorldTableDefInput,
  FactionWorldClock,
  MediaUseTarget,
  WorldSimTickAuditSummary,
} from '@closure/shared-contracts';
import { getDb } from '../db/index';
import * as dbIndexMod from '../db/index';
import type { AssetRecord } from '../db/assetRepository';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  clearEphemeralShowcaseProject,
  purgeProjectDerivedRows,
  registerEphemeralShowcaseProject,
} from '../db/projectRepository';
import {
  bindVisualAssetUse,
  purgeVisualRegistryByProjectId,
  upsertVisualAsset,
} from '../db/visualRegistryRepository';
import {
  deleteCustomWorldTablesForProject,
  upsertCustomWorldTable,
} from '../db/worldCustomTablesRepository';
import { deleteWorldSimV2ByProjectId } from '../db/worldSimV2Purge';
import { commitSimTick } from '../db/worldSimV2Repository';
import { getLogger } from '../logger';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import * as pathGuardMod from './pathGuard';
import { allowPath, revokePath } from './pathGuard';
import * as projectIpcMod from './projectIpc';
import * as projectLifecycleMod from './projectLifecycle';
import { resolveProjectCoverImage } from './projectMetaIpc';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
  ShowcaseSandboxReadonlyError,
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  installShowcasePathWriteGuard,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
  registerShowcaseSenderProjectResolver,
  resolveExecutionPolicy,
} from './showcaseExecutionPolicy';

export {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
  ShowcaseSandboxReadonlyError,
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  installShowcasePathWriteGuard,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
  resolveExecutionPolicy,
};

export const SHOWCASE_TEMPLATE_STAMP_REL = '.closure/showcase-template-stamp.json';

function wireShowcasePolicyHooks(): void {
  installShowcasePathWriteGuard();
  const getter = (
    projectIpcMod as { getSenderWatchedProjectDir?: (senderId: number) => string | undefined }
  ).getSenderWatchedProjectDir;
  if (typeof getter === 'function') {
    registerShowcaseSenderProjectResolver(getter);
  }
}

try {
  wireShowcasePolicyHooks();
} catch {
  // Partial mock in unit tests — safe to ignore
}

const SHOWCASE_GIT_AUTHOR = {
  name: 'Closure Showcase',
  email: 'showcase@closure.local',
} as const;

const SHOWCASE_GITIGNORE = [
  '.closure/*',
  '!.closure/showcase-replay.json',
  '!.closure/setting/',
  '!.closure/setting/card-schema.yaml',
  '!.closure/showcase-world-seed.json',
  '!.closure/showcase-template-stamp.json',
  '*.corrupt-*',
  '',
].join('\n');

const RM_RETRY_DELAYS_MS = [40, 80, 140, 220, 320] as const;

interface ShowcaseWorldSeedCustomTable {
  def: CustomWorldTableDefInput;
  rows: CustomTableRow[];
}

interface ShowcaseWorldSeedPayload {
  schemaVersion?: number;
  customTables?: ShowcaseWorldSeedCustomTable[];
  worldSim?: {
    tickId?: string;
    asOfEpisodeId?: string;
    storyTimeDeltaDays?: number;
    auditSummary?: WorldSimTickAuditSummary;
    factionClocks?: FactionWorldClock[];
    actorClocks?: ActorAgendaClock[];
    ripples?: CausalRipple[];
  };
}

interface ShowcaseBundledVisualSpec {
  assetId: string;
  assetName: string;
  assetGroup: '角色' | '场景' | '封面';
  summary: string;
  relativePath: string;
  mimeType: 'image/webp' | 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  uses: MediaUseTarget[];
}

const SHOWCASE_BUNDLED_VISUAL_SPECS: readonly ShowcaseBundledVisualSpec[] = [
  {
    assetId: 'visual-cover-work-showcase-rice-shower',
    assetName: '《魔法少女米浴》书封',
    assetGroup: '封面',
    summary: '示范书《魔法少女米浴：圣翠特的百日守夜》官方竖版封面',
    relativePath: 'assets/images/cover.webp',
    mimeType: 'image/webp',
    width: 576,
    height: 842,
    uses: [{ kind: 'project-cover', subjectId: 'work-showcase-rice-shower', slot: 'cover' }],
  },
  {
    assetId: 'visual-avatar-char-rice-shower',
    assetName: '米浴 · 角色头像',
    assetGroup: '角色',
    summary: '主角米浴（蓝蔷薇）角色头像与立绘绑定',
    relativePath: 'assets/images/avatar-rice.webp',
    mimeType: 'image/webp',
    width: 256,
    height: 256,
    uses: [
      { kind: 'character-avatar', subjectId: 'char-rice-shower', slot: 'avatar' },
      { kind: 'character-portrait', subjectId: 'char-rice-shower', slot: 'portrait' },
    ],
  },
  {
    assetId: 'visual-avatar-char-mihono-bourbon',
    assetName: '美浦波旁 · 角色头像',
    assetGroup: '角色',
    summary: '风纪观测课美浦波旁角色头像与立绘绑定',
    relativePath: 'assets/images/avatar-bourbon.webp',
    mimeType: 'image/webp',
    width: 256,
    height: 256,
    uses: [
      { kind: 'character-avatar', subjectId: 'char-mihono-bourbon', slot: 'avatar' },
      { kind: 'character-portrait', subjectId: 'char-mihono-bourbon', slot: 'portrait' },
    ],
  },
  {
    assetId: 'visual-avatar-char-hoshino-aoi',
    assetName: '星野葵 · 角色头像',
    assetGroup: '角色',
    summary: '室友星野葵角色头像与立绘绑定',
    relativePath: 'assets/images/avatar-aoi.webp',
    mimeType: 'image/webp',
    width: 256,
    height: 256,
    uses: [
      { kind: 'character-avatar', subjectId: 'char-hoshino-aoi', slot: 'avatar' },
      { kind: 'character-portrait', subjectId: 'char-hoshino-aoi', slot: 'portrait' },
    ],
  },
  {
    assetId: 'visual-avatar-char-stardust-remnant',
    assetName: '星屑残响 · 角色头像',
    assetGroup: '角色',
    summary: '旧钟楼星屑残响角色头像与立绘绑定',
    relativePath: 'assets/images/avatar-stardust.webp',
    mimeType: 'image/webp',
    width: 256,
    height: 256,
    uses: [
      { kind: 'character-avatar', subjectId: 'char-stardust-remnant', slot: 'avatar' },
      { kind: 'character-portrait', subjectId: 'char-stardust-remnant', slot: 'portrait' },
    ],
  },
  {
    assetId: 'visual-map-map-st-trecent',
    assetName: '圣翠特学园 · 手绘地图',
    assetGroup: '场景',
    summary: '圣翠特学园都市守夜全域手绘场景底图',
    relativePath: 'assets/images/campus-map.webp',
    mimeType: 'image/webp',
    width: 800,
    height: 450,
    uses: [{ kind: 'atlas-base-image', subjectId: 'map-st-trecent', slot: 'base' }],
  },
];

export function getShowcaseBundledAssetRecords(): AssetRecord[] {
  const updatedAt = '2026-11-15T12:00:00.000Z';
  return SHOWCASE_BUNDLED_VISUAL_SPECS.map((spec) => ({
    assetId: spec.assetId,
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    assetType: 'image',
    assetName: spec.assetName,
    assetGroup: spec.assetGroup,
    assetStatus: 'active',
    relativePath: spec.relativePath,
    summary: spec.summary,
    version: 1,
    updatedAt,
  }));
}

export interface ShowcaseSandboxOptions {
  userDataDir?: string;
  templateDir?: string;
  reset?: boolean;
}

export interface ShowcaseSandboxOpenResult {
  id: string;
  projectId: string;
  name: string;
  path: string;
  type: 'novel' | 'script';
  coverImage?: string;
  logline?: string;
  synopsis?: string;
  genre?: string;
  theme?: string;
  writingStyle?: string;
  tone?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  isSandboxShowcase: true;
  replay: Record<string, unknown> | null;
}

let sandboxOperationChain: Promise<unknown> = Promise.resolve();

function serializeSandboxOperation<T>(task: () => Promise<T>): Promise<T> {
  const next = sandboxOperationChain.then(task, task);
  sandboxOperationChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rmDirectoryBestEffortWithRetry(targetDir: string): Promise<void> {
  for (let attempt = 0; attempt <= RM_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await fsp.rm(targetDir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
      const retryable =
        code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
      if (!retryable || attempt === RM_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await sleep(RM_RETRY_DELAYS_MS[attempt]);
    }
  }
}

export function resolveShowcaseTemplateDir(overrideDir?: string): string {
  const candidates = [
    overrideDir ? path.resolve(overrideDir) : undefined,
    typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0
      ? path.join(process.resourcesPath, 'showcase-project')
      : undefined,
    path.resolve(__dirname, '../../resources/showcase-project'),
    path.resolve(__dirname, '../resources/showcase-project'),
    path.resolve(__dirname, '../../../resources/showcase-project'),
    path.resolve(process.cwd(), 'apps/desktop/client/shell/resources/showcase-project'),
    path.resolve(process.cwd(), 'resources/showcase-project'),
  ].filter((item): item is string => Boolean(item));

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'project.yaml'))) {
      return candidate;
    }
  }
  throw new Error('showcase-template-not-found');
}

export function resolveShowcaseSandboxDir(userDataDir?: string): string {
  const baseDir =
    typeof userDataDir === 'string' && userDataDir.trim().length > 0
      ? path.resolve(userDataDir)
      : app.getPath('userData');
  return path.join(baseDir, SHOWCASE_SANDBOX_SUBDIR);
}

/**
 * Computes a deterministic SHA-256 fingerprint over all files in `templateDir`
 * (sorted POSIX relative paths + file bytes) so any template upgrade automatically
 * refreshes stale user sandboxes on next open without relying on brittle text blacklists.
 */
export function computeShowcaseTemplateFingerprint(templateDir: string): string {
  const relFiles: string[] = [];
  const walk = (currentDir: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPosix = path.relative(templateDir, fullPath).split(path.sep).join('/');
      if (relPosix === SHOWCASE_TEMPLATE_STAMP_REL) continue;
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        relFiles.push(relPosix);
      }
    }
  };
  walk(templateDir);
  relFiles.sort();

  const hasher = createHash('sha256');
  hasher.update('showcase-template-v2\n');
  for (const relPosix of relFiles) {
    const absPath = path.join(templateDir, relPosix);
    const bytes = fs.readFileSync(absPath);
    hasher.update(relPosix);
    hasher.update('\0');
    hasher.update(String(bytes.byteLength));
    hasher.update('\0');
    hasher.update(bytes);
    hasher.update('\n');
  }
  return hasher.digest('hex');
}

function buildChapter3PrePolishDraft(finalMarkdown: string): string {
  const replaced = finalMarkdown
    .replace(
      '分针尖端凝着一层极薄的白霜，在阴天里泛着异样的冷光。',
      '分针尖端挂着一点残留的霜迹，在阴沉的天色下显得格外冷清。',
    )
    .replace(
      '今晚她不必一个人背负整座钟塔的重量。',
      '今晚风纪课会协助封锁外围走廊，不必独自勉强支撑。',
    );
  if (replaced !== finalMarkdown) {
    return replaced;
  }
  return `${finalMarkdown.trimEnd()}\n`;
}

async function copyRelativeFile(
  srcRoot: string,
  destRoot: string,
  relativePath: string,
): Promise<void> {
  const srcFile = path.join(srcRoot, relativePath);
  const destFile = path.join(destRoot, relativePath);
  await fsp.mkdir(path.dirname(destFile), { recursive: true });
  await fsp.copyFile(srcFile, destFile);
}

async function copyRelativeFileIfExists(
  srcRoot: string,
  destRoot: string,
  relativePath: string,
): Promise<void> {
  const srcFile = path.join(srcRoot, relativePath);
  if (fs.existsSync(srcFile)) {
    await copyRelativeFile(srcRoot, destRoot, relativePath);
  }
}

async function copyRelativeDirIfExists(
  srcRoot: string,
  destRoot: string,
  relativeDir: string,
): Promise<void> {
  const srcDir = path.join(srcRoot, relativeDir);
  if (fs.existsSync(srcDir)) {
    const destDir = path.join(destRoot, relativeDir);
    await fsp.mkdir(path.dirname(destDir), { recursive: true });
    await fsp.cp(srcDir, destDir, { recursive: true, force: true });
  }
}

async function stageAllWorkingFiles(dir: string): Promise<void> {
  const walk = async (currentDir: string): Promise<void> => {
    const entries = await fsp.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const relPosix = path.relative(dir, fullPath).split(path.sep).join('/');
        await git.add({ fs, dir, filepath: relPosix });
      }
    }
  };
  await walk(dir);
}

const SHOWCASE_PROTECTED_TABLES = new Set<string>(['projects']);
const FTS_SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'] as const;

function isInternalOrShadowSqliteTable(tableName: string): boolean {
  if (tableName.startsWith('sqlite_')) return true;
  if (SHOWCASE_PROTECTED_TABLES.has(tableName)) return true;
  return FTS_SHADOW_SUFFIXES.some((suffix) => tableName.endsWith(suffix));
}

function listAllUserSqliteTables(
  db: ReturnType<typeof getDb>,
): Array<{ name: string; sql: string }> {
  return db
    .prepare(
      "SELECT name, COALESCE(sql, '') AS sql FROM sqlite_master WHERE type = 'table' ORDER BY name ASC",
    )
    .all() as Array<{ name: string; sql: string }>;
}

function getTableColumnsSafe(db: ReturnType<typeof getDb>, tableName: string): Set<string> {
  const cols = db.prepare(`PRAGMA table_info("${tableName.replace(/"/g, '""')}")`).all() as Array<{
    name?: string;
  }>;
  return new Set(cols.map((c) => c.name).filter((n): n is string => typeof n === 'string'));
}

export function purgeShowcaseGlobalSqliteData(options?: { skipIfDbClosed?: boolean }): void {
  const isDbOpenFn = (dbIndexMod as { isDbOpen?: () => boolean }).isDbOpen;
  if (options?.skipIfDbClosed === true && typeof isDbOpenFn === 'function' && !isDbOpenFn()) {
    // Unconditionally skip SQLite access when DB is closed/unopened so shutdown never lazily
    // opens projects.db, while still clearing any residual in-memory ephemeral showcase state.
    clearEphemeralShowcaseProject();
    return;
  }

  try {
    deleteWorldSimV2ByProjectId(SHOWCASE_SANDBOX_PROJECT_ID);
  } catch (err) {
    getLogger().warn({ err }, 'showcase sandbox worldSimV2 cleanup warning');
  }
  try {
    deleteCustomWorldTablesForProject(SHOWCASE_SANDBOX_PROJECT_ID);
  } catch (err) {
    getLogger().warn({ err }, 'showcase sandbox custom tables cleanup warning');
  }
  try {
    purgeVisualRegistryByProjectId(SHOWCASE_SANDBOX_PROJECT_ID);
  } catch (err) {
    getLogger().warn({ err }, 'showcase sandbox visual registry cleanup warning');
  }

  // 若 projectRepository 已支持 allowShowcase 选项，先复用权威清理入口
  try {
    const purgeFn = purgeProjectDerivedRows as unknown as (
      projectId: string,
      opts?: { allowShowcase?: boolean },
    ) => unknown;
    if (typeof purgeFn === 'function' && purgeFn.length >= 2) {
      purgeFn(SHOWCASE_SANDBOX_PROJECT_ID, { allowShowcase: true });
    }
  } catch (err) {
    getLogger().warn({ err }, 'showcase sandbox purgeProjectDerivedRows delegation warning');
  }

  // 全表 sqlite_master 兜底扫描清理：覆盖全部含 project_id / material_ref / 级联子表（永不碰 `projects` 表）
  try {
    const db = getDb();
    const tables = listAllUserSqliteTables(db);
    const tableNames = new Set(tables.map((t) => t.name));
    const materialRefPrefix = `project:${SHOWCASE_SANDBOX_PROJECT_ID}:%`;

    const purgeAllInTx = db.transaction(() => {
      // 1. 优先清理依赖外键父行的子表，防止 PRAGMA foreign_keys = ON 下触发外键约束错误
      if (tableNames.has('task_asset_refs')) {
        if (tableNames.has('tasks')) {
          db.prepare(
            'DELETE FROM task_asset_refs WHERE task_id IN (SELECT task_id FROM tasks WHERE project_id = ?)',
          ).run(SHOWCASE_SANDBOX_PROJECT_ID);
        }
        if (tableNames.has('project_assets')) {
          db.prepare(
            'DELETE FROM task_asset_refs WHERE asset_id IN (SELECT asset_id FROM project_assets WHERE project_id = ?)',
          ).run(SHOWCASE_SANDBOX_PROJECT_ID);
        }
      }
      if (tableNames.has('closure_setting_link_document') && tableNames.has('closure_entry')) {
        db.prepare(
          'DELETE FROM closure_setting_link_document WHERE entry_id IN (SELECT entry_id FROM closure_entry WHERE project_id = ?)',
        ).run(SHOWCASE_SANDBOX_PROJECT_ID);
      }
      if (tableNames.has('closure_world_patch') && tableNames.has('closure_world_snapshot')) {
        const patchCols = getTableColumnsSafe(db, 'closure_world_patch');
        if (patchCols.has('snapshot_id')) {
          db.prepare(
            'DELETE FROM closure_world_patch WHERE snapshot_id IN (SELECT snapshot_id FROM closure_world_snapshot WHERE project_id = ?)',
          ).run(SHOWCASE_SANDBOX_PROJECT_ID);
        }
      }

      // 2. 清理全部含 material_ref 列的拆书/材料派生表（如 closure_decon_facts / entity / dictionary）
      for (const table of tables) {
        if (isInternalOrShadowSqliteTable(table.name)) continue;
        if (/^CREATE\s+VIRTUAL\s+TABLE/i.test(table.sql)) continue;
        const cols = getTableColumnsSafe(db, table.name);
        const quoted = `"${table.name.replace(/"/g, '""')}"`;
        if (cols.has('material_ref')) {
          try {
            db.prepare(`DELETE FROM ${quoted} WHERE material_ref LIKE ?`).run(materialRefPrefix);
          } catch (err) {
            getLogger().warn(
              { table: table.name, err },
              'showcase sandbox material_ref cleanup warning',
            );
          }
        }
      }

      // 3. 清理全部含 project_id 列的派生表（多轮扫描保证父子外键引用彻底清零）
      const projectTables: string[] = [];
      for (const table of tables) {
        if (isInternalOrShadowSqliteTable(table.name)) continue;
        if (/^CREATE\s+VIRTUAL\s+TABLE/i.test(table.sql)) continue;
        const cols = getTableColumnsSafe(db, table.name);
        if (cols.has('project_id')) {
          projectTables.push(table.name);
        }
      }

      let pending = projectTables;
      for (let pass = 0; pass < 3 && pending.length > 0; pass += 1) {
        const retryNext: string[] = [];
        for (const tableName of pending) {
          const quoted = `"${tableName.replace(/"/g, '""')}"`;
          try {
            db.prepare(`DELETE FROM ${quoted} WHERE project_id = ?`).run(
              SHOWCASE_SANDBOX_PROJECT_ID,
            );
          } catch (err) {
            if (pass < 2) {
              retryNext.push(tableName);
            } else {
              getLogger().warn({ table: tableName, err }, 'showcase sandbox table cleanup warning');
            }
          }
        }
        pending = retryNext;
      }
    });

    purgeAllInTx();
  } catch (err) {
    getLogger().warn({ err }, 'showcase sandbox full sqlite cleanup warning');
  }
}

function seedShowcaseGlobalSqliteData(sandboxDir: string): void {
  // Always start from a clean slate for projectId='00000' while never touching `projects` table.
  purgeShowcaseGlobalSqliteData();

  const seedFile = path.join(sandboxDir, '.closure', 'showcase-world-seed.json');
  if (fs.existsSync(seedFile)) {
    try {
      const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8')) as ShowcaseWorldSeedPayload;
      for (const table of seed.customTables ?? []) {
        if (table?.def && Array.isArray(table.rows)) {
          upsertCustomWorldTable(SHOWCASE_SANDBOX_PROJECT_ID, table.def, table.rows);
        }
      }
      if (seed.worldSim) {
        const sim = seed.worldSim;
        commitSimTick({
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          tickId: sim.tickId ?? 'tick-showcase-seed-ep03',
          triggerKind: 'promotion_seeded',
          autonomyMode: 'undercurrent_auto',
          asOfEpisodeId: sim.asOfEpisodeId ?? 'ep-03',
          storyTimeDeltaDays:
            typeof sim.storyTimeDeltaDays === 'number' ? sim.storyTimeDeltaDays : 1,
          auditSummary: sim.auditSummary ?? {
            passedCount: 6,
            blockedCount: 0,
            warningCount: 0,
            safetyAnchorSaved: true,
          },
          factionClocks: sim.factionClocks ?? [],
          actorClocks: sim.actorClocks ?? [],
          ripples: sim.ripples ?? [],
        });
      }
    } catch (err) {
      getLogger().warn({ sandboxDir, err }, 'showcase sandbox world seed injection warning');
    }
  }

  for (const spec of SHOWCASE_BUNDLED_VISUAL_SPECS) {
    const absFile = path.join(sandboxDir, spec.relativePath);
    if (!fs.existsSync(absFile)) continue;
    try {
      const bytes = fs.readFileSync(absFile);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const result = upsertVisualAsset({
        assetId: spec.assetId,
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        sha256,
        relativePath: spec.relativePath,
        mimeType: spec.mimeType,
        byteLength: bytes.byteLength,
        width: spec.width,
        height: spec.height,
        originKind: 'imported',
        stylePackId: 'vpack-showcase-rice-shower-v1',
        ratingScope: 'general',
        deduplicateBySha256: true,
      });
      for (const target of spec.uses) {
        bindVisualAssetUse({
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          assetId: result.asset.assetId,
          target,
          revision: 1,
        });
      }
    } catch (err) {
      getLogger().warn(
        { assetId: spec.assetId, err },
        'showcase sandbox visual asset seed warning',
      );
    }
  }
}

async function isHealthyShowcaseSandbox(sandboxDir: string, templateDir: string): Promise<boolean> {
  const requiredFiles = [
    'project.yaml',
    '.gitignore',
    'chapters/ch01.md',
    'chapters/ch02.md',
    'chapters/sp01.md',
    'chapters/ch03.md',
    'settings/writing-rules.json',
    'maps/atlas.json',
    '.closure/showcase-replay.json',
    SHOWCASE_TEMPLATE_STAMP_REL,
  ];
  for (const rel of requiredFiles) {
    if (!fs.existsSync(path.join(sandboxDir, rel))) {
      return false;
    }
  }
  // BUG-W9B-P2-01: Ensure bundled visual assets present in the template (including `assets/images/cover.webp`)
  // also exist in the seeded sandbox; if any is missing, force a clean re-seed instead of serving dangling URLs.
  for (const spec of SHOWCASE_BUNDLED_VISUAL_SPECS) {
    if (
      fs.existsSync(path.join(templateDir, spec.relativePath)) &&
      !fs.existsSync(path.join(sandboxDir, spec.relativePath))
    ) {
      return false;
    }
  }
  try {
    const gitignoreRaw = fs.readFileSync(path.join(sandboxDir, '.gitignore'), 'utf8');
    if (!gitignoreRaw.includes('.closure/*')) return false;

    const stampRaw = JSON.parse(
      fs.readFileSync(path.join(sandboxDir, SHOWCASE_TEMPLATE_STAMP_REL), 'utf8'),
    ) as { fingerprint?: unknown };
    const expectedFingerprint = computeShowcaseTemplateFingerprint(templateDir);
    if (typeof stampRaw?.fingerprint !== 'string' || stampRaw.fingerprint !== expectedFingerprint) {
      return false;
    }

    const commits = await git.log({ fs, dir: sandboxDir, ref: 'main', depth: 5 });
    return commits.length >= 3;
  } catch {
    return false;
  }
}

async function seedShowcaseSandboxWithGitTimeline(
  templateDir: string,
  sandboxDir: string,
): Promise<void> {
  await projectLifecycleMod
    .releaseProjectHandles(sandboxDir, 'delete', {
      registryId: SHOWCASE_SANDBOX_PROJECT_ID,
    })
    .catch(() => {});

  if (fs.existsSync(sandboxDir)) {
    await rmDirectoryBestEffortWithRetry(sandboxDir);
  }
  await fsp.mkdir(sandboxDir, { recursive: true });

  // Fixed monotonic second-resolution timestamps so `git:log` always sorts v3 -> v2 -> v1.
  const baseTimestamp = Math.floor(Date.parse('2026-11-15T12:00:00Z') / 1000);
  const templateFingerprint = computeShowcaseTemplateFingerprint(templateDir);

  // Milestone v1: Project foundation, world guardrails, writing rules, World Atlas & bundled showcase metadata/assets
  await fsp.writeFile(path.join(sandboxDir, '.gitignore'), SHOWCASE_GITIGNORE, 'utf8');
  await copyRelativeFile(templateDir, sandboxDir, 'project.yaml');
  await copyRelativeFile(templateDir, sandboxDir, 'settings/writing-rules.json');
  await copyRelativeFile(templateDir, sandboxDir, 'maps/atlas.json');
  await copyRelativeFile(templateDir, sandboxDir, '.closure/showcase-replay.json');
  await copyRelativeFileIfExists(templateDir, sandboxDir, '.closure/setting/card-schema.yaml');
  await copyRelativeFileIfExists(templateDir, sandboxDir, '.closure/showcase-world-seed.json');
  await copyRelativeDirIfExists(templateDir, sandboxDir, 'assets');
  await copyRelativeDirIfExists(templateDir, sandboxDir, 'maps/assets');

  await git.init({ fs, dir: sandboxDir, defaultBranch: 'main' });
  await stageAllWorkingFiles(sandboxDir);
  const oidV1 = await git.commit({
    fs,
    dir: sandboxDir,
    message: 'v1: 立项与世界观起盘',
    author: { ...SHOWCASE_GIT_AUTHOR, timestamp: baseTimestamp - 7200, timezoneOffset: -480 },
    committer: { ...SHOWCASE_GIT_AUTHOR, timestamp: baseTimestamp - 7200, timezoneOffset: -480 },
  });
  await git.tag({ fs, dir: sandboxDir, ref: 'v1', object: oidV1 });

  // Milestone v2: Chapters 1-2 finalized, SP 2.5 mounted, and Chapter 3 initial draft
  await copyRelativeFile(templateDir, sandboxDir, 'chapters/ch01.md');
  await copyRelativeFile(templateDir, sandboxDir, 'chapters/ch02.md');
  await copyRelativeFile(templateDir, sandboxDir, 'chapters/sp01.md');
  const finalChapter3 = await fsp.readFile(path.join(templateDir, 'chapters/ch03.md'), 'utf8');
  const draftChapter3 = buildChapter3PrePolishDraft(finalChapter3);
  await fsp.writeFile(path.join(sandboxDir, 'chapters/ch03.md'), draftChapter3, 'utf8');

  await stageAllWorkingFiles(sandboxDir);
  const oidV2 = await git.commit({
    fs,
    dir: sandboxDir,
    message: 'v2: 前两章定稿与 SP 温室番外挂载',
    author: { ...SHOWCASE_GIT_AUTHOR, timestamp: baseTimestamp - 3600, timezoneOffset: -480 },
    committer: { ...SHOWCASE_GIT_AUTHOR, timestamp: baseTimestamp - 3600, timezoneOffset: -480 },
  });
  await git.tag({ fs, dir: sandboxDir, ref: 'v2', object: oidV2 });

  // Milestone v3: Chapter 3 Old Belltower polished revision + copy any remaining template assets + template stamp
  await fsp.cp(templateDir, sandboxDir, { recursive: true, force: true });
  await fsp.writeFile(path.join(sandboxDir, '.gitignore'), SHOWCASE_GITIGNORE, 'utf8');
  await fsp.writeFile(path.join(sandboxDir, 'chapters/ch03.md'), finalChapter3, 'utf8');
  const stampPath = path.join(sandboxDir, SHOWCASE_TEMPLATE_STAMP_REL);
  await fsp.mkdir(path.dirname(stampPath), { recursive: true });
  await fsp.writeFile(
    stampPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        fingerprint: templateFingerprint,
      },
      null,
      2,
    ),
    'utf8',
  );

  await stageAllWorkingFiles(sandboxDir);
  const oidV3 = await git.commit({
    fs,
    dir: sandboxDir,
    message: 'v3: 第三章旧钟楼修订稿',
    author: { ...SHOWCASE_GIT_AUTHOR, timestamp: baseTimestamp, timezoneOffset: -480 },
    committer: { ...SHOWCASE_GIT_AUTHOR, timestamp: baseTimestamp, timezoneOffset: -480 },
  });
  await git.tag({ fs, dir: sandboxDir, ref: 'v3', object: oidV3 });
}

function readReplayPayloadBestEffort(sandboxDir: string): Record<string, unknown> | null {
  const replayFile = path.join(sandboxDir, '.closure', 'showcase-replay.json');
  if (!fs.existsSync(replayFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(replayFile, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function prepareShowcaseSandbox(
  options?: ShowcaseSandboxOptions,
): Promise<ShowcaseSandboxOpenResult> {
  return serializeSandboxOperation(async () => {
    const templateDir = resolveShowcaseTemplateDir(options?.templateDir);
    const sandboxDir = resolveShowcaseSandboxDir(options?.userDataDir);

    const needsSeed =
      Boolean(options?.reset) || !(await isHealthyShowcaseSandbox(sandboxDir, templateDir));
    if (needsSeed) {
      await seedShowcaseSandboxWithGitTimeline(templateDir, sandboxDir);
    }

    wireShowcasePolicyHooks();
    const allowReadOnly = (pathGuardMod as { allowReadableStaticRoot?: (target: string) => string })
      .allowReadableStaticRoot;
    const admittedSandboxDir =
      typeof allowReadOnly === 'function' ? allowReadOnly(sandboxDir) : allowPath(sandboxDir);
    const { document, quarantined } = loadProjectWithQuarantine(admittedSandboxDir);
    if (!document || quarantined) {
      throw new Error(
        `showcase-sandbox-document-invalid: ${quarantined?.reason ?? 'missing project.yaml'}`,
      );
    }

    const nowIso = new Date().toISOString();
    const candidateCoverImage = resolveProjectCoverImage(
      document.meta.cover_image,
      admittedSandboxDir,
    );
    // BUG-W9B-P2-01: Never emit a dangling `coverImage` path if the file is absent on disk.
    const resolvedCoverImage =
      candidateCoverImage && fs.existsSync(candidateCoverImage) ? candidateCoverImage : undefined;
    registerEphemeralShowcaseProject({
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      name: document.meta.name,
      type: document.meta.type,
      localFingerprint: admittedSandboxDir,
      path: admittedSandboxDir,
      ...(resolvedCoverImage ? { coverImage: resolvedCoverImage } : {}),
      lastOpenedAt: nowIso,
      logline: document.meta.logline,
      genre: document.meta.genre,
      writingStyle: document.meta.writing_style,
      identityBackfillPending: false,
      createdAt: document.meta.created_at,
      updatedAt: document.meta.updated_at,
    });

    seedShowcaseGlobalSqliteData(admittedSandboxDir);

    const replay = readReplayPayloadBestEffort(admittedSandboxDir);

    return {
      id: document.meta.id,
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      name: document.meta.name,
      path: admittedSandboxDir,
      type: document.meta.type,
      ...(resolvedCoverImage ? { coverImage: resolvedCoverImage } : {}),
      logline: document.meta.logline,
      synopsis: document.meta.synopsis,
      genre: document.meta.genre,
      theme: document.meta.theme,
      writingStyle: document.meta.writing_style,
      tone: document.meta.tone,
      version: document.meta.version,
      createdAt: document.meta.created_at,
      updatedAt: document.meta.updated_at,
      isSandboxShowcase: true,
      replay,
    };
  });
}

export async function closeShowcaseSandbox(options?: {
  userDataDir?: string;
  removeFiles?: boolean;
}): Promise<{ ok: true }> {
  return serializeSandboxOperation(async () => {
    const sandboxDir = resolveShowcaseSandboxDir(options?.userDataDir);
    // Round 13 (P1 #1): Run lifecycle teardown hooks synchronously so projectIpc clears
    // watchedProjectSenders / watchedProjectDirs for 00000 before close returns.
    await projectLifecycleMod.runLifecycleTeardownHooks?.(sandboxDir, 'delete').catch((err) => {
      getLogger().warn({ sandboxDir, err }, 'showcase sandbox teardown hook warning');
    });
    await projectLifecycleMod
      .releaseProjectHandles(sandboxDir, 'delete', { registryId: SHOWCASE_SANDBOX_PROJECT_ID })
      .catch((err) => {
        getLogger().warn({ sandboxDir, err }, 'showcase sandbox handle release warning');
      });
    purgeShowcaseGlobalSqliteData();
    clearEphemeralShowcaseProject();
    revokePath(sandboxDir);
    if (options?.removeFiles && fs.existsSync(sandboxDir)) {
      await rmDirectoryBestEffortWithRetry(sandboxDir).catch((err) => {
        getLogger().warn({ sandboxDir, err }, 'showcase sandbox file cleanup warning');
      });
    }
    return { ok: true };
  });
}

export function registerShowcaseSandboxIpc(
  defaults?: Pick<ShowcaseSandboxOptions, 'userDataDir' | 'templateDir'>,
): void {
  wireShowcasePolicyHooks();
  const domain = defineGuardedIpcDomain({ domain: 'showcase-sandbox', idempotent: false });
  domain.handle('onboarding:open-showcase-sandbox', async () =>
    prepareShowcaseSandbox({ ...defaults, reset: false }),
  );
  domain.handle('onboarding:reset-showcase-sandbox', async () =>
    prepareShowcaseSandbox({ ...defaults, reset: true }),
  );
  domain.handle('onboarding:close-showcase-sandbox', async () =>
    closeShowcaseSandbox({ userDataDir: defaults?.userDataDir, removeFiles: true }),
  );
}
