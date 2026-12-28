import { sliceUtf8Head, utf8ByteLength } from '@closure/shared-contracts';

export interface PromiseArcWindowOptions {
  readonly episodeId?: string;
  readonly sceneId?: string;
  readonly arcRef?: string;
  readonly status?: string;
  readonly limit?: number;
}

export interface PromiseArcWindowResult {
  readonly output: string;
  readonly windowed: boolean;
  readonly totalBytes: number;
  readonly totalCount?: number;
  readonly returnedDetailCount?: number;
}

type Rec = Record<string, unknown>;
type Plan = readonly [number, number, number];
type Outcome = {
  ok: boolean;
  toolId: string;
  result?: { title: string; output: string; metadata?: Rec };
  error?: string;
};

export const PROMISE_ARC_AUTO_BYTES = 24_000;
export const PROMISE_ARC_MAX_BYTES = 28_000;

const asStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const asNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const asRec = (v: unknown): Rec | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null;
const asRecArr = (v: unknown): Rec[] =>
  Array.isArray(v) ? v.map(asRec).filter((x): x is Rec => x !== null) : [];
const clip = (t: string, n: number) => {
  const s = t.replace(/\s+/g, ' ').trim();
  return n <= 0 ? '' : s.length <= n ? s : `${s.slice(0, n - 1)}…`;
};
const jbytes = (v: unknown) => utf8ByteLength(JSON.stringify(v));
const winRes = (
  output: string,
  totalCount?: number,
  returnedDetailCount?: number,
): PromiseArcWindowResult => ({
  output,
  windowed: true,
  totalBytes: utf8ByteLength(output),
  ...(totalCount !== undefined ? { totalCount } : {}),
  ...(returnedDetailCount !== undefined ? { returnedDetailCount } : {}),
});

const PROMISE_HINT =
  '结果已按 <32KB 预算分层裁剪；请传 episodeId / sceneId / status / promiseProjection 或 limit 定向查询。';
const ARC_HINT =
  '结果已按 <32KB 预算分层裁剪；请传 episodeId / arcRef / arcProjection 或 limit 定向查询。';

function isSourceChangedOutcome(out: Outcome): boolean {
  const meta = out.result?.metadata;
  const reason = meta?.reason;
  if (meta?.sourceChanged === true) return true;
  if (typeof reason === 'string' && /source-changed/i.test(reason)) return true;
  if (typeof out.error === 'string' && out.error.includes('source-changed')) return true;
  const text = out.result?.output;
  return typeof text === 'string' && text.includes('read-context-unavailable:source-changed');
}

function buildMinimalJson(
  maxBytes: number,
  totalCount: unknown,
  hint?: unknown,
  omitted?: number,
): string {
  const base: Rec = {
    windowed: true,
    totalCount: totalCount ?? 0,
    returnedDetailCount: 0,
    ...(omitted !== undefined ? { omittedDirectoryCount: omitted } : {}),
    truncated: true,
    directory: [],
  };
  for (const cand of [
    hint ? JSON.stringify({ ...base, hint }) : '',
    JSON.stringify(base),
    JSON.stringify({ windowed: true, truncated: true }),
  ]) {
    if (cand && utf8ByteLength(cand) <= maxBytes) return cand;
  }
  return '{}';
}

function safeCharPrefix(s: string, n: number): string {
  const end = Math.max(0, Math.min(n, s.length));
  const c = end > 0 ? s.charCodeAt(end - 1) : 0;
  return c >= 0xd800 && c <= 0xdbff ? s.slice(0, end - 1) : s.slice(0, end);
}

