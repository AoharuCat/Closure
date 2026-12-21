import path from 'node:path';
import {
  deconStyleExemplarPackSchema,
  deconStylePayloadSchema,
  isStyleExemplarLibraryActive,
  parseDeconMaterialRef,
  projectStyleExemplarLibrarySchema,
  styleExemplarsLoadRequestSchema,
  styleExemplarsMutateRequestSchema,
  type DeconStyleExemplarPack,
  type DeconStylePayload,
  type Material,
  type ProjectStyleExemplarLibrary,
  type StyleExemplarItem,
  type StyleExemplarsLoadRequest,
  type StyleExemplarsLoadResult,
  type StyleExemplarsMutateRequest,
  type StyleExemplarsMutateResult,
} from '@closure/shared-contracts';
import { buildChapterHeadings, chapterShortLabel } from '../db/chapterHeadings';
import { getDeconJob, getDeconProduct, upsertDeconProduct } from '../db/closure-decon';
import { getMaterialRow } from '../db/materialIndexer';
import { getProject, getProjectById } from '../db/projectRepository';
import { checkDeconJobFreshness, type DeconJobDeps } from '../decon/deconJob';
import { readDeconDerivedTextFor } from '../decon/deconRun';
import {
  createDomainActionRegistrar,
  type DomainActionContext,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';
import { canManageAuthorDualTrackProject } from './dualTrackShellHelpers';
import {
  filterDeconExemplarPackForTrack,
  filterStyleExemplarLibraryForTrack,
  isDeconMaterialAdultRestrictedShared,
  projectStyleExemplarsToStyleMd,
  readProjectStyleExemplarLibrarySync,
  sanitizeExemplarItemsForTrack,
  sanitizeStylePayloadForProjection,
  sanitizeTextForAllAges,
  writeProjectStyleExemplarLibrary,
} from './preWriteStyleContextBridge';
import {
  assertSenderBoundToProject,
  resolveProjectEffectiveRatingTrack,
} from './showcaseExecutionPolicy';
import {
  findIntersectingBlockRange,
  mapChaptersToBlockRanges,
} from './toolHandlers/materialParagraphMap';
import { splitParagraphBlocks, type MaterialParagraphBlock } from './toolHandlers/materialIngest';
import { confirmProjectWritingStyleSync } from './toolHandlers/styleConfirmationSync';

export const STYLE_EXEMPLARS_LOAD_CHANNEL = 'style-exemplars:load' as const;
export const STYLE_EXEMPLARS_MUTATE_CHANNEL = 'style-exemplars:mutate' as const;
const ADULT_FORBIDDEN_ERROR = 'adult-material-forbidden-on-all-ages-track';

export interface StyleExemplarIpcDeps {
  readonly readDerivedText?: (material: Material) => string | null;
  readonly nowIso?: () => string;
  readonly jobDeps?: DeconJobDeps;
}

export interface RegisterStyleExemplarIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly deps?: StyleExemplarIpcDeps;
}

function resolveProjectAllowAdult(
  projectPath: string | undefined,
  ctx: DomainActionContext,
): boolean {
  if (!projectPath) return ctx.allowAdult;
  const track = resolveProjectEffectiveRatingTrack(projectPath).allowAdult;
  return canManageAuthorDualTrackProject(projectPath, track);
}

function resolveProjectIdForPath(projectPath: string | undefined): string | null {
  if (!projectPath) return null;
  try {
    return getProject(path.resolve(projectPath))?.projectId ?? null;
  } catch {
    return null;
  }
}

function assertMaterialRefAllowedForProject(
  materialRef: string,
  currentProjectId: string | null,
): { ok: true; materialId: string } | { ok: false; error: string } {
  const parsed = parseDeconMaterialRef(materialRef);
  if (!parsed) return { ok: false, error: 'invalid-material-ref' };
  if (parsed.scope === 'project') {
    if (!currentProjectId || parsed.projectId !== currentProjectId) {
      return { ok: false, error: 'cross-project-material-forbidden' };
    }
    const owner = parsed.projectId ? getProjectById(parsed.projectId) : undefined;
    if (owner?.deletedAt) return { ok: false, error: 'material-project-deleted' };
  }
  return { ok: true, materialId: parsed.materialId };
}

