/** Atomic two-phase promotion of a project-private material and its decon/craft records to global library. */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { IpcMainInvokeEvent } from 'electron';
import * as contracts from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { derivedRelPathFor, materialIdFor } from '@closure/storage-engine/db/materialId';
import * as indexer from '../db/materialIndexer';
import * as projectRepo from '@closure/storage-engine/db/projectRepository';
import { isSqliteVecAvailable } from '@closure/storage-engine/db/sqliteVecLoader';
import { VECTOR_POLICIES } from '../db/vectorIntegration';
import { isDeconPipelineInflight } from '@closure/creative-domains/decon/deconInflight';
import { getLogger } from '@closure/shell-core/logger';
import {
  defineDomainAction,
  type DefineDomainActionOptions,
  type DomainActionContext,
} from '../security/domainAction';
import { canManageAuthorDualTrackProject } from './dualTrackShellHelpers';
import { sendMaterialChanged } from '@closure/shell-core/core/materialNotify';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { materialSourcePath } from '@closure/shell-core/core/materialPaths';

const DECON_TABLES = [
  'closure_decon_job',
  'closure_decon_facts',
  'closure_decon_entity',
  'closure_decon_dictionary',
  'closure_decon_entity_override',
] as const;

const JSON_SPECS = [
  ['closure_canon_entry', 'provenance_json', ['job_id', 'domain', 'name'], false, false],
  ['closure_decon_product', 'payload_json', ['job_id', 'pass', 'unit'], false, true],
  ['closure_craft_card', 'teachings_json', ['card_id'], true, false],
  ['closure_craft_merge_review', 'new_claim_json', ['review_id'], true, false],
] as const;

export interface MaterialPromoteToGlobalDeps {
  readonly getGlobalLibraryStatus?: (
    e: IpcMainInvokeEvent,
  ) => contracts.GlobalMaterialLibraryStatus;
  readonly notify?: (e: contracts.MaterialChangedEvent) => void;
  readonly reindexGlobalMaterial?: (materialId: string) => Promise<unknown>;
  readonly ipc?: DefineDomainActionOptions['ipc'];
  readonly withLock?: DefineDomainActionOptions['withLock'];
}

type PromoteInput = contracts.MaterialPromoteToGlobalInput;
type PromoteResult = contracts.MaterialPromoteToGlobalResult;
type RefMap = { oldId: string; newId: string; oldRef: string; newRef: string };

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const escLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const fail = (error: string, message: string): PromoteResult => ({ ok: false, error, message });
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const isFile = (p: string) =>
  fs.existsSync(p) && !fs.lstatSync(p).isSymbolicLink() && fs.lstatSync(p).isFile();
const pathKey = (p: string) => {
  const f = contracts.foldPathForDenyOrKey(path.resolve(p.trim()));
  return /^[a-z]:/i.test(f) ? f.toLowerCase() : f;
};

let globalPromoteTail: Promise<unknown> = Promise.resolve();
function enqueueGlobalPromote<T>(work: () => Promise<T>): Promise<T> {
  const next = globalPromoteTail.then(work, work);
  globalPromoteTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function runWithGlobalLaneAdmission<T>(
  event: IpcMainInvokeEvent,
  work: () => Promise<T>,
): Promise<T> {
  let capture:
    | ReturnType<typeof indexer.captureGlobalMaterialAuthorizationForMainFrame>
    | undefined;
  try {
    indexer.assertGlobalMaterialResourceAdmissionOpen();
    capture = indexer.captureGlobalMaterialAuthorizationForMainFrame(event);
  } catch {
    return work();
  }
  return indexer.withMaterialResourceAdmission({ scope: 'global' }, work, capture);
}

async function sha256FileStream(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 64 * 1024 })) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function stageCopyAndVerify(
  src: string,
  stageDst: string,
  staged: string[],
  label: string,
): Promise<void> {
  const expected = await sha256FileStream(src);
  await fs.promises.mkdir(path.dirname(stageDst), { recursive: true });
  staged.push(stageDst);
  await fs.promises.copyFile(src, stageDst);
  if ((await sha256FileStream(stageDst)) !== expected) {
    throw new Error(`promote-${label}-sha256-mismatch`);
  }
}

