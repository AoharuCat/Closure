import type { IpcMainInvokeEvent } from 'electron';
import {
  DECON_QUERY_SLICE_MAX_LIMIT,
  deconCanonEntrySchema,
  deconQuerySliceInputSchema,
  deconUnitErrorKindSchema,
  type DeconEffectiveEntity,
  type DeconEntityIpc,
  type DeconJob,
  type DeconJobSummaryPayload,
  type DeconPassSummaryItem,
  type DeconProductsResult,
  type DeconQuerySliceInput,
  type DeconQuerySliceResult,
  type DeconUnitErrorKind,
  type Material,
} from '@closure/shared-contracts';
import {
  buildChapterHeadings,
  chapterShortLabel,
} from '@closure/storage-engine/db/chapterHeadings';
import {
  getDeconJob,
  getEffectiveDeconDictionary as getMergedDeconDictionary,
  listDeconProducts,
  listEffectiveDeconEntitiesWithAudit,
} from '@closure/storage-engine/db/closure-decon';
import { getDb } from '@closure/storage-engine/db';
import type { EffectiveDeconEntity } from '@closure/storage-engine/decon/deconEntityOverlay';
import { checkDeconJobFreshness, type DeconJobDeps } from '../decon/deconJob';
import { buildDeconOpeningReference } from '../decon/deconOpeningReference';
import {
  getEffectiveDeconDictionary as getScopedDict,
  listEffectiveDeconEntities as listScopedEntities,
} from '@closure/creative-domains/decon/p1ScopedStore';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';

export const DECON_QUERY_SLICE_CHANNEL = 'decon:query-slice' as const;
const MENTIONS_HEAD = 8;
const MENTIONS_TAIL = 8;
const PRODUCTS_MAX_LIMIT = 200;

export type DeconAuthContext =
  | {
      ok: true;
      allowedProjectId: string | null;
      activeProjectDir: string | null;
      allowAdult: boolean;
    }
  | {
      ok: false;
      error: 'invalid-input' | 'project-not-found' | 'project-mismatch';
      message: string;
    };

export type DeconJobAuthResult =
  | { ok: true; material: Material | null }
  | { ok: false; reason: 'invalid-ref' | 'project-mismatch' | 'adult-restricted' };

export interface DeconQuerySliceDeps {
  resolveAuthoritativeContext: (
    event: IpcMainInvokeEvent | undefined,
    rawInput: unknown,
  ) => DeconAuthContext;
  authorizeJob: (
    job: DeconJob,
    ctx: { allowedProjectId: string | null; allowAdult: boolean },
  ) => DeconJobAuthResult;
  isShowcaseReadonly: (
    event: IpcMainInvokeEvent | undefined,
    ctx: { allowedProjectId: string | null; activeProjectDir: string | null },
    rawInput?: unknown,
  ) => boolean;
  isMaterialAdultRestricted: (material: Material | null) => boolean;
  readDerivedText: (material: Material) => string | null;
  jobDeps: DeconJobDeps;
}

const clampPage = (
  offset: number | undefined,
  limit: number | undefined,
  max: number = DECON_QUERY_SLICE_MAX_LIMIT,
) => ({
  offset: Math.max(0, Math.floor(offset ?? 0)),
  limit: Math.max(1, Math.min(max, Math.floor(limit ?? 50))),
});

const sortMentions = (entity: EffectiveDeconEntity) =>
  entity.mentions.length <= MENTIONS_HEAD + MENTIONS_TAIL
    ? entity.mentions
    : [...entity.mentions].sort((a, b) => a.chapterIndex - b.chapterIndex);

function mapEffectiveEntity(entity: EffectiveDeconEntity): DeconEffectiveEntity {
  const sorted = sortMentions(entity);
  const mentionsTotal = entity.mentions.length;
  const mentions =
    mentionsTotal <= MENTIONS_HEAD + MENTIONS_TAIL
      ? sorted
      : [...sorted.slice(0, MENTIONS_HEAD), ...sorted.slice(-MENTIONS_TAIL)];
  const s = entity.overrideState;
  return {
    materialRef: entity.materialRef,
    derivedHash: entity.derivedHash,
    canonicalName: entity.canonicalName,
    type: entity.type,
    aliases: entity.aliases,
    mentions,
    audit: entity.audit,
    mentionsTotal,
    mentionsTruncated: mentionsTotal > MENTIONS_HEAD + MENTIONS_TAIL,
    ...(s
      ? {
          overrideState: {
            overridden: s.overridden,
            ...(s.ops[0] ? { op: s.ops[0] } : {}),
            ...(s.primarySourceCanonical ? { sourceCanonical: s.primarySourceCanonical } : {}),
            ...(s.ignored !== undefined ? { ignored: s.ignored } : {}),
            ...(s.mergedFrom.length > 0 ? { mergedFrom: s.mergedFrom } : {}),
          },
        }
      : {}),
  };
}