function getChapterParagraphSlices(
  derived: string,
  blocks: readonly MaterialParagraphBlock[],
  chapter: { index: number; charStart: number; charEnd: number },
): Array<{ paraIndex: number; charStart: number; charEnd: number; text: string }> {
  const range = findIntersectingBlockRange(blocks, chapter.charStart, chapter.charEnd);
  if (!range) return [];
  const out: Array<{ paraIndex: number; charStart: number; charEnd: number; text: string }> = [];
  for (let i = range.first; i <= range.last; i += 1) {
    const b = blocks[i]!;
    if (b.end <= chapter.charStart || b.start >= chapter.charEnd) continue;
    const charStart = Math.max(b.start, chapter.charStart);
    const charEnd = Math.min(b.end, chapter.charEnd);
    const text = derived.slice(charStart, charEnd);
    if (text.trim()) out.push({ paraIndex: out.length, charStart, charEnd, text });
  }
  return out;
}

function readDeconStylePayload(jobId: string): DeconStylePayload | null {
  const product = getDeconProduct(jobId, 'p4:style', 'all');
  if (!product) return null;
  const parsed = deconStylePayloadSchema.safeParse(product.payload);
  return parsed.success ? parsed.data : null;
}

function loadStyleExemplarsCore(
  input: StyleExemplarsLoadRequest,
  ctx: DomainActionContext,
  deps: StyleExemplarIpcDeps,
): StyleExemplarsLoadResult {
  const projectPath = ctx.projectPath ?? input.projectPath;
  const allowAdult = resolveProjectAllowAdult(projectPath, ctx);
  const currentProjectId = ctx.projectId ?? resolveProjectIdForPath(projectPath);

  if (input.mode === 'project') {
    if (!projectPath) return { ok: false, error: 'project-path-required' };
    const rawLib = readProjectStyleExemplarLibrarySync(projectPath);
    const filtered = filterStyleExemplarLibraryForTrack(rawLib, allowAdult);
    return { ok: true, library: filtered.library, hiddenByTrack: filtered.hiddenByTrack };
  }

  if (input.mode === 'decon_job') {
    if (!input.jobId) return { ok: false, error: 'job-id-required' };
    const job = getDeconJob(input.jobId);
    if (!job) return { ok: false, error: 'decon-job-not-found' };
    const refCheck = assertMaterialRefAllowedForProject(job.materialRef, currentProjectId);
    if (!refCheck.ok) return { ok: false, error: refCheck.error };
    const sourceMat = getMaterialRow(refCheck.materialId);
    if (!allowAdult && isDeconMaterialAdultRestrictedShared(sourceMat)) {
      return { ok: true, exemplarPack: null, hiddenByTrack: true };
    }
    const payload = readDeconStylePayload(input.jobId);
    const packParsed = payload?.exemplarPack
      ? deconStyleExemplarPackSchema.safeParse(payload.exemplarPack)
      : null;
    const rawPack = packParsed?.success ? packParsed.data : null;
    const filtered = filterDeconExemplarPackForTrack(rawPack, allowAdult);
    return { ok: true, exemplarPack: filtered.exemplarPack, hiddenByTrack: filtered.hiddenByTrack };
  }

  if (!input.materialRef) return { ok: false, error: 'material-ref-required' };
  const refCheck = assertMaterialRefAllowedForProject(input.materialRef, currentProjectId);
  if (!refCheck.ok) return { ok: false, error: refCheck.error };
  const material = getMaterialRow(refCheck.materialId);
  if (!material) return { ok: false, error: 'material-not-found' };
  if (!allowAdult && isDeconMaterialAdultRestrictedShared(material)) {
    return { ok: false, hiddenByTrack: true, error: ADULT_FORBIDDEN_ERROR };
  }
  const derived = (deps.readDerivedText ?? readDeconDerivedTextFor)(material);
  if (derived === null) return { ok: false, error: 'derived-text-unreadable' };
  const headings = buildChapterHeadings(derived, material.chapters);
  const blocks = splitParagraphBlocks(derived);

  if (input.mode === 'material_chapters') {
    const query = input.search?.trim().toLowerCase() ?? '';
    const ranges = mapChaptersToBlockRanges(blocks, material.chapters);
    return {
      ok: true,
      chapters: material.chapters
        .map((ch, idx) => ({
          chapterIndex: ch.index,
          title: chapterShortLabel(headings.get(ch.index), ch.index),
          charCount: Math.max(0, ch.charEnd - ch.charStart),
          paragraphCount: ranges[idx]?.count ?? 0,
        }))
        .filter((ch) => !query || ch.title.toLowerCase().includes(query)),
    };
  }

  if (input.chapterIndex === undefined) return { ok: false, error: 'chapter-index-required' };
  const chapter = material.chapters.find((c) => c.index === input.chapterIndex);
  if (!chapter) return { ok: false, error: 'chapter-not-found' };
  return {
    ok: true,
    chapterTitle: chapterShortLabel(headings.get(chapter.index), chapter.index),
    paragraphs: getChapterParagraphSlices(derived, blocks, chapter),
  };
}