function fitEnvelope(
  env: Rec,
  directory: string[],
  maxBytes: number,
): { output: string; returnedDetailCount: number } {
  const detailCount = asNum(env.returnedDetailCount) ?? 0;
  const full = JSON.stringify(env);
  if (utf8ByteLength(full) <= maxBytes) return { output: full, returnedDetailCount: detailCount };
  let lo = 0;
  let hi = directory.length;
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const omitted = directory.length - mid;
    const next = JSON.stringify({
      ...env,
      directory: directory.slice(0, mid),
      directoryCount: mid,
      ...(omitted > 0 ? { omittedDirectoryCount: omitted } : {}),
    });
    if (utf8ByteLength(next) <= maxBytes) {
      best = next;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (best) return { output: best, returnedDetailCount: detailCount };
  const omitted = asNum(env.totalCount) ?? directory.length;
  return {
    output: buildMinimalJson(maxBytes, env.totalCount, env.hint, omitted),
    returnedDetailCount: 0,
  };
}

type Link = { eps: Set<string>; scs: Set<string>; plant?: string; pay?: string; beats: number };

function buildLinks(promises: Rec[], beats: Rec[], arrs: Rec[], occs: Rec[]): Map<string, Link> {
  const map = new Map<string, Link>();
  const touch = (id?: string, ep?: string, sc?: string, kind?: string, isBeat = false) => {
    if (!id) return;
    const l = map.get(id) ?? { eps: new Set<string>(), scs: new Set<string>(), beats: 0 };
    if (!map.has(id)) map.set(id, l);
    if (isBeat) l.beats += 1;
    if (ep) {
      l.eps.add(ep);
      if (!l.plant && (kind === 'plant' || kind === 'hint')) l.plant = ep;
      if (!l.pay && kind === 'payoff') l.pay = ep;
    }
    if (sc) l.scs.add(sc);
  };
  const touchRows = (rows: Rec[], isBeat: boolean) => {
    for (const r of rows)
      touch(
        asStr(r.promiseId),
        asStr(r.episodeId),
        asStr(r.sceneRef) ?? asStr(r.sceneId),
        asStr(r.kind),
        isBeat,
      );
  };
  touchRows(beats, true);
  touchRows([...arrs, ...occs], false);
  for (const p of promises) {
    const id = asStr(p.id);
    if (!id) continue;
    for (const m of asRecArr(p.milestones))
      touch(id, asStr(m.episodeId), asStr(m.sceneId) ?? asStr(m.sceneRef), asStr(m.beat));
    const dl = asStr(p.deadlineEpisodeId);
    const rs = asStr(p.resolvedChapter);
    touch(id, dl);
    touch(id, rs);
    const l = map.get(id);
    if (l && !l.pay) l.pay = rs ?? dl;
  }
  return map;
}

const copyStrs = (dst: Rec, src: Rec, keys: readonly string[]) => {
  for (const k of keys) {
    const v = asStr(src[k]);
    if (v) dst[k] = v;
  }
};

function compactPromise(p: Rec, l: Link | undefined, cap: number): Rec {
  const out: Rec = {
    id: asStr(p.id) ?? 'unknown',
    title: clip(asStr(p.title) ?? '', 60),
    status: asStr(p.status) ?? 'open',
  };
  copyStrs(out, p, ['category', 'deadlineEpisodeId', 'resolvedChapter']);
  if (asNum(p.importance) !== undefined) out.importance = asNum(p.importance);
  if (p.paused === true) out.paused = true;
  if (l?.plant) out.plantedEpisode = l.plant;
  if (l?.pay) out.payoffEpisode = l.pay;
  if (l && l.beats > 0) out.beatCount = l.beats;
  const sum = asStr(p.summary);
  if (sum) out.summary = clip(sum, cap);
  const exp = asStr(p.payoffExpectation);
  if (exp && cap >= 100) out.payoffExpectation = clip(exp, Math.floor(cap * 0.6));
  return out;
}

function promiseLine(p: Rec, l: Link | undefined, cap: number): string {
  const sum = asStr(p.summary);
  return [
    asStr(p.id) ?? 'unknown',
    clip(asStr(p.title) ?? '', 28),
    asStr(p.status) ?? 'open',
    l?.plant ? `plant=${l.plant}` : '',
    l?.pay ? `payoff=${l.pay}` : '',
    sum && cap > 0 ? clip(sum, cap) : '',
  ]
    .filter(Boolean)
    .join(' | ');
}

const BEAT_KEYS = ['promiseId', 'arcRef', 'arcKind', 'action', 'kind', 'episodeId', 'sceneRef'];

function compactBeat(b: Rec, cap: number): Rec {
  const out: Rec = { id: asStr(b.id) ?? 'unknown' };
  copyStrs(out, b, BEAT_KEYS);
  const idx = asNum(b.episodeIndex);
  if (idx !== undefined) out.episodeIndex = idx;
  const note = asStr(b.note);
  if (note) out.note = clip(note, cap);
  const g = asStr(b.grounding);
  if (g && cap >= 100) out.grounding = clip(g, Math.floor(cap * 0.6));
  return out;
}

function beatLine(b: Rec, cap: number): string {
  const ep = asStr(b.episodeId) ?? '?';
  const idx = asNum(b.episodeIndex);
  const note = asStr(b.note);
  return [
    asStr(b.id) ?? 'unknown',
    idx !== undefined ? `${ep}(#${idx})` : ep,
    asStr(b.arcRef) ?? asStr(b.promiseId) ?? '?',
    asStr(b.arcKind) ?? '',
    asStr(b.action) ?? asStr(b.kind) ?? '',
    note && cap > 0 ? clip(note, cap) : '',
  ]
    .filter(Boolean)
    .join(' | ');
}

const STRUCT_ROW_KEYS = ['id', 'note', 'episodeId', 'arcRef', 'promiseId'];
const isStructuredRow = (r: Rec) => STRUCT_ROW_KEYS.some((k) => asStr(r[k]));

function parseJson(
  raw: string,
  hint: string,
  maxBytes: number,
): { obj?: Rec; items?: Rec[]; res?: PromiseArcWindowResult } {
  const rawBytes = utf8ByteLength(raw);
  if (rawBytes <= Math.min(PROMISE_ARC_AUTO_BYTES, maxBytes))
    return { res: { output: raw, windowed: false, totalBytes: rawBytes } };
  try {
    const parsed: unknown = JSON.parse(raw);
    const obj = asRec(parsed);
    if (obj) return { obj };
    if (Array.isArray(parsed)) {
      const recs = asRecArr(parsed);
      if (recs.length > 0 && recs.length === parsed.length && recs.some(isStructuredRow))
        return { items: recs };
      return { res: fallbackObj({ items: parsed }, hint, maxBytes) };
    }
    return { res: fallbackObj({ value: parsed }, hint, maxBytes) };
  } catch {
    return { res: winRes(sliceUtf8Head(raw, maxBytes)) };
  }
}

function fallbackObj(obj: Rec, hint: string, maxBytes: number): PromiseArcWindowResult {
  const rawStr = JSON.stringify(obj);
  const head = { windowed: true, totalCount: 0, returnedDetailCount: 0, truncated: true, hint };
  const wrap = (excerpt: string) => JSON.stringify({ ...head, excerpt });
  const emptyJson = wrap('');
  if (utf8ByteLength(emptyJson) > maxBytes)
    return winRes(buildMinimalJson(maxBytes, 0, hint), 0, 0);
  let lo = 0;
  let hi = Math.min(rawStr.length, maxBytes);
  let best = emptyJson;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = wrap(safeCharPrefix(rawStr, mid));
    if (utf8ByteLength(candidate) <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return winRes(best, 0, 0);
}

type BuiltEnv = { env: Rec; directory: string[] };

function chooseBounded(
  totalCount: number,
  plans: readonly Plan[],
  build: (count: number, bodyCap: number, dirCap: number) => BuiltEnv,
  maxBytes: number,
): PromiseArcWindowResult {
  const reserveCap = Math.min(4096, Math.floor(maxBytes * 0.2));
  let chosen: BuiltEnv | null = null;
  let underMax: BuiltEnv | null = null;
  for (const [c, b, d] of plans) {
    if (c === 0 && underMax) break;
    const built = build(c, b, d);
    const dirLen = built.directory.length;
    const bytes = jbytes({
      ...built.env,
      directory: [],
      directoryCount: 0,
      ...(dirLen > 0 ? { omittedDirectoryCount: dirLen } : {}),
    });
    const reserve = c > 0 && dirLen > 0 ? reserveCap : 0;
    if (bytes <= Math.max(0, maxBytes - reserve)) {
      chosen = built;
      break;
    }
    if (!underMax && c > 0 && bytes <= maxBytes) underMax = built;
  }
  const picked = chosen ?? underMax ?? build(0, 0, 0);
  const fitted = fitEnvelope(picked.env, picked.directory, maxBytes);
  return winRes(fitted.output, totalCount, fitted.returnedDetailCount);
}

function windowArray(
  items: Rec[],
  key: string,
  hint: string,
  opts: PromiseArcWindowOptions,
  maxBytes: number,
  extra?: Rec,
): PromiseArcWindowResult {
  const ranked = items
    .map((row, idx) => {
      const ep = Boolean(opts.episodeId && asStr(row.episodeId) === opts.episodeId);
      const sc = Boolean(opts.sceneId && asStr(row.sceneRef) === opts.sceneId);
      const arc = Boolean(opts.arcRef && asStr(row.arcRef) === opts.arcRef);
      const tier = ep && arc ? 3 : ep || sc || arc ? 2 : asStr(row.action) === 'close' ? 1 : 0;
      return { row, tier, epIdx: asNum(row.episodeIndex) ?? -1, idx };
    })
    .sort((a, b) => b.tier - a.tier || b.epIdx - a.epIdx || b.idx - a.idx);
  const cap = Math.max(1, Math.min(ranked.length, opts.limit ? Math.min(opts.limit, 30) : 20));
  const plans: Plan[] = [
    [cap, 140, 44],
    [Math.min(cap, 12), 100, 24],
    [Math.min(cap, 6), 80, 0],
    [0, 0, 0],
  ];
  return chooseBounded(
    items.length,
    plans,
    (count, nCap, dCap) => {
      const head = ranked.slice(0, count);
      const directory = ranked.slice(count).map((x) => beatLine(x.row, dCap));
      const env: Rec = {
        windowed: true,
        ...extra,
        totalCount: items.length,
        returnedDetailCount: head.length,
        directoryCount: directory.length,
        truncated: true,
        hint,
        [key]: head.map((x) => compactBeat(x.row, nCap)),
        directory,
      };
      return { env, directory };
    },
    maxBytes,
  );
}

export function formatPromiseWindow(
  raw: string,
  opts: PromiseArcWindowOptions = {},
  maxBytes = PROMISE_ARC_MAX_BYTES,
): PromiseArcWindowResult {
  const parsed = parseJson(raw, PROMISE_HINT, maxBytes);
  if (parsed.res) return parsed.res;
  if (parsed.items) return windowArray(parsed.items, 'items', PROMISE_HINT, opts, maxBytes);
  const obj = parsed.obj!;
  if (!Array.isArray(obj.promises)) {
    const extra = asStr(obj.interpretation) ? { interpretation: asStr(obj.interpretation) } : {};
    for (const k of ['occurrences', 'entries', 'beats'] as const) {
      if (Array.isArray(obj[k]))
        return windowArray(asRecArr(obj[k]), k, PROMISE_HINT, opts, maxBytes, extra);
    }
    return fallbackObj(obj, PROMISE_HINT, maxBytes);
  }
  const promises = asRecArr(obj.promises);
  const beats = asRecArr(obj.beats);
  const arrs = asRecArr(obj.arrangements);
  const occs = asRecArr(obj.occurrences);
  const links = buildLinks(promises, beats, arrs, occs);
  const ranked = promises
    .map((p, idx) => {
      const id = asStr(p.id) ?? '';
      const l = links.get(id);
      const st = asStr(p.status) ?? 'open';
      const active = st === 'open' && p.paused !== true;
      const hit =
        (opts.episodeId && l?.eps.has(opts.episodeId)) ||
        (opts.sceneId && l?.scs.has(opts.sceneId));
      const statusHit = Boolean(opts.status && st === opts.status);
      const tier = hit ? (active ? 5 : 4) : statusHit ? 3 : active ? 2 : st === 'open' ? 1 : 0;
      return { p, id, l, tier, imp: asNum(p.importance) ?? 0.5, idx };
    })
    .sort(
      (a, b) =>
        b.tier - a.tier || b.imp - a.imp || (b.l?.beats ?? 0) - (a.l?.beats ?? 0) || a.idx - b.idx,
    );
  const cap = Math.max(1, Math.min(ranked.length, opts.limit ? Math.min(opts.limit, 24) : 16));
  const plans: Plan[] = [
    [cap, 160, 48],
    [Math.min(cap, 10), 120, 28],
    [Math.min(cap, 6), 80, 0],
    [Math.min(cap, 3), 60, 0],
    [0, 0, 0],
  ];
  return chooseBounded(
    promises.length,
    plans,
    (count, sCap, dCap) => {
      const head = ranked.slice(0, count);
      const kept = new Set(head.map((x) => x.id));
      const relBeats = beats
        .filter((b) => kept.has(asStr(b.promiseId) ?? ''))
        .slice(0, 24)
        .map((b) => compactBeat(b, 80));
      const directory = ranked.slice(count).map((x) => promiseLine(x.p, x.l, dCap));
      const env: Rec = {
        windowed: true,
        interpretation: asStr(obj.interpretation) ?? 'author-intent',
        totalCount: promises.length,
        ...(beats.length ? { totalBeatCount: beats.length } : {}),
        ...(arrs.length ? { totalArrangementCount: arrs.length } : {}),
        ...(occs.length ? { totalOccurrenceCount: occs.length } : {}),
        returnedDetailCount: head.length,
        directoryCount: directory.length,
        truncated: true,
        hint: PROMISE_HINT,
        promises: head.map((x) => compactPromise(x.p, x.l, sCap)),
        ...(relBeats.length ? { beats: relBeats } : {}),
        directory,
      };
      return { env, directory };
    },
    maxBytes,
  );
}

export function formatArcWindow(
  raw: string,
  opts: PromiseArcWindowOptions = {},
  maxBytes = PROMISE_ARC_MAX_BYTES,
): PromiseArcWindowResult {
  const parsed = parseJson(raw, ARC_HINT, maxBytes);
  if (parsed.res) return parsed.res;
  if (parsed.items) return windowArray(parsed.items, 'items', ARC_HINT, opts, maxBytes);
  const obj = parsed.obj!;
  if (Array.isArray(obj.beats))
    return windowArray(asRecArr(obj.beats), 'beats', ARC_HINT, opts, maxBytes);
  if (Array.isArray(obj.occurrences))
    return windowArray(asRecArr(obj.occurrences), 'occurrences', ARC_HINT, opts, maxBytes);
  return fallbackObj(obj, ARC_HINT, maxBytes);
}

export function applyPromiseOrArcWindowToOutcome<T extends Outcome>(
  kind: 'promise' | 'arc',
  out: T,
  params?: Rec,
  extra?: Rec,
): T {
  if (!out.ok || typeof out.result?.output !== 'string' || isSourceChangedOutcome(out)) return out;
  const pick = (k: string) => (extra?.[k] !== undefined ? extra[k] : params?.[k]);
  const limit = asNum(pick('limit'));
  const opts: PromiseArcWindowOptions = {
    episodeId: asStr(pick('episodeId')),
    sceneId: asStr(pick('sceneId')),
    arcRef: asStr(pick('arcRef')),
    status: asStr(pick('status')),
    ...(limit !== undefined && limit > 0 ? { limit: Math.trunc(limit) } : {}),
  };
  const res = (kind === 'promise' ? formatPromiseWindow : formatArcWindow)(out.result.output, opts);
  if (!res.windowed) return out;
  const meta: Rec = { ...(out.result.metadata ?? {}), windowed: true, totalBytes: res.totalBytes };
  for (const k of ['promises', 'beats', 'arrangements', 'occurrences', 'entries']) delete meta[k];
  if (res.totalCount !== undefined) meta.totalCount = res.totalCount;
  if (res.returnedDetailCount !== undefined) meta.returnedDetailCount = res.returnedDetailCount;
  return { ...out, result: { ...out.result, output: res.output, metadata: meta } };
}