export function projectDeconEntityRowForIpc(entity: EffectiveDeconEntity): DeconEntityIpc {
  const mapped = mapEffectiveEntity(entity);
  return {
    ...mapped,
    mentionsTotal: mapped.mentionsTotal ?? mapped.mentions.length,
    mentionsTruncated: mapped.mentionsTruncated ?? false,
  };
}

/** Aggregate lightweight summary counts via SQL GROUP BY (avoids loading 15k pass/canon rows). */
export function computeDeconJobSummary(job: DeconJob): DeconJobSummaryPayload {
  const db = getDb();
  const passRows = db
    .prepare(
      'SELECT pass, status, COUNT(*) AS cnt FROM closure_decon_pass_state WHERE job_id = ? GROUP BY pass, status ORDER BY pass ASC',
    )
    .all(job.jobId) as Array<{ pass: string; status: string; cnt: number }>;
  const passMap = new Map<string, DeconPassSummaryItem>();
  let skippedUnitsCount = 0;
  for (const r of passRows) {
    const item = passMap.get(r.pass) ?? {
      pass: r.pass,
      total: 0,
      done: 0,
      running: 0,
      failed: 0,
      capped: 0,
      skippedError: 0,
      pending: 0,
    };
    const c = Number(r.cnt) || 0;
    item.total += c;
    if (r.status === 'done') item.done += c;
    else if (r.status === 'running') item.running += c;
    else if (r.status === 'failed') item.failed += c;
    else if (r.status === 'capped') item.capped += c;
    else if (r.status === 'skipped_error') {
      item.skippedError += c;
      skippedUnitsCount += c;
    } else item.pending += c;
    passMap.set(r.pass, item);
  }
  const canonCountsByDomain: Record<string, number> = {};
  for (const r of db
    .prepare(
      'SELECT domain, COUNT(*) AS cnt FROM closure_canon_entry WHERE job_id = ? GROUP BY domain',
    )
    .all(job.jobId) as Array<{ domain: string; cnt: number }>) {
    canonCountsByDomain[r.domain] = Number(r.cnt) || 0;
  }
  const p1bRow = db
    .prepare(
      "SELECT MAX(CAST(unit AS INTEGER)) AS max_done FROM closure_decon_pass_state WHERE job_id = ? AND pass = 'p1b' AND status IN ('done','skipped_error') AND unit GLOB '[0-9]*'",
    )
    .get(job.jobId) as { max_done: number | null } | undefined;
  const effDict = getMergedDeconDictionary(
    job.materialRef,
    job.derivedHash,
    getScopedDict(job.jobId, job),
  );
  const effEntities = listEffectiveDeconEntitiesWithAudit(
    job.materialRef,
    job.derivedHash,
    listScopedEntities(job.jobId, job),
  );
  return {
    passSummaries: [...passMap.values()],
    skippedUnitsCount,
    canonCountsByDomain,
    dictionaryCount: effDict?.entries.length ?? 0,
    entitiesCount: effEntities.entities.length,
    resumeNextChapter:
      typeof p1bRow?.max_done === 'number' && Number.isFinite(p1bRow.max_done)
        ? p1bRow.max_done + 1
        : null,
  };
}