function resolveAuthorizedDeconJobAndPack(
  jobId: string,
  currentProjectId: string | null,
  allowAdult: boolean,
):
  | {
      ok: true;
      job: NonNullable<ReturnType<typeof getDeconJob>>;
      sourceMat: Material | null;
      payload: DeconStylePayload;
      pack: DeconStyleExemplarPack;
    }
  | { ok: false; error: string } {
  const job = getDeconJob(jobId);
  if (!job) return { ok: false, error: 'decon-job-not-found' };
  const refCheck = assertMaterialRefAllowedForProject(job.materialRef, currentProjectId);
  if (!refCheck.ok) return { ok: false, error: refCheck.error };
  const sourceMat = getMaterialRow(refCheck.materialId);
  if (!allowAdult && isDeconMaterialAdultRestrictedShared(sourceMat)) {
    return { ok: false, error: ADULT_FORBIDDEN_ERROR };
  }
  const payload = readDeconStylePayload(jobId);
  const pack = payload?.exemplarPack;
  if (!payload || !pack) return { ok: false, error: 'exemplar-pack-missing' };
  if (!allowAdult && pack.ratingScope === 'adult_only') {
    return { ok: false, error: ADULT_FORBIDDEN_ERROR };
  }
  return { ok: true, job, sourceMat, payload, pack };
}