function resolvePromoteTarget(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  let projectId = str(rec.projectId);
  let projectPath = str(rec.projectPath);
  try {
    const mid = str(rec.materialId);
    if (!projectId && !projectPath && mid) {
      const m = indexer.getMaterialRow(mid);
      if (m?.scope === 'project' && m.projectId) projectId = m.projectId;
    }
    if (projectId && !projectPath) {
      const reg = projectRepo.getProjectById(projectId);
      if (reg && !reg.deletedAt && reg.path) projectPath = reg.path;
    }
    if (projectPath && !projectId) {
      const abs = path.resolve(projectPath);
      const key = pathKey(abs);
      const reg =
        projectRepo.getProject(abs) ??
        projectRepo.listProjects().find((p) => !p.deletedAt && p.path && pathKey(p.path) === key);
      if (reg && !reg.deletedAt) projectId = reg.projectId;
    }
  } catch {}
  return projectId || projectPath ? { projectId, projectPath, projectDir: projectPath } : undefined;
}

function unlinkBestEffort(files: readonly (string | null)[], label: string): void {
  for (const f of files) {
    if (!f) continue;
    try {
      if (fs.existsSync(f)) fs.rmSync(f, { force: true });
    } catch (err) {
      getLogger().warn({ err: errMsg(err), file: f }, label);
    }
  }
}

function uniqueRelPath(globalRoot: string, sourceRel: string, hasDerived: boolean): string {
  const existsStmt = getDb().prepare(
    "SELECT 1 FROM closure_material WHERE material_id=? OR (scope='global' AND source_path=?) LIMIT 1",
  );
  const pending = indexer.pendingDeletionSourcePathsForLane('global', null);
  const reserved = new Set([...pending].map((p) => p.toLowerCase()));
  const dir = path.posix.dirname(sourceRel);
  const base = path.posix.basename(sourceRel);
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let i = 0; i <= 10_000; i += 1) {
    const name = i === 0 ? base : `${stem}-${i}${ext}`;
    const rel = dir === '.' ? name : `${dir}/${name}`;
    const sp = materialSourcePath('global', rel);
    const derivedPath = path.join(globalRoot, derivedRelPathFor(rel));
    if (
      !reserved.has(rel.toLowerCase()) &&
      !fs.existsSync(path.join(globalRoot, rel)) &&
      existsStmt.get(materialIdFor('global', sp), sp) === undefined &&
      (!hasDerived || !fs.existsSync(derivedPath))
    ) {
      return rel;
    }
  }
  throw new Error('promote-unique-path-exhausted');
}

function rewriteRefs(v: unknown, m: RefMap, state: { changed: boolean }): unknown {
  if (Array.isArray(v)) return v.map((item) => rewriteRefs(item, m, state));
  if (!v || typeof v !== 'object') return v;
  const out: Record<string, unknown> = {};
  for (const [k, c] of Object.entries(v as Record<string, unknown>)) {
    if (k === 'materialId' && c === m.oldId) {
      out[k] = m.newId;
      state.changed = true;
    } else if (k === 'materialRef' && c === m.oldRef) {
      out[k] = m.newRef;
      state.changed = true;
    } else out[k] = rewriteRefs(c, m, state);
  }
  return out;
}

