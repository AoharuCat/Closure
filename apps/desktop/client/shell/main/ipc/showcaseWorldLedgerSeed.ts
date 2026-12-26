import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  compareWorldPatchOrder,
  foldPathForDenyOrKey,
  hasExplicitR18Tag,
  worldPatchSchema,
  worldSliceSchema,
  worldSubjectSchema,
  type WorldAnchorRow,
  type WorldOverview,
  type WorldPatch,
  type WorldPatchAxis,
  type WorldSlice,
  type WorldSliceDetail,
  type WorldSubject,
  type WorldSubjectDetail,
  type WorldSubjectRow,
} from '@closure/shared-contracts';
import {
  getProjectById,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import { getLogger } from '@closure/shell-core/logger';
import { assertSafePath, assertStrictlyInside } from '@closure/shell-core/core/pathGuard';
import {
  isRestrictedJsonRecord,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { registerProjectLifecycleTeardownHook } from './projectLifecycle';

export const SHOWCASE_WORLD_SEED_FILENAME = 'showcase-world-seed.json';
export const SHOWCASE_WORLD_SEED_MAX_BYTES = 64 * 1024;
const AXIS_ORDER = 'physical cognitive emotional relational factional'.split(
  ' ',
) as readonly WorldPatchAxis[];
const ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const SP_TOKEN_RE = /(?:^|[^a-z0-9])sp0*1(?:\.md)?(?:$|[^a-z0-9])/i;
const ADULT_MARKER_RE = /(?:^|[\s_\-|/:])r-?18g?\+?(?=$|[\s_\-|/:]|[^\x00-\x7f])/i;
const worldSeedFileSchema = z.looseObject({
  projectId: z.literal(SHOWCASE_SANDBOX_PROJECT_ID).optional(),
  worldSim: z.looseObject({ tickId: z.string().min(1).optional() }).optional(),
  worldLedger: z.object({
    schemaVersion: z.literal(1),
    subjects: z.array(worldSubjectSchema).min(1),
    slices: z.array(worldSliceSchema).min(1),
    patches: z.array(worldPatchSchema).min(1),
  }),
});

export interface ShowcaseWorldLedgerBundle {
  schemaVersion: 1;
  subjects: readonly WorldSubject[];
  slices: readonly WorldSlice[];
  patches: readonly WorldPatch[];
  simTickId?: string;
}

let cachedDirKey: string | null = null;
let cachedBundle: ShowcaseWorldLedgerBundle | null = null;

export function clearShowcaseWorldLedgerSeedCache(): void {
  cachedDirKey = null;
  cachedBundle = null;
}

try {
  registerProjectLifecycleTeardownHook(() => clearShowcaseWorldLedgerSeedCache());
} catch {}

const normKey = (p: string): string => foldPathForDenyOrKey(path.resolve(p.trim()));
const zeroAxisCounts = (): Record<WorldPatchAxis, number> => ({
  physical: 0,
  cognitive: 0,
  emotional: 0,
  relational: 0,
  factional: 0,
});
const isRegularSmallFile = (s: fs.Stats): boolean =>
  !s.isSymbolicLink() && s.isFile() && s.size <= SHOWCASE_WORLD_SEED_MAX_BYTES;

function readVerifiedWorldSeedFile(activeDir: string): string | null {
  assertSafePath(activeDir);
  const closureDir = path.resolve(activeDir, '.closure');
  const seedPath = path.resolve(closureDir, SHOWCASE_WORLD_SEED_FILENAME);
  assertStrictlyInside(activeDir, closureDir);
  assertStrictlyInside(activeDir, seedPath);
  try {
    // sync-fs-allow: showcase readonly world ledger seed load
    const closureStat = fs.lstatSync(closureDir);
    // sync-fs-allow: showcase readonly world ledger seed load
    const seedStat = fs.lstatSync(seedPath);
    if (closureStat.isSymbolicLink() || !closureStat.isDirectory()) return null;
    if (!isRegularSmallFile(seedStat)) return null;
    // sync-fs-allow: showcase readonly world ledger seed load
    const realPath = fs.realpathSync.native(seedPath);
    assertStrictlyInside(activeDir, realPath);
    // sync-fs-allow: showcase readonly world ledger seed load
    if (!isRegularSmallFile(fs.lstatSync(realPath))) return null;
    // sync-fs-allow: showcase readonly world ledger seed load
    return fs.readFileSync(realPath, 'utf8');
  } catch {
    return null;
  }
}

function hasForbiddenText(text: string | undefined): boolean {
  return Boolean(
    text &&
      (SP_TOKEN_RE.test(text) ||
        ADULT_MARKER_RE.test(text) ||
        stripRestrictedTextBlocks(text, ADULT_PRUNE) !== text ||
        hasExplicitR18Tag(text.split(/[_:()[\]|]+/))),
  );
}

function hasForbiddenValue(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') return hasForbiddenText(value);
  if (Array.isArray(value)) return value.some((item) => hasForbiddenValue(item, depth + 1));
  if (typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (isRestrictedJsonRecord(rec, ADULT_PRUNE)) return true;
  if (
    Array.isArray(rec.tags) &&
    hasExplicitR18Tag(rec.tags.filter((t): t is string => typeof t === 'string'))
  )
    return true;
  return Object.entries(rec).some(
    ([k, v]) => hasForbiddenText(k) || hasForbiddenValue(v, depth + 1),
  );
}

function hasInvalidLedger(bundle: ShowcaseWorldLedgerBundle): boolean {
  const subjectIds = new Set<string>();
  for (const s of bundle.subjects) {
    if (subjectIds.has(s.id)) return true;
    if ([s.id, s.name, s.sourceCardId, s.type].some(hasForbiddenText)) return true;
    subjectIds.add(s.id);
  }
  const sliceById = new Map<string, WorldSlice>();
  for (const sl of bundle.slices) {
    const bad = sl.projectId !== SHOWCASE_SANDBOX_PROJECT_ID || sliceById.has(sl.id);
    if (bad || [sl.id, sl.episodeId, sl.title, sl.summary, sl.kind].some(hasForbiddenText))
      return true;
    sliceById.set(sl.id, sl);
  }
  const patchIds = new Set<string>();
  for (const p of bundle.patches) {
    const slice = sliceById.get(p.sliceId);
    const badRef = patchIds.has(p.id) || !slice || slice.storyTime !== p.storyTime;
    const badSubj = !subjectIds.has(p.subjectId);
    if (badRef || badSubj || [p.id, p.path, p.summary, p.evidenceSceneId].some(hasForbiddenText))
      return true;
    if (hasForbiddenValue(p.value)) return true;
    patchIds.add(p.id);
  }
  return false;
}

export function loadShowcaseWorldLedgerSeed(projectPath: string): ShowcaseWorldLedgerBundle | null {
  try {
    const activeDirRaw = getProjectById(SHOWCASE_SANDBOX_PROJECT_ID)?.path;
    if (typeof activeDirRaw !== 'string' || !activeDirRaw.trim()) {
      clearShowcaseWorldLedgerSeedCache();
      return null;
    }
    const activeDir = path.resolve(activeDirRaw);
    const activeKey = normKey(activeDir);
    if (normKey(projectPath) !== activeKey) return null;
    if (cachedBundle && cachedDirKey === activeKey) return cachedBundle;
    const raw = readVerifiedWorldSeedFile(activeDir);
    if (raw === null) return null;
    const parsed = worldSeedFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      getLogger().warn('showcase world ledger seed rejected by schema validator');
      return null;
    }
    const bundle: ShowcaseWorldLedgerBundle = {
      schemaVersion: 1,
      subjects: parsed.data.worldLedger.subjects,
      slices: parsed.data.worldLedger.slices,
      patches: parsed.data.worldLedger.patches,
      ...(parsed.data.worldSim?.tickId ? { simTickId: parsed.data.worldSim.tickId } : {}),
    };
    if (hasInvalidLedger(bundle)) {
      getLogger().warn('showcase world ledger seed rejected by all-ages/sp01 validator');
      return null;
    }
    cachedDirKey = activeKey;
    cachedBundle = bundle;
    return bundle;
  } catch (err) {
    getLogger().warn({ err }, 'showcase world ledger seed load skipped');
    return null;
  }
}

function loadActiveShowcaseLedger(): ShowcaseWorldLedgerBundle | null {
  try {
    const activePath = getProjectById(SHOWCASE_SANDBOX_PROJECT_ID)?.path;
    return typeof activePath === 'string' && activePath.trim()
      ? loadShowcaseWorldLedgerSeed(activePath)
      : null;
  } catch {
    return null;
  }
}

function buildSubjectRow(subject: WorldSubject, patches: readonly WorldPatch[]): WorldSubjectRow {
  const mine = patches.filter((p) => p.subjectId === subject.id);
  const axisSet = new Set(mine.map((p) => p.axis));
  return {
    ...subject,
    patchCount: mine.length,
    lastStoryTime: mine.length > 0 ? Math.max(...mine.map((p) => p.storyTime)) : null,
    axes: AXIS_ORDER.filter((axis) => axisSet.has(axis)),
  };
}

function buildAnchorRow(
  t: number,
  slices: readonly WorldSlice[],
  patches: readonly WorldPatch[],
): WorldAnchorRow {
  const axisCounts = zeroAxisCounts();
  const subjectIds = new Set<string>();
  for (const p of patches) {
    subjectIds.add(p.subjectId);
    axisCounts[p.axis] += 1;
  }
  const title = slices.find((s) => s.title.length > 0)?.title;
  const eps = [
    ...new Set(slices.map((s) => s.episodeId).filter((v): v is string => Boolean(v))),
  ].sort();
  const epRange =
    eps.length === 0 ? undefined : eps.length === 1 ? eps[0] : `${eps[0]}..${eps[eps.length - 1]}`;
  return {
    t,
    ...(title ? { label: title, title } : {}),
    ...(epRange ? { epRange } : {}),
    subjectCount: subjectIds.size,
    patchCount: patches.length,
    axisCounts,
  };
}

export function resolveShowcaseWorldOverview(
  projectId: string,
  projectPath?: string,
): WorldOverview | null {
  if (!isShowcaseSandboxTarget({ projectId, projectPath })) return null;
  const bundle = loadActiveShowcaseLedger();
  if (!bundle) return { subjects: [], anchors: [], patchTotal: 0, latestT: null };
  const subjects = bundle.subjects.map((s) => buildSubjectRow(s, bundle.patches));
  const times = [...new Set(bundle.patches.map((p) => p.storyTime))].sort((a, b) => a - b);
  const anchors = times.map((t) =>
    buildAnchorRow(
      t,
      bundle.slices.filter((s) => s.storyTime === t),
      bundle.patches.filter((p) => p.storyTime === t),
    ),
  );
  return {
    subjects,
    anchors,
    patchTotal: anchors.reduce((sum, a) => sum + a.patchCount, 0),
    latestT: anchors.length > 0 ? anchors[anchors.length - 1]!.t : null,
    ...(bundle.simTickId
      ? {
          autonomyMode: 'undercurrent_auto' as const,
          latestSimTickId: bundle.simTickId,
          activeUndercurrentCount: 0,
        }
      : {}),
  };
}

export function resolveShowcaseWorldSliceDetail(
  projectId: string,
  t: number,
  projectPath?: string,
): WorldSliceDetail | null {
  if (!isShowcaseSandboxTarget({ projectId, projectPath })) return null;
  const bundle = loadActiveShowcaseLedger();
  if (!bundle) return { anchor: buildAnchorRow(t, [], []), groups: [] };
  const slicesAtT = bundle.slices.filter((s) => s.storyTime === t);
  const patchesAtT = bundle.patches.filter((p) => p.storyTime === t);
  const subjectById = new Map(bundle.subjects.map((s) => [s.id, s]));
  const grouped = new Map<string, WorldPatch[]>();
  for (const p of patchesAtT) {
    const list = grouped.get(p.subjectId);
    if (list) list.push(structuredClone(p));
    else grouped.set(p.subjectId, [structuredClone(p)]);
  }
  const groups = [...grouped.keys()].sort().map((subjectId) => ({
    subject: buildSubjectRow(subjectById.get(subjectId)!, bundle.patches),
    patches: grouped.get(subjectId)!,
  }));
  return { anchor: buildAnchorRow(t, slicesAtT, patchesAtT), groups };
}

export function resolveShowcaseWorldSubjectDetail(
  projectId: string,
  subjectId: string,
  projectPath?: string,
): WorldSubjectDetail | null {
  if (!isShowcaseSandboxTarget({ projectId, projectPath })) return null;
  const bundle = loadActiveShowcaseLedger();
  if (!bundle) return { patches: [] };
  return {
    patches: bundle.patches
      .filter((p) => p.subjectId === subjectId)
      .map((p) => structuredClone(p))
      .sort(compareWorldPatchOrder),
  };
}