async function mutateStyleExemplarsCore(
  input: StyleExemplarsMutateRequest,
  ctx: DomainActionContext,
  deps: StyleExemplarIpcDeps,
): Promise<StyleExemplarsMutateResult> {
  const nowIso = (deps.nowIso ?? (() => new Date().toISOString()))();
  const projectPath = ctx.projectPath ?? input.projectPath;
  const allowAdult = resolveProjectAllowAdult(projectPath, ctx);
  const currentProjectId = ctx.projectId ?? resolveProjectIdForPath(projectPath);

  if (input.action === 'save') {
    if (!projectPath) return { ok: false, error: 'project-path-required' };
    if (!allowAdult && input.library.ratingScope === 'adult_only') {
      return { ok: false, error: ADULT_FORBIDDEN_ERROR };
    }
    const sanitized = filterStyleExemplarLibraryForTrack(
      { ...input.library, updatedAt: nowIso },
      allowAdult,
    );
    const toWrite = sanitized.library ?? input.library;
    const saved = await writeProjectStyleExemplarLibrary(projectPath, toWrite);
    let styleConfirmed = false;
    if (isStyleExemplarLibraryActive(saved)) {
      const confirmed = await confirmProjectWritingStyleSync(projectPath);
      styleConfirmed = confirmed.styleConfirmed;
    }
    return { ok: true, library: saved, styleConfirmed };
  }

  if (input.action === 'bind_from_decon') {
    if (!projectPath) return { ok: false, error: 'project-path-required' };
    const auth = resolveAuthorizedDeconJobAndPack(input.jobId, currentProjectId, allowAdult);
    if (!auth.ok) return auth;
    const freshness = checkDeconJobFreshness(auth.job, deps.jobDeps);
    if (!freshness.fresh) return { ok: false, error: `decon-job-${freshness.reason}` };
    const filtered = filterDeconExemplarPackForTrack(auth.pack, allowAdult);
    if (!filtered.exemplarPack) {
      return { ok: false, error: ADULT_FORBIDDEN_ERROR };
    }
    const safePack = filtered.exemplarPack;
    const lib: ProjectStyleExemplarLibrary = projectStyleExemplarLibrarySchema.parse({
      schemaVersion: 1,
      enabled: true,
      muteAbstractStyleRules: input.muteAbstractStyleRules ?? true,
      densityTier: input.densityTier ?? 'deep',
      ratingScope: safePack.ratingScope,
      source: {
        kind: 'decon',
        jobId: input.jobId,
        materialId: safePack.materialId,
        materialRef: auth.job.materialRef,
        bookTitle: safePack.bookTitle,
        syncedAt: nowIso,
      },
      exemplars: safePack.exemplars,
      sourceProperNouns: safePack.sourceProperNouns,
      updatedAt: nowIso,
    });
    const saved = await writeProjectStyleExemplarLibrary(projectPath, lib);
    await projectStyleExemplarsToStyleMd(
      projectPath,
      sanitizeStylePayloadForProjection(auth.payload, safePack, allowAdult),
      safePack.bookTitle ?? auth.sourceMat?.name ?? '未命名材料',
    );
    const confirmed = await confirmProjectWritingStyleSync(projectPath);
    return { ok: true, library: saved, styleConfirmed: confirmed.styleConfirmed };
  }

  if (input.action === 'pick_material_passage') {
    const refCheck = assertMaterialRefAllowedForProject(input.materialRef, currentProjectId);
    if (!refCheck.ok) return { ok: false, error: refCheck.error };
    const material = getMaterialRow(refCheck.materialId);
    if (!material) return { ok: false, error: 'material-not-found' };
    if (!allowAdult && isDeconMaterialAdultRestrictedShared(material)) {
      return { ok: false, error: ADULT_FORBIDDEN_ERROR };
    }
    const deconAuth =
      input.target === 'decon_job'
        ? input.jobId
          ? resolveAuthorizedDeconJobAndPack(input.jobId, currentProjectId, allowAdult)
          : ({ ok: false, error: 'job-id-required' } as const)
        : null;
    if (deconAuth && !deconAuth.ok) return deconAuth;
    const derived = (deps.readDerivedText ?? readDeconDerivedTextFor)(material);
    if (derived === null) return { ok: false, error: 'derived-text-unreadable' };
    const chapter = material.chapters.find((c) => c.index === input.chapterIndex);
    if (!chapter) return { ok: false, error: 'chapter-not-found' };
    const paragraphs = getChapterParagraphSlices(derived, splitParagraphBlocks(derived), chapter);
    if (input.paraStart > input.paraEnd || input.paraEnd >= paragraphs.length) {
      return { ok: false, error: 'invalid-paragraph-range' };
    }
    const charStart = paragraphs[input.paraStart]!.charStart;
    const charEnd = paragraphs[input.paraEnd]!.charEnd;
    const excerptText = derived.slice(charStart, charEnd);
    if (excerptText.length < 100 || excerptText.length > 3200) {
      return { ok: false, error: 'passage-length-out-of-range' };
    }
    const headings = buildChapterHeadings(derived, material.chapters);
    const chLabel = chapterShortLabel(headings.get(chapter.index), chapter.index);
    const newItem: StyleExemplarItem = {
      id:
        input.replaceExemplarId ??
        `pick-${input.chapterIndex}-${input.paraStart}-${Date.now().toString(36)}`,
      sceneType: input.sceneType,
      secondarySceneTypes: [],
      moodTags: [],
      title: (input.title?.trim() || `${chLabel}手选范段`).slice(0, 80),
      excerptText: allowAdult ? excerptText : sanitizeTextForAllAges(excerptText),
      charCount: excerptText.length,
      score: 90,
      pinned: input.pinned ?? false,
      excluded: false,
      origin: 'decon_manual_pick',
      chapterLabel: chLabel.slice(0, 80),
      sourceAnchor: {
        chapterIndex: chapter.index,
        charStart,
        charEnd,
        paraStart: input.paraStart,
        paraEnd: input.paraEnd + 1,
      },
      ratingScope: isDeconMaterialAdultRestrictedShared(material) ? 'adult_only' : 'general',
    };
    if (!allowAdult && newItem.excerptText.trim().length < 100) {
      return { ok: false, error: ADULT_FORBIDDEN_ERROR };
    }
    if (input.target === 'project') {
      if (!projectPath) return { ok: false, error: 'project-path-required' };
      const existingRaw = readProjectStyleExemplarLibrarySync(projectPath);
      if (!allowAdult && existingRaw?.ratingScope === 'adult_only') {
        return { ok: false, error: ADULT_FORBIDDEN_ERROR };
      }
      const existing = filterStyleExemplarLibraryForTrack(existingRaw, allowAdult).library;
      const base: ProjectStyleExemplarLibrary = existing ?? {
        schemaVersion: 1,
        enabled: true,
        muteAbstractStyleRules: true,
        densityTier: 'deep',
        ratingScope: newItem.ratingScope,
        exemplars: [],
        sourceProperNouns: [],
        updatedAt: nowIso,
      };
      const nextList = input.replaceExemplarId
        ? base.exemplars.map((it) => (it.id === input.replaceExemplarId ? newItem : it))
        : [...base.exemplars, newItem];
      const saved = await writeProjectStyleExemplarLibrary(projectPath, {
        ...base,
        exemplars: nextList.slice(0, 40),
        updatedAt: nowIso,
      });
      const confirmed = await confirmProjectWritingStyleSync(projectPath);
      return { ok: true, library: saved, styleConfirmed: confirmed.styleConfirmed };
    }
    const { payload, pack } = deconAuth!;
    const safePack = filterDeconExemplarPackForTrack(pack, allowAdult).exemplarPack;
    if (!safePack) return { ok: false, error: ADULT_FORBIDDEN_ERROR };
    const nextExemplars = input.replaceExemplarId
      ? safePack.exemplars.map((it) => (it.id === input.replaceExemplarId ? newItem : it))
      : [...safePack.exemplars, newItem];
    const nextPack = deconStyleExemplarPackSchema.parse({
      ...safePack,
      exemplars: nextExemplars.slice(0, 30),
    });
    upsertDeconProduct({
      jobId: input.jobId!,
      pass: 'p4:style',
      unit: 'all',
      payload: { ...payload, exemplarPack: nextPack },
      updatedAt: nowIso,
    });
    return { ok: true, exemplarPack: nextPack };
  }

  const auth = resolveAuthorizedDeconJobAndPack(input.jobId, currentProjectId, allowAdult);
  if (!auth.ok) return auth;
  const safeExemplars = sanitizeExemplarItemsForTrack(input.exemplars, allowAdult);
  if (!allowAdult && safeExemplars.length === 0) {
    return { ok: false, error: ADULT_FORBIDDEN_ERROR };
  }
  const nextPack = deconStyleExemplarPackSchema.parse({ ...auth.pack, exemplars: safeExemplars });
  upsertDeconProduct({
    jobId: input.jobId,
    pass: 'p4:style',
    unit: 'all',
    payload: { ...auth.payload, exemplarPack: nextPack },
    updatedAt: nowIso,
  });
  return { ok: true, exemplarPack: nextPack };
}