function rewriteDbAtomic(
  db: Database.Database,
  p: RefMap & { pid: string; sourcePath: string; rating: 'general' | 'adult_only' },
): { migratedDeconJobs: number; migratedCraftRefs: number } {
  const likeOld = `%${escLike(p.oldId)}%`;
  const chPre = `${escLike(p.oldId)}.ch%`;
  const enPre = `${escLike(p.pid)}:${escLike(p.oldId)}.ch%`;
  const vecQ = "SELECT 1 FROM sqlite_schema WHERE name='entry_vec' COLLATE NOCASE AND type='table'";
  const hasVec = isSqliteVecAvailable() && Boolean(db.prepare(vecQ).get());
  let migratedDeconJobs = 0;
  let migratedCraftRefs = 0;
  db.transaction(() => {
    const provQ = 'SELECT provenance_json FROM closure_material WHERE material_id=?';
    const rawMat = db.prepare(provQ).get(p.oldId) as { provenance_json: string } | undefined;
    if (!rawMat) throw new Error('promote-material-vanished');
    const prov = JSON.stringify({
      ...JSON.parse(rawMat.provenance_json),
      sourcePath: p.sourcePath,
    });
    const matSql = `UPDATE closure_material SET material_id=?,scope='global',project_id=NULL,source_path=?,provenance_json=?,rating_scope=?,delete_proof_json=NULL,native_publication_request_id=NULL,updated_at=datetime('now') WHERE material_id=?`;
    if (db.prepare(matSql).run(p.newId, p.sourcePath, prov, p.rating, p.oldId).changes !== 1)
      throw new Error('promote-material-update-failed');
    const cntQ = 'SELECT COUNT(*) AS n FROM closure_decon_job WHERE material_ref=?';
    migratedDeconJobs = (db.prepare(cntQ).get(p.oldRef) as { n: number }).n;
    for (const t of DECON_TABLES)
      db.prepare(`UPDATE ${t} SET material_ref=? WHERE material_ref=?`).run(p.newRef, p.oldRef);
    const dSql = 'UPDATE closure_craft_distill SET material_id=? WHERE material_id=?';
    migratedCraftRefs += db.prepare(dSql).run(p.newId, p.oldId).changes;
    for (const [table, col, pks, isCraft, touchTs] of JSON_SPECS) {
      const sel = `SELECT ${pks.join(',')},${col} FROM ${table} WHERE ${col} LIKE ? ESCAPE '\\'`;
      const ts = touchTs ? ",updated_at=datetime('now')" : '';
      const wh = pks.map((c) => `${c}=?`).join(' AND ');
      const upd = db.prepare(`UPDATE ${table} SET ${col}=?${ts} WHERE ${wh}`);
      for (const row of db.prepare(sel).all(likeOld) as Array<Record<string, string>>) {
        const state = { changed: false };
        const next = rewriteRefs(JSON.parse(row[col]!), p, state);
        if (state.changed) {
          upd.run(JSON.stringify(next), ...pks.map((c) => row[c]));
          if (isCraft) migratedCraftRefs += 1;
        }
      }
    }
    const retireSql = `UPDATE closure_vector_payload SET retired=1 WHERE policy=? AND owner_kind IN ('entry','craft') AND ((EXISTS (SELECT 1 FROM json_each(source_json,'$.refs') r WHERE json_extract(r.value,'$.domain')='material' AND json_extract(r.value,'$.sourceId')=?) AND json_extract(binding_json,'$.work.namespace')='project' AND json_extract(binding_json,'$.work.registryId')=?) OR (lane='entry' AND entry_id LIKE ? ESCAPE '\\'))`;
    db.prepare(retireSql).run(VECTOR_POLICIES.materials, p.oldId, p.pid, enPre);
    const vecSql = `DELETE FROM entry_vec WHERE project_id=? AND source_kind='material' AND (entry_id LIKE ? ESCAPE '\\' OR vector_id LIKE ? ESCAPE '\\')`;
    if (hasVec) db.prepare(vecSql).run(p.pid, enPre, enPre);
    const entSql = `DELETE FROM closure_entry WHERE project_id=? AND source_kind='material' AND chapter_id LIKE ? ESCAPE '\\'`;
    db.prepare(entSql).run(p.pid, chPre);
  })();
  return { migratedDeconJobs, migratedCraftRefs };
}