export function sliceDeconProducts(
  jobId: string,
  opts: {
    pass?: string;
    passStem?: string;
    unit?: string;
    limit?: number;
    offset?: number;
    metaOnly?: boolean;
  },
): DeconProductsResult {
  const raw = listDeconProducts(jobId, opts.pass, opts.unit);
  const all =
    opts.passStem === undefined ? raw : raw.filter((p) => p.pass.startsWith(opts.passStem!));
  if (opts.limit === undefined && opts.offset === undefined && !opts.metaOnly) {
    return { fresh: true, products: all, totalCount: all.length, hasMore: false };
  }
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = Math.max(
    1,
    Math.min(PRODUCTS_MAX_LIMIT, Math.floor(opts.limit ?? (all.length || 1))),
  );
  const sliced = all.slice(offset, offset + limit);
  return {
    fresh: true,
    products: opts.metaOnly ? sliced.map((p) => ({ ...p, payload: {} })) : sliced,
    totalCount: all.length,
    hasMore: offset + sliced.length < all.length,
  };
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');
const countRows = (table: string, where: string, params: unknown[]) =>
  Number(
    (
      getDb()
        .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${where}`)
        .get(...params) as { cnt: number }
    )?.cnt,
  ) || 0;

function queryCanonSlice(
  job: DeconJob,
  input: Extract<DeconQuerySliceInput, { slice: 'canon' }>,
): DeconQuerySliceResult {
  const clauses = ['job_id = ?'];
  const params: unknown[] = [job.jobId];
  if (input.domain) clauses.push('domain = ?'), params.push(input.domain);
  const q = input.search?.trim().toLowerCase();
  if (q) {
    const pat = `%${escapeLike(q)}%`;
    clauses.push("(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(payload_json) LIKE ? ESCAPE '\\')");
    params.push(pat, pat);
  }
  const where = clauses.join(' AND ');
  const { offset, limit } = clampPage(input.offset, input.limit);
  const totalCount = countRows('closure_canon_entry', where, params);
  const rows = getDb()
    .prepare(
      `SELECT job_id, domain, name, payload_json, anchors_json, provenance_json FROM closure_canon_entry WHERE ${where} ORDER BY domain ASC, name ASC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Array<Record<string, string>>;
  const items = rows.flatMap((r) => {
    try {
      return [
        deconCanonEntrySchema.parse({
          jobId: r.job_id,
          domain: r.domain,
          name: r.name,
          payload: JSON.parse(r.payload_json),
          anchors: JSON.parse(r.anchors_json),
          provenance: JSON.parse(r.provenance_json),
        }),
      ];
    } catch {
      return [];
    }
  });
  return {
    ok: true,
    slice: 'canon',
    items,
    totalCount,
    hasMore: offset + rows.length < totalCount,
    fresh: true,
  };
}

function querySkippedUnitsSlice(
  jobId: string,
  input: Extract<DeconQuerySliceInput, { slice: 'skipped_units' }>,
): DeconQuerySliceResult {
  const clauses = ["job_id = ? AND status = 'skipped_error'"];
  const params: unknown[] = [jobId];
  if (input.pass) clauses.push('pass = ?'), params.push(input.pass);
  if (input.errorKind) clauses.push('error_kind = ?'), params.push(input.errorKind);
  const where = clauses.join(' AND ');
  const { offset, limit } = clampPage(input.offset, input.limit);
  const totalCount = countRows('closure_decon_pass_state', where, params);
  const rows = getDb()
    .prepare(
      `SELECT pass, unit, error_kind, error_note, updated_at FROM closure_decon_pass_state WHERE ${where} ORDER BY pass ASC, unit ASC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Array<Record<string, string | null>>;
  const items = rows.map((r) => ({
    pass: r.pass ?? '',
    unit: r.unit ?? '',
    status: 'skipped_error' as const,
    errorKind: (r.error_kind && deconUnitErrorKindSchema.safeParse(r.error_kind).success
      ? r.error_kind
      : null) as DeconUnitErrorKind | null,
    errorNote: r.error_note,
    updatedAt: r.updated_at ?? '',
  }));
  return {
    ok: true,
    slice: 'skipped_units',
    items,
    totalCount,
    hasMore: offset + items.length < totalCount,
  };
}

export function createDeconQuerySliceHandlers(deps: DeconQuerySliceDeps) {
  return {
    async querySlice(
      input: DeconQuerySliceInput,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconQuerySliceResult> {
      const ctxInput =
        input.slice === 'opening_reference' && input.targetProjectPath
          ? { ...input, projectPath: input.targetProjectPath }
          : input;
      const ctx = deps.resolveAuthoritativeContext(event, ctxInput);
      if (!ctx.ok) return { ok: false, error: ctx.error, message: ctx.message };
      const job = getDeconJob(input.jobId);
      if (!job) return { ok: false, error: 'not-found', message: `拆解会话 ${input.jobId} 不存在` };
      const auth = deps.authorizeJob(job, ctx);
      if (!auth.ok) {
        return {
          ok: false,
          error: auth.reason,
          message:
            auth.reason === 'adult-restricted'
              ? '当前项目或轨道未授权成人内容'
              : '无权访问该拆解会话',
        };
      }
      if (input.slice === 'skipped_units') return querySkippedUnitsSlice(job.jobId, input);
      if (input.slice === 'chapter_labels') {
        const mat = auth.material;
        if (!mat || mat.chapters.length === 0)
          return { ok: true, slice: 'chapter_labels', items: [], totalCount: 0, hasMore: false };
        const derived = deps.readDerivedText(mat);
        const headings = derived ? buildChapterHeadings(derived, mat.chapters) : new Map();
        const filterSet = input.indexes ? new Set(input.indexes) : null;
        const all = mat.chapters
          .filter((ch) => !filterSet || filterSet.has(ch.index))
          .map((ch) => ({
            index: ch.index,
            label: chapterShortLabel(headings.get(ch.index), ch.index),
          }));
        const { offset, limit } = clampPage(input.offset, input.limit ?? 500, 500);
        const items = all.slice(offset, offset + limit);
        return {
          ok: true,
          slice: 'chapter_labels',
          items,
          totalCount: all.length,
          hasMore: offset + items.length < all.length,
        };
      }
      const readonly = deps.isShowcaseReadonly(event, ctx, ctxInput);
      const freshness = checkDeconJobFreshness(
        job,
        readonly ? { ...deps.jobDeps, readonly: true } : deps.jobDeps,
      );
      if (!freshness.fresh) {
        if (input.slice === 'opening_reference') {
          return {
            ok: false,
            error: `decon-job-${freshness.reason}`,
            message: '拆解材料已变更或已取消，无法生成开篇参考',
          };
        }
        const empty = {
          ok: true as const,
          items: [],
          totalCount: 0,
          hasMore: false,
          fresh: false,
          freshReason: freshness.reason,
        };
        return input.slice === 'entities'
          ? { ...empty, slice: 'entities', overrideCount: 0, ignoredCount: 0 }
          : { ...empty, slice: input.slice };
      }
      if (input.slice === 'canon') return queryCanonSlice(job, input);
      if (input.slice === 'entities') {
        const audit = listEffectiveDeconEntitiesWithAudit(
          job.materialRef,
          job.derivedHash,
          listScopedEntities(job.jobId, job),
        );
        const search = input.search?.trim().toLowerCase();
        const filtered = (
          input.includeIgnored ? [...audit.entities, ...audit.ignoredEntities] : audit.entities
        ).filter((e) => {
          if (input.type && e.type !== input.type) return false;
          if (input.onlyOverridden && !e.overrideState?.overridden) return false;
          return (
            !search ||
            e.canonicalName.toLowerCase().includes(search) ||
            e.aliases.some((a) => a.toLowerCase().includes(search))
          );
        });
        const { offset, limit } = clampPage(input.offset, input.limit);
        const items = filtered.slice(offset, offset + limit).map(mapEffectiveEntity);
        return {
          ok: true,
          slice: 'entities',
          items,
          overrideCount: audit.overrideCount,
          ignoredCount: audit.ignoredCount,
          totalCount: filtered.length,
          hasMore: offset + items.length < filtered.length,
          fresh: true,
        };
      }
      if (input.slice === 'dictionary') {
        const effDict = getMergedDeconDictionary(
          job.materialRef,
          job.derivedHash,
          getScopedDict(job.jobId, job),
        );
        const search = input.search?.trim().toLowerCase();
        const entries = (effDict?.entries ?? []).filter(
          (e) => !search || e.name.toLowerCase().includes(search),
        );
        const { offset, limit } = clampPage(input.offset, input.limit);
        const items = entries.slice(offset, offset + limit);
        return {
          ok: true,
          slice: 'dictionary',
          items,
          totalCount: entries.length,
          hasMore: offset + items.length < entries.length,
          fresh: true,
        };
      }
      return buildDeconOpeningReference({
        job,
        material: auth.material,
        allowAdult: ctx.allowAdult,
        isAdultRestricted: deps.isMaterialAdultRestricted(auth.material),
        rawEntitiesOverride: listScopedEntities(job.jobId, job),
        rawDictionaryOverride: getScopedDict(job.jobId, job),
      });
    },
  };
}

export function registerDeconQueryIpc(
  deps: DeconQuerySliceDeps,
  registrarDefaults?: DomainActionRegistrarDefaults,
): DomainActionRegistrar {
  const handlers = createDeconQuerySliceHandlers(deps);
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'optional-project-bound',
    redactDto: true,
    ...registrarDefaults,
  });
  registrar.action<[DeconQuerySliceInput], DeconQuerySliceResult>({
    channel: DECON_QUERY_SLICE_CHANNEL,
    schema: deconQuerySliceInputSchema,
    sandboxWrite: 'allow',
    pathScope: 'none',
    dualTrack: 'resolve',
    projectLock: false,
    resolveProjectTarget: (input) => ({
      projectId: input.projectId,
      projectPath:
        input.slice === 'opening_reference'
          ? (input.targetProjectPath ?? input.projectPath)
          : input.projectPath,
    }),
    handler: (ctx, input) => handlers.querySlice(input, ctx.event),
  });
  return registrar;
}