export function createStyleExemplarHandlers(deps: StyleExemplarIpcDeps = {}) {
  return {
    load(input: StyleExemplarsLoadRequest, ctx: DomainActionContext): StyleExemplarsLoadResult {
      return loadStyleExemplarsCore(input, ctx, deps);
    },
    mutate(
      input: StyleExemplarsMutateRequest,
      ctx: DomainActionContext,
    ): Promise<StyleExemplarsMutateResult> {
      return mutateStyleExemplarsCore(input, ctx, deps);
    },
  };
}

export function registerStyleExemplarIpc(
  options: RegisterStyleExemplarIpcOptions = {},
): DomainActionRegistrar {
  const handlers = createStyleExemplarHandlers(options.deps);
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'optional-project-bound',
    redactDto: true,
    ...options.registrarDefaults,
  });

  registrar.action<[StyleExemplarsLoadRequest], StyleExemplarsLoadResult>({
    channel: STYLE_EXEMPLARS_LOAD_CHANNEL,
    schema: styleExemplarsLoadRequestSchema,
    sandboxWrite: 'allow',
    pathScope: (_e, input) => (input.projectPath ? 'read' : 'none'),
    dualTrack: 'resolve',
    projectLock: false,
    handler: (ctx, input) => {
      if (input.projectPath) {
        assertSenderBoundToProject(ctx.event, {
          projectDir: input.projectPath,
          channel: STYLE_EXEMPLARS_LOAD_CHANNEL,
        });
      }
      return handlers.load(input, ctx);
    },
  });

  registrar.action<[StyleExemplarsMutateRequest], StyleExemplarsMutateResult>({
    channel: STYLE_EXEMPLARS_MUTATE_CHANNEL,
    schema: styleExemplarsMutateRequestSchema,
    sandboxWrite: 'write',
    pathScope: (_e, input) => (input.projectPath ? 'write' : 'none'),
    dualTrack: 'resolve',
    projectLock: false,
    handler: (ctx, input) => {
      if (input.projectPath) {
        assertSenderBoundToProject(ctx.event, {
          projectDir: input.projectPath,
          channel: STYLE_EXEMPLARS_MUTATE_CHANNEL,
        });
      }
      return handlers.mutate(input, ctx);
    },
  });

  return registrar;
}