export async function executeMaterialPromoteToGlobal(
  ctx: DomainActionContext,
  input: PromoteInput,
  deps: MaterialPromoteToGlobalDeps = {},
): Promise<PromoteResult> {
  const isSandbox =
    ctx.isShowcaseSandbox || ctx.projectId === projectRepo.SHOWCASE_SANDBOX_PROJECT_ID;
  if (isSandbox || !ctx.projectId || !ctx.projectPath)
    return fail('sandbox-readonly', '沙盒不支持');
  const mat = indexer.getMaterialRow(input.materialId);
  if (!mat) return fail('not-found', '未找到指定材料');
  if (mat.scope !== 'project') return fail('already-global', '材料已在全局库中');
  if (!mat.projectId || mat.projectId !== ctx.projectId)
    return fail('cross-project-denied', '禁止跨项目');
  if (mat.status === 'delete-pending') return fail('delete-pending', '材料处于待删除状态');
  const owner = projectRepo.getProjectById(mat.projectId);
  if (!owner || owner.deletedAt) return fail('unregistered', '所属项目未注册或已删除');
  let globalReady = false;
  try {
    globalReady = deps.getGlobalLibraryStatus
      ? deps.getGlobalLibraryStatus(ctx.event).state === 'ready'
      : (indexer.assertGlobalMaterialResourceAdmissionOpen(), true);
  } catch {}
  if (!globalReady) return fail('global-library-uninitialized', '全局材料库尚未初始化');

  const oldId = mat.materialId;
  const pid = mat.projectId;
  const oldRef = contracts.deconMaterialRef(mat);
  const db = getDb();
  const deconRows = db
    .prepare(
      'SELECT job_id, status FROM closure_decon_job WHERE material_ref=? OR substr(material_ref,-16)=?',
    )
    .all(oldRef, oldId) as Array<{ job_id: string; status: string }>;
  const deconBusy = deconRows.some(
    (j) => isDeconPipelineInflight(j.job_id) || j.status === 'running',
  );
  const distill = db
    .prepare('SELECT status FROM closure_craft_distill WHERE material_id=?')
    .get(oldId) as { status: string } | undefined;
  if (deconBusy || distill?.status === 'running' || distill?.status === 'pending') {
    return fail('pipeline-inflight', '材料有在途拆书或蒸馏任务，请等待完成或取消后再转入');
  }
  const adult =
    mat.ratingScope === 'adult_only' ||
    contracts.detectConservativeRatingScope({
      explicitScope: mat.ratingScope,
      name: mat.name,
      filePath: mat.provenance.sourcePath,
      title: mat.provenance.description ?? undefined,
    }) === 'adult_only';
  if (!canManageAuthorDualTrackProject(ctx.projectPath, ctx.allowAdult) && adult) {
    return fail('adult-rail-restricted', '全龄项目无权访问或提升成人轨材料');
  }
  const sourceRel = indexer.relInMaterialsOfSourcePath(mat);
  if (!sourceRel) return fail('invalid-source-path', `源路径异常：${mat.provenance.sourcePath}`);

  const projRoot = path.join(ctx.projectPath, 'materials');
  const srcAbs = path.resolve(projRoot, sourceRel);
  assertWithinProject(projRoot, srcAbs);
  if (!isFile(srcAbs)) return fail('source-missing', '项目内源文件缺失或非普通文件');
  const derivedRel = indexer.derivedRelPathForMaterial(mat);
  const srcDerivedAbs = derivedRel ? path.resolve(projRoot, derivedRel) : null;
  if (srcDerivedAbs) assertWithinProject(projRoot, srcDerivedAbs);
  const hasDerived = srcDerivedAbs !== null && isFile(srcDerivedAbs);

  const globalRoot = indexer.getGlobalMaterialsRoot();
  fs.mkdirSync(globalRoot, { recursive: true });
  const rating: 'general' | 'adult_only' = adult ? 'adult_only' : 'general';
  let newId = '';
  let newRef = '';
  let counts: { migratedDeconJobs: number; migratedCraftRefs: number };
  try {
    const promoted = await enqueueGlobalPromote(() =>
      runWithGlobalLaneAdmission(ctx.event, async () => {
        const targetRel = uniqueRelPath(globalRoot, sourceRel, hasDerived);
        const sourcePath = materialSourcePath('global', targetRel);
        const nextId = materialIdFor('global', sourcePath);
        const nextRef = `global:${nextId}`;
        const dstAbs = path.resolve(globalRoot, targetRel);
        const dstDerivedAbs = hasDerived
          ? path.resolve(globalRoot, derivedRelPathFor(targetRel))
          : null;
        assertWithinProject(globalRoot, dstAbs);
        if (dstDerivedAbs) assertWithinProject(globalRoot, dstDerivedAbs);
        const nonce = randomUUID().slice(0, 8);
        const stageSrcAbs = path.join(
          path.dirname(dstAbs),
          `.closure-promote-${nonce}-${path.basename(dstAbs)}.tmp`,
        );
        const stageDerivedAbs = dstDerivedAbs
          ? path.join(
              path.dirname(dstDerivedAbs),
              `.closure-promote-${nonce}-${path.basename(dstDerivedAbs)}.tmp`,
            )
          : null;
        assertWithinProject(globalRoot, stageSrcAbs);
        if (stageDerivedAbs) assertWithinProject(globalRoot, stageDerivedAbs);
        const staged: string[] = [];
        const landed: string[] = [];
        try {
          await stageCopyAndVerify(srcAbs, stageSrcAbs, staged, 'source');
          if (hasDerived && srcDerivedAbs && stageDerivedAbs) {
            await stageCopyAndVerify(srcDerivedAbs, stageDerivedAbs, staged, 'derived');
          }
          // Synchronous cutover: atomic rename + SQLite transaction execute in one uninterrupted tick.
          fs.renameSync(stageSrcAbs, dstAbs);
          landed.push(dstAbs);
          if (stageDerivedAbs && dstDerivedAbs) {
            fs.renameSync(stageDerivedAbs, dstDerivedAbs);
            landed.push(dstDerivedAbs);
          }
          const txCounts = rewriteDbAtomic(db, {
            oldId,
            newId: nextId,
            oldRef,
            newRef: nextRef,
            pid,
            sourcePath,
            rating,
          });
          return { nextId, nextRef, txCounts };
        } catch (err) {
          unlinkBestEffort([...landed, ...staged], 'promote rollback file cleanup failed');
          throw err;
        }
      }),
    );
    newId = promoted.nextId;
    newRef = promoted.nextRef;
    counts = promoted.txCounts;
  } catch (err) {
    getLogger().warn({ err: errMsg(err), oldId }, 'materials:promote-to-global rolled back');
    return fail('migration-failed', `转入全局库失败（已回滚）：${errMsg(err)}`);
  }

  unlinkBestEffort([srcAbs, hasDerived ? srcDerivedAbs : null], 'promote old file removal failed');
  const notify = deps.notify ?? sendMaterialChanged;
  notify({ scope: 'project', projectId: pid, materialId: oldId, reason: 'deleted' });
  notify({ scope: 'global', projectId: null, materialId: newId, reason: 'imported' });
  const runReindex = deps.reindexGlobalMaterial ?? indexer.reindexMaterial;
  void Promise.resolve()
    .then(() => runReindex(newId))
    .catch((e) =>
      getLogger().warn({ err: errMsg(e), materialId: newId }, 'promote reindex failed'),
    );
  return {
    ok: true,
    oldMaterialId: oldId,
    newMaterialId: newId,
    newMaterialRef: newRef,
    ...counts,
  };
}

export function registerMaterialPromoteToGlobalIpc(
  deps: MaterialPromoteToGlobalDeps = {},
): () => void {
  return defineDomainAction<[PromoteInput], PromoteResult>({
    channel: 'materials:promote-to-global',
    schema: contracts.materialPromoteToGlobalInputSchema,
    auth: 'project-bound',
    sandboxWrite: 'write',
    pathScope: 'write',
    dualTrack: 'resolve',
    projectLock: true,
    syncPrecheck: true,
    resolveProjectTarget: (raw) => resolvePromoteTarget(raw),
    ...(deps.ipc ? { ipc: deps.ipc } : {}),
    ...(deps.withLock ? { withLock: deps.withLock } : {}),
    handler: (ctx, input) => executeMaterialPromoteToGlobal(ctx, input, deps),
  });
}
