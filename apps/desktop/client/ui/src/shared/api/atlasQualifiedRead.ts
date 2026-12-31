import type { Geometry2, JsonValue } from '@closure/shared-contracts/atlas';
import type { AtlasSelectedRead } from '@closure/shared-contracts/contracts/atlas-workspace';
import { randomUUID } from '../util/id';
import { callDesktop, hasDesktopMethod } from './callDesktop';

/** Read-only qualified Atlas client (`sceneReadback`/`executeStoryRedo` are never called). */
export interface AtlasWritingContextRequest {
  projectPath: string;
  chapterId?: string;
  horizonMode: 'reader' | 'author';
  mapId?: string;
  floorId?: string;
  signal?: AbortSignal;
}
export interface AtlasWritingQualifiedSession {
  readonly sessionId: string;
  readonly projectId: string;
  readonly selected: AtlasSelectedRead;
  close(): Promise<void>;
}
type Scope = {
  projectPath: string;
  chapterId?: string;
  horizonMode?: 'reader' | 'author';
  sessionId?: string;
  selectionId?: string;
  signal?: AbortSignal;
};
export type AtlasQualifiedRouteInput = Scope & {
  fromObjectId: string;
  toObjectId: string;
  metric?: 'hops' | 'distance' | 'duration';
  unit?: string;
};
export type AtlasQualifiedRouteSummary = {
  readonly status: string;
  readonly reachable: 'true' | 'false' | 'unknown';
  readonly completeness: 'complete' | 'incomplete';
  readonly hops?: number;
  readonly total?: number;
  readonly diagnosticsCount: number;
  readonly selectionId: string;
};
export type AtlasQualifiedCheckInput = Scope & {
  baseRevision: number;
  changes: ReadonlyArray<{ objectId: string; baseVersion: number; geometry: Geometry2 | null }>;
};
export type AtlasQualifiedCheckSummary = {
  readonly status: string;
  readonly structuralStatus: string;
  readonly geometryStatus: string;
  readonly completeness: 'complete' | 'incomplete';
  readonly findingsCount: number;
  readonly selectionId: string;
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const asStr = (v: unknown) => (typeof v === 'string' ? v : 'unknown');
const rid = (projectPath: string) => ({ projectPath, requestId: randomUUID() });
const closeSid = (p: string, sessionId: string) =>
  callDesktop('atlas', 'close', { ...rid(p), sessionId }).catch(() => undefined);
export const hasAtlasQualifiedReadBridge = () =>
  (['open', 'contextOptions', 'selectContext', 'queryQualified', 'close'] as const).every((m) =>
    hasDesktopMethod('atlas', m),
  );

export async function selectAtlasWritingContext(
  r: AtlasWritingContextRequest,
): Promise<AtlasWritingQualifiedSession | null> {
  const { projectPath: p, chapterId: ch, horizonMode: m, signal: sig } = r;
  if (!p || !hasAtlasQualifiedReadBridge() || sig?.aborted) return null;
  let sid: string | undefined;
  try {
    const opened = await callDesktop('atlas', 'open', rid(p));
    sid = opened.session.sessionId;
    if (sig?.aborted) return (await closeSid(p, sid), null);
    const { horizons: hs } = await callDesktop('atlas', 'contextOptions', {
      ...rid(p),
      sessionId: sid,
    });
    // Fail-Closed horizon matching per contextHost.ts:
    // - reader: never falls back to whole-book-author-plan (chapter uses before-episode; no chapter uses published).
    // - author: never picks through-published-episode (which strips the 'author' viewpoint).
    const h =
      m === 'reader'
        ? ch
          ? hs.find((x) => x.kind === 'before-episode' && x.chapterId === ch)
          : hs.find((x) => x.kind === 'through-published-episode')
        : ((ch ? hs.find((x) => x.kind === 'before-episode' && x.chapterId === ch) : undefined) ??
          hs.find((x) => x.kind === 'whole-book-author-plan'));
    if (!h || sig?.aborted) return (await closeSid(p, sid), null);
    const sc = await callDesktop('atlas', 'contextOptions', {
      ...rid(p),
      sessionId: sid,
      horizonId: h.id,
    });
    const time = sc.times.find((x) => x.kind === 'unknown') ?? sc.times[0];
    // Strict viewpoint match (never fall back to sc.viewpoints[0], preventing reader->author leaks).
    const vp = sc.viewpoints.find((x) => x.kind === m);
    if (!time || !vp || sig?.aborted) return (await closeSid(p, sid), null);
    const view = r.mapId ? { mapId: r.mapId, ...(r.floorId && { floorId: r.floorId }) } : undefined;
    const selected = await callDesktop('atlas', 'selectContext', {
      ...rid(p),
      sessionId: sid,
      selection: {
        optionsRevision: sc.optionsRevision,
        horizonId: h.id,
        timeId: time.id,
        viewpointId: vp.id,
        includePlans: false,
        includeCandidates: false,
        ...(view && { view }),
      },
    });
    if (sig?.aborted || !selected?.selectionId) return (await closeSid(p, sid), null);
    const id = sid;
    return {
      sessionId: id,
      projectId: opened.session.projectId,
      selected,
      close: () => closeSid(p, id),
    };
  } catch {
    if (sid) await closeSid(p, sid);
    return null;
  }
}

async function runQ(sc: Scope, kind: 'route' | 'check', input: JsonValue) {
  if (!sc.projectPath || sc.signal?.aborted || !hasDesktopMethod('atlas', 'queryQualified'))
    return null;
  const owned =
    sc.sessionId && sc.selectionId
      ? null
      : await selectAtlasWritingContext({
          projectPath: sc.projectPath,
          chapterId: sc.chapterId,
          horizonMode: sc.horizonMode ?? 'reader',
          signal: sc.signal,
        });
  try {
    const [sid, sel] = [
      sc.sessionId ?? owned?.sessionId,
      sc.selectionId ?? owned?.selected.selectionId,
    ];
    if (!sid || !sel || sc.signal?.aborted) return null;
    const res = await callDesktop('atlas', 'queryQualified', {
      ...rid(sc.projectPath),
      sessionId: sid,
      selectionId: sel,
      kind,
      input,
    });
    return isObj(res.value) ? { v: res.value, sel: res.selected.selectionId } : null;
  } catch {
    return null;
  } finally {
    if (owned) await owned.close();
  }
}

export async function queryQualifiedAtlasRoute(
  r: AtlasQualifiedRouteInput,
): Promise<AtlasQualifiedRouteSummary | null> {
  if (!r.fromObjectId || !r.toObjectId) return null;
  const metric = r.metric ?? 'hops',
    unit = r.unit ?? (metric === 'hops' ? 'hop' : undefined);
  const hit = await runQ(r, 'route', {
    fromObjectId: r.fromObjectId,
    toObjectId: r.toObjectId,
    metric,
    ...(unit && { unit }),
  });
  if (!hit) return null;
  const { v, sel } = hit;
  const hops =
    typeof v.hops === 'number'
      ? v.hops
      : Array.isArray(v.path) && v.path.length
        ? v.path.length - 1
        : undefined;
  return {
    status: asStr(v.status),
    reachable: v.reachable === 'true' || v.reachable === 'false' ? v.reachable : 'unknown',
    completeness: v.completeness === 'complete' ? 'complete' : 'incomplete',
    ...(hops !== undefined && { hops }),
    ...(typeof v.total === 'number' && { total: v.total }),
    diagnosticsCount: Array.isArray(v.diagnostics) ? v.diagnostics.length : 0,
    selectionId: sel,
  };
}

export async function queryQualifiedAtlasCheck(
  r: AtlasQualifiedCheckInput,
): Promise<AtlasQualifiedCheckSummary | null> {
  if (!r.changes.length) return null;
  const hit = await runQ(r, 'check', {
    kind: 'object-geometry',
    baseRevision: r.baseRevision,
    changes: r.changes,
  } as unknown as JsonValue);
  if (!hit) return null;
  const st = isObj(hit.v.structural) ? hit.v.structural : null;
  return {
    status: asStr(hit.v.status),
    structuralStatus: asStr(st?.status),
    geometryStatus: asStr(st?.geometryStatus),
    completeness: hit.v.completeness === 'complete' ? 'complete' : 'incomplete',
    findingsCount: Array.isArray(st?.findings) ? st.findings.length : 0,
    selectionId: hit.sel,
  };
}
